'use strict';

// HTTP/2 on the HTTPS port: browsers send all the requests of a page over one connection. HTTP/1.1 clients and
// WebSockets use the same port as before, and the apps are still asked over HTTP/1.1.

const Test = require('node:test');
const Assert = require('node:assert/strict');
const Fs = require('node:fs');
const Path = require('node:path');
const Tls = require('node:tls');
const Http2 = require('node:http2');
const Zlib = require('node:zlib');
const Guard = require('../lib/guard');
const { proxy: start, backend: makebackend, request, selfsigned, tmpdir } = require('./helpers');

// One HTTP/2 connection to the proxy, as "secure.test"
function connect(port, ca, servername) {
	return Http2.connect('https://' + (servername || 'secure.test') + ':' + port, { ca, lookup: (host, options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]) });
}

// options: { method, path, authority, headers, body (a Buffer, or an array of parts sent one by one without a length) }
function ask(session, options) {
	options = options || {};
	return new Promise((resolve, reject) => {
		const headers = Object.assign({ ':method': options.method || 'GET', ':path': options.path || '/' }, options.headers);
		if (options.authority)
			headers[':authority'] = options.authority;
		const stream = session.request(headers, { endStream: options.body == null });
		const chunks = [];
		let answer = null;
		stream.on('response', value => answer = value);
		stream.on('data', chunk => chunks.push(chunk));
		stream.on('error', reject);
		stream.on('end', () => {
			const body = Buffer.concat(chunks);
			let json = null;
			try {
				json = JSON.parse(body.toString('utf8'));
			} catch {}
			resolve({ status: answer[':status'], headers: answer, body, text: body.toString('utf8'), json });
		});
		if (Array.isArray(options.body)) {
			const parts = options.body.slice();
			const next = () => parts.length ? stream.write(parts.shift(), () => setTimeout(next, 10)) : stream.end();
			next();
		} else if (options.body != null)
			stream.end(options.body);
	});
}

