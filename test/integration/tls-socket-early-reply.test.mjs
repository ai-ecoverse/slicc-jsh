import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTestSyscallHook } from '@ai-ecoverse/slicc-kernel/testing';
import { withJsh } from './helpers.mjs';

const PORT = 4433;

const server = `
const net = require('net');
const srv = net.createServer((c) => {
  c.on('error', () => {});
  c.resume();
  c.end(process.argv[2]);
  srv.close();
});
srv.listen(${PORT}, '127.0.0.1');
`;

const client = `
const net = require('net');
const tls = require('tls');
const t = tls.connect({ socket: net.connect(${PORT}, '127.0.0.1'), rejectUnauthorized: false });
t.on('secureConnect', () => console.log('secureConnect'));
t.on('error', (e) => console.log('error', e.code));
`;

describe('tls.connect over a connecting socket whose server replied before the handshake', () => {
  let jsh;
  before(async () => {
    jsh = await withJsh({ tlsEngine: true });
    await jsh.kernel.writeFile('/os/server.js', server);
    await jsh.kernel.writeFile('/os/client.js', client);
  });
  after(async () => {
    setTestSyscallHook(undefined);
    await jsh?.close();
  });

  for (const [reply, code] of [
    ['nope\n', 'ERR_SSL_PACKET_LENGTH_TOO_LONG'],
    ['220 smtp.example ESMTP ready\r\n', 'ERR_SSL_WRONG_VERSION_NUMBER'],
  ]) {
    it(`hands the reply ${JSON.stringify(reply)} to the handshake, not to the plain socket`, async () => {
      let serverPid;
      let listening;
      let replied;
      const listened = new Promise((resolve) => (listening = resolve));
      const sent = new Promise((resolve) => (replied = resolve));
      setTestSyscallHook(({ pid, op }) => {
        if (serverPid === undefined && op === 'sock-listen') {
          serverPid = pid;
          listening();
        }
        if (pid === serverPid && op === 'sock-shutdown') replied();
        if (serverPid !== undefined && pid !== serverPid && op === 'sock-getopt') return sent;
      });
      try {
        const served = jsh.run(['node', 'server.js', reply]);
        await Promise.race([listened, served]);
        const [s, c] = await Promise.all([served, jsh.run(['node', 'client.js'])]);
        assert.deepEqual([s.status, s.stdout, s.stderr], [0, '', '']);
        assert.deepEqual([c.status, c.stdout, c.stderr], [0, `error ${code}\n`, '']);
      } finally {
        setTestSyscallHook(undefined);
      }
    });
  }
});
