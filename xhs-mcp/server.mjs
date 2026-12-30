#!/usr/bin/env node
// Beav XHS MCP — standalone, read-only Xiaohongshu collection MCP server.
// Personal fork addition (non-commercial use only, see ../LICENSE).
//
// Ports the collection logic from Plugin/src/background.js
// (extractXhsVisibleNoteLinksPayload / extractXhsNotePayload /
// extractXhsCommentsPayload / scrollXhsSearchTab) and Plugin/src/xhsBridge.js
// (XHR/fetch response capture) to a zero-dependency Node >=22 server driving
// an isolated Chrome profile over CDP with the built-in WebSocket client.
//
// Tools are read-only: no liking, commenting or posting. Collection is
// throttled (default 1.5-3.5s random between notes, like the extension).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const SERVER_NAME = 'beav-xhs-mcp';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_MIN_INTERVAL_MS = Number(process.env.BEAV_XHS_MCP_MIN_INTERVAL_MS || 1500);
const DEFAULT_MAX_INTERVAL_MS = Number(process.env.BEAV_XHS_MCP_MAX_INTERVAL_MS || 3500);
const MAX_COLLECT_LIMIT = 50;

function log(...args) {
  console.error(`[${SERVER_NAME}]`, ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomIntervalMs() {
  const lo = Math.min(DEFAULT_MIN_INTERVAL_MS, DEFAULT_MAX_INTERVAL_MS);
  const hi = Math.max(DEFAULT_MIN_INTERVAL_MS, DEFAULT_MAX_INTERVAL_MS);
  return lo + Math.random() * (hi - lo);
}

function defaultProfileDir() {
  if (process.env.BEAV_XHS_MCP_PROFILE) return process.env.BEAV_XHS_MCP_PROFILE;
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library/Application Support/Beav XHS MCP/profile');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Beav XHS MCP', 'profile');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Beav XHS MCP', 'profile');
}

function findBrowserExecutable() {
  const fromEnv = process.env.BEAV_XHS_MCP_CHROME;
  if (fromEnv) return fromEnv;
  const candidates = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      ]
    : process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return candidates[0];
}

// ---------------------------------------------------------------------------
// Local API token (same candidates as Plugin/native-host/host.mjs)
// ---------------------------------------------------------------------------

function localApiTokenCandidates() {
  const candidates = [];
  if (process.env.BEAV_LOCAL_API_TOKEN_PATH) candidates.push(process.env.BEAV_LOCAL_API_TOKEN_PATH);
  const fileName = 'local-api-token';
  if (process.platform === 'darwin') {
    for (const dir of ['Beav Personal Test', 'Beav', 'RedBox', 'com.carl.beav-personal-test', 'com.redconvert.beav']) {
      candidates.push(path.join(os.homedir(), 'Library/Application Support', dir, fileName));
    }
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    for (const dir of ['Beav Personal Test', 'Beav', 'RedBox']) candidates.push(path.join(appData, dir, fileName));
  } else {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    for (const dir of ['Beav Personal Test', 'Beav', 'RedBox']) candidates.push(path.join(configHome, dir, fileName));
  }
  return candidates;
}

function readLocalApiToken() {
  const envToken = String(process.env.BEAV_LOCAL_API_TOKEN || '').trim();
  if (envToken.length >= 16) return envToken;
  for (const candidate of localApiTokenCandidates()) {
    try {
      const token = fs.readFileSync(candidate, 'utf8').trim();
      if (token.length >= 16) return token;
    } catch {}
  }
  return null;
}

// ---------------------------------------------------------------------------
// Injected extraction scripts (ported from the Beav extension collectors).
// Keep these free of backticks/${} so they can live in template literals.
// ---------------------------------------------------------------------------

