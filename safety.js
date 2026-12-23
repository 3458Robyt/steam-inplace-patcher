'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

function checkedPath(root, name) {
	const parts = name.split(/[\\/]/);
	if (parts.some(p => !p || p === '.' || p === '..' || /[<>:"|?*]|[. ]$/.test(p) ||
		/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw new Error('Unsafe depot path');
	let file = root;
	for (const p of ['', ...parts]) {
		file = p ? path.join(file, p) : root;
		const st = fs.lstatSync(file, {throwIfNoEntry: false});
		if (st?.isSymbolicLink() || (st?.isFile() && st.nlink !== 1)) throw new Error('Linked depot path: ' + file);
	}
	return file;
}

function treeSize(dir) {
	const st = fs.lstatSync(dir);
	if (st.isSymbolicLink()) throw new Error('Linked backup path: ' + dir);
	if (st.isFile()) return st.size;
	if (!st.isDirectory()) throw new Error('Unsupported backup path: ' + dir);
	return fs.readdirSync(dir).reduce((n, file) => n + treeSize(path.join(dir, file)), 0);
}

function saveDir(game) { return checkedPath(game.dir, 'ShooterGame/Saved'); }

function existingDirectory(dir) {
	let candidate = path.resolve(dir);
	while (!fs.existsSync(candidate)) {
		const parent = path.dirname(candidate);
		if (parent === candidate) throw new Error('Storage volume is unavailable: ' + dir);
		candidate = parent;
	}
	if (!fs.statSync(candidate).isDirectory()) throw new Error('Storage path is not a directory: ' + candidate);
	return fs.realpathSync(candidate);
}

function preflight(game, jobs, downloadList, getFree = dir => {
	const {bsize, bavail} = fs.statfsSync(dir, {bigint: true});
	return Number(bsize * bavail);
}) {
	const volumes = new Map();
	function add(dir, bytes) {
		dir = existingDirectory(dir);
		const root = path.parse(dir).root.toLowerCase();
		volumes.set(root, {dir, bytes: bytes + (volumes.get(root)?.bytes || 0)});
	}
	const saves = saveDir(game);
	add(game.state, fs.existsSync(saves) ? treeSize(saves) : 0);
	add(game.dir, 0);
	for (const j of jobs) {
		add(game.state, downloadList(j).reduce((n, op) => n + op.len, 0));
		for (const f of j.plan.files) {
			const file = checkedPath(game.dir, f.filename);
			const old = fs.statSync(file, {throwIfNoEntry: false});
			if (old && !old.isFile()) throw new Error('Expected a regular game file: ' + file);
			add(game.dir, Math.max(0, f.size - (old?.size || 0)));
		}
		for (const name of j.plan.deleted) checkedPath(game.dir, name);
		const sources = new Set();
		for (const op of j.sched.ops) if (op.src) sources.add(op.src.file);
		for (const name of sources) checkedPath(game.dir, name);
	}
	return [...volumes].map(([volume, {dir, bytes}]) => {
		const available = getFree(dir);
		const required = bytes + 2 * 2 ** 30;
		if (available < required) throw new Error('Insufficient free space on ' + volume);
		return {volume, available, required};
	});
}

function backup(game) {
	const dest = fs.mkdtempSync(path.join(game.state, 'backup-'));
	const saved = saveDir(game);
	if (fs.existsSync(saved)) {
		treeSize(saved);
		fs.cpSync(saved, path.join(dest, 'Saved'), {recursive: true, force: false, errorOnExist: true});
	}
	fs.copyFileSync(game.file, path.join(dest, path.basename(game.file)), fs.constants.COPYFILE_EXCL);
	return dest;
}

function atomicWrite(target, data) {
	const tmp = target + '.' + randomUUID() + '.tmp';
	const fd = fs.openSync(tmp, 'wx');
	try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); }
	finally { fs.closeSync(fd); }
	fs.renameSync(tmp, target);
}

function parkStaging(libraries, app, snapshot) {
	for (const lib of libraries) {
		const apps = path.join(lib, 'steamapps');
		const dir = path.join(apps, 'downloading');
		if (!fs.existsSync(dir)) continue;
		const owned = fs.readdirSync(dir).filter(n => n === String(app) || n.startsWith('state_' + app + '_'));
		if (!owned.length) continue;
		const dest = path.join(apps, 'ark-patcher-' + path.basename(snapshot));
		fs.mkdirSync(dest);
		for (const name of owned) fs.renameSync(path.join(dir, name), path.join(dest, name));
	}
}
module.exports = {checkedPath, preflight, backup, parkStaging, atomicWrite};
