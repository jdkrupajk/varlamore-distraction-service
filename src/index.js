/*
 * Copyright (c) 2026, Joe Krupa
 * BSD 2-Clause. See LICENSE in the plugin repository.
 */

import { DistractionBoard } from './board.js';

// Wrangler needs the Durable Object class exported from the entry module by the same name it is
// bound to in wrangler.toml.
export { DistractionBoard };

/**
 * Every request is forwarded to one single Durable Object instance.
 *
 * `idFromName` is a deterministic hash, so the same name always resolves to the same object. Using
 * a single constant name is the point: one instance means one consistent map, at the cost of every
 * request travelling to wherever that instance lives. That costs distant users a hundred
 * milliseconds or so, which is nothing against a ninety second cycle.
 */
export default {
	async fetch(request, env) {
		const id = env.BOARD.idFromName('global');
		return env.BOARD.get(id).fetch(request);
	},
};
