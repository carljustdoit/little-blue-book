import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Compass, Copy, Layers, Plus, Search, Trash2, TrendingUp, X } from 'lucide-react';
import { appAlert } from '../utils/appDialogs';
import type { KnowledgeCatalogSummary } from '../features/knowledge/knowledgeModel';

// 方向雷达 (Direction Radar): replaces the old scheduled-jobs Automation UI.
// Input a seed (keyword / category / blogger name), expand it into candidate
// directions from the local knowledge corpus (co-occurring tags and authors,
// ranked by sample size and collect ratio), then track the ones worth
// watching. The 采集 button calls xhs_collect_keyword directly through
// the app's MCP channel (tools/call) and ingests into the knowledge base,
// so one click collects with no chat round-trip and no model required.
// A small research profile (pillars / peers / exclude, modeled on creator-
// studio's channel profile) scopes relevance: exclude always wins over
// tracked directions and candidates, pillars mark in-scope candidates.

interface AutomationProps {
  isActive?: boolean;
  onOpenRedClawSession?: (sessionId: string) => void;
}

interface DirectionCandidate {
  term: string;
  kind: 'seed' | 'tag' | 'author';
  authorUrl?: string;
  noteCount: number;
  avgLikes: number;
  avgCollects: number;
  collectRatio: number;
  topTitle: string;
}

interface WatchedDirection {
  seed: string;
  addedAt: number;
}

const WATCH_STORAGE_KEY = 'xiaolanshu.direction-radar.watch';
const PROFILE_STORAGE_KEY = 'xiaolanshu.direction-radar.profile';

type ProfileGroup = 'pillars' | 'peers' | 'exclude';

interface ResearchProfile {
  pillars: string[];
  peers: string[];
  exclude: string[];
}

const PROFILE_CAPS: Record<ProfileGroup, number | undefined> = {
  pillars: 5,
  peers: 10,
  exclude: undefined,
};

function sanitizeTerms(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    const term = String(entry || '').trim();
    const key = term.toLowerCase();
    if (term && !seen.has(key)) {
      seen.add(key);
      out.push(term);
    }
  }
  return out;
}

type CollectSort = 'general' | 'popular' | 'likes' | 'collects';

const COLLECT_SORT_OPTIONS: Array<{ value: CollectSort; label: string }> = [
  { value: 'general', label: '综合' },
  { value: 'popular', label: '最热' },
  { value: 'likes', label: '点赞' },
  { value: 'collects', label: '收藏' },
];

const COLLECT_LIMIT_OPTIONS = [10, 20, 30, 50, 100];

const COLLECT_PREFS_KEY = 'xiaolanshu.direction-radar.collect-prefs';

const EXPLORE_SAMPLE_OPTIONS = [100, 300, 500, 1000];

interface ExploreHotNote {
  noteId: string;
  title: string;
  author: string;
  likes: number;
  url: string;
}

function loadCollectPrefs(): { limit: number; sort: CollectSort; sample: number } {
  try {
    const raw = window.localStorage.getItem(COLLECT_PREFS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    const limit = COLLECT_LIMIT_OPTIONS.includes(parsed?.limit) ? parsed.limit : 20;
    const sort = COLLECT_SORT_OPTIONS.some((option) => option.value === parsed?.sort)
      ? (parsed.sort as CollectSort)
      : 'general';
    const sample = EXPLORE_SAMPLE_OPTIONS.includes(parsed?.sample) ? parsed.sample : 300;
    return { limit, sort, sample };
  } catch {
    return { limit: 20, sort: 'general', sample: 300 };
  }
}

function loadProfile(): ResearchProfile {
  const empty: ResearchProfile = { pillars: [], peers: [], exclude: [] };
  try {
    const raw = window.localStorage.getItem(PROFILE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      pillars: sanitizeTerms(parsed.pillars).slice(0, PROFILE_CAPS.pillars),
      peers: sanitizeTerms(parsed.peers).slice(0, PROFILE_CAPS.peers),
      exclude: sanitizeTerms(parsed.exclude),
    };
  } catch {
    return empty;
  }
}

function saveProfile(profile: ResearchProfile) {
  try {
    window.localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // storage unavailable; profile lives in memory only
  }
}

function termMatchesAny(term: string, list: string[]): boolean {
  const needle = String(term || '').trim().toLowerCase();
  if (!needle) return false;
  return list.some((entry) => {
    const value = String(entry || '').trim().toLowerCase();
    return Boolean(value) && (needle.includes(value) || value.includes(needle));
  });
}

function loadWatched(): WatchedDirection[] {
  try {
    const raw = window.localStorage.getItem(WATCH_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.seed === 'string')
      : [];
  } catch {
    return [];
  }
}

function saveWatched(items: WatchedDirection[]) {
  try {
    window.localStorage.setItem(WATCH_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // storage unavailable; watchlist lives in memory only
  }
}

interface XhsMcpBridge {
  list: () => Promise<unknown>;
  call: (server: unknown, method: string, params?: unknown) => Promise<unknown>;
}

function xhsMcpBridge(): XhsMcpBridge | null {
  const mcp = (window.ipcRenderer as unknown as { mcp?: XhsMcpBridge } | undefined)?.mcp;
  return mcp && typeof mcp.call === 'function' ? mcp : null;
}

// Inline fallback used only when no xhs-mcp server is registered in
// Settings > MCP. It resolves to the same server id as the registered
// entry, so the MCP manager reuses one session either way.
const XHS_INLINE_SERVER = {
  id: 'mcp-xiaolanshu-xhs',
  name: 'xiaolanshu-xhs',
  enabled: true,
  transport: 'stdio',
  command: '/Users/carl.liu/nodejs/bin/node',
  args: ['/Users/carl.liu/Documents/Codex/2026-12-30/new-chat/work/beav-review/xhs-mcp/server.mjs'],
};

async function resolveXhsServer(): Promise<unknown> {
  const bridge = xhsMcpBridge();
  if (bridge) {
    try {
      const response = (await bridge.list()) as { servers?: Array<Record<string, unknown>> } | null;
      const found = (response?.servers || []).find((server) => {
        if (server?.enabled === false) return false;
        const haystack = [server?.name, server?.command, ...((server?.args as string[] | undefined) || [])]
          .join(' ')
          .toLowerCase();
        return haystack.includes('xhs-mcp') || haystack.includes('xiaolanshu-xhs');
      });
      if (found) return found;
    } catch {
      // fall through to the inline server
    }
  }
  return XHS_INLINE_SERVER;
}

async function callXhsTool(
  server: unknown,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const bridge = xhsMcpBridge();
  if (!bridge) throw new Error('应用内 MCP 通道不可用');
  const response = (await bridge.call(server, 'tools/call', { name, arguments: args })) as
    | { success?: boolean; error?: unknown; response?: unknown }
    | null
    | undefined;
  if (response && response.success === false) {
    throw new Error(String(response.error || 'MCP 调用失败'));
  }
  const rpc = (response?.response ?? response) as
    | { error?: { message?: string }; result?: Record<string, unknown> }
    | undefined;
  if (rpc?.error) throw new Error(String(rpc.error.message || 'MCP 调用失败'));
  const result = (rpc?.result ?? rpc) as Record<string, unknown> | undefined;
  const content = Array.isArray(result?.content) ? (result.content as Array<{ type?: string; text?: string }>) : [];
  const text = content.find((entry) => entry?.type === 'text')?.text || '';
  if (result?.isError) throw new Error(String(text || '采集失败').slice(0, 300));
  if (!text) return (result || {}) as Record<string, unknown>;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return (result || {}) as Record<string, unknown>;
  }
}

// Multiple keywords are comma/semicolon separated (spaces are kept, so
// phrases like "Trump Account" stay intact). Capped at 10 per run.
function parseKeywords(input: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(input || '').split(/[,，、;；\n]+/)) {
    const term = part.trim();
    const key = term.toLowerCase();
    if (term && !seen.has(key)) {
      seen.add(key);
      out.push(term);
      if (out.length >= 10) break;
    }
  }
  return out;
}

function pushResearchEvent(text: string) {
  try {
    const key = 'xiaolanshu.research-events';
    const prev = JSON.parse(window.localStorage.getItem(key) || '[]');
    const next = [{ at: Date.now(), text }, ...(Array.isArray(prev) ? prev : [])].slice(0, 20);
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {}
}

function formatCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 10000) return `${(value / 10000).toFixed(1).replace(/\.0$/, '')}万`;
  return String(Math.round(value));
}

function itemMatchesSeed(item: KnowledgeCatalogSummary, seed: string): boolean {
  const needle = seed.trim().toLowerCase();
  if (!needle) return false;
  const haystack = [
    item.title || '',
    item.author || '',
    ...(item.tags || []),
    item.previewText || '',
  ].join('\n').toLowerCase();
  return haystack.includes(needle);
}

