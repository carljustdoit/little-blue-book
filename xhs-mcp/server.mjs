#!/usr/bin/env node
// 小蓝书 XHS MCP — standalone, read-only Xiaohongshu collection MCP server.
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

import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER_NAME = 'xiaolanshu-xhs-mcp';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_MIN_INTERVAL_MS = Number(process.env.XIAOLANSHU_XHS_MCP_MIN_INTERVAL_MS || 1500);
const DEFAULT_MAX_INTERVAL_MS = Number(process.env.XIAOLANSHU_XHS_MCP_MAX_INTERVAL_MS || 3500);
const MAX_COLLECT_LIMIT = 100;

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
  if (process.env.XIAOLANSHU_XHS_MCP_PROFILE) return process.env.XIAOLANSHU_XHS_MCP_PROFILE;
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library/Application Support/小蓝书 XHS MCP/profile');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), '小蓝书 XHS MCP', 'profile');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), '小蓝书 XHS MCP', 'profile');
}

function findBrowserExecutable() {
  const fromEnv = process.env.XIAOLANSHU_XHS_MCP_CHROME;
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
  if (process.env.XIAOLANSHU_LOCAL_API_TOKEN_PATH) candidates.push(process.env.XIAOLANSHU_LOCAL_API_TOKEN_PATH);
  const fileName = 'local-api-token';
  if (process.platform === 'darwin') {
    for (const dir of ['小蓝书', 'RedBox', ]) {
      candidates.push(path.join(os.homedir(), 'Library/Application Support', dir, fileName));
    }
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    for (const dir of ['RedBox']) candidates.push(path.join(appData, dir, fileName));
  } else {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    for (const dir of ['RedBox']) candidates.push(path.join(configHome, dir, fileName));
  }
  return candidates;
}

