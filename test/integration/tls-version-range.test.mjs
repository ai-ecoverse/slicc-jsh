import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcp, createServer as createTcp } from 'node:net';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';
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
    traits: { manualRedirects: true, encodedBodies: false, maxRequestBody: 1 << 20, websocket: false, streamingBodies: true },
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
    ports = {
      any: await listen(createTlsServer({ key, cert }, telling)),
      only12: await listen(createTlsServer({ key, cert, maxVersion: 'TLSv1.2' }, telling)),
      https: await listen(createHttpsServer({ key, cert }, (req, res) => res.end(`server saw ${req.socket.getProtocol()}`))),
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