const BRIDGE_SOURCE = `
(() => {
  const RESPONSE_STORE = '__BEAV_XHS_MCP_RESPONSES__';
  window[RESPONSE_STORE] = Array.isArray(window[RESPONSE_STORE]) ? window[RESPONSE_STORE] : [];
  function shouldCapture(url) {
    try {
      const parsed = new URL(String(url || ''), location.href);
      return /(^|\\.)xiaohongshu\\.com$/i.test(parsed.hostname) || /(^|\\.)rednote\\.com$/i.test(parsed.hostname);
    } catch { return false; }
  }
  function parseJsonSafely(text) {
    const raw = String(text || '').trim();
    if (!raw || !/^[\\[{]/.test(raw)) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  function remember(record) {
    if (!record || !record.url || !record.result) return;
    const store = window[RESPONSE_STORE];
    store.push({ url: String(record.url), method: String(record.method || 'GET').toUpperCase(), body: record.body || null, result: record.result, capturedAt: Date.now() });
    while (store.length > 120) store.shift();
  }
  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.toString();
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = async function beavXhsMcpFetch(input, init) {
      const response = await nativeFetch.apply(this, arguments);
      const url = requestUrl(input);
      if (!shouldCapture(url)) return response;
      try {
        const clone = response.clone();
        const result = parseJsonSafely(await clone.text());
        if (result) remember({ url: response.url || url, method: (init && init.method) || 'GET', body: typeof (init && init.body) === 'string' ? parseJsonSafely(init.body) : null, result });
      } catch {}
      return response;
    };
  }
  if (window.XMLHttpRequest && XMLHttpRequest.prototype) {
    const nativeOpen = XMLHttpRequest.prototype.open;
    const nativeSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function beavXhsMcpOpen(method, url) {
      this.__beavXhsMcpMethod = method || 'GET';
      this.__beavXhsMcpUrl = url || '';
      return nativeOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function beavXhsMcpSend(body) {
      this.addEventListener('loadend', () => {
        const url = this.responseURL || this.__beavXhsMcpUrl || '';
        if (!shouldCapture(url)) return;
        try {
          const result = parseJsonSafely(this.responseText);
          if (result) remember({ url, method: this.__beavXhsMcpMethod || 'GET', body: typeof body === 'string' ? parseJsonSafely(body) : null, result });
        } catch {}
      });
      return nativeSend.apply(this, arguments);
    };
  }
})();`;

const EXTRACT_LINKS_SOURCE = `
(() => {
  function normalizeText(value) { return String(value || '').replace(/\\s+/g, ' ').trim(); }
  function toAbsoluteUrl(value) {
    const raw = normalizeText(value);
    if (!raw) return '';
    try { return new URL(raw, location.href).toString(); } catch { return raw; }
  }
  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 24 && rect.height > 24;
  }
  function normalizeNoteUrl(value) {
    const url = toAbsoluteUrl(value);
    if (!/^https?:\\/\\//i.test(url)) return '';
    try {
      const parsed = new URL(url);
      if (!/xiaohongshu\\.com|rednote\\.com/i.test(parsed.hostname)) return '';
      const match = parsed.pathname.match(/\\/(?:explore|discovery\\/item)\\/([A-Za-z0-9]+)/);
      if (!match || !match[1]) return '';
      return 'https://www.xiaohongshu.com/explore/' + match[1];
    } catch { return ''; }
  }
  const seen = new Set();
  const links = [];
  Array.from(document.querySelectorAll('a[href]')).forEach((anchor) => {
    if (!isVisible(anchor)) return;
    const url = normalizeNoteUrl(anchor.getAttribute('href') || anchor.href || '');
    if (!url || seen.has(url)) return;
    seen.add(url);
    const title = normalizeText(
      (anchor.querySelector('.title') && anchor.querySelector('.title').textContent) ||
      (anchor.querySelector('[class*="title"]') && anchor.querySelector('[class*="title"]').textContent) ||
      (anchor.querySelector('img') && anchor.querySelector('img').getAttribute('alt')) ||
      anchor.textContent || url);
    links.push({ url, title });
  });
  return { title: normalizeText(document.title), source: location.href, urls: links.map((i) => i.url), links };
})()`;

