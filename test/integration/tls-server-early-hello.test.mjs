import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withJsh, wrapCommandMain } from './helpers.mjs';
import { makeCa } from './tls-certs.mjs';
import { watchdog } from '../../scripts/watchdog.mjs';

const program = `
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const https = require('https');
const [key, cert, ca] = ['key', 'cert', 'ca'].map((name) => fs.readFileSync(__dirname + '/' + name + '.pem', 'utf8'));
const listen = (server) => new Promise((resolve) => server.listen(0, () => resolve(server.address().port)));
const servers = {
  https: () => https.createServer({ key, cert }, (req, res) => res.end('hello ' + req.url)),
  tls: () => tls.createServer({ key, cert }, (socket) => socket.end('hello from tls')),
  'net and a TLSSocket': () =>
    net.createServer((raw) => {
      const socket = new tls.TLSSocket(raw, { isServer: true, key, cert });
      socket.on('secure', () => socket.end('hello from a TLSSocket'));
    }),
};
const get = (port) =>
  new Promise((resolve, reject) => {
    https
      .get({ host: 'localhost', port, path: '/x', ca, agent: false }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve(res.statusCode + ' ' + body));
      })
      .on('error', reject);
  });
const read = (port) =>
  new Promise((resolve, reject) => {
    const socket = tls.connect({ host: 'localhost', port, servername: 'localhost', ca });
    let data = '';
    socket.on('data', (d) => (data += d));
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
  });
(async () => {
  const kind = process.argv[2];
  const server = servers[kind]();
  const port = await listen(server);
  console.log(await (kind === 'https' ? get(port) : read(port)));
  server.close();
})();
`;

const wrapper = `export default function node(ctx) {
  const plain = new WeakMap();
  const watch = (conn) => {
    const inner = conn.readable.getReader();
    let pulling = null;
    const readable = new ReadableStream(
      {
        pull(controller) {
          pulling = inner.read().then(
            ({ value, done }) => {
              pulling = null;
              if (done) controller.close();
              else controller.enqueue(value);
              return done ? 0 : value.length;
            },
            (err) => {
              pulling = null;
              controller.error(err);
              return 0;
            }
          );
          return pulling;
        },
        cancel: (reason) => inner.cancel(reason),
      },
      { highWaterMark: 0 }
    );
    const proxy = new Proxy(conn, {
      get(target, key) {
        if (key === 'readable') return readable;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    plain.set(proxy, { conn, inner, pulling: () => pulling });
    return proxy;
  };
  const watched = (listener) =>
    new Proxy(listener, {
      get(target, key) {
        if (key === 'accept') return (...args) => target.accept(...args).then(watch);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const secure = async (conn, tls) => {
    const seen = plain.get(conn);
    if (!seen) return ctx.net.secure(conn, tls);
    const pending = seen.pulling();
    if (pending) {
      const taken = await pending;
      if (taken > 0) {
        await ctx.write(2, 'the plain socket read ' + taken + ' bytes of the hello\\n');
        throw Object.assign(new Error('the hello is gone'), { code: 'EIO' });
      }
    } else {
      await ctx.select({ read: [seen.conn.fd] });
    }
    seen.inner.releaseLock();
    return ctx.net.secure(seen.conn, tls);
  };
  const net = new Proxy(ctx.net, {
    get(target, key) {
      if (key === 'listen') return (...args) => target.listen(...args).then(watched);
      if (key === 'secure') return secure;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const syncNet = ctx.sync?.net && new Proxy(ctx.sync.net, {
    get(target, key) {
      if (key === 'listen') return (...args) => watched(target.listen(...args));
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const sync = ctx.sync && new Proxy(ctx.sync, {
    get(target, key) {
      if (key === 'net') return syncNet;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return __main(new Proxy({}, { get: (_, key) => (key === 'net' ? net : key === 'sync' ? sync : ctx[key]), has: (_, key) => key in ctx }));
}
`;

describe('a TLS server whose client hello is in before its handshake starts (kernel)', () => {
  let jsh;
  before(async () => {
    jsh = await withJsh({ tlsEngine: true });
    const ca = makeCa();
    const leaf = ca.server('localhost');
    await jsh.kernel.writeFile('/node_modules/@ai-ecoverse/slicc-jsh/dist/node.mjs', wrapCommandMain('node', wrapper));
    await jsh.kernel.writeFile('/os/server.js', program);
    await jsh.kernel.writeFile('/os/key.pem', leaf.key);
    await jsh.kernel.writeFile('/os/cert.pem', leaf.cert);
    await jsh.kernel.writeFile('/os/ca.pem', ca.pem);
  });
  after(() => jsh?.close());

  for (const [kind, reply] of [
    ['https', '200 hello /x'],
    ['tls', 'hello from tls'],
    ['net and a TLSSocket', 'hello from a TLSSocket'],
  ]) {
    it(`${kind}: the hello goes to the handshake, not to a read of the plain socket`, async () => {
      let watch;
      const stuck = new Promise((_, reject) => (watch = watchdog(kind, reject)));
      const run = jsh.run(['node', 'server.js', kind], { onStdout: watch.seen, onStderr: watch.seen });
      const result = await Promise.race([run, stuck]).finally(watch.stop);
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, `${reply}\n`, '']);
    });
  }
});
