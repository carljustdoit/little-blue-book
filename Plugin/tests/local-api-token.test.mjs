import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN = 'fixture-token-abcdef0123456789';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beav-local-api-token-test-'));
const fakeHome = path.join(tmpRoot, 'home');
const storeDir = path.join(fakeHome, 'Library/Application Support/Beav Personal Test');
fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(path.join(storeDir, 'local-api-token'), `${TOKEN}\n`);

// --- 1. Native host protocol: framed JSON-RPC getLocalApiToken ---
const hostPath = fileURLToPath(new URL('../native-host/host.mjs', import.meta.url));
const host = spawn(process.execPath, [hostPath], {
  env: {
    ...process.env,
    HOME: fakeHome,
    REDBOX_BROWSER_CONTROL_SOCKET: path.join(tmpRoot, 'agent.sock'),
    REDBOX_BROWSER_CONTROL_ENDPOINT_STATE: path.join(tmpRoot, 'endpoint.json'),
    BEAV_LOCAL_API_TOKEN: '',
    BEAV_LOCAL_API_TOKEN_PATH: '',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
try {
  const reply = await new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error('native host reply timed out')), 8_000);
    host.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (buffer.length < 4 + length) return;
      clearTimeout(timer);
      resolve(JSON.parse(buffer.subarray(4, 4 + length).toString('utf8')));
    });
    host.on('error', reject);
    const payload = Buffer.from(JSON.stringify({
      jsonrpc: '2.0', id: 'test:1', method: 'getLocalApiToken', params: {},
    }), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    host.stdin.write(Buffer.concat([header, payload]));
  });
  assert.equal(reply.id, 'test:1');
  assert.equal(reply.result?.token, TOKEN, 'native host must return the store token file contents');
} finally {
  host.kill('SIGKILL');
}

// --- 2. Extension transport: getLocalApiToken caches and connects once ---
let connectCount = 0;
const messageListeners = [];
const fakePort = {
  onMessage: { addListener: (fn) => messageListeners.push(fn) },
  onDisconnect: { addListener: () => {} },
  postMessage: (message) => {
    setTimeout(() => {
      for (const fn of messageListeners) {
        fn({ jsonrpc: '2.0', id: message.id, result: { token: TOKEN } });
      }
    }, 0);
  },
  disconnect: () => {},
};
globalThis.chrome = {
  runtime: {
    connectNative: () => { connectCount += 1; return fakePort; },
    lastError: null,
  },
  storage: { local: { get: async () => ({}), set: async () => {} } },
  alarms: { get: async () => null, create: async () => {}, clear: async () => true },
};
const { getLocalApiToken } = await import('../src/background/nativeTransport.js');
const first = await getLocalApiToken();
assert.equal(first, TOKEN);
const second = await getLocalApiToken();
assert.equal(second, TOKEN);
assert.equal(connectCount, 1, 'token must be fetched once and cached');

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log('Local API token flow passed');
