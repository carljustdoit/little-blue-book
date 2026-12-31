import {
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type SetStateAction,
  useEffect,
  useState,
} from 'react';
import { Database, Minus, Moon, PanelLeft, Search, Square, Sun, X } from 'lucide-react';

type ResearchEvent = { at: number; text: string };

function loadResearchEvents(): ResearchEvent[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem('xiaolanshu.research-events') || '[]');
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry.text === 'string') : [];
  } catch {
    return [];
  }
}
import { clsx } from 'clsx';
import { APP_BRAND } from '../../config/brand';
import type { ThemeMode } from '../../config/theme';
import { useI18n } from '../../i18n';
import type { ImmersiveMode } from './types';

export type AppTitleBarPlatform = 'mac' | 'windows' | null;

export function getAppTitleBarPlatform(): AppTitleBarPlatform {
  if (typeof navigator === 'undefined') return null;
  const platform = navigator.platform || '';
  const userAgent = navigator.userAgent || '';
  if (/\bMac\b/i.test(platform) || /\bMac OS X\b/i.test(userAgent)) return 'mac';
  if (/\bWin/i.test(platform) || /\bWindows\b/i.test(userAgent)) return 'windows';
  return null;
}

type AppTitleBarProps = {
  immersiveMode: ImmersiveMode;
  enabled: boolean;
  platform: AppTitleBarPlatform;
  content: ReactNode;
  isSidebarCollapsed: boolean;
  toggleSidebarCollapsed: () => void;
  openGlobalSearch: () => void;
  openCurrentReleaseNotes: () => void;
  showUpdateButton: boolean;
  notificationDrawerOpen: boolean;
  unreadNotificationCount: number;
  toggleNotificationDrawer: () => void;
  themeMode: ThemeMode;
  setManualThemeMode: Dispatch<SetStateAction<ThemeMode>>;
  extraActions: ReactNode;
};

