const fs = require('fs');
const outcome = (p) => p.then((v) => `resolved ${v}`, (e) => `${e.code} ${e.syscall} ${e.message}`);
(async () => {
  const idle = await fs.promises.open('/dev/null');
  const first = idle.close();
  const second = idle.close();
  console.log('idle', await outcome(second), await outcome(first));
  console.log('idle, closed', await outcome(idle.close()));

  const reading = await fs.promises.open(__filename);
  const read = reading.read(Buffer.alloc(5), 0, 5, 0);
  const waiting = reading.close();
  console.log('reading, same promise', reading.close() === waiting);
  console.log('reading', (await read).bytesRead, await outcome(waiting));
  console.log('reading, closed', await outcome(reading.close()));

  const lost = await fs.promises.open('/dev/null');
  fs.closeSync(lost.fd);
  const failed = lost.close();
  console.log('lost', await Promise.all([failed, lost.close()].map(outcome)));
  console.log('lost, closed', await outcome(lost.close()));
})();
