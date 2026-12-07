import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withJsh, wrapCommandMain } from './helpers.mjs';
import { makeCa } from './tls-certs.mjs';
import { watchdog } from '../../scripts/watchdog.mjs';

const program = `
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const [key, cert, ca] = ['key', 'cert', 'ca'].map((name) => fs.readFileSync(__dirname + '/' + name + '.pem', 'utf8'));
const [kind, when, client = 'reads'] = process.argv.slice(2);
const later = when === 'later' ? setImmediate : (fn) => fn();
const serve = (raw, reply) => {
  const socket = new tls.TLSSocket(raw, { isServer: true, key, cert });
  socket.on('secure', () => socket.end(reply));
  socket.on('error', (e) => console.log('server error', e.code));
  socket.on('close', () => client === 'gives up' && console.log('the server saw the client go'));
};
const servers = {
  'reads STARTTLS': () =>
    net.createServer((raw) => {
      let wrapped = false;
      raw.on('data', (d) => wrapped && console.log('plain data after the switch: ' + JSON.stringify(String(d))));
      raw.once('data', (line) =>
        later(() => {
          raw.write('go\\n');
          wrapped = true;
          serve(raw, 'hello after ' + String(line).trim());
        })
      );
    }),
  greets: () =>
    net.createServer((raw) => {
      raw.write('go\\n');
      serve(raw, 'hello after a greeting');
    }),
};
const server = servers[kind]();
server.listen(0, () => {
  const plain = net.connect(server.address().port, 'localhost', () => kind === 'reads STARTTLS' && plain.write('STARTTLS\\n'));
  plain.once('data', (go) =>
    later(() => {
      const socket = tls.connect({ socket: plain, servername: 'localhost', ca });
      let data = String(go).trim() + ', ';
      socket.on('data', (d) => (data += d));
      socket.on('close', () => {
        if (client === 'gives up') return server.close();
        console.log(data);
        server.close();
      });
      socket.on('error', (e) => console.log('client error', e.code));
      if (client === 'gives up') socket.destroy();
    })
  );
});
`;

const wrapper = `export default function node(ctx) {
  const plain = new WeakMap();
  const report = async (message) => {
    await ctx.write(2, message + '\\n');
    throw Object.assign(new Error(message), { code: 'EIO' });
  };
  const took = [...ctx.argv].includes('took');
  const watch = (conn, accepted = false) => {
    const inner = conn.readable.getReader();
    let pulling = null;
    let stopped = false;
    let pulled;
    const readable = new ReadableStream(
      {
        pull(controller) {
          pulled = controller;
          pulling = inner.read().then(
            ({ value, done }) => {
              pulling = null;
              if (done) controller.close();
              else controller.enqueue(value);
              return done ? 0 : value.length;
            },
            (err) => {
              pulling = null;
              if (!stopped) controller.error(err);
              return 0;
            }
          );
          return pulling;
        },
        cancel: (reason) => inner.cancel(reason),
      },
      { highWaterMark: 0 }
    );
    const stopReading = async () => {
      stopped = true;
      if (took && accepted && pulling) pulled.enqueue(new TextEncoder().encode('early\\n'));
      await conn.stopReading();
    };
    const proxy = new Proxy(conn, {
      get(target, key) {
        if (key === 'readable') return readable;
        if (key === 'stopReading') return stopReading;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    plain.set(proxy, { conn, inner, pulling: () => pulling, stopped: () => stopped, stop: stopReading });
    return proxy;
  };
  const watched = (listener) =>
    new Proxy(listener, {
      get(target, key) {
        if (key === 'accept') return (...args) => target.accept(...args).then((conn) => watch(conn, true));
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const handOver = async (seen, side) => {
    if (seen.pulling() && !seen.stopped()) {
      await ctx.write(2, 'the ' + side + ' upgraded a plain socket with a read pending\\n');
      await seen.stop();
    }
    seen.inner.releaseLock();
  };
  const secure = async (conn, tls) => {
    const seen = plain.get(conn);
    if (!seen) return ctx.net.secure(conn, tls);
    const pending = seen.pulling();
    if (pending && !seen.stopped()) {
      const taken = await pending;
      if (taken > 0) await report('the plain socket read ' + taken + ' bytes of the hello');
    }
    await ctx.select({ read: [seen.conn.fd] });
    await handOver(seen, 'server');
    return ctx.net.secure(seen.conn, tls);
  };
  const connect = async (options) => {
    const seen = options?.socket && plain.get(options.socket);
    if (!seen) return ctx.net.connect(options).then((conn) => (options?.socket ? conn : watch(conn)));
    await handOver(seen, 'client');
    return ctx.net.connect({ ...options, socket: seen.conn });
  };
  const net = new Proxy(ctx.net, {
    get(target, key) {
      if (key === 'listen') return (...args) => target.listen(...args).then(watched);
      if (key === 'secure') return secure;
      if (key === 'connect') return connect;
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

describe('STARTTLS over a plain socket that was read first (kernel)', () => {
  let jsh;
  before(async () => {
    jsh = await withJsh({ tlsEngine: true });
    const ca = makeCa();
    const leaf = ca.server('localhost');
    await jsh.kernel.writeFile('/node_modules/@ai-ecoverse/slicc-jsh/dist/node.mjs', wrapCommandMain('node', wrapper));
    await jsh.kernel.writeFile('/os/starttls.js', program);
    await jsh.kernel.writeFile('/os/key.pem', leaf.key);
    await jsh.kernel.writeFile('/os/cert.pem', leaf.cert);
    await jsh.kernel.writeFile('/os/ca.pem', ca.pem);
  });
  after(() => jsh?.close());

  const check = async (argv, stdout) => {
    let watch;
    const stuck = new Promise((_, reject) => (watch = watchdog(argv.join(' '), reject)));
    const run = jsh.run(['node', 'starttls.js', ...argv], { onStdout: watch.seen, onStderr: watch.seen });
    const result = await Promise.race([run, stuck]).finally(watch.stop);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, stdout, '']);
  };

  for (const [server, reply] of [
    ['reads STARTTLS', 'go, hello after STARTTLS'],
    ['greets', 'go, hello after a greeting'],
  ]) {
    for (const when of ['at once', 'later']) {
      it(`a server that ${server}, wrapping ${when}: the handshakes get the hellos, not a plain read`, () =>
        check([server, when], `${reply}\n`));
      it(`a server that ${server}, wrapping ${when}, and a client that gives up during the switch`, () =>
        check([server, when, 'gives up'], 'the server saw the client go\n'));
    }
  }

  it('bytes a stopped plain read took go to the plain socket', () =>
    check(['reads STARTTLS', 'later', 'took'], 'plain data after the switch: "early\\n"\ngo, hello after STARTTLS\n'));
});
