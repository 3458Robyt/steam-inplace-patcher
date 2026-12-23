const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {Downloader, downloadAll} = require('./patcher');
const digest = b => createHash('sha1').update(b).digest('hex');

test('failed CDN host is skipped on retry', async () => {
	const data = Buffer.from('good'), calls = [];
	const dl = new Downloader({
		getContentServers: async () => ({servers:[{Host:'bad'},{Host:'good'}]}),
		downloadChunk: async (_app, _depot, _sha, server) => {
			calls.push(server.Host);
			if (server.Host === 'bad') throw new Error('Request timed out');
			return {chunk:data};
		}
	}, 1, 2, async () => {});
	assert.deepEqual(await dl.chunk(digest(data)), data);
	assert.deepEqual(calls, ['bad','good']);
});

test('download error checkpoints successful chunks for retry', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ark-stash-test-'));
	const a = Buffer.from('one'), b = Buffer.from('two');
	const ops = [a,b].map(buf => ({type:'download',sha:digest(buf),len:buf.length,compressed:buf.length}));
	const job = {dir, newId:'99', sched:{ops}};
	await assert.rejects(downloadAll({chunk: async sha => {
		if (sha === digest(a)) return a;
		throw new Error('Request timed out');
	}}, job), /Request timed out/);
	const asked = [];
	const result = await downloadAll({chunk: async sha => {asked.push(sha); return b}}, job);
	await result.fh.close();
	assert.deepEqual(asked, [digest(b)]);
	assert.equal(Object.keys(result.index).length, 2);
	for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir,name));
	fs.rmdirSync(dir);
});