function readLocalApiToken() {
  const envToken = String(process.env.XIAOLANSHU_LOCAL_API_TOKEN || '').trim();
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
// Injected extraction scripts (ported from the 小蓝书 extension collectors).
// Keep these free of backticks/${} so they can live in template literals.
// ---------------------------------------------------------------------------

const BRIDGE_SOURCE = `
(() => {
  const RESPONSE_STORE = '__XIAOLANSHU_XHS_MCP_RESPONSES__';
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
    window.fetch = async function xiaolanshuXhsMcpFetch(input, init) {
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
    XMLHttpRequest.prototype.open = function xiaolanshuXhsMcpOpen(method, url) {
      this.__xiaolanshuXhsMcpMethod = method || 'GET';
      this.__xiaolanshuXhsMcpUrl = url || '';
      return nativeOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function xiaolanshuXhsMcpSend(body) {
      this.addEventListener('loadend', () => {
        const url = this.responseURL || this.__xiaolanshuXhsMcpUrl || '';
        if (!shouldCapture(url)) return;
        try {
          const result = parseJsonSafely(this.responseText);
          if (result) remember({ url, method: this.__xiaolanshuXhsMcpMethod || 'GET', body: typeof body === 'string' ? parseJsonSafely(body) : null, result });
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
  // Primary source (current web UI): note cards are no longer <a> elements.
  // The search page's own /search/notes (or feed) responses carry the same
  // items the backend API returns, captured by the bridge.
  const store = Array.isArray(window.__XIAOLANSHU_XHS_MCP_RESPONSES__) ? window.__XIAOLANSHU_XHS_MCP_RESPONSES__ : [];
  function parseCountText(value) {
    if (!value) return 0;
    const cleaned = String(value).trim().replace(/[\\s,]/g, '').replace(/[^0-9.\\u4e00-\\u9fa5]/g, '');
    if (!cleaned) return 0;
    if (cleaned.includes('\\u4ebf')) { const n = parseFloat(cleaned.replace('\\u4ebf', '')); return isNaN(n) ? 0 : Math.round(n * 100000000); }
    if (cleaned.includes('\\u4e07')) { const n = parseFloat(cleaned.replace('\\u4e07', '')); return isNaN(n) ? 0 : Math.round(n * 10000); }
    const n = parseFloat(cleaned);
    return isNaN(n) ? 0 : Math.round(n);
  }
  const capturedNotes = [];
  function pushCaptured(item) {
    const card = item && item.note_card && typeof item.note_card === 'object' ? item.note_card : item;
    const noteId = String((item && item.id) || (item && item.note_id) || (card && card.note_id) || '').trim();
    if (!noteId || seen.has(noteId)) return;
    const token = String((item && item.xsec_token) || (card && card.xsec_token) || '').trim();
    seen.add(noteId);
    const url = 'https://www.xiaohongshu.com/explore/' + noteId + (token ? '?xsec_token=' + encodeURIComponent(token) : '');
    const title = normalizeText((card && (card.display_title || card.title)) || url);
    links.push({ url, title });
    const interact = (card && card.interact_info) || {};
    capturedNotes.push({
      noteId,
      url,
      title,
      author: String((card && card.user && card.user.nickname) || ''),
      likes: parseCountText(interact.liked_count),
      collects: parseCountText(interact.collected_count),
      comments: parseCountText(interact.comment_count),
      tags: Array.isArray(card && card.tag_list)
        ? card.tag_list.map((tag) => normalizeText((tag && (tag.name || tag.tag_name || tag.title)) || (typeof tag === 'string' ? tag : ''))).filter(Boolean)
        : [],
    });
  }
  for (const record of store) {
    const urlText = String(record.url || '');
    if (!/search\\/notes|web\\/v1\\/feed|user_posted/.test(urlText)) continue;
    const data = record.result && record.result.data;
    // search/feed use data.items; user_posted (profile) uses data.notes
    // with note_id beside note_card rather than inside it.
    const items = [
      ...(data && Array.isArray(data.items) ? data.items : []),
      ...(data && Array.isArray(data.notes) ? data.notes : []),
    ];
    items.forEach(pushCaptured);
  }
  // Anchor fallback for the classic DOM layout.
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
  return { title: normalizeText(document.title), source: location.href, urls: links.map((i) => i.url), links, notes: capturedNotes };
})()`;

const EXTRACT_FEED_SOURCE = `
(() => {
  function parseCountText(value) {
    if (value === null || value === undefined) return 0;
    const cleaned = String(value).trim().replace(/[\s,]/g, '').replace(/[^0-9.\u4e00-\u9fa5]/g, '');
    if (!cleaned) return 0;
    if (cleaned.includes('\u4ebf')) { const n = parseFloat(cleaned.replace('\u4ebf', '')); return isNaN(n) ? 0 : Math.round(n * 100000000); }
    if (cleaned.includes('\u4e07')) { const n = parseFloat(cleaned.replace('\u4e07', '')); return isNaN(n) ? 0 : Math.round(n * 10000); }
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
  const state = window.__INITIAL_STATE__ || getInitialState() || {};
  const feedRef = state.feed && state.feed.feeds;
  const feeds = feedRef && Array.isArray(feedRef._value) ? feedRef._value
    : (feedRef && Array.isArray(feedRef.value) ? feedRef.value : []);
  const notes = [];
  for (const item of feeds) {
    if (!item || item.modelType === 'rec_query' || item.modelType === 'hot_query') continue;
    const card = item.noteCard || item.note_card || item;
    const noteId = String(item.id || '');
    if (!noteId || !card) continue;
    const interact = card.interactInfo || card.interact_info || {};
    const token = String(item.xsecToken || '');
    notes.push({
      noteId,
      url: 'https://www.xiaohongshu.com/explore/' + noteId + (token ? '?xsec_token=' + encodeURIComponent(token) : ''),
      title: String(card.displayTitle || card.display_title || card.title || ''),
      author: String((card.user && card.user.nickname) || ''),
      authorUrl: card.user && card.user.userId ? 'https://www.xiaohongshu.com/user/profile/' + card.user.userId : '',
      likes: parseCountText(interact.likedCount ?? interact.liked_count),
      collects: parseCountText(interact.collectedCount ?? interact.collected_count),
      comments: parseCountText(interact.commentCount ?? interact.comment_count),
      tags: [],
      noteType: String(card.type || ''),
    });
  }
  return { notes };
})()`;

const EXTRACT_TRENDING_SOURCE = `
(() => {
  const store = window.__XIAOLANSHU_XHS_MCP_RESPONSES__ || [];
  const rec = [...store].reverse().find((r) => /querytrending/.test(r.url || ''));
  const queries = rec && rec.result && rec.result.data && Array.isArray(rec.result.data.queries) ? rec.result.data.queries : [];
  const terms = [];
  for (const q of queries) {
    const term = String(q.search_word || q.title || q.desc || '').trim();
    if (term && !terms.includes(term)) terms.push(term);
  }
  return { terms };
})()`;

const EXPLORE_CATEGORY_TABS = ['For you', 'Fashion', 'Food', 'Beauty', 'TV & movies', 'Career', 'Love & life', 'Home decor', 'Gaming', 'Travel', 'Fitness', 'Videos'];

const CLICK_CATEGORY_TAB_SOURCE = `
((tabName) => {
  const candidates = Array.from(document.querySelectorAll('button, a, div, span'));
  const el = candidates.find((node) => {
    const text = String(node.textContent || '').trim();
    return text === tabName && node.getBoundingClientRect().width > 0;
  });
  if (!el) return false;
  el.click();
  return true;
})`;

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
  // Captured feed/search responses on this page may carry the same note's
  // card (with user/interact_info) even when SSR state is absent (rednote).
  let capturedCard = null;
  try {
    const store = Array.isArray(window.__XIAOLANSHU_XHS_MCP_RESPONSES__) ? window.__XIAOLANSHU_XHS_MCP_RESPONSES__ : [];
    for (const record of store) {
      const items = record.result?.data?.items;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const card = item?.note_card || item;
        const cid = String(card?.note_id || item?.id || '');
        if (cid && (cid === pathId || cid.includes(pathId) || pathId.includes(cid))) { capturedCard = card; break; }
      }
      if (capturedCard) break;
    }
  } catch {}
  const root = document.querySelector('#noteContainer') || document.body;
  const textOf = (sel) => { const el = root.querySelector(sel) || document.querySelector(sel); return el ? (el.textContent || '').trim() : ''; };
  const title = String(stateNote?.title || textOf('#detail-title') || document.title || '').trim();
  let text = String(stateNote?.desc || textOf('#detail-desc .note-text') || textOf('.note-content .note-text') || '').trim();
  if (!text) {
    const meta = document.querySelector('meta[property="og:description"]') || document.querySelector('meta[name="description"]');
    text = meta ? (meta.getAttribute('content') || '') : '';
  }
  const authorEl = root.querySelector('.author .name, .author-name, [class*="author"] .name, a[href*="/user/profile/"]');
  const capturedUser = capturedCard?.user || {};
  // The first /user/profile/ anchor in the document is often the viewer's own
  // header link (empty text). Prefer a text-bearing anchor inside the note root.
  let profileAnchor = null;
  const profileAnchors = Array.from(root.querySelectorAll('a[href*="/user/profile/"]'));
  for (const anchor of profileAnchors) {
    const nameEl = anchor.querySelector('.name, [class*="name"]');
    const text = String((nameEl && nameEl.textContent) || anchor.textContent || '').trim();
    if (text) { profileAnchor = anchor; break; }
  }
  if (!profileAnchor) profileAnchor = root.querySelector('a[href*="/user/profile/"]');
  const profileAuthorText = profileAnchor
    ? String((profileAnchor.querySelector('.name, [class*="name"]') || profileAnchor).textContent || '').trim()
    : '';
  const profileAuthorId = profileAnchor
    ? String((profileAnchor.getAttribute('href') || '').match(/\\/user\\/profile\\/([^/?#]+)/)?.[1] || '')
    : '';
  const author = String(stateNote?.user?.nickname || capturedUser.nickname || profileAuthorText || (authorEl ? authorEl.textContent : '') || '').trim();
  const authorId = String(stateNote?.user?.userId || stateNote?.user?.id || capturedUser.user_id || capturedUser.userid || capturedUser.id || profileAuthorId || '').trim();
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
  const interact = stateNote?.interactInfo || capturedCard?.interact_info || {};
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
      likes: parseCountText(likeEl && likeEl.innerText) || parseCountText(interact.likedCount ?? interact.liked_count ?? ''),
      collects: parseCountText(collectEl && collectEl.innerText) || parseCountText(interact.collectedCount ?? interact.collected_count ?? ''),
      comments: parseCountText(interact.commentCount ?? interact.comment_count ?? '') || null,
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
      author: String(c.user_info?.nickname || c.user?.nickname || c.author || '').trim(),
      authorId: String(c.user_info?.user_id || c.user_info?.userid || c.user?.userId || c.user?.id || '').trim(),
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
  const store = Array.isArray(window.__XIAOLANSHU_XHS_MCP_RESPONSES__) ? window.__XIAOLANSHU_XHS_MCP_RESPONSES__ : [];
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
  const loggedIn = Boolean(
    (state && state.user && state.user.loggedIn === true) ||
    document.querySelector('[data-logged="1"]')
  );
  const bodyText = (document.body && document.body.innerText || '').slice(0, 3000);
  return {
    url: location.href,
    title: document.title,
    hasNoteState,
    loggedIn,
    looksLikeLogin: !loggedIn && (/\\/login/.test(location.pathname) || /\\u767b\\u5f55/.test(bodyText) || /Log in/.test(bodyText.slice(0, 800))),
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
    this.targetId = null;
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
      '--hide-crash-restore-bubble',
      '--window-size=1400,900',
    ];
    if (String(process.env.XIAOLANSHU_XHS_MCP_HEADLESS || '').trim() === '1') {
      args.push('--headless=new');
    } else {
      // Stay in the background while collecting: one minimized window,
      // timers not throttled while occluded. The window is raised only
      // when the user must scan a login QR (see bringToFront).
      args.push(
        '--start-minimized',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
      );
    }
    args.push('about:blank');
    // Reuse a still-running browser for this profile instead of
    // spawning a second Chrome (which exits via the singleton lock
    // and leaves confusing orphans behind).
    let client = null;
    try {
      const [port, wsPath] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8')
        .trim().split('\n').map((line) => line.trim());
      if (port && wsPath) {
        const existing = new CdpClient(`ws://127.0.0.1:${port}${wsPath}`);
        await Promise.race([
          existing.connect(),
          sleep(3000).then(() => { throw new Error('connect timeout'); }),
        ]);
        client = existing;
        log('reusing already-running browser for this profile');
      }
    } catch {
      client = null;
    }
    const wsUrl = client ? null : await (async () => {
    log(`launching ${executable} (profile: ${profile})`);
    const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.process = child;
    return new Promise((resolve, reject) => {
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
          this.targetId = null;
          this.launchPromise = null;
        }
        clearTimeout(timer);
        reject(new Error(`Browser exited early with code ${code}`));
      });
    });
    })();
    if (!client) {
      client = new CdpClient(wsUrl);
      await client.connect();
    }
    this.client = client;
    const { targetInfos } = await client.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
    const pageTargets = (targetInfos || []).filter((entry) => entry.type === 'page');
    let targetId = (pageTargets.find((entry) => !String(entry.url || '').startsWith('about:blank')) || pageTargets[0])?.targetId;
    for (const extra of pageTargets) {
      if (extra.targetId !== targetId) {
        await client.send('Target.closeTarget', { targetId: extra.targetId }).catch(() => {});
      }
    }
    if (!targetId) {
      ({ targetId } = await client.send('Target.createTarget', { url: 'about:blank' }));
    }
    this.targetId = targetId;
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

  async bringToFront() {
    try {
      if (this.targetId) {
        const { windowId } = await this.client.send('Target.getWindowForTarget', { targetId: this.targetId });
        if (windowId) {
          await this.client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
        }
      }
      await this.client.send('Page.bringToFront', {}, this.sessionId);
    } catch {}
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
    const clamped = Math.max(1, Math.min(80, Math.round(rounds || 4)));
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
// 小蓝书 knowledge API save (optional): same V2 payload shape as the extension
// ---------------------------------------------------------------------------

function toXiaolanshuV2Payload(note, comments = []) {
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

async function saveNotesToXiaolanshu(entries) {
  const baseUrl = String(process.env.XIAOLANSHU_API_BASE_URL || 'http://127.0.0.1:31937').replace(/\/$/, '');
  const token = readLocalApiToken();
  // Research library rule: posts without comments carry no demand
  // signal, so they are not stored. Callers still receive them in
  // collect results; only the ingest is filtered.
  const keep = entries.filter((entry) => Array.isArray(entry.comments) && entry.comments.length > 0);
  const skippedNoComments = entries.length - keep.length;
  const results = [];
  for (const entry of keep) {
    const note = entry.note || entry;
    const comments = entry.comments || [];
    try {
      const response = await fetch(`${baseUrl}/api/knowledge/xhs/v2/entries`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Local-Api-Token': token } : {}),
        },
        body: JSON.stringify(toXiaolanshuV2Payload(note, comments)),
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
  return {
    tokenFound: Boolean(token),
    saved: results.filter((result) => result.ok).length,
    skippedNoComments,
    results,
  };
}

// ---------------------------------------------------------------------------
// Backend API mode: delegate to the `xhs` CLI (xiaohongshu-cli) read-only
// commands. Safety rails vs. the upstream defaults:
//  - Only QR-login saved cookies (~/.xiaohongshu-cli/cookies.json, written
//    by `xhs login --qrcode`) are used. When they are missing/stale we fail
//    the call locally instead of letting the CLI extract cookies from the
//    daily browser (which pops a macOS Keychain prompt for Chrome Safe
//    Storage).
//  - Every invocation passes `--cookie-source xiaolanshu-none`, an unknown
//    browser name that makes any extraction attempt fail closed, including
//    the CLI's session-expired force-refresh retry.
//  - Only read commands are ever called: search, read, comments, hot,
//    user-posts, status. No like/favorite/comment/post/delete surfaces.
// ---------------------------------------------------------------------------

// Backend (xiaohongshu-cli) mode is OFF by default: in rednote-region
// networks its QR session is rejected by the CN API host, so the working
// path is browser mode. Re-enable explicitly with
// XIAOLANSHU_XHS_MCP_BACKEND=api (or auto) where the region allows it.
const BACKEND_MODE = String(process.env.XIAOLANSHU_XHS_MCP_BACKEND || 'browser').toLowerCase();

function findXhsCli() {
  if (process.env.XIAOLANSHU_XHS_MCP_CLI) return process.env.XIAOLANSHU_XHS_MCP_CLI;
  const home = os.homedir();
  const candidates = [
    path.join(home, '.local/bin/xhs'),
    '/opt/homebrew/bin/xhs',
    '/usr/local/bin/xhs',
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return 'xhs';
}

function xhsCookiesPath() {
  return path.join(os.homedir(), '.xiaohongshu-cli', 'cookies.json');
}

function savedCookieState() {
  const cookiePath = xhsCookiesPath();
  try {
    const raw = JSON.parse(fs.readFileSync(cookiePath, 'utf8'));
    const savedAt = Number(raw.saved_at || 0);
    const ageMs = savedAt > 0 ? Date.now() - savedAt * 1000 : Number.POSITIVE_INFINITY;
    return {
      path: cookiePath,
      exists: true,
      hasA1: Boolean(raw.a1),
      savedAt: savedAt > 0 ? new Date(savedAt * 1000).toISOString() : '',
      fresh: ageMs < 7 * 24 * 3600 * 1000,
    };
  } catch {
    return { path: cookiePath, exists: false, hasA1: false, savedAt: '', fresh: false };
  }
}

function backendAvailable() {
  return BACKEND_MODE !== 'browser';
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 120_000, ...options }, (error, stdout, stderr) => {
      if (error && !stdout) {
        reject(new Error(`${file} failed: ${String(stderr || error.message).slice(0, 500)}`));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function runXhsCli(args) {
  const state = savedCookieState();
  if (!state.exists || !state.hasA1) {
    throw new Error(
      'Backend not logged in: run `xhs login --qrcode` once and scan with the Xiaohongshu app. '
      + 'Do not run bare `xhs login`/`xhs status` before that — they extract cookies from your daily browser (macOS Keychain prompt).',
    );
  }
  if (!state.fresh) {
    throw new Error(
      'Saved XHS cookies are stale (>7 days): re-run `xhs login --qrcode` to refresh. '
      + 'Browser-cookie extraction is disabled by design in this MCP.',
    );
  }
  const cli = findXhsCli();
  const { stdout, stderr } = await execFileAsync(cli, ['--cookie-source', 'xiaolanshu-none', ...args, '--json']);
  let envelope;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    throw new Error(`xhs ${args[0]} returned non-JSON output: ${String(stderr || stdout).slice(0, 300)}`);
  }
  if (!envelope || envelope.ok === false) {
    const code = envelope?.error?.code || 'api_error';
    const message = envelope?.error?.message || 'unknown error';
    throw new Error(`xhs ${args[0]} failed [${code}]: ${message}`);
  }
  return envelope.data;
}

function parseCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : 0;
  const cleaned = String(value || '').trim().replace(/[\s,]/g, '').replace(/[^0-9.万亿]/g, '');
  if (!cleaned) return 0;
  if (cleaned.includes('亿')) {
    const n = parseFloat(cleaned.replace('亿', ''));
    return Number.isNaN(n) ? 0 : Math.round(n * 100000000);
  }
  if (cleaned.includes('万')) {
    const n = parseFloat(cleaned.replace('万', ''));
    return Number.isNaN(n) ? 0 : Math.round(n * 10000);
  }
  const n = parseFloat(cleaned);
  return Number.isNaN(n) ? 0 : Math.round(n);
}

function canonicalNoteUrl(noteId, xsecToken) {
  const base = `https://www.xiaohongshu.com/explore/${noteId}`;
  return xsecToken ? `${base}?xsec_token=${encodeURIComponent(xsecToken)}&xsec_source=pc_search` : base;
}

function summarizeApiItem(item) {
  const card = item?.note_card && typeof item.note_card === 'object' ? item.note_card : item || {};
  const user = card.user || {};
  const interact = card.interact_info || {};
  const noteId = String(item?.id || card.note_id || '').trim();
  const xsecToken = String(item?.xsec_token || card.xsec_token || '').trim();
  return {
    noteId,
    xsecToken,
    url: noteId ? canonicalNoteUrl(noteId, xsecToken) : '',
    title: String(card.title || card.display_title || '').trim(),
    author: String(user.nickname || '').trim(),
    authorId: String(user.user_id || user.userid || '').trim(),
    likes: parseCount(interact.liked_count),
    collects: parseCount(interact.collected_count),
    comments: parseCount(interact.comment_count),
    noteType: card.type === 'video' ? 'video' : 'image',
  };
}

function summarizeApiItems(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.map(summarizeApiItem).filter((item) => item.noteId);
}

function normalizeApiNoteDetail(data) {
  const card = Array.isArray(data?.items) ? data.items[0]?.note_card : null;
  if (!card || typeof card !== 'object') throw new Error('note detail missing in API response');
  const user = card.user || {};
  const interact = card.interact_info || {};
  const images = [];
  const seen = new Set();
  for (const img of Array.isArray(card.image_list) ? card.image_list : []) {
    const url = String(img.urlDefault || img.urlPre || img.url || '').trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      images.push(url);
    }
  }
  let videoUrl = '';
  const stream = card.video?.media?.stream || {};
  for (const key of ['h264', 'h265']) {
    const list = Array.isArray(stream[key]) ? stream[key] : [];
    if (list[0]?.masterUrl) {
      videoUrl = String(list[0].masterUrl);
      break;
    }
  }
  if (!videoUrl) videoUrl = String(card.video?.media?.masterUrl || card.video?.url || '');
  const publishedMs = Number(card.time || card.last_update_time || 0);
  return {
    noteId: String(card.note_id || card.id || '').trim(),
    noteType: card.type === 'video' || videoUrl ? 'video' : 'image',
    title: String(card.title || '').trim(),
    text: String(card.desc || '').trim(),
    author: String(user.nickname || '').trim(),
    authorId: String(user.user_id || user.userid || '').trim(),
    authorProfileUrl: user.user_id ? `https://www.xiaohongshu.com/user/profile/${user.user_id}` : '',
    tags: (Array.isArray(card.tag_list) ? card.tag_list : []).map((t) => String(t?.name || '')).filter(Boolean),
    images: images.slice(0, 9),
    coverUrl: images[0] || '',
    videoUrl: card.type === 'video' ? videoUrl : '',
    stats: {
      likes: parseCount(interact.liked_count),
      collects: parseCount(interact.collected_count),
      comments: parseCount(interact.comment_count) || null,
      shares: parseCount(interact.share_count),
    },
    publishedAt: publishedMs > 0 ? new Date(publishedMs > 1e12 ? publishedMs : publishedMs * 1000).toISOString() : '',
    source: '',
  };
}

function normalizeApiComments(data) {
  const list = Array.isArray(data?.comments) ? data.comments : [];
  return list.map((c) => {
    const user = c.user_info || c.user || {};
    const createdMs = Number(c.create_time || 0);
    return {
      id: String(c.id || ''),
      parentId: '',
      author: String(user.nickname || '').trim(),
      authorId: String(user.user_id || user.userid || '').trim(),
      text: String(c.content || '').trim(),
      likes: parseCount(c.like_count),
      replies: parseCount(c.sub_comment_count),
      createdAt: createdMs > 0 ? new Date(createdMs > 1e12 ? createdMs : createdMs * 1000).toISOString() : '',
    };
  });
}

async function backendSearch({ keyword, limit, sort = 'general', noteType = 'all' }) {
  const collected = [];
  const seen = new Set();
  let page = 1;
  while (collected.length < limit && page <= 10) {
    const data = await runXhsCli([
      'search', keyword,
      '--sort', sort,
      '--type', noteType,
      '--page', String(page),
    ]);
    const items = summarizeApiItems(data);
    for (const item of items) {
      if (!seen.has(item.noteId)) {
        seen.add(item.noteId);
        collected.push(item);
      }
    }
    if (!data?.has_more || items.length === 0) break;
    page += 1;
    if (collected.length < limit) await sleep(randomIntervalMs());
  }
  return collected.slice(0, limit);
}

async function backendGetNote(urlOrId, { includeComments = true, commentLimit = 50 } = {}) {
  const detail = await runXhsCli(['read', urlOrId]);
  const note = normalizeApiNoteDetail(detail);
  note.source = urlOrId.startsWith('http') ? urlOrId : canonicalNoteUrl(note.noteId, '');
  let comments = [];
  if (includeComments) {
    const commentData = await runXhsCli(['comments', urlOrId, '--all']);
    comments = normalizeApiComments(commentData).slice(0, clampLimit(commentLimit, 50));
  }
  return { note, comments, commentsSource: 'backend-api' };
}

async function backendCollectSummaries(summaries, { includeComments = false, commentLimit = 50, saveToXiaolanshu = false } = {}) {
  const notes = [];
  const errors = [];
  for (let index = 0; index < summaries.length; index += 1) {
    const item = summaries[index];
    if (index > 0) await sleep(randomIntervalMs());
    try {
      const detail = await backendGetNote(item.url || item.noteId, { includeComments, commentLimit });
      if (!detail.note.source) detail.note.source = item.url || '';
      notes.push(detail);
    } catch (error) {
      errors.push({ url: item.url || item.noteId, error: error.message });
    }
  }
  const result = { notes, errors, collected: notes.length };
  if (saveToXiaolanshu && notes.length > 0) {
    result.xiaolanshuSave = await saveNotesToXiaolanshu(notes);
  }
  return result;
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

async function collectFromLinks(links, { includeComments = false, commentLimit = 50, saveToXiaolanshu = false } = {}) {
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
  if (saveToXiaolanshu && notes.length > 0) {
    result.xiaolanshuSave = await saveNotesToXiaolanshu(notes);
  }
  return result;
}

const TOOLS = [
  {
    name: 'xhs_status',
    description:
      'Report backend (xiaohongshu-cli) login state from its QR-saved cookies and, in browser mode, the isolated MCP browser login state. Backend first login: run `xhs login --qrcode` once in a terminal (never bare `xhs login` — it extracts daily-browser cookies). Browser mode: scan QR in the opened profile window once.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'xhs_search',
    description:
      'Search Xiaohongshu notes by keyword. Uses the backend API (xiaohongshu-cli) when available — paginated, sortable — otherwise falls back to scrolling the real search page in the MCP browser. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Search keyword' },
        limit: { type: 'number', description: 'Max notes to return (1-100, default 20)' },
        sort: { type: 'string', description: 'Sort: general | popular | latest | likes | collects (default general). likes/collects rank locally by captured counts.', enum: ['general', 'popular', 'latest', 'likes', 'collects'] },
        noteType: { type: 'string', description: 'Backend filter: all | video | image (default all)', enum: ['all', 'video', 'image'] },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'xhs_hot',
    description:
      'Browse hot/trending notes by category via the backend API (feed channel). Categories: fashion, food (default), cosmetics, movie, career, love, home, gaming, travel, fitness. Optionally fetch each note detail.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Hot category (default food)', enum: ['fashion', 'food', 'cosmetics', 'movie', 'career', 'love', 'home', 'gaming', 'travel', 'fitness'] },
        limit: { type: 'number', description: 'Max notes to return (1-100, default 20)' },
        fetchDetails: { type: 'boolean', description: 'Fetch full note detail for each (default false)' },
        includeComments: { type: 'boolean', description: 'With fetchDetails: include comments (default false)' },
      },
    },
  },
  {
    name: 'xhs_explore_hot',
    description:
      'Browse the platform explore (recommended) feed in browser mode and return captured note summaries with tags. This is the account/region personalized hot stream, independent of any keyword. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Feed cards to scan (1-1000, default 300). Summaries only; use collect tools to store details.' },
      },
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
      'Collect note details for a keyword: search, then visit each note with 1.5-3.5s randomized throttling (same pacing as the 小蓝书 extension). Optionally save into the local 小蓝书 knowledge base via its token-protected API.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Search keyword' },
        limit: { type: 'number', description: 'Max notes (1-100, default 10)' },
        sort: { type: 'string', description: 'Sort: general | popular | latest | likes | collects (default general). likes/collects rank locally by captured counts.', enum: ['general', 'popular', 'latest', 'likes', 'collects'] },
        noteType: { type: 'string', description: 'Backend filter: all | video | image (default all)', enum: ['all', 'video', 'image'] },
        includeComments: { type: 'boolean', description: 'Fetch comments per note (default false)' },
        saveToXiaolanshu: { type: 'boolean', description: 'Also ingest into 小蓝书 knowledge API if running (default false)' },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'xhs_collect_blogger',
    description:
      'Collect recent notes from a Xiaohongshu blogger profile page: scroll the profile feed, then visit each visible note with throttling. Optionally save into 小蓝书.',
    inputSchema: {
      type: 'object',
      properties: {
        profileUrl: { type: 'string', description: 'Blogger profile URL (https://www.xiaohongshu.com/user/profile/...)' },
        limit: { type: 'number', description: 'Max notes (1-100, default 20)' },
        includeComments: { type: 'boolean', description: 'Fetch comments per note (default false)' },
        saveToXiaolanshu: { type: 'boolean', description: 'Also ingest into 小蓝书 knowledge API if running (default false)' },
      },
      required: ['profileUrl'],
    },
  },
  {
    name: 'xhs_save_notes',
    description:
      'Save previously collected note objects into the local 小蓝书 knowledge base (POST /api/knowledge/xhs/v2/entries with the per-install token read from the 小蓝书 store dir). Notes without comments are skipped (counted in skippedNoComments). Requires the 小蓝书 desktop app running locally.',
    inputSchema: {
      type: 'object',
      properties: {
        notes: { type: 'array', description: 'Array of {note, comments} objects as returned by xhs_collect_* / xhs_get_note (a bare note object is also accepted)', items: { type: 'object' } },
      },
      required: ['notes'],
    },
  },
];

