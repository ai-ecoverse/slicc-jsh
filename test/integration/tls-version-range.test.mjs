import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcp, createServer as createTcp } from 'node:net';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';
import { createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { withJsh } from './helpers.mjs';
import { makeCa } from './tls-certs.mjs';

const UPLINK = '203.0.113.10';
const ENGINE = '/node_modules/@ai-ecoverse/wasm-tls-engine/dist/slicc-tls-engine.mjs';

function pipeTo(port) {
  return (peer) => {
    const sock = tcp(port, '127.0.0.1');
    sock.on('data', (d) => peer.write(new Uint8Array(d)));
    sock.on('end', () => peer.end());
    sock.on('error', () => peer.end());
    void (async () => {
      for (;;) {
        const bytes = await peer.read().catch(() => null);
        if (!bytes) {
          sock.end();
          return;
        }
        sock.write(bytes);
      }
    })();
  };
}

function recordingTransport(seen) {
  return {
    traits: { manualRedirects: true, encodedBodies: false, maxRequestBody: 1 << 20, websocket: true, streamingBodies: true },
    async fetch(req) {
      seen.push(`${req.method} ${req.url}`);
      return {
        status: 200,
        statusText: 'OK',
        headers: [],
        body: (async function* () {
          yield new TextEncoder().encode('from the transport');
        })(),
        cancel: async () => {},
      };
    },
    async websocket(req) {
      seen.push(`WebSocket ${req.url}`);
      throw Object.assign(new Error('from the transport'), { code: 'ECONNREFUSED' });
    },
  };
}

const serverFrame = (first, payload = '') => {
  const bytes = Buffer.from(payload);
  const head = bytes.length < 126 ? [first, bytes.length] : [first, 126, bytes.length >> 8, bytes.length & 255];
  return Buffer.concat([Buffer.from(head), bytes]);
};

const HANDSHAKES = {
  '/noconn': ({ accept }) => ['Upgrade: websocket', accept],
  '/badaccept': () => ['Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Accept: x'],
  '/ext': ({ whole }) => [...whole, 'Sec-WebSocket-Extensions: permessage-deflate'],
  '/other': ({ whole }) => [...whole, 'Sec-WebSocket-Protocol: other'],
};

const NORMAL = Buffer.from([3, 232]);
const FRAMES = {
  '/fragments': [serverFrame(0x01, 'a'), serverFrame(0x89, 'ping'), serverFrame(0x8a, 'pong'), serverFrame(0x80, 'b'), serverFrame(0x88, NORMAL)],
  '/burst': [...Array.from({ length: 50 }, (_, i) => serverFrame(0x81, `${i}`)), serverFrame(0x88, NORMAL)],
  '/nocode': [serverFrame(0x88)],
  '/masked': [Buffer.from([0x81, 0x82, 1, 2, 3, 4, 105, 107])],
  '/reserved': [serverFrame(0xc1, 'hi')],
  '/opcode': [serverFrame(0x83)],
  '/longping': [serverFrame(0x89, 'x'.repeat(126))],
  '/continuation': [serverFrame(0x80)],
  '/nested': [serverFrame(0x01), serverFrame(0x81)],
  '/huge': [Buffer.from([0x82, 127, 0, 0, 1, 0, 0, 0, 0, 0])],
  '/utf8': [serverFrame(0x81, Buffer.from([0xff]))],
  '/onebyte': [serverFrame(0x88, 'x')],
  '/badcode': [serverFrame(0x88, Buffer.from([3, 231]))],
};

function rawWebSocket(said) {
  return (socket) => {
    socket.on('error', () => {});
    let head = '';
    socket.on('data', function first(chunk) {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.off('data', first);
      const path = head.split(' ')[1];
      const key = /sec-websocket-key: (.*)\r\n/i.exec(head)[1];
      const accept = `Sec-WebSocket-Accept: ${createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}`;
      const whole = ['Upgrade: websocket', 'Connection: Upgrade', accept];
      const lines = HANDSHAKES[path]?.({ accept, whole }) ?? whole;
      const reply = Buffer.from(['HTTP/1.1 101 Switching Protocols', ...lines, '', ''].join('\r\n'));
      socket.write(Buffer.concat([reply, ...(FRAMES[path] ?? [])]));
      if (path === '/drop') socket.end();
      socket.on('data', (c) => {
        const size = c[1] & 127;
        const payload = Buffer.from(c.subarray(6, 6 + size).map((b, i) => b ^ c[2 + (i & 3)]));
        const opcode = c[0] & 15;
        said.push(`${path} ${opcode} ${opcode === 8 && size ? payload.readUInt16BE(0) : payload}`);
        if (opcode === 8) socket.end();
      });
    });
  };
}

const PROGRAM = `
const fs = require('fs');
const https = require('https');
const net = require('net');
const tls = require('tls');
const ports = JSON.parse(process.env.PORTS);
const own = { key: fs.readFileSync('server.key'), cert: fs.readFileSync('server.crt') };
const ca = fs.readFileSync('ca.pem');
const only12 = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };
const only13 = { minVersion: 'TLSv1.3' };
const said = (label, socket) => new Promise((resolve) => {
  let text = '';
  socket.on('secureConnect', () => {
    text += socket.getProtocol() + ' ';
    if (socket.getProtocol() === null) socket.destroy();
  });
  socket.on('data', (d) => (text += d));
  socket.on('error', (e) => (text += e.code + ' ' + e.message));
  socket.on('close', () => { console.log(label + ': ' + text); resolve(); });
});
const direct = (label, options) => said(label, tls.connect({ host: 'secure.test', servername: 'secure.test', ca, ...options }));
const over = (label, options) => new Promise((resolve) => {
  const raw = net.connect(ports.starttls, 'secure.test', () => raw.write('STARTTLS'));
  raw.on('error', () => {});
  raw.once('data', () => resolve(said(label, tls.connect({ socket: raw, servername: 'secure.test', ca, ...options }))));
});
const get = (label, options) => new Promise((resolve) => {
  const agent = new https.Agent(options.agent);
  https.get({ ...options, agent }, (res) => {
    let text = '';
    res.on('data', (d) => (text += d));
    res.on('end', () => { console.log(label + ': ' + text); agent.destroy(); resolve(); });
  }).on('error', (e) => { console.log(label + ': ' + e.code + ' ' + e.message); resolve(); });
});
const plain = (label, options) => new Promise((resolve) => {
  const said = (text) => { console.log(label + ': ' + text); resolve(); };
  try {
    https.get({ host: 'secure.test', port: ports.https, ...options }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => said(text));
    }).on('error', (e) => said(e.code + ' ' + e.message));
  } catch (e) {
    said('throws ' + e.code + ' ' + e.message);
  }
});
const fetched = async (label, url, options) => {
  try {
    const res = await fetch(url, options);
    console.log(label + ': ' + res.status + ' ' + (await res.text()) + (res.redirected ? ' redirected' : ''));
  } catch (e) {
    console.log(label + ': ' + e.message + ', ' + e.cause.code + ' ' + e.cause.message);
  }
};
const socketed = (label, url, protocols, opened) => new Promise((resolve) => {
  const events = [];
  const done = (event) => { events.push(event); console.log(label + ': ' + events.join(', ')); resolve(); };
  const ws = new WebSocket(url, protocols);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { events.push('open' + (ws.protocol && ' ' + ws.protocol)); opened?.(ws); };
  ws.onmessage = (e) => { events.push(typeof e.data === 'string' ? e.data : e.data.byteLength + ' bytes'); if (e.data === 'bye') ws.close(3001, 'done'); };
  ws.onerror = (e) => done(e.error.message + ', ' + e.error.cause.code + ' ' + e.error.cause.message);
  ws.onclose = (e) => done('close ' + e.code + ' ' + e.reason + ' ' + e.wasClean + ' ' + ws.bufferedAmount);
});
const loopback = (label, serverOptions, clientOptions) => new Promise((resolve) => {
  const server = tls.createServer({ ...own, ...serverOptions }, (s) => s.end('hello'));
  let refused = '';
  server.on('tlsClientError', (e) => (refused = e.code + ' ' + e.message));
  server.listen(0, '127.0.0.1', () => {
    const client = tls.connect({ port: server.address().port, host: '127.0.0.1', rejectUnauthorized: false, ...clientOptions });
    let text = '';
    client.on('secureConnect', () => (text = client.getProtocol()));
    client.on('error', (e) => (text = e.code + ' ' + e.message));
    client.resume();
    client.on('close', () => server.close(() => {
      console.log(label + ': ' + (text.startsWith('ERR_NOT') || !refused ? 'client ' + text.replace(/:\\d+/, ':PORT') : 'server ' + refused));
      resolve();
    }));
  });
});
`;

const UNROUTED = "needs a host the kernel's uplink routes: this one is reached through the transport, which makes its own TLS connection and can't promise a version)";
const OLD_ENGINE = 'needs @ai-ecoverse/wasm-tls-engine 4.3.0-3 or later, and the installed one is older)';
const refusal = (what, why) => `ERR_NOT_SUPPORTED slicc-jsh: '${what}' is not supported yet (${why}`;

describe('minVersion and maxVersion reach the kernel handshake', () => {
  let jsh;
  let ports;
  const seen = [];
  const said = [];
  const servers = [];

  async function listen(server) {
    servers.push(server);
    server.on('tlsClientError', () => {});
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  }

  async function run(body, argv = []) {
    seen.length = 0;
    await jsh.kernel.writeFile('/os/main.js', `${PROGRAM}\n(async () => {\n${body}\n})();\n`);
    const r = await jsh.run(['node', ...argv, 'main.js'], { env: { PORTS: JSON.stringify(ports) } });
    assert.equal(r.stderr, '');
    assert.equal(r.status, 0);
    return r.stdout.trimEnd().split('\n');
  }

  before(async () => {
    const ca = makeCa();
    const leaf = ca.server('secure.test');
    const telling = (s) => s.end(`server saw ${s.getProtocol()}`);
    const { key, cert } = leaf;
    const echoing = createHttpsServer({ key, cert });
    const accepting = new WebSocketServer({ noServer: true, handleProtocols: (offered) => [...offered].at(-1) });
    echoing.on('upgrade', (req, socket, head) => {
      if (req.url !== '/') {
        socket.end(`HTTP/1.1 ${req.url === '/moved' ? '302 Found' : '404 Not Found'}\r\nLocation: /\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      accepting.handleUpgrade(req, socket, head, (ws) => {
        ws.send(`server saw ${req.socket.getProtocol()}`);
        ws.on('message', (data, binary) => ws.send(data, { binary }));
      });
    });
    ports = {
      ws: await listen(echoing),
      any: await listen(createTlsServer({ key, cert }, telling)),
      only12: await listen(createTlsServer({ key, cert, maxVersion: 'TLSv1.2' }, telling)),
      https: await listen(createHttpsServer({ key, cert }, (req, res) => {
        if (req.url.startsWith('/to?')) res.writeHead(307, { location: decodeURIComponent(req.url.slice(4)) });
        res.end(`server saw ${req.socket.getProtocol()}${req.method === 'GET' ? '' : ` in a ${req.method}`}`);
      })),
      raw: await listen(createTlsServer({ key, cert }, rawWebSocket(said))),
      starttls: await listen(
        createTcp((sock) => {
          sock.on('error', () => {});
          sock.once('data', () => {
            sock.write('OK');
            const secure = new TLSSocket(sock, { isServer: true, key, cert });
            secure.on('error', () => {});
            secure.on('secure', () => telling(secure));
          });
        })
      ),
    };
    const peers = Object.fromEntries(Object.values(ports).map((port) => [`${UPLINK}:${port}`, pipeTo(port)]));
    peers[`${UPLINK}:443`] = pipeTo(ports.https);
    const { fakeUplink } = await import('@ai-ecoverse/slicc-kernel/testing');
    jsh = await withJsh({
      transport: recordingTransport(seen),
      uplink: fakeUplink({ names: { 'secure.test': [UPLINK] }, routes: { prefixes: [], exit: true }, peers }),
      tlsEngine: true,
    });
    await jsh.kernel.writeFile('/node_modules/@ai-ecoverse/wasm-tls-engine/dist/roots.der', ca.der);
    for (const [file, data] of Object.entries({ 'ca.pem': ca.pem, 'server.key': key, 'server.crt': cert })) await jsh.kernel.writeFile(`/os/${file}`, data);
  });
  after(async () => {
    await jsh?.close();
    for (const server of servers) server.close();
  });

  it('a real Node server sees the version a client is limited to: tls.connect, TLS over a socket, an https.Agent', async () => {
    assert.deepEqual(
      await run(`
await direct('default', { port: ports.any });
await direct('1.2', { port: ports.any, ...only12 });
await direct('1.3', { port: ports.any, ...only13 });
await over('over a socket, 1.2', only12);
await over('over a socket, 1.3', only13);
await get('agent, 1.2', { host: 'secure.test', port: ports.https, ca, agent: only12 });
await direct('1.3 to a 1.2 server', { port: ports.only12, ...only13 });
`),
      [
        'default: TLSv1.3 server saw TLSv1.3',
        '1.2: TLSv1.2 server saw TLSv1.2',
        '1.3: TLSv1.3 server saw TLSv1.3',
        'over a socket, 1.2: TLSv1.2 server saw TLSv1.2',
        'over a socket, 1.3: TLSv1.3 server saw TLSv1.3',
        'agent, 1.2: server saw TLSv1.2',
        '1.3 to a 1.2 server: ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version:SSL alert number 70',
      ]
    );
    assert.deepEqual(seen, []);
  });

  it("on port 443 a limit takes the kernel's handshake, where the default range takes the transport", async () => {
    assert.deepEqual(
      await run(`
await get('default', { host: 'secure.test', port: 443, agent: {} });
await get('at least 1.2', { host: 'secure.test', port: 443, agent: { minVersion: 'TLSv1.2' } });
await get('1.3', { host: 'secure.test', port: 443, agent: only13 });
`),
      ['default: from the transport', 'at least 1.2: from the transport', '1.3: server saw TLSv1.3']
    );
    assert.deepEqual(seen, ['GET https://secure.test/', 'GET https://secure.test/']);
  });

  it('a host only the transport reaches refuses a limit, says why, and is asked nothing', async () => {
    const at = 'tls.connect to browser.test:443';
    assert.deepEqual(
      await run(`
const host = { host: 'browser.test', servername: 'browser.test', ca: undefined };
await direct('min 1.3', { ...host, port: 443, ...only13 });
await direct('max 1.2', { ...host, port: 443, maxVersion: 'TLSv1.2' });
await direct('port 8443', { ...host, port: 8443, ...only13 });
await direct('no verification', { ...host, port: 443, ...only13, rejectUnauthorized: false });
await get('agent', { host: 'browser.test', agent: only13 });
await direct('no version', { ...host, port: 443, maxVersion: 'TLSv1.1' });
`),
      [
        `min 1.3: ${refusal(at, `minVersion 'TLSv1.3' ${UNROUTED}`)}`,
        `max 1.2: ${refusal(at, `maxVersion 'TLSv1.2' ${UNROUTED}`)}`,
        `port 8443: ${refusal('tls.connect to browser.test:8443', `minVersion 'TLSv1.3' ${UNROUTED}`)}`,
        `no verification: ${refusal(at, `minVersion 'TLSv1.3' ${UNROUTED}`)}`,
        `agent: ${refusal(at, `minVersion 'TLSv1.3' ${UNROUTED}`)}`,
        'no version: ERR_SSL_NO_PROTOCOLS_AVAILABLE error:0A0000BF:SSL routines:tls_setup_handshake:no protocols available',
      ]
    );
    assert.deepEqual(await run("await get('flag', { host: 'browser.test', agent: {} });", ['--tls-min-v1.3']), [`flag: ${refusal(at, `minVersion 'TLSv1.3' ${UNROUTED}`)}`]);
    assert.deepEqual(seen, []);
    assert.deepEqual(await run("await get('default', { host: 'browser.test', agent: {} });"), ['default: from the transport']);
    assert.deepEqual(seen, ['GET https://browser.test/']);
  });

  it('https.request without an agent: a limit is what a real Node server sees, and any other range takes the transport', async () => {
    assert.deepEqual(
      await run(`
await plain('1.2', only12);
await plain('1.3', only13);
await plain('at most 1.2', { maxVersion: 'TLSv1.2' });
await plain('agent: false', { ...only12, agent: false });
await plain('TLSv1_2_method', { secureProtocol: 'TLSv1_2_method' });
await plain('SSLv23_method', { secureProtocol: 'SSLv23_method' });
await plain('1.3, port 443', { ...only13, port: 443 });
https.globalAgent.options.maxVersion = 'TLSv1.2';
await plain('the global agent', {});
`),
      [
        '1.2: server saw TLSv1.2',
        '1.3: server saw TLSv1.3',
        'at most 1.2: server saw TLSv1.2',
        'agent: false: server saw TLSv1.2',
        'TLSv1_2_method: server saw TLSv1.2',
        'SSLv23_method: server saw TLSv1.2',
        '1.3, port 443: server saw TLSv1.3',
        'the global agent: server saw TLSv1.2',
      ]
    );
    assert.deepEqual(seen, []);
    const whole = ['{}', "{ minVersion: 'TLSv1.2' }", "{ minVersion: 'TLSv1', maxVersion: 'TLSv1.3' }", "{ secureProtocol: 'TLS_method' }", '{ minVersion: null, maxVersion: null }'];
    assert.deepEqual(
      await run(whole.map((options, i) => `await plain('${i}', ${options});`).join('\n')),
      whole.map((_, i) => `${i}: from the transport`)
    );
    assert.equal(seen.length, whole.length);
  });

  it('https.request without an agent, to a host only the transport reaches, refuses a limit and asks it nothing', async () => {
    const at = 'tls.connect to browser.test:443';
    assert.deepEqual(
      await run(`
const host = { host: 'browser.test', port: 443 };
await plain('min 1.3', { ...host, ...only13 });
await plain('max 1.2', { ...host, maxVersion: 'TLSv1.2' });
await plain('a method', { ...host, secureProtocol: 'TLSv1_2_method' });
await direct('tls.connect', { ...host, servername: 'browser.test', ca: undefined, secureProtocol: 'TLSv1_2_method' });
await plain('no version', { ...host, secureProtocol: 'TLSv1_method' });
await plain("the server's method", { ...host, secureProtocol: 'TLS_server_method' });
await plain('not a version', { ...host, minVersion: 'TLSv1.4' });
await plain('not a method', { ...host, secureProtocol: 'TLSv1_3_method' });
await plain('both', { ...host, secureProtocol: 'TLSv1_2_method', maxVersion: 'TLSv1.2' });
`),
      [
        `min 1.3: ${refusal(at, `minVersion 'TLSv1.3' ${UNROUTED}`)}`,
        `max 1.2: ${refusal(at, `maxVersion 'TLSv1.2' ${UNROUTED}`)}`,
        `a method: ${refusal(at, `secureProtocol 'TLSv1_2_method' ${UNROUTED}`)}`,
        `tls.connect: ${refusal(at, `secureProtocol 'TLSv1_2_method' ${UNROUTED}`)}`,
        'no version: ERR_SSL_NO_PROTOCOLS_AVAILABLE error:0A0000BF:SSL routines:tls_setup_handshake:no protocols available',
        "the server's method: ERR_SSL_CALLED_A_FUNCTION_YOU_SHOULD_NOT_CALL error:0A0C0101:SSL routines:ssl_undefined_function:called a function you should not call",
        'not a version: throws ERR_TLS_INVALID_PROTOCOL_VERSION "TLSv1.4" is not a valid minimum TLS protocol version',
        'not a method: throws ERR_TLS_INVALID_PROTOCOL_METHOD Unknown method: TLSv1_3_method',
        'both: throws ERR_TLS_PROTOCOL_VERSION_CONFLICT TLS protocol version "TLSv1.2" conflicts with secureProtocol "TLSv1_2_method"',
      ]
    );
    assert.deepEqual(seen, []);
  });

  it('--tls-min-v1.3, --tls-max-v1.2 and tls.DEFAULT_MIN_VERSION limit https.request without an agent and fetch', async () => {
    const body = `
const at = 'https://secure.test:' + ports.https;
const to = (url) => at + '/to?' + encodeURIComponent(url);
await plain('request', {});
await fetched('fetch', at);
await fetched('fetch, port 443', 'https://secure.test/');
await fetched('a redirect', to(at + '/'), { method: 'POST', body: 'x' });
await fetched('a redirect not followed', to(at + '/'), { redirect: 'manual' });
await fetched('a redirect to a host only the transport reaches', to('https://browser.test/'));
await fetched('fetch from it', 'https://browser.test/');
`;
    const lines = (version, limit) => {
      const refused = `fetch failed, ${refusal('tls.connect to browser.test:443', `${limit} ${UNROUTED}`)}`;
      return [
        `request: server saw ${version}`,
        `fetch: 200 server saw ${version}`,
        `fetch, port 443: 200 server saw ${version}`,
        `a redirect: 200 server saw ${version} in a POST redirected`,
        `a redirect not followed: 307 server saw ${version}`,
        `a redirect to a host only the transport reaches: ${refused}`,
        `fetch from it: ${refused}`,
      ];
    };
    assert.deepEqual(await run(body, ['--tls-min-v1.3']), lines('TLSv1.3', "minVersion 'TLSv1.3'"));
    assert.deepEqual(await run(body, ['--tls-max-v1.2']), lines('TLSv1.2', "maxVersion 'TLSv1.2'"));
    assert.deepEqual(await run(`tls.DEFAULT_MIN_VERSION = 'TLSv1.3';${body}`), lines('TLSv1.3', "minVersion 'TLSv1.3'"));
    assert.deepEqual(seen, []);
    assert.deepEqual(await run("await fetched('a 1.2 server', 'https://secure.test:' + ports.only12);", ['--tls-min-v1.3']), [
      'a 1.2 server: fetch failed, EPROTO write EPROTO error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version:SSL alert number 70',
    ]);
    assert.deepEqual(seen, []);
    assert.deepEqual(await run("await fetched('http', 'http://browser.test/'); await fetched('data', 'data:,text');", ['--tls-min-v1.3']), [
      'http: 200 from the transport',
      'data: 200 text',
    ]);
    assert.deepEqual(seen, ['GET http://browser.test/']);
    assert.deepEqual(await run("await fetched('default', 'https://browser.test/');", ['--tls-min-v1.2']), ['default: 200 from the transport']);
    assert.deepEqual(seen, ['GET https://browser.test/']);
  });

  it('--tls-min-v1.3, --tls-max-v1.2 and tls.DEFAULT_MIN_VERSION limit new WebSocket to a wss: URL', async () => {
    const body = `
const at = 'wss://secure.test:' + ports.ws;
await socketed('one message', at, undefined, (ws) => ws.send('bye'));
await socketed('protocols', at.replace('wss:', 'https:'), ['a', 'b'], (ws) => {
  for (const data of ['text', '', new Uint8Array(3), 'x'.repeat(200), new Uint8Array(200000), 'bye']) ws.send(data);
});
await socketed('closed at once', at, 'a', (ws) => { ws.send('last'); ws.close(); });
await socketed('refused', at + '/none');
await socketed('a redirect', at + '/moved');
await socketed('a host only the transport reaches', 'wss://browser.test/');
`;
    const lines = (version, limit) => [
      `one message: open, server saw ${version}, bye, close 3001 done true 0`,
      `protocols: open b, server saw ${version}, text, , 3 bytes, ${'x'.repeat(200)}, 200000 bytes, bye, close 3001 done true 0`,
      'closed at once: open a, close 1005  true 0',
      'refused: websocket failed, EPROTO the server answered the upgrade with 404 Not Found',
      'a redirect: websocket failed, EPROTO the server answered the upgrade with 302 Found',
      `a host only the transport reaches: websocket failed, ${refusal('tls.connect to browser.test:443', `${limit} ${UNROUTED}`)}`,
    ];
    assert.deepEqual(await run(body, ['--tls-min-v1.3']), lines('TLSv1.3', "minVersion 'TLSv1.3'"));
    assert.deepEqual(await run(body, ['--tls-max-v1.2']), lines('TLSv1.2', "maxVersion 'TLSv1.2'"));
    assert.deepEqual(await run(`tls.DEFAULT_MIN_VERSION = 'TLSv1.3';${body}`), lines('TLSv1.3', "minVersion 'TLSv1.3'"));
    assert.deepEqual(seen, []);
    assert.deepEqual(await run("await socketed('a 1.2 server', 'wss://secure.test:' + ports.only12);", ['--tls-min-v1.3']), [
      'a 1.2 server: websocket failed, EPROTO write EPROTO error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version:SSL alert number 70',
    ]);
    assert.deepEqual(seen, []);
    assert.deepEqual(await run("await socketed('default', 'wss://secure.test/'); await socketed('ws', 'ws://browser.test/');", ['--tls-min-v1.2']), [
      'default: websocket failed, ECONNREFUSED from the transport',
      'ws: websocket failed, ECONNREFUSED from the transport',
    ]);
    assert.deepEqual(seen, ['WebSocket wss://secure.test/', 'WebSocket ws://browser.test/']);
  });

  it('a limited WebSocket holds the server to RFC 6455, as undici does', async () => {
    said.length = 0;
    const paths = [...Object.keys(HANDSHAKES), ...Object.keys(FRAMES), '/drop'];
    const body = `for (const path of ${JSON.stringify(paths)}) await socketed(path, 'wss://secure.test:' + ports.raw + path);
await socketed('/plain', 'wss://secure.test:' + ports.raw + '/plain', 'a');`;
    const failed = 'open, close 1006  false 0';
    assert.deepEqual(await run(body, ['--tls-min-v1.3']), [
      '/noconn: websocket failed, EPROTO the server did not accept the WebSocket key',
      '/badaccept: websocket failed, EPROTO the server did not accept the WebSocket key',
      '/ext: websocket failed, EPROTO the server offered an unsolicited extension',
      '/other: websocket failed, EPROTO the server did not choose one of the subprotocols',
      '/fragments: open, ab, close 1000  true 0',
      `/burst: open, ${Array.from({ length: 50 }, (_, i) => i).join(', ')}, close 1000  true 0`,
      '/nocode: open, close 1005  true 0',
      ...['/masked', '/reserved', '/opcode', '/longping', '/continuation', '/nested', '/huge', '/utf8', '/onebyte', '/badcode', '/drop'].map((path) => `${path}: ${failed}`),
      '/plain: websocket failed, EPROTO the server did not choose one of the subprotocols',
    ]);
    assert.deepEqual(said, [
      '/fragments 10 ping',
      '/fragments 8 1000',
      '/burst 8 1000',
      '/nocode 8 ',
      ...['/masked', '/reserved', '/opcode', '/longping', '/continuation', '/nested'].map((path) => `${path} 8 1002`),
      '/huge 8 1009',
      '/utf8 8 1007',
      '/onebyte 8 1002',
      '/badcode 8 1002',
    ]);
  });

  it("a loopback name the kernel's TLS doesn't serve keeps its own refusal", async () => {
    assert.deepEqual(await run("await direct('app.localhost', { host: 'app.localhost', servername: '', ca: undefined, port: 443, ...only13 });"), [
      `app.localhost: ${refusal('tls.connect to app.localhost:443', "the kernel's TLS goes through its transport, which has no loopback)")}`,
    ]);
  });

  it('a tls engine that cannot limit the version refuses a limit on either side, and serves the default range', async () => {
    const engine = await jsh.kernel.readFile(ENGINE);
    const source = typeof engine === 'string' ? engine : new TextDecoder().decode(engine);
    const tail = 'export default createTlsEngine;';
    assert.ok(source.includes(tail));
    await jsh.close();
    jsh = await withJsh({ transport: recordingTransport(seen), tlsEngine: true });
    await jsh.kernel.writeFile(ENGINE, source.replace(tail, 'export default async (options) => Object.assign(await createTlsEngine(options), { _tls_version_flags: undefined });'));
    const leaf = makeCa().server('secure.test');
    for (const [file, data] of Object.entries({ 'ca.pem': leaf.cert, 'server.key': leaf.key, 'server.crt': leaf.cert })) await jsh.kernel.writeFile(`/os/${file}`, data);
    const lines = await run(`
await loopback('default', {}, {});
await loopback('client', {}, only13);
await loopback('server', only12, {});
`);
    assert.equal(lines[0], 'default: client TLSv1.3');
    assert.equal(lines[1], `client: client ${refusal('tls.connect to 127.0.0.1:PORT', `minVersion 'TLSv1.3' ${OLD_ENGINE}`)}`);
    assert.equal(lines[2], `server: server ${refusal("a tls.Server's handshake", `maxVersion 'TLSv1.2' ${OLD_ENGINE}`)}`);
  });
});
