'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {buildPlan,schedule} = require('./plan');
const {patchDepot} = require('./patcher');
const {run,validate} = require('./patch-window');
const nativePath = process.env.ARK_NATIVE_TEST_EXE;
const hash = b => createHash('sha1').update(b).digest('hex');
function manifest(parts) {
	let offset=0;
	return {files:[{filename:'data',flags:0,size:parts.reduce((n,b)=>n+b.length,0),
		sha_content:hash(Buffer.concat(parts)),chunks:parts.map(b=>{
			const chunk={offset,sha:hash(b),cb_original:b.length,cb_compressed:b.length};
			offset+=b.length;
			return chunk;
		})}]};
}
test('300 deterministic window plans with unequal blocks, overlaps of source and destination, cycles and new data',async t=>{
	const root=nativePath&&fs.mkdtempSync(path.join(os.tmpdir(),'ark-native-test-'));
	const file=root&&path.join(root,'data');
	if(root)t.after(()=>{if(fs.existsSync(file))fs.unlinkSync(file);fs.rmdirSync(root);});
	let rng=0xa1a1;
	const rnd=n=>((rng=(Math.imul(rng,1664525)+1013904223)>>>0)>>>9)%n;
	for (let i=0;i<300;i++) {
		const old=Array.from({length:5+rnd(95)},(_,j)=>Buffer.alloc(1+rnd(37),j+1));
		const next=old.filter(()=>rnd(10)>1);
		for (let j=next.length-1;j>0;j--) {
			const k=rnd(j+1);
			[next[j],next[k]]=[next[k],next[j]];
		}
		next.splice(rnd(next.length+1),0,Buffer.from([255,7,255]));
		const plan=buildPlan(manifest(old),manifest(next));
		const sched=schedule(plan), {budget}=validate({plan,sched});
		const expected=Buffer.concat(next);
		const actual=Buffer.alloc(Math.max(Buffer.concat(old).length,expected.length));
		Buffer.concat(old).copy(actual);
		await run({steps:sched.steps,start:0,budget,width:1+rnd(128),
			open:async()=>actual,read:async(f,p,n)=>Buffer.from(f.subarray(p,p+n)),
			write:async(f,b,p)=>b.copy(f,p),fetch:async o=>next.find(b=>hash(b)===o.sha),
			sync:async()=>{},guard:()=>{},progress:()=>{}});
		assert.deepEqual(actual.subarray(0,expected.length),expected);
		if (nativePath) {
			const initial=Buffer.alloc(actual.length);
			Buffer.concat(old).copy(initial);
			fs.writeFileSync(file,initial);
			await require('./patch-native').run({exe:nativePath,root,steps:sched.steps,start:0,budget,width:1+rnd(128),
				fetch:async o=>next.find(b=>hash(b)===o.sha),sync:async()=>{},guard:()=>{},progress:()=>{}});
			assert.deepEqual(fs.readFileSync(file).subarray(0,expected.length),expected);
		}
	}
});
test('partial write, offline restart, resume online; rejects changing engines',async t=>{
	const root=fs.mkdtempSync(path.join(os.tmpdir(),'patch-window-'));
	const game={dir:root};
	const jobDir=path.join(root,'state');
	const file=path.join(root,'data');
	const mark=path.join(root,'acf-test');
	const old=['ab','cd','ef','gh'].map(s=>Buffer.from(s));
	const next=[...old].reverse();
	const plan=buildPlan(manifest(old),manifest(next));
	const job={depot:1,oldId:'1',newId:'2',plan,sched:schedule(plan),dir:jobDir};
	fs.mkdirSync(jobDir);
	fs.writeFileSync(file,Buffer.concat(old));
	fs.writeFileSync(mark,'unchanged');
	t.after(()=>{
		for (const name of fs.readdirSync(jobDir)) fs.unlinkSync(path.join(jobDir,name));
		fs.rmdirSync(jobDir);
		fs.unlinkSync(file);fs.unlinkSync(mark);fs.rmdirSync(root);
	});
	const dl={chunk:async id=>next.find(b=>hash(b)===id)};
	await assert.rejects(patchDepot(null,game,job,()=>{},dl,{engine:'window',write:async(f,b,p)=>{
		await f.write(b,0,1,p);
		throw Error('injected partial write');
	}}),/injected partial write/);
	await assert.rejects(patchDepot(null,game,job,()=>{},dl,{engine:'legacy'}),/same patch engine/);
	await assert.rejects(patchDepot(null,game,job,()=>{},{chunk:async()=>{throw Error('offline');}},{engine:'window'}),/offline/);
	assert.equal(fs.readFileSync(mark,'utf8'),'unchanged');
	await patchDepot(null,game,job,()=>{},dl,{engine:'window'});
	assert.deepEqual(fs.readFileSync(file),Buffer.concat(next));
});
test('native worker stops when a checkpoint is not acknowledged and resumes from it',{skip:!nativePath},async t=>{
	const root=fs.mkdtempSync(path.join(os.tmpdir(),'ark-native-resume-'));
	const initial=['aaaa','bb','cccc','ddd'].map(s=>Buffer.from(s));
	const next=[initial[2],initial[0],initial[3],initial[1]];
	const plan=buildPlan(manifest(initial),manifest(next));
	const state=path.join(root,'state'), file=path.join(root,'data');
	fs.mkdirSync(state); fs.writeFileSync(file,Buffer.concat(initial));
	t.after(()=>{
		for (const name of fs.readdirSync(state)) fs.unlinkSync(path.join(state,name));
		fs.rmdirSync(state);fs.unlinkSync(file);fs.rmdirSync(root);
	});
	const job={depot:1,oldId:'1',newId:'2',plan,sched:schedule(plan),dir:state};
	const dl={chunk:async id=>next.find(b=>hash(b)===id)};
	const options={engine:'native',nativePath};
	let checks=0;
	await assert.rejects(patchDepot(null,{dir:root},job,()=>{
		if(++checks===2)throw Error('coordinator interrupted');
	},dl,options),/coordinator interrupted/);
	assert.equal(JSON.parse(fs.readFileSync(path.join(state,'checkpoint-2.json'),'utf8')).step,1);
	await patchDepot(null,{dir:root},job,()=>{},dl,options);
	assert.deepEqual(fs.readFileSync(file),Buffer.concat(next));
});
