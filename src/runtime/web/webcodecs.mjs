import { trackPromise } from '../async-handles.mjs';

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);

const QUIET_MS = 5000;

const CODECS = {
  VideoEncoder: { work: 'encode', queue: 'encodeQueueSize', onePerInput: true },
  VideoDecoder: { work: 'decode', queue: 'decodeQueueSize', onePerInput: true },
  AudioEncoder: { work: 'encode', queue: 'encodeQueueSize', onePerInput: false },
  AudioDecoder: { work: 'decode', queue: 'decodeQueueSize', onePerInput: true },
};

function createJob(handles, codec, { queue, onePerInput }) {
  const handle = { kind: 'promise' };
  let given = 0;
  let done = 0;
  let dequeued = true;
  let quiet;
  const release = () => {
    nativeClearTimeout(quiet);
    handles.delete(handle);
  };
  const progress = () => {
    nativeClearTimeout(quiet);
    if (!dequeued) return;
    if (done >= given) release();
    else quiet = nativeSetTimeout(release, QUIET_MS);
  };
  return {
    get given() {
      return given;
    },
    start() {
      nativeClearTimeout(quiet);
      given++;
      dequeued = false;
      handles.add(handle);
    },
    output() {
      if (onePerInput && done < given) done++;
      progress();
    },
    dequeue() {
      dequeued = codec[queue] === 0;
      progress();
    },
    finish(upTo) {
      done = Math.max(done, upTo);
      progress();
    },
    end() {
      done = given;
      dequeued = true;
      release();
    },
  };
}

function trackCodec(handles, name, spec, undo) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, name);
  const Platform = desc?.value;
  if (typeof Platform !== 'function') return;
  const jobs = new WeakMap();
  const { prototype } = Platform;
  const Tracked = new Proxy(Platform, {
    construct(target, args, newTarget) {
      let job;
      const [init] = args;
      const then = (callback, after) =>
        typeof callback !== 'function'
          ? callback
          : (...values) => {
              try {
                callback(...values);
              } finally {
                after();
              }
            };
      const callbacks =
        init && {
          output: then(init.output, () => job.output()),
          error: then(init.error, () => job.end()),
        };
      const codec = Reflect.construct(target, callbacks ? [callbacks] : args, newTarget === Tracked ? target : newTarget);
      job = createJob(handles, codec, spec);
      jobs.set(codec, job);
      codec.addEventListener('dequeue', () => job.dequeue());
      return codec;
    },
  });
  const replace = (key, make) => {
    const original = prototype[key];
    prototype[key] = make(original);
    undo.push(() => {
      prototype[key] = original;
    });
  };
  replace(spec.work, (original) => function tracked(...args) {
    original.apply(this, args);
    jobs.get(this)?.start();
  });
  replace('flush', (original) => function tracked(...args) {
    const job = jobs.get(this);
    const upTo = job?.given;
    const flushed = trackPromise(handles, original.apply(this, args));
    const finish = () => job?.finish(upTo);
    flushed.then(finish, finish);
    return flushed;
  });
  for (const key of ['reset', 'close']) {
    replace(key, (original) => function tracked(...args) {
      original.apply(this, args);
      jobs.get(this)?.end();
    });
  }
  replace('constructor', () => Tracked);
  Object.defineProperty(globalThis, name, { ...desc, value: Tracked });
  undo.push(() => Object.defineProperty(globalThis, name, desc));
}

function trackGetter(handles, target, name, undo) {
  const desc = target && Object.getOwnPropertyDescriptor(target, name);
  if (!desc?.get) return;
  Object.defineProperty(target, name, {
    ...desc,
    get() {
      return trackPromise(handles, desc.get.call(this));
    },
  });
  undo.push(() => Object.defineProperty(target, name, desc));
}

export function trackWebCodecs(handles, { wrap, undo }) {
  for (const [name, spec] of Object.entries(CODECS)) {
    wrap(globalThis[name], ['isConfigSupported']);
    trackCodec(handles, name, spec, undo);
  }
  wrap(globalThis.VideoFrame?.prototype, ['copyTo']);
  wrap(globalThis.ImageDecoder, ['isTypeSupported']);
  wrap(globalThis.ImageDecoder?.prototype, ['decode']);
  trackGetter(handles, globalThis.ImageDecoder?.prototype, 'completed', undo);
  trackGetter(handles, globalThis.ImageTrackList?.prototype, 'ready', undo);
}