const EXTRACT_NOTE_SOURCE = `
(() => {
  function parseCountText(value) {
    if (!value) return 0;
    const cleaned = String(value).trim().replace(/[\\s,]/g, '').replace(/[^0-9.\\u4e00-\\u9fa5]/g, '');
    if (!cleaned) return 0;
    if (cleaned.includes('\\u4ebf')) { const n = parseFloat(cleaned.replace('\\u4ebf', '')); return isNaN(n) ? 0 : Math.round(n * 100000000); }
    if (cleaned.includes('\\u4e07')) { const n = parseFloat(cleaned.replace('\\u4e07', '')); return isNaN(n) ? 0 : Math.round(n * 10000); }
    const n = parseFloat(cleaned);
    return isNaN(n) ? 0 : Math.round(n);
  }
  function getInitialState() {
    const scripts = document.querySelectorAll('script');
    for (const script of scripts) {
      const text = script.textContent || '';
      if (!text.includes('window.__INITIAL_STATE__=')) continue;
      try {
        const jsonText = text.replace('window.__INITIAL_STATE__=', '').replace(/undefined/g, 'null').replace(/;$/, '');
        return JSON.parse(jsonText);
      } catch { return null; }
    }
    return null;
  }
  const pathId = location.pathname.split('/').filter(Boolean).pop() || '';
  const detailMap = (getInitialState() || {}).note?.noteDetailMap || {};
  let stateNote = null;
  if (pathId && detailMap[pathId]) stateNote = detailMap[pathId].note || detailMap[pathId];
  if (!stateNote) {
    const keys = Object.keys(detailMap);
    const hit = keys.find((k) => k.includes(pathId) || pathId.includes(k));
    if (hit) stateNote = detailMap[hit].note || detailMap[hit];
    else if (keys.length === 1) stateNote = detailMap[keys[0]].note || detailMap[keys[0]];
  }
  const root = document.querySelector('#noteContainer') || document.body;
  const textOf = (sel) => { const el = root.querySelector(sel) || document.querySelector(sel); return el ? (el.textContent || '').trim() : ''; };
  const title = String(stateNote?.title || textOf('#detail-title') || document.title || '').trim();
  let text = String(stateNote?.desc || textOf('#detail-desc .note-text') || textOf('.note-content .note-text') || '').trim();
  if (!text) {
    const meta = document.querySelector('meta[property="og:description"]') || document.querySelector('meta[name="description"]');
    text = meta ? (meta.getAttribute('content') || '') : '';
  }
  const authorEl = root.querySelector('.author .name, .author-name, [class*="author"] .name, a[href*="/user/profile/"]');
  const author = String(stateNote?.user?.nickname || (authorEl ? authorEl.textContent : '') || '').trim();
  const authorId = String(stateNote?.user?.userId || stateNote?.user?.id || '').trim();
  const profileAnchor = root.querySelector('a[href*="/user/profile/"]');
  const authorProfileUrl = profileAnchor ? new URL(profileAnchor.getAttribute('href') || '', location.href).toString() : '';
  const images = [];
  const seenImg = new Set();
  const pushImg = (u) => { const s = String(u || '').trim(); if (s && !seenImg.has(s)) { seenImg.add(s); images.push(s); } };
  (Array.isArray(stateNote?.imageList) ? stateNote.imageList : []).forEach((img) => pushImg(img.urlDefault || img.urlPre || img.url || img.infoList?.[0]?.url));
  if (images.length === 0) {
    root.querySelectorAll('img').forEach((img) => { const src = img.getAttribute('src') || img.getAttribute('data-src') || ''; if (/xhscdn|rednotecdn/i.test(src)) pushImg(new URL(src, location.href).toString()); });
  }
  let videoUrl = '';
  const streams = stateNote?.video?.media?.stream || {};
  for (const key of ['h264', 'h265']) {
    const list = Array.isArray(streams[key]) ? streams[key] : [];
    if (list[0] && list[0].masterUrl) { videoUrl = list[0].masterUrl; break; }
  }
  if (!videoUrl) videoUrl = String(stateNote?.video?.media?.masterUrl || stateNote?.video?.url || '');
  const noteType = stateNote?.type === 'video' || videoUrl ? 'video' : 'image';
  const likeEl = Array.from(document.querySelectorAll('.like-wrapper .count, [class*="like-wrapper"] .count')).find((el) => !el.closest('.comments-el'));
  const collectEl = Array.from(document.querySelectorAll('.collect-wrapper .count, [class*="collect-wrapper"] .count')).find((el) => !el.closest('.comments-el'));
  const interact = stateNote?.interactInfo || {};
  const tags = new Set();
  (Array.isArray(stateNote?.tagList) ? stateNote.tagList : []).forEach((t) => { if (t && t.name) tags.add(String(t.name)); });
  String(text).split('#').slice(1).forEach((token) => {
    const tag = token.split(/[\\s\\n,，.。！!？?]+/)[0].replace(/^[#\\s]+|[#\\s]+$/g, '').trim();
    if (tag) tags.add(tag);
  });
  const publishedMs = Number(stateNote?.time || stateNote?.lastUpdateTime || 0);
  return {
    noteId: String(stateNote?.noteId || stateNote?.id || pathId || '').trim(),
    noteType,
    title,
    text,
    author,
    authorId,
    authorProfileUrl,
    tags: Array.from(tags),
    images: images.slice(0, 9),
    coverUrl: images[0] || '',
    videoUrl: noteType === 'video' ? videoUrl : '',
    stats: {
      likes: parseCountText(likeEl && likeEl.innerText) || Number(interact.likedCount || 0),
      collects: parseCountText(collectEl && collectEl.innerText) || Number(interact.collectedCount || 0),
      comments: Number(interact.commentCount || 0) || null,
    },
    publishedAt: publishedMs > 0 ? new Date(publishedMs).toISOString() : '',
    source: location.href,
  };
})()`;