export function AppTitleBar({
  immersiveMode,
  enabled,
  platform,
  content,
  isSidebarCollapsed,
  toggleSidebarCollapsed,
  openGlobalSearch,
  openCurrentReleaseNotes,
  showUpdateButton,
  themeMode,
  setManualThemeMode,
  extraActions,
}: AppTitleBarProps) {
  const { t } = useI18n();
  const [dataOpen, setDataOpen] = useState(false);
  const [dataStats, setDataStats] = useState<{ total: number; commented: number; updated: string } | null>(null);
  const [researchEvents, setResearchEvents] = useState<ResearchEvent[]>([]);

  useEffect(() => {
    if (!dataOpen) return;
    setResearchEvents(loadResearchEvents());
    let cancelled = false;
    void (async () => {
      try {
        const response = await (window.ipcRenderer.knowledge.listPage as (args: unknown) => Promise<{
          items?: Array<Record<string, unknown>>;
          total?: number;
        }>)({ cursor: null, limit: 200, kind: null, sort: 'likes-desc' });
        if (cancelled || !response) return;
        const items = Array.isArray(response.items) ? response.items : [];
        const latest = items.reduce((max, item) => Math.max(max, Number(item.updatedAt || 0) || 0), 0);
        setDataStats({
          total: typeof response.total === 'number' ? response.total : items.length,
          commented: items.filter((item) => Number(item.commentsCount || 0) > 0).length,
          updated: latest
            ? new Date(latest < 100000000000 ? latest * 1000 : latest).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
            : '',
        });
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
  }, [dataOpen]);

  if (!enabled) return null;

  const startWindowDrag = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button,a,input,textarea,select,[role="button"],[data-no-window-drag]')) return;
    event.preventDefault();
    void window.ipcRenderer.windowControls.startDragging().catch((error) => {
      console.warn(`[${APP_BRAND.displayName}] failed to start window drag:`, error);
    });
  };

  const toggleWindowMaximize = () => {
    void window.ipcRenderer.windowControls.toggleMaximize().catch((error) => {
      console.warn(`[${APP_BRAND.displayName}] failed to toggle window maximize:`, error);
    });
  };

  const handleTitleBarDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (platform !== 'windows' || event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button,a,input,textarea,select,[role="button"],[data-no-window-drag]')) return;
    toggleWindowMaximize();
  };

  return (
    <header
      data-tauri-drag-region
      data-platform={platform ?? undefined}
      onMouseDown={startWindowDrag}
      onDoubleClick={handleTitleBarDoubleClick}
      className={clsx(
        'app-titlebar shrink-0',
        platform === 'windows' && 'app-titlebar--windows',
        immersiveMode === 'dark' && 'app-titlebar--dark',
      )}
    >
      <div data-tauri-drag-region className="app-titlebar-controls">
        <button
          type="button"
          onClick={toggleSidebarCollapsed}
          className="app-titlebar-sidebar-toggle"
          title={isSidebarCollapsed ? t('layout.expandSidebar') : t('layout.collapseSidebar')}
          aria-label={isSidebarCollapsed ? t('layout.expandSidebar') : t('layout.collapseSidebar')}
          data-sidebar-state={isSidebarCollapsed ? 'collapsed' : 'expanded'}
          data-no-window-drag
        >
          <PanelLeft className="w-[15px] h-[15px]" strokeWidth={1.7} />
        </button>
        <button
          type="button"
          onClick={openGlobalSearch}
          className="app-titlebar-sidebar-toggle"
          title="搜索"
          aria-label="搜索"
          data-no-window-drag
        >
          <Search className="w-[15px] h-[15px]" strokeWidth={1.7} />
        </button>
        {showUpdateButton && (
          <button
            type="button"
            onClick={openCurrentReleaseNotes}
            className="app-titlebar-update-button"
            title={t('layout.softwareUpdate')}
            aria-label={t('layout.softwareUpdate')}
            data-no-window-drag
          >
            {t('layout.installUpdate')}
          </button>
        )}
      </div>
      <div data-tauri-drag-region className="app-titlebar-title">
        {content}
      </div>
      <div className="app-titlebar-actions">
        {extraActions}
        <div className="relative inline-flex">
          <button
            type="button"
            onClick={() => setDataOpen((prev) => !prev)}
            className="app-titlebar-button"
            title="数据状态"
            aria-label="数据状态"
            data-no-window-drag
          >
            <Database className="w-[13px] h-[13px]" strokeWidth={1.75} />
          </button>
          {dataOpen && (
            <div className="absolute right-0 top-[calc(100%+8px)] z-50 w-72 rounded-xl border border-border bg-surface-elevated p-4 text-left shadow-xl">
              <p className="text-[13px] font-bold text-text-primary">数据状态</p>
              <div className="mt-3 space-y-1.5 text-xs text-text-secondary">
                <p>资料库 {dataStats ? `${dataStats.total} 篇` : '…'}</p>
                <p>有评论的帖子 {dataStats ? `${dataStats.commented} 篇` : '…'}</p>
                {dataStats?.updated ? <p>更新 {dataStats.updated}</p> : null}
              </div>
              <p className="mt-4 text-[11px] font-bold uppercase tracking-wider text-text-tertiary">最近</p>
              {researchEvents.length > 0 ? (
                <div className="mt-2 space-y-1.5">
                  {researchEvents.slice(0, 6).map((event, index) => (
                    <p key={`${event.at}-${index}`} className="text-xs leading-5 text-text-secondary">
                      <span className="text-text-tertiary">
                        {new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>{' '}
                      {event.text}
                    </p>
                  ))}
                </div>
              ) : (
                <p className="mt-2 text-xs text-text-tertiary">暂无记录</p>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setManualThemeMode((prev) => prev === 'dark' ? 'light' : 'dark')}
          className="app-titlebar-button"
          title={themeMode === 'dark' ? t('layout.switchToLight') : t('layout.switchToDark')}
          aria-label={themeMode === 'dark' ? t('layout.switchToLight') : t('layout.switchToDark')}
        >
          {themeMode === 'dark'
            ? <Sun className="w-[13px] h-[13px]" strokeWidth={1.75} />
            : <Moon className="w-[13px] h-[13px]" strokeWidth={1.75} />}
        </button>
        {platform === 'windows' && (
          <div className="app-titlebar-window-controls" data-no-window-drag>
            <button
              type="button"
              onClick={() => {
                void window.ipcRenderer.windowControls.minimize();
              }}
              className="app-titlebar-window-button"
              title="最小化"
              aria-label="最小化"
              data-no-window-drag
            >
              <Minus className="h-[14px] w-[14px]" strokeWidth={1.8} />
            </button>
            <button
              type="button"
              onClick={toggleWindowMaximize}
              className="app-titlebar-window-button"
              title="最大化"
              aria-label="最大化"
              data-no-window-drag
            >
              <Square className="h-[11px] w-[11px]" strokeWidth={1.8} />
            </button>
            <button
              type="button"
              onClick={() => {
                void window.ipcRenderer.windowControls.close();
              }}
              className="app-titlebar-window-button app-titlebar-window-button--close"
              title="关闭"
              aria-label="关闭"
              data-no-window-drag
            >
              <X className="h-[14px] w-[14px]" strokeWidth={1.8} />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
