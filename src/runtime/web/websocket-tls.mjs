const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CONTINUATION = 0;
const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;
const PING = 9;
const PONG = 10;
const MAX_MESSAGE = 256 * 1024 * 1024;
const CLOSE_WAIT_MS = 5000;

const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true });
const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
const random = (size) => crypto.getRandomValues(new Uint8Array(size));
const eproto = (message) => Object.assign(new Error(message), { code: 'EPROTO' });
const violation = (status, message) => Object.assign(new Error(message), { status });
const tokens = (value = '') => value.split(',').map((token) => token.trim().toLowerCase());

function decode(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    throw violation(1007, 'invalid UTF-8');
  }
}

function clientFrame(opcode, payload) {
  const { length } = payload;
  const extended = length < 126 ? 0 : length < 65536 ? 2 : 8;
  const start = 6 + extended;
  const out = new Uint8Array(start + length);
  const view = new DataView(out.buffer);
  out[0] = 0x80 | opcode;
  out[1] = 0x80 | (extended === 0 ? length : extended === 2 ? 126 : 127);
  if (extended === 2) view.setUint16(2, length);
  if (extended === 8) view.setBigUint64(2, BigInt(length));
  const mask = random(4);
  out.set(mask, start - 4);
  for (let i = 0; i < length; i++) out[start + i] = payload[i] ^ mask[i & 3];
  return out;
}

function closePayload(code, reason = '') {
  if (code === undefined) return new Uint8Array(0);
  const text = encoder.encode(reason);
  const out = new Uint8Array(2 + text.length);
  new DataView(out.buffer).setUint16(0, code);
  out.set(text, 2);
  return out;
}

const sendable = (code) => (code >= 3000 && code <= 4999) || (code >= 1000 && code <= 1014 && !(code >= 1004 && code <= 1006));

function join(parts, size) {
  if (parts.length === 1) return parts[0];
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

function byteQueue() {
  const chunks = [];
  let size = 0;
  return {
    holds: (n) => size >= n,
    push(chunk) {
      chunks.push(chunk);
      size += chunk.length;
    },
    take(n) {
      const parts = [];
      for (let left = n; left > 0; ) {
        const [first] = chunks;
        if (first.length <= left) chunks.shift();
        else chunks[0] = first.subarray(left);
        const part = first.subarray(0, left);
        parts.push(part);
        left -= part.length;
      }
      size -= n;
      return join(parts, n);
    },
  };
}

function* serverFrames({ deliver, ping, close }) {
  let parts = null;
  let opcode;
  let size = 0;
  for (;;) {
    const [first, second] = yield 2;
    const kind = first & 0x0f;
    const fin = first >= 0x80;
    let length = second & 0x7f;
    if (first & 0x70) throw violation(1002, 'reserved bits are set');
    if (second >= 0x80) throw violation(1002, 'server frames must not be masked');
    if (kind > PONG || (kind > BINARY && kind < CLOSE)) throw violation(1002, `unknown opcode ${kind}`);
    if (kind >= CLOSE && (!fin || length > 125)) throw violation(1002, 'a control frame is too long or fragmented');
    if (kind < CLOSE && (kind === CONTINUATION) !== (parts !== null)) throw violation(1002, 'unexpected continuation frame');
    if (length >= 126) {
      const wide = length === 127;
      const bytes = yield wide ? 8 : 2;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      length = wide ? Number(view.getBigUint64(0)) : view.getUint16(0);
    }
    if (kind < CLOSE && size + length > MAX_MESSAGE) throw violation(1009, `a message is over ${MAX_MESSAGE} bytes`);
    const payload = yield length;
    if (kind === PING) ping(payload);
    if (kind === CLOSE) {
      if (length === 1) throw violation(1002, 'a close frame is malformed');
      const code = length === 0 ? 1005 : payload[0] * 256 + payload[1];
      if (length > 0 && !sendable(code)) throw violation(1002, `close code ${code} may not be sent`);
      close({ code, reason: decode(payload.subarray(2)), wasClean: true }, payload.subarray(0, 2));
      return;
    }
    if (kind >= CLOSE) continue;
    if (kind !== CONTINUATION) {
      parts = [];
      opcode = kind;
    }
    parts.push(payload);
    size += length;
    if (!fin) continue;
    const whole = join(parts, size);
    parts = null;
    size = 0;
    deliver(opcode === TEXT ? decode(whole) : whole);
  }
}

function connected(socket, head, url, protocol) {
  const messages = [];
  const bytes = byteQueue();
  let wake;
  let result = { code: 1006, reason: '', wasClean: false };
  let ended = false;
  let closing = false;
  let abandoned = false;
  let timer;
  let settle;
  const closed = new Promise((resolve) => {
    settle = resolve;
  });

  const finish = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    socket.destroy();
    wake?.();
    if (abandoned) settle(result);
  };
  const send = (opcode, payload, written) => socket.write(clientFrame(opcode, payload), written);
  const sendClose = (payload, written) => {
    if (closing) return;
    closing = true;
    timer = setTimeout(finish, CLOSE_WAIT_MS);
    send(CLOSE, payload, written);
  };

  const frames = serverFrames({
    deliver(message) {
      messages.push(message);
      wake?.();
    },
    ping: (payload) => send(PONG, payload),
    close(close, echo) {
      result = close;
      sendClose(echo);
    },
  });
  let wanted = frames.next().value;
  const feed = (chunk) => {
    if (wanted === undefined) return;
    bytes.push(chunk);
    try {
      while (wanted !== undefined && bytes.holds(wanted)) wanted = frames.next(bytes.take(wanted)).value;
    } catch (err) {
      wanted = undefined;
      if (closing) finish();
      else sendClose(closePayload(err.status, err.message), finish);
    }
  };

  socket.on('data', feed);
  socket.on('close', finish);
  feed(head);
  if (socket.destroyed) finish();

  return {
    url,
    protocol,
    closed,
    readable: {
      getReader: () => ({
        async read() {
          while (messages.length === 0) {
            if (ended) {
              settle(result);
              return { done: true };
            }
            await new Promise((resolve) => {
              wake = resolve;
            });
          }
          return { value: messages.shift(), done: false };
        },
      }),
    },
    writable: {
      getWriter: () => ({
        write: (chunk) =>
          new Promise((resolve) => {
            if (closing) resolve();
            else if (typeof chunk === 'string') send(TEXT, encoder.encode(chunk), () => resolve());
            else send(BINARY, chunk, () => resolve());
          }),
        close() {},
      }),
    },
    close({ code, reason } = {}) {
      abandoned = true;
      if (ended) settle(result);
      else sendClose(closePayload(code, reason));
    },
  };
}

