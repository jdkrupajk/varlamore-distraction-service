/*
 * Copyright (c) 2026, Joe Krupa
 * BSD 2-Clause. See LICENSE in the plugin repository.
 */

/**
 * The shared board, as a Durable Object.
 *
 * A plain Worker is stateless - two requests a second apart can land in different isolates on
 * different continents, so there is nowhere to keep a Map. A Durable Object is Cloudflare's answer
 * to that: a class with a stable identity, where every request naming the same id is routed to the
 * same single instance. We name exactly one ("global"), so all reports and all polls meet in one
 * place and see one consistent map.
 *
 * Nothing is ever written to the object's storage. State lives only in `this.worlds`, which is lost
 * whenever the object is evicted for inactivity - and that costs nothing, because every entry
 * expires after two minutes anyway. Zero rows written means zero storage billing, which is what
 * keeps this inside the free plan.
 */

/** Distractions are never closer together than this, which is what makes poisoning detectable. */
const MIN_INTERVAL_MS = 84_000;

/** Entries older than this are meaningless - the world has re-phased unobserved. */
const RETENTION_MS = 120_000;

/** Plausible OSRS world numbers. Anything outside this is a malformed or hostile report. */
const MIN_WORLD = 300;
const MAX_WORLD = 1000;

/** Per-IP request budget. A well-behaved client polls every 10s, so 30/min is generous. */
const RATE_LIMIT_REQUESTS = 30;
const RATE_LIMIT_WINDOW_MS = 60_000;

/** Reports are a single small integer; anything larger is not one. */
const MAX_BODY_BYTES = 256;

export class DistractionBoard {
	constructor(state, env) {
		this.state = state;
		this.env = env;

		/** @type {Map<number, number>} world number -> server timestamp of its last distraction */
		this.worlds = new Map();

		/** @type {Map<string, {count: number, windowStart: number}>} */
		this.rateLimits = new Map();
	}

	async fetch(request) {
		const url = new URL(request.url);
		const now = Date.now();

		if (!this.allow(request, now)) {
			return json({ error: 'rate limited' }, 429);
		}

		this.prune(now);

		if (url.pathname === '/board' && request.method === 'GET') {
			return json(this.snapshot(now));
		}

		if (url.pathname === '/report' && request.method === 'POST') {
			return this.report(request, now);
		}

		if (url.pathname === '/' && request.method === 'GET') {
			return json({ ok: true, tracked: this.worlds.size });
		}

		return json({ error: 'not found' }, 404);
	}

	async report(request, now) {
		const declared = Number(request.headers.get('content-length') || 0);
		if (declared > MAX_BODY_BYTES) {
			return json({ error: 'body too large' }, 413);
		}

		let body;
		try {
			const text = await request.text();
			if (text.length > MAX_BODY_BYTES) {
				return json({ error: 'body too large' }, 413);
			}
			body = JSON.parse(text);
		} catch (e) {
			return json({ error: 'malformed body' }, 400);
		}

		const world = body && body.world;
		if (!Number.isInteger(world) || world < MIN_WORLD || world > MAX_WORLD) {
			return json({ error: 'invalid world' }, 400);
		}

		// The game itself validates the data for us. Two distractions on one world are never less
		// than 84 seconds apart, so a report that arrives sooner than that is either an honest
		// duplicate of one already recorded - several players on the same world all see it - or an
		// attempt to drag the world's phase around. Both are handled by ignoring it.
		const previous = this.worlds.get(world);
		const accepted = previous === undefined || now - previous >= MIN_INTERVAL_MS;

		if (accepted) {
			this.worlds.set(world, now);
		}

		return json({ ...this.snapshot(now), accepted });
	}

	snapshot(now) {
		const worlds = {};
		for (const [world, stamp] of this.worlds) {
			worlds[world] = stamp;
		}

		// `now` travels with the board so clients can convert our stamps onto their own clock. The
		// colour bands are only 20 seconds wide, so a contributor with a badly set clock would
		// otherwise corrupt every row they touched.
		return { now, worlds };
	}

	prune(now) {
		for (const [world, stamp] of this.worlds) {
			if (now - stamp > RETENTION_MS) {
				this.worlds.delete(world);
			}
		}

		for (const [ip, entry] of this.rateLimits) {
			if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
				this.rateLimits.delete(ip);
			}
		}
	}

	/**
	 * Counts requests per IP in memory. The address is used as a map key and never logged, stored
	 * or returned - it does not outlive the current rate-limit window.
	 */
	allow(request, now) {
		const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
		const entry = this.rateLimits.get(ip);

		if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
			this.rateLimits.set(ip, { count: 1, windowStart: now });
			return true;
		}

		entry.count += 1;
		return entry.count <= RATE_LIMIT_REQUESTS;
	}
}

function json(payload, status = 200) {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}