function summarizeCandidate(
  term: string,
  kind: DirectionCandidate['kind'],
  items: KnowledgeCatalogSummary[],
): DirectionCandidate {
  const noteCount = items.length;
  const totalLikes = items.reduce((sum, item) => sum + (item.likes || 0), 0);
  const totalCollects = items.reduce((sum, item) => sum + (item.collects || 0), 0);
  const avgLikes = noteCount > 0 ? totalLikes / noteCount : 0;
  const avgCollects = noteCount > 0 ? totalCollects / noteCount : 0;
  const top = [...items].sort((a, b) => (b.likes || 0) - (a.likes || 0))[0];
  return {
    term,
    kind,
    authorUrl: items.find((item) => item.authorUrl)?.authorUrl,
    noteCount,
    avgLikes,
    avgCollects,
    collectRatio: totalLikes > 0 ? totalCollects / totalLikes : 0,
    topTitle: top ? String(top.title || '').slice(0, 60) : '',
  };
}

type CommentCategory = '追问' | '行动' | '反驳' | '补充' | '情绪' | '作者' | '其他';

interface CommentSample {
  text: string;
  category: CommentCategory;
  likes: number;
  author: string;
}

const COMMENT_CATEGORIES: CommentCategory[] = ['追问', '行动', '反驳', '补充', '情绪', '作者', '其他'];

