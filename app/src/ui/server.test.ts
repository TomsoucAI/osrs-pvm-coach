// Seam 2 (UI server): real HTTP against a server on fixture files.
// Run with: npm run build && node --test dist/ui.test.js
import { strict as assert } from 'node:assert';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { planBankMode, type BankModeRequest } from '../core/bankMode';
import { readState } from '../core/liveState';
import { startUiServer, type UiServer } from './server';

const PAGE_HTML = '<!doctype html><title>Bank mode</title>';
/** The repo's Boss notes folder: the server tests read the real notes. */
const NOTES = resolve('..', 'boss-notes');
let dir: string;
let server: UiServer;
let loggedOut: UiServer;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ui-server-test-'));
  await cp(resolve('fixtures', 'ironman-v2'), join(dir, 'fixture'), { recursive: true });
  await cp(resolve('fixtures', 'logged-out'), join(dir, 'logged-out'), { recursive: true });
  await writeFile(join(dir, 'index.html'), PAGE_HTML);
  await writeFile(join(dir, 'secret.txt'), 'outside the page folder');
  const page = join(dir, 'page');
  await cp(join(dir, 'index.html'), join(page, 'index.html'));
  server = await startUiServer({
    port: 0, stateFile: join(dir, 'fixture', 'state.json'), bankFile: join(dir, 'fixture', 'bank.json'), pageDir: page, iconCacheDir: join(dir, 'icons'), bossNotesDir: NOTES, profileFile: join(dir, 'profile.json'),
  });
  loggedOut = await startUiServer({
    port: 0, stateFile: join(dir, 'logged-out', 'state.json'), bankFile: join(dir, 'logged-out', 'bank.json'), pageDir: page, iconCacheDir: join(dir, 'icons'), bossNotesDir: NOTES, profileFile: join(dir, 'profile.json'),
  });
});

after(async () => {
  await server.close();
  await loggedOut.close();
  await rm(dir, { recursive: true, force: true });
});

interface Reply { status: number; headers: IncomingHttpHeaders; body: string }

/**
 * One raw request. `Host` defaults to the server's own; a test can replace it or add `Origin`.
 * Each request opens its own connection (`agent: false`). A test that computes a plan in this process blocks the
 * event loop for seconds, so the server's idle-close timer (keepAliveTimeout, 5 s) fires late and resets a reused
 * connection. A browser resends the GET in that case; Node's client does not.
 */
function send(path: string, opts: { method?: string; headers?: Record<string, string>; body?: string; on?: UiServer } = {}): Promise<Reply> {
  const { port } = opts.on ?? server;
  return new Promise((done, fail) => {
    const req = request({
      host: '127.0.0.1', port, path, agent: false, method: opts.method ?? 'GET', headers: { Host: `127.0.0.1:${port}`, ...opts.headers },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', fail);
    req.end(opts.body);
  });
}

const PLAN ='/api/plan?monster=Maggot%20King&version=Far';

/** The core's plan for a request, as the page would read it (JSON), without the bank age (the clock moves). */
async function corePlan(request: BankModeRequest) {
  const state = await readState(join(dir, 'fixture', 'state.json'), join(dir, 'fixture', 'bank.json'));
  const { bankAgeMs: _coreAge, ...core } = planBankMode(state, request);
  return JSON.parse(JSON.stringify(core));
}

async function servedPlan(path: string) {
  const reply = await send(path);
  assert.equal(reply.status, 200, reply.body);
  const { bankAgeMs, ...served } = JSON.parse(reply.body);
  assert.equal(typeof bankAgeMs, 'number');
  return served;
}

test('the plan endpoint returns the core plan, with Planned boosts when the request names no boost mode', async () => {
  const served = await servedPlan(PLAN);

  assert.equal(served.boosts, 'planned');
  assert.deepEqual(served, await corePlan({ monster: { name: 'Maggot King', version: 'Far' }, boosts: 'planned' }));
});

test('the plan endpoint takes one style', async () => {
  const reply = await send(`${PLAN}&style=ranged`);

  assert.deepEqual(Object.keys(JSON.parse(reply.body).styles), ['ranged']);
});

const NEARBY_MELEE = '/api/plan?monster=Maggot%20King&version=Nearby&style=melee';
const NEARBY = { name: 'Maggot King', version: 'Nearby' };

test('boost mode, pins and drains round-trip through the plan endpoint', async () => {
  const live = await servedPlan(`${NEARBY_MELEE}&boosts=live`);
  const pinned = await servedPlan(`${NEARBY_MELEE}&boosts=live&pins=weapon:4151,neck:12002`);
  const drained = await servedPlan(`${NEARBY_MELEE}&boosts=live&drains=dwh:2,elder:1,bgs:30`);

  assert.equal(live.boosts, 'live');
  assert.deepEqual(live, await corePlan({ monster: NEARBY, style: 'melee', boosts: 'live' }));
  assert.deepEqual(pinned, await corePlan({
    monster: NEARBY, style: 'melee', boosts: 'live', pins: { weapon: 4151, neck: 12002 },
  }));
  assert.equal(pinned.styles.melee.tiers.bestOwned.items.weapon.name, 'Abyssal whip');
  assert.deepEqual(drained, await corePlan({
    monster: NEARBY, style: 'melee', boosts: 'live', drains: { dwhHits: 2, elderMaulHits: 1, bgsDamage: 30 },
  }));
  assert.ok(drained.defence.effective < drained.defence.base);
});

test('"drains=none" replaces the counted drains with no drains', async () => {
  const served = await servedPlan(`${NEARBY_MELEE}&boosts=live&drains=none`);

  assert.deepEqual(served, await corePlan({
    monster: NEARBY, style: 'melee', boosts: 'live', drains: {},
  }));
});

test('the plan endpoint refuses a boost mode, pin or drain it does not know', async () => {
  for (const bad of ['boosts=boosted', 'pins=hat:4151', 'pins=weapon:whip', 'pins=weapon', 'drains=dwh:-1', 'drains=claws:2', 'drains=dwh:1.5']) {
    const reply = await send(`${NEARBY_MELEE}&${bad}`);
    assert.equal(reply.status, 400, `${bad}: ${reply.body}`);
    assert.ok(JSON.parse(reply.body).error, bad);
  }
});

test('the state summary names the worn items', async () => {
  const reply = await send('/api/state');

  assert.equal(reply.status, 200);
  const summary = JSON.parse(reply.body);
  assert.equal(summary.loggedIn, true);
  assert.equal(summary.playerName, 'FixtureIron');
  assert.equal(summary.worn.weapon, 'Abyssal whip');
  assert.equal(summary.worn.ammo, null);
  assert.equal(typeof summary.bankAgeMs, 'number');
});

test('a logged-out state reads as offline, and the plan endpoint answers 409', async () => {
  const summary = await send('/api/state', { on: loggedOut });
  const plan = await send(PLAN, { on: loggedOut });

  assert.equal(JSON.parse(summary.body).loggedIn, false);
  assert.equal(plan.status, 409);
});

test('the monster search returns name and version', async () => {
  const hits = JSON.parse((await send('/api/monsters?q=maggot%20king')).body) as { name: string; version: string }[];

  const versions = hits.filter((m) => m.name === 'Maggot King').map((m) => m.version);
  assert.ok(versions.includes('Far') && versions.includes('Nearby'), `got ${JSON.stringify(hits)}`);
});

/** Opens the event stream, runs `change`, and gives what the stream sent up to the first "changed" event. */
function eventsAfter(change: () => Promise<unknown>, on: UiServer = server): Promise<string> {
  return new Promise<string>((done, fail) => {
    const req = request({ host: '127.0.0.1', port: on.port, path: '/api/events' }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-type'], 'text/event-stream');
      let seen = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        seen += chunk;
        if (seen.includes('event: changed')) {
          req.destroy();
          done(seen);
        }
      });
      change().catch(fail);
    });
    req.on('error', fail);
    req.end();
  });
}

