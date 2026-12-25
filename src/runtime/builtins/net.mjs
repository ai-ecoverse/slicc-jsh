/**
 * node:net over ctx.net (kernel loopback TCP).
 */
import { makeCallback } from '../callback-scope.mjs';
import { trackPromise } from '../async-handles.mjs';
import { EventEmitter } from './events.mjs';
import { connectError } from './http-fetch.mjs';
import { nodeError, validateBoolean, validateInt32 } from '../node-errors.mjs';
import { queueMicrotask, resourceHere, runInResource } from '../async-context.mjs';
import { ERRNO } from '../node-bindings.mjs';

export const UNSENT = new Set(['ERR_SSL_NO_PROTOCOLS_AVAILABLE', 'ERR_SSL_CALLED_A_FUNCTION_YOU_SHOULD_NOT_CALL']);

export function writeRefusal(err) {
  if (err?.library !== 'SSL routines' || UNSENT.has(err.code)) return err;
  return Object.assign(new Error(`write EPROTO ${err.message}`), { errno: -ERRNO.EPROTO, code: 'EPROTO', syscall: 'write' });
}

function errnoError(err, syscall) {
  const code = err?.code ?? err?.cause?.code ?? 'EIO';
  const e = new Error(`${syscall} ${code}`);
  e.code = typeof code === 'string' ? code : 'EIO';
  e.errno = e.code;
  e.syscall = syscall;
  e.cause = err;
  return e;
}

function parseListenArgs(args) {
  let port;
  let host;
  let backlog;
  let callback;
  if (args.length === 0) return { port: 0 };
  if (typeof args[0] === 'object' && args[0] !== null && !Array.isArray(args[0])) {
    const opts = args[0];
    callback = typeof args[1] === 'function' ? args[1] : undefined;
    return {
      port: opts.port ?? 0,
      host: opts.host ?? opts.hostname,
      backlog: opts.backlog,
      exclusive: opts.exclusive,
      callback,
      path: opts.path,
      fd: opts.fd,
    };
  }
  const rest = [...args];
  if (typeof rest[rest.length - 1] === 'function') callback = rest.pop();
  if (typeof rest[0] === 'string' && Number.isNaN(Number(rest[0]))) {
    return { path: rest[0], backlog: rest[1], callback };
  }
  port = rest[0] === undefined ? 0 : Number(rest[0]);
  if (typeof rest[1] === 'string') {
    host = rest[1];
    if (typeof rest[2] === 'number') backlog = rest[2];
  } else if (typeof rest[1] === 'number') {
    backlog = rest[1];
  }
  return { port, host, backlog, callback };
}

/**
 * A connect's TLS request for the kernel (tls.connect's): `{ tls, refused }`,
 * where `tls` goes to ctx.net.connect and `refused(err)` maps the kernel's
 * refusal to the error to give. The connection's TLS session lands on
 * socket[kTlsSession].
 */
export const kConnectTls = Symbol('slicc-jsh.net.connectTls');
export const kTlsSession = Symbol('slicc-jsh.net.tlsSession');
const kRefused = Symbol('slicc-jsh.net.tlsRefused');
/**
 * TLS over an open socket (STARTTLS, slicc-kernel 1.124.0): `socket[kDetach]()`
 * hands over a connected socket's kernel connection (its reads stop, its
 * writes so far are out), and `tlsSocket[kStartTls](parent, request)` runs
 * `ctx.net.connect({ socket, host, tls })` on it: at once, or (`request.lazy`)
 * at the first write, as Node's client TLSSocket does.
 */
export const kDetach = Symbol('slicc-jsh.net.detach');
export const kStartTls = Symbol('slicc-jsh.net.startTls');
export const kStartNow = Symbol('slicc-jsh.net.startNow');
/** A TLS socket's error for a failed read or write (a fatal alert), or undefined for errnoError's. */
export const kIoError = Symbol('slicc-jsh.net.ioError');
export const kDropHandshake = Symbol('slicc-jsh.net.dropHandshake');
export const kIpc = Symbol('slicc-jsh.net.ipc');
const kConn = Symbol('slicc-jsh.net.conn');
const kListener = Symbol('slicc-jsh.net.listener');
const kOwner = Symbol('slicc-jsh.net.owner');
const kLend = Symbol('slicc-jsh.net.lend');
const kReadAccepted = Symbol('slicc-jsh.net.readAccepted');

function dropping(tls, conn) {
  if (typeof tls?.select !== 'function') return tls;
  const select = tls.select;
  return {
    ...tls,
    select: async (offer) => {
      const choice = await select(offer);
      if (choice !== kDropHandshake) return choice;
      await conn.close().catch(() => {});
      return { refuse: 'handshake_failure' };
    },
  };
}

/** A server-side socket's server (Node's socket._server), told when the socket goes. */
const kServer = Symbol('slicc-jsh.net.server');

function isIP(input) {
  if (typeof input !== 'string') return 0;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(input)) {
    const parts = input.split('.').map(Number);
    return parts.every((n) => n >= 0 && n <= 255) ? 4 : 0;
  }
  if (input.includes(':')) return 6;
  return 0;
}

