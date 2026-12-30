import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaolanshu-xhs-mcp-backend-test-'));
const fakeHome = path.join(tmpRoot, 'home');
const cookieDir = path.join(fakeHome, '.xiaohongshu-cli');
fs.mkdirSync(cookieDir, { recursive: true });
fs.writeFileSync(
  path.join(cookieDir, 'cookies.json'),
  JSON.stringify({ a1: 'fake-a1', web_session: 'fake-session', saved_at: Date.now() / 1000 }),
);
const stubLog = path.join(tmpRoot, 'stub-calls.log');
const stubPath = path.join(tmpRoot, 'xhs-stub.mjs');
fs.writeFileSync(stubPath, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.XHS_STUB_LOG, JSON.stringify(args) + '\\n');
const sub = args.find((a) => ['search','read','comments','hot','user-posts','status'].includes(a));
const envelope = (data) => console.log(JSON.stringify({ ok: true, schema_version: '1', data }));
const item = { id: 'note1', xsec_token: 'tok1', note_card: { title: 'T1', display_title: 'T1', type: 'image', user: { nickname: 'A', user_id: 'u1' }, interact_info: { liked_count: '1.2万', collected_count: '300', comment_count: '45' } } };
if (sub === 'search' || sub === 'hot') envelope({ items: [item], has_more: false });
else if (sub === 'read') envelope({ items: [{ note_card: { title: 'T1', desc: 'body #话题', type: 'image', user: { nickname: 'A', user_id: 'u1', avatar: '' }, image_list: [{ urlDefault: 'https://img.example/1.jpg' }], tag_list: [{ name: '话题' }], interact_info: { liked_count: '1.2万', collected_count: '300', comment_count: '45', share_count: '9' } } }] });
else if (sub === 'comments') envelope({ comments: [{ id: 'c1', content: '求平替', like_count: 12, sub_comment_count: 2, create_time: 1798660000, user_info: { nickname: 'B', user_id: 'u2' } }], has_more: false, cursor: '' });
else if (sub === 'user-posts') envelope({ notes: [{ note_id: 'note1', display_title: 'T1', type: 'image', interact_info: { liked_count: '1.2万' } }], has_more: false, cursor: '' });
else if (sub === 'status') envelope({ authenticated: true, user: { nickname: 'Me', user_id: 'me1' } });
else { console.log(JSON.stringify({ ok: false, schema_version: '1', error: { code: 'api_error', message: 'unknown stub subcommand ' + sub } })); process.exit(1); }
`);
fs.chmodSync(stubPath, 0o755);

const child = spawn(process.execPath, [serverPath], {
  env: {
    ...process.env,
    HOME: fakeHome,
    XIAOLANSHU_XHS_MCP_CLI: stubPath,
    XIAOLANSHU_XHS_MCP_BACKEND: 'api',
    XHS_STUB_LOG: stubLog,
    XIAOLANSHU_XHS_MCP_MIN_INTERVAL_MS: '1',
    XIAOLANSHU_XHS_MCP_MAX_INTERVAL_MS: '2',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));
const pending = new Map();
readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
});
let nextId = 1;
function call(method, params = {}) {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 60_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
async function tool(name, args = {}) {
  const response = await call('tools/call', { name, arguments: args });
  assert.equal(response.result.isError, false, `${name}: ${JSON.stringify(response.result).slice(0, 600)}`);
  return JSON.parse(response.result.content[0].text);
}

try {
  await call('initialize', {});
  const status = await tool('xhs_status');
  assert.equal(status.backend.authenticated, true);
  assert.equal(status.backend.cookiesFresh, true);
  console.log('status ok:', status.backend.user?.nickname);

  const search = await tool('xhs_search', { keyword: '防晒衣', limit: 5, sort: 'popular' });
  assert.equal(search.source, 'backend-api');
  assert.equal(search.notes[0].likes, 12000);
  assert.equal(search.notes[0].collects, 300);
  console.log('search ok:', search.notes[0].title, search.notes[0].likes);

  const hot = await tool('xhs_hot', { category: 'cosmetics', limit: 5 });
  assert.equal(hot.notes[0].noteId, 'note1');
  console.log('hot ok');

  const collected = await tool('xhs_collect_keyword', { keyword: '防晒衣', limit: 1, includeComments: true });
  assert.equal(collected.collected, 1);
  assert.equal(collected.notes[0].note.title, 'T1');
  assert.equal(collected.notes[0].note.stats.likes, 12000);
  assert.equal(collected.notes[0].comments[0].text, '求平替');
  assert.equal(collected.notes[0].comments[0].author, 'B');
  console.log('collect ok:', collected.notes[0].note.tags.join('/'));

  const blogger = await tool('xhs_collect_blogger', { profileUrl: 'https://www.xiaohongshu.com/user/profile/u1', limit: 1 });
  assert.equal(blogger.collected, 1);
  console.log('blogger ok');

  const calls = fs.readFileSync(stubLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(calls.length >= 5, `expected stub calls, got ${calls.length}`);
  for (const args of calls) {
    assert.equal(args[0], '--cookie-source');
    assert.equal(args[1], 'xiaolanshu-none', `extraction must stay disabled: ${args.join(' ')}`);
    assert.ok(args.includes('--json'));
  }
  const subs = calls.map((a) => a.find((x) => ['search', 'read', 'comments', 'hot', 'user-posts', 'status'].includes(x)));
  assert.ok(!subs.some((s) => ['like', 'favorite', 'comment', 'post', 'delete', 'follow'].includes(s)), 'no write commands allowed');
  console.log(`stub calls ok: ${calls.length} calls, all --cookie-source xiaolanshu-none, read-only subcommands only`);
} finally {
  child.kill('SIGKILL');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
console.log('XHS MCP backend tests passed');
