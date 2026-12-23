'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {PassThrough,Writable}=require('node:stream');
const path=require('node:path');
const {choose,defaultState}=require('./launch-menu');

function simulate(option, confirmation) {
	const input=new PassThrough();
	const seen=[];
	const output=new Writable({write(chunk,encoding,done) {
		const msg=chunk.toString();
		seen.push(msg);
		if(msg.includes('Elige')) setImmediate(()=>input.write(option+'\n'));
		if(msg.includes('Continuar')) setImmediate(()=>input.write(confirmation+'\n'));
		done();
	}});
	return choose('test-state',input,output).then(result=>({result,screen:seen.join('')}));
}

test('menu checks without confirmation and exits on 0',async()=>{
	assert.deepEqual((await simulate('1')).result,['check','2399830']);
	assert.deepEqual((await simulate('0')).result,[]);
});
test('menu requires explicit confirmation for ARK-only apply',async()=>{
	assert.deepEqual((await simulate('2','')).result,[]);
	assert.deepEqual((await simulate('2','n')).result,[]);
	assert.deepEqual((await simulate('2','s')).result,['apply','2399830']);
});
test('default state keeps a predictable per-user folder',()=>{
	const base=path.resolve('profile');
	assert.equal(defaultState({LOCALAPPDATA:base}),path.join(base,'ARK-Patcher-State'));
	assert.ok(path.isAbsolute(defaultState({LOCALAPPDATA:'relative'})));
});
