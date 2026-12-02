const { Worker } = require('worker_threads');
const shared = new Int32Array(new SharedArrayBuffer(8));
const worker = new Worker(
  `const { parentPort, workerData } = require('worker_threads');
parentPort.postMessage('up');
Atomics.wait(workerData, 0, 0);
parentPort.postMessage('after the exit');
Atomics.store(workerData, 1, 1);
Atomics.notify(workerData, 1);
setInterval(() => {}, 1000);`,
  { eval: true, workerData: shared }
);
worker.on('message', (m) => console.log('message', m));
worker.once('message', () => worker.unref());
process.on('exit', (code) => {
  Atomics.store(shared, 0, 1);
  Atomics.notify(shared, 0);
  console.log('posted', Atomics.wait(shared, 1, 0, 10000) !== 'timed-out');
  console.log('the program ends', code);
});
