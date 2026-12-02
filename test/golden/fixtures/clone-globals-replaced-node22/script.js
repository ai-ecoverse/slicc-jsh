const { MessageChannel, BroadcastChannel, Worker, receiveMessageOnPort, markAsUncloneable, setEnvironmentData } = require('worker_threads');
const v8 = require('v8');
const Original = DOMException;
const fail = (label, fn) => {
  try {
    fn();
    console.log(' no error', label);
  } catch (e) {
    console.log(' error', label, e.name, e.constructor === Original, e.message);
  }
};
const round = (name, change) =>
  new Promise((resolve) => {
    change();
    console.log(name, typeof globalThis.structuredClone, typeof globalThis.DOMException);
    let left = 3;
    const heard = [];
    const done = () => {
      if (--left > 0) return;
      console.log(heard.sort().join('\n'));
      resolve();
    };
    const { port1, port2 } = new MessageChannel();
    const extra = new MessageChannel();
    port1.onmessage = (e) => {
      heard.push(` port ${e.data.a} ${e.data.buffer.byteLength} ${typeof e.data.port.postMessage}`);
      e.data.port.close();
      extra.port2.close();
      port1.close();
    };
    port1.on('close', done);
    const buffer = new ArrayBuffer(8);
    port2.postMessage({ a: 1, buffer, port: extra.port1 }, [buffer, extra.port1]);
    console.log(' detached', buffer.byteLength);
    const sync = new MessageChannel();
    sync.port2.postMessage({ s: 1 });
    console.log(' received', receiveMessageOnPort(sync.port1));
    sync.port1.close();
    fail('source port', () => port2.postMessage(1, [port2]));
    fail('function', () => port2.postMessage(() => 1));
    const marked = {};
    markAsUncloneable(marked);
    fail('uncloneable', () => port2.postMessage(marked));
    const a = new BroadcastChannel(name);
    const b = new BroadcastChannel(name);
    b.onmessage = (e) => {
      heard.push(` channel ${e.data.b}`);
      a.close();
      b.close();
      done();
    };
    a.postMessage({ b: 2 });
    const closed = new BroadcastChannel(name);
    closed.close();
    fail('closed channel', () => closed.postMessage(1));
    const serializer = new v8.Serializer();
    serializer.writeHeader();
    serializer.writeValue(new Uint8Array(new ArrayBuffer(4, { maxByteLength: 8 })));
    console.log(' v8', serializer.releaseBuffer().toString('hex'));
    setEnvironmentData('k', { e: name });
    const data = new ArrayBuffer(4);
    const worker = new Worker(
      `const { parentPort, workerData, getEnvironmentData, MessageChannel } = require('worker_threads');
${change.toString().replace(/^\(\) =>/, '')};
const { port1, port2 } = new MessageChannel();
port1.onmessage = (e) => {
  port1.close();
  let error;
  try { parentPort.postMessage(1, [parentPort]); } catch (err) { error = err.name + ' ' + err.message; }
  const back = new ArrayBuffer(2);
  parentPort.postMessage({ got: e.data.n, workerData: workerData.byteLength, env: getEnvironmentData('k'), error, back }, [back]);
  e.data.port.postMessage('via port');
  e.data.port.close();
};
parentPort.on('message', (m) => port2.postMessage({ n: m.n + 1, port: m.port }, [m.port]));`,
      { eval: true, workerData: data, transferList: [data] }
    );
    console.log(' workerData detached', data.byteLength);
    const relay = new MessageChannel();
    let replies = 2;
    const hear = (line) => {
      heard.push(line);
      if (--replies === 0) worker.terminate().then(done);
    };
    relay.port1.onmessage = (e) => {
      hear(` relay ${e.data}`);
      relay.port1.close();
    };
    worker.once('message', (m) => hear(` worker ${m.got} ${m.workerData} ${m.env.e} ${m.error} ${m.back.byteLength}`));
    fail('worker unlisted port', () => worker.postMessage({ n: 0, port: relay.port2 }));
    worker.postMessage({ n: 3, port: relay.port2 }, [relay.port2]);
  });
(async () => {
  await round('undefined', () => ((globalThis.structuredClone = undefined), (globalThis.DOMException = undefined)));
  await round('deleted', () => (delete globalThis.structuredClone, delete globalThis.DOMException));
  await round(
    'replaced',
    () => (
      (globalThis.structuredClone = () => {
        throw new Error('not this one');
      }),
      (globalThis.DOMException = class DOMException {
        constructor() {
          throw new Error('not this one');
        }
      })
    )
  );
  console.log('end');
})();