test('a change to the state file pushes a "changed" event', async () => {
  const stateFile = join(dir, 'fixture', 'state.json');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  // As the plugin does on a gear swap.
  state.equipment.weapon = 4587;

  const events = await eventsAfter(() => writeFile(stateFile, JSON.stringify(state)));

  assert.match(events, /event: changed\ndata: \{\}\n\n/);
});

test('a change to the bank file pushes a "changed" event', async () => {
  const bankFile = join(dir, 'fixture', 'bank.json');
  const bank = JSON.parse(await readFile(bankFile, 'utf8'));
  bank.timestamp += 1;

  const events = await eventsAfter(() => writeFile(bankFile, JSON.stringify(bank)));

  assert.match(events, /event: changed/);
});

test('with no plugin folder yet, the server starts, answers 503, and pushes once the plugin writes its files', async () => {
  const folder = join(dir, 'not-yet');
  const early = await startUiServer({
    port: 0, stateFile: join(folder, 'state.json'), bankFile: join(folder, 'bank.json'), pageDir: join(dir, 'page'), iconCacheDir: join(dir, 'icons'), bossNotesDir: NOTES, profileFile: join(dir, 'profile.json'),
  });
  try {
    const reply = await send('/api/state', { on: early });
    assert.equal(reply.status, 503);
    assert.equal(typeof JSON.parse(reply.body).error, 'string');
    assert.ok(!reply.body.includes('not-yet') && !reply.body.includes('    at '), reply.body);

    const events = await eventsAfter(() => cp(join(dir, 'fixture'), folder, { recursive: true }), early);

    assert.match(events, /event: changed/);
    assert.equal((await send('/api/state', { on: early })).status, 200);
  } finally {
    await early.close();
  }
});

test('a foreign request with a write method gets 403, like any foreign request', async () => {
  for (const method of ['POST', 'OPTIONS']) {
    const reply = await send('/api/state', { method, headers: { Host: `evil.example:${server.port}` } });
    assert.equal(reply.status, 403, method);
  }
});

test('a foreign Origin gets 403', async () => {
  const reply = await send(PLAN, { headers: { Origin: 'https://evil.example' } });

  assert.equal(reply.status, 403);
});

test('a foreign Host with no Origin gets 403 (DNS rebinding)', async () => {
  const reply = await send(PLAN, { headers: { Host: `evil.example:${server.port}` } });

  assert.equal(reply.status, 403);
  assert.ok(!reply.body.includes('Maggot'), 'no data in a refused reply');
});

test('an Origin with the right host and another port gets 403', async () => {
  const reply = await send(PLAN, { headers: { Origin: `http://127.0.0.1:${server.port + 1}` } });

  assert.equal(reply.status, 403);
});

test('an Origin with another scheme, or the other loopback name, gets 403', async () => {
  for (const origin of [`https://127.0.0.1:${server.port}`, `http://localhost:${server.port}`, 'null']) {
    assert.equal((await send(PLAN, { headers: { Origin: origin } })).status, 403, origin);
  }
});

test('the page origin itself is accepted, by 127.0.0.1 and by localhost', async () => {
  for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`]) {
    const reply = await send('/api/state', { headers: { Host: host, Origin: `http://${host}` } });
    assert.equal(reply.status, 200, host);
  }
});

test('only GET and HEAD are accepted', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    const reply = await send('/api/state', { method });
    assert.equal(reply.status, 405, method);
    assert.equal(reply.headers.allow, 'GET, HEAD');
  }
  assert.equal((await send('/api/state', { method: 'HEAD' })).status, 200);
});

test('static files come from the page folder only', async () => {
  const index = await send('/');
  assert.equal(index.status, 200);
  assert.equal(index.body, PAGE_HTML);

  for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/..\\secret.txt', '/../../.runelite/jagex-accounts.dat']) {
    const reply = await send(path);
    assert.ok(reply.status === 403 || reply.status === 404, `${path} -> ${reply.status}`);
    assert.ok(!reply.body.includes('outside the page folder'), path);
  }
});