// Local heuristic classifier for collected comments (no model): demand
// categories follow the xhs-comment-insight taxonomy. Counts are a
// rough signal, labeled as such in the UI.
function classifyComment(text: string, isNoteAuthor: boolean): CommentCategory {
  if (isNoteAuthor) return '作者';
  const value = String(text || '');
  if (/(求|想要|链接|教程|怎么买|在哪买|多少钱|蹲|上链接|哪里买)/.test(value)) return '行动';
  if (/[?？]/.test(value) || /(怎么|为什么|哪里|哪儿|能不能|有没有|是不是|会不会|多少)/.test(value)) return '追问';
  if (/(不对|错了|胡说|质疑|凭什么|真的假的|假的|骗人|误导)/.test(value)) return '反驳';
  if (/(补充|亲测|实测|试过|我家|我们这|坐标|经验分享)/.test(value)) return '补充';
  if (/(喜欢|爱了|太美|好美|讨厌|无语|羡慕|焦虑|emo)/i.test(value) || /\p{Extended_Pictographic}/u.test(value)) return '情绪';
  return '其他';
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

// Xiaohongshu note ids embed the publish timestamp in their first 8 hex
// digits; every other item falls back to its ingest (createdAt) date.
function itemPublishDate(item: KnowledgeCatalogSummary): { date: Date; source: 'publish' | 'ingest' } | null {
  const hex = String(item.itemId || '').toLowerCase().match(/[0-9a-f]{16,}/)?.[0] || '';
  if (hex.length >= 8) {
    const seconds = parseInt(hex.slice(0, 8), 16);
    const date = new Date(seconds * 1000);
    if (Number.isFinite(date.getTime()) && seconds > 1356931200 && date.getTime() <= Date.now() + 86400000) {
      return { date, source: 'publish' };
    }
  }
  const raw = String(item.createdAt || '').trim();
  const numeric = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const date = Number.isFinite(numeric) ? new Date(numeric < 100000000000 ? numeric * 1000 : numeric) : new Date(raw);
  return Number.isFinite(date.getTime()) ? { date, source: 'ingest' } : null;
}

function formatMonth(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

interface TagStat {
  tag: string;
  heatScore: number;
  heatRatio: number;
  heatLevel: string;
  noteCount: number;
  likesMedian: number;
  collectsMedian: number;
  commentsMedian: number;
  dateFrom: Date | null;
  dateTo: Date | null;
  dateSource: 'publish' | 'ingest';
  semantic: Record<CommentCategory, number>;
  semanticTotal: number;
}

function expandDirections(
  items: KnowledgeCatalogSummary[],
  seed: string,
  exclude: string[] = [],
): DirectionCandidate[] {
  const matched = items.filter((item) => itemMatchesSeed(item, seed));
  if (matched.length === 0) return [];

  const candidates: DirectionCandidate[] = [
    summarizeCandidate(seed.trim(), 'seed', matched),
  ];

  const tagCounts = new Map<string, number>();
  for (const item of matched) {
    for (const tag of item.tags || []) {
      const normalized = String(tag || '').trim();
      if (normalized && normalized.toLowerCase() !== seed.trim().toLowerCase()) {
        tagCounts.set(normalized, (tagCounts.get(normalized) || 0) + 1);
      }
    }
  }
  // Platform-wide tags (present on most of the corpus) carry no direction
  // signal, so they never become candidates.
  const corpusTagCounts = new Map<string, number>();
  for (const item of items) {
    for (const tag of new Set((item.tags || []).map((value) => String(value || '').trim()).filter(Boolean))) {
      corpusTagCounts.set(tag, (corpusTagCounts.get(tag) || 0) + 1);
    }
  }
  const maxTagFrequency = Math.max(1, Math.floor(items.length * 0.5));
  const topTags = [...tagCounts.entries()]
    .filter(([tag]) => (corpusTagCounts.get(tag) || 0) <= maxTagFrequency)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([tag]) => tag);
  for (const tag of topTags) {
    const subset = items.filter((item) => (item.tags || []).some((t) => String(t).trim() === tag));
    if (subset.length > 0) candidates.push(summarizeCandidate(tag, 'tag', subset));
  }

  const authorCounts = new Map<string, number>();
  for (const item of matched) {
    const author = String(item.author || '').trim();
    if (author && author.toLowerCase() !== seed.trim().toLowerCase()) {
      authorCounts.set(author, (authorCounts.get(author) || 0) + 1);
    }
  }
  const topAuthors = [...authorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([author]) => author);
  for (const author of topAuthors) {
    const subset = items.filter((item) => String(item.author || '').trim() === author);
    if (subset.length > 0) candidates.push(summarizeCandidate(author, 'author', subset));
  }

  // Exclude wins: anything the profile marks 不做 never surfaces, even
  // when it co-occurs with the active seed.
  return candidates
    .filter((candidate) => !termMatchesAny(candidate.term, exclude))
    .sort((a, b) =>
      (b.noteCount - a.noteCount)
      || (b.collectRatio - a.collectRatio)
      || (b.avgLikes - a.avgLikes));
}

export function Automation({ isActive }: AutomationProps) {
  const [corpus, setCorpus] = useState<KnowledgeCatalogSummary[]>([]);
  const [corpusTotal, setCorpusTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [seedInput, setSeedInput] = useState('');
  const [activeSeed, setActiveSeed] = useState('');
  const [watched, setWatched] = useState<WatchedDirection[]>(() => loadWatched());
  const [profile, setProfile] = useState<ResearchProfile>(() => loadProfile());
  const [profileDrafts, setProfileDrafts] = useState<Record<ProfileGroup, string>>({
    pillars: '',
    peers: '',
    exclude: '',
  });
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [collectingTerm, setCollectingTerm] = useState<string | null>(null);
  const [deepDiveLabel, setDeepDiveLabel] = useState<string | null>(null);
  const [semanticByItem, setSemanticByItem] = useState<Record<string, Record<CommentCategory, number>>>({});
  const [samplesByItem, setSamplesByItem] = useState<Record<string, CommentSample[]>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showCollectSettings, setShowCollectSettings] = useState(false);
  const [showProfilePanel, setShowProfilePanel] = useState(false);
  const [bubbleMetric, setBubbleMetric] = useState<'comprehensive' | 'count' | 'likes' | 'collects' | 'comments'>('comprehensive');
  const [hoverTag, setHoverTag] = useState<string | null>(null);
  const [exploreTerms, setExploreTerms] = useState<string[] | null>(null);
  const [exploreNotes, setExploreNotes] = useState<ExploreHotNote[]>([]);
  const [exploreProgress, setExploreProgress] = useState<string | null>(null);
  const [storedPostIds, setStoredPostIds] = useState<string[]>([]);
  const [savingPostId, setSavingPostId] = useState<string | null>(null);
  const [exploringHot, setExploringHot] = useState(false);
  const initialCollectPrefs = useMemo(loadCollectPrefs, []);
  const [collectLimit, setCollectLimit] = useState(initialCollectPrefs.limit);
  const [collectSort, setCollectSort] = useState<CollectSort>(initialCollectPrefs.sort);
  const [exploreSample, setExploreSample] = useState(initialCollectPrefs.sample);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        COLLECT_PREFS_KEY,
        JSON.stringify({ limit: collectLimit, sort: collectSort, sample: exploreSample }),
      );
    } catch {
      // storage unavailable; prefs live in memory only
    }
  }, [collectLimit, collectSort, exploreSample]);

  const fetchCorpusItems = useCallback(async () => {
    const response = await (window.ipcRenderer.knowledge.listPage as (args: unknown) => Promise<{ items?: KnowledgeCatalogSummary[]; total?: number }>)({
      cursor: null,
      limit: 200,
      kind: null,
      sort: 'likes-desc',
    });
    return {
      items: Array.isArray(response?.items) ? response.items : [],
      total: typeof response?.total === 'number' ? response.total : 0,
    };
  }, []);

  const loadCorpus = useCallback(async () => {
    setIsLoading(true);
    try {
      const { items, total } = await fetchCorpusItems();
      setCorpus(items);
      setCorpusTotal(total);
      setLoadedAt(new Date());
    } catch {
      setCorpus([]);
      setCorpusTotal(0);
      setLoadedAt(null);
    } finally {
      setIsLoading(false);
    }
  }, [fetchCorpusItems]);

  const loadCommentSemantics = useCallback(async (items: KnowledgeCatalogSummary[]) => {
    const targets = items.slice(0, 120);
    const results: Record<string, Record<CommentCategory, number>> = {};
    const sampleResults: Record<string, CommentSample[]> = {};
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        const item = targets[cursor];
        cursor += 1;
        try {
          const detail = (await (window.ipcRenderer.knowledge.getItemDetail as (
            args: unknown,
          ) => Promise<Record<string, unknown> | null>)({
            itemId: item.itemId,
            kind: item.kind || 'redbook-note',
          })) as Record<string, unknown> | null;
          const holder = (detail?.item as Record<string, unknown> | undefined) || detail || {};
          const snapshot = (holder.xhsComments || {}) as { comments?: unknown[] };
          const comments = Array.isArray(snapshot.comments) ? snapshot.comments : [];
          if (comments.length === 0) continue;
          const counts = Object.fromEntries(COMMENT_CATEGORIES.map((category) => [category, 0])) as Record<CommentCategory, number>;
          const samples: CommentSample[] = [];
          for (const entry of comments as Array<Record<string, unknown>>) {
            const content = (entry.content || {}) as { text?: string };
            const author = (entry.author || {}) as { isNoteAuthor?: boolean; nickname?: string };
            const metrics = (entry.metrics || {}) as { likes?: number };
            const text = String(content.text || '').trim();
            const category = classifyComment(text, author.isNoteAuthor === true);
            counts[category] += 1;
            if (text) {
              samples.push({
                text: text.slice(0, 80),
                category,
                likes: Number(metrics.likes || 0),
                author: String(author.nickname || ''),
              });
            }
          }
          results[item.itemId] = counts;
          sampleResults[item.itemId] = samples.sort((a, b) => b.likes - a.likes).slice(0, 8);
        } catch {
          // semantics are best-effort; missing detail just means no counts
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    setSemanticByItem((prev) => ({ ...prev, ...results }));
    setSamplesByItem((prev) => ({ ...prev, ...sampleResults }));
  }, []);

  useEffect(() => {
    if (isActive) void loadCorpus();
  }, [isActive, loadCorpus]);

  useEffect(() => {
    if (isActive && corpus.length > 0) void loadCommentSemantics(corpus);
    // corpus identity changes on each load; semantic cache merges by itemId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive, corpus]);

  // Research views only count posts that actually carry comments:
  // catalog comment counts can under-report collected notes, so a
  // loaded comment sample also qualifies a post.
  const researchCorpus = useMemo(
    () => corpus.filter((item) => (item.commentsCount || 0) > 0 || Boolean(semanticByItem[item.itemId])),
    [corpus, semanticByItem],
  );

  const candidates = useMemo(
    () => (activeSeed ? expandDirections(researchCorpus, activeSeed, profile.exclude) : []),
    [researchCorpus, activeSeed, profile.exclude],
  );

  const tagStats = useMemo<TagStat[]>(() => {
    if (researchCorpus.length === 0) return [];
    const byTag = new Map<string, KnowledgeCatalogSummary[]>();
    for (const item of researchCorpus) {
      for (const tag of new Set((item.tags || []).map((value) => String(value || '').trim()).filter(Boolean))) {
        const list = byTag.get(tag) || [];
        list.push(item);
        byTag.set(tag, list);
      }
    }
    const maxTagFrequency = Math.max(1, Math.floor(researchCorpus.length * 0.5));
    const stats: TagStat[] = [];
    for (const [tag, items] of byTag.entries()) {
      // A topic needs multiple posts: a one-post tag just inherits that
      // post's numbers, which would rank posts rather than topics.
      if (items.length < 3) continue;
      if (items.length > maxTagFrequency) continue;
      if (termMatchesAny(tag, profile.exclude)) continue;
      const dates = items
        .map((item) => itemPublishDate(item))
        .filter((entry): entry is { date: Date; source: 'publish' | 'ingest' } => Boolean(entry));
      const publishCount = dates.filter((entry) => entry.source === 'publish').length;
      const sortedDates = dates.map((entry) => entry.date).sort((a, b) => a.getTime() - b.getTime());
      const semantic = Object.fromEntries(COMMENT_CATEGORIES.map((category) => [category, 0])) as Record<CommentCategory, number>;
      for (const item of items) {
        const counts = semanticByItem[item.itemId];
        if (!counts) continue;
        for (const category of COMMENT_CATEGORIES) semantic[category] += counts[category] || 0;
      }
      const likesMedian = medianOf(items.map((item) => item.likes || 0));
      const collectsMedian = medianOf(items.map((item) => item.collects || 0));
      const commentsMedian = medianOf(items.map((item) => item.commentsCount || 0));
      stats.push({
        tag,
        heatScore: likesMedian + collectsMedian + commentsMedian,
        heatRatio: 0,
        heatLevel: '一般',
        noteCount: items.length,
        likesMedian,
        collectsMedian,
        commentsMedian,
        dateFrom: sortedDates[0] || null,
        dateTo: sortedDates[sortedDates.length - 1] || null,
        dateSource: publishCount >= Math.ceil(items.length / 2) ? 'publish' : 'ingest',
        semantic,
        semanticTotal: COMMENT_CATEGORIES.reduce((sum, category) => sum + semantic[category], 0),
      });
    }
    const maxHeat = Math.max(1, ...stats.map((stat) => stat.heatScore));
    for (const stat of stats) {
      // Square-root scale so one viral topic does not flatten the rest.
      stat.heatRatio = Math.sqrt(stat.heatScore / maxHeat);
      stat.heatLevel = stat.heatRatio >= 0.8 ? '最热' : stat.heatRatio >= 0.5 ? '很热' : stat.heatRatio >= 0.25 ? '热门' : '一般';
    }
    return stats
      .sort((a, b) => (b.heatScore - a.heatScore) || (b.noteCount - a.noteCount))
      .slice(0, 12);
  }, [researchCorpus, profile.exclude, semanticByItem]);

  const peerTerms = useMemo(
    () => new Set(profile.peers.map((term) => term.trim().toLowerCase())),
    [profile.peers],
  );

  const exploreHashtags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of exploreNotes) {
      for (const match of note.title.matchAll(/#([^#\s]{1,24})/g)) {
        const tag = match[1].trim();
        if (tag) counts.set(tag, (counts.get(tag) || 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([tag]) => tag);
  }, [exploreNotes]);

  const topicDetail = useMemo(() => {
    if (!activeSeed) return null;
    const matched = researchCorpus.filter((item) => itemMatchesSeed(item, activeSeed));
    if (matched.length === 0) return null;
    const videoCount = matched.filter((item) => item.hasVideo).length;
    const coTags = new Map<string, number>();
    for (const item of matched) {
      for (const tag of new Set((item.tags || []).map((value) => String(value || '').trim()).filter(Boolean))) {
        if (!termMatchesAny(tag, [activeSeed]) && !termMatchesAny(tag, profile.exclude)) {
          coTags.set(tag, (coTags.get(tag) || 0) + 1);
        }
      }
    }
    const researchCorpusTagCounts = new Map<string, number>();
    for (const item of researchCorpus) {
      for (const tag of new Set((item.tags || []).map((value) => String(value || '').trim()).filter(Boolean))) {
        researchCorpusTagCounts.set(tag, (researchCorpusTagCounts.get(tag) || 0) + 1);
      }
    }
    const maxTagFrequency = Math.max(1, Math.floor(researchCorpus.length * 0.5));
    const relatedTopics = [...coTags.entries()]
      .filter(([tag]) => (researchCorpusTagCounts.get(tag) || 0) <= maxTagFrequency)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([tag]) => tag);
    const authors = new Map<string, number>();
    for (const item of matched) {
      const author = String(item.author || '').trim();
      if (author) authors.set(author, (authors.get(author) || 0) + 1);
    }
    const topAuthors = [...authors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    const byEngagement = [...matched].sort(
      (a, b) => ((b.likes || 0) + (b.collects || 0)) - ((a.likes || 0) + (a.collects || 0)),
    );
    const semantic = Object.fromEntries(COMMENT_CATEGORIES.map((category) => [category, 0])) as Record<CommentCategory, number>;
    const samples: CommentSample[] = [];
    for (const item of matched) {
      const counts = semanticByItem[item.itemId];
      if (counts) {
        for (const category of COMMENT_CATEGORIES) semantic[category] += counts[category] || 0;
      }
      samples.push(...(samplesByItem[item.itemId] || []));
    }
    const themeCounts = new Map<string, number>();
    const themeStopwords = new Set(['真的', '这个', '那个', '什么', '怎么', '没有', '就是', '一个', '我们', '他们', '可以', '时候', '现在', '感觉', '觉得', '还是', '已经', '非常', '比较', '有点', '真的很', '太好', '喜欢']);
    for (const sample of samples) {
      const runs = sample.text.match(/[\u4e00-\u9fa5]{2,12}/g) || [];
      for (const run of runs) {
        for (let size = 2; size <= 4 && size <= run.length; size += 1) {
          for (let i = 0; i + size <= run.length; i += 1) {
            const gram = run.slice(i, i + size);
            if (!themeStopwords.has(gram)) themeCounts.set(gram, (themeCounts.get(gram) || 0) + 1);
          }
        }
      }
    }
    const commentThemes = [...themeCounts.entries()]
      .filter(([, count]) => count >= 3)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([theme]) => theme);
    const topSamples = (category: CommentCategory) =>
      samples.filter((sample) => sample.category === category).sort((x, y) => y.likes - x.likes).slice(0, 2);
    const dates = matched
      .map((item) => itemPublishDate(item))
      .filter((entry): entry is { date: Date; source: 'publish' | 'ingest' } => Boolean(entry))
      .map((entry) => entry.date)
      .sort((a, b) => a.getTime() - b.getTime());
    return {
      matched,
      videoCount,
      imageCount: matched.length - videoCount,
      relatedTopics,
      topAuthors,
      representative: byEngagement.slice(0, 2),
      mostViewed: byEngagement.slice(0, 3),
      likesMedian: medianOf(matched.map((item) => item.likes || 0)),
      collectsMedian: medianOf(matched.map((item) => item.collects || 0)),
      commentsMedian: medianOf(matched.map((item) => item.commentsCount || 0)),
      semantic,
      semanticTotal: COMMENT_CATEGORIES.reduce((sum, category) => sum + semantic[category], 0),
      commentThemes,
      askSamples: topSamples('追问'),
      actionSamples: topSamples('行动'),
      dateRange: dates.length > 0 ? `${formatMonth(dates[0])}–${formatMonth(dates[dates.length - 1])}` : '',
    };
  }, [activeSeed, researchCorpus, profile.exclude, semanticByItem, samplesByItem]);

  useEffect(() => {
    if (activeSeed) scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [activeSeed]);

  const watchedStats = useMemo(
    () => watched.map((entry) => ({
      entry,
      summary: summarizeCandidate(entry.seed, 'seed', researchCorpus.filter((item) => itemMatchesSeed(item, entry.seed))),
    })),
    [watched, researchCorpus],
  );

  const watchedSeeds = useMemo(
    () => new Set(watched.map((entry) => entry.seed.trim().toLowerCase())),
    [watched],
  );

  const handleExpand = () => {
    const seed = seedInput.trim();
    if (!seed) return;
    setActiveSeed(seed);
  };

  // Enter / keyword collect: every parsed keyword is collected from
  // the web in sequence with the current count/sort prefs.
  const handleOneClickFind = () => {
    const terms = parseKeywords(seedInput);
    if (terms.length === 0 || collectingTerm || deepDiveLabel) return;
    void handleCollectMany(terms);
  };

  // 深挖： dig one domain end-to-end - collect the seed from the web,
  // then follow its strongest related topics and a related blogger
  // from the refreshed corpus, so the topic view fills in around it.
  const runDeepDiveFor = async (seed: string): Promise<number> => {
    setDeepDiveLabel(seed);
    let totalCollected = 0;
    const collectOne = async (term: string, authorUrl?: string, limit = collectLimit) => {
      const server = await resolveXhsServer();
      const result = authorUrl
        ? await callXhsTool(server, 'xhs_collect_blogger', {
            profileUrl: authorUrl,
            limit,
            includeComments: true,
            saveToXiaolanshu: true,
          })
        : await callXhsTool(server, 'xhs_collect_keyword', {
            keyword: term,
            limit,
            sort: collectSort,
            includeComments: true,
            saveToXiaolanshu: true,
          });
      const collected = typeof result.collected === 'number' ? result.collected : 0;
      totalCollected += collected;
      return collected;
    };
    try {
      await collectOne(seed);
      const fresh = await fetchCorpusItems();
      const related = expandDirections(fresh.items, seed, profile.exclude);
      const queue: Array<{ term: string; authorUrl?: string }> = [
        ...related.filter((candidate) => candidate.kind === 'tag').slice(0, 2).map((candidate) => ({ term: candidate.term })),
      ];
      const authorTarget = related.find((candidate) => candidate.kind === 'author');
      if (authorTarget) queue.push({ term: authorTarget.term, authorUrl: authorTarget.authorUrl });
      for (const target of queue) {
        if (termMatchesAny(target.term, [seed])) continue;
        setDeepDiveLabel(target.term);
        try {
          await collectOne(target.term, target.authorUrl, 10);
        } catch {
          // one related target failing should not abort the whole dive
        }
      }
      return totalCollected;
    } finally {
      setDeepDiveLabel(null);
    }
  };

  const handleDeepDive = async () => {
    const terms = parseKeywords(seedInput);
    if (terms.length === 0 || collectingTerm || deepDiveLabel) return;
    setActiveSeed(terms[0]);
    let total = 0;
    let failed = 0;
    for (const term of terms) {
      try {
        total += await runDeepDiveFor(term);
        setActiveSeed(term);
      } catch {
        failed += 1;
      }
    }
    void loadCorpus();
    pushResearchEvent(`深挖 ${terms.length} 个领域共采 ${total} 篇`);
    void appAlert(
      failed > 0
        ? `深挖完成，共采 ${total} 篇，${failed} 个领域失败`
        : `深挖完成，共采 ${total} 篇`,
    );
  };

  const handleTrack = (term: string) => {
    const normalized = term.trim();
    if (!normalized || watchedSeeds.has(normalized.toLowerCase())) return;
    const next = [{ seed: normalized, addedAt: Date.now() }, ...watched];
    setWatched(next);
    saveWatched(next);
  };

  const handleUntrack = (seed: string) => {
    const next = watched.filter((entry) => entry.seed !== seed);
    setWatched(next);
    saveWatched(next);
  };

  const handleExploreHot = async () => {
    if (exploringHot) return;
    setExploringHot(true);
    try {
      const server = await resolveXhsServer();
      const result = await callXhsTool(server, 'xhs_explore_hot', { limit: exploreSample });
      const terms = Array.isArray(result.trendingQueries)
        ? result.trendingQueries.filter((term): term is string => typeof term === 'string' && term.trim().length > 0)
        : [];
      const rawNotes = Array.isArray(result.notes) ? (result.notes as Array<Record<string, unknown>>) : [];
      const notes: ExploreHotNote[] = rawNotes
        .filter((note) => typeof note?.noteId === 'string' && typeof note?.url === 'string')
        .map((note) => ({
          noteId: note.noteId as string,
          title: String(note.title || ''),
          author: String(note.author || ''),
          likes: Number(note.likes || 0),
          url: note.url as string,
        }))
        .sort((a, b) => b.likes - a.likes)
        .slice(0, 20);
      if (terms.length === 0 && notes.length === 0) {
        void appAlert('暂时没拿到全网热搜，稍后再试。');
        return;
      }
      setExploreTerms(terms);
      setExploreNotes(notes);
      pushResearchEvent(`一键找扫描 ${exploreSample} 条样本`);
      // Scanning alone does not change the library (and therefore not
      // the bubble chart, which is computed from stored posts): fetch
      // details for the hottest posts from this scan and store those
      // that carry comments. The funnel is reported explicitly so the
      // scanned count is never mistaken for the stored count.
      const existingIds = new Set(
        corpus.map((item) => String(item.itemId || '').replace(/^knowledge-/, '')),
      );
      let savedNew = 0;
      let updatedExisting = 0;
      let skippedNoComments = 0;
      let failedCount = 0;
      const savedIds: string[] = [];
      for (let index = 0; index < notes.length; index += 1) {
        const post = notes[index];
        setExploreProgress(`存入热帖 ${index + 1}/${notes.length}`);
        try {
          const detail = await callXhsTool(server, 'xhs_get_note', {
            url: post.url,
            includeComments: true,
          });
          if (!Array.isArray(detail.comments) || detail.comments.length === 0) {
            skippedNoComments += 1;
            continue;
          }
          await callXhsTool(server, 'xhs_save_notes', {
            notes: [{ note: detail.note, comments: detail.comments }],
          });
          if (existingIds.has(post.noteId)) {
            updatedExisting += 1;
          } else {
            savedNew += 1;
          }
          savedIds.push(post.noteId);
        } catch {
          failedCount += 1;
          // one hot post failing should not abort the batch
        }
      }
      setExploreProgress(null);
      if (savedIds.length > 0) {
        setStoredPostIds((prev) => [...new Set([...prev, ...savedIds])]);
        void loadCorpus();
      }
      const savedCount = savedNew + updatedExisting;
      pushResearchEvent(`一键找存入 ${savedCount} 篇热帖`);
      void appAlert(
        `扫到 ${rawNotes.length} 条摘要，只自动存最热的 ${notes.length} 篇：新存 ${savedNew} 篇，更新已有 ${updatedExisting} 篇，无评论跳过 ${skippedNoComments} 篇，失败 ${failedCount} 篇`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void appAlert(`全网热搜没拿到：${message.slice(0, 160)}`);
    } finally {
      setExploringHot(false);
    }
  };

  const handleSaveHotPost = async (post: ExploreHotNote) => {
    if (savingPostId) return;
    setSavingPostId(post.noteId);
    try {
      const server = await resolveXhsServer();
      const detail = await callXhsTool(server, 'xhs_get_note', {
        url: post.url,
        includeComments: true,
      });
      if (!Array.isArray(detail.comments) || detail.comments.length === 0) {
        void appAlert('这篇没有评论，已跳过');
        return;
      }
      await callXhsTool(server, 'xhs_save_notes', {
        notes: [{ note: detail.note, comments: detail.comments }],
      });
      void loadCorpus();
      pushResearchEvent(`存入热帖「${post.title.slice(0, 24)}」`);
      setStoredPostIds((prev) => (prev.includes(post.noteId) ? prev : [...prev, post.noteId]));
      void appAlert('已存入资料库');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void appAlert(`存入失败：${message.slice(0, 160)}`);
    } finally {
      setSavingPostId(null);
    }
  };

  const updateProfile = (next: ResearchProfile) => {
    setProfile(next);
    saveProfile(next);
  };

  const applyExclude = (raw: string): string[] => {
    const nextWatched = watched.filter((entry) => !termMatchesAny(entry.seed, [raw]));
    if (nextWatched.length !== watched.length) {
      setWatched(nextWatched);
      saveWatched(nextWatched);
    }
    updateProfile({
      pillars: profile.pillars.filter((term) => !termMatchesAny(term, [raw])),
      peers: profile.peers.filter((term) => !termMatchesAny(term, [raw])),
      exclude: termMatchesAny(raw, profile.exclude) ? profile.exclude : [...profile.exclude, raw],
    });
    return nextWatched.map((entry) => entry.seed);
  };

  const handleAddProfileTerm = (group: ProfileGroup) => {
    const raw = profileDrafts[group].trim();
    if (!raw) return;
    const cap = PROFILE_CAPS[group];
    if (cap && profile[group].length >= cap) {
      void appAlert(group === 'pillars' ? '方向最多 5 个' : '对标最多 10 个');
      return;
    }
    setProfileDrafts((prev) => ({ ...prev, [group]: '' }));
    if (group === 'exclude') {
      applyExclude(raw);
      return;
    }
    if (termMatchesAny(raw, profile[group])) return;
    updateProfile({ ...profile, [group]: [...profile[group], raw] });
  };

  const handleRemoveProfileTerm = (group: ProfileGroup, term: string) => {
    updateProfile({ ...profile, [group]: profile[group].filter((entry) => entry !== term) });
  };

  const handleAddPeer = (author: string) => {
    const raw = author.trim();
    if (!raw || profile.peers.length >= (PROFILE_CAPS.peers as number)) return;
    if (peerTerms.has(raw.toLowerCase())) return;
    updateProfile({ ...profile, peers: [...profile.peers, raw] });
  };

  const handleExcludeTerm = (term: string) => {
    const raw = term.trim();
    if (!raw || termMatchesAny(raw, profile.exclude)) return;
    applyExclude(raw);
  };

  const handleExpandPillar = (term: string) => {
    setSeedInput(term);
    setActiveSeed(term);
  };

  const collectOneKeyword = async (term: string, bloggerUrl?: string): Promise<number> => {
    const server = await resolveXhsServer();
    // Blogger cards collect the profile feed itself; everything else
    // is a keyword search. Sort prefs apply to keyword search only.
    const result = bloggerUrl
      ? await callXhsTool(server, 'xhs_collect_blogger', {
          profileUrl: bloggerUrl,
          limit: collectLimit,
          includeComments: true,
          saveToXiaolanshu: true,
        })
      : await callXhsTool(server, 'xhs_collect_keyword', {
          keyword: term,
          limit: collectLimit,
          sort: collectSort,
          includeComments: true,
          saveToXiaolanshu: true,
        });
    return typeof result.collected === 'number' ? result.collected : 0;
  };

  const handleCollect = async (term: string, bloggerUrl?: string) => {
    const keyword = term.trim();
    if (!keyword || collectingTerm || deepDiveLabel) return;
    setCollectingTerm(keyword);
    try {
      const collected = await collectOneKeyword(keyword, bloggerUrl);
      void loadCorpus();
      pushResearchEvent(collected > 0 ? `采集「${keyword}」${collected} 篇` : `采集「${keyword}」无结果`);
      void appAlert(collected > 0 ? `采到 ${collected} 篇，已存入资料库` : '没有采到笔记');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void appAlert(`采集失败：${message.slice(0, 180)}`);
    } finally {
      setCollectingTerm(null);
    }
  };

  const handleCollectMany = async (terms: string[]) => {
    if (terms.length === 0 || collectingTerm || deepDiveLabel) return;
    setActiveSeed(terms[0]);
    let total = 0;
    let failed = 0;
    for (const term of terms) {
      setCollectingTerm(term);
      try {
        total += await collectOneKeyword(term);
      } catch {
        failed += 1;
      }
    }
    setCollectingTerm(null);
    void loadCorpus();
    pushResearchEvent(`批量采集 ${terms.length} 个词共 ${total} 篇`);
    void appAlert(
      failed > 0
        ? `采到 ${total} 篇，${failed} 个词失败`
        : `采到 ${total} 篇，已存入资料库`,
    );
  };

  const parsedSeedTokens = useMemo(() => parseKeywords(seedInput), [seedInput]);

  const bubbleLayout = useMemo(() => {
    const valueOf = (stat: TagStat): number => {
      if (bubbleMetric === 'count') return stat.noteCount;
      if (bubbleMetric === 'likes') return stat.likesMedian;
      if (bubbleMetric === 'collects') return stat.collectsMedian;
      if (bubbleMetric === 'comments') return stat.commentsMedian;
      return stat.heatScore;
    };
    const sorted = [...tagStats].sort((a, b) => valueOf(b) - valueOf(a));
    const max = Math.max(1, ...sorted.map((stat) => valueOf(stat)));
    const width = 800;
    let x = 0;
    let y = 0;
    let rowHeight = 0;
    const placed = sorted.map((stat, index) => {
      const ratio = Math.sqrt(Math.max(0, valueOf(stat)) / max);
      const r = Math.min(96, Math.max(28, 96 * ratio));
      if (x > 0 && x + 2 * r > width) {
        x = 0;
        y += rowHeight + 8;
        rowHeight = 0;
      }
      const cx = x + r;
      const cy = y + r;
      x += 2 * r + 8;
      rowHeight = Math.max(rowHeight, 2 * r);
      return { stat, r, cx, cy, ratio, rank: index + 1 };
    });
    return { placed, height: y + rowHeight };
  }, [tagStats, bubbleMetric]);
  const activeSortLabel = COLLECT_SORT_OPTIONS.find((option) => option.value === collectSort)?.label || '';

  return (
    <div ref={scrollRef} className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl px-10 py-16">
        <p className="text-[11px] uppercase tracking-[0.2em] text-text-tertiary">Direction Radar</p>
        <h1 className="mt-2 text-4xl text-text-primary">寻找新方向</h1>

        <div className="mt-8 flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-tertiary" />
            <input
              value={seedInput}
              onChange={(event) => setSeedInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') handleOneClickFind();
              }}
              placeholder="关键词，多个用逗号分隔"
              className="h-14 w-full rounded-full border border-border bg-surface-primary pl-10 pr-4 text-sm font-medium text-text-primary outline-none transition-colors placeholder:text-text-tertiary focus:border-accent-primary/50"
            />
          </div>
          <button
            type="button"
            onClick={() => void handleExploreHot()}
            disabled={exploringHot || collectingTerm !== null || deepDiveLabel !== null}
            className="inline-flex h-14 shrink-0 items-center gap-1.5 rounded-full bg-accent-primary px-8 text-sm font-bold text-[rgb(var(--color-primary-text))] transition-all hover:opacity-90 active:scale-95 disabled:opacity-40"
          >
            <Compass className="h-4 w-4" />
            {exploringHot ? '加载中' : '一键找'}
          </button>
          <button
            type="button"
            onClick={() => void handleDeepDive()}
            disabled={!seedInput.trim() || collectingTerm !== null || deepDiveLabel !== null}
            className="inline-flex h-14 shrink-0 items-center gap-1.5 rounded-full border border-border px-8 text-sm font-bold text-text-primary transition-all hover:bg-surface-secondary active:scale-95 disabled:opacity-40"
          >
            <Layers className="h-4 w-4" />
            {deepDiveLabel ? '深挖中' : '深挖'}
          </button>
        </div>

        <div className="mt-3 flex items-center gap-4 text-[11px] uppercase tracking-[0.16em] text-text-tertiary">
          <span>有评论的帖子 {formatCount(researchCorpus.length)} 篇</span>
          {parsedSeedTokens.length > 1 ? (
            <span className="text-accent-primary">{parsedSeedTokens.length} 个关键词</span>
          ) : null}
          {loadedAt && !isLoading ? (
            <span>更新 {loadedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          ) : null}
          {isLoading ? <span>加载中…</span> : null}
          {!isLoading && corpusTotal === 0 ? <span>还没有样本</span> : null}
          {!isLoading && researchCorpus.length > 0 && researchCorpus.length < 8 ? (
            <span className="text-accent-primary">样本少</span>
          ) : null}
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-x-7 gap-y-2">
          <button
            type="button"
            onClick={() => setShowCollectSettings((prev) => !prev)}
            aria-expanded={showCollectSettings}
            className="serif-label inline-flex items-center gap-1.5 text-sm text-text-secondary transition-colors hover:text-text-primary"
          >
            采集设置
            <span className="font-sans text-xs font-medium text-text-tertiary">
              {collectLimit} 篇 · {activeSortLabel}
            </span>
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showCollectSettings ? 'rotate-180' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => setShowProfilePanel((prev) => !prev)}
            aria-expanded={showProfilePanel}
            className="serif-label inline-flex items-center gap-1.5 text-sm text-text-secondary transition-colors hover:text-text-primary"
          >
            档案
            {profile.pillars.length + profile.peers.length + profile.exclude.length > 0 ? (
              <span className="font-sans text-xs font-medium text-text-tertiary">
                方向 {profile.pillars.length} · 对标 {profile.peers.length}
                {profile.exclude.length > 0 ? ` · 不做 ${profile.exclude.length}` : ''}
              </span>
            ) : null}
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showProfilePanel ? 'rotate-180' : ''}`} />
          </button>
        </div>

        {showCollectSettings ? (
          <div className="mt-4 space-y-4 border-t border-divider pt-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="serif-label w-16 shrink-0 text-sm text-text-primary">存多少</span>
              {COLLECT_LIMIT_OPTIONS.map((limit) => (
                <button
                  key={limit}
                  type="button"
                  onClick={() => setCollectLimit(limit)}
                  className={
                    limit === collectLimit
                      ? 'rounded-full bg-accent-primary px-3 py-1 text-xs font-bold text-[rgb(var(--color-primary-text))]'
                      : 'rounded-full border border-border px-3 py-1 text-xs font-bold text-text-secondary transition-colors hover:text-text-primary'
                  }
                >
                  {limit}
                </button>
              ))}
              <span className="basis-full pl-16 text-[11px] leading-4 text-text-tertiary">
                按词采集时，每次存进资料库的帖子数（带评论，越多越慢）
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="serif-label w-16 shrink-0 text-sm text-text-primary">扫多少</span>
              {EXPLORE_SAMPLE_OPTIONS.map((sample) => (
                <button
                  key={sample}
                  type="button"
                  onClick={() => setExploreSample(sample)}
                  className={
                    sample === exploreSample
                      ? 'rounded-full bg-accent-primary px-3 py-1 text-xs font-bold text-[rgb(var(--color-primary-text))]'
                      : 'rounded-full border border-border px-3 py-1 text-xs font-bold text-text-secondary transition-colors hover:text-text-primary'
                  }
                >
                  {sample}
                </button>
              ))}
              <span className="basis-full pl-16 text-[11px] leading-4 text-text-tertiary">
                一键找扫过的帖子摘要数；扫完后会自动存其中最热的 20 篇（有评论才存）
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="serif-label w-16 shrink-0 text-sm text-text-primary">排序</span>
              {COLLECT_SORT_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setCollectSort(option.value)}
                  className={
                    option.value === collectSort
                      ? 'rounded-full bg-accent-primary px-3 py-1 text-xs font-bold text-[rgb(var(--color-primary-text))]'
                      : 'rounded-full border border-border px-3 py-1 text-xs font-bold text-text-secondary transition-colors hover:text-text-primary'
                  }
                >
                  {option.label}
                </button>
              ))}
              <span className="basis-full pl-16 text-[11px] leading-4 text-text-tertiary">
                决定先采哪几篇：综合按平台顺序，最热 / 点赞 / 收藏按该数字从高到低
              </span>
            </div>
          </div>
        ) : null}

        {showProfilePanel ? (
          <section className="mt-4 border-t border-divider pt-4">
            <div className="flex justify-end">
              <span className="text-[11px] uppercase tracking-[0.16em] text-text-tertiary">不做优先</span>
            </div>
            <div className="mt-2 space-y-2.5">
              {([
                ['pillars', '方向', '加方向'],
                ['peers', '对标', '加对标'],
                ['exclude', '不做', '不做'],
              ] as const).map(([group, label, placeholder]) => (
                <div key={group} className="flex flex-wrap items-center gap-1.5">
                  <span className="serif-label w-10 shrink-0 text-sm text-text-primary">{label}</span>
                  {profile[group].map((term) => (
                    <span
                      key={term}
                      className="inline-flex items-center gap-0.5 rounded-full border border-border bg-surface-primary py-0.5 pl-2.5 pr-1 text-xs font-medium text-text-primary"
                    >
                      {group === 'pillars' ? (
                        <button type="button" onClick={() => handleExpandPillar(term)} className="transition-colors hover:text-accent-primary">
                          {term}
                        </button>
                      ) : (
                        <span>{term}</span>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveProfileTerm(group, term)}
                        className="rounded-full p-0.5 text-text-tertiary transition-colors hover:text-red-500"
                        aria-label={`删除${term}`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                  <span className="inline-flex items-center gap-0.5 border-b border-border px-0.5 py-0.5">
                    <input
                      value={profileDrafts[group]}
                      onChange={(event) => setProfileDrafts((prev) => ({ ...prev, [group]: event.target.value }))}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') handleAddProfileTerm(group);
                      }}
                      placeholder={placeholder}
                      className="serif-label w-20 bg-transparent text-sm text-text-primary outline-none placeholder:font-normal placeholder:text-text-tertiary"
                    />
                    <button
                      type="button"
                      onClick={() => handleAddProfileTerm(group)}
                      disabled={!profileDrafts[group].trim()}
                      className="rounded-full p-0.5 text-text-tertiary transition-colors hover:text-text-primary disabled:opacity-40"
                      aria-label={`添加${label}`}
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </span>
                </div>
              ))}
            </div>
            {(() => {
              const shown = tagStats.find((entry) => entry.tag === hoverTag)
                || tagStats.find((entry) => entry.tag === activeSeed)
                || bubbleLayout.placed[0]?.stat;
              if (!shown) return null;
              const demand = shown.semantic['追问'] + shown.semantic['行动'];
              return (
                <p className="mt-4 text-center text-sm text-text-secondary">
                  <span className="display-serif-title text-text-primary">{shown.tag}</span>
                  {` · ${shown.noteCount} 篇 · 赞 ${formatCount(shown.likesMedian)} · 藏 ${formatCount(shown.collectsMedian)} · 评论区 ${shown.semanticTotal} 条`}
                  {demand > 0 ? `（追问 ${shown.semantic['追问']} · 行动 ${shown.semantic['行动']}）` : ''}
                </p>
              );
            })()}
          </section>
        ) : null}

        {activeSeed && topicDetail ? (
          <section className="mt-16">
            <div className="flex items-baseline justify-between gap-4 border-b border-divider pb-3">
              <h2 className="display-serif-title text-xl text-text-primary">{activeSeed}</h2>
              <span className="shrink-0 text-xs text-text-secondary">
                {topicDetail.matched.length} 篇{topicDetail.dateRange ? ` · ${topicDetail.dateRange}` : ''}
              </span>
            </div>
            <div className="space-y-8 py-6">
              <div>
                <p className="serif-label text-sm text-text-primary">发什么</p>
                <p className="mt-2 text-sm text-text-secondary">
                  图文 {topicDetail.imageCount} · 视频 {topicDetail.videoCount}
                </p>
                <div className="mt-2 space-y-1.5">
                  {topicDetail.representative.map((item) => (
                    <div key={item.itemId} className="flex items-baseline justify-between gap-3 text-sm">
                      <p className="min-w-0 truncate">
                        <span className="display-serif-title text-text-primary">{String(item.title || '').slice(0, 48)}</span>{' '}
                        <span className="text-xs text-text-tertiary">{item.author}</span>
                      </p>
                      <button
                        type="button"
                        disabled={savingPostId !== null || !item.sourceUrl}
                        title={item.sourceUrl ? '存入资料库（带评论）' : '缺少原文链接'}
                        onClick={() => void handleSaveHotPost({ noteId: item.itemId, title: String(item.title || ''), author: String(item.author || ''), likes: item.likes || 0, url: item.sourceUrl || '' })}
                        className="shrink-0 text-xs font-bold text-accent-primary transition-opacity hover:underline disabled:opacity-40"
                      >
                        {savingPostId === item.itemId ? '存入中' : '存'}
                      </button>
                    </div>
                  ))}
                </div>
                {topicDetail.relatedTopics.length > 0 ? (
                  <p className="mt-2 text-sm text-text-secondary">
                    一起出现：{' '}
                    {topicDetail.relatedTopics.map((tag, index) => (
                      <span key={tag}>
                        {index > 0 ? ' · ' : ''}
                        <button type="button" onClick={() => handleExpandPillar(tag)} className="font-medium text-text-primary transition-colors hover:text-accent-primary">
                          {tag}
                        </button>
                      </span>
                    ))}
                  </p>
                ) : null}
                {topicDetail.topAuthors.length > 0 ? (
                  <p className="mt-1 text-sm text-text-secondary">
                    谁在发：{topicDetail.topAuthors.map(([name, count]) => `${name} ${count} 篇`).join(' · ')}
                  </p>
                ) : null}
              </div>
              <div>
                <p className="serif-label text-sm text-text-primary">看什么</p>
                <div className="mt-2 space-y-1.5">
                  {topicDetail.mostViewed.map((item) => (
                    <p key={item.itemId} className="flex items-baseline justify-between gap-4 text-sm">
                      <span className="display-serif-title min-w-0 truncate text-text-primary">{String(item.title || '').slice(0, 48)}</span>
                      <span className="shrink-0 text-xs text-text-tertiary">赞 {formatCount(item.likes || 0)} · 藏 {formatCount(item.collects || 0)}</span>
                      <button
                        type="button"
                        disabled={savingPostId !== null || !item.sourceUrl}
                        title={item.sourceUrl ? '存入资料库（带评论）' : '缺少原文链接'}
                        onClick={() => void handleSaveHotPost({ noteId: item.itemId, title: String(item.title || ''), author: String(item.author || ''), likes: item.likes || 0, url: item.sourceUrl || '' })}
                        className="shrink-0 text-xs font-bold text-accent-primary transition-opacity hover:underline disabled:opacity-40"
                      >
                        {savingPostId === item.itemId ? '存入中' : '存'}
                      </button>
                    </p>
                  ))}
                </div>
                <p className="mt-2 text-xs text-text-tertiary">
                  通常 · 赞 {formatCount(topicDetail.likesMedian)} · 藏 {formatCount(topicDetail.collectsMedian)} · 评论 {formatCount(topicDetail.commentsMedian)}
                </p>
              </div>
              <div>
                <p className="serif-label text-sm text-text-primary">说什么</p>
                {topicDetail.semanticTotal > 0 ? (
                  <>
                    <p className="mt-2 text-sm text-text-secondary">
                      评论 {topicDetail.semanticTotal} 条 ·{' '}
                      {COMMENT_CATEGORIES.map((category) => ({ category, count: topicDetail.semantic[category] }))
                        .filter((entry) => entry.count > 0)
                        .sort((a, b) => b.count - a.count)
                        .slice(0, 4)
                        .map((entry) => `${entry.category} ${entry.count}`)
                        .join(' · ')}
                    </p>
                    {topicDetail.commentThemes.length > 0 ? (
                      <p className="mt-2 text-sm text-text-secondary">
                        主题：{' '}
                        {topicDetail.commentThemes.map((theme, index) => (
                          <span key={theme}>
                            {index > 0 ? ' · ' : ''}
                            <button type="button" onClick={() => handleExpandPillar(theme)} className="font-medium text-text-primary transition-colors hover:text-accent-primary">
                              {theme}
                            </button>
                          </span>
                        ))}
                      </p>
                    ) : null}
                    {topicDetail.askSamples.map((sample, index) => (
                      <p key={`ask-${index}`} className="mt-2 text-sm leading-6 text-text-secondary">
                        追问：“{sample.text}”{sample.author ? <span className="text-xs text-text-tertiary"> — {sample.author}</span> : null}
                      </p>
                    ))}
                    {topicDetail.actionSamples.map((sample, index) => (
                      <p key={`act-${index}`} className="mt-1 text-sm leading-6 text-text-secondary">
                        行动：“{sample.text}”{sample.author ? <span className="text-xs text-text-tertiary"> — {sample.author}</span> : null}
                      </p>
                    ))}
                  </>
                ) : (
                  <p className="mt-2 text-sm text-text-tertiary">评论暂无样本。</p>
                )}
              </div>
            </div>
          </section>
        ) : null}

        {activeSeed ? (
          <section className="mt-16">
            <div className="flex items-center gap-2 border-b border-divider pb-3">
              <TrendingUp className="h-4 w-4 text-accent-primary" />
              <h2 className="text-base text-text-primary">相关</h2>
            </div>
            {candidates.length === 0 ? (
              <div className="py-12 text-center">
                <p className="text-sm text-text-tertiary">还没有相关笔记。</p>
                <button
                  type="button"
                  onClick={() => void handleCollect(activeSeed)}
                  disabled={collectingTerm !== null || deepDiveLabel !== null}
                  className="mt-4 inline-flex h-10 items-center gap-1.5 rounded-full bg-accent-primary px-5 text-sm font-bold text-[rgb(var(--color-primary-text))] transition-all hover:opacity-90 active:scale-95 disabled:opacity-40"
                >
                  <Copy className="h-4 w-4" />
                  {collectingTerm === activeSeed ? '采集中' : '一键找'}
                </button>
              </div>
            ) : (
              <div className="divide-y divide-border">
                {candidates.map((candidate) => {
                  const isWatched = watchedSeeds.has(candidate.term.trim().toLowerCase());
                  const isPeer = candidate.kind === 'author' && peerTerms.has(candidate.term.trim().toLowerCase());
                  return (
                    <div key={`${candidate.kind}-${candidate.term}`} className="flex items-start gap-4 py-5">
                      <div className="min-w-0 flex-1">
                        <p className="truncate">
                          <button
                            type="button"
                            onClick={() => handleExpandPillar(candidate.term)}
                            className="display-serif-title text-base text-text-primary transition-colors hover:text-accent-primary"
                          >
                            {candidate.term}
                          </button>
                          <span className="ml-2 text-[11px] uppercase tracking-[0.14em] text-text-tertiary">
                            {candidate.kind === 'seed' ? '种子' : candidate.kind === 'tag' ? '话题' : '博主'}
                          </span>
                          {termMatchesAny(candidate.term, profile.pillars) ? (
                            <span className="ml-2 text-[11px] font-bold text-accent-primary">方向内</span>
                          ) : null}
                        </p>
                        <p className="mt-1 text-xs text-text-secondary">
                          {candidate.noteCount} 篇 · 赞 {formatCount(candidate.avgLikes)} · 藏 {formatCount(candidate.avgCollects)} · 藏/赞 {candidate.collectRatio ? candidate.collectRatio.toFixed(2) : '—'}
                          {candidate.topTitle ? ` · 代表作：${candidate.topTitle}` : ''}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-3 pt-0.5">
                        <button
                          type="button"
                          onClick={() => void handleCollect(candidate.term, candidate.kind === 'author' ? candidate.authorUrl : undefined)}
                          disabled={collectingTerm !== null || deepDiveLabel !== null}
                          className="text-xs font-bold text-accent-primary transition-opacity hover:underline disabled:opacity-50"
                        >
                          {collectingTerm === candidate.term ? '采集中' : '采集'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleTrack(candidate.term)}
                          disabled={isWatched}
                          className="inline-flex items-center gap-0.5 text-xs font-bold text-text-secondary transition-colors hover:text-text-primary disabled:opacity-50"
                        >
                          {isWatched ? <Check className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                          {isWatched ? '已追踪' : '追踪'}
                        </button>
                        {candidate.kind === 'author' ? (
                          <button
                            type="button"
                            onClick={() => handleAddPeer(candidate.term)}
                            disabled={isPeer}
                            className="text-xs font-bold text-text-secondary transition-colors hover:text-text-primary disabled:opacity-50"
                          >
                            {isPeer ? '已对标' : '对标'}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => handleExcludeTerm(candidate.term)}
                          className="text-xs font-bold text-text-tertiary transition-colors hover:text-red-500"
                        >
                          不做
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        {exploreTerms && exploreTerms.length > 0 ? (
          <section className="mt-16">
            <div className="flex items-baseline justify-between gap-4 border-b border-divider pb-3">
              <h2 className="text-base text-text-primary">全网热搜</h2>
              <button
                type="button"
                onClick={() => setExploreTerms(null)}
                className="text-xs font-bold text-text-tertiary transition-colors hover:text-text-primary"
              >
                收起
              </button>
            </div>
            {exploreHashtags.length > 0 ? (
              <p className="mt-4 text-sm text-text-secondary">
                话题线索：{' '}
                {exploreHashtags.map((tag, index) => (
                  <span key={tag}>
                    {index > 0 ? ' · ' : ''}
                    <button type="button" onClick={() => handleExpandPillar(tag)} className="font-medium text-text-primary transition-colors hover:text-accent-primary">
                      #{tag}
                    </button>
                  </span>
                ))}
              </p>
            ) : null}
            {exploreProgress ? (
              <p className="mt-3 text-sm text-text-secondary">{exploreProgress}…</p>
            ) : null}
            <div className="divide-y divide-border">
              {exploreTerms.map((term, index) => (
                <div key={`${term}-${index}`} className="flex items-center gap-3 py-2.5">
                  <span className="serif-label w-6 shrink-0 text-sm text-text-tertiary">{index + 1}</span>
                  <button
                    type="button"
                    onClick={() => handleExpandPillar(term)}
                    className="display-serif-title min-w-0 flex-1 truncate text-left text-base text-text-primary transition-colors hover:text-accent-primary"
                  >
                    {term}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCollect(term)}
                    disabled={collectingTerm !== null || deepDiveLabel !== null}
                    className="shrink-0 text-xs font-bold text-accent-primary transition-opacity hover:underline disabled:opacity-50"
                  >
                    {collectingTerm === term ? '采集中' : '采集'}
                  </button>
                </div>
              ))}
            </div>
            {exploreNotes.length > 0 ? (
              <>
                <p className="serif-label mt-6 text-sm text-text-primary">当下最热的帖子</p>
                <div className="mt-2 divide-y divide-border">
                  {exploreNotes.map((post) => (
                    <div key={post.noteId} className="flex items-center gap-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="display-serif-title truncate text-base text-text-primary">{post.title || post.noteId}</p>
                        <p className="mt-0.5 text-xs text-text-tertiary">
                          {post.author ? `${post.author} · ` : ''}赞 {formatCount(post.likes)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleSaveHotPost(post)}
                        disabled={savingPostId !== null || storedPostIds.includes(post.noteId)}
                        className="shrink-0 text-xs font-bold text-accent-primary transition-opacity hover:underline disabled:opacity-50"
                      >
                        {savingPostId === post.noteId ? '存入中' : storedPostIds.includes(post.noteId) ? '已存' : '存'}
                      </button>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </section>
        ) : null}

        {tagStats.length > 0 ? (
          <section className="mt-16">
            <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-divider pb-3">
              <h2 className="text-base text-text-primary">资料库里最热的</h2>
              <div className="flex items-center gap-1">
                {([
                  ['comprehensive', '综合'],
                  ['count', '篇数'],
                  ['likes', '点赞'],
                  ['collects', '收藏'],
                  ['comments', '评论'],
                ] as const).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setBubbleMetric(value)}
                    className={
                      value === bubbleMetric
                        ? 'rounded-full bg-accent-primary px-2.5 py-1 text-[11px] font-bold text-[rgb(var(--color-primary-text))]'
                        : 'rounded-full px-2.5 py-1 text-[11px] font-bold text-text-tertiary transition-colors hover:text-text-primary'
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="relative mx-auto mt-8 w-full max-w-[800px]" style={{ height: bubbleLayout.height }}>
              {bubbleLayout.placed.map(({ stat, r, cx, cy, ratio, rank }) => (
                <button
                  key={stat.tag}
                  type="button"
                  title={stat.tag}
                  aria-label={`${stat.tag} ${stat.noteCount} 篇`}
                  onClick={() => handleExpandPillar(stat.tag)}
                  onMouseEnter={() => setHoverTag(stat.tag)}
                  onMouseLeave={() => setHoverTag(null)}
                  onFocus={() => setHoverTag(stat.tag)}
                  onBlur={() => setHoverTag(null)}
                  style={{
                    left: cx - r,
                    top: cy - r,
                    width: 2 * r,
                    height: 2 * r,
                    background: rank === 1 ? '#d61b36' : `rgba(214,27,54,${(0.1 + 0.5 * ratio).toFixed(2)})`,
                    border: '1px solid rgba(214,27,54,0.35)',
                    color: rank === 1 || ratio > 0.55 ? '#ffffff' : '#8f0f24',
                    opacity: activeSeed && stat.tag !== activeSeed ? 0.5 : 1,
                    zIndex: stat.tag === activeSeed ? 2 : 1,
                    boxShadow: stat.tag === activeSeed ? '0 0 0 2px #ffffff, 0 0 0 4.5px #d61b36' : undefined,
                    transition:
                      'left .45s cubic-bezier(.22,1,.68,1), top .45s cubic-bezier(.22,1,.68,1), width .45s cubic-bezier(.22,1,.68,1), height .45s cubic-bezier(.22,1,.68,1), opacity .3s ease, transform .25s ease, background-color .3s ease',
                  }}
                  className="absolute flex flex-col items-center justify-center rounded-full p-2 text-center outline-none hover:scale-105 focus-visible:scale-105"
                >
                  <span className={`display-serif-title max-w-full break-all leading-tight ${r >= 56 ? 'text-base' : r >= 38 ? 'text-sm' : 'text-xs'}`}>
                    {stat.tag}
                  </span>
                  {r >= 30 ? <span className="mt-0.5 text-[10px] opacity-80">{stat.noteCount} 篇</span> : null}
                </button>
              ))}
            </div>
          </section>
        ) : null}



        <section className="mt-16">
          <div className="border-b border-divider pb-3">
            <h2 className="text-base text-text-primary">追踪</h2>
          </div>
          {watchedStats.length === 0 ? (
            <p className="py-8 text-center text-sm text-text-tertiary">还没有追踪的方向。</p>
          ) : (
            <div className="divide-y divide-border">
              {watchedStats.map(({ entry, summary }) => (
                <div key={entry.seed} className="flex items-center gap-4 py-4">
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => handleExpandPillar(entry.seed)}
                      className="display-serif-title truncate text-left text-base text-text-primary transition-colors hover:text-accent-primary"
                    >
                      {entry.seed}
                    </button>
                    <p className="mt-0.5 text-xs text-text-tertiary">
                      {summary.noteCount} 篇 · 赞 {formatCount(summary.avgLikes)} · 藏 {formatCount(summary.avgCollects)}
                      {summary.topTitle ? ` · 代表作：${summary.topTitle}` : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCollect(entry.seed)}
                    disabled={collectingTerm !== null || deepDiveLabel !== null}
                    className="shrink-0 text-xs font-bold text-accent-primary transition-opacity hover:underline disabled:opacity-50"
                  >
                    {collectingTerm === entry.seed ? '采集中' : '采集'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleUntrack(entry.seed)}
                    className="shrink-0 rounded-md p-1.5 text-text-tertiary transition-colors hover:bg-surface-secondary hover:text-red-500"
                    title="取消追踪"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
