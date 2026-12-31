import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetchTransport } from '@ai-ecoverse/slicc-kernel';
import { withJsh } from './helpers.mjs';

const CALLS = `const http = require('sliccy:http');
const kernelServer = require('http').createServer((req, res) => {
  console.log('the kernel server was asked');
  res.end('kernel');
});
await new Promise((resolve) => kernelServer.listen(0, resolve));
const port = kernelServer.address().port;
for (const [url, options] of JSON.parse(process.argv[2])) {
  try {
    console.log('ok', JSON.stringify(await http.client().get(url.replace('$PORT', port), options)));
  } catch (e) {
    console.log(e.name, e.message.replaceAll(port, '$PORT'), e.cause?.code, String(e.cause?.message).replaceAll(port, '$PORT'));
  }
}
kernelServer.close();
`;

const KEY = { headers: { 'X-Api-Key': 'dummy-key', Authorization: 'dummy-authorization', 'X-Custom': 'custom' } };
const BEARER = { headers: { Authorization: 'dummy-authorization' } };

describe('sliccy:http at a redirect, over the kernel transports', () => {
  const seen = [];
  const servers = {};
  const at = (name) => `http://127.0.0.1:${servers[name].address().port}`;

  before(async () => {
    for (const name of ['first', 'other']) {
      servers[name] = createServer((req, res) => {
        const got = ['x-api-key', 'authorization', 'x-custom'].filter((k) => req.headers[k] !== undefined);
        seen.push([name, new URL(req.url, 'http://x').pathname, ...got].join(' '));
        const to = new URL(req.url, 'http://x').searchParams.get('to');
        if (to) res.writeHead(302, { location: to.replace('$OTHER', at('other')) });
        res.end(to ? 'moved' : name);
      });
      await new Promise((resolve) => servers[name].listen(0, '127.0.0.1', resolve));
    }
  });
  beforeEach(() => (seen.length = 0));
  after(async () => {
    for (const server of Object.values(servers)) await new Promise((resolve) => server.close(resolve));
  });

  const toServers = (url, init) => {
    const local = String(url)
      .replace(/^http:\/\/api\.test/, at('first'))
      .replace(/^http:\/\/files\.test/, at('other'));
    return fetch(local, { ...init, headers: [...init.headers, ['connection', 'close']] });
  };

  async function calls(transport, list) {
    const jsh = await withJsh({ transport });
    try {
      await jsh.kernel.writeFile('/os/calls.jsh', CALLS);
      const r = await jsh.run(['jsh', 'calls.jsh', JSON.stringify(list)]);
      assert.equal(r.stderr, '');
      assert.equal(r.status, 0);
      return r.stdout.trim().split('\n');
    } finally {
      jsh.close();
    }
  }

  it("where only the browser sees the redirect, a request with a key fails at it and no other origin is asked", async () => {
    const refused = /^TypeError fetch failed ECONNREFUSED /;
    const out = await calls(fetchTransport({ fetch: toServers }), [
      ['http://api.test/land', KEY],
      ['http://api.test/?to=$OTHER/land', KEY],
      ['http://api.test/?to=/land', KEY],
      ['http://api.test/?to=$OTHER/land', { ...BEARER, redirect: 'error' }],
      ['http://api.test/?to=/land', BEARER],
      ['http://api.test/?to=$OTHER/land', BEARER],
    ]);
    assert.equal(out[0], 'ok "first"');
    for (const line of out.slice(1, 4)) assert.match(line, refused);
    assert.deepEqual(out.slice(4), ['ok "first"', 'ok "other"']);
    assert.deepEqual(seen, [
      'first /land x-api-key authorization x-custom',
      'first / x-api-key authorization x-custom',
      'first / x-api-key authorization x-custom',
      'first / authorization',
      'first / authorization',
      'first /land authorization',
      'first / authorization',
      'other /land',
    ]);
  });

  it("the real machine's loopback: redirect: 'error' and a key hold there too", async () => {
    const machine = `http://host.slicc.internal:${servers.first.address().port}`;
    const out = await calls(fetchTransport({ fetch: toServers }), [
      [`${machine}/land`, { redirect: 'error' }],
      [`${machine}/?to=$OTHER/land`, { redirect: 'error' }],
      [`${machine}/?to=$OTHER/land`, KEY],
      [`${machine}/?to=$OTHER/land`, BEARER],
    ]);
    assert.equal(out[0], 'ok "first"');
    for (const line of out.slice(1, 3)) assert.match(line, /^TypeError fetch failed ECONNREFUSED /);
    assert.equal(out[3], 'ok "other"');
    assert.deepEqual(seen, [
      'first /land',
      'first /',
      'first / x-api-key authorization x-custom',
      'first / authorization',
      'other /land',
    ]);
  });

  it('a transport that shows redirects: the key goes along on the same origin only', async () => {
    const out = await calls(fetchTransport({ fetch: toServers, redirect: 'manual' }), [
      ['http://api.test/?to=/land', KEY],
      ['http://api.test/?to=http://files.test/land', KEY],
      ['http://api.test/?to=http://files.test/land', { ...KEY, redirect: 'error' }],
    ]);
    assert.deepEqual(out, ['ok "first"', 'ok "other"', 'TypeError fetch failed undefined unexpected redirect']);
    assert.deepEqual(seen, [
      'first / x-api-key authorization x-custom',
      'first /land x-api-key authorization x-custom',
      'first / x-api-key authorization x-custom',
      'other /land x-custom',
      'first / x-api-key authorization x-custom',
    ]);
  });

  it("a redirect from another host never enters the kernel's loopback, with a key or without", async () => {
    const hosts = ['127.0.0.1', 'localhost', 'LOCALHOST.', 'a.localhost', '0.0.0.0', '[::1]', '[::]', '[::ffff:127.0.0.1]', '127.1'];
    const targets = [...hosts.map((host) => `http://${host}:$PORT/`), 'http://$PORT.kernel.localhost/', 'https://localhost:$PORT/'];
    const out = await calls(
      fetchTransport({ fetch: toServers, redirect: 'manual' }),
      targets.flatMap((to) => [
        [`http://api.test/?to=${to}`, KEY],
        [`http://api.test/?to=${to}`, BEARER],
      ])
    );
    assert.equal(out.length, targets.length * 2);
    for (const line of out) {
      assert.match(line, /^TypeError fetch failed EACCES a redirect from http:\/\/api\.test into the kernel's loopback: /);
    }
    assert.deepEqual(new Set(seen), new Set(['first / x-api-key authorization x-custom', 'first / authorization']));
  });
});
