# Varlamore Distraction Service

The optional shared board behind the **Varlamore Distraction Tracker** RuneLite plugin
(`D:\AI\PROJECTS\OSRS\varlamore-distraction-tracker\`).

Players who tick *Share distraction timings* post the world number of a distraction they saw and get
back everyone else's recent sightings. Only world numbers and timestamps ever move. Nothing about
any player is transmitted, logged, or stored.

## Why a Durable Object and not a plain Worker

Workers are stateless — two requests a second apart can land in different isolates on different
continents, so there is nowhere to keep a shared map. A Durable Object is a class with a stable
identity: every request naming the same id is routed to the same single instance. `src/index.js`
names exactly one (`global`), so all reports and polls meet in one place.

**Nothing is written to storage.** State lives only in memory and is lost when the object is evicted
for inactivity — which costs nothing, because every entry expires after 120 seconds anyway. Zero rows
written means zero storage billing, which is what keeps this inside the free plan. The class is
declared SQLite-backed in `wrangler.toml` only because the free plan requires it.

## Deploy

```bash
npm install
npx wrangler login
npx wrangler deploy
```

That prints a `https://varlamore-distraction.<your-subdomain>.workers.dev` URL. Put it in the
plugin's **Sharing server** config field, and set it as `DEFAULT_SERVER_URL` in
`VarlamoreDistractionConfig.java` before any Hub release.

Run it locally first with:

```bash
npx wrangler dev
```

## Contract

`GET /board`

```json
{ "now": 1755300000000, "worlds": { "302": 1755299970000, "308": 1755299940000 } }
```

`POST /report` with `{"world": 302}` returns the same payload plus `"accepted": true|false`.

`now` is the server's clock at the moment of the response. Clients compute
`offset = now - localClock` and render every stamp as `stamp - offset`. This is not a nicety: the
plugin's colour bands are 20 seconds wide, so one contributor with a clock half a minute out would
poison every row they touched. Only the server's clock is ever compared against itself.

`GET /` returns `{"ok": true, "tracked": n}` for a health check.

## What the server rejects

| Condition | Response |
|---|---|
| More than 30 requests/minute from one IP | `429` |
| Body over 256 bytes, or unparseable | `413` / `400` |
| `world` not an integer in 300–1000 | `400` |
| A report less than 84s after that world's last accepted one | `200` with `"accepted": false` |

That last rule is the anti-poisoning filter, and the game supplies it for free: two distractions on
one world are **never** less than 84 seconds apart. An early report is either an honest duplicate —
several players on one world all see the same distraction — or an attempt to drag the world's phase
around. Ignoring it handles both. The only unguarded case is the first report for a world nobody is
currently watching.

IPs are used as an in-memory rate-limit key and nothing else. They are never logged, never stored,
and do not outlive the 60-second window.