const EXTRACT_COMMENTS_SOURCE = `
(() => {
  const items = [];
  const seen = new Set();
  function addComment(c, parentId) {
    const id = String(c.id || c.commentId || '');
    const text = String(typeof c.content === 'string' ? c.content : (c.content && c.content.text) || c.text || '').trim();
    if (!text) return;
    const key = id || (String(c.user?.nickname || '') + ':' + text);
    if (seen.has(key)) return;
    seen.add(key);
    const createdMs = Number(c.create_time || c.createdAt || 0);
    items.push({
      id,
      parentId: parentId || '',
      author: String(c.user?.nickname || c.author || '').trim(),
      authorId: String(c.user?.userId || c.user?.id || '').trim(),
      text,
      likes: Number(c.like_count ?? c.likedCount ?? c.likes ?? 0) || 0,
      replies: Number(c.sub_comment_count ?? c.replies ?? 0) || 0,
      createdAt: createdMs > 0 ? new Date(createdMs).toISOString() : String(c.createdAt || ''),
    });
  }
  function walk(list, parentId) {
    (Array.isArray(list) ? list : []).forEach((c) => {
      if (!c || typeof c !== 'object') return;
      addComment(c, parentId);
      walk(c.sub_comments || c.subComments || c.replies, c.id || '');
    });
  }
  const store = Array.isArray(window.__BEAV_XHS_MCP_RESPONSES__) ? window.__BEAV_XHS_MCP_RESPONSES__ : [];
  for (const record of store) {
    if (!/comment/i.test(String(record.url || ''))) continue;
    const data = record.result && record.result.data;
    walk((data && (data.comments || data.items)) || [], '');
  }
  let source = items.length > 0 ? 'captured-api' : 'dom';
  if (items.length === 0) {
    const nodes = Array.from(document.querySelectorAll('.comment-item, [class*="comment-item"]'));
    nodes.slice(0, 100).forEach((node) => {
      const authorEl = node.querySelector('.name, .author, [class*="author"]');
      const textEl = node.querySelector('.content, .note-text, [class*="content"]');
      const likeEl = node.querySelector('.like-wrapper .count, [class*="like"] .count');
      const text = textEl ? (textEl.textContent || '').trim() : '';
      if (!text) return;
      items.push({
        id: '', parentId: '',
        author: authorEl ? (authorEl.textContent || '').trim() : '',
        authorId: '',
        text,
        likes: likeEl ? (parseInt(String(likeEl.textContent || '').replace(/[^0-9]/g, ''), 10) || 0) : 0,
        replies: 0,
        createdAt: '',
      });
    });
  }
  return { items, source, capturedCount: store.length };
})()`;

const PAGE_STATE_SOURCE = `
(() => {
  const state = window.__INITIAL_STATE__ || null;
  const hasNoteState = Boolean(state && state.note && state.note.noteDetailMap && Object.keys(state.note.noteDetailMap).length > 0);
  const bodyText = (document.body && document.body.innerText || '').slice(0, 3000);
  return {
    url: location.href,
    title: document.title,
    hasNoteState,
    looksLikeLogin: /\\/login/.test(location.pathname) || (/\\u767b\\u5f55/.test(bodyText) && !hasNoteState),
  };
})()`;