function cliExists() {
  if (process.env.XIAOLANSHU_XHS_MCP_CLI) return true;
  try {
    return fs.existsSync(findXhsCli());
  } catch {
    return false;
  }
}

function useBackendApi() {
  if (BACKEND_MODE === 'browser') return false;
  if (BACKEND_MODE === 'api') return true;
  return cliExists();
}

// Region note: www.xiaohongshu.com search may render an empty shell where
// www.rednote.com renders results (and vice versa by network region). Try
// the global domain first, then fall back to the CN domain.
async function ensureLoggedInForSearch() {
  const state = await browser.pageState().catch(() => null);
  if (state && state.loggedIn) return true;
  if (state && state.looksLikeLogin) {
    // Surface the QR modal for the user, then fail loud instead of
    // returning misleading empty results. The browser stays open.
    // This is the one moment the minimized window is raised.
    await browser.bringToFront();
    await browser.evaluate(`(() => {
      const els = Array.from(document.querySelectorAll('button, a, div, span'));
      const loginEl = els.find((el) => {
        const t = String(el.textContent || '').trim();
        return (t === 'Log in' || t === '登录') && el.children.length <= 2;
      });
      if (loginEl) loginEl.click();
      return Boolean(loginEl);
    })()`).catch(() => {});
    await sleep(800);
    throw new Error(
      'Not logged in: scan the QR code in the MCP browser window (button-clicked for you), '
      + 'then retry the same call. The browser stays open and this is the only step '
      + 'that needs you — the session then persists in the MCP profile.',
    );
  }
  return false;
}

