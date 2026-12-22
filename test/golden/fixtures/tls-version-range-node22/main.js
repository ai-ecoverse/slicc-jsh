const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');

const read = (name) => fs.readFileSync(path.join(__dirname, 'keys', name));
const own = { key: read('server.key'), cert: read('server.crt') };
const other = { key: read('a.key'), cert: read('a.crt') };
const VERSIONS = [undefined, 'TLSv1', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3'];
const RANGES = VERSIONS.flatMap((minVersion) => VERSIONS.map((maxVersion) => ({ minVersion, maxVersion })));

const text = ({ minVersion, maxVersion }) => `${minVersion ?? 'default'}..${maxVersion ?? 'default'}`;
const message = (err) => /error:[^:]*:[^:]*:[^:]*:[^:]*/.exec(err.message)?.[0] ?? err.message;
const shown = (err) => [err.code, err.syscall, err.library, err.reason, message(err)].filter((v) => v !== undefined).join(' | ');

const refused = (met) => (/^server ERR_SSL_.* \/ client ERR_SSL_/.test(met) ? 'refused on both sides' : met);

const threw = (make) => {
  try {
    make();
    return 'no error';
  } catch (err) {
    return `throws ${err.name} ${err.code} ${err.message}`;
  }
};

async function meet(serverOptions, clientOptions, { over, early, bare } = {}) {
  const seen = { server: 'nothing', client: 'nothing' };
  const server = tls.createServer({ ...own, ...serverOptions }, (s) => {
    seen.server = s.getProtocol();
    s.on('error', () => {});
    s.end('bye');
  });
  serverOptions.prepare?.(server);
  const told = new Promise((resolve) => {
    server.on('secureConnection', resolve);
    server.on('tlsClientError', (err) => {
      seen.server = shown(err);
      resolve();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  let raw;
  if (over || bare) {
    raw = net.connect(port, '127.0.0.1');
    raw.on('error', () => {});
    await new Promise((resolve) => raw.once('connect', resolve));
  }
  await new Promise((resolve) => {
    const client = bare
      ? new tls.TLSSocket(raw, { isServer: false, ...clientOptions })
      : tls.connect({ ...(over ? { socket: raw } : { host: '127.0.0.1', port }), rejectUnauthorized: false, ...clientOptions });
    client.on(bare ? 'secure' : 'secureConnect', () => {
      seen.client = client.getProtocol();
    });
    client.on('error', (err) => {
      seen.client = shown(err);
    });
    client.on('close', resolve);
    client.resume();
    if (early || bare) client.write('hello');
  });
  const nothingSent = /NO_PROTOCOLS_AVAILABLE|^EPROTO/.test(seen.client);
  if (!nothingSent) await told;
  server.close();
  return nothingSent ? `client ${seen.client}` : `server ${seen.server} / client ${seen.client}`;
}

async function flagged() {
  console.log(process.execArgv.join(' '));
  console.log('  neither side given', await meet({}, {}));
  console.log('  a 1.2 client', refused(await meet({}, { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })));
  console.log('  a 1.3 client', refused(await meet({}, { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' })));
  console.log('  a 1.2 server', refused(await meet({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }, {})));
  console.log('  a 1.3 server', refused(await meet({ minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, {})));
}

async function ranges() {
  console.log('A client range, to a default server');
  for (const range of RANGES) console.log(' ', text(range), '=>', await meet({}, range));
  console.log('A server range, from a default client');
  for (const range of RANGES) console.log(' ', text(range), '=>', await meet(range, {}));

  const only12 = { maxVersion: 'TLSv1.2' };
  const only13 = { minVersion: 'TLSv1.3' };
  console.log('Both limited');
  console.log('  1.2 and 1.2', await meet(only12, only12));
  console.log('  1.3 and 1.3', await meet(only13, only13));
  console.log('  server 1.3, client 1.2', await meet(only13, only12));
  console.log('  server 1.2, client 1.3', refused(await meet(only12, only13)));

  for (const flag of ['--tls-max-v1.2', '--tls-min-v1.3']) {
    process.stdout.write(execFileSync(process.execPath, [flag, __filename], { encoding: 'utf8' }));
  }

  console.log('The other ways in');
  console.log('  over a socket, 1.2', await meet({}, only12, { over: true }));
  console.log('  over a socket, 1.3', await meet({}, only13, { over: true }));
  console.log('  over a socket, none', await meet({}, { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.2' }, { over: true }));
  console.log('  a bare TLSSocket, 1.2', await meet({}, only12, { bare: true }));
  console.log('  a bare TLSSocket, none', await meet({}, { maxVersion: 'TLSv1.1' }, { bare: true }));
  console.log('  secureContext, 1.2', await meet({}, { secureContext: tls.createSecureContext(only12) }));
  console.log('  secureContext over minVersion', await meet({}, { secureContext: tls.createSecureContext(only12), minVersion: 'TLSv1.3' }));
  console.log('  a write first, none', await meet({}, { maxVersion: 'TLSv1.1' }, { early: true }));
  console.log('  null', await meet({ minVersion: null, maxVersion: null }, { minVersion: null, maxVersion: null }));
  console.log('  a 1.2 context by SNI', await meet({ prepare: (server) => server.addContext('a.test', { ...other, ...only12 }) }, { servername: 'a.test' }));
  console.log('  a 1.3 context by SNI of a 1.2 server', await meet({ ...only12, prepare: (server) => server.addContext('a.test', { ...other, ...only13 }) }, { servername: 'a.test' }));
  console.log('  setSecureContext, 1.2', await meet({ prepare: (server) => server.setSecureContext({ ...own, ...only12 }) }, {}));

  console.log('The flags');
  for (const [flags, NODE_OPTIONS] of [
    [[], ''],
    [['--tls-min-v1.3'], ''],
    [['--tls-max-v1.2'], ''],
    [['--tls-min-v1.0'], ''],
    [['--tls-min-v1.1', '--tls-min-v1.3'], ''],
    [['--tls-min-v1.2', '--tls-min-v1.3'], ''],
    [['--tls-max-v1.2', '--tls-max-v1.3'], ''],
    [['--tls-min-v1.3', '--no-tls-min-v1.3'], ''],
    [[], '--tls-min-v1.3'],
    [['--no-tls-min-v1.3'], '--tls-min-v1.3'],
    [['--tls-min-v1.3', '--tls-max-v1.2'], ''],
    [['--tls-max-v1.2'], '--tls-min-v1.3'],
    [['--tls-min-v1.4'], ''],
  ]) {
    const r = spawnSync(process.execPath, [...flags, '-p', 'const tls = require("tls"); `${tls.DEFAULT_MIN_VERSION}..${tls.DEFAULT_MAX_VERSION}`'], {
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS },
    });
    console.log(' ', flags.join(' '), NODE_OPTIONS && `NODE_OPTIONS=${NODE_OPTIONS}`, '=>', r.status, r.stdout.trim(), r.stderr.trim().replace(/^.*?: /, ''));
  }

  console.log('Not a version');
  for (const name of ['TLSv1.4', 'tlsv1.2', 'SSLv3', '', 3]) {
    for (const option of ['minVersion', 'maxVersion']) {
      console.log(' ', JSON.stringify(name), 'client', threw(() => tls.connect({ port: 1, [option]: name })));
      console.log(' ', JSON.stringify(name), 'server', threw(() => tls.createServer({ ...own, [option]: name })));
    }
  }
}

(process.execArgv.length ? flagged() : ranges());
