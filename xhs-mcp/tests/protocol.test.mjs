import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaolanshu-xhs-mcp-test-'));
const child = spawn(process.execPath, [serverPath], {
  env: {
    ...process.env,
    XIAOLANSHU_XHS_MCP_PROFILE: path.join(tmpRoot, 'profile'),
    XIAOLANSHU_XHS_MCP_HEADLESS: '1',
    XIAOLANSHU_XHS_MCP_BACKEND: 'browser',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));

const pending = new Map();
const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id && pending.has(message.id)) {
    const { resolve } = pending.get(message.id);
    pending.delete(message.id);
    resolve(message);
  }
});
let nextId = 1;
function call(method, params = {}) {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 120_000);
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
function notify(method, params = {}) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

try {
  const init = await call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke-test', version: '0.0.1' },
  });
  assert.equal(init.result.serverInfo.name, 'xiaolanshu-xhs-mcp');
  notify('notifications/initialized');

  const list = await call('tools/list');
  const names = list.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'xhs_collect_blogger',
    'xhs_collect_keyword',
    'xhs_explore_hot',
    'xhs_get_note',
    'xhs_hot',
    'xhs_save_notes',
    'xhs_search',
    'xhs_status',
  ]);
  console.log('tools/list ok:', names.join(', '));

  const status = await call('tools/call', { name: 'xhs_status', arguments: {} });
  assert.equal(status.result.isError, false, JSON.stringify(status.result).slice(0, 500));
  const statusBody = JSON.parse(status.result.content[0].text);
  assert.equal(statusBody.browser?.running, true);
  console.log('xhs_status ok:', JSON.stringify({
    loginLikely: statusBody.browser?.loginLikely,
    looksLikeLogin: statusBody.browser?.looksLikeLogin,
    url: statusBody.browser?.currentUrl,
  }));

  const search = await call('tools/call', {
    name: 'xhs_search',
    arguments: { keyword: '测试', limit: 2 },
  });
  // Logged-out test profile: search must fail loud with QR guidance
  // instead of returning misleading empty results.
  assert.equal(search.result.isError, true, JSON.stringify(search.result).slice(0, 500));
  assert.match(search.result.content[0].text, /Not logged in/, search.result.content[0].text);
  console.log('xhs_search logged-out guard ok: clear Not logged in error, browser left open');
} finally {
  child.kill('SIGKILL');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
console.log('XHS MCP protocol smoke passed');
