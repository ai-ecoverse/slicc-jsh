import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const RUN = fileURLToPath(new URL('../fixtures/browser-launch/run.mjs', import.meta.url));
const TAKE = fileURLToPath(new URL('../fixtures/browser-launch/take-freed-port.mjs', import.meta.url));
const ENDS_WITHIN = 120_000;

function run(env = {}, execArgv = []) {
  const { NODE_TEST_CONTEXT, ...parent } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...execArgv, '--test-reporter=tap', RUN], { env: { ...parent, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), ENDS_WITHIN);
    child.on('error', reject);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, out });
    });
  });
}

test('a browser-* file launches its own browser and ends', { timeout: 300_000 }, async () => {
  const r = await run();
  assert.deepEqual([r.status, r.signal], [0, null], r.out);
  assert.match(r.out, /^# pass 1$/m, r.out);
});

test('a port freed for the browser and taken by another server before it binds: the browser endpoint is still its own', { timeout: 300_000 }, async () => {
  const r = await run({}, [`--import=${TAKE}`]);
  assert.deepEqual([r.status, r.signal], [0, null], r.out);
  assert.match(r.out, /^# pass 1$/m, r.out);
});

test('a launch that fails once its browser runs closes the browser, prints its error and ends', { timeout: 300_000 }, async () => {
  const r = await run({ JSH_LAUNCH_FAIL: 'launch' });
  assert.deepEqual([r.status, r.signal], [1, null], r.out);
  assert.match(r.out, /injected: DevToolsActivePort unreadable/, r.out);
});

test('a failing browser test prints its error and ends', { timeout: 300_000 }, async () => {
  const r = await run({ JSH_LAUNCH_FAIL: 'test' });
  assert.deepEqual([r.status, r.signal], [1, null], r.out);
  assert.match(r.out, /injected: the browser test fails/, r.out);
});
