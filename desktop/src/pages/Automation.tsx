import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Compass, Copy, Layers, Plus, Search, Trash2, TrendingUp } from 'lucide-react';
import { appAlert } from '../utils/appDialogs';
import type { KnowledgeCatalogSummary } from '../features/knowledge/knowledgeModel';

// 方向雷达 (Direction Radar): replaces the old scheduled-jobs Automation UI.
// Input a seed (keyword / category / blogger name), expand it into candidate
// directions from the local knowledge corpus (co-occurring tags and authors,
// ranked by sample size and collect ratio), then track the ones worth
// watching. Collection itself stays with the XHS MCP tools; the button on
// each card copies a ready-to-paste collection instruction for the agent.

interface AutomationProps {
  isActive?: boolean;
  onOpenRedClawSession?: (sessionId: string) => void;
}

interface DirectionCandidate {
  term: string;
  kind: 'seed' | 'tag' | 'author';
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
    noteCount,
    avgLikes,
    avgCollects,
    collectRatio: totalLikes > 0 ? totalCollects / totalLikes : 0,
    topTitle: top ? String(top.title || '').slice(0, 60) : '',
  };
}

function expandDirections(
  items: KnowledgeCatalogSummary[],
  seed: string,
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

  return candidates.sort((a, b) =>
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

  const loadCorpus = useCallback(async () => {
    setIsLoading(true);
    try {
      const response = await (window.ipcRenderer.knowledge.listPage as (args: unknown) => Promise<{ items?: KnowledgeCatalogSummary[]; total?: number }>)({
        cursor: null,
        limit: 200,
        kind: null,
        sort: 'likes-desc',
      });
      setCorpus(Array.isArray(response?.items) ? response.items : []);
      setCorpusTotal(typeof response?.total === 'number' ? response.total : 0);
    } catch {
      setCorpus([]);
      setCorpusTotal(0);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isActive) void loadCorpus();
  }, [isActive, loadCorpus]);

  const candidates = useMemo(
    () => (activeSeed ? expandDirections(corpus, activeSeed) : []),
    [corpus, activeSeed],
  );

  const watchedStats = useMemo(
    () => watched.map((entry) => ({
      entry,
      summary: summarizeCandidate(entry.seed, 'seed', corpus.filter((item) => itemMatchesSeed(item, entry.seed))),
    })),
    [watched, corpus],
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

  const handleCopyCollectPrompt = async (term: string) => {
    const prompt = `用 XHS MCP 的 xhs_collect_keyword 采集关键词"${term}"前 10 条笔记（带评论，saveToXiaolanshu=true 存入小蓝书知识库），然后汇总这个方向的热度、供给缺口和评论痛点。`;
    try {
      await navigator.clipboard.writeText(prompt);
      void appAlert('采集指令已复制，去对话里粘贴给 Agent 即可。');
    } catch {
      void appAlert(`复制失败，指令如下：\n${prompt}`);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl px-6 py-8">
        <p className="text-[11px] uppercase tracking-[0.2em] text-text-tertiary">Direction Radar</p>
        <h1 className="mt-2 text-3xl text-text-primary">寻找新方向</h1>

        <div className="mt-6 flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-tertiary" />
            <input
              value={seedInput}
              onChange={(event) => setSeedInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') handleExpand();
              }}
              placeholder="关键词或博主名"
              className="h-11 w-full rounded-full border border-border bg-surface-primary pl-10 pr-4 text-sm font-medium text-text-primary outline-none transition-colors placeholder:text-text-tertiary focus:border-accent-primary/50"
            />
          </div>
          <button
            type="button"
            onClick={handleExpand}
            disabled={!seedInput.trim() || isLoading}
            className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-accent-primary px-5 text-sm font-bold text-[rgb(var(--color-primary-text))] transition-all hover:opacity-90 active:scale-95 disabled:opacity-40"
          >
            <Compass className="h-4 w-4" />
            找方向
          </button>
        </div>

        <div className="mt-3 flex items-center gap-4 text-[11px] uppercase tracking-[0.16em] text-text-tertiary">
          <span>{formatCount(corpusTotal)} 篇</span>
          <span>追踪 {watched.length}</span>
          {isLoading ? <span>加载中…</span> : null}
        </div>

        {activeSeed ? (
          <section className="mt-8">
            <div className="flex items-center gap-2 border-b border-divider pb-3">
              <TrendingUp className="h-4 w-4 text-accent-primary" />
              <h2 className="text-base text-text-primary">{activeSeed}</h2>
            </div>
            {candidates.length === 0 ? (
              <p className="py-10 text-center text-sm text-text-tertiary">
                还没有相关笔记。
              </p>
            ) : (
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {candidates.map((candidate) => {
                  const isWatched = watchedSeeds.has(candidate.term.trim().toLowerCase());
                  return (
                    <article
                      key={`${candidate.kind}-${candidate.term}`}
                      className="rounded-xl border border-border bg-surface-primary p-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-[10px] uppercase tracking-[0.18em] text-text-tertiary">
                            {candidate.kind === 'seed' ? '种子' : candidate.kind === 'tag' ? '标签' : '博主'}
                          </p>
                          <h3 className="mt-1 truncate text-base text-text-primary">{candidate.term}</h3>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleTrack(candidate.term)}
                          disabled={isWatched}
                          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] font-bold text-text-secondary transition-colors hover:border-accent-primary/40 hover:text-text-primary disabled:opacity-50"
                        >
                          {isWatched ? <Check className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                          {isWatched ? '已追踪' : '追踪'}
                        </button>
                      </div>
                      <div className="mt-3 flex items-center gap-4 text-xs text-text-secondary">
                        <span>{candidate.noteCount} 篇</span>
                        <span>赞 {formatCount(candidate.avgLikes)}</span>
                        <span>藏 {formatCount(candidate.avgCollects)}</span>
                        <span className="inline-flex items-center gap-1">
                          <Layers className="h-3 w-3" />
                          藏/赞 {candidate.collectRatio ? candidate.collectRatio.toFixed(2) : '—'}
                        </span>
                      </div>
                      {candidate.topTitle ? (
                        <p className="mt-2 truncate text-xs text-text-tertiary">代表作：{candidate.topTitle}</p>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => void handleCopyCollectPrompt(candidate.term)}
                        className="mt-3 inline-flex items-center gap-1 text-[11px] font-bold text-accent-primary hover:underline"
                      >
                        <Copy className="h-3 w-3" />
                        采集
                      </button>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        <section className="mt-10">
          <div className="flex items-center justify-between border-b border-divider pb-3">
            <h2 className="text-base text-text-primary">追踪</h2>
            
          </div>
          {watchedStats.length === 0 ? (
            <p className="py-8 text-center text-sm text-text-tertiary">
              还没有追踪的方向。
            </p>
          ) : (
            <div className="divide-y divide-border">
              {watchedStats.map(({ entry, summary }) => (
                <div key={entry.seed} className="flex items-center gap-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-text-primary">{entry.seed}</p>
                    <p className="mt-0.5 text-xs text-text-tertiary">
                      {summary.noteCount} 篇 · 赞 {formatCount(summary.avgLikes)} · 藏 {formatCount(summary.avgCollects)}
                      {summary.topTitle ? ` · 代表作：${summary.topTitle}` : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyCollectPrompt(entry.seed)}
                    className="inline-flex shrink-0 items-center gap-1 text-[11px] font-bold text-accent-primary hover:underline"
                  >
                    <Copy className="h-3 w-3" />
                    采集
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