test('the built page serves the RuneScape fonts from its own folder, with a font content type', async () => {
  const built = await startUiServer({
    port: 0, stateFile: join(dir, 'fixture', 'state.json'), bankFile: join(dir, 'fixture', 'bank.json'), pageDir: resolve('dist', 'page'), iconCacheDir: join(dir, 'icons'), bossNotesDir: NOTES, profileFile: join(dir, 'profile.json'),
  });
  try {
    for (const font of ['RuneScape-Plain-12.ttf', 'RuneScape-Bold-12.ttf']) {
      const reply = await send(`/fonts/${font}`, { on: built });
      assert.equal(reply.status, 200, font);
      assert.equal(reply.headers['content-type'], 'font/ttf', font);
    }
  } finally {
    await built.close();
  }
});

test('the built page serves the max-hit hitsplat sprite from its own folder, with an image content type', async () => {
  const built = await startUiServer({
    port: 0, stateFile: join(dir, 'fixture', 'state.json'), bankFile: join(dir, 'fixture', 'bank.json'), pageDir: resolve('dist', 'page'), iconCacheDir: join(dir, 'icons'), bossNotesDir: NOTES, profileFile: join(dir, 'profile.json'),
  });
  try {
    const reply = await send('/sprites/max-hit-hitsplat.png', { on: built });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['content-type'], 'image/png');
  } finally {
    await built.close();
  }
});

test('every reply carries the security headers and no CORS header', async () => {
  const replies = [
    await send('/'),
    await send(PLAN),
    await send('/nope'),
    await send(PLAN, { headers: { Origin: 'https://evil.example' } }),
    await send('/api/state', { method: 'POST' }),
    await send('/api/briefing?boss=Maggot%20King'),
  ];
  for (const reply of replies) {
    // ADR 2 in spec #72: Wiki images and clips, YouTube's thumbnails and its no-cookie player. Nothing else.
    assert.equal(
      reply.headers['content-security-policy'],
      "default-src 'self'; img-src 'self' https://oldschool.runescape.wiki https://i.ytimg.com; "
        + "media-src https://oldschool.runescape.wiki; frame-src https://www.youtube-nocookie.com; frame-ancestors 'none'",
    );
    assert.equal(reply.headers['x-content-type-options'], 'nosniff');
    assert.equal(reply.headers['referrer-policy'], 'no-referrer');
    assert.equal(reply.headers['access-control-allow-origin'], undefined);
  }
});

test('the data endpoints are never cached', async () => {
  for (const path of [PLAN, '/api/state', '/api/monsters?q=maggot']) {
    assert.equal((await send(path)).headers['cache-control'], 'no-store', path);
  }
});

test('an error reply has no stack trace and no file path', async () => {
  const replies = [
    await send('/api/plan?monster=No%20Such%20Monster%20Xyz'),
    await send('/api/plan'),
    await send(`${PLAN}&style=fists`),
    await send(PLAN, { on: loggedOut }),
  ];
  for (const reply of replies) {
    assert.ok(reply.status >= 400 && reply.status < 500, `status ${reply.status}`);
    assert.equal(typeof JSON.parse(reply.body).error, 'string');
    assert.ok(!/\bat \w|[\\/]fixture|[A-Z]:\\|\.json|\.ts/.test(reply.body), reply.body);
  }
});

// The Briefing (ticket #76): the Boss notes, drawn by the page with no AI.
const BRIEFING = '/api/briefing?boss=Maggot%20King';

test('the Briefing endpoint returns Maggot King\'s Phases and Mechanics', async () => {
  const reply = await send(BRIEFING);

  assert.equal(reply.status, 200, reply.body);
  const notes = JSON.parse(reply.body);
  assert.equal(notes.boss, 'Maggot King');
  assert.equal(notes.status, 'draft');
  assert.deepEqual(notes.phases.map((p: { name: string }) => p.name), ['Opening', 'Larvae', 'Slams', 'Melee only']);
  const slam = notes.mechanics.find((m: { id: string }) => m.id === 'slam');
  assert.equal(slam.missDamage, '55');
  assert.deepEqual(Object.keys(slam).filter((k) => ['tell', 'do', 'miss', 'why'].includes(k)), ['tell', 'do', 'miss', 'why']);
  const screech = notes.mechanics.find((m: { id: string }) => m.id === 'screech');
  assert.equal(screech.missDamage, '15–25');
  assert.equal(screech.prayer, 'off');
});

test('an unknown boss answers "no notes"', async () => {
  const reply = await send('/api/briefing?boss=Abyssal%20demon');

  assert.equal(reply.status, 404);
  assert.match(JSON.parse(reply.body).error, /no Boss notes/i);
});

test('the Briefing endpoint needs a boss', async () => {
  assert.equal((await send('/api/briefing')).status, 400);
});

test('a malformed Boss notes file is refused: an error, never the notes', async () => {
  const notesDir = join(dir, 'bad-notes');
  await cp(NOTES, notesDir, { recursive: true });
  await writeFile(join(notesDir, 'broken-boss.json'), JSON.stringify({ boss: 'Broken Boss', status: 'draft' }));
  const bad = await startUiServer({
    port: 0, stateFile: join(dir, 'fixture', 'state.json'), bankFile: join(dir, 'fixture', 'bank.json'), pageDir: join(dir, 'page'), iconCacheDir: join(dir, 'icons'), bossNotesDir: notesDir, profileFile: join(dir, 'profile.json'),
  });
  try {
    const reply = await send('/api/briefing?boss=Broken%20Boss', { on: bad });
    assert.equal(reply.status, 500);
    assert.equal(typeof JSON.parse(reply.body).error, 'string');
    assert.ok(!/\bat \w|[A-Z]:\\|\.json/.test(reply.body), reply.body);
    // The other bosses' notes still load.
    assert.equal((await send(BRIEFING, { on: bad })).status, 200);
  } finally {
    await bad.close();
  }
});

