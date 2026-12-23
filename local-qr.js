'use strict';
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const qr = require('qrcode');

async function showLocalQr(challenge) {
	const url = new URL(challenge);
	if (url.protocol !== 'https:' || url.host !== 's.team' || !url.pathname.startsWith('/q/') ||
		url.username || url.password) throw new Error('Unexpected Steam QR challenge URL');
	const svg = await qr.toString(challenge, {type: 'svg', width: 360, margin: 4, errorCorrectionLevel: 'M'});
	const route = '/' + randomUUID();
	const server = http.createServer((req, res) => {
		if (req.method !== 'GET' || req.url !== route || req.headers.host !== host) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, {
			'content-type': 'image/svg+xml',
			'cache-control': 'no-store',
			'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
			'referrer-policy': 'no-referrer',
			'x-content-type-options': 'nosniff',
		}).end(svg);
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	const host = '127.0.0.1:' + server.address().port;
	return {page: 'http://' + host + route, close: () => server.close()};
}
module.exports = {showLocalQr};