export async function openTlsWebSocket(https, href, protocols = []) {
  const url = new URL(href);
  const offered = [protocols].flat();
  const key = base64(random(16));
  const accept = base64(new Uint8Array(await crypto.subtle.digest('SHA-1', encoder.encode(key + GUID))));
  return new Promise((resolve, reject) => {
    const fail = (cause) => reject(Object.assign(new TypeError('websocket failed'), { cause }));
    const refused = (headers) => {
      if (!tokens(headers.upgrade).includes('websocket') || !tokens(headers.connection).includes('upgrade') || headers['sec-websocket-accept'] !== accept) {
        return 'the server did not accept the WebSocket key';
      }
      if (headers['sec-websocket-extensions'] !== undefined) return 'the server offered an unsolicited extension';
      const chosen = headers['sec-websocket-protocol'];
      if (chosen === undefined ? offered.length > 0 : !offered.includes(chosen)) return 'the server did not choose one of the subprotocols';
      return undefined;
    };
    const request = https.request({
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port || 443),
      path: `${url.pathname}${url.search}`,
      agent: new https.Agent(),
      headers: {
        host: url.host,
        connection: 'upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': key,
        'sec-websocket-version': '13',
        ...(offered.length > 0 ? { 'sec-websocket-protocol': offered.join(', ') } : {}),
        accept: '*/*',
        'accept-language': '*',
        'sec-fetch-mode': 'websocket',
        'user-agent': 'node',
        pragma: 'no-cache',
        'cache-control': 'no-cache',
        'accept-encoding': 'br, gzip, deflate',
      },
    });
    request.on('error', fail);
    request.on('response', (response) => {
      response.destroy();
      fail(eproto(`the server answered the upgrade with ${response.statusCode}${response.statusMessage ? ` ${response.statusMessage}` : ''}`));
    });
    request.on('upgrade', (response, socket, head) => {
      socket.on('error', () => {});
      const refusal = refused(response.headers);
      if (refusal) {
        socket.destroy();
        fail(eproto(refusal));
        return;
      }
      resolve(connected(socket, head, url.href, response.headers['sec-websocket-protocol'] ?? ''));
    });
    request.end();
  });
}