test('the Briefing answer is identical with and without a target in the state file (legality condition)', async () => {
  const inFight = join(dir, 'in-fight');
  await cp(join(dir, 'fixture'), inFight, { recursive: true });
  const state = JSON.parse(await readFile(join(inFight, 'state.json'), 'utf8'));
  await writeFile(join(inFight, 'state.json'), JSON.stringify({ ...state, target: { id: 15742, name: 'Maggot King' } }));
  const fighting = await startUiServer({
    port: 0, stateFile: join(inFight, 'state.json'), bankFile: join(inFight, 'bank.json'), pageDir: join(dir, 'page'), iconCacheDir: join(dir, 'icons'), bossNotesDir: NOTES, profileFile: join(dir, 'profile.json'),
  });
  try {
    const calm = await send(BRIEFING);
    const fight = await send(BRIEFING, { on: fighting });
    const away = await send(BRIEFING, { on: loggedOut });

    assert.equal(calm.status, 200);
    assert.equal(fight.body, calm.body);
    assert.equal(away.body, calm.body);
  } finally {
    await fighting.close();
  }
});

test('the Briefing endpoint accepts only GET and HEAD, and is never cached', async () => {
  assert.equal((await send(BRIEFING, { method: 'POST' })).status, 405);
  assert.equal((await send(BRIEFING)).headers['cache-control'], 'no-store');
});

// Item icons (ticket #10): the wiki fetch is the external boundary, so a fake replaces it.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake icon')]);
const WHIP = 4151;

interface WikiCall { url: string; headers: Record<string, string> }

/** A fake wiki: answers each URL from `files`, records each call, and fails like a lost network while `net.offline`. */
function fakeWiki(files: Record<string, { status?: number; type?: string; body: Buffer }>, net: { offline?: boolean } = {}) {
  const calls: WikiCall[] = [];
  const fetchIcon = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    if (net.offline) throw new TypeError('fetch failed');
    const file = files[String(input)];
    if (!file) return new Response('no such file', { status: 404 });
    return new Response(new Uint8Array(file.body), { status: file.status ?? 200, headers: { 'Content-Type': file.type ?? 'image/png' } });
  }) as typeof fetch;
  return { calls, fetchIcon };
}

const WHIP_URL = 'https://oldschool.runescape.wiki/images/Abyssal_whip.png';

async function iconServer(cacheDir: string, fetchIcon: typeof fetch) {
  return startUiServer({
    port: 0,
    stateFile: join(dir, 'fixture', 'state.json'),
    bankFile: join(dir, 'fixture', 'bank.json'),
    pageDir: join(dir, 'page'),
    iconCacheDir: cacheDir,
    bossNotesDir: NOTES,
    profileFile: join(dir, 'profile.json'),
    fetchIcon,
  });
}

