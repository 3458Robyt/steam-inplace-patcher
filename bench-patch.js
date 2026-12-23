'use strict';
// Offline, synthetic only. No installed-game discovery or Steam login.
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {performance}=require('node:perf_hooks');
const {createHash,randomBytes}=require('node:crypto');
const {buildPlan,schedule}=require('./plan');
const {patchDepot}=require('./patcher');

(async()=>{
	const mib=Number(process.argv[2]||4096), pairs=Number(process.argv[3]||3);
	if (!Number.isInteger(mib)||mib<64||mib>24576||!Number.isInteger(pairs)||pairs<1||pairs>20)
		throw Error('Usage: node bench-patch.js [64..24576 MiB] [1..20 pairs]');
	const nativePath=process.argv[4] && path.resolve(process.argv[4]);
  const engines=nativePath?['legacy','window','native']:['legacy','window'];
  const width=Number(process.argv[5]||128), readers=Number(process.argv[6]||4);
	const len=2**20;
	const {bavail,bsize}=fs.statfsSync(os.tmpdir());
	if (bavail*bsize < (mib+16*1024)*len) throw Error('Need 16 GiB free after the fixture is allocated');
	const root=fs.mkdtempSync(path.join(os.tmpdir(),'ark-patch-bench-'));
	const file=path.join(root,'data'), state=path.join(root,'state');
	fs.mkdirSync(state);
	const templates=Array.from({length:32},()=>randomBytes(len));
	const block=(i)=>{
		const b=templates[i%templates.length];
		b.writeUInt32LE(i);
		return b;
	};
	const order=Array.from({length:mib},(_,i)=>i);
	const target=[];
	// Move runs of various lengths across the file; insert a new block.
	for (let n=0;n<mib;n+=128) {
		const part=order.slice(n,n+128);
		const slide=(13+n/128*7)%part.length;
		target.push(...part.slice(slide),...part.slice(0,slide));
	}
	target.reverse();
	target.splice(Math.floor(mib/2),1,mib);
	const sha=b=>createHash('sha1').update(b).digest('hex');
	const hashes=Array.from({length:mib+1},(_,i)=>sha(block(i)));
	const mk=(seq,id)=>({files:[{filename:'data',size:seq.length*len,flags:0,sha_content:id,
		chunks:seq.map((i,k)=>({offset:k*len,cb_original:len,cb_compressed:len,sha:hashes[i]}))}]});
	const plan=buildPlan(mk(order,'initial'),mk(target,'target'));
	const sched=schedule(plan);
	const lookup=new Map(hashes.map((h,i)=>[h,i]));
	const dl={chunk:async hash=>Buffer.from(block(lookup.get(hash)))};
	const write=(fd,buf,pos)=>{
		for(let n=0;n<buf.length;) {
			const w=fs.writeSync(fd,buf,n,buf.length-n,pos+n);
			if(!w) throw Error('short benchmark write');
			n+=w;
		}
	};
	try {
		for(let p=0;p<pairs;p++) for(const engine of (p%2?[...engines].reverse():engines)) {
			for(const name of fs.readdirSync(state)) fs.unlinkSync(path.join(state,name));
			const all=fs.openSync(file,'w');
			try { for(const i of order) write(all,block(i),i*len); fs.fsyncSync(all); }
			finally { fs.closeSync(all); }
			const job={depot:1,oldId:'1',newId:'2',dir:state,plan,sched};
			const profile={}, start=performance.now(), cpu=process.cpuUsage();
			await patchDepot(null,{dir:root},job,()=>{},dl,{engine,profile,nativePath,width,readers});
			const ms=performance.now()-start, usage=process.cpuUsage(cpu);
			const fd=fs.openSync(file,'r'), actual=Buffer.alloc(len);
			try {
				for(let i=0;i<mib;i++) {
					let n=0;
					while(n<len){ const r=fs.readSync(fd,actual,n,len-n,i*len+n);if(!r) throw Error('short read');n+=r; }
					if(!actual.equals(block(target[i]))) throw Error('fixture mismatch at block '+i);
				}
			} finally { fs.closeSync(fd); }
			console.log('BENCH '+JSON.stringify({pair:p+1,mib,engine,width,readers,ms,MiBs:mib*1000/ms,cpu:usage,maxRssKiB:process.resourceUsage().maxRSS,stagesMs:profile}));
		}
	} finally {
		for(const name of fs.readdirSync(state)) fs.unlinkSync(path.join(state,name));
		fs.rmdirSync(state); if(fs.existsSync(file)) fs.unlinkSync(file);fs.rmdirSync(root);
	}
})().catch(e=>{ console.error(e);process.exitCode=1; });
