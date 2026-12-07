import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTestSyscallHook } from '@ai-ecoverse/slicc-kernel/testing';
import { withJsh, wrapCommandMain } from './helpers.mjs';
import { watchdog } from '../../scripts/watchdog.mjs';

const program = `
const { fork } = require('child_process');
const net = require('net');
const fs = require('fs');
const when = process.argv[2];
if (process.send) {
  process.on('message', (m, socket) => {
    if (!socket) return process.send('the child got ' + m);
    if (when === 'exits') {
      fs.writeFileSync(__dirname + '/exits.out', 'the child got ' + m.text + ' and a socket\\n');
      fs.existsSync(__dirname + '/.the-child-wrote');
      return socket.destroy();
    }
    process.send('the child got ' + m.text + ' and a socket');
    socket.on('data', (d) => socket.end('the child got ' + JSON.stringify(String(d))));
    socket.write('ready\\n');
  });
  return;
}
const later = when === 'at once' ? (fn) => fn() : setImmediate;
const parent = [];
const client = [];
const child = fork(__filename, [when]);
const messages = [];
child.on('message', (m) => messages.push(m));
const server = net.createServer((socket) => {
  socket.on('data', (d) => parent.push('the parent got ' + JSON.stringify(String(d))));
  socket.once('data', () =>
    later(() => {
      if (when === 'circular') {
        const message = {};
        message.self = message;
        try {
          child.send(message, socket, (err) => parent.push('send callback ' + err));
        } catch (err) {
          parent.push('send threw ' + err.name);
        }
        parent.push('a plain send returned ' + child.send('plain'));
        child.once('message', () => {
          peer.destroy();
          server.close();
          child.disconnect();
        });
        return;
      }
      const message = { text: 'socket' };
      parent.push('send returned ' + child.send(message, socket, (err) => parent.push('send callback ' + err)));
      message.text = 'a message changed after the send';
      if (when === 'exits') process.exit(0);
      parent.push('a plain send returned ' + child.send('plain'));
      process.nextTick(() => parent.push('a tick after the sends'));
      Promise.resolve().then(() => {}).then(() => {}).then(() => parent.push('a promise job after the sends'));
    })
  );
});
let peer;
server.listen(0, () => {
  const c = (peer = net.connect(server.address().port, () => c.write('first\\n')));
  c.on('data', (d) => {
    client.push('the client got ' + JSON.stringify(String(d)));
    if (String(d) === 'ready\\n') c.write('second\\n');
  });
  c.on('end', () => {
    server.close();
    child.disconnect();
  });
});
child.on('exit', (code) => {
  for (const line of [...parent, ...client, ...messages, 'child exit ' + code]) console.log(line);
});
`;

const wrapper = `export default function node(ctx) {
  const report = (message) => ctx.write(2, message + '\\n');
  const took = [...ctx.argv].includes('took');
  const conns = new Map();
  const watch = (conn) => {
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
    const seen = { pulling: () => pulling, stopped: () => stopped, sent: false };
    const stopReading = async () => {
      stopped = true;
      if (took && pulling) pulled.enqueue(new TextEncoder().encode('early\\n'));
      await conn.stopReading();
    };
    const close = async () => {
      const pending = seen.sent && !stopped && pulling;
      if (pending) {
        const taken = await pending;
        if (taken > 0) await report('the parent read ' + taken + ' bytes of the socket it sent');
      }
      await conn.close();
      if (seen.sent) await ctx.fs.exists('/os/.the-parent-closed-the-sent-socket');
    };
    const proxy = new Proxy(conn, {
      get(target, key) {
        if (key === 'readable') return readable;
        if (key === 'stopReading') return stopReading;
        if (key === 'close') return close;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    conns.set(conn.fd, seen);
    return proxy;
  };
  const held = (conn) => {
    const inner = conn.readable.getReader();
    let gate;
    const readable = new ReadableStream(
      {
        async pull(controller) {
          await (gate ??= ctx.fs.exists('/os/.the-child-reads-the-socket'));
          const { value, done } = await inner.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: (reason) => inner.cancel(reason),
      },
      { highWaterMark: 0 }
    );
    return new Proxy(conn, {
      get(target, key) {
        if (key === 'readable') return readable;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  const watched = (listener) =>
    new Proxy(listener, {
      get(target, key) {
        if (key === 'accept') return (...args) => target.accept(...args).then(watch);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const net = new Proxy(ctx.net, {
    get(target, key) {
      if (key === 'listen') return (...args) => target.listen(...args).then(watched);
      if (key === 'adopt') return (...args) => target.adopt(...args).then((it) => (typeof it.accept === 'function' ? it : held(it)));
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
  const sendmsg = (fd, data, options) => {
    for (const sent of options?.fds ?? []) {
      const seen = conns.get(sent);
      if (!seen) continue;
      seen.sent = true;
      if (seen.pulling() && !seen.stopped()) ctx.sync.write(2, new TextEncoder().encode('the parent sent a socket with a read pending\\n'));
    }
    return ctx.sync.sendmsg(fd, data, options);
  };
  const sync = ctx.sync && new Proxy(ctx.sync, {
    get(target, key) {
      if (key === 'net') return syncNet;
      if (key === 'sendmsg') return sendmsg;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return __main(new Proxy({}, { get: (_, key) => (key === 'net' ? net : key === 'sync' ? sync : ctx[key]), has: (_, key) => key in ctx }));
}
`;

