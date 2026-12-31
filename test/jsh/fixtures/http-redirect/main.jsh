const { createServer } = require('http');
const http = require('sliccy:http');

const SENT = {
  Authorization: 'dummy-authorization',
  'Proxy-Authorization': 'dummy-proxy',
  Cookie: 'dummy=1',
  'X-Api-Key': 'dummy-x-api-key',
  'Api-Key': 'dummy-api-key',
  'xi-api-key': 'dummy-xi',
  'Fastly-Key': 'dummy-fastly',
  'X-Auth-Token': 'dummy-auth-token',
  'X-Amz-Security-Token': 'dummy-amz',
  'X-Client-Secret': 'dummy-secret',
  'X-Auth': 'dummy-auth',
  'X-Password': 'dummy-password',
  'Idempotency-Key': 'not-a-secret',
  'X-Custom': 'custom',
};
const NAMES = [...Object.keys(SENT).map((k) => k.toLowerCase()), 'content-type'];

const ports = {};
const locations = {
  none: () => undefined,
  bad: () => 'http://[bad',
  data: () => 'data:application/json,{"from":"data"}',
  file: () => 'file:///etc/hosts',
  loop: () => '/302/loop',
  utf8: () => Buffer.from('/land/é').toString('latin1'),
  credentials: () => `http://user:pass@127.0.0.1:${ports.other}/land`,
  same: () => '/land',
  other: () => `http://127.0.0.1:${ports.other}/land`,
  twice: () => '/307/other',
  hang: () => '/hang',
  busy: () => '/busy',
};

const seen = [];
const hung = new AbortController();
const server = (name) =>
  createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const [, status, to] = req.url.split('/');
      seen.push(name);
      if (status === 'hang') return hung.abort(new Error('stopped by the caller'));
      if (status === 'busy') {
        res.writeHead(503, { 'retry-after': '0' });
        return res.end('busy');
      }
      if (status === 'land') {
        res.setHeader('content-type', 'application/json');
        const got = NAMES.filter((k) => req.headers[k] !== undefined);
        return res.end(JSON.stringify({ at: name, method: req.method, url: req.url, got, body }));
      }
      const location = locations[to]();
      res.writeHead(Number(status), location === undefined ? {} : { location });
      res.end('moved');
    });
  });
const first = server('first');
const other = server('other');
for (const [name, srv] of Object.entries({ first, other })) {
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  ports[name] = srv.address().port;
}

const baseUrl = `http://127.0.0.1:${ports.first}`;
const show = async (label, call) => {
  seen.length = 0;
  let line;
  try {
    const r = await call();
    line = `${r.method} ${r.url} at ${r.at}: ${r.got.join(' ')} body=${JSON.stringify(r.body)}`;
  } catch (e) {
    line =
      e instanceof http.HttpError
        ? `HttpError ${e.status} ${JSON.stringify(e.body)}`
        : `${e.name}: ${/is not an accepted type/.test(e.message) ? 'not an accepted type' : e.message}${e.cause ? ` (${e.cause.message})` : ''}`;
  }
  const requests = seen.length > 3 ? `${seen.length} requests` : seen.join(' > ') || 'no request';
  console.log(`${label}\n  ${requests}\n  ${line}`);
};

const client = http.client({ baseUrl, headers: SENT });
for (const to of ['same', 'other']) {
  for (const status of [301, 302, 303, 307, 308]) {
    await show(`GET ${status} ${to}`, () => client.get(`/${status}/${to}`));
    await show(`POST ${status} ${to}`, () => client.post(`/${status}/${to}`, { body: { refresh_token: 'dummy' } }));
  }
}
await show('DELETE 303 same', () => client.delete('/303/same'));
await show('PUT 302 other', () => client.put('/302/other', { body: 'text' }));
await show('GET 307 same, then other', () => client.get('/307/twice'));
await show('redirect: follow', () => client.get('/302/other', { redirect: 'follow' }));

const withToken = http.client({ baseUrl, token: () => 'dummy-token' });
await show('token, same', () => withToken.get('/302/same'));
await show('token, other', () => withToken.get('/302/other'));
await show('token and a key of the request, other', () => withToken.get('/302/other', { headers: { 'X-API-KEY': 'dummy' } }));

const strict = http.client({ baseUrl, headers: SENT, redirect: 'error', retry: { maxAttempts: 3, on: [302, 307] } });
await show('client error, no redirect', () => strict.get('/land'));
await show('client error, same', () => strict.get('/302/same'));
await show('client error, other', () => strict.get('/302/other'));
await show('client error, POST body', () => strict.post('/307/other', { body: { client_secret: 'dummy' } }));
await show('client error, request follow', () => strict.get('/302/other', { redirect: 'follow' }));
await show('client error, request undefined', () => strict.get('/302/other', { redirect: undefined }));
await show('request error', () => client.get('/302/other', { redirect: 'error' }));
await show('request error, no key', () => withToken.post('/307/other', { redirect: 'error', body: 'refresh_token=dummy' }));
await show('request manual', () => client.get('/302/other', { redirect: 'manual' }));
await show('request bogus', () => client.get('/302/other', { redirect: 'bogus' }));
await show('request null', () => client.get('/302/other', { redirect: null }));
await show('client bogus', () => http.client({ baseUrl, redirect: 'bogus' }).get('/land'));

for (const to of ['none', 'bad', 'data', 'file', 'loop', 'utf8', 'credentials']) {
  await show(`key, ${to}`, () => client.get(`/302/${to}`));
}
await show('key, aborted after a redirect', () => client.get('/302/hang', { signal: hung.signal }));
await show('key, retry after a redirect', () =>
  http.client({ baseUrl, headers: SENT, retry: { maxAttempts: 2, on: [503] } }).get('/302/busy')
);

for (const srv of [first, other]) {
  srv.close();
  srv.closeAllConnections();
}
