const { MessageChannel, BroadcastChannel, Worker } = require('worker_threads');
const Original = MessageEvent;
const tell = (label, e) => console.log(label, e.data, e.constructor === Original, e instanceof Original, Object.prototype.toString.call(e));
const round = (name, change) =>
  new Promise((resolve) => {
    change();
    console.log(name, typeof globalThis.MessageEvent);
    let left = 3;
    const done = () => --left === 0 && resolve();
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (e) => {
      tell(' port', e);
      port1.close();
    };
    port1.on('close', done);
    const a = new BroadcastChannel(name);
    const b = new BroadcastChannel(name);
    b.onmessage = (e) => {
      tell(' channel', e);
      a.close();
      b.close();
      done();
    };
    const worker = new Worker(
      `const { parentPort } = require('worker_threads');
${change.toString().replace(/^\(\) =>/, '')};
const { port1, port2 } = new MessageChannel();
port1.onmessage = (e) => { parentPort.postMessage([e.data, Object.prototype.toString.call(e)]); port1.close(); };
parentPort.on('message', (m) => port2.postMessage(m + 1));`,
      { eval: true }
    );
    worker.once('message', (m) => {
      console.log(' worker', m);
      worker.terminate().then(done);
    });
    port2.postMessage(1);
    a.postMessage(2);
    worker.postMessage(3);
  });
(async () => {
  await round('undefined', () => (globalThis.MessageEvent = undefined));
  await round('deleted', () => delete globalThis.MessageEvent);
  await round('replaced', () => (globalThis.MessageEvent = class MessageEvent { constructor() { throw new Error('not this one'); } }));
  console.log('end');
})();
