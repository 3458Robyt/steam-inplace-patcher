'use strict';
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');

async function run({exe,root,steps,start,budget,width=128,fetch,sync,guard,progress}) {
	const names=new Map();
	const index=name=>{
		const k=name.replaceAll('\\','/').toLowerCase();
		if (!names.has(k)) names.set(k,names.size);
		return names.get(k);
	};
	const byId=new Map();
	const wire=steps.map(({op,stash,fromStash})=>{
		byId.set(op.id,op);
		return {id:op.id,file:index(op.file),offset:op.offset,len:op.len,sha:op.sha,
			src:op.src?{file:index(op.src.file),offset:op.src.offset}:null,
			stash:!!stash,reuse:!!fromStash,download:op.type==='download'};
	});
	const payload=JSON.stringify({version:1,root,files:[...names.keys()],steps:wire,start,budget,width})+'\n';
	if(Buffer.byteLength(payload)>=64*2**20) throw Error('Native worker plan too large');
	const child=spawn(exe,[],{windowsHide:true,stdio:['pipe','pipe','pipe']});
	const closed=new Promise(resolve=>{
		child.once('error',error=>resolve({error}));
		child.once('close',(code,signal)=>resolve({code,signal}));
	});
	let diagnostic='';
	child.stdin.on('error',()=>{}); // close result reports why the worker quit
	child.stderr.setEncoding('utf8').on('data',data=>{diagnostic=(diagnostic+data).slice(-2048);});
	const messages=createInterface({input:child.stdout,crlfDelay:Infinity});
	const send=buf=>new Promise((resolve,reject)=>child.stdin.write(buf,e=>e?reject(e):resolve()));
	let done=false,checkpoint=start;
	try {
		await send(payload);
		for await (const line of messages) {
			const msg=JSON.parse(line);
			if (done) throw Error('Native worker sent an event after completion');
			if (msg.done===true) {
				if (checkpoint!==steps.length) throw Error('Native worker ended before final checkpoint');
				done=true;
				child.stdin.end();
			} else if (Number.isSafeInteger(msg.need)) {
				const op=byId.get(msg.need);
				if(!op || op.len!==msg.len || op.sha!==msg.sha) throw Error('Native worker requested an invalid block');
				const buf=await fetch(op);
				if(buf?.length!==op.len) throw Error('Invalid replacement chunk length');
				await send(buf);
			} else if(Number.isSafeInteger(msg.bytes) && msg.bytes>=0 && msg.bytes<=budget) {
				progress(msg.bytes);
				if(msg.step!==undefined) {
					if(!Number.isSafeInteger(msg.step)||msg.step<=checkpoint||msg.step>steps.length||
						((msg.step-1)%2000!==0&&msg.step!==steps.length)) throw Error('Invalid native checkpoint');
					await sync(msg.step,new Set());
					checkpoint=msg.step;
					await guard();
					await send(Buffer.from([1]));
				}
			} else throw Error('Unknown native worker event');
		}
		const {code,error,signal}=await closed;
		if(error) throw error;
		if(!done||code!==0) throw Error('Native patch worker exited ('+(signal||code)+'): '+diagnostic.trim());
	} finally {
		messages.close();
		child.stdin.destroy();
		if(child.exitCode===null && child.signalCode===null) child.kill();
		await closed;
	}
}
module.exports={run};