export function createNet({ ctx, process, Buffer, handles, getStream, timers = globalThis, getDns }) {
  const lookupHost = (name) =>
    new Promise((resolve, reject) => getDns().dns.lookup(name, (err, address) => (err ? reject(err) : resolve(address))));
  // Ports a server closed while its listen() was pending still holds until
  // the kernel's listen is done and its listener closed: a listen() on one
  // waits for that (Node's address is free once close() returns).
  const releasing = new Map();
  const release = (port, settled) => {
    if (!(port > 0)) return;
    releasing.set(port, settled);
    settled.then(() => {
      if (releasing.get(port) === settled) releasing.delete(port);
    });
  };
  // A listener this side drops (one that came too late, or for a listen()
  // that failed): its close failing is no error of the program's (#686).
  const closeQuietly = (listener) => {
    try {
      Promise.resolve(listener.close?.()).catch(() => {});
    } catch {
      /* a close that throws at once */
    }
  };
  const { setTimeout, clearTimeout } = timers;
  const netOption = (name) => {
    const argv = process?._options ?? process?.execArgv ?? [];
    let value;
    for (const a of argv) {
      if (a === name || a === `--no-${name.slice(2)}`) value = a === name;
      else if (a.startsWith(`${name}=`)) value = a.slice(name.length + 1);
    }
    return value;
  };
  let autoSelectFamilyDefault = netOption('--network-family-autoselection') ?? true;
  let autoSelectFamilyAttemptTimeoutDefault = Number(netOption('--network-family-autoselection-attempt-timeout') ?? 250);
  const stream = getStream();
  const { Duplex } = stream;
  const nextTick =
    typeof process?.nextTick === 'function'
      ? process.nextTick.bind(process)
      : (fn) => queueMicrotask(fn);

  class Socket extends Duplex {
    #conn;
    #reader;
    #writer;
    #connecting = false;
    #pending = [];
    #pendingFinal;
    #remoteAddress;
    #remotePort;
    #localAddress;
    #localPort;
    #handle;
    // The last write's promise: what a STARTTLS waits for before the switch.
    #lastWrite = Promise.resolve();
    // Handed to a TLS socket (kDetach): no more reads, writes or events here.
    #detached = false;
    #wrapped = false;
    // A TLS socket's handshake to run at its first write (new TLSSocket(socket)).
    #startOnWrite = null;
    // The TLS socket that took the connection: it goes when this one does.
    #owner;
    #emitsClose;
    #resource = { frame: null };

    constructor(options = {}) {
      // Node net.Socket defaults allowHalfOpen to false. HTTP servers opt in
      // via createServer / Server options so a peer FIN does not end the response.
      // autoDestroy: destroy (and emit one 'close') once both sides finish.
      super({
        allowHalfOpen: Boolean(options.allowHalfOpen),
        autoDestroy: true,
        emitClose: false,
      });
      this.#emitsClose = options.emitClose !== false;
      this.connecting = false;
      this.pending = true;
      this.destroyed = false;
      if (options.fd != null) {
        const err = new Error('slicc-jsh: net.Socket fd option is not supported');
        err.code = 'ERR_NOT_SUPPORTED';
        throw err;
      }
      // Node always passes a boolean hadError to 'close'; readable-stream may omit it.
      const origEmit = this.emit.bind(this);
      this.emit = (event, ...args) => {
        if (event === 'close' && (args.length === 0 || args[0] === undefined)) {
          return this.#handled ? origEmit('close', false) : origEmit('close');
        }
        return origEmit(event, ...args);
      };
      const adopted = options.handle instanceof TCP ? options.handle[kConn] : undefined;
      if (adopted) this._attach(adopted, { quiet: true });
    }

    get remoteAddress() {
      return this.#remoteAddress;
    }
    get remotePort() {
      return this.#remotePort;
    }
    get localAddress() {
      return this.#localAddress;
    }
    get localPort() {
      return this.#localPort;
    }
    #bytesRead = 0;

    get bytesRead() {
      return this.#bytesRead;
    }
    get bytesWritten() {
      return this._writableState?.length ?? 0;
    }

    #refed = true;
    ref() {
      this.#refed = true;
      if (this.#handle && !this.#readableEof && !this.#readPaused && !this.#lazyRead) handles.add(this.#handle);
      return this;
    }
    unref() {
      this.#refed = false;
      if (this.#handle) handles.delete(this.#handle);
      if (this.#readHold) handles.delete(this.#readHold);
      this.#readHold = null;
      return this;
    }

    #readHold = null;

    #idleMs = 0;
    #idleTimer = null;
    /** Node's socket.setTimeout: 'timeout' after `ms` without activity (0 turns it off). */
    setTimeout(ms, callback) {
      this.#idleMs = Number(ms) || 0;
      if (typeof callback === 'function') {
        if (this.#idleMs > 0) this.once('timeout', callback);
        else this.removeListener('timeout', callback);
      }
      this._touch();
      return this;
    }
    get timeout() {
      return this.#idleMs || undefined;
    }
    /** @internal Activity: restart the idle timer. */
    _touch() {
      if (this.#idleTimer) clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
      if (this.#idleMs > 0 && !this.destroyed) {
        this.#idleTimer = setTimeout(() => {
          this.#idleTimer = null;
          if (!this.destroyed) this.emit('timeout');
        }, this.#idleMs);
        this.#idleTimer.unref?.();
      }
    }
    setNoDelay() {
      return this;
    }
    setKeepAlive() {
      return this;
    }
    address() {
      if (this.#localPort == null) return null;
      return { port: this.#localPort, family: 'IPv4', address: this.#localAddress ?? '127.0.0.1' };
    }

    /** Bind an already-open kernel connection (server accept path). */
    _attach(conn, { quiet = false, deferRead = false, paused = false } = {}) {
      this.#handled = true;
      this.#conn = conn;
      this.#remoteAddress = conn.remote?.host;
      this.#remotePort = conn.remote?.port;
      this.#localAddress = conn.local?.host;
      this.#localPort = conn.local?.port;
      this.connecting = false;
      this.pending = false;
      this.#writer = conn.writable.getWriter();
      this.#reader = conn.readable.getReader();
      this.#handle = { kind: 'socket', fd: conn.fd };
      if (this.#wrapped) handles.add(this.#handle);
      else if (paused) {
        this.#lazyRead = true;
        this.readableFlowing = false;
      } else {
        handles.add(this.#handle);
        if (deferRead) this.#readDeferred = true;
        else void this.#pumpRead();
      }
      if (quiet) return;
      makeCallback(process, this.#resource, this.#emitConnect, this);
    }

    #readDeferred = false;

    [kReadAccepted]() {
      if (!this.#readDeferred) return;
      this.#readDeferred = false;
      if (!this.#detached && this.#reader) void this.#pumpRead();
    }

    #emitConnect() {
      this.emit('connect');
      this.emit('ready');
    }

    /** The kernel connection, for a TLS socket to upgrade (see kDetach). */
    async [kDetach](owner) {
      if (!this.#conn || this.#detached) {
        throw Object.assign(new Error('slicc-jsh: the socket has no connection to upgrade'), { code: 'ERR_NOT_SUPPORTED' });
      }
      const conn = this.#conn;
      const reading = this.#reading;
      this.#reading = null;
      this.#detached = true;
      this.#owner = owner;
      this.#wantRead();
      try {
        await conn.stopReading();
      } catch {
        /* ignore */
      }
      try {
        this.#reader?.releaseLock();
      } catch {
        /* ignore */
      }
      const read = await reading?.catch(() => null);
      if (read && !read.done && !this.destroyed) this.#deliver(read.value);
      await this.#lastWrite.catch(() => {});
      try {
        this.#writer?.releaseLock();
      } catch {
        /* ignore */
      }
      this.#reader = undefined;
      this.#writer = undefined;
      this.#dropHandle();
      return conn;
    }

    /**
     * TLS over `parent`, a connected (or connecting) net.Socket. `request` is
     * tls's: `dial()` gives `{ host, tls }` for ctx.net.connect, `check(session)`
     * the error to refuse the session with (`refusedSession(err)` takes it, else
     * the socket is destroyed with it), `refused(err)` maps the kernel's
     * refusal, `secured()` is called once the session is up, and `lazy` waits
     * for the first write (or kStartNow).
     */
    [kStartTls](parent, request) {
      this.#connecting = true;
      this.#tls = true;
      this.#tlsParent = parent;
      parent.#wrapped = true;
      this.#resource = resourceHere();
      const run = async () => {
        if (this.destroyed) return;
        const conn = await parent[kDetach](this);
        if (this.destroyed) {
          void (this.#resetting && typeof conn.reset === 'function' ? conn.reset() : conn.close?.())?.catch(() => {});
          return;
        }
        const { host, tls } = request.dial();
        let secure;
        this.#handshaking = conn;
        try {
          const dialled = request.server ? ctx.net.secure(conn, dropping(tls, conn)) : ctx.net.connect({ socket: conn, ...(host ? { host } : {}), tls });
          secure = await dialled;
        } catch (err) {
          const refusal = request.refused(err);
          if (refusal && request.keeps?.(refusal)) {
            this.#keep(conn);
            request.kept(refusal);
            return;
          }
          // The connection is this socket's now: it goes with the failed handshake.
          void conn.close?.().catch(() => {});
          if (refusal === null) {
            this.connecting = false;
            if (!this.destroyed) this.destroy();
            return;
          }
          if (refusal && !request.server) throw this.#writeRefusal(refusal);
          throw refusal ?? errnoError(err, 'connect');
        } finally {
          this.#handshaking = null;
          request.settled?.();
        }
        if (this.destroyed) {
          void secure.close?.().catch(() => {});
          return;
        }
        this[kTlsSession] = secure.tls;
        const bad = request.check?.(secure.tls);
        if (bad) {
          void secure.close?.().catch(() => {});
          this.connecting = false;
          if (request.refusedSession) {
            // 'secure', whose first listener (Node's onConnectSecure) destroys with it.
            request.refusedSession(bad);
            request.secured?.();
          } else this.destroy(bad);
          return;
        }
        this.connecting = false;
        this.#connecting = false;
        this._attach(secure, { quiet: true });
        this.#flushPending();
        this.#flushFinal();
        request.secured?.();
      };
      const go = () =>
        void trackPromise(
          handles,
          run().catch((err) => {
            this.connecting = false;
            this._closeAfterHandlingError = true;
            if (!this.destroyed) this.destroy(err);
          })
        );
      const start = () => {
        this.#startOnWrite = null;
        // A socket still connecting: the handshake once it has. Waiting
        // keeps nothing alive, as in Node (an unconnected socket has no handle).
        if (parent._isConnected()) go();
        else parent.once('connect', go);
      };
      if (request.lazy) this.#startOnWrite = start;
      else start();
      return this;
    }

    /** A lazy kStartTls's handshake, now. */
    [kStartNow]() {
      this.#startOnWrite?.();
    }

    #kept = false;

    #keep(conn) {
      this.#kept = true;
      this.#conn = conn;
      this.#reader = conn.readable.getReader();
      this.#handle = { kind: 'socket', fd: conn.fd };
      if (this.#refed) handles.add(this.#handle);
      void this.#pumpRead();
    }

    /** @internal Whether the socket has its kernel connection. */
    _isConnected() {
      return Boolean(this.#conn) && !this.#detached;
    }

    #unsettled = 0;
    #tls = false;

    #settles(p) {
      this.#unsettled++;
      const settled = () => this.#unsettled--;
      p.then(settled, settled);
      return p;
    }

    #write(bytes) {
      const p = this.#settles(this.#writer.write(bytes));
      this.#lastWrite = p;
      if ((this.#readableEof || this.#readPaused) && this.#refed) trackPromise(handles, p).catch(() => {});
      return p;
    }

    connect(...args) {
      let options;
      let callback;
      if (typeof args[0] === 'object' && args[0] !== null) {
        options = args[0];
        callback = typeof args[1] === 'function' ? args[1] : undefined;
      } else if (typeof args[0] === 'number' || typeof args[0] === 'string') {
        options = { port: Number(args[0]) };
        if (typeof args[1] === 'string') {
          options.host = args[1];
          callback = typeof args[2] === 'function' ? args[2] : undefined;
        } else {
          callback = typeof args[1] === 'function' ? args[1] : undefined;
        }
      } else {
        const err = new TypeError('Invalid connect arguments');
        err.code = 'ERR_INVALID_ARG_TYPE';
        throw err;
      }
      if (options.path) {
        const err = new Error('slicc-jsh: unix domain sockets are not supported');
        err.code = 'ERR_NOT_SUPPORTED';
        throw err;
      }
      if (callback) this.once('connect', callback);
      this.#handled = true;
      this.#resource = resourceHere();
      this.connecting = true;
      this.#connecting = true;
      const host = options.host ?? '127.0.0.1';
      const port = Number(options.port);
      // Node's: the host connected to (tls's checkServerIdentity falls back on it).
      this._host = host;
      const tlsRequest = options[kConnectTls];
      this.#tls = Boolean(tlsRequest);
      let signal = options.signal;
      let unfollow = () => {};
      if (tlsRequest) {
        const abort = new AbortController();
        this.#dialAbort = abort;
        const follow = () => abort.abort(options.signal.reason);
        options.signal?.addEventListener('abort', follow, { once: true });
        unfollow = () => options.signal?.removeEventListener('abort', follow);
        if (options.signal?.aborted) abort.abort(options.signal.reason);
        signal = abort.signal;
      }
      const dial = (tls) => ctx.net.connect({ host, port, signal, ...(tls ? { tls } : {}) });
      // tls's first choice refused (the kernel path for a host the uplink
      // doesn't route): its second.
      const dialTls = () => {
        const first = dial(tlsRequest.tls);
        const retry = tlsRequest.retry;
        if (!retry) return first;
        return first.catch((err) => {
          if ((err?.code ?? err?.cause?.code) !== 'ENOTSUP') throw err;
          return dial(retry);
        });
      };
      const dialled = tlsRequest ? Promise.resolve().then(dialTls) : dial();
      const p = trackPromise(
        handles,
        dialled
          .finally(() => {
            this.#dialAbort = null;
            unfollow();
          })
          .then((conn) => {
            if (this.destroyed) {
              void conn.close();
              return;
            }
            // A kernel that ignored the TLS request gave a plain connection:
            // nothing may go out on it.
            if (tlsRequest && !conn.tls) {
              void conn.close();
              throw Object.assign(tlsRequest.refused({ code: 'ENOTSUP' }), { [kRefused]: true });
            }
            if (tlsRequest) {
              this[kTlsSession] = conn.tls;
              // Node's onConnectSecure: a peer it won't take gets nothing.
              const bad = tlsRequest.check?.(conn.tls);
              if (bad) {
                void conn.close();
                this.connecting = false;
                this.#connecting = false;
                this.emit('connect');
                if (tlsRequest.refusedSession) tlsRequest.refusedSession(bad);
                else this.destroy(bad);
                return;
              }
            }
            this._attach(conn);
            this.#flushPending();
            this.#flushFinal();
          })
          .catch((err) => {
            this.connecting = false;
            if (err?.[kRefused]) {
              this.destroy(err);
              return;
            }
            // What the kernel won't carry over TLS (tls.connect's to say).
            const refusal = tlsRequest?.refused(err);
            if (refusal) {
              this.destroy(this.#writeRefusal(refusal));
              return;
            }
            // Node's shapes: getaddrinfo ENOTFOUND <name> for a name the
            // kernel can't resolve, connect <CODE> <host>:<port> otherwise.
            this.destroy(connectError(err?.code ?? err?.cause?.code ?? 'EIO', host, port, err));
          })
      );
      void p;
      return this;
    }

    #writeRefusal(err) {
      return this.#pending.length ? writeRefusal(err) : err;
    }

    #dropHandle() {
      if (this.#handle) {
        handles.delete(this.#handle);
        this.#handle = undefined;
      }
    }

    /**
     * When both directions are done, keep the ref for a couple of turns so the
     * peer can observe our SHUT_WR (raw ctx.net delivers EOF from writer.close
     * alone — do not conn.close() here; that races the peer's read).
     */
    #maybeFinishConn() {
      if (this.destroyed || this.#finishConnStarted) return;
      const writableDone = this._writableState?.ended === true || this.#ended;
      if (!this.#readableEof || !writableDone) return;
      this.#finishConnStarted = true;
      const p = new Promise((r) => setTimeout(r, 0))
        .then(() => new Promise((r) => setTimeout(r, 0)))
        .finally(() => {
          this.#dropHandle();
          handles.notify();
        });
      void trackPromise(handles, p);
    }

    #finishConnStarted = false;
    #readableEof = false;
    #reading = null;

    #deliver(value) {
      const buf =
        value instanceof Uint8Array
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : Buffer.from(value);
      this.#bytesRead += buf.length;
      const more = runInResource(this.#resource, this.push, this, [buf]);
      handles.notify();
      return more;
    }

    async #pumpRead() {
      try {
        for (;;) {
          if (this.#detached) return;
          // Track each read so settlement notifies drainLoop (socket handle alone
          // stays ref'd and would not wake waitForProgress).
          // An unref'd socket (an idle keep-alive one) doesn't keep the program alive.
          const reading = this.#reader.read();
          this.#reading = reading;
          const hold = this.#refed ? { kind: 'promise' } : null;
          if (hold) handles.add(hold);
          this.#readHold = hold;
          const { value, done } = await reading.finally(() => {
            if (hold) handles.delete(hold);
            if (this.#readHold === hold) this.#readHold = null;
          });
          if (this.#detached) return;
          this.#reading = null;
          if (this.#idleTimer) this._touch();
          if (done) {
            this.#readableEof = true;
            // Yield so prior push(buf) nextTicks can run before EOF.
            await Promise.resolve();
            runInResource(this.#resource, this.#endRead, this, []);
            break;
          }
          if (this.#kept) continue;
          const more = this.#deliver(value);
          await Promise.resolve();
          if (!more) await this.#waitForRead();
        }
      } catch (err) {
        // Handed to a TLS socket: its reader was released, nothing ended.
        if (this.#detached) return;
        // Peer half-close/close can race into EBADF; treat as readable EOF when
        // we are not already destroyed so listeners still see 'end'.
        const code = err?.code ?? err?.cause?.code;
        if (!this.destroyed && (code === 'EBADF' || code === 'EPIPE')) {
          this.#readableEof = true;
          runInResource(this.#resource, this.#endRead, this, []);
        } else if (!this.destroyed) {
          runInResource(this.#resource, this.destroy, this, [this[kIoError]?.(err) ?? errnoError(err, 'read')]);
        }
      } finally {
        if (!this.#detached) this.#maybeFinishConn();
      }
    }

    #endRead() {
      if (this.#handle) {
        handles.delete(this.#handle);
        if (this.#refed) trackPromise(handles, this.#lastWrite).catch(() => {});
      }
      this.push(null);
      this.read(0);
      // Wake drainLoop to flush readable-stream's deferred 'data'/'end'.
      handles.notify();
    }

    #ended = false;

    #readWanted = null;
    #readPaused = false;

    #waitForRead() {
      if (this.destroyed || this.#detached || this.readableLength < this.readableHighWaterMark) return null;
      this.#readPaused = true;
      if (this.#handle) {
        handles.delete(this.#handle);
        if (this.#refed) trackPromise(handles, this.#lastWrite).catch(() => {});
      }
      return new Promise((resolve) => (this.#readWanted = resolve)).finally(() => {
        this.#readPaused = false;
        if (this.#handle && this.#refed && !this.#readableEof) handles.add(this.#handle);
      });
    }

    #wantRead() {
      const resolve = this.#readWanted;
      this.#readWanted = null;
      resolve?.();
    }

    _read() {
      if (this.#lazyRead) {
        this.#lazyRead = false;
        if (this.#refed) handles.add(this.#handle);
        void this.#pumpRead();
      }
      this.#wantRead();
      this.emit('drain-read');
    }

    #lazyRead = false;
    #handedOff = false;

    [kIpc](keepOpen) {
      if (this.destroyed || !this.#conn || this.#detached) return undefined;
      const conn = this.#conn;
      const server = this[kServer];
      let stopped;
      if (!keepOpen) {
        const reading = this.#reading;
        const reader = this.#reader;
        this.#reading = null;
        this.#detached = true;
        this.#handedOff = true;
        this.#lazyRead = false;
        this.setTimeout(0);
        this.#wantRead();
        if (reading) stopped = trackPromise(handles, this.#stopForIpc(conn, reader, reading));
        else reader?.releaseLock();
        this.#writer?.releaseLock();
        this.#reader = undefined;
        this.#writer = undefined;
        if (this.#readHold) handles.delete(this.#readHold);
        this.#readHold = null;
        this.#dropHandle();
        this[kServer] = undefined;
        server?.[kServer](false);
      }
      return { handle: connHandle(conn), server, tls: this.#tls || Boolean(conn.tls), stopped };
    }

    async #stopForIpc(conn, reader, reading) {
      await conn.stopReading().catch(() => {});
      reader.releaseLock();
      const read = await reading.catch(() => null);
      if (read && !read.done && !this.destroyed) this.#deliver(read.value);
    }

    _write(chunk, encoding, callback) {
      if (this.#idleTimer) this._touch();
      const bytes = toBytes(chunk, encoding);
      if (this.#kept) return;
      if (this.#handedOff) {
        callback(nodeError(Error, 'ERR_SOCKET_CLOSED', 'Socket is closed'));
        return;
      }
      if (!this.#writer) {
        if (this.#connecting && this.#tls) {
          this.#pending.push({ bytes, callback: () => {} });
          callback();
          this.#startOnWrite?.();
          return;
        }
        if (this.#connecting) {
          const entry = { bytes, callback };
          entry.onClose = () => {
            this.#unpend(entry);
            callback(nodeError(Error, 'ERR_SOCKET_CLOSED_BEFORE_CONNECTION', 'Socket closed before the connection was established'));
          };
          entry.onConnect = () => this.#flushEntry(entry);
          this.once('close', entry.onClose);
          this.once('connect', entry.onConnect);
          this.#pending.push(entry);
          this.#startOnWrite?.();
          return;
        }
        callback(new Error('Socket is not connected'));
        return;
      }
      this.#send(bytes, callback);
    }

    #unpend(entry) {
      const at = this.#pending.indexOf(entry);
      if (at < 0) return false;
      this.#pending.splice(at, 1);
      if (entry.onClose) {
        this.off('close', entry.onClose);
        this.off('connect', entry.onConnect);
      }
      return true;
    }

    #flushEntry(entry) {
      if (!this.destroyed && !this.#writer) return;
      if (!this.#unpend(entry)) return;
      if (this.destroyed || !this.#writer) entry.callback(nodeError(Error, 'ERR_SOCKET_CLOSED', 'Socket is closed'));
      else this.#send(entry.bytes, entry.callback);
    }

    #flushPending() {
      for (const entry of [...this.#pending]) this.#flushEntry(entry);
    }

    #send(bytes, callback) {
      if (bytes.length > 0) this.#wrote();
      const taken = this.#writeNow(bytes);
      if (taken.error) {
        callback(taken.error);
        return;
      }
      if (taken.n === bytes.length) {
        callback();
        return;
      }
      bytes = bytes.subarray(taken.n);
      this.#writing = callback;
      const settled = (err) => {
        if (this.#writing !== callback) return;
        this.#writing = null;
        callback(err);
      };
      this.#write(bytes).then(
        () => settled(),
        (err) => settled(this[kIoError]?.(err) ?? errnoError(err, 'write'))
      );
    }

    #writing = null;

    #writeNow(bytes) {
      const conn = this.#conn;
      if (!conn || conn.tls || this.#tls || this.#detached || this.#unsettled > 0 || typeof ctx.sync?.write !== 'function') return { n: 0 };
      try {
        return { n: ctx.sync.write(conn.fd, bytes, { nonblock: true }) };
      } catch (err) {
        if ((err?.code ?? err?.cause?.code) === 'EAGAIN') return { n: 0 };
        return { error: this[kIoError]?.(err) ?? errnoError(err, 'write') };
      }
    }

    #flushFinal() {
      if (this.destroyed) return;
      const callback = this.#pendingFinal;
      this.#pendingFinal = undefined;
      if (callback) this._final(callback);
    }

    #tlsParent = null;
    #dialAbort = null;
    #handshaking = null;

    #finalError() {
      if (!this.#pending.length) return nodeError(Error, 'ERR_STREAM_DESTROYED', 'Cannot call end after a stream was destroyed');
      if (this.connecting) return nodeError(Error, 'ERR_SOCKET_CLOSED_BEFORE_CONNECTION', 'Socket closed before the connection was established');
      return nodeError(Error, 'ERR_SOCKET_CLOSED', 'Socket is closed');
    }

    #unwrap() {
      if (!this.#wrapped) return;
      this.#wrapped = false;
      if (this.#reader && !this.#detached) void this.#pumpRead();
    }

    #endParent(callback) {
      const parent = this.#tlsParent;
      this.#startOnWrite = null;
      parent.#unwrap();
      parent.once('end', () => {
        this.push(null);
        this.read(0);
      });
      parent.once('close', () => {
        if (!this.destroyed) this.destroy();
      });
      parent.end((err) => callback(err ?? undefined));
    }

    _final(callback) {
      this.#ended = true;
      if (this.#kept && !this.#writer) this.#writer = this.#conn.writable.getWriter();
      // Half-close the send side only (Node socket.end / SHUT_WR). Raw ctx.net
      // delivers reader `done` to the peer after writer.close(); also calling
      // conn.close() here races and often surfaces as EBADF on the peer instead
      // of a clean EOF (see scripts/run-raw-ctx-net-fin.mjs).
      if (!this.#writer) {
        if (this.#startOnWrite && !this.#pending.length) {
          this.#endParent(callback);
          return;
        }
        if (this.#connecting && !this.#startOnWrite) {
          this.#pendingFinal = callback;
          return;
        }
        this.#maybeFinishConn();
        callback();
        return;
      }
      const flushed = this.#unsettled === 0;
      if (flushed) nextTick(callback);
      const closing = this.#settles(this.#writer.close())
        .catch(() => {})
        .finally(() => {
          this.#maybeFinishConn();
          if (!flushed) callback();
        });
      this.#lastWrite = closing;
      if ((this.#readableEof || this.#readPaused) && this.#refed) trackPromise(handles, closing).catch(() => {});
    }

    _destroy(err, done) {
      this.destroyed = true;
      this.#wantRead();
      const final = this.#pendingFinal;
      this.#pendingFinal = undefined;
      if (final) final(err ?? this.#finalError());
      let callback = done;
      if (this.#emitsClose) {
        let release;
        trackPromise(handles, new Promise((resolve) => (release = resolve))).catch(() => {});
        callback = (e) => {
          done(e);
          const emitClose = () => {
            release();
            if (this.#handled) this.emit('close', Boolean(err));
            else this.emit('close');
          };
          const during = timers.inCheck?.();
          const closeNow = () => makeCallback(process, null, emitClose);
          nextTick(() => queueMicrotask(() => nextTick(() => (timers.afterCheck ? timers.afterCheck(closeNow, during) : closeNow()))));
        };
      }
      // Node's Socket._destroy: the server's count drops now, before this
      // socket's 'close' (so a closing server's 'close' comes first).
      const server = this[kServer];
      if (server) {
        this[kServer] = undefined;
        server[kServer]?.();
      }
      if (this.#idleTimer) clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
      const handshaking = this.#handshaking;
      if (this.#resetting && typeof handshaking?.reset === 'function') void handshaking.reset().catch(() => {});
      else void handshaking?.close?.().catch(() => {});
      this.#dialAbort?.abort();
      // Handed to a TLS socket, the connection is that socket's to close.
      if (this.#detached) {
        this.#conn = undefined;
        const owner = this.#owner;
        this.#owner = undefined;
        if (owner && !owner.destroyed) owner.destroy();
        callback(err);
        return;
      }
      const halfClosedCleanly = this.#finishConnStarted && !this.#resetting;
      this.#finishConnStarted = true;
      this.#dropHandle();
      const state = this._writableState;
      const flush = !halfClosedCleanly && !state.corked && !state.needDrain;
      if (this.#writer && flush) {
        const writing = this.#writing;
        this.#writing = null;
        if (writing) nextTick(writing);
        for (const { chunk, encoding, callback: written } of state.buffered.splice(state.bufferedIndex)) {
          this.#write(toBytes(chunk, encoding)).catch(() => {});
          state.length -= state.objectMode ? 1 : chunk.length;
          state.pendingcb--;
          nextTick(written, null);
        }
      }
      // Match Node: destroy does not flush. Never await kernel close here —
      // conn.close() can deadlock with a peer blocked in read (fin.js).
      const reader = this.#reader;
      const writer = this.#writer;
      const conn = this.#conn;
      this.#reader = undefined;
      this.#writer = undefined;
      this.#conn = undefined;
      // After a clean half-close, do not abort/cancel — that RSTs the peer and
      // they never see 'end' (fin.js server side). Only force-close on errors.
      let closed = false;
      const resets = this.#resetting && typeof conn?.reset === 'function';
      const close = () => {
        if (closed) return;
        closed = true;
        if (resets) {
          void conn.reset().catch(() => {});
          return;
        }
        void reader?.cancel?.().catch(() => {});
        try {
          if (typeof writer?.abort === 'function') void writer.abort().catch(() => {});
          else void writer?.close?.().catch(() => {});
        } catch {
          /* ignore */
        }
        void conn?.close?.().catch(() => {});
      };
      if (flush && this.#unsettled > 0) {
        const timer = setTimeout(close, MAX_FLUSH_MS);
        timer.unref?.();
        const flushed = () => {
          clearTimeout(timer);
          close();
        };
        this.#lastWrite.then(flushed, flushed);
      } else if (!halfClosedCleanly) close();
      callback(err);
    }

    resetAndDestroy() {
      if (this.#conn && !this.#detached) this.#reset();
      else if (this.#detached && this.#owner && !this.#owner.destroyed) {
        this.#owner.#resetting = true;
        this.destroy();
      } else if (this.#connecting) this.once('connect', () => this.#reset());
      else this.destroy(nodeError(Error, 'ERR_SOCKET_CLOSED', 'Socket is closed'));
      return this;
    }

    #resetting = false;
    #handled = false;

    #reset() {
      this.#resetting = !this.#freshWrite;
      return this.destroy();
    }

    #freshWrite = false;

    #wrote() {
      if (this.#freshWrite) return;
      this.#freshWrite = true;
      nextTick(() => queueMicrotask(() => (this.#freshWrite = false)));
    }

    end(data, encoding, callback) {
      if (typeof data === 'function') return super.end(data);
      if (typeof encoding === 'function') return super.end(data, encoding);
      return super.end(data, encoding, callback);
    }
  }

  const MAX_FLUSH_MS = 1000;

  function toBytes(chunk, encoding) {
    if (typeof chunk === 'string') return Buffer.from(chunk, encoding);
    return chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
  }

  class TCP {
    #ops;
    constructor(fd, ops) {
      this.reading = false;
      this.fd = fd;
      this.#ops = ops;
    }
    getsockname(out) {
      if (this.#ops.closed()) return -9;
      Object.assign(out, this.#ops.address());
      return 0;
    }
    close(callback) {
      this.#ops.close(callback);
    }
    ref() {
      this.#ops.ref();
    }
    unref() {
      this.#ops.unref();
    }
    hasRef() {
      return this.#ops.hasRef();
    }
  }

  const handleOps = (it, address) => {
    let closing;
    return {
      address,
      close(callback) {
        closing ??= trackPromise(handles, Promise.resolve(it.close()).catch(() => {}));
        if (typeof callback === 'function') closing.then(() => nextTick(callback));
      },
      closed: () => closing !== undefined,
      ref() {},
      unref() {},
      hasRef: () => false,
    };
  };

  function connHandle(conn) {
    const tcp = new TCP(conn.fd, handleOps(conn, () => ({ address: conn.local?.host, family: 'IPv4', port: conn.local?.port })));
    tcp[kConn] = conn;
    return tcp;
  }

  async function adoptHandle(fd) {
    const it = await ctx.net.adopt(fd);
    return typeof it.accept === 'function' ? listenerHandle(it) : connHandle(it);
  }

  function listenerHandle(it) {
    const tcp = new TCP(it.fd, handleOps(it, () => ({ address: it.host, family: 'IPv4', port: it.port })));
    tcp[kListener] = it;
    return tcp;
  }

  function queueListener(sockname) {
    const queued = [];
    const waiting = [];
    let closed = false;
    return {
      fd: -1,
      host: sockname?.address,
      port: sockname?.port,
      push(tcp) {
        const conn = tcp[kConn];
        if (closed || !conn) return tcp.close();
        const next = waiting.shift();
        if (next) next.resolve(conn);
        else queued.push(conn);
      },
      accept({ signal } = {}) {
        if (queued.length > 0) return Promise.resolve(queued.shift());
        return new Promise((resolve, reject) => {
          const entry = { resolve };
          waiting.push(entry);
          signal?.addEventListener(
            'abort',
            () => {
              waiting.splice(waiting.indexOf(entry), 1);
              reject(signal.reason);
            },
            { once: true }
          );
        });
      },
      close() {
        closed = true;
        for (const conn of queued.splice(0)) closeQuietly(conn);
        return Promise.resolve();
      },
    };
  }

  function passedListener(reply) {
    if (reply.cancelled || reply.errno) return { reply };
    if (reply.handle) return { reply, listener: reply.handle[kListener] };
    const listener = queueListener(reply.sockname);
    reply.accept(listener.push);
    return { reply, listener };
  }

  const listenHandleOf = (arg) => {
    if (arg instanceof TCP) return arg;
    if (arg?._handle instanceof TCP) return arg._handle;
    return arg?.handle instanceof TCP ? arg.handle : undefined;
  };

  class Server extends EventEmitter {
    #listener;
    #listening = false;
    #handle;
    #closed = false;
    // listen()s the kernel hasn't answered yet (a promise → its port), and
    // those close() took over (it closes their listeners).
    #pendingListens = new Map();
    #takenOver = new WeakSet();
    #acceptAbort;
    #connections = 0;
    #listenerClosed = false;
    // In a cluster worker: the primary's key and address for this server.
    #clusterKey;
    #clusterAddress;
    #unref = false;
    #generation = 0;
    #handleClosed;
    _handle = null;
    _usingWorkers = false;
    _workers = [];
    maxConnections = Infinity;

    constructor(options, connectionListener) {
      super();
      if (typeof options === 'function') {
        connectionListener = options;
        options = {};
      }
      this.#options = options ?? {};
      this.allowHalfOpen = this.#options.allowHalfOpen || false;
      this.pauseOnConnect = !!this.#options.pauseOnConnect;
      if (connectionListener) this.on('connection', connectionListener);
    }

    #options;

    address() {
      if (!this.#listener) return null;
      if (this.#handleClosed === this.#listener) throw Object.assign(new Error('address EBADF'), { errno: -9, code: 'EBADF', syscall: 'address' });
      if (this.#clusterAddress) return { ...this.#clusterAddress };
      return {
        address: this.#listener.host || '127.0.0.1',
        family: 'IPv4',
        port: this.#listener.port,
      };
    }

    listen(...args) {
      const parsed = parseListenArgs(args);
      if (parsed.path) {
        const err = new Error('slicc-jsh: unix domain sockets are not supported');
        err.code = 'ERR_NOT_SUPPORTED';
        queueMicrotask(() => this.emit('error', err));
        return this;
      }
      if (this.#listening || this.#listener) {
        const err = new Error('Listen method has been called more than once');
        err.code = 'ERR_SERVER_ALREADY_LISTEN';
        queueMicrotask(() => this.emit('error', err));
        return this;
      }
      const tcp = listenHandleOf(args[0]);
      if (tcp) return this.#listenOn(tcp, typeof args.at(-1) === 'function' ? args.at(-1) : undefined);
      if (parsed.callback) this.once('listening', parsed.callback);
      if (typeof parsed.fd === 'number') {
        nextTick(() => this.emit('error', errnoError({ code: 'EINVAL' }, 'listen')));
        return this;
      }

      this.#closed = false;
      const generation = ++this.#generation;
      this.#acceptAbort = new AbortController();
      const host = parsed.host ?? '127.0.0.1';
      const port = parsed.port ?? 0;
      this._connectionKey = parsed.host ? `${isIP(host) || 4}:${host}:${port}` : `6:::${port}`;
      // A cluster worker's server (cluster.mjs): the primary listens where
      // it asked and hands it each connection or the listener; on a kernel
      // that can't pass a descriptor, it listens on a loopback port of its
      // own, and the primary joins each connection to it.
      const cluster = !parsed.exclusive && process?._clusterWorker;
      if (!cluster) {
        const bindAt = (address) => {
          if (generation !== this.#generation) return;
          if (parsed.host) this._connectionKey = `${isIP(address) || 4}:${address}:${port}`;
          const options = { port, host: address, backlog: parsed.backlog };
          if (port > 0 && releasing.has(port)) {
            this.#listenAsync(generation, releasing.get(port).then(() => ctx.net.listen(options)), false, port);
          } else if (typeof ctx.sync?.net?.listen === 'function') {
            this.#bindNow(generation, options);
          } else {
            this.#listenAsync(generation, ctx.net.listen(options), false, port);
          }
        };
        if (!parsed.host) bindAt(host);
        else if (isIP(host) || !getDns) nextTick(() => bindAt(host));
        else {
          void trackPromise(
            handles,
            lookupHost(host).then(bindAt, (err) => {
              if (generation === this.#generation) this.emit('error', err);
            })
          );
        }
        return this;
      }
      const query = { address: parsed.host ?? null, port, addressType: 4, fd: -1 };
      const asked = cluster._passesHandles?.()
        ? cluster._getServer(this, query).then(passedListener)
        : ctx.net.listen({ port: 0, host: '127.0.0.1', backlog: parsed.backlog }).then(async (listener) => ({
            listener,
            reply: await cluster._getServer(this, { ...query, proxy: { port: listener.port } }),
          }));
      this.#listenAsync(
        generation,
        asked.then(({ listener, reply }) => {
          if (reply.cancelled) {
            // The channel to the primary went first: no listening, as in Node.
            closeQuietly(listener);
            return null;
          }
          if (reply.errno) {
            closeQuietly(listener);
            const err = new Error(`listen ${reply.errno}: ${reply.message ?? 'address already in use'} ${host}:${port}`);
            err.code = reply.errno;
            err.syscall = 'listen';
            err.address = host;
            err.port = port;
            throw err;
          }
          if (generation !== this.#generation) {
            cluster._closeServer(reply.key);
            return listener;
          }
          this.#clusterKey = reply.key;
          this.#clusterAddress = reply.sockname;
          return listener;
        }),
        cluster,
        port
      );
      return this;
    }

    #bindNow(generation, options) {
      let listener;
      try {
        listener = ctx.sync.net.listen(options);
      } catch (err) {
        nextTick(() => this.emit('error', errnoError(err, 'listen')));
        return;
      }
      this.#bound(listener);
      nextTick(() => {
        if (generation === this.#generation && this.#listener === listener) this.#announce();
      });
    }

    #listenAsync(generation, listening, cluster, port) {
      this.#pendingListens.set(listening, port);
      void trackPromise(
        handles,
        listening
          .then((listener) => {
            this.#pendingListens.delete(listening);
            if (!listener) return;
            if (generation !== this.#generation) {
              // Closed meanwhile: close() closes it (and frees its port) if
              // it took this listen() over, else it's closed here.
              if (!this.#takenOver.has(listening)) closeQuietly(listener);
              return;
            }
            this.#bound(listener);
            this.#announce();
          })
          .catch((err) => {
            this.emit('error', err?.syscall === 'listen' && cluster ? err : errnoError(err, 'listen'));
          })
      );
    }

    #listenOn(tcp, callback) {
      if (callback) this.once('listening', callback);
      const listener = tcp[kListener];
      if (!listener || tcp.getsockname({}) !== 0 || tcp[kOwner]?.[kLend](listener) === false) {
        nextTick(() => this.emit('error', errnoError({ code: 'EINVAL' }, 'listen')));
        return this;
      }
      this.#closed = false;
      const generation = ++this.#generation;
      this.#acceptAbort = new AbortController();
      this.#bound(listener);
      tcp[kOwner] = this;
      this._connectionKey = '-1:null:-1';
      nextTick(() => {
        if (generation === this.#generation && this.#listener === listener) this.#announce();
      });
      return this;
    }

    [kLend](listener) {
      if (this.#listener !== listener || this.#handleClosed === listener) return false;
      this.#lent = listener;
      this.#acceptAbort?.abort();
      if (this.#handle) handles.delete(this.#handle);
      return true;
    }

    #lent;

    #bound(listener) {
      this.#listener = listener;
      this.#listening = true;
      this._handle = new TCP(listener.fd, {
        address: () => this.address(),
        close: (callback) => this.#closeHandle(listener, callback),
        closed: () => this.#handleClosed === listener,
        ref: () => this.ref(),
        unref: () => this.unref(),
        hasRef: () => !this.#unref && !!this.#handle,
      });
      this._handle[kListener] = listener;
      this._handle[kOwner] = this;
      this.#handle = { kind: 'server', fd: listener.fd };
      if (!this.#unref) handles.add(this.#handle);
    }

    #announce() {
      try {
        this.emit('listening');
      } catch (err) {
        // process.exit() already recorded didExit; do not emit listen EIO.
        if (err?.name === 'NodeExitError') return;
        // Other throws from the listen callback are uncaught, not listen failures.
        nextTick(() => {
          throw err;
        });
        return;
      }
      void this.#acceptLoop();
    }

    async #acceptLoop() {
      const listener = this.#listener;
      if (!listener) return;
      const resource = resourceHere();
      try {
        for (;;) {
          if (this.#closed || this.#listener !== listener || this.#handleClosed === listener || this.#lent === listener) break;
          // The server's handle keeps the loop alive (or not, unref'd): a
          // pending accept is not a handle of its own.
          const conn = await listener.accept({ signal: this.#acceptAbort.signal });
          if (this.#handleClosed === listener) {
            closeQuietly(conn);
            break;
          }
          const socket = new Socket({ allowHalfOpen: Boolean(this.allowHalfOpen) });
          this.#connections++;
          socket[kServer] = this;
          socket._attach(conn, { deferRead: true, paused: this.pauseOnConnect === true });
          makeCallback(process, resource, this.emit, this, ['connection', socket]);
          socket[kReadAccepted]();
          handles.notify();
        }
      } catch (err) {
        if (!this.#closed && this.#listener === listener && this.#handleClosed !== listener && this.#lent !== listener && err?.name !== 'AbortError') {
          runInResource(resource, this.emit, this, ['error', errnoError(err, 'accept')]);
        }
      }
    }

    close(callback) {
      if (callback) this.once('close', callback);
      if (this.#closed) {
        queueMicrotask(() => this.emit('close'));
        return this;
      }
      this.#closed = true;
      this.#generation++;
      this.#listening = false;
      this._handle = null;
      this.#clusterAddress = undefined;
      if (this.#clusterKey !== undefined) {
        process?._clusterWorker?._closeServer(this.#clusterKey);
        this.#clusterKey = undefined;
      }
      // Drop the ref immediately so the event loop can exit even if the kernel
      // accept/close is slow to settle.
      if (this.#handle) {
        handles.delete(this.#handle);
        this.#handle = undefined;
      }
      try {
        this.#acceptAbort?.abort();
      } catch {
        /* ignore */
      }
      const listener = this.#listener;
      this.#listener = undefined;
      // Closed before the kernel's listen()s were done: each listener closes
      // once it comes, and its port is busy until then.
      for (const [pending, port] of this.#pendingListens) {
        this.#takenOver.add(pending);
        const settled = Promise.resolve(
          pending.then(
            (arrived) => arrived?.close?.(),
            () => {}
          )
        ).catch(() => {});
        release(port, settled);
        trackPromise(handles, settled).catch(() => {});
      }
      this.#pendingListens.clear();
      // The kernel's close keeps the loop alive until it is done (Node's
      // handle does, until its close callback).
      if (listener !== this.#handleClosed) {
        const settled = Promise.resolve(listener?.close?.()).catch(() => {});
        release(listener?.port, settled);
        trackPromise(handles, settled).catch(() => {});
      }
      this.#handleClosed = undefined;
      // Node: 'close' on a later tick once every connection has ended
      // (_emitCloseIfDrained), not while one is still open; it doesn't wait
      // for the kernel's close (its fd closes inside close()). The kernel
      // takes a process's requests in order, so a listen() on the same port
      // from the 'close' callback comes after this close.
      this.#listenerClosed = true;
      if (this._usingWorkers) {
        let left = this._workers.length;
        const onWorkerClose = () => {
          if (--left !== 0) return;
          this.#connections = 0;
          this.#emitCloseIfDrained();
        };
        this.#connections++;
        for (const worker of this._workers) worker.close(onWorkerClose);
      } else this.#emitCloseIfDrained();
      return this;
    }

    #closeHandle(listener, callback) {
      const done = typeof callback === 'function' ? () => callback() : () => {};
      if (this.#listener !== listener || this.#handleClosed === listener) {
        nextTick(done);
        return;
      }
      this.#handleClosed = listener;
      this.#acceptAbort?.abort();
      const handle = this.#handle;
      let closing;
      try {
        closing = Promise.resolve(listener.close?.()).catch(() => {});
      } catch {
        closing = Promise.resolve();
      }
      release(listener.port, closing);
      const closed = closing.then(() => {
        if (handle && this.#handle === handle) {
          handles.delete(handle);
          this.#handle = undefined;
        }
        nextTick(done);
      });
      trackPromise(handles, closed).catch(() => {});
    }

    /** One of this server's connections went (its socket's _destroy). */
    [kServer](drained = true) {
      this.#connections--;
      if (drained) this.#emitCloseIfDrained();
    }

    _setupWorker(socketList) {
      this._usingWorkers = true;
      this._workers.push(socketList);
      socketList.once('exit', (gone) => this._workers.splice(this._workers.indexOf(gone), 1));
    }

    #emitCloseIfDrained() {
      if (this._handle || !this.#listenerClosed || this.#connections > 0) return;
      this.#listenerClosed = false;
      nextTick(() => this.emit('close'));
    }

    ref() {
      this.#unref = false;
      if (this.#handle) handles.add(this.#handle);
      return this;
    }
    unref() {
      this.#unref = true;
      if (this.#handle) handles.delete(this.#handle);
      return this;
    }

    getConnections(cb) {
      // Node's: the count, on a later tick.
      if (!this._usingWorkers) {
        if (typeof cb === 'function') nextTick(cb, null, this.#connections);
        return this;
      }
      let left = this._workers.length;
      let total = this.#connections;
      const oncount = (err, count) => {
        if (err) {
          left = -1;
          return nextTick(cb, err);
        }
        total += count;
        if (--left === 0) nextTick(cb, null, total);
      };
      for (const worker of this._workers) worker.getConnections(oncount);
      return this;
    }
  }

  Object.defineProperty(Server.prototype, 'listening', {
    get() {
      return !!this._handle;
    },
    configurable: true,
    enumerable: true,
  });

  function createServer(options, connectionListener) {
    return new Server(options, connectionListener);
  }

  function createConnection(...args) {
    const options = args[0] !== null && typeof args[0] === 'object' ? args[0] : {};
    const socket = new Socket({ allowHalfOpen: options.allowHalfOpen });
    if (options.timeout) socket.setTimeout(options.timeout);
    return socket.connect(...args);
  }

  const exported = {
    Server,
    Socket,
    createServer,
    createConnection,
    connect: createConnection,
    isIP,
    isIPv4: (s) => isIP(s) === 4,
    isIPv6: (s) => isIP(s) === 6,
    // Node's happy-eyeballs defaults (lib/net.js). The kernel's loopback is
    // IPv4 only, so they choose nothing here; playwright-core reads them at load.
    getDefaultAutoSelectFamily: () => autoSelectFamilyDefault,
    setDefaultAutoSelectFamily(value) {
      validateBoolean(value, 'value');
      autoSelectFamilyDefault = value;
    },
    getDefaultAutoSelectFamilyAttemptTimeout: () => autoSelectFamilyAttemptTimeoutDefault,
    setDefaultAutoSelectFamilyAttemptTimeout(value) {
      validateInt32(value, 'value', 1);
      autoSelectFamilyAttemptTimeoutDefault = value < 10 ? 10 : value;
    },
  };
  Object.defineProperty(exported, kIpc, {
    value: { TCP, adopt: adoptHandle, listen: (options) => ctx.net.listen(options).then(listenerHandle) },
  });
  return exported;
}