/** One raw request that keeps the body as bytes. */
function sendBytes(path: string, on: UiServer): Promise<{ status: number; type: string | undefined; body: Buffer }> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port: on.port, path, headers: { Host: `127.0.0.1:${on.port}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode ?? 0, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
    });
    req.on('error', fail);
    req.end();
  });
}

test('an icon is fetched from the wiki on first use, then served from the cache with no second fetch', async () => {
  const wiki = fakeWiki({ [WHIP_URL]: { body: PNG } });
  const icons = await iconServer(join(dir, 'icons-first-use'), wiki.fetchIcon);
  try {
    const first = await sendBytes(`/api/icon?id=${WHIP}`, icons);
    const second = await sendBytes(`/api/icon?id=${WHIP}`, icons);

    assert.equal(first.status, 200);
    assert.equal(first.type, 'image/png');
    assert.deepEqual(first.body, PNG);
    assert.deepEqual(second.body, PNG);
    assert.deepEqual(wiki.calls.map((c) => c.url), [WHIP_URL]);
  } finally {
    await icons.close();
  }
});

test('the icon request carries the file name and a generic User-Agent, and no personal data', async () => {
  const wiki = fakeWiki({ [WHIP_URL]: { body: PNG } });
  const icons = await iconServer(join(dir, 'icons-privacy'), wiki.fetchIcon);
  try {
    await sendBytes(`/api/icon?id=${WHIP}`, icons);

    const [call] = wiki.calls;
    assert.equal(call.url, WHIP_URL, 'no query string, no other host');
    assert.deepEqual(Object.keys(call.headers), ['user-agent']);
    assert.match(call.headers['user-agent'], /^osrs-pvm-coach\b/);
    assert.ok(!/FixtureIron|@|https?:/i.test(call.headers['user-agent']), call.headers['user-agent']);
  } finally {
    await icons.close();
  }
});

test('a missing or unusable icon answers 404, so the page shows the item name', async () => {
  const cacheDir = join(dir, 'icons-missing');
  const tooBig = Buffer.concat([PNG, Buffer.alloc(70 * 1024)]);
  const wiki = fakeWiki({
    [WHIP_URL]: { type: 'text/html', body: Buffer.from('<html>') },
    'https://oldschool.runescape.wiki/images/Fire_cape.png': { body: tooBig },
  });
  const icons = await iconServer(cacheDir, wiki.fetchIcon);
  try {
    assert.equal((await sendBytes(`/api/icon?id=${WHIP}`, icons)).status, 404, 'not a PNG');
    assert.equal((await sendBytes('/api/icon?id=6570', icons)).status, 404, 'too big for an icon');
    assert.equal((await sendBytes('/api/icon?id=11840', icons)).status, 404, 'the wiki has no file');
    assert.equal((await sendBytes('/api/icon?id=999999999', icons)).status, 404, 'no such item');
    assert.equal((await sendBytes('/api/icon?id=../../x', icons)).status, 400, 'not an item id');
  } finally {
    await icons.close();
  }

  const again = await iconServer(cacheDir, fakeWiki({ [WHIP_URL]: { body: PNG } }).fetchIcon);
  try {
    assert.equal((await sendBytes(`/api/icon?id=${WHIP}`, again)).status, 200, 'a bad reply was not cached');
  } finally {
    await again.close();
  }
});

test('an icon that failed for lack of network comes back when the network does, with no restart', async () => {
  const net = { offline: true };
  const icons = await iconServer(join(dir, 'icons-network-back'), fakeWiki({ [WHIP_URL]: { body: PNG } }, net).fetchIcon);
  try {
    assert.equal((await sendBytes(`/api/icon?id=${WHIP}`, icons)).status, 404, 'no network');
    net.offline = false;

    const reply = await sendBytes(`/api/icon?id=${WHIP}`, icons);

    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, PNG);
  } finally {
    await icons.close();
  }
});

test('with no network, a restarted server still serves the cached icon', async () => {
  const cacheDir = join(dir, 'icons-offline');
  const online = await iconServer(cacheDir, fakeWiki({ [WHIP_URL]: { body: PNG } }).fetchIcon);
  await sendBytes(`/api/icon?id=${WHIP}`, online);
  await online.close();

  const offlineWiki = fakeWiki({ [WHIP_URL]: { body: PNG } }, { offline: true });
  const offline = await iconServer(cacheDir, offlineWiki.fetchIcon);
  try {
    const reply = await sendBytes(`/api/icon?id=${WHIP}`, offline);

    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, PNG);
    assert.equal(offlineWiki.calls.length, 0);
    assert.equal((await sendBytes('/api/icon?id=11840', offline)).status, 404, 'an uncached icon with no network');
  } finally {
    await offline.close();
  }
});

test('an item of a Boss notes inventory gets its icon, though it is not equipment (Cheat sheet, ticket #77)', async () => {
  const ANGLERFISH_URL = 'https://oldschool.runescape.wiki/images/Anglerfish.png';
  const wiki = fakeWiki({ [ANGLERFISH_URL]: { body: PNG } });
  const icons = await iconServer(join(dir, 'icons-notes'), wiki.fetchIcon);
  try {
    const reply = await sendBytes('/api/icon?id=13441', icons);

    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, PNG);
    assert.deepEqual(wiki.calls.map((c) => c.url), [ANGLERFISH_URL]);
    // An item in no notes and in no equipment data is still unknown: no wiki request.
    assert.equal((await sendBytes('/api/icon?id=385', icons)).status, 404, 'a shark is in no Boss notes');
    assert.equal(wiki.calls.length, 1);
  } finally {
    await icons.close();
  }
});

test('the state summary gives the worn item ids, for the icons', async () => {
  // An earlier test swaps the fixture's weapon, so compare with the file as it is now.
  const state = JSON.parse(await readFile(join(dir, 'fixture', 'state.json'), 'utf8'));
  const summary = JSON.parse((await send('/api/state')).body);

  assert.equal(summary.wornIds.weapon, state.equipment.weapon);
  assert.equal(summary.wornIds.ammo, null);
});

test('the server binds 127.0.0.1 only: the LAN address refuses the connection', async (t) => {
  assert.equal(server.address, '127.0.0.1');
  const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
  if (!lan) {
    t.skip('this machine has no LAN IPv4 address');
    return;
  }
  const outcome = await new Promise<string>((done) => {
    const socket = connect({ host: lan.address, port: server.port, timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); done('connected'); });
    socket.on('timeout', () => { socket.destroy(); done('timeout'); });
    socket.on('error', (e) => done((e as NodeJS.ErrnoException).code ?? 'error'));
  });
  assert.notEqual(outcome, 'connected');
});

// The Player profile (ticket #79): the Goals and a typed kc, with the dry math done by the server.
const PROFILE = '/api/profile';
const FANG = { kind: 'item', boss: 'Maggot King', item: 'Elder venator fang', oneIn: 340, done: false };
const SQUASHER = { kind: 'combatAchievement', boss: 'Maggot King', name: 'Maggot Squasher', done: false };

/** A server whose Player profile is `file`. */
async function profileServer(file: string) {
  return startUiServer({
    port: 0, stateFile: join(dir, 'fixture', 'state.json'), bankFile: join(dir, 'fixture', 'bank.json'), pageDir: join(dir, 'page'), iconCacheDir: join(dir, 'icons'), bossNotesDir: NOTES, profileFile: file,
  });
}

test('the profile endpoint returns the Goals, the kc and the dry math', async () => {
  const file = join(dir, 'profile-read', 'profile.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ goals: [FANG, SQUASHER], kc: { 'Maggot King': 300 } }));
  const on = await profileServer(file);
  try {
    const reply = await send(PROFILE, { on });

    assert.equal(reply.status, 200, reply.body);
    assert.equal(reply.headers['cache-control'], 'no-store');
    const view = JSON.parse(reply.body);
    assert.equal(view.accountType, 'unknown');
    assert.deepEqual(view.kc, { 'Maggot King': 300 });
    assert.equal(view.goals.length, 2);
    const fang = view.goals[0];
    assert.equal(fang.item, 'Elder venator fang');
    assert.equal(fang.dry.kc, 300);
    assert.equal(fang.dry.expectedKills, 340);
    // 1 - (339/340)^300 = 0.5867, worked by hand.
    assert.ok(Math.abs(fang.dry.chance - 0.5867) < 0.0005, String(fang.dry.chance));
    assert.equal(view.goals[1].name, 'Maggot Squasher');
    assert.equal(view.goals[1].dry, undefined);
  } finally {
    await on.close();
  }
});

test('with no profile file yet, the profile endpoint returns no Goals and no kc', async () => {
  const on = await profileServer(join(dir, 'profile-none', 'profile.json'));
  try {
    const reply = await send(PROFILE, { on });

    assert.equal(reply.status, 200, reply.body);
    assert.deepEqual(JSON.parse(reply.body), { accountType: 'unknown', kc: {}, hiscores: null, goals: [] });
  } finally {
    await on.close();
  }
});

test('an item Goal with no typed kc has its drop rate but no chance yet', async () => {
  const file = join(dir, 'profile-no-kc', 'profile.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ goals: [FANG], kc: {} }));
  const on = await profileServer(file);
  try {
    const { goals } = JSON.parse((await send(PROFILE, { on })).body);

    assert.deepEqual(goals[0].dry, { kc: null, expectedKills: 340, chance: null });
  } finally {
    await on.close();
  }
});

// The UI server's first write: the profile only, from the page's own origin, as checked JSON.
const ONE_GOAL = { goals: [FANG], kc: { 'Maggot King': 12 } };

/** A server on a profile file that already holds ONE_GOAL, and the file's bytes as they are now. */
async function savedProfile(name: string) {
  const file = join(dir, name, 'profile.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(ONE_GOAL));
  const on = await profileServer(file);
  const origin = `http://127.0.0.1:${on.port}`;
  const put = (body: unknown, headers: Record<string, string> = { Origin: origin, 'Content-Type': 'application/json' }) => send(PROFILE, {
    on, method: 'PUT', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { file, on, origin, put, onDisk: () => readFile(file, 'utf8') };
}

test('a write from the page\'s origin replaces the profile, returns it with the dry math, and survives a restart', async () => {
  const { file, on, put } = await savedProfile('profile-write');
  const next = { goals: [{ ...FANG, done: true }, SQUASHER], kc: { 'Maggot King': 300 } };
  try {
    const reply = await put(next);

    assert.equal(reply.status, 200, reply.body);
    const view = JSON.parse(reply.body);
    assert.equal(view.goals[0].done, true);
    assert.equal(view.goals[0].dry.kc, 300);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), next);
  } finally {
    await on.close();
  }
  const restarted = await profileServer(file);
  try {
    const view = JSON.parse((await send(PROFILE, { on: restarted })).body);
    assert.deepEqual(view.kc, { 'Maggot King': 300 });
    assert.deepEqual(view.goals.map((g: { kind: string }) => g.kind), ['item', 'combatAchievement']);
  } finally {
    await restarted.close();
  }
});

