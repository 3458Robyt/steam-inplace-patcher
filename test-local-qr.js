const test = require('node:test');
const assert = require('node:assert/strict');
const {showLocalQr} = require('./local-qr');

test('QR is served only on its private loopback route, without persistence', async () => {
	await assert.rejects(showLocalQr('https://example.com/q/test'), /Unexpected/);
	const page = await showLocalQr('https://s.team/q/test');
	try {
		const url = new URL(page.page);
		assert.equal(url.hostname, '127.0.0.1');
		assert.equal((await fetch(url.origin)).status, 404);
		const res = await fetch(url);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		assert.match(await res.text(), /<svg/);
	} finally { page.close(); }
});
