const test = require('node:test');
const assert = require('node:assert/strict');
const {resolveTargets} = require('./patcher');
test('resolves DLC depots via their own app and rejects foreign DLC', () => {
	const game = {app: 10, branch: 'public', depots: [{depot: 11}, {depot: 20}]};
	const info = {extended:{listofdlc:'20'},depots:{11:{manifests:{public:{gid:'111'}}}}};
	const dlc = {common:{parent:'10'},depots:{20:{dlcappid:'20',manifests:{public:{gid:'222'}}}}};
	assert.deepEqual([...resolveTargets(game,info,{20:{appinfo:dlc}})], [[11,{id:'111',owner:10}],[20,{id:'222',owner:20}]]);
	assert.throws(() => resolveTargets(game,info,{20:{appinfo:{...dlc,common:{parent:'12'}}}}), /Missing target/);
});
