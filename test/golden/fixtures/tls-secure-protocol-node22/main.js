const { execFileSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const tls = require('tls');

const read = (name) => fs.readFileSync(path.join(__dirname, 'keys', name));
const own = { key: read('server.key'), cert: read('server.crt') };
const other = { key: read('a.key'), cert: read('a.crt') };
const METHODS = ['SSLv23', 'TLS', 'TLSv1', 'TLSv1_1', 'TLSv1_2'].flatMap((name) => ['', '_server', '_client'].map((side) => `${name}${side}_method`));
const REFUSED = [
  ...['SSLv2', 'SSLv3', 'TLSv1_3'].flatMap((name) => ['', '_server', '_client'].map((side) => `${name}${side}_method`)),
  'tlsv1_2_method',
  'TLSv1.2',
  'TLSv1_2_method ',
  'nope',
  '',
];
const only12 = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };
const only13 = { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' };
const whole = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' };

const message = (err) => /error:[^:]*:[^:]*:[^:]*:[^:]*/.exec(err.message)?.[0] ?? err.message;
const shown = (err) => [err.code, err.syscall, err.library, err.reason, message(err)].filter((v) => v !== undefined).join(' | ');
const refused = (met) => (/^server ERR_SSL_.* \/ client (ERR_SSL_|EPROTO)/.test(met) ? 'refused on both sides' : met);
const threw = (make) => {
  try {
    make();
    return 'no error';
  } catch (err) {
    return `throws ${err.name} ${err.code} ${err.message}`;
  }
};

async function meet(serverOptions, clientOptions, { via = 'tls' } = {}) {
  const seen = { server: 'nothing', client: 'nothing' };
  const server = https.createServer({ ...own, ...serverOptions }, (req, res) => res.end('bye'));
  serverOptions.prepare?.(server);
  const told = new Promise((resolve) => {
    server.on('secureConnection', (s) => {
      seen.server = s.getProtocol();
      s.on('error', () => {});
      resolve();
    });
    server.on('tlsClientError', (err) => {
      seen.server = shown(err);
      resolve();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => {
    const failed = (err) => {
      seen.client = shown(err);
      resolve();
    };
    if (via === 'https') {
      https
        .get({ host: '127.0.0.1', port, rejectUnauthorized: false, ...clientOptions }, (res) => {
          seen.client = res.socket.getProtocol();
          res.resume();
          res.on('end', resolve);
        })
        .on('error', failed);
      return;
    }
    const start = (raw) => {
      const client =
        via === 'bare'
          ? new tls.TLSSocket(raw, { isServer: false, ...clientOptions })
          : tls.connect({ ...(raw ? { socket: raw } : { host: '127.0.0.1', port }), rejectUnauthorized: false, ...clientOptions });
      client.on(via === 'bare' ? 'secure' : 'secureConnect', () => {
        seen.client = client.getProtocol();
        client.end();
      });
      client.on('error', failed);
      client.on('close', resolve);
      client.resume();
      if (via === 'bare') client.write('hello');
    };
    if (via === 'tls') return start();
    const raw = net.connect(port, '127.0.0.1', () => start(raw));
    raw.on('error', () => {});
  });
  const nothingSent = /NO_PROTOCOLS_AVAILABLE|CALLED_A_FUNCTION|write EPROTO$/.test(seen.client);
  if (!nothingSent) await told;
  server.closeAllConnections();
  server.close();
  return nothingSent ? `client ${seen.client}` : `server ${seen.server} / client ${seen.client}`;
}

async function flagged() {
  console.log(process.execArgv.join(' '));
  for (const secureProtocol of ['SSLv23_method', 'TLS_method', 'TLSv1_2_method']) {
    console.log(' ', secureProtocol, 'client to a 1.2 server', refused(await meet(only12, { secureProtocol })));
    console.log(' ', secureProtocol, 'client to a 1.3 server', refused(await meet(only13, { secureProtocol })));
    console.log(' ', secureProtocol, 'server to a 1.2 client', refused(await meet({ secureProtocol }, only12)));
    console.log(' ', secureProtocol, 'server to a 1.3 client', refused(await meet({ secureProtocol }, only13)));
  }
  console.log('  https.request to a 1.2 server', refused(await meet(only12, {}, { via: 'https' })));
  console.log('  https.request to a 1.3 server', refused(await meet(only13, {}, { via: 'https' })));
}

async function methods() {
  console.log('A client method, to a server of 1.2 and 1.3, of 1.2, and of 1.3');
  for (const secureProtocol of METHODS) {
    for (const range of [whole, only12, only13]) console.log(' ', secureProtocol, '=>', refused(await meet(range, { secureProtocol })));
  }
  console.log('A server method, from a client of 1.2 and 1.3, of 1.2, and of 1.3');
  for (const secureProtocol of METHODS) {
    for (const range of [whole, only12, only13]) console.log(' ', secureProtocol, '=>', refused(await meet({ secureProtocol }, range)));
  }

  console.log('Not a method');
  for (const secureProtocol of REFUSED) {
    const name = JSON.stringify(secureProtocol);
    console.log(' ', name, 'createSecureContext', threw(() => tls.createSecureContext({ secureProtocol })));
    console.log(' ', name, 'tls.connect', threw(() => tls.connect({ port: 1, secureProtocol })));
    console.log(' ', name, 'https.request', threw(() => https.request({ port: 1, secureProtocol })));
    console.log(' ', name, 'createServer', threw(() => tls.createServer({ ...own, secureProtocol })));
    console.log(' ', name, 'addContext', threw(() => tls.createServer(own).addContext('a.test', { ...other, secureProtocol })));
  }
  for (const secureProtocol of [null, undefined, 3, true, {}]) console.log(' ', String(secureProtocol), await meet({ secureProtocol }, { secureProtocol }));

  console.log('Beside minVersion and maxVersion');
  for (const options of [
    { secureProtocol: 'TLSv1_2_method', minVersion: 'TLSv1.2' },
    { secureProtocol: 'TLSv1_2_method', maxVersion: 'TLSv1.2' },
    { secureProtocol: 'nope', minVersion: 'TLSv1.4' },
    { secureProtocol: '', minVersion: 'TLSv1.4' },
    { secureProtocol: '', minVersion: 'TLSv1.2' },
  ]) {
    console.log(' ', JSON.stringify(options), threw(() => tls.createSecureContext(options)), '/', threw(() => https.request({ port: 1, ...options })));
  }
  console.log('  null', await meet({ secureProtocol: 'TLSv1_2_method', minVersion: null }, { maxVersion: null, secureProtocol: 'TLS_method' }));

  console.log('The other ways in');
  const v12 = { secureProtocol: 'TLSv1_2_method' };
  const wrong = { secureProtocol: 'TLS_server_method' };
  const none = { secureProtocol: 'TLSv1_method' };
  for (const via of ['over', 'bare', 'https']) {
    console.log(' ', via, '1.2', await meet({}, v12, { via }));
    console.log(' ', via, "the server's", await meet({}, wrong, { via }));
    console.log(' ', via, 'none', await meet({}, none, { via }));
  }
  console.log('  https, minVersion 1.3', await meet({}, { minVersion: 'TLSv1.3' }, { via: 'https' }));
  console.log('  https, agent: false', await meet({}, { ...v12, agent: false }, { via: 'https' }));
  console.log('  secureContext', await meet({}, { secureContext: tls.createSecureContext(v12) }));
  console.log('  secureContext over secureProtocol', await meet({}, { secureContext: tls.createSecureContext(v12), secureProtocol: 'TLS_method' }));
  const agent = new https.Agent(v12);
  console.log('  an https.Agent', await meet({}, { agent }, { via: 'https' }));
  agent.destroy();
  console.log('  an https.Agent, not a method', threw(() => https.request({ port: 1, agent: new https.Agent({ secureProtocol: 'nope' }) })));
  console.log('  setSecureContext', await meet({ prepare: (server) => server.setSecureContext({ ...own, ...v12 }) }, {}));
  console.log('  a 1.2 context by SNI', await meet({ prepare: (server) => server.addContext('a.test', { ...other, ...v12 }) }, { servername: 'a.test' }));
  https.globalAgent.options.secureProtocol = 'TLSv1_2_method';
  console.log("  the global agent's options", await meet({}, {}, { via: 'https' }));

  for (const flag of ['--tls-max-v1.2', '--tls-min-v1.3']) process.stdout.write(execFileSync(process.execPath, [flag, __filename], { encoding: 'utf8' }));
}

(process.execArgv.length ? flagged() : methods());
