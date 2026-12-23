// In-place updater for Steam games.
// Rewrites changed files in place instead of staging a full copy, so a huge game needs a few GB free instead of its full size.
//
//   steam-inplace-patcher.exe                 pick a game in the browser and update it
//   node patcher.js plan   <appid>            offline: what would change
//   node patcher.js apply  <appid>            log in, download new chunks, patch in place, verify, update Steam's app manifest
//   node patcher.js verify <appid>            check every changed file chunk by chunk and repair mismatches
//   node patcher.js list                      installed games
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const {execSync} = require('child_process');
const {loadManifest, buildPlan, schedule} = require('./plan.js');
const gui = require('./gui.js');

// as a single .exe, keep state next to the exe
const SEA = require('node:sea').isSea();
const HERE = SEA ? path.dirname(process.execPath) : __dirname;
const MENU = SEA && process.argv.length === 2 && process.stdin.isTTY;
const launcher = require('./launch-menu');
const debug = require('./debug.js').createDebug([], HERE);
if (debug.enabled) {
	console.log('Debug log:', debug.file);
	debug.write('startup', {node: process.version, platform: process.platform, arch: process.arch, sea: require('node:sea').isSea()});
	debug.instrumentCompression(require('steam-user/components/cdn_compression.js'));
	process.on('warning', e => debug.error('warning', e));
}
const STEAM = require.main === module ? findSteam() : null;
const STATE = process.env.ARK_PATCH_STATE || (SEA ? launcher.defaultState() : path.join(HERE, 'state'));
const STATE_CONFIGURED = SEA || !!process.env.ARK_PATCH_STATE;
const {checkedPath, preflight, backup, parkStaging, atomicWrite} = require('./safety');

const sha1 = buf => crypto.createHash('sha1').update(buf).digest('hex');
const gib = n => (n / 2 ** 30).toFixed(2) + ' GiB';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => {
	console.log(new Date().toLocaleTimeString(), ...a);
	debug.write('message', {message: a.join(' ')});
	gui.set({message: a.join(' ')});
};