Test('HTTP/2', async function(t) {

	const backend = await makebackend();
	const target = '127.0.0.1:' + backend.port;
	const data = tmpdir();
	const cert = selfsigned(Path.join(data, 'certs'), 'secure.test', ['secure.test', 'other.test', 'private.test']);
	// An app that sends a lot of text without compressing it, and one that never answers
	const Http = require('node:http');
	const text = Http.createServer((req, res) => {
		if (req.url === '/never')
			return;
		res.writeHead(200, { 'content-type': 'text/html', connection: 'keep-alive', 'keep-alive': 'timeout=5', 'transfer-encoding': 'chunked' });
		res.end('<p>' + 'text '.repeat(1000) + '</p>');
	});
	await new Promise(resolve => text.listen(0, '127.0.0.1', resolve));

	const proxy = await start({ data, maxupload: 1 }, [
		{ id: 'secure', hosts: ['https://secure.test'], target, cert: 'custom' },
		{ id: 'other', hosts: ['https://other.test'], target: '127.0.0.1:' + text.address().port, cert: 'custom' },
		{ id: 'private', hosts: ['https://private.test'], target, cert: 'custom', auth: [{ user: 'ana', hash: Guard.hash('right') }] },
		{ id: 'plain', hosts: ['plain.test'], target }
	]);
	proxy.manager.stop();
	const port = proxy.ports.https;
	const session = connect(port, cert.cert);
	t.after(async () => {
		session.destroy();
		await proxy.stop();
		backend.close();
		text.close();
	});

	await t.test('a request reaches the app as an HTTP/1.1 one', async function() {
		const res = await ask(session, { path: '/api/list?page=2', headers: { 'x-forwarded-for': '1.2.3.4', cookie: 'a=1' } });
		Assert.equal(res.status, 200);
		Assert.equal(session.alpnProtocol, 'h2');
		Assert.equal(res.json.url, '/api/list?page=2');
		Assert.equal(res.json.method, 'GET');
		// The name the proxy routed by, the client as the proxy saw it, and nothing of HTTP/2 itself
		Assert.equal(res.json.headers.host, 'secure.test:' + port);
		Assert.equal(res.json.headers['x-forwarded-proto'], 'https');
		Assert.equal(res.json.headers['x-forwarded-for'], '127.0.0.1');
		Assert.equal(res.json.headers.cookie, 'a=1');
		Assert.deepEqual(Object.keys(res.json.headers).filter(name => name[0] === ':'), []);
		// What the app answers for its own connection never reaches an HTTP/2 client
		Assert.equal(res.headers.connection, undefined);
		Assert.deepEqual(res.headers['set-cookie'], ['a=1', 'b=2']);
	});

	await t.test('a body with a length, and one sent in parts without it', async function() {
		const sized = await ask(session, { method: 'POST', path: '/upload', body: Buffer.alloc(5000, 'x'), headers: { 'content-length': '5000' } });
		Assert.deepEqual([sized.status, sized.json.size, sized.json.method], [200, 5000, 'POST']);
		const parts = await ask(session, { method: 'POST', path: '/upload', body: [Buffer.alloc(700, 'a'), Buffer.alloc(800, 'b'), Buffer.alloc(900, 'c')] });
		Assert.deepEqual([parts.status, parts.json.size], [200, 2400]);
		Assert.equal(parts.json.headers['transfer-encoding'], 'chunked');
		// A request that only looks like one with a body
		const empty = await ask(session, { method: 'DELETE', path: '/item/7' });
		Assert.deepEqual([empty.status, empty.json.size, empty.json.method], [200, 0, 'DELETE']);
	});

	await t.test('the upload limit', async function() {
		const big = await ask(session, { method: 'POST', body: Buffer.alloc(2 * 1024 * 1024), headers: { 'content-length': String(2 * 1024 * 1024) } });
		Assert.equal(big.status, 413);
		const unsized = await ask(session, { method: 'POST', body: [Buffer.alloc(600 * 1024), Buffer.alloc(600 * 1024)] });
		Assert.equal(unsized.status, 413);
		// The connection goes on for the next request
		Assert.equal((await ask(session)).status, 200);
	});

	await t.test('many requests at once over one connection', async function() {
		Assert.equal(session.remoteSettings.maxConcurrentStreams, 64);
		const answers = await Promise.all(Array.from({ length: 150 }, (item, index) => ask(session, { path: '/file/' + index })));
		Assert.ok(answers.every(res => res.status === 200));
		Assert.deepEqual(answers.map(res => res.json.url), Array.from({ length: 150 }, (item, index) => '/file/' + index));
	});

	await t.test('another site of the same certificate on the same connection is refused', async function() {
		// A browser may send it there (the certificate covers the name): 421 makes it open a connection of its own
		Assert.equal((await ask(session, { authority: 'other.test:' + port })).status, 421);
		const own = connect(port, cert.cert, 'other.test');
		const res = await ask(own, { headers: { 'accept-encoding': 'gzip, br' } });
		own.close();
		// Text that the app did not compress, compressed by the proxy; without the headers of the app's connection
		Assert.equal(res.status, 200);
		Assert.equal(res.headers['content-encoding'], 'br');
		Assert.equal(res.headers['transfer-encoding'], undefined);
		Assert.equal(res.headers['keep-alive'], undefined);
		Assert.match(Zlib.brotliDecompressSync(res.body).toString(), /^<p>text text /);
	});

	await t.test('the answers of the proxy itself', async function() {
		const unknown = await ask(session, { authority: 'nobody.test' });
		// Not the site of this connection: refused before it is looked up
		Assert.equal(unknown.status, 421);
		const own = connect(port, cert.cert, 'private.test');
		const asked = await ask(own);
		Assert.equal(asked.status, 401);
		Assert.match(asked.headers['www-authenticate'], /^Basic realm="private\.test"/);
		Assert.equal(asked.headers.connection, undefined);
		const right = await ask(own, { headers: { authorization: 'Basic ' + Buffer.from('ana:right').toString('base64') } });
		Assert.equal(right.status, 200);
		// The app of a protected site never sees the password
		Assert.equal(right.json.headers.authorization, undefined);
		own.close();
	});

	await t.test('a request that is cancelled does not end the connection or the proxy', async function() {
		const own = connect(port, cert.cert, 'other.test');
		await new Promise(resolve => {
			const stream = own.request({ ':path': '/never' });
			stream.on('error', () => {});
			stream.on('close', resolve);
			setTimeout(() => stream.close(Http2.constants.NGHTTP2_CANCEL), 100);
		});
		Assert.equal((await ask(own, { headers: { 'accept-encoding': 'identity' } })).status, 200);
		own.close();
		await new Promise(resolve => setTimeout(resolve, 100));
		Assert.equal(proxy.httpCapacity.active, 0);
	});

	await t.test('HTTP/1.1 and WebSockets on the same port', async function() {
		const res = await request({ port, secure: true, host: 'secure.test', servername: 'secure.test', ca: cert.cert });
		Assert.equal(res.status, 200);
		Assert.equal(res.json.headers['x-forwarded-proto'], 'https');
		const upgraded = await new Promise((resolve, reject) => {
			const socket = Tls.connect({ port, host: '127.0.0.1', servername: 'secure.test', ca: cert.cert, ALPNProtocols: ['http/1.1'] }, () => {
				socket.write('GET /live HTTP/1.1\r\nHost: secure.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
			});
			let got = '';
			socket.on('data', chunk => {
				got += chunk;
				if (got.includes('\r\n\r\n') && !got.includes('ping'))
					socket.write('ping');
				if (got.endsWith('ping')) {
					socket.destroy();
					resolve(got);
				}
			});
			socket.on('error', reject);
		});
		Assert.match(upgraded, /^HTTP\/1\.1 101 [\s\S]*X-Path: \/live[\s\S]*ping$/);
	});

	await t.test('counted and written as any other request', async function() {
		const before = proxy.stats.get('secure').total.requests;
		await ask(session, { path: '/counted' });
		await new Promise(resolve => setTimeout(resolve, 50));
		Assert.equal(proxy.stats.get('secure').total.requests, before + 1);
		proxy.logs.flush();
		await new Promise(resolve => setTimeout(resolve, 100));
		Assert.match(Fs.readFileSync(Path.join(proxy.config.logs, 'secure.log'), 'utf8'), / 127\.0\.0\.1 secure\.test GET "\/counted" 200 /);
		Assert.match(Fs.readFileSync(Path.join(proxy.config.logs, 'other.log'), 'utf8'), / other\.test GET "\/never" 499 /);
	});

	await t.test('the proxy stops with connections open', async function() {
		const own = connect(port, cert.cert);
		own.on('error', () => {});
		await ask(own);
		const started = Date.now();
		await proxy.stop();
		Assert.ok(Date.now() - started < 3000);
		await new Promise(resolve => own.closed || own.destroyed ? resolve() : own.once('close', resolve));
	});
});

Test('http2 false keeps HTTPS on HTTP/1.1', async function(t) {
	const backend = await makebackend();
	const data = tmpdir();
	const cert = selfsigned(Path.join(data, 'certs'), 'secure.test', ['secure.test']);
	const proxy = await start({ data, http2: false }, [{ id: 'secure', hosts: ['https://secure.test'], target: '127.0.0.1:' + backend.port, cert: 'custom' }]);
	proxy.manager.stop();
	t.after(async () => {
		await proxy.stop();
		backend.close();
	});
	const protocol = await new Promise((resolve, reject) => {
		const socket = Tls.connect({ port: proxy.ports.https, host: '127.0.0.1', servername: 'secure.test', ca: cert.cert, ALPNProtocols: ['h2', 'http/1.1'] }, () => {
			resolve(socket.alpnProtocol);
			socket.destroy();
		});
		socket.on('error', reject);
	});
	Assert.notEqual(protocol, 'h2');
	Assert.equal((await request({ port: proxy.ports.https, secure: true, host: 'secure.test', servername: 'secure.test', ca: cert.cert })).status, 200);
});