// ---------------------------------------------------------------------------
// Minimal CDP client over the built-in WebSocket
// ---------------------------------------------------------------------------

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (error) => reject(new Error('CDP websocket error'));
      this.ws.onmessage = (event) => this.handleMessage(event.data);
      this.ws.onclose = () => {
        for (const [, pending] of this.pending) pending.reject(new Error('CDP connection closed'));
        this.pending.clear();
      };
    });
  }

  handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (message.id && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || JSON.stringify(message.error)));
      else pending.resolve(message.result || {});
      return;
    }
    if (message.method) {
      const key = `${message.sessionId || ''}:${message.method}`;
      const waiters = this.eventWaiters.get(key) || [];
      this.eventWaiters.set(key, []);
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(message.params || {});
      }
    }
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId;
    this.nextId += 1;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  waitEvent(method, sessionId = '', timeoutMs = 30_000) {
    const key = `${sessionId || ''}:${method}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiters = this.eventWaiters.get(key) || [];
        this.eventWaiters.set(
          key,
          waiters.filter((w) => w.timer !== timer),
        );
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      const waiter = { resolve, timer };
      const waiters = this.eventWaiters.get(key) || [];
      waiters.push(waiter);
      this.eventWaiters.set(key, waiters);
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
    this.ws = null;
  }
}

class XhsBrowser {
  constructor() {
    this.process = null;
    this.client = null;
    this.sessionId = null;
    this.launchPromise = null;
  }

  async ensure() {
    if (this.client && this.sessionId) return;
    if (!this.launchPromise) {
      this.launchPromise = this.launch().catch((error) => {
        this.launchPromise = null;
        throw error;
      });
    }
    await this.launchPromise;
  }

  async launch() {
    const executable = findBrowserExecutable();
    const profile = defaultProfileDir();
    fs.mkdirSync(profile, { recursive: true });
    const args = [
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1400,900',
    ];
    if (String(process.env.BEAV_XHS_MCP_HEADLESS || '').trim() === '1') {
      args.push('--headless=new');
    }
    args.push('about:blank');
    log(`launching ${executable} (profile: ${profile})`);
    const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.process = child;
    const wsUrl = await new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools endpoint')), 30_000);
      child.stderr.on('data', (chunk) => {
        buffer += chunk.toString();
        const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('exit', (code) => {
        if (this.process === child) {
          this.process = null;
          this.client = null;
          this.sessionId = null;
          this.launchPromise = null;
        }
        clearTimeout(timer);
        reject(new Error(`Browser exited early with code ${code}`));
      });
    });
    const client = new CdpClient(wsUrl);
    await client.connect();
    this.client = client;
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
    const attached = await client.send('Target.attachToTarget', { targetId, flatten: true });
    this.sessionId = attached.sessionId;
    await client.send('Page.enable', {}, this.sessionId);
    await client.send('Runtime.enable', {}, this.sessionId);
    await client.send('Page.addScriptToEvaluateOnNewDocument', { source: BRIDGE_SOURCE }, this.sessionId);
    await this.evaluate(BRIDGE_SOURCE).catch(() => {});
    log('browser ready');
  }

  async evaluate(expression) {
    await this.ensure();
    const result = await this.client.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      this.sessionId,
    );
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed';
      throw new Error(`Page evaluation failed: ${String(detail).slice(0, 500)}`);
    }
    return result.result ? result.result.value : undefined;
  }

  async navigate(url, settleMs = 1800) {
    await this.ensure();
    const loaded = this.client.waitEvent('Page.loadEventFired', this.sessionId, 30_000).catch(() => null);
    await this.client.send('Page.navigate', { url }, this.sessionId);
    await loaded;
    await sleep(settleMs);
    await this.evaluate(BRIDGE_SOURCE).catch(() => {});
  }

  async scrollPage(rounds) {
    const clamped = Math.max(1, Math.min(12, Math.round(rounds || 4)));
    await this.evaluate(
      `(async () => { for (let i = 0; i < ${clamped}; i += 1) { window.scrollTo(0, document.documentElement.scrollHeight); await new Promise((r) => setTimeout(r, 900)); } })()`,
    );
  }

  async scrollComments(rounds) {
    const clamped = Math.max(1, Math.min(8, Math.round(rounds || 3)));
    await this.evaluate(
      `(async () => {
        const candidates = [document.querySelector('.comments-el'), document.querySelector('[class*="comments-container"]'), document.querySelector('[class*="comment-list"]')].filter(Boolean);
        const scroller = candidates.find((el) => el.scrollHeight > el.clientHeight + 40) || document.scrollingElement;
        for (let i = 0; i < ${clamped}; i += 1) {
          if (scroller) scroller.scrollTop = scroller.scrollHeight;
          window.scrollTo(0, document.documentElement.scrollHeight);
          await new Promise((r) => setTimeout(r, 800));
        }
      })()`,
    );
  }

  async pageState() {
    return this.evaluate(PAGE_STATE_SOURCE);
  }
}

const browser = new XhsBrowser();

function clampLimit(value, fallback = 20) {
  const n = Math.round(Number(value || fallback));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, MAX_COLLECT_LIMIT);
}

// ---------------------------------------------------------------------------
// Beav knowledge API save (optional): same V2 payload shape as the extension
// ---------------------------------------------------------------------------

function toBeavV2Payload(note, comments = []) {
  const noteId = String(note.noteId || '').trim();
  return {
    source: {
      sourceLink: note.source || '',
      sourceDomain: 'www.xiaohongshu.com',
      externalId: noteId,
    },
    note: {
      noteId,
      noteType: note.noteType === 'video' ? 'video' : 'image',
      title: note.title || '小红书内容',
      author: {
        userId: note.authorId || undefined,
        nickname: note.author || undefined,
        profileUrl: note.authorProfileUrl || undefined,
      },
      text: note.text || '',
      stats: {
        likes: Number(note.stats?.likes || 0),
        collects: Number(note.stats?.collects || 0),
        comments: Number(note.stats?.comments || comments.length || 0),
      },
      assets: {
        coverUrl: note.coverUrl || (note.images && note.images[0]) || '',
        imageUrls: note.images || [],
        videoUrl: note.videoUrl || undefined,
      },
    },
    comments: {
      total: Number(note.stats?.comments || comments.length || 0) || undefined,
      visibleCount: comments.length,
      items: comments.map((c) => ({
        author: { nickname: c.author || '', userId: c.authorId || undefined },
        text: c.text || '',
        likes: Number(c.likes || 0),
        createdAt: c.createdAt || undefined,
      })),
    },
    options: { dedupeKey: noteId, allowUpdate: true, summarize: false, transcribe: false },
  };
}

async function saveNotesToBeav(entries) {
  const baseUrl = String(process.env.BEAV_API_BASE_URL || 'http://127.0.0.1:31937').replace(/\/$/, '');
  const token = readLocalApiToken();
  const results = [];
  for (const entry of entries) {
    const note = entry.note || entry;
    const comments = entry.comments || [];
    try {
      const response = await fetch(`${baseUrl}/api/knowledge/xhs/v2/entries`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Local-Api-Token': token } : {}),
        },
        body: JSON.stringify(toBeavV2Payload(note, comments)),
        signal: AbortSignal.timeout(20_000),
      });
      const body = await response.json().catch(() => null);
      results.push({
        noteId: note.noteId || '',
        ok: response.ok && body?.success !== false,
        status: response.status,
        error: body?.error || (response.ok ? '' : response.statusText),
      });
    } catch (error) {
      results.push({ noteId: note.noteId || '', ok: false, status: 0, error: error.message });
    }
  }
  return { tokenFound: Boolean(token), results };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

async function fetchNoteDetail(url, { includeComments = true, commentLimit = 50 } = {}) {
  await browser.navigate(url, 2200);
  const note = await browser.evaluate(EXTRACT_NOTE_SOURCE);
  if (!note || !note.noteId) {
    const state = await browser.pageState().catch(() => null);
    throw new Error(
      state?.looksLikeLogin
        ? 'Xiaohongshu login required in the MCP browser profile. Call xhs_status, scan the QR code in the opened window once, then retry.'
        : 'Could not extract note detail from this page (layout changed or not a note page).',
    );
  }
  let comments = [];
  let commentsSource = '';
  if (includeComments) {
    await browser.scrollComments(3);
    const extracted = await browser.evaluate(EXTRACT_COMMENTS_SOURCE).catch(() => null);
    commentsSource = extracted?.source || '';
    comments = (extracted?.items || []).slice(0, clampLimit(commentLimit, 50));
  }
  return { note, comments, commentsSource };
}

async function collectFromLinks(links, { includeComments = false, commentLimit = 50, saveToBeav = false } = {}) {
  const notes = [];
  const errors = [];
  for (let index = 0; index < links.length; index += 1) {
    const link = links[index];
    if (index > 0) await sleep(randomIntervalMs());
    try {
      const detail = await fetchNoteDetail(link.url, { includeComments, commentLimit });
      notes.push(detail);
    } catch (error) {
      errors.push({ url: link.url, error: error.message });
    }
  }
  const result = { notes, errors, collected: notes.length };
  if (saveToBeav && notes.length > 0) {
    result.beavSave = await saveNotesToBeav(notes);
  }
  return result;
}

const TOOLS = [
  {
    name: 'xhs_status',
    description:
      'Check the isolated MCP browser: launches Chrome with the persistent Beav XHS MCP profile if needed and reports whether a Xiaohongshu login appears active. First use: scan the QR code in the opened window to log in once; the session persists in the profile.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'xhs_search',
    description:
      'Search Xiaohongshu by keyword in the logged-in MCP browser and return visible note links (title + URL). Read-only; scrolls the real search page like the Beav extension.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Search keyword' },
        limit: { type: 'number', description: 'Max links to return (1-50, default 20)' },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'xhs_get_note',
    description:
      'Fetch one Xiaohongshu note: title, text, author, tags, like/collect/comment stats, images, video URL, and comments (captured API responses merged with page DOM). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Note URL (xiaohongshu.com/explore/... or rednote.com/...)' },
        includeComments: { type: 'boolean', description: 'Include comments (default true)' },
        commentLimit: { type: 'number', description: 'Max comments (default 50)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'xhs_collect_keyword',
    description:
      'Collect note details for a keyword: search, then visit each note with 1.5-3.5s randomized throttling (same pacing as the Beav extension). Optionally save into the local Beav knowledge base via its token-protected API.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Search keyword' },
        limit: { type: 'number', description: 'Max notes (1-50, default 10)' },
        includeComments: { type: 'boolean', description: 'Fetch comments per note (default false)' },
        saveToBeav: { type: 'boolean', description: 'Also ingest into Beav knowledge API if running (default false)' },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'xhs_collect_blogger',
    description:
      'Collect recent notes from a Xiaohongshu blogger profile page: scroll the profile feed, then visit each visible note with throttling. Optionally save into Beav.',
    inputSchema: {
      type: 'object',
      properties: {
        profileUrl: { type: 'string', description: 'Blogger profile URL (https://www.xiaohongshu.com/user/profile/...)' },
        limit: { type: 'number', description: 'Max notes (1-50, default 20)' },
        includeComments: { type: 'boolean', description: 'Fetch comments per note (default false)' },
        saveToBeav: { type: 'boolean', description: 'Also ingest into Beav knowledge API if running (default false)' },
      },
      required: ['profileUrl'],
    },
  },
  {
    name: 'xhs_save_notes',
    description:
      'Save previously collected note objects into the local Beav knowledge base (POST /api/knowledge/xhs/v2/entries with the per-install token read from the Beav store dir). Requires the Beav desktop app running locally.',
    inputSchema: {
      type: 'object',
      properties: {
        notes: { type: 'array', description: 'Array of {note, comments} objects as returned by xhs_collect_* / xhs_get_note (a bare note object is also accepted)', items: { type: 'object' } },
      },
      required: ['notes'],
    },
  },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'xhs_status': {
      await browser.ensure();
      await browser.navigate('https://www.xiaohongshu.com/explore', 2500);
      const state = await browser.pageState();
      return {
        browserRunning: true,
        profileDir: defaultProfileDir(),
        currentUrl: state.url,
        pageTitle: state.title,
        hasNoteState: state.hasNoteState,
        looksLikeLogin: state.looksLikeLogin,
        loginLikely: !state.looksLikeLogin,
        note: state.looksLikeLogin
          ? 'Not logged in: scan the QR code in the opened Chrome window once. The session persists in the MCP profile.'
          : 'Browser profile appears logged in (or no login wall detected).',
      };
    }
    case 'xhs_search': {
      const keyword = String(args.keyword || '').trim();
      if (!keyword) throw new Error('keyword is required');
      const limit = clampLimit(args.limit, 20);
      const searchUrl = `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(keyword)}&source=web_explore_feed`;
      await browser.navigate(searchUrl, 2000);
      await browser.scrollPage(Math.ceil(limit / 8));
      const payload = await browser.evaluate(EXTRACT_LINKS_SOURCE);
      const links = (payload?.links || []).slice(0, limit);
      return { keyword, count: links.length, links, searchPageTitle: payload?.title || '' };
    }
    case 'xhs_get_note': {
      const url = String(args.url || '').trim();
      if (!/^https?:\/\/(www\.)?(xiaohongshu|rednote)\.com\//i.test(url)) {
        throw new Error('url must be a xiaohongshu.com or rednote.com note URL');
      }
      return fetchNoteDetail(url, {
        includeComments: args.includeComments !== false,
        commentLimit: args.commentLimit ?? 50,
      });
    }
    case 'xhs_collect_keyword': {
      const keyword = String(args.keyword || '').trim();
      if (!keyword) throw new Error('keyword is required');
      const limit = clampLimit(args.limit, 10);
      const search = await callTool('xhs_search', { keyword, limit });
      if (!search.links || search.links.length === 0) {
        return { keyword, collected: 0, notes: [], errors: [{ url: search.searchPageTitle || '', error: 'No note links found on search page (login wall or layout change).' }] };
      }
      return collectFromLinks(search.links, {
        includeComments: args.includeComments === true,
        commentLimit: args.commentLimit ?? 50,
        saveToBeav: args.saveToBeav === true,
      });
    }
    case 'xhs_collect_blogger': {
      const profileUrl = String(args.profileUrl || '').trim();
      if (!/^https?:\/\/(www\.)?(xiaohongshu|rednote)\.com\/user\/profile\//i.test(profileUrl)) {
        throw new Error('profileUrl must be a xiaohongshu.com/user/profile/... URL');
      }
      const limit = clampLimit(args.limit, 20);
      await browser.navigate(profileUrl, 2000);
      await browser.scrollPage(Math.ceil(limit / 8));
      const payload = await browser.evaluate(EXTRACT_LINKS_SOURCE);
      const links = (payload?.links || []).slice(0, limit);
      if (links.length === 0) {
        return { collected: 0, notes: [], errors: [{ url: profileUrl, error: 'No visible note links on profile page (login wall or layout change).' }] };
      }
      return collectFromLinks(links, {
        includeComments: args.includeComments === true,
        commentLimit: args.commentLimit ?? 50,
        saveToBeav: args.saveToBeav === true,
      });
    }
    case 'xhs_save_notes': {
      const notes = Array.isArray(args.notes) ? args.notes : [];
      if (notes.length === 0) throw new Error('notes array is required');
      return saveNotesToBeav(notes);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// MCP stdio JSON-RPC plumbing
// ---------------------------------------------------------------------------

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleRpc(message) {
  const { id, method, params } = message;
  const respond = (result) => {
    if (id !== undefined && id !== null) writeMessage({ jsonrpc: '2.0', id, result });
  };
  const respondError = (code, text) => {
    if (id !== undefined && id !== null) writeMessage({ jsonrpc: '2.0', id, error: { code, message: text } });
  };
  try {
    switch (method) {
      case 'initialize':
        respond({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        return;
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return;
      case 'ping':
        respond({});
        return;
      case 'tools/list':
        respond({ tools: TOOLS });
        return;
      case 'tools/call': {
        const name = String(params?.name || '');
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        try {
          const result = await callTool(name, args);
          respond({
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          });
        } catch (error) {
          respond({
            content: [{ type: 'text', text: JSON.stringify({ error: error.message }) }],
            isError: true,
          });
        }
        return;
      }
      default:
        if (id !== undefined && id !== null) respondError(-32601, `Method not found: ${method}`);
    }
  } catch (error) {
    respondError(-32603, error.message || String(error));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let rpcQueue = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  rpcQueue = rpcQueue.then(async () => {
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (message && typeof message === 'object') await handleRpc(message);
  });
});

log(`ready (browser: ${findBrowserExecutable()}, profile: ${defaultProfileDir()})`);