test('a write from a foreign origin gets 403, and the file does not change', async () => {
  const { on, put, onDisk } = await savedProfile('profile-foreign');
  const before = await onDisk();
  try {
    for (const origin of ['https://evil.example', `http://127.0.0.1:${on.port + 1}`, 'null']) {
      const reply = await put({ goals: [], kc: {} }, { Origin: origin, 'Content-Type': 'application/json' });
      assert.equal(reply.status, 403, origin);
    }
    assert.equal(await onDisk(), before);
  } finally {
    await on.close();
  }
});

test('a write with no Origin is refused, and the file does not change', async () => {
  const { on, put, onDisk } = await savedProfile('profile-no-origin');
  const before = await onDisk();
  try {
    const reply = await put({ goals: [], kc: {} }, { 'Content-Type': 'application/json' });

    assert.equal(reply.status, 403, reply.body);
    assert.equal(await onDisk(), before);
  } finally {
    await on.close();
  }
});

test('a write with a content type other than JSON is refused, and the file does not change', async () => {
  const { on, origin, put, onDisk } = await savedProfile('profile-type');
  const before = await onDisk();
  try {
    // text/plain and form types are what a cross-site form can send with no preflight.
    for (const type of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonp']) {
      const headers: Record<string, string> = { Origin: origin };
      if (type) headers['Content-Type'] = type;
      const reply = await put({ goals: [], kc: {} }, headers);
      assert.equal(reply.status, 415, `${type}: ${reply.body}`);
    }
    assert.equal(await onDisk(), before);
  } finally {
    await on.close();
  }
});

test('a write whose body fails the profile schema is refused with 400, and the file does not change', async () => {
  const { on, put, onDisk } = await savedProfile('profile-schema');
  const before = await onDisk();
  const bad = [
    '{not json',
    [],
    { goals: [] },
    { goals: [], kc: {}, accountType: 'main' },
    { goals: [{ ...FANG, oneIn: 0 }], kc: {} },
    { goals: [{ ...FANG, done: 'yes' }], kc: {} },
    { goals: [{ kind: 'pet', boss: 'Maggot King', name: 'x', done: false }], kc: {} },
    { goals: [FANG, FANG], kc: {} },
    { goals: [], kc: { 'Maggot King': -1 } },
    { goals: [], kc: { 'Maggot King': 1.5 } },
  ];
  try {
    for (const body of bad) {
      const reply = await put(body);
      assert.equal(reply.status, 400, `${JSON.stringify(body)}: ${reply.body}`);
      assert.equal(typeof JSON.parse(reply.body).error, 'string');
    }
    assert.equal(await onDisk(), before);
  } finally {
    await on.close();
  }
});

test('a write body over the size limit is refused with 413, and the file does not change', async () => {
  const { on, put, onDisk } = await savedProfile('profile-large');
  const before = await onDisk();
  try {
    const reply = await put({ goals: [], kc: {}, pad: 'x'.repeat(100_000) });

    assert.equal(reply.status, 413, reply.body);
    assert.equal(await onDisk(), before);
  } finally {
    await on.close();
  }
});

test('the profile accepts GET, HEAD and PUT only; every other route still refuses a write method', async () => {
  const { on, origin } = await savedProfile('profile-methods');
  const headers = { Origin: origin, 'Content-Type': 'application/json' };
  try {
    for (const method of ['POST', 'DELETE', 'PATCH']) {
      const reply = await send(PROFILE, { on, method, headers, body: '{}' });
      assert.equal(reply.status, 405, `${method} ${PROFILE}`);
      assert.equal(reply.headers.allow, 'GET, HEAD, PUT');
    }
    const routes = ['/', '/index.html', '/api/plan', '/api/state', '/api/briefing?boss=Maggot%20King', '/api/monsters?q=maggot', '/api/icon?id=4151', '/api/events', '/nope'];
    for (const path of routes) {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const reply = await send(path, { on, method, headers, body: JSON.stringify(ONE_GOAL) });
        assert.equal(reply.status, 405, `${method} ${path}`);
        assert.equal(reply.headers.allow, 'GET, HEAD', `${method} ${path}`);
      }
    }
  } finally {
    await on.close();
  }
});

// The Hiscores read (ticket #80, ADR 1 in spec #72): kc and account type from Jagex's public Hiscores.
/** The Hiscores tables, by URL part. An account is on every table of its kind, as osrs-json-hiscores reads them. */
type Table = 'hiscore_oldschool' | 'hiscore_oldschool_ironman' | 'hiscore_oldschool_hardcore_ironman' | 'hiscore_oldschool_ultimate';
/** One table's entry for the player: the overall xp and the activity scores (-1 = no entry, as Jagex answers). */
interface Entry { xp: number; scores: Record<string, number> }

