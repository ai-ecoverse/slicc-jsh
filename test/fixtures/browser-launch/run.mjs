import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, test } from 'node:test';

const fail = process.env.JSH_LAUNCH_FAIL;
if (fail === 'launch') {
  const readFile = fs.promises.readFile;
  fs.promises.readFile = (path, ...rest) =>
    String(path).endsWith('DevToolsActivePort') ? Promise.reject(new Error('injected: DevToolsActivePort unreadable')) : readFile(path, ...rest);
  syncBuiltinESMExports();
}
const { launch } = await import('../../browser/chrome.mjs');

let chrome;

before(async () => {
  chrome = await launch();
}, { timeout: 120_000 });

after(() => chrome?.close());

test('the browser endpoint is the launched browser', async () => {
  const ws = new WebSocket(chrome.browser);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`no WebSocket at ${chrome.browser}`));
  });
  const answer = new Promise((resolve) => {
    ws.onmessage = ({ data }) => resolve(JSON.parse(data));
  });
  ws.send(JSON.stringify({ id: 1, method: 'SystemInfo.getProcessInfo' }));
  const { result } = await answer;
  ws.close();
  assert.ok(result.processInfo.some(({ type, id }) => type === 'browser' && id === chrome.pid), JSON.stringify(result));
  if (fail === 'test') throw new Error('injected: the browser test fails');
});
