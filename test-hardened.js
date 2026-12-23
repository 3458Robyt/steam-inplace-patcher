const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {buildPlan, schedule} = require('./plan');
const {patchDepot, fixAcf} = require('./patcher');
const {preflight, backup, checkedPath, parkStaging} = require('./safety');

const hash = data => createHash('sha1').update(data).digest('hex');
function manifest(parts) {
	return {files: [{filename: 'data.bin', size: parts.length, flags: 0, sha_content: hash(parts.join('')),
		chunks: parts.map((x, offset) => ({offset, sha: hash(x), cb_original: 1, cb_compressed: 1}))}]};
}

test('fixture: reject low space, back up saves, resume interrupted in-place patch, commit and isolate staging', async () => {
	const root = fs.mkdtempSync(path.join(__dirname, 'fixture-'));
	const dir = path.join(root, 'game');
	const state = path.join(root, 'state');
	const file = path.join(root, 'appmanifest_2399830.acf');
	const acf = '"StateFlags" "518"\n"buildid" "100"\n"2399831"\n{\n"manifest" "123"\n"size" "2"\n}';
	fs.mkdirSync(path.join(dir, 'ShooterGame', 'Saved'), {recursive: true});
	const jobDir = path.join(state, 'job');
	fs.mkdirSync(jobDir, {recursive: true});
	fs.writeFileSync(file, acf);
	fs.writeFileSync(path.join(dir, 'ShooterGame', 'Saved', 'world.ark'), 'world');
	fs.writeFileSync(path.join(dir, 'data.bin'), 'ab');
	const game = {dir, state, file, app: 2399830, depots: [{depot: 2399831, size: 2}]};
	const newM = manifest(['b', 'a', 'c']);
	const plan = buildPlan(manifest(['a','b']), newM);
	const job = {newId: '456', depot: 2399831, dir: jobDir, plan, sched: schedule(plan), newM};
	assert.throws(() => preflight(game, [job], () => [{len: 1}], () => 0), /Insufficient/);
	assert.throws(() => checkedPath(dir, '../outside'), /Unsafe/);
	const plannedState = path.join(state, 'not-created');
	assert.equal(preflight({...game, state: plannedState}, [job], () => [{len: 1}], () => 3 * 2 ** 30)[0].required, 2 * 2 ** 30 + 7);
	assert.ok(!fs.existsSync(plannedState));
	const snapshot = backup(game);
	assert.equal(fs.readFileSync(path.join(snapshot, 'Saved', 'world.ark'), 'utf8'), 'world');
	assert.equal(fs.readFileSync(path.join(snapshot, path.basename(file)), 'utf8'), acf);
	const dl = {chunk: async sha => Buffer.from(['a','b','c'].find(x => hash(x) === sha))};
	await assert.rejects(patchDepot(null, game, job, () => {}, {
		chunk: async () => Buffer.from('x'),
	}), /Invalid downloaded chunk/);
	assert.equal(fs.readFileSync(path.join(dir, 'data.bin'), 'utf8'), 'ab');
	assert.equal(fs.readFileSync(file, 'utf8'), acf);
	let checks = 0;
	await assert.rejects(patchDepot(null, game, job, () => {
		if (++checks === 2) throw Error('simulated interruption');
	}, dl), /simulated interruption/);
	assert.equal(fs.readFileSync(file, 'utf8'), acf);
	await patchDepot(null, game, job, () => {}, dl);
	assert.equal(fs.readFileSync(path.join(dir, 'data.bin'), 'utf8'), 'bac');
	assert.equal(fs.readFileSync(file, 'utf8'), acf);
	const libs = ['c', 'd'].map(x => path.join(root, x));
	for (const lib of libs) {
		for (const id of ['2399830', '999']) fs.mkdirSync(path.join(lib, 'steamapps', 'downloading', id), {recursive: true});
	}
	parkStaging(libs, game.app, snapshot);
	for (const lib of libs) {
		assert.ok(fs.existsSync(path.join(lib, 'steamapps', 'downloading', '999')));
		assert.ok(fs.existsSync(path.join(lib, 'steamapps', 'ark-patcher-' + path.basename(snapshot), '2399830')));
	}
	fixAcf(game, [job], '200');
	const result = fs.readFileSync(file, 'utf8');
	assert.match(result, /"buildid" "200"/);
	assert.match(result, /"manifest" "456"\s+"size" "3"/);
});
