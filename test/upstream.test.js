'use strict';

// The connections to the apps: kept open and used again, never past their limit, and each one for its own app.

const Test = require('node:test');
const Assert = require('node:assert/strict');
const Hosts = require('../lib/hosts');
const { proxy: start, backend: makebackend, request } = require('./helpers');

Test('connections to the apps', async function(t) {

	const one = await makebackend();
	const two = await makebackend();
	const opened = new Map([[one, 0], [two, 0]]);
	for (const server of opened.keys())
		server.on('connection', () => opened.set(server, opened.get(server) + 1));

	const route = (id, server) => ({ id, hosts: [id + '.example.test'], target: '127.0.0.1:' + server.port, cert: 'off' });
	const proxy = await start({ upstream_connections: 3 }, [route('one', one), route('two', two)]);

	t.after(async function() {
		await proxy.stop();
		for (const server of opened.keys()) {
			server.closeAllConnections();
			server.close();
		}
	});

	const ask = (host, options) => request(Object.assign({ port: proxy.ports.http, host }, options));

	await t.test('one after another use the same connection, and every app gets its own requests', async function() {
		for (let i = 0; i < 5; i++) {
			for (const id of ['one', 'two']) {
				const res = await ask(id + '.example.test', { path: '/' + id });
				Assert.equal(res.status, 200);
				Assert.equal(res.json.url, '/' + id);
				Assert.match(res.json.headers.host, new RegExp('^' + id + '\\.'));
			}
		}
		Assert.equal(opened.get(one), 1);
		Assert.equal(opened.get(two), 1);
	});

	await t.test('many at once stay under the limit of connections, and all are answered', async function() {
		const list = await Promise.all(Array.from({ length: 40 }, () => ask('one.example.test')));
		Assert.ok(list.every(res => res.status === 200));
		Assert.ok(opened.get(one) <= 3, opened.get(one) + ' connections');
	});

	await t.test('a request without a body says so to the app', async function() {
		const res = await ask('one.example.test', { method: 'POST' });
		Assert.equal(res.json.size, 0);
		Assert.equal(res.json.headers['transfer-encoding'], undefined);
	});

	await t.test('a connection that the app closed meanwhile is not a failure', async function() {
		one.closeAllConnections();
		Assert.equal((await ask('one.example.test')).status, 200);
	});
});

Test('a Host header reads the same the second time', function() {
	const list = [['Example.test', 'example.test'], ['example.test:8080', 'example.test'], ['example.test.', 'example.test'], ['bad_name.test', ''], ['127.0.0.1', ''], ['good.test:x@evil.test', 'good.test'], ['[::1]', '']];
	for (let i = 0; i < 2; i++) {
		for (const [header, host] of list)
			Assert.equal(Hosts.fromheader(header), host);
	}
	// More names than are remembered
	for (let i = 0; i < 2500; i++)
		Assert.equal(Hosts.fromheader('n' + i + '.example.test'), 'n' + i + '.example.test');
	Assert.equal(Hosts.fromheader('example.test:8080'), 'example.test');
});