/** A fake Hiscores: answers each table from `tables` (no entry = 404), records each call, and fails like a lost network while `net.offline`. */
function fakeHiscores(tables: Partial<Record<Table, Entry>>, net: { offline?: boolean } = {}) {
  const calls: WikiCall[] = [];
  const fetchHiscores = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    if (net.offline) throw new TypeError('fetch failed');
    const url = new URL(String(input));
    const table = /^\/m=([a-z_]+)\/index_lite\.json$/.exec(url.pathname)?.[1];
    const entry = url.host === 'secure.runescape.com' ? tables[table as Table] : undefined;
    if (!entry) return new Response('<html>404</html>', { status: 404, headers: { 'Content-Type': 'text/html' } });
    // The shape of a real answer (index_lite.json, read 2026-11-29): skills, then activities with rank and score.
    return Response.json({
      name: url.searchParams.get('player'),
      skills: [{ id: 0, name: 'Overall', rank: 1000, level: 1500, xp: entry.xp }],
      activities: [
        { id: 0, name: 'Grid Points', rank: -1, score: -1 },
        ...Object.entries(entry.scores).map(([name, score], i) => ({ id: i + 1, name, rank: score < 0 ? -1 : 500, score })),
      ],
    });
  }) as typeof fetch;
  return { calls, fetchHiscores };
}

/** The tables of an ironman with `kc` Maggot King kills: the main table and the ironman table, with the same xp. */
const IRONMAN = (kc: number): Partial<Record<Table, Entry>> => ({
  hiscore_oldschool: { xp: 5_000_000, scores: { 'Maggot King': kc, Zulrah: -1 } },
  hiscore_oldschool_ironman: { xp: 5_000_000, scores: { 'Maggot King': kc, Zulrah: -1 } },
});

