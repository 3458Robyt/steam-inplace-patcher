const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {cacheDepotKeys} = require('./session-depot-cache');

test('coalesces concurrent and sequential requests per app/depot within a session', async () => {
	const c = new EventEmitter();
	const calls = [];
	c.getDepotDecryptionKey = async (app, depot) => {
		calls.push([app, depot]);
		return {key: Buffer.from([Number(depot)])};
	};
	cacheDepotKeys(c);
	const keys = await Promise.all(Array.from({length: 1000}, () => c.getDepotDecryptionKey(1, 2)));
	assert.ok(keys.every(k => k.key[0] === 2));
	await c.getDepotDecryptionKey('1', '2');
	await c.getDepotDecryptionKey(1, 3);
	await c.getDepotDecryptionKey(4, 2);
	assert.deepEqual(calls, [[1,2],[1,3],[4,2]]);
	c.emit('disconnected');
	await c.getDepotDecryptionKey(1, 2);
	assert.deepEqual(calls.at(-1), [1,2]);
	assert.equal(calls.length, 4);
});

test('failed lookups are retried and the callback receives the expected buffer', async () => {
	const c = new EventEmitter();
	let calls = 0;
	c.getDepotDecryptionKey = async () => {
		if (++calls === 1) throw Error('temporary failure');
		return {key:Buffer.from('example')};
	};
	cacheDepotKeys(c);
	await assert.rejects(c.getDepotDecryptionKey(1, 2), /temporary/);
	const key = await new Promise((resolve, reject) =>
		c.getDepotDecryptionKey(1, 2, (err, value) => err ? reject(err) : resolve(value)));
	assert.equal(key.toString(), 'example');
	assert.equal(calls, 2);
});