function normalizeSearchSort(value) {
  return ['general', 'popular', 'latest', 'likes', 'collects'].includes(value) ? value : 'general';
}

function cliSearchSort(sort) {
  return ['general', 'popular', 'latest'].includes(sort) ? sort : 'popular';
}

// Browser-mode ranking (and backend likes/collects): captured cards carry
// interact counts, so rank locally. `popular` keeps the API intent
// (likes, then collects); `likes`/`collects` rank strictly by that count.
function applyLocalSort(notes, sort) {
  if (sort === 'popular' || sort === 'likes') {
    return [...notes].sort((a, b) =>
      ((b.likes || 0) - (a.likes || 0))
      || ((b.collects || 0) - (a.collects || 0))
      || ((b.comments || 0) - (a.comments || 0)));
  }
  if (sort === 'collects') {
    return [...notes].sort((a, b) =>
      ((b.collects || 0) - (a.collects || 0))
      || ((b.likes || 0) - (a.likes || 0))
      || ((b.comments || 0) - (a.comments || 0)));
  }
  return notes;
}

async function browserSearchLinks(keyword, limit, sort = 'general') {
  let notes = [];
  let pageTitle = '';
  let checkedLogin = false;
  for (const host of ['www.rednote.com', 'www.xiaohongshu.com']) {
    const searchUrl = `https://${host}/search_result?keyword=${encodeURIComponent(keyword)}&source=web_explore_feed`;
    await browser.navigate(searchUrl, 4000);
    if (!checkedLogin) {
      checkedLogin = true;
      await ensureLoggedInForSearch();
    }
    await browser.scrollPage(Math.max(3, Math.ceil(limit / 8)));
    await sleep(800);
    const payload = await browser.evaluate(EXTRACT_LINKS_SOURCE);
    const captured = Array.isArray(payload?.notes) ? payload.notes : [];
    notes = captured.length > 0
      ? captured
      : (payload?.links || []).map((l) => ({ url: l.url, title: l.title, likes: 0, collects: 0, comments: 0 }));
    pageTitle = payload?.title || '';
    if (notes.length > 0) break;
  }
  // The page's own sort UI is not reliably scriptable across regions, so
  // popular/likes/collects rank locally over captured interact counts.
  notes = applyLocalSort(notes, sort);
  const sliced = notes.slice(0, limit);
  return {
    links: sliced.map((n) => ({ url: n.url, title: n.title })),
    notes: sliced,
    pageTitle,
  };
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'xhs_status': {
      const result = { mode: BACKEND_MODE };
      if (BACKEND_MODE !== 'browser') {
        const cookies = savedCookieState();
        result.backend = {
          cli: findXhsCli(),
          cliFound: cliExists(),
          cookiesPath: cookies.path,
          cookiesExist: cookies.exists,
          cookiesFresh: cookies.fresh,
          cookiesSavedAt: cookies.savedAt,
        };
        if (cookies.exists && cookies.hasA1 && cookies.fresh && cliExists()) {
          try {
            const data = await runXhsCli(['status']);
            result.backend.authenticated = Boolean(data?.authenticated);
            result.backend.user = data?.user || null;
          } catch (error) {
            result.backend.authenticated = null;
            result.backend.statusError = error.message;
          }
        } else {
          result.backend.authenticated = false;
          result.backend.needsQrLogin = true;
        }
      }
      if (BACKEND_MODE === 'browser') {
        await browser.ensure();
        await browser.navigate('https://www.xiaohongshu.com/explore', 2500);
        const state = await browser.pageState();
        result.browser = {
          running: true,
          profileDir: defaultProfileDir(),
          currentUrl: state.url,
          looksLikeLogin: state.looksLikeLogin,
          loggedIn: Boolean(state.loggedIn),
          loginLikely: Boolean(state.loggedIn) || !state.looksLikeLogin,
        };
      }
      result.note = BACKEND_MODE === 'browser'
        ? (result.browser?.loginLikely
          ? 'Browser profile appears logged in (or no login wall detected).'
          : 'Not logged in: scan the QR code in the opened Chrome window once. The session persists in the MCP profile.')
        : (result.backend?.authenticated
          ? 'Backend login active via QR-saved cookies.'
          : 'Backend needs login: run `xhs login --qrcode` in a terminal once (never bare `xhs login` — it extracts daily-browser cookies and pops a Keychain prompt).');
      return result;
    }
    case 'xhs_search': {
      const keyword = String(args.keyword || '').trim();
      if (!keyword) throw new Error('keyword is required');
      const limit = clampLimit(args.limit, 20);
      if (useBackendApi()) {
        const searchSort = normalizeSearchSort(args.sort);
        const notes = applyLocalSort(await backendSearch({
          keyword,
          limit,
          sort: cliSearchSort(searchSort),
          noteType: ['all', 'video', 'image'].includes(args.noteType) ? args.noteType : 'all',
        }), searchSort);
        return {
          keyword,
          count: notes.length,
          source: 'backend-api',
          links: notes.map((n) => ({ url: n.url, title: n.title })),
          notes,
        };
      }
      const { links, notes, pageTitle } = await browserSearchLinks(
        keyword,
        limit,
        normalizeSearchSort(args.sort),
      );
      return { keyword, count: links.length, source: 'browser', links, notes, searchPageTitle: pageTitle };
    }
    case 'xhs_hot': {
      if (!useBackendApi()) {
        throw new Error('xhs_hot requires backend mode, which is disabled by default (its QR session is rejected by the CN API host in rednote regions). Browser-mode search/collect remain available; re-enable with XIAOLANSHU_XHS_MCP_BACKEND=api where the region allows it.');
      }
      const category = String(args.category || 'food');
      const limit = clampLimit(args.limit, 20);
      const data = await runXhsCli(['hot', '-c', category]);
      const summaries = summarizeApiItems(data).slice(0, limit);
      if (args.fetchDetails !== true) {
        return { category, count: summaries.length, source: 'backend-api', notes: summaries };
      }
      const collected = await backendCollectSummaries(summaries, {
        includeComments: args.includeComments === true,
        commentLimit: args.commentLimit ?? 50,
        saveToXiaolanshu: false,
      });
      return { category, source: 'backend-api', ...collected };
    }
    case 'xhs_explore_hot': {
      if (useBackendApi()) {
        throw new Error('xhs_explore_hot is browser-mode only; use xhs_hot in backend mode.');
      }
      // Sample size here counts feed cards scanned (cheap summaries),
      // not detail-collected posts; the 100-post collect cap still
      // applies to xhs_collect_* tools. Scan cap is 1000.
      const rawLimit = Math.round(Number(args.limit || 300));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 300;
      const byId = new Map();
      let trendingQueries = [];
      const mergeNotes = (list) => {
        for (const note of list || []) {
          if (note?.noteId && !byId.has(note.noteId)) byId.set(note.noteId, note);
        }
      };
      const capturePass = async () => {
        const feedPayload = await browser.evaluate(EXTRACT_FEED_SOURCE).catch(() => null);
        mergeNotes(feedPayload?.notes);
        const capturedPayload = await browser.evaluate(EXTRACT_LINKS_SOURCE).catch(() => null);
        mergeNotes(capturedPayload?.notes);
        const trendingPayload = await browser.evaluate(EXTRACT_TRENDING_SOURCE).catch(() => null);
        const terms = Array.isArray(trendingPayload?.terms) ? trendingPayload.terms : [];
        if (terms.length > 0) trendingQueries = terms;
      };
      for (const host of ['www.rednote.com', 'www.xiaohongshu.com']) {
        await browser.navigate(`https://${host}/explore`, 5000);
        await browser.scrollPage(Math.min(60, Math.max(3, Math.ceil(limit / 16))));
        await sleep(800);
        await capturePass();
        // Category tabs each fire their own feed request; walking them
        // multiplies the sample well beyond the first SSR page.
        if (byId.size < limit) {
          for (const tab of EXPLORE_CATEGORY_TABS.slice(1)) {
            if (byId.size >= limit) break;
            const clicked = await browser.evaluate(`${CLICK_CATEGORY_TAB_SOURCE}(${JSON.stringify(tab)})`).catch(() => false);
            if (!clicked) continue;
            await sleep(2200);
            await browser.scrollPage(3);
            await sleep(500);
            await capturePass();
          }
        }
        if (byId.size > 0 || trendingQueries.length > 0) break;
      }
      const sliced = [...byId.values()].slice(0, limit);
      return { source: 'explore-feed', count: sliced.length, notes: sliced, trendingQueries };
    }
    case 'xhs_get_note': {
      const url = String(args.url || '').trim();
      if (!/^https?:\/\/(www\.)?(xiaohongshu|rednote)\.com\//i.test(url)) {
        throw new Error('url must be a xiaohongshu.com or rednote.com note URL');
      }
      if (useBackendApi()) {
        return backendGetNote(url, {
          includeComments: args.includeComments !== false,
          commentLimit: args.commentLimit ?? 50,
        });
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
      if (useBackendApi()) {
        const searchSort = normalizeSearchSort(args.sort);
        const summaries = applyLocalSort(await backendSearch({
          keyword,
          limit,
          sort: cliSearchSort(searchSort),
          noteType: ['all', 'video', 'image'].includes(args.noteType) ? args.noteType : 'all',
        }), searchSort);
        if (summaries.length === 0) {
          return { keyword, collected: 0, notes: [], errors: [{ url: '', error: 'Backend search returned no notes.' }] };
        }
        return backendCollectSummaries(summaries, {
          includeComments: args.includeComments === true,
          commentLimit: args.commentLimit ?? 50,
          saveToXiaolanshu: args.saveToXiaolanshu === true,
        });
      }
      const { links, pageTitle: searchTitle } = await browserSearchLinks(
        keyword,
        limit,
        normalizeSearchSort(args.sort),
      );
      const payload = { title: searchTitle };
      if (links.length === 0) {
        return { keyword, collected: 0, notes: [], errors: [{ url: payload?.title || '', error: 'No note links found on search page (login wall or layout change).' }] };
      }
      return collectFromLinks(links, {
        includeComments: args.includeComments === true,
        commentLimit: args.commentLimit ?? 50,
        saveToXiaolanshu: args.saveToXiaolanshu === true,
      });
    }
    case 'xhs_collect_blogger': {
      const profileUrl = String(args.profileUrl || '').trim();
      if (!/^https?:\/\/(www\.)?(xiaohongshu|rednote)\.com\/user\/profile\//i.test(profileUrl)) {
        throw new Error('profileUrl must be a xiaohongshu.com/user/profile/... URL');
      }
      const limit = clampLimit(args.limit, 20);
      if (useBackendApi()) {
        const userId = profileUrl.match(/\/user\/profile\/([^/?#]+)/)?.[1] || '';
        const summaries = [];
        const seen = new Set();
        let cursor = '';
        for (let page = 0; page < 10 && summaries.length < limit; page += 1) {
          const data = await runXhsCli(['user-posts', userId, ...(cursor ? ['--cursor', cursor] : [])]);
          const rawNotes = Array.isArray(data?.notes) ? data.notes : Array.isArray(data?.data?.notes) ? data.data.notes : [];
          for (const raw of rawNotes) {
            const summary = summarizeApiItem({ id: raw.note_id, note_card: raw });
            if (summary.noteId && !seen.has(summary.noteId)) {
              seen.add(summary.noteId);
              summaries.push(summary);
            }
          }
          cursor = String(data?.cursor || '');
          if (!data?.has_more || !cursor) break;
          if (summaries.length < limit) await sleep(randomIntervalMs());
        }
        if (summaries.length === 0) {
          return { collected: 0, notes: [], errors: [{ url: profileUrl, error: 'Backend user-posts returned no notes.' }] };
        }
        return backendCollectSummaries(summaries.slice(0, limit), {
          includeComments: args.includeComments === true,
          commentLimit: args.commentLimit ?? 50,
          saveToXiaolanshu: args.saveToXiaolanshu === true,
        });
      }
      // Profile pages load slower than search and render on only one of
      // the two domains per region; wait longer, scroll like search, and
      // retry on the alternate host before giving up.
      let links = [];
      const parsedProfile = new URL(profileUrl);
      const alternateHost = parsedProfile.hostname.includes('rednote') ? 'www.xiaohongshu.com' : 'www.rednote.com';
      for (const host of [parsedProfile.hostname, alternateHost]) {
        const candidate = new URL(parsedProfile.href);
        candidate.hostname = host;
        await browser.navigate(candidate.toString(), 5000);
        await browser.scrollPage(Math.max(3, Math.ceil(limit / 8)));
        await sleep(800);
        const payload = await browser.evaluate(EXTRACT_LINKS_SOURCE);
        links = (payload?.links || []).slice(0, limit);
        if (links.length > 0) break;
      }
      if (links.length === 0) {
        return { collected: 0, notes: [], errors: [{ url: profileUrl, error: 'No visible note links on profile page (login wall or layout change).' }] };
      }
      return collectFromLinks(links, {
        includeComments: args.includeComments === true,
        commentLimit: args.commentLimit ?? 50,
        saveToXiaolanshu: args.saveToXiaolanshu === true,
      });
    }
    case 'xhs_save_notes': {
      const notes = Array.isArray(args.notes) ? args.notes : [];
      if (notes.length === 0) throw new Error('notes array is required');
      return saveNotesToXiaolanshu(notes);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// MCP stdio JSON-RPC plumbing
// ---------------------------------------------------------------------------

function writeMessage(message, framed = false) {
  const body = JSON.stringify(message);
  if (framed) {
    // The 小蓝书 desktop app's MCP transport speaks Content-Length framing
    // (like its bundled browser-control server); standard MCP clients use
    // newline-delimited JSON. Reply in whichever framing the request used.
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  } else {
    process.stdout.write(`${body}\n`);
  }
}

async function handleRpc(message, framed = false) {
  const { id, method, params } = message;
  const respond = (result) => {
    if (id !== undefined && id !== null) writeMessage({ jsonrpc: '2.0', id, result }, framed);
  };
  const respondError = (code, text) => {
    if (id !== undefined && id !== null) writeMessage({ jsonrpc: '2.0', id, error: { code, message: text } }, framed);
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

let rpcQueue = Promise.resolve();
let stdinBuffer = Buffer.alloc(0);

function queueRpc(raw, framed) {
  rpcQueue = rpcQueue.then(async () => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message && typeof message === 'object') await handleRpc(message, framed);
  });
}

function drainStdio() {
  for (;;) {
    if (stdinBuffer.length === 0) return;
    const head = stdinBuffer.toString('utf8', 0, Math.min(stdinBuffer.length, 15));
    if (head.startsWith('Content-Length:')) {
      const headerEnd = stdinBuffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = stdinBuffer.toString('utf8', 0, headerEnd);
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        stdinBuffer = stdinBuffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (stdinBuffer.length < bodyStart + length) return;
      const body = stdinBuffer.toString('utf8', bodyStart, bodyStart + length);
      stdinBuffer = stdinBuffer.subarray(bodyStart + length);
      queueRpc(body, true);
      continue;
    }
    const newline = stdinBuffer.indexOf(0x0a);
    if (newline < 0) return;
    const line = stdinBuffer.toString('utf8', 0, newline);
    stdinBuffer = stdinBuffer.subarray(newline + 1);
    if (line.trim()) queueRpc(line, false);
  }
}

process.stdin.on('data', (chunk) => {
  stdinBuffer = Buffer.concat([stdinBuffer, chunk]);
  drainStdio();
});

let instanceLockHeld = false;

function instanceLockPath() {
  const hash = crypto.createHash('sha1').update(defaultProfileDir()).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `xiaolanshu-xhs-mcp-${hash}.lock`);
}

function acquireInstanceLock() {
  const lockPath = instanceLockPath();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: 'wx' });
      instanceLockHeld = true;
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') return true;
      let ownerPid = NaN;
      try {
        ownerPid = Number(fs.readFileSync(lockPath, 'utf8').trim());
      } catch {}
      if (Number.isFinite(ownerPid) && ownerPid !== process.pid) {
        let alive = true;
        try {
          process.kill(ownerPid, 0);
        } catch {
          alive = false;
        }
        if (alive) {
          // An owner whose parent is gone (ppid 1) is an orphan left by
          // a killed desktop app: take over gracefully instead of
          // refusing every future spawn. A live parent means a real
          // concurrent instance, which stays rejected.
          let ownerPpid = NaN;
          try {
            ownerPpid = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(ownerPid)], { encoding: 'utf8' }).trim());
          } catch {}
          if (ownerPpid === 1) {
            log(`taking over orphaned xhs-mcp instance ${ownerPid} for profile ${defaultProfileDir()}`);
            try {
              process.kill(ownerPid, 'SIGTERM');
            } catch {}
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
            let stillAlive = true;
            try {
              process.kill(ownerPid, 0);
            } catch {
              stillAlive = false;
            }
            if (stillAlive) {
              try {
                process.kill(ownerPid, 'SIGKILL');
              } catch {}
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
            }
          } else {
            log(`another xhs-mcp instance (pid ${ownerPid}) already owns profile ${defaultProfileDir()}; exiting`);
            return false;
          }
        }
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }
  return true;
}

