'use strict';
const {createHash} = require('node:crypto');
const {performance} = require('node:perf_hooks');

const key = file => file.replaceAll('\\', '/').toLowerCase();
const LIMIT = 512 * 2 ** 20;
const MERGE = 16 * 2 ** 20;
function validate(job) {
	const sizes = new Map(job.plan.files.map(f => [key(f.filename), f.size]));
	const ranges = new Map();
	const held = new Set();
	let reserved = 0, peak = 0, max = 0;
	for (const {op, stash, fromStash} of job.sched.steps) {
		const name = key(op.file);
		if (!Number.isSafeInteger(op.len) || op.len <= 0 ||
			!Number.isSafeInteger(op.offset) || op.offset < 0 ||
			!Number.isSafeInteger(sizes.get(name)) || op.offset > sizes.get(name) - op.len ||
			!/^[a-f0-9]{40}$/.test(op.sha) ||
			(op.src && (!Number.isSafeInteger(op.src.offset) || op.src.offset < 0 ||
				op.src.offset > Number.MAX_SAFE_INTEGER - op.len))) throw Error('Invalid patch range');
		max = Math.max(max, op.len);
		if (stash) {
			if (held.has(op.id) || !op.src) throw Error('Invalid stash reservation');
			held.add(op.id);
			reserved += op.len;
			peak = Math.max(peak, reserved);
		} else {
			if (fromStash) {
				if (!held.delete(op.id)) throw Error('Missing planned reservation');
				reserved -= op.len;
			}
			if (!ranges.has(name)) ranges.set(name, []);
			ranges.get(name).push(op);
		}
	}
	for (const list of ranges.values()) {
		list.sort((a,b) => a.offset-b.offset);
		for (let i=1;i<list.length;i++)
			if (list[i-1].offset+list[i-1].len > list[i].offset) throw Error('Overlapping patch destinations');
	}
	const budget = LIMIT - peak - MERGE - 2*max;
	if (held.size || budget < max) throw Error('Patch buffers exceed memory budget');
	const id = createHash('sha256').update(JSON.stringify([job.depot, job.oldId, job.newId, job.plan.files.map(f => [f.filename,f.size]), job.plan.deleted, job.sched.steps])).digest('hex');
	return {budget, id};
}

async function run({steps, start, budget, open, read, write, fetch, sync, guard, progress, width=128, readers=4, profile={}}) {
	if (!Number.isInteger(width) || width < 1 || width > 256 || !Number.isInteger(readers) || readers < 1 || readers > 8) throw Error('Invalid window settings');
	const live = new Map();
	const dirty = new Set();
	async function timed(name, fn) {
		const t=performance.now();
		try { return await fn(); }
		finally { profile[name]=(profile[name]||0)+performance.now()-t; }
	}
	function valid(op, buf) {
		if (buf?.length !== op.len) return false;
		const t=performance.now();
		const match=createHash('sha1').update(buf).digest('hex')===op.sha;
		profile.validate=(profile.validate||0)+performance.now()-t;
		return match;
	}
	const end=steps.length;
	for (let i=start; i<end;) {
		const stop=Math.min(end, i+width, (i === 0 ? 1 : Math.ceil(i/2000)*2000+1));
		let j=i, bytes=0;
		while (j<stop && bytes+steps[j].op.len<=budget) bytes+=steps[j++].op.len;
		if (i===j) throw Error('Patch window cannot fit memory budget');
		const batch=steps.slice(i,j);
		const data=[];
		// All reads settle before a write, even when one read fails.
		for (let a=0;a<batch.length;a+=readers) {
			const parts=await Promise.allSettled(batch.slice(a,a+readers).map(async ({op,stash,fromStash}) => {
				if (fromStash || !op.src) return null;
				return timed('read', async () => read(await open(op.src.file),op.src.offset,op.len));
			}));
			const failure=parts.find(p=>p.status==='rejected');
			if (failure) throw failure.reason;
			data.push(...parts.map(p=>p.value));
		}
		const writes=[];
		for (let b=0;b<batch.length;b++) {
			const {op,stash,fromStash}=batch[b];
			let buf=data[b];
			data[b]=null;
			if (stash) {
				if (valid(op,buf)) live.set(op.id,buf);
				continue;
			}
			const dst=await open(op.file);
			dirty.add(dst); // A skipped write may have been issued by an interrupted run.
			if (fromStash) {
				buf=live.get(op.id);
				live.delete(op.id);
			}
			if (!fromStash || !buf) {
				if (!valid(op,buf)) {
					const cur=await timed('read',()=>read(dst,op.offset,op.len));
					if (valid(op,cur)) continue;
					buf=await timed('fetch',()=>fetch(op));
					if (!valid(op,buf)) throw Error('Invalid patch chunk');
				}
			}
			writes.push({dst,file:key(op.file),offset:op.offset,buf});
		}
		writes.sort((a,b)=>a.file.localeCompare(b.file)||a.offset-b.offset);
		for (let a=0;a<writes.length;) {
			const first=writes[a++];
			const parts=[first.buf];
			let size=first.buf.length;
			while (a<writes.length && writes[a].dst===first.dst &&
				writes[a].offset===first.offset+size && size+writes[a].buf.length<=MERGE) {
				const buf=writes[a++].buf;
				size+=buf.length;
				parts.push(buf);
			}
			await timed('write',()=>write(first.dst,parts.length===1?first.buf:Buffer.concat(parts,size),first.offset));
		}
		for (const {op,stash} of batch) if (!stash) progress(op.len);
		i=j;
		if ((i-1)%2000===0 || i===end) {
			await timed('sync',()=>sync(i,dirty));
			dirty.clear();
			await timed('guard',guard);
		}
	}
	return profile;
}

module.exports={validate,run};
