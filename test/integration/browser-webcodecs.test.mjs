import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { launch } from '../browser/chrome.mjs';
import { booted, installJsh, packJsh } from '../browser/kernel.mjs';

const pack = mkdtempSync(join(tmpdir(), 'jsh-webcodecs-pack-'));
let chrome;
let tgz;

before(async () => {
  tgz = packJsh(pack);
  chrome = await launch({ pack: `${pack}/` });
}, { timeout: 900_000 });

after(async () => {
  await chrome?.close();
  rmSync(pack, { recursive: true, force: true });
});

const PROGRAM = `const mode = process.argv[2];
const [width, height, FRAMES] = [1280, 720, 40];
const error = (err) => { throw err; };
const video = { codec: 'vp8', width, height };
const audio = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 };
const frame = (i) => {
  const data = new Uint8Array((width * height * 3) / 2);
  for (let n = 0, x = i + 1; n < data.length; n++) data[n] = x = (x * 75 + 74) % 65537;
  return new VideoFrame(data, { format: 'I420', codedWidth: width, codedHeight: height, timestamp: i * 33333 });
};
const encodeVideo = (encoder) => {
  encoder.configure(video);
  for (let i = 0; i < FRAMES; i++) {
    const f = frame(i);
    encoder.encode(f, { keyFrame: i === 0 });
    f.close();
  }
};
const encodeAudio = (encoder, frames) => {
  encoder.configure(audio);
  encoder.encode(new AudioData({
    format: 'f32', sampleRate: 48000, numberOfChannels: 1, numberOfFrames: frames, timestamp: 0,
    data: new Float32Array(frames).map((_, i) => Math.sin(i / 10)),
  }));
};
const held = async (promise) => {
  const hold = setInterval(() => {}, 1000);
  await promise;
  clearInterval(hold);
};
const SIDE = 3000;
const noise = () => {
  const canvas = new OffscreenCanvas(SIDE, SIDE);
  const context = canvas.getContext('2d');
  const image = context.createImageData(SIDE, SIDE);
  const pixels = new Uint32Array(image.data.buffer);
  for (let n = 0, x = 1; n < pixels.length; n++) pixels[n] = (x = (x * 48271) % 2147483647) | 0xff000000;
  context.putImageData(image, 0, 0);
  return canvas;
};
const modes = {
  async encode() {
    let chunks = 0;
    const encoder = new VideoEncoder({ output: () => chunks++, error });
    encodeVideo(encoder);
    await encoder.flush();
    console.log('chunks', chunks === FRAMES);
  },
  async output() {
    let chunks = 0;
    await new Promise((resolve) => {
      encodeVideo(new VideoEncoder({ output: () => ++chunks === FRAMES && resolve(), error }));
    });
    console.log('chunks', chunks);
  },
  async dequeue() {
    const encoder = new VideoEncoder({ output() {}, error });
    encodeVideo(encoder);
    while (encoder.encodeQueueSize > 0) await new Promise((resolve) => encoder.addEventListener('dequeue', resolve, { once: true }));
    encoder.close();
    console.log('queue empty');
  },
  async decode() {
    const chunks = [];
    const encoder = new VideoEncoder({ output: (chunk) => chunks.push(chunk), error });
    encodeVideo(encoder);
    await held(encoder.flush());
    let frames = 0;
    await new Promise((resolve) => {
      const decoder = new VideoDecoder({ output: (f) => { f.close(); if (++frames === FRAMES) resolve(); }, error });
      decoder.configure({ codec: 'vp8' });
      for (const chunk of chunks) decoder.decode(chunk);
    });
    console.log('frames', frames);
  },
  async audio() {
    const chunks = [];
    const encoder = new AudioEncoder({ output: (chunk) => chunks.push(chunk), error });
    encodeAudio(encoder, 48000 * 20);
    await encoder.flush();
    let samples = 0;
    const decoder = new AudioDecoder({ output: (data) => { samples += data.numberOfFrames; data.close(); }, error });
    decoder.configure(audio);
    for (const chunk of chunks) decoder.decode(chunk);
    await decoder.flush();
    console.log('seconds', Math.round(samples / 48000));
  },
  async failure() {
    const err = await new Promise((resolve) => {
      const decoder = new VideoDecoder({ output: (f) => f.close(), error: resolve });
      decoder.configure({ codec: 'vp8' });
      decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data: new Uint8Array([0xf0, 255, 255, 0x9d, 1, 0x2a, 64, 0, 64, 0]) }));
    });
    console.log('failed', err instanceof DOMException);
  },
  async image() {
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    const decoder = new ImageDecoder({ data: png, type: 'image/png' });
    await decoder.tracks.ready;
    await decoder.completed;
    const { image } = await decoder.decode();
    const bytes = new Uint8Array(image.allocationSize());
    await image.copyTo(bytes);
    console.log(image.codedWidth, bytes.length);
  },
  async blob() {
    for (const type of ['image/png', 'image/jpeg', 'image/webp']) {
      const blob = await noise().convertToBlob({ type });
      console.log(blob.type, blob.size > SIDE * SIDE / 2);
    }
  },
  async bitmap() {
    const blob = noise().convertToBlob();
    await held(blob);
    const bitmap = await createImageBitmap(await blob);
    console.log(bitmap.width, bitmap.height);
  },
  async badBitmap() {
    const err = await createImageBitmap(new Blob([new Uint8Array(SIDE * SIDE)])).catch((e) => e);
    console.log(err.name);
  },
  async abandoned() {
    encodeAudio(new AudioEncoder({ output() {}, error }), 100);
    new VideoDecoder({ output() {}, error }).configure({ codec: 'vp8' });
    console.log('left');
  },
};
await modes[mode]();
`;

const OUTPUT = {
  encode: 'chunks true\n',
  output: 'chunks 40\n',
  dequeue: 'queue empty\n',
  decode: 'frames 40\n',
  audio: 'seconds 20\n',
  failure: 'failed true\n',
  image: '1 4\n',
  blob: 'image/png true\nimage/jpeg true\nimage/webp true\n',
  bitmap: '3000 3000\n',
  badBitmap: 'InvalidStateError\n',
  abandoned: 'left\n',
};

test('a WebCodecs or image job in flight keeps a kernel program alive', { timeout: 900_000 }, async (t) => {
  const k = await booted(chrome, t, { cdp: false });
  await installJsh(k, chrome, tgz);
  await k.write('/home/t/codec.mjs', PROGRAM);
  await k.write('/home/t/codec.jsh', PROGRAM);

  for (const [command, file] of [['node', '/home/t/codec.mjs'], ['jsh', '/home/t/codec.jsh']]) {
    for (const [mode, stdout] of Object.entries(OUTPUT)) {
      await t.test(`${command} ${file.split('/').pop()}: ${mode}`, async () => {
        const r = await k.run(['timeout', '60', command, file, mode]);
        assert.deepEqual(r, { status: 0, stdout, stderr: '' });
      });
    }
  }

  assert.deepEqual(k.page.errors, []);
});