function releaseInstanceLock() {
  if (!instanceLockHeld) return;
  instanceLockHeld = false;
  try {
    const lockPath = instanceLockPath();
    if (Number(fs.readFileSync(lockPath, 'utf8').trim()) === process.pid) fs.unlinkSync(lockPath);
  } catch {}
}

async function shutdownBrowser() {
  releaseInstanceLock();
  const proc = browser.process;
  const client = browser.client;
  browser.process = null;
  browser.client = null;
  browser.sessionId = null;
  browser.targetId = null;
  browser.launchPromise = null;
  // Ask Chrome to close itself over CDP first: that flushes cookies and
  // session state cleanly. SIGKILLing mid-flush is what kept destroying
  // the persisted login session during testing (and leaves a
  // Restore-pages bubble on next launch).
  if (client) {
    try {
      await Promise.race([
        client.send('Browser.close'),
        sleep(3000),
      ]);
    } catch {}
  }
  if (proc) {
    try {
      proc.kill('SIGTERM');
    } catch {}
    await sleep(4000);
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
  try {
    client?.close();
  } catch {}
}
process.stdin.on('end', () => {
  void shutdownBrowser();
});
process.on('SIGTERM', () => {
  void shutdownBrowser().finally(() => process.exit(0));
});
process.on('SIGINT', () => {
  void shutdownBrowser().finally(() => process.exit(0));
});

if (!acquireInstanceLock()) process.exit(1);

log(`ready (browser: ${findBrowserExecutable()}, profile: ${defaultProfileDir()})`);