describe('child_process send of a socket that is being read (kernel)', () => {
  let jsh;
  before(async () => {
    jsh = await withJsh();
    await jsh.kernel.writeFile('/node_modules/@ai-ecoverse/slicc-jsh/dist/node.mjs', wrapCommandMain('node', wrapper));
    await jsh.kernel.writeFile('/os/send.js', program);
  });
  after(async () => {
    setTestSyscallHook(undefined);
    await jsh?.close();
  });

  const check = async (argv, stdout, output) => {
    let closed;
    let wrote;
    const parentClosed = new Promise((resolve) => (closed = resolve));
    const childWrote = new Promise((resolve) => (wrote = resolve));
    setTestSyscallHook(({ op, path }) => {
      if (op !== 'path-request') return;
      if (path === '/os/.the-child-wrote') wrote();
      if (path === '/os/.the-parent-closed-the-sent-socket') closed();
      if (path === '/os/.the-child-reads-the-socket') return parentClosed;
    });
    let watch;
    let lost;
    const stuck = new Promise((_, reject) => {
      watch = watchdog(argv.join(' '), reject);
      lost = reject;
    });
    let stderr = '';
    const onStderr = (chunk) => {
      watch.seen(chunk);
      stderr += chunk;
      if (stderr.includes('bytes of the socket it sent')) lost(new Error(stderr));
    };
    try {
      const run = jsh.run(['node', 'send.js', ...argv], { onStdout: watch.seen, onStderr });
      const result = await Promise.race([run, stuck]);
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, stdout, '']);
      if (output === undefined) return;
      await Promise.race([childWrote, stuck]);
      const written = await jsh.kernel.readFile('/os/exits.out').then((bytes) => new TextDecoder().decode(bytes), () => '');
      assert.equal(written, output);
    } finally {
      watch.stop();
      setTestSyscallHook(undefined);
    }
  };

  const node = (parent) =>
    [
      ...parent,
      'the client got "ready\\n"',
      'the client got "the child got \\"second\\\\n\\""',
      'the child got socket and a socket',
      'the child got plain',
      'child exit 0',
    ].join('\n') + '\n';

  for (const when of ['at once', 'later']) {
    it(`a socket sent ${when} from its first 'data': the child gets what the peer sends next`, () =>
      check(
        [when],
        node([
          'the parent got "first\\n"',
          'send returned true',
          'a plain send returned true',
          'a tick after the sends',
          'a promise job after the sends',
          'send callback null',
        ])
      ));
  }

  it('bytes the stopped read took go to the parent, as data that came before the send', () =>
    check(
      ['later', 'took'],
      node([
        'the parent got "first\\n"',
        'send returned true',
        'a plain send returned true',
        'a tick after the sends',
        'a promise job after the sends',
        'the parent got "early\\n"',
        'send callback null',
      ])
    ));

  it('a message that fails to serialize while a read is pending: later sends still go', () =>
    check(
      ['circular'],
      ['the parent got "first\\n"', 'send threw TypeError', 'a plain send returned true', 'the child got plain', 'child exit 0'].join('\n') + '\n'
    ));

  it('a program that exits right after the send: the child still gets the socket', () =>
    check(['exits'], '', 'the child got socket and a socket\n'));
});
