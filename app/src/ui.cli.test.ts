// The `ui` entry point as a user runs it: `node dist/ui.js` with its flags, in a child process.
// Run with: npm run build && node --test dist/ui.test.js (from app/)
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

/** A port that is free now: the OS picks it, then it is released. */
async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, 'close');
  return port;
}

test('a --fixture run never reads the Hiscores', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ui-cli-test-'));
  const fixture = join(dir, 'fixture');
  await cp(resolve('fixtures', 'ironman-v2'), fixture, { recursive: true });
  // The child's global fetch records each URL in a file and fails like a lost network.
  const calls = join(dir, 'fetch-calls.txt');
  const preload = join(dir, 'record-fetch.mjs');
  await writeFile(calls, '');
  await writeFile(preload, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url) => { appendFileSync(${JSON.stringify(calls)}, String(url) + '\\n'); throw new TypeError('fetch failed'); };
`);
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, resolve('dist', 'ui.js'), '--fixture', fixture, '--port', String(port)]);
  try {
    let out = '';
    child.stdout.setEncoding('utf8');
    await new Promise<void>((started, failed) => {
      child.stdout.on('data', (chunk: string) => { out += chunk; if (out.includes('Bank mode:')) started(); });
      child.once('exit', (code) => failed(new Error(`ui.js exited with ${code}: ${out}`)));
    });

    const reply = await fetch(`http://127.0.0.1:${port}/api/profile`);

    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).accountType, 'unknown');
    assert.equal(await readFile(calls, 'utf8'), '', 'no request from the child');
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