function findSteam() {
	try {
		const out = execSync('reg query HKCU\\Software\\Valve\\Steam /v SteamPath', {encoding: 'utf8'});
		const p = out.match(/SteamPath\s+REG_SZ\s+(.+)/)[1].trim().replace(/\//g, '\\');
		if (fs.existsSync(p)) return p;
	} catch (e) {}
	return 'C:\\Program Files (x86)\\Steam';
}

function libraries() {
	const vdf = `${STEAM}\\steamapps\\libraryfolders.vdf`;
	const libs = fs.existsSync(vdf) ? [...fs.readFileSync(vdf, 'utf8').matchAll(/"path"\s+"([^"]+)"/g)].map(m => m[1].replace(/\\\\/g, '\\')) : [];
	const seen = new Set();
	return [STEAM, ...libs].filter(l => {
		const k = l.toLowerCase();
		if (seen.has(k)) return false;
		seen.add(k);
		return fs.existsSync(`${l}\\steamapps`);
	});
}

// ---------- installed games / app manifests ----------

function parseAcf(file) {
	const text = fs.readFileSync(file, 'utf8');
	const field = name => (text.match(new RegExp(`"${name}"\\s+"([^"]*)"`)) || [])[1];
	const depots = [];
	const block = text.match(/"InstalledDepots"\s*\{([\s\S]*?)\n\t\}/);
	if (block) {
		for (const m of block[1].matchAll(/"(\d+)"\s*\{\s*"manifest"\s+"(\d+)"\s*"size"\s+"(\d+)"/g)) {
			depots.push({depot: Number(m[1]), manifest: m[2], size: Number(m[3])});
		}
	}
	const beta = (text.match(/"UserConfig"\s*\{[^}]*?"BetaKey"\s+"([^"]*)"/) || [])[1];
	return {
		text, file, depots,
		app: Number(field('appid')),
		name: field('name'),
		installdir: field('installdir'),
		buildid: field('buildid'),
		target: field('TargetBuildID'),
		stateFlags: Number(field('StateFlags') || 0),
		sizeOnDisk: Number(field('SizeOnDisk') || 0),
		branch: beta || 'public',
	};
}

function listGames() {
	const games = [];
	for (const lib of libraries()) {
		for (const n of fs.readdirSync(`${lib}\\steamapps`).filter(n => /^appmanifest_\d+\.acf$/.test(n))) {
			try {
				const a = parseAcf(`${lib}\\steamapps\\${n}`);
				if (!a.depots.length) continue;
				games.push({
					app: a.app, name: a.name, lib, gb: +(a.sizeOnDisk / 2 ** 30).toFixed(1),
					// StateFlags bit 2 = update required (Steam already knows about a newer build)
					updatePending: !!(a.stateFlags & 2) || (a.target && a.target !== '0' && a.target !== a.buildid),
				});
			} catch (e) {}
		}
	}
	return games.sort((a, b) => (b.updatePending - a.updatePending) || b.gb - a.gb);
}

function openGame(app) {
	for (const lib of libraries()) {
		const file = `${lib}\\steamapps\\appmanifest_${app}.acf`;
		if (fs.existsSync(file)) {
			const acf = parseAcf(file);
			if (acf.app !== app || !acf.depots.length) throw new Error('Invalid local Steam app manifest');
			checkedPath(path.join(lib, 'steamapps', 'common'), acf.installdir);
			return {...acf, lib, dir: `${lib}\\steamapps\\common\\${acf.installdir}`, state: path.join(STATE, String(app))};
		}
	}
	throw new Error(`App ${app} is not installed in any Steam library`);
}

// ---------- Steam process ----------

function requireClosed() {
	const out = execSync('tasklist /FO CSV /NH', {encoding: 'utf8', timeout: 15000});
	if (/"(?:steam|ArkAscended(?:_BE)?)\.exe"/i.test(out)) throw new Error('Exit ARK and Steam manually');
}

function progress(label, total) {
	let doneBytes = 0, last = 0;
	const start = Date.now();
	return {
		add(n) {
			doneBytes += n;
			gui.add(label, n);
			const now = Date.now();
			if (now - last < 3000 && doneBytes < total) return;
			last = now;
			const rate = doneBytes / Math.max(1, (now - start) / 1000);
			const eta = rate > 0 ? Math.round((total - doneBytes) / rate / 60) : '?';
			const message = `${label}: ${gib(doneBytes)} / ${gib(total)} (${(100 * doneBytes / total).toFixed(1)}%), ${(rate / 2 ** 20).toFixed(0)} MiB/s, ~${eta} min left`;
			log(message);
		},
	};
}

// ---------- Steam login ----------

async function login() {
	const SteamUser = require('steam-user');
	const {cacheDepotKeys} = require('./session-depot-cache');
	const client = new SteamUser({enablePicsCache: false, autoRelogin: false, dataDirectory: null});
	client.on('error', e => {
		debug.error('steam-error', e);
		log('Steam error:', e.message);
	});

	const refreshToken = await qrLogin();

	await new Promise((resolve, reject) => {
		client.once('loggedOn', resolve);
		client.once('error', reject);
		client.logOn({refreshToken, logonID: 0x41524B});
	});
	cacheDepotKeys(client);
	log('Logged in to Steam as', client.steamID.getSteamID64());
	return client;
}

async function qrLogin() {
	const {LoginSession, EAuthTokenPlatformType} = require('steam-session');
	const {showLocalQr} = require('./local-qr');
	const session = new LoginSession(EAuthTokenPlatformType.SteamClient);
	session.loginTimeout = 5 * 60 * 1000;
	let qrPage;
	const authenticated = new Promise((resolve, reject) => {
		session.on('remoteInteraction', () => log('QR scanned, confirm the login in the Steam app...'));
		session.once('authenticated', () => resolve(session.refreshToken));
		session.once('timeout', () => reject(new Error('QR login timed out, run again')));
		session.once('error', reject);
	});
	// Attach immediately so a transport error during QR creation is not unhandled.
	authenticated.catch(() => {});
	try {
		const {qrChallengeUrl} = await session.startWithQR();
		qrPage = await showLocalQr(qrChallengeUrl);
		console.log('Open the local QR page in your browser, then scan it in Steam Guard:');
		console.log(qrPage.page);
		if (MENU) launcher.openQr(qrPage.page);
		return await authenticated;
	} finally {
		qrPage?.close();
		session.cancelLoginAttempt();
	}
}

// ---------- manifests ----------

// latest manifest id per installed depot, from Steam (online) or the newest one in depotcache (offline)
function resolveTargets(game, info, dlcs) {
	const allowed = new Set(String(info.extended?.listofdlc || '').split(',').map(Number));
	return new Map(game.depots.map(({depot}) => {
		let entry = info.depots[depot];
		let owner = game.app;
		if (!entry && allowed.has(depot)) {
			const dlc = dlcs[depot]?.appinfo;
			const candidate = dlc?.depots?.[depot];
			if (Number(dlc?.common?.parent) === game.app && Number(candidate?.dlcappid) === depot) {
				entry = candidate;
				owner = depot;
			}
		}
		const m = entry?.manifests?.[game.branch];
		const id = typeof m === 'object' && m !== null ? m.gid : m;
		if (!/^\d+$/.test(String(id))) throw new Error('Missing target manifest for installed depot ' + depot);
		return [depot, {id: String(id), owner}];
	}));
}

async function latestManifests(client, game) {
	const latest = new Map();
	const owners = new Map();
	let buildid = game.target;
	if (client) {
		const {apps} = await client.getProductInfo([game.app], [], true);
		const info = apps[game.app]?.appinfo;
		if (!info?.depots) throw new Error('No depot info for installed game');
		const branch = info.depots.branches?.[game.branch];
		if (!branch) throw new Error('Installed branch is not available');
		buildid = branch.buildid;
		if (game.target && game.target !== '0' && String(buildid) !== game.target) {
			throw new Error('Steam now offers another build. Refresh the pending update in the official client before continuing.');
		}
		const allowed = new Set(String(info.extended?.listofdlc || '').split(',').map(Number));
		const missing = game.depots.filter(d => !info.depots[d.depot] && allowed.has(d.depot)).map(d => d.depot);
		const dlcs = missing.length ? (await client.getProductInfo(missing, [], true)).apps : {};
		for (const [depot, target] of resolveTargets(game, info, dlcs)) {
			latest.set(depot, target.id);
			owners.set(depot, target.owner);
		}
		log(`${game.name}: installed build ${game.buildid}, latest build ${buildid}${game.branch !== 'public' ? ` (branch ${game.branch})` : ''}`);
	} else {
		const cache = `${STEAM}\\depotcache`;
		const files = fs.existsSync(cache) ? fs.readdirSync(cache) : [];
		for (const d of game.depots) {
			const newest = files.filter(n => n.startsWith(`${d.depot}_`))
				.map(n => [n, fs.statSync(`${cache}\\${n}`).mtimeMs]).sort((a, b) => b[1] - a[1])[0];
			if (newest) latest.set(d.depot, newest[0].slice(String(d.depot).length + 1, -9));
		}
	}
	return {latest, owners, buildid};
}

// from Steam's depotcache when present, else from the CDN (cached in state\<app>)
async function fetchManifest(client, game, depot, id, owner = game.app) {
	let file = `${STEAM}\\depotcache\\${depot}_${id}.manifest`;
	if (!fs.existsSync(file)) {
		file = path.join(game.state, `${depot}_${id}.manifest`);
		if (!fs.existsSync(file)) {
			if (!client) throw new Error(`Manifest ${depot}_${id} not cached locally; run apply to download it`);
			log(`Downloading manifest ${depot}_${id}...`);
			const {manifest} = await client.getRawManifest(owner, depot, id, game.branch);
			fs.writeFileSync(file, manifest);
		}
	}
	try {
		return loadManifest(file);
	} catch (e) {
		// downloaded manifests have encrypted filenames
		const ContentManifest = require('steam-user/components/content_manifest.js');
		const m = ContentManifest.parse(fs.readFileSync(file));
		ContentManifest.decryptFilenames(m, (await client.getDepotDecryptionKey(owner, depot)).key);
		return normalize(m);
	}
}

function normalize(m) {
	for (const f of m.files) {
		f.filename = f.filename.replace(/\//g, '\\');
		f.size = Number(f.size);
		for (const c of f.chunks) c.offset = Number(c.offset);
		f.chunks.sort((a, b) => a.offset - b.offset);
	}
	return m;
}

// one entry per depot that has a newer manifest
async function prepare(client, game) {
	if (client) fs.mkdirSync(game.state, {recursive: true});
	const {latest, owners, buildid} = await latestManifests(client, game);
	const jobs = [];
	for (const d of game.depots) {
		const newId = latest.get(d.depot);
		if (!newId || newId === d.manifest) continue;
		const owner = owners.get(d.depot) || game.app;
		const oldM = await fetchManifest(client, game, d.depot, d.manifest, owner);
		const newM = await fetchManifest(client, game, d.depot, newId, owner);
		const plan = buildPlan(oldM, newM);
		const sched = schedule(plan);
		const dir = path.join(game.state, String(d.depot));
		if (client) fs.mkdirSync(dir, {recursive: true});
		jobs.push({owner, depot: d.depot, oldId: d.manifest, newId, newM, plan, sched, dir});
	}
	return {jobs, buildid};
}

function summary(job) {
	const t = job.plan.totals;
	log(`depot ${job.depot}: ${t.changedFiles} changed files, ${t.unchangedFiles} unchanged`);
	log(`depot ${job.depot}: already in place ${gib(t.keep)}, to shift within the files ${gib(t.move)}, to download ${gib(t.download)} (${gib(t.downloadCompressed)} over the network)`);
	if (job.plan.deleted.length) log(`depot ${job.depot}: files to delete:`, job.plan.deleted.join(', '));
}

const patchBytes = job => job.sched.steps.reduce((s, x) => s + (x.stash ? 0 : x.op.len), 0);

// ---------- downloading ----------

class Downloader {
	constructor(client, app, depot, delay = sleep) {
		Object.assign(this, {client, app, depot, delay, servers: null, pendingServers: null, next: 0, cooldowns: new Map()});
	}
	async loadServers() {
		if (!this.pendingServers) this.pendingServers = this.client.getContentServers(this.app)
			.then(({servers}) => {
				if (!servers?.length) throw new Error('Steam returned no content servers');
				return servers;
			}).finally(() => { this.pendingServers = null; });
		this.servers = await this.pendingServers;
	}
	async chunk(sha) {
		if (!this.servers) await this.loadServers();
		let lastErr;
		for (let attempt = 0; attempt < 12; attempt++) {
			if (attempt && attempt % 4 === 0) await this.loadServers();
			const eligible = this.servers.filter(s => (this.cooldowns.get(s.Host) || 0) <= Date.now());
			const pool = eligible.length ? eligible : this.servers;
			const server = pool[this.next++ % pool.length];
			const details = {app: this.app, depot: this.depot, sha, attempt: attempt + 1,
				server: server.Host, vhost: server.vhost, https: server.https_support};
			const started = Date.now();
			debug.write('chunk-start', details);
			try {
				const {chunk} = await debug.run(details, () => this.client.downloadChunk(this.app, this.depot, sha, server));
				debug.write('chunk-complete', {...details, bytes: chunk.length, elapsedMs: Date.now() - started});
				if (sha1(chunk) !== sha) throw new Error('Downloaded chunk failed integrity check');
				return chunk;
			} catch (e) {
				debug.error('chunk-failed', e, {...details, elapsedMs: Date.now() - started});
				if (debug.enabled) console.error(`[debug] chunk ${sha}, attempt ${attempt + 1}/12, server ${server.Host}: ${e.message}`);
				lastErr = e;
				this.cooldowns.set(server.Host, Date.now() + 60000);
				await this.delay(Math.min(4000, 500 * (attempt + 1)));
			}
		}
		throw new Error(`chunk ${sha} failed: ${lastErr && lastErr.message}`);
	}
}

// chunks to download, deduplicated; the same chunk can be needed at several places
const downloadList = job => [...new Map(job.sched.ops.filter(o => o.type === 'download').map(o => [o.sha, o])).values()];

// Downloads every new chunk into the stash before the game files are touched. Resumable.
async function downloadAll(dl, job) {
	const stashFile = path.join(job.dir, `stash-${job.newId}.bin`);
	const indexFile = path.join(job.dir, `stash-${job.newId}.json`);
	const index = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : {};
	let end = Object.values(index).reduce((m, e) => Math.max(m, e.pos + e.len), 0);
	const fh = await fsp.open(stashFile, fs.existsSync(stashFile) ? 'r+' : 'w+');
	await fh.truncate(end);

	const all = downloadList(job);
	const todo = all.filter(o => !index[o.sha]);
	gui.add('download', all.reduce((s, o) => s + o.compressed, 0) - todo.reduce((s, o) => s + o.compressed, 0));
	const total = todo.reduce((s, o) => s + o.compressed, 0);
	log(`depot ${job.depot}: downloading ${todo.length} chunks (${gib(total)}), ${Object.keys(index).length} already in the stash`);
	const prog = progress('download', total);
	let i = 0, sinceSave = 0;
	const save = () => atomicWrite(indexFile, JSON.stringify(index));
	const worker = async () => {
		while (i < todo.length) {
			const op = todo[i++];
			const data = await dl.chunk(op.sha);
			if (data.length !== op.len || sha1(data) !== op.sha) throw new Error('Invalid downloaded chunk');
			const pos = end;
			end += data.length;
			await writeAt(fh, data, pos);
			index[op.sha] = {pos, len: data.length};
			prog.add(op.compressed);
			if (++sinceSave >= 200) {
				sinceSave = 0;
				await fh.sync();
				save();
			}
		}
	};
	const outcomes = await Promise.allSettled(Array.from({length: 16}, worker));
	const failure = outcomes.find(x => x.status === 'rejected');
	try {
		await fh.sync();
		save();
	} catch (e) { await fh.close(); throw e; }
	if (failure) { await fh.close(); throw failure.reason; }
	return {fh, index};
}

// ---------- patching ----------

async function openGameFile(game, name, handles) {
	const k = name.toLowerCase();
	if (handles.has(k)) return handles.get(k);
	const full = checkedPath(game.dir, name);
	await fsp.mkdir(path.dirname(full), {recursive: true});
	const fh = await fsp.open(full, fs.existsSync(full) ? 'r+' : 'w+');
	handles.set(k, fh);
	return fh;
}

async function readAt(fh, pos, len) {
	const buf = Buffer.allocUnsafe(len);
	let got = 0;
	while (got < len) {
		const {bytesRead} = await fh.read(buf, got, len - got, pos + got);
		if (!bytesRead) break;
		got += bytesRead;
	}
	return got === len ? buf : buf.subarray(0, got);
}

async function writeAt(fh, data, pos) {
	for (let written = 0; written < data.length;) {
		const {bytesWritten} = await fh.write(data, written, data.length - written, pos + written);
		if (!bytesWritten) throw new Error('Short disk write');
		written += bytesWritten;
	}
}

async function patchDepot(client, game, job, guard = requireClosed, dl = new Downloader(client, job.owner || game.app, job.depot), options = {}) {
	const candidate = path.join(job.dir, `checkpoint-${job.newId}.json`);
	const previous = fs.existsSync(candidate) ? JSON.parse(fs.readFileSync(candidate, 'utf8')) : null;
	const engine = options.engine || 'legacy';
	if (!['legacy','window','native'].includes(engine) || (engine==='native' && !options.nativePath)) throw Error('Unknown patch engine');
	if (previous && (previous.engine || 'legacy') !== engine) throw Error('Resume with the same patch engine');
	const window = engine !== 'legacy' ? require('./patch-window') : null;
	if (window && ((options.width!==undefined && (!Number.isInteger(options.width)||options.width<1||options.width>256)) ||
		(options.readers!==undefined && (!Number.isInteger(options.readers)||options.readers<1||options.readers>8)))) {
		throw Error('Invalid patch concurrency settings');
	}
	const spec = window?.validate(job);
	if (previous && (!Number.isSafeInteger(previous.step) || previous.step<0 || previous.step>job.sched.steps.length ||
		(window && (previous.v!==1 || previous.id!==spec.id)))) throw Error('Invalid patch checkpoint');
	const {plan, sched} = job;
	const {fh: stash, index} = await downloadAll(dl, job);
	const fromStash = async sha => {
		const e = index[sha];
		const buf = e && await readAt(stash, e.pos, e.len);
		return buf && sha1(buf) === sha ? buf : dl.chunk(sha);
	};

	const handles = new Map();
	try {
		guard();
		const grown = new Set();
		const checkpoint = candidate;
		const start = previous?.step || 0;
		const record = step => atomicWrite(checkpoint, JSON.stringify(window ? {v:1,engine,id:spec.id,step} : {step}));
		// Claim the engine before any game file is written.
		if (window && !previous) record(0);
		// grow files first so every destination exists
		for (const f of plan.files) {
			const fh = await openGameFile(game, f.filename, handles);
			const {size} = await fh.stat();
			if (size < f.size) { await fh.truncate(f.size); grown.add(fh); }
		}

		if (start) log(`depot ${job.depot}: resuming at step ${start} of ${sched.steps.length}`);
		const memStash = new Map();
		const prog = progress('patch', window ? sched.steps.slice(start).reduce((n,s)=>n+(s.stash?0:s.op.len),0) : patchBytes(job));
		if (window) {
			const open = file => openGameFile(game, file, handles);
			for (const f of new Set(sched.ops.filter(o=>o.src).map(o=>o.src.file))) await open(f);
			await (engine==='native' ? require('./patch-native') : window).run({
				exe:options.nativePath,root:game.dir,width:options.width,readers:options.readers,
				steps:sched.steps,start,budget:spec.budget,open,read:readAt,write:options.write || writeAt,
				fetch:async op => {
					if (op.type==='download') {
						const e=index[op.sha];
						const cached=e && await readAt(stash,e.pos,e.len);
						if (cached?.length===op.len && sha1(cached)===op.sha) return cached;
					}
					return dl.chunk(op.sha);
				},
				sync:async (step,dirty) => {
					for (const h of new Set([...grown,...dirty])) await h.sync();
					record(step);
					grown.clear();
				},
				guard,progress:n=>prog.add(n),profile:options.profile,
			});
		} else
		for (let n = 0; n < sched.steps.length; n++) {
			const {op, stash: toStash, fromStash: useStash} = sched.steps[n];
			if (n < start) {
				if (!toStash) prog.add(op.len);
				continue;
			}
			if (toStash) {
				const src = await openGameFile(game, op.src.file, handles);
				const buf = await readAt(src, op.src.offset, op.len);
				if (sha1(buf) === op.sha) memStash.set(op.id, buf);
				continue;
			}
			const dst = await openGameFile(game, op.file, handles);
			let data;
			if (op.type === 'download') {
				data = await fromStash(op.sha);
			} else if (useStash) {
				data = memStash.get(op.id);
				memStash.delete(op.id);
			} else {
				const src = await openGameFile(game, op.src.file, handles);
				data = await readAt(src, op.src.offset, op.len);
			}
			if (!data || sha1(data) !== op.sha) {
				// source no longer holds the expected data (old file differed, or resuming after a crash)
				const cur = await readAt(dst, op.offset, op.len);
				if (cur.length === op.len && sha1(cur) === op.sha) data = null;
				else { data = await dl.chunk(op.sha); }
			}
			if (data) {
				if (data.length !== op.len || sha1(data) !== op.sha) throw new Error('Invalid patch chunk');
				await writeAt(dst, data, op.offset);
			}
			prog.add(op.len);
			if (n % 2000 === 0) {
				for (const h of handles.values()) await h.sync();
				atomicWrite(checkpoint, JSON.stringify({step: n + 1}));
				guard();
			}
		}
		for (const f of plan.files) {
			const fh = await openGameFile(game, f.filename, handles);
			if (!window || (await fh.stat()).size !== f.size) await fh.truncate(f.size);
			if (window) grown.add(fh);
		}
		for (const h of window ? grown : handles.values()) await h.sync();
		record(sched.steps.length);
		for (const name of plan.deleted) {
			const full = checkedPath(game.dir, name);
			if (fs.existsSync(full)) fs.unlinkSync(full);
		}
	} finally {
		await Promise.allSettled([...handles.values(), stash].map(h => h.close()));
	}
	log(`depot ${job.depot}: patch written and synced.`);
}

// ---------- Steam app manifest ----------

function fixAcf(game, jobs, buildid) {
	const text = fs.readFileSync(game.file, 'utf8');
	const set = (t, k, v) => t.replace(new RegExp(`("${k}"\\s+")[^"]*(")`), (_, prefix, suffix) => prefix + v + suffix);
	let t = text;
	let total = 0;
	for (const d of game.depots) {
		const job = jobs.find(j => j.depot === d.depot);
		if (!job) { total += d.size; continue; }
		const size = job.newM.files.reduce((s, f) => s + (f.flags & 64 ? 0 : f.size), 0);
		total += size;
		t = t.replace(new RegExp(`("${d.depot}"\\s*\\{\\s*"manifest"\\s+")\\d+("\\s*"size"\\s+")\\d+`), (_, prefix, separator) => prefix + job.newId + separator + size);
	}
	for (const [k, v] of Object.entries({
		StateFlags: '4', buildid, TargetBuildID: buildid, UpdateResult: '0', SizeOnDisk: String(total),
		BytesToDownload: '0', BytesDownloaded: '0', BytesToStage: '0', BytesStaged: '0',
		LastUpdated: String(Math.floor(Date.now() / 1000)),
	})) t = set(t, k, v);
	atomicWrite(game.file, t);
	log(`${game.name}: Steam app manifest updated to build ${buildid}`);
}

// ---------- flows ----------

async function update(client, app) {
	const game = openGame(app);
	requireClosed();
	const {jobs, buildid} = await prepare(client, game);
	if (!jobs.length || !/^\d+$/.test(String(buildid))) throw new Error('No valid target build to apply; Steam state unchanged');
	preflight(game, jobs, downloadList);
	requireClosed();
	if (fs.readFileSync(game.file, 'utf8') !== game.text) throw new Error('Steam manifest changed during preparation');
	const snapshot = backup(game);
	log('Backup:', snapshot);
	jobs.forEach(summary);
	gui.setTotals(
		jobs.reduce((s, j) => s + downloadList(j).reduce((a, o) => a + o.compressed, 0), 0),
		jobs.reduce((s, j) => s + patchBytes(j), 0),
		0,
	);
	for (const job of jobs) await patchDepot(client, game, job);

	requireClosed();
	if (fs.readFileSync(game.file, 'utf8') !== game.text) throw new Error('Steam manifest changed during patch');
	parkStaging(libraries(), game.app, snapshot);
	fixAcf(game, jobs, buildid);
	for (const job of jobs) fs.rmSync(job.dir, {recursive: true, force: true});
	log('Update complete. You can start Steam now.');
}

module.exports = {Downloader, downloadAll, resolveTargets, latestManifests, patchDepot, fixAcf, readAt};
if (require.main === module) (async () => {
	const [cmd, arg] = MENU ? await launcher.choose(STATE) : process.argv.slice(2);
	if (MENU && !cmd) return;
	const finish = async () => { if (MENU) await launcher.pause(); process.exit(0); };
	if (cmd === 'list') {
		for (const g of listGames()) console.log(String(g.app).padEnd(9), `${g.gb} GB`.padStart(9), g.updatePending ? ' update pending ' : '                ', g.name);
		return finish();
	}
	if (!['plan', 'check', 'apply'].includes(cmd) || !/^\d+$/.test(arg || '')) {
		console.log('usage: node patcher.js list | plan <appid> | check <appid> | apply <appid>');
		return process.exit(1);
	}
	const app = Number(arg);
	if (cmd === 'check' && (!STATE_CONFIGURED || !path.isAbsolute(STATE))) {
		throw new Error('Set ARK_PATCH_STATE to an absolute scratch path (preferably on D:)');
	}
	if (cmd === 'plan' || cmd === 'check') {
		const game = openGame(app);
		const {jobs} = await prepare(null, game);
		if (!jobs.length) log(`${game.name}: no newer manifest in Steam's depotcache`);
		jobs.forEach(summary);
		const stash = jobs.reduce((n, j) => n + downloadList(j).reduce((m, op) => m + op.len, 0), 0);
		console.log('Cached-plan deduplicated stash:', gib(stash));
		if (cmd === 'check') {
			if (!jobs.length) throw new Error('No cached update to check');
			for (const {volume, available, required} of preflight(game, jobs, downloadList)) {
				console.log(volume, 'available:', gib(available), 'needed with margin:', gib(required));
			}
		}
		return finish();
	}
	if (!STATE_CONFIGURED || !path.isAbsolute(STATE)) throw new Error('Set ARK_PATCH_STATE to an absolute scratch path (preferably on D:)');
	if (app !== 2399830) throw new Error('Apply is limited to ARK: Survival Ascended');
	requireClosed();
	const lock = path.join(openGame(app).lib, 'steamapps', 'ark-patcher.lock');
	const fd = fs.openSync(lock, 'wx');
	let client;
	try {
		client = await login();
		await update(client, app);
	} finally {
		try { if (client) client.logOff(); }
		finally { fs.closeSync(fd); fs.unlinkSync(lock); }
	}
	if (MENU) console.log('ARK actualizado. Ya puedes abrir Steam.');
	await finish();

})().catch(async e => {
	debug.error('fatal', e);
	console.error('\nERROR:', e.message);
	if (MENU) { try { await launcher.pause(); } catch {} }
	process.exit(1);
});