/** A server on the ironman fixture (player FixtureIron) with a typed kc of 12, the Hiscores read on, and a fake clock. */
async function hiscoresServer(name: string, fetchHiscores: typeof fetch, opts: { hiscores?: boolean; clock?: { now: number }; stateDir?: string } = {}) {
  const file = join(dir, name, 'profile.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(ONE_GOAL), { flag: 'wx' }).catch(() => undefined);
  const stateDir = opts.stateDir ?? join(dir, 'fixture');
  const clock = opts.clock ?? { now: Date.UTC(2026, 10, 29, 12) };
  const on = await startUiServer({
    port: 0, stateFile: join(stateDir, 'state.json'), bankFile: join(stateDir, 'bank.json'), pageDir: join(dir, 'page'), iconCacheDir: join(dir, 'icons'), bossNotesDir: NOTES, profileFile: file,
    hiscores: opts.hiscores ?? true, fetchHiscores, now: () => clock.now,
  });
  return { file, on, clock, view: async () => JSON.parse((await send(PROFILE, { on })).body) };
}

test('with a Hiscores answer, the kc and the account type reach the profile endpoint, and the kc drives the dry math', async () => {
  const jagex = fakeHiscores(IRONMAN(57));
  const { on, view } = await hiscoresServer('hiscores-answer', jagex.fetchHiscores);
  try {
    const shown = await view();

    assert.equal(shown.accountType, 'ironman');
    assert.deepEqual(shown.kc, { 'Maggot King': 12 }, 'the typed kc stays as typed');
    assert.equal(shown.hiscores.kc['Maggot King'], 57);
    assert.equal(shown.hiscores.ageMs, 0);
    assert.equal(shown.goals[0].dry.kc, 57);
  } finally {
    await on.close();
  }
});

test('the Hiscores request carries the player name and a generic User-Agent, and nothing else', async () => {
  const jagex = fakeHiscores(IRONMAN(57));
  const { on, view } = await hiscoresServer('hiscores-privacy', jagex.fetchHiscores);
  try {
    await view();

    assert.ok(jagex.calls.length > 0);
    for (const call of jagex.calls) {
      const url = new URL(call.url);
      assert.equal(url.origin, 'https://secure.runescape.com', call.url);
      assert.match(url.pathname, /^\/m=hiscore_oldschool[a-z_]*\/index_lite\.json$/, call.url);
      assert.deepEqual([...url.searchParams.entries()], [['player', 'FixtureIron']], call.url);
      assert.deepEqual(Object.keys(call.headers), ['user-agent']);
      assert.match(call.headers['user-agent'], /^osrs-pvm-coach\b/);
      assert.ok(!/FixtureIron|@|https?:/i.test(call.headers['user-agent']), call.headers['user-agent']);
    }
  } finally {
    await on.close();
  }
});

test('with no network, the account type is unknown and the typed kc drives the dry math', async () => {
  const jagex = fakeHiscores(IRONMAN(57), { offline: true });
  const { on, view } = await hiscoresServer('hiscores-offline', jagex.fetchHiscores);
  try {
    const shown = await view();

    assert.equal(shown.accountType, 'unknown');
    assert.equal(shown.hiscores, null);
    assert.equal(shown.goals[0].dry.kc, 12);
  } finally {
    await on.close();
  }
});

test('with no Hiscores entry for the boss, the typed kc drives the dry math', async () => {
  const jagex = fakeHiscores({
    hiscore_oldschool: { xp: 5_000_000, scores: { 'Maggot King': -1 } },
  });
  const { on, view } = await hiscoresServer('hiscores-no-entry', jagex.fetchHiscores);
  try {
    const shown = await view();

    assert.equal(shown.accountType, 'main');
    assert.equal(shown.hiscores.kc['Maggot King'], undefined);
    assert.equal(shown.goals[0].dry.kc, 12);
  } finally {
    await on.close();
  }
});

test('with no player name (logged out), the Hiscores are not asked and the typed kc is used', async () => {
  const jagex = fakeHiscores(IRONMAN(57));
  const { on, view } = await hiscoresServer('hiscores-no-name', jagex.fetchHiscores, { stateDir: join(dir, 'logged-out') });
  try {
    const shown = await view();

    assert.deepEqual(jagex.calls, []);
    assert.equal(shown.accountType, 'unknown');
    assert.equal(shown.goals[0].dry.kc, 12);
  } finally {
    await on.close();
  }
});

test('the cache asks the Hiscores again only after 5 minutes, and the page shows the age of the answer', async () => {
  const jagex = fakeHiscores(IRONMAN(57));
  const { on, clock, view } = await hiscoresServer('hiscores-cache', jagex.fetchHiscores);
  try {
    await view();
    const once = jagex.calls.length;
    clock.now += 4 * 60_000;
    const later = await view();

    assert.equal(jagex.calls.length, once, 'no new request within 5 minutes');
    assert.equal(later.hiscores.ageMs, 4 * 60_000);

    clock.now += 60_000;
    await view();
    assert.equal(jagex.calls.length, 2 * once, 'one new read after 5 minutes');
  } finally {
    await on.close();
  }
});

test('with no network, the cache also limits the requests', async () => {
  const net = { offline: true };
  const jagex = fakeHiscores(IRONMAN(57), net);
  const { on, clock, view } = await hiscoresServer('hiscores-cache-offline', jagex.fetchHiscores);
  try {
    await view();
    clock.now += 60_000;
    await view();

    assert.equal(jagex.calls.length, 1);
  } finally {
    await on.close();
  }
});

test('with the read off, the Hiscores are never asked and the typed kc is used', async () => {
  const jagex = fakeHiscores(IRONMAN(57));
  const { on, view } = await hiscoresServer('hiscores-off', jagex.fetchHiscores, { hiscores: false });
  try {
    const shown = await view();

    assert.deepEqual(jagex.calls, []);
    assert.equal(shown.accountType, 'unknown');
    assert.equal(shown.goals[0].dry.kc, 12);
  } finally {
    await on.close();
  }
});

test('the account type is the most specific table whose entry matches the main table', async () => {
  const at = (xp: number) => ({ xp, scores: { 'Maggot King': 57 } });
  const cases: [string, Partial<Record<Table, Entry>>][] = [
    ['main', { hiscore_oldschool: at(9) }],
    ['ironman', { hiscore_oldschool: at(9), hiscore_oldschool_ironman: at(9) }],
    ['hardcore ironman', { hiscore_oldschool: at(9), hiscore_oldschool_ironman: at(9), hiscore_oldschool_hardcore_ironman: at(9) }],
    ['ultimate ironman', { hiscore_oldschool: at(9), hiscore_oldschool_ironman: at(9), hiscore_oldschool_ultimate: at(9) }],
    // A dead hardcore keeps a frozen hardcore entry; a de-ironed account keeps a frozen ironman entry.
    ['ironman', { hiscore_oldschool: at(9), hiscore_oldschool_ironman: at(9), hiscore_oldschool_hardcore_ironman: at(5) }],
    ['ironman', { hiscore_oldschool: at(9), hiscore_oldschool_ironman: at(9), hiscore_oldschool_ultimate: at(5) }],
    ['main', { hiscore_oldschool: at(9), hiscore_oldschool_ironman: at(5) }],
  ];
  for (const [i, [expected, tables]] of cases.entries()) {
    const { on, view } = await hiscoresServer(`hiscores-type-${i}`, fakeHiscores(tables).fetchHiscores);
    try {
      assert.equal((await view()).accountType, expected, JSON.stringify(tables));
    } finally {
      await on.close();
    }
  }
});

test('with no network after a restart, the last Hiscores answer still shows, with its age', async () => {
  const clock = { now: Date.UTC(2026, 10, 29, 12) };
  const online = await hiscoresServer('hiscores-restart', fakeHiscores(IRONMAN(57)).fetchHiscores, { clock });
  try {
    await online.view();
  } finally {
    await online.on.close();
  }
  clock.now += 60 * 60_000;
  const offline = await hiscoresServer('hiscores-restart', fakeHiscores(IRONMAN(57), { offline: true }).fetchHiscores, { clock });
  try {
    const shown = await offline.view();

    assert.equal(shown.accountType, 'ironman');
    assert.equal(shown.hiscores.kc['Maggot King'], 57);
    assert.equal(shown.hiscores.ageMs, 60 * 60_000);
    assert.equal(shown.goals[0].dry.kc, 57);
  } finally {
    await offline.on.close();
  }
});

test('with no network, a stored Hiscores answer for another player name is not shown: the account type is unknown and the typed kc is used', async () => {
  const file = join(dir, 'hiscores-other-name', 'profile.json');
  await mkdir(dirname(file), { recursive: true });
  const otherPlayer = { name: 'SomeoneElse', accountType: 'ultimate ironman', kc: { 'Maggot King': 900 }, readAt: Date.UTC(2026, 10, 29, 11) };
  await writeFile(file, JSON.stringify({ ...ONE_GOAL, hiscores: otherPlayer }));
  const { on, view } = await hiscoresServer('hiscores-other-name', fakeHiscores(IRONMAN(57), { offline: true }).fetchHiscores);
  try {
    const shown = await view();

    assert.equal(shown.accountType, 'unknown');
    assert.equal(shown.hiscores, null);
    assert.equal(shown.goals[0].dry.kc, 12);
  } finally {
    await on.close();
  }
});

test('a write from the page keeps the last Hiscores answer in the profile file', async () => {
  const { file, on, view } = await hiscoresServer('hiscores-write', fakeHiscores(IRONMAN(57)).fetchHiscores);
  try {
    await view();
    const reply = await send(PROFILE, {
      on, method: 'PUT', headers: { Origin: `http://127.0.0.1:${on.port}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ goals: [FANG], kc: { 'Maggot King': 20 } }),
    });

    assert.equal(reply.status, 200, reply.body);
    assert.equal(JSON.parse(reply.body).accountType, 'ironman');
    const onDisk = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(onDisk.kc, { 'Maggot King': 20 });
    assert.equal(onDisk.hiscores.kc['Maggot King'], 57);
  } finally {
    await on.close();
  }
});
