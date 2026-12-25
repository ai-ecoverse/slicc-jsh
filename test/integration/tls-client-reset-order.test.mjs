import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withJsh, wrapCommandMain } from './helpers.mjs';
import { node22Bin, node22Env } from '../../scripts/node22.mjs';
import { watchdog } from '../../scripts/watchdog.mjs';

Object.assign(process.env, { FORCE_COLOR: '1', NO_COLOR: '1' });

const program = `
const net = require('net');
const tls = require('tls');
const https = require('https');
const os = require('os');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const listen = (onHello, gone, ready) => {
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.on('close', () => {
      server.close();
      gone();
    });
    if (onHello) s.once('data', () => s.resetAndDestroy());
    else s.resetAndDestroy();
  });
  server.listen(0, '127.0.0.1', () => ready(server.address().port));
};

const [, , kind, order, where] = process.argv;

const request = (port, connecting) => {
  const options = { port, host: '127.0.0.1', rejectUnauthorized: false };
  const c = kind === 'tls.connect' ? tls.connect(options) : https.request(options);
  c.on('error', (e) => {
    console.log(JSON.stringify({
      message: e.message.replace(':' + port, ':<port>'),
      code: e.code,
      errno: e.errno === -os.constants.errno[e.code],
      syscall: e.syscall,
      address: e.address,
      port: e.port === port,
      keys: Object.keys(e),
    }));
  });
  c.on('close', () => console.log('close'));
  if (kind === 'https.request') c.end();
  connecting();
};

if (!isMainThread) {
  const gone = new Int32Array(workerData);
  listen(false, () => {
    Atomics.store(gone, 0, 1);
    Atomics.notify(gone, 0);
  }, (port) => parentPort.postMessage(port));
} else if (where === 'host' && order === 'before') {
  const gone = new Int32Array(new SharedArrayBuffer(4));
  new Worker(__filename, { workerData: gone.buffer }).once('message', (port) =>
    request(port, () => process.nextTick(() => Atomics.wait(gone, 0, 0)))
  );
} else {
  listen(where === 'host', () => {}, (port) => request(port, () => {}));
}
`;

const wrapper = `export default function node(ctx) {
  const order = ctx.env.RESET_ORDER;
  let reset;
  const wasReset = new Promise((resolve) => (reset = resolve));
  const over = (target, own) =>
    new Proxy(target, {
      get(_, key) {
        if (Object.hasOwn(own, key)) return own[key];
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const accepted = async (conn) => {
    if (order === 'after') await ctx.select({ read: [conn.fd] });
    return over(conn, { reset: () => conn.reset().then(reset) });
  };
  const listening = (listener) => over(listener, { accept: (...args) => listener.accept(...args).then(accepted) });
  const connect = async ({ tls, ...options }) => {
    if (!tls || order !== 'before') return ctx.net.connect({ ...options, ...(tls ? { tls } : {}) });
    const socket = await ctx.net.connect(options);
    await wasReset;
    return ctx.net.connect({ ...options, socket, tls });
  };
  const net = over(ctx.net, { connect, listen: (...args) => ctx.net.listen(...args).then(listening) });
  const sync = ctx.sync?.net
    ? over(ctx.sync, { net: over(ctx.sync.net, { listen: (...args) => listening(ctx.sync.net.listen(...args)) }) })
    : ctx.sync;
  return __main(new Proxy({}, { get: (_, key) => (key === 'net' ? net : key === 'sync' ? sync : ctx[key]), has: (_, key) => key in ctx }));
}
`;

const errors = {
  before: {
    message: 'connect ECONNRESET 127.0.0.1:<port>',
    code: 'ECONNRESET',
    errno: true,
    syscall: 'connect',
    address: '127.0.0.1',
    port: true,
    keys: ['errno', 'code', 'syscall', 'address', 'port'],
  },
  after: { message: 'read ECONNRESET', code: 'ECONNRESET', errno: true, syscall: 'read', port: false, keys: ['errno', 'code', 'syscall'] },
};

const orders = {
  before: "before the client's connect completes",
  after: 'once the ClientHello is in',
};

function watched(label, start) {
  let watch;
  const stuck = new Promise((_, reject) => (watch = watchdog(label, reject)));
  return Promise.race([start(watch.seen), stuck]).finally(watch.stop);
}

describe('a TLS server that resets the connection: the order decides connect or read ECONNRESET', () => {
  let jsh;
  let dir;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'jsh-reset-order-'));
    writeFileSync(join(dir, 'main.js'), program);
    jsh = await withJsh({ tlsEngine: true });
    await jsh.kernel.writeFile('/node_modules/@ai-ecoverse/slicc-jsh/dist/node.mjs', wrapCommandMain('node', wrapper));
    await jsh.kernel.writeFile('/os/main.js', program);
  });
  after(() => {
    jsh?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const host = (args) => (seen) =>
    new Promise((resolve, reject) => {
      const child = spawn(node22Bin(), ['main.js', ...args, 'host'], { cwd: dir, env: node22Env(), stdio: ['ignore', 'pipe', 'pipe'] });
      after(() => child.kill());
      const out = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) {
        child[name].on('data', (chunk) => {
          seen(chunk);
          out[name] += chunk;
        });
      }
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, ...out }));
    });
  const kernel = (args) => (seen) =>
    jsh.run(['node', 'main.js', ...args, 'jsh'], { env: { RESET_ORDER: args[1] }, onStdout: seen, onStderr: seen });

  for (const [where, run] of [['host Node 22.22.0', host], ['jsh', kernel]]) {
    for (const kind of ['tls.connect', 'https.request']) {
      for (const order of ['before', 'after']) {
        it(`${where}, ${kind}: reset ${orders[order]}`, async () => {
          const { status, stdout, stderr } = await watched(`${where} ${kind} ${order}`, run([kind, order]));
          assert.deepEqual([status, stdout, stderr], [0, `${JSON.stringify(errors[order])}\nclose\n`, '']);
        });
      }
    }
  }
});
