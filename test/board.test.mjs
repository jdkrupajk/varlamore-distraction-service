/*
 * Copyright (c) 2026, Joe Krupa
 * BSD 2-Clause.
 *
 * Exercises the Durable Object's rules directly, with no Cloudflare involved. The class only uses
 * Request, Response, URL and Date.now, all of which Node provides, so it can be constructed and
 * called in-process. Run with: npm test
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DistractionBoard } from '../src/board.js';

const MIN_INTERVAL_MS = 84_000;

function board() {
	return new DistractionBoard({}, {});
}

/** Each test gets its own IP so the per-IP rate limiter cannot bleed between them. */
function req(path, { method = 'GET', body, ip = randomIp() } = {}) {
	const init = { method, headers: { 'CF-Connecting-IP': ip } };
	if (body !== undefined) {
		const text = typeof body === 'string' ? body : JSON.stringify(body);
		init.body = text;
		init.headers['content-length'] = String(Buffer.byteLength(text));
	}
	return new Request('http://localhost' + path, init);
}

let ipCounter = 0;
function randomIp() {
	ipCounter += 1;
	return '10.0.0.' + ipCounter;
}

/** Runs fn with Date.now shifted forward by `offsetMs`. */
async function atOffset(offsetMs, fn) {
	const real = Date.now;
	Date.now = () => real() + offsetMs;
	try {
		return await fn();
	} finally {
		Date.now = real;
	}
}

test('empty board reports no worlds and its own clock', async () => {
	const res = await board().fetch(req('/board'));
	const body = await res.json();

	assert.equal(res.status, 200);
	assert.deepEqual(body.worlds, {});
	assert.ok(Math.abs(body.now - Date.now()) < 1000);
});

test('a valid report is accepted and appears on the board', async () => {
	const b = board();
	const res = await b.fetch(req('/report', { method: 'POST', body: { world: 302 } }));
	const body = await res.json();

	assert.equal(res.status, 200);
	assert.equal(body.accepted, true);
	assert.ok(body.worlds['302']);
});

test('a second report inside the 84s floor is rejected and does not move the stamp', async () => {
	const b = board();
	const first = await (await b.fetch(req('/report', { method: 'POST', body: { world: 302 } }))).json();

	const second = await atOffset(40_000, () =>
		b.fetch(req('/report', { method: 'POST', body: { world: 302 } })).then((r) => r.json()));

	assert.equal(second.accepted, false);
	assert.equal(second.worlds['302'], first.worlds['302'], 'stamp must be unchanged');
});

test('a report past the 84s floor is accepted as the next cycle', async () => {
	const b = board();
	const first = await (await b.fetch(req('/report', { method: 'POST', body: { world: 302 } }))).json();

	const second = await atOffset(MIN_INTERVAL_MS + 1000, () =>
		b.fetch(req('/report', { method: 'POST', body: { world: 302 } })).then((r) => r.json()));

	assert.equal(second.accepted, true);
	assert.ok(second.worlds['302'] > first.worlds['302']);
});

test('entries older than the retention window are pruned', async () => {
	const b = board();
	await b.fetch(req('/report', { method: 'POST', body: { world: 302 } }));

	const later = await atOffset(121_000, () => b.fetch(req('/board')).then((r) => r.json()));
	assert.deepEqual(later.worlds, {});
});

test('world numbers outside the plausible range are refused', async () => {
	const b = board();
	for (const world of [0, 12, 299, 1001, -302]) {
		const res = await b.fetch(req('/report', { method: 'POST', body: { world } }));
		assert.equal(res.status, 400, 'world ' + world + ' should be refused');
	}
});

test('non-integer worlds are refused', async () => {
	const b = board();
	for (const world of ['302', 302.5, null, undefined, {}, []]) {
		const res = await b.fetch(req('/report', { method: 'POST', body: { world } }));
		assert.equal(res.status, 400);
	}
});

test('unparseable bodies are refused without throwing', async () => {
	const b = board();
	const res = await b.fetch(req('/report', { method: 'POST', body: 'not json at all' }));
	assert.equal(res.status, 400);
});

test('oversized bodies are refused', async () => {
	const b = board();
	const padded = JSON.stringify({ world: 302, pad: 'x'.repeat(400) });
	const res = await b.fetch(req('/report', { method: 'POST', body: padded }));
	assert.equal(res.status, 413);
});

test('one IP is cut off after its per-minute budget', async () => {
	const b = board();
	const ip = '10.9.9.9';

	let lastStatus = 200;
	for (let i = 0; i < 30; i++) {
		lastStatus = (await b.fetch(req('/board', { ip }))).status;
	}
	assert.equal(lastStatus, 200, 'the first 30 requests must all pass');

	const blocked = await b.fetch(req('/board', { ip }));
	assert.equal(blocked.status, 429);
});

test('the rate limit window resets', async () => {
	const b = board();
	const ip = '10.8.8.8';

	for (let i = 0; i < 31; i++) {
		await b.fetch(req('/board', { ip }));
	}
	assert.equal((await b.fetch(req('/board', { ip }))).status, 429);

	const afterWindow = await atOffset(61_000, () => b.fetch(req('/board', { ip })));
	assert.equal(afterWindow.status, 200);
});

test('unknown routes 404 and the health check reports the tracked count', async () => {
	const b = board();
	assert.equal((await b.fetch(req('/nope'))).status, 404);
	assert.equal((await b.fetch(req('/report'))).status, 404, 'GET /report is not a route');

	await b.fetch(req('/report', { method: 'POST', body: { world: 302 } }));
	const health = await (await b.fetch(req('/'))).json();
	assert.equal(health.ok, true);
	assert.equal(health.tracked, 1);
});
