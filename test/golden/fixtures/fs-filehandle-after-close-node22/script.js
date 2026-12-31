const fs = require('fs');
const { EventEmitter } = require('events');
const outcome = (p) => p.then((v) => `resolved ${v}`, (e) => `${e.code} ${e.syscall} ${e.message}`);
const thrown = (run) => {
  try {
    return run();
  } catch (e) {
    return `threw ${e.message}`;
  }
};
(async () => {
  const idle = await fs.promises.open(__filename);
  console.log('emitter', idle instanceof EventEmitter, idle.constructor.name, idle.listenerCount('close'));
  console.log('open', idle.fd > 2, thrown(() => ((idle.fd = 1), idle.fd > 2)));
  idle.on('close', (...args) => console.log('close event', args, idle.fd));
  const closed = idle.close();
  console.log('close() returned', idle.fd);
  console.log('idle', await outcome(closed), idle.fd);
  console.log('again', await outcome(idle.close()), idle.fd);

  const calls = {
    read: [Buffer.alloc(1), 0, 1, 0],
    readv: [[Buffer.alloc(1)]],
    readFile: [],
    write: ['x'],
    writev: [[Buffer.from('x')]],
    writeFile: ['x'],
    appendFile: ['x'],
    stat: [],
    truncate: [],
    sync: [],
    datasync: [],
    chmod: [0o644],
    chown: [1, 1],
    utimes: [1, 1],
  };
  for (const [name, args] of Object.entries(calls)) console.log(name, await outcome(idle[name](...args)));

  const reading = await fs.promises.open(__filename);
  reading.on('close', () => console.log('close event while reading', reading.fd > 2));
  const read = reading.read(Buffer.alloc(5), 0, 5, 0);
  const waiting = reading.close();
  reading.close();
  console.log('close() waits', reading.fd > 2);
  const late = reading.stat();
  console.log('read', (await read).bytesRead, 'stat', (await late).isFile());
  console.log('reading', await outcome(waiting), reading.fd);
  console.log('stat', await outcome(reading.stat()));
  const next = fs.openSync(__filename);
  await outcome(reading.stat());
  console.log('the next descriptor stays open', fs.fstatSync(next).isFile());
  fs.closeSync(next);

  const last = await fs.promises.open(__filename);
  const bytes = last.read(Buffer.alloc(5), 0, 5, 0);
  last.close();
  await bytes;
  console.log('after the last read', last.fd);

  const lost = await fs.promises.open(__filename);
  lost.once('close', () => console.log('close event of a close that fails', lost.fd));
  fs.closeSync(lost.fd);
  console.log('lost', await outcome(lost.close()), lost.fd);

  const loud = await fs.promises.open(__filename);
  loud.on('close', () => {
    throw new Error('from the listener');
  });
  console.log('listener', thrown(() => loud.close()), loud.fd);

  const disposed = await fs.promises.open(__filename);
  disposed.on('close', () => console.log('close event of a dispose', disposed.fd));
  await disposed[Symbol.asyncDispose]();
  await disposed[Symbol.asyncDispose]();
  console.log('disposed', disposed.fd);
})();
