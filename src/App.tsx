import React, { useState, useMemo, useRef, useEffect } from 'react';
import JSZip from 'jszip';
import {
  Download,
  FolderDown,
  FileArchive,
  FileText,
  Trash2,
  CheckSquare,
  Square,
  RefreshCw,
  Upload,
  Play,
  Music,
  Film,
  Search,
  AlertCircle,
  CheckCircle2,
  Sliders,
  FolderArchive as FolderArchiveIcon,
  Edit2,
  Plus,
  Image as ImageIcon,
  Tv,
  Copy,
  Check,
  Folder,
  Clock,
  Link2,
  ExternalLink,
} from 'lucide-react';
import {
  QueueItem,
  BatchConfig,
  BatchTab,
  ChannelTimeRange,
  ChannelContentType,
  ChannelSummary,
  VideoResolution,
  AudioFormat,
  DownloadMediaMode,
  NamingPattern,
  NumberPadding,
  TranscriptFormat,
  buildFormattedFilename,
  buildTabZipBaseName,
  formatDuration,
  formatPakistanTime,
  sanitizeFilePart,
  toCleanContinuousText,
  createDefaultBatchConfig,
  createDefaultBatchTab,
  SAMPLE_BULK_URLS,
  SAMPLE_CHANNEL_URLS,
} from './types';
import { TranscriptModal } from './components/TranscriptModal';
import { BatchTabsBar } from './components/BatchTabsBar';

function formatSrtFromSegments(segments: { start: number; duration: number; text: string }[]): string {
  const fmt = (seconds: number) => {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    const ms = Math.floor((seconds % 1) * 1000);
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };
  return segments
    .map((seg, idx) => `${idx + 1}\n${fmt(seg.start)} --> ${fmt(seg.start + Math.max(seg.duration, 1.5))}\n${seg.text.trim()}\n`)
    .join('\n');
}

const VIDEO_RESOLUTION_LADDER: VideoResolution[] = ['2160p', '1440p', '1080p', '720p', '480p', '360p'];

function getResolutionStepDownLadder(startRes: VideoResolution): VideoResolution[] {
  const normalized: VideoResolution = startRes === 'best' ? '2160p' : startRes;
  const startIdx = VIDEO_RESOLUTION_LADDER.indexOf(normalized);
  if (startIdx === -1) return ['1080p', '720p', '480p', '360p'];
  return VIDEO_RESOLUTION_LADDER.slice(startIdx);
}

const TABS_STORAGE_KEY = 'streamvault_tabs_v2';
const ACTIVE_TAB_STORAGE_KEY = 'streamvault_active_tab_v2';

function loadPersistedTabs(): BatchTab[] {
  if (typeof window === 'undefined') return [createDefaultBatchTab('batch-1', 'Batch 1')];
  try {
    const raw = window.localStorage.getItem(TABS_STORAGE_KEY);
    if (!raw) return [createDefaultBatchTab('batch-1', 'Batch 1')];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return [createDefaultBatchTab('batch-1', 'Batch 1')];
    }
    const defaultCfg = createDefaultBatchConfig();
    return parsed.map((t: any, idx: number) => ({
      ...createDefaultBatchTab(String(t.id || `batch-${idx + 1}`), String(t.name || `Batch ${idx + 1}`), t.tabType === 'channel' ? 'channel' : 'links'),
      ...t,
      config: { ...defaultCfg, ...(t.config || {}) },
      queue: Array.isArray(t.queue)
        ? t.queue.map((q: any) => ({
            ...q,
            status: q.status === 'completed' ? 'completed' : 'idle',
            progress: q.status === 'completed' ? 100 : 0,
          }))
        : [],
      extractedChannels: Array.isArray(t.extractedChannels) ? t.extractedChannels : [],
      isResolving: false,
      isBatchRunning: false,
    }));
  } catch {
    return [createDefaultBatchTab('batch-1', 'Batch 1')];
  }
}

function loadPersistedActiveTabId(initialTabs: BatchTab[]): string {
  if (typeof window === 'undefined') return initialTabs[0]?.id || 'batch-1';
  try {
    const saved = window.localStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
    if (saved && initialTabs.some((t) => t.id === saved)) return saved;
  } catch {
    // ignore storage errors
  }
  return initialTabs[0]?.id || 'batch-1';
}

function getEmptyChannelFolders(tab: BatchTab): ChannelSummary[] {
  if (tab.tabType !== 'channel' || !tab.config.includeEmptyChannelFolders) return [];
  const channelsWithSelectedFiles = new Set(
    tab.queue
      .filter((q) => q.selected && q.valid && q.videoId && q.channelFolderName)
      .map((q) => q.channelFolderName as string)
  );
  return (tab.extractedChannels || []).filter(
    (ch) => ch.channelFolderName && !channelsWithSelectedFiles.has(ch.channelFolderName)
  );
}

export default function App() {
  // Batches / Tabs state (Persisted to localStorage so state survives tab suspension/reloads)
  const [tabs, setTabs] = useState<BatchTab[]>(() => loadPersistedTabs());
  const [activeTabId, setActiveTabId] = useState<string>(() => loadPersistedActiveTabId(tabs));

  // Filter & Search states
  const [filterType, setFilterType] = useState<'all' | 'shorts' | 'videos' | 'completed'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [inspectingItem, setInspectingItem] = useState<QueueItem | null>(null);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Global processing state across all tabs
  const [isProcessingAllTabs, setIsProcessingAllTabs] = useState(false);
  const [allTabsProgressText, setAllTabsProgressText] = useState('');
  const [allTabsProgress, setAllTabsProgress] = useState(0);

  // Active tab inline renaming, clipboard, & manual links for empty channels
  const [isRenamingActiveTab, setIsRenamingActiveTab] = useState(false);
  const [activeTabNameDraft, setActiveTabNameDraft] = useState('');
  const [copiedChannelLinks, setCopiedChannelLinks] = useState(false);
  const [manualLinksDrafts, setManualLinksDrafts] = useState<Record<string, string>>({});
  const [resolvingEmptyChannelKey, setResolvingEmptyChannelKey] = useState<string | null>(null);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [localCacheBytes, setLocalCacheBytes] = useState<number>(0);

  // Persist tabs & activeTabId safely to localStorage (only when non-pristine so Clear History leaves 0 bytes)
  useEffect(() => {
    try {
      const isSinglePristineTab =
        tabs.length === 1 &&
        tabs[0].id === 'batch-1' &&
        tabs[0].name === 'Batch 1' &&
        tabs[0].tabType === 'links' &&
        tabs[0].rawInput === '' &&
        tabs[0].queue.length === 0 &&
        (!tabs[0].extractedChannels || tabs[0].extractedChannels.length === 0);

      if (isSinglePristineTab) {
        window.localStorage.removeItem(TABS_STORAGE_KEY);
        window.localStorage.removeItem(ACTIVE_TAB_STORAGE_KEY);
        setLocalCacheBytes(0);
        return;
      }

      const serializable = tabs.map((t) => ({
        ...t,
        isResolving: false,
        isBatchRunning: false,
      }));
      const payload = JSON.stringify(serializable);
      try {
        window.localStorage.setItem(TABS_STORAGE_KEY, payload);
        window.localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, activeTabId);
        setLocalCacheBytes(new Blob([payload]).size);
      } catch {
        // Fallback if localStorage quota exceeded: omit transcriptSegments arrays
        const compact = serializable.map((t) => ({
          ...t,
          queue: t.queue.map((q) => ({ ...q, transcriptSegments: undefined })),
        }));
        const compactPayload = JSON.stringify(compact);
        window.localStorage.setItem(TABS_STORAGE_KEY, compactPayload);
        window.localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, activeTabId);
        setLocalCacheBytes(new Blob([compactPayload]).size);
      }
    } catch {
      // Ignore storage errors
    }
  }, [tabs, activeTabId]);

  // Auto-reset two-step Clear History confirm state after 4 seconds
  useEffect(() => {
    if (!confirmClearCache) return;
    const timer = setTimeout(() => setConfirmClearCache(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmClearCache]);

  const handleClearHistoryAndCache = async () => {
    if (!confirmClearCache) {
      setConfirmClearCache(true);
      return;
    }

    setIsClearingCache(true);
    setConfirmClearCache(false);

    let clearedStreams = 0;
    let clearedTempFiles = 0;

    try {
      const res = await fetch('/api/clear-cache', { method: 'POST' });
      if (res.ok) {
        const data = (await res.json()) as { clearedStreams?: number; clearedTempFiles?: number };
        clearedStreams = data.clearedStreams || 0;
        clearedTempFiles = data.clearedTempFiles || 0;
      }
    } catch {
      // Continue wiping client storage even if backend call fails
    }

    try {
      for (const key of Object.keys(window.localStorage)) {
        if (key.startsWith('streamvault_')) {
          window.localStorage.removeItem(key);
        }
      }
      window.localStorage.removeItem(TABS_STORAGE_KEY);
      window.localStorage.removeItem(ACTIVE_TAB_STORAGE_KEY);
      window.sessionStorage?.clear();
    } catch {
      // ignore storage errors
    }

    if (typeof window !== 'undefined' && 'caches' in window) {
      try {
        const cacheNames = await window.caches.keys();
        await Promise.all(cacheNames.map((name) => window.caches.delete(name)));
      } catch {
        // ignore cache API errors
      }
    }

    const freshTab = createDefaultBatchTab('batch-1', 'Batch 1', 'links');
    freshTab.batchStatusText = `Cleared local history & backend cache (${clearedStreams} stream entries, ${clearedTempFiles} temp files removed).`;

    setTabs([freshTab]);
    setActiveTabId('batch-1');
    setManualLinksDrafts({});
    setFailedThumbIds({});
    setInspectingItem(null);
    setSearchQuery('');
    setFilterType('all');
    setLocalCacheBytes(0);
    setIsClearingCache(false);
  };

  const formatCacheBytes = (bytes: number): string => {
    if (bytes <= 0) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  // Background Anti-Sleep Keep-Alive: Unthrottled Web Worker heartbeat to /api/ping + visibility wake ping
  useEffect(() => {
    const pingServer = () => {
      fetch('/api/ping', { cache: 'no-store' }).catch(() => {});
    };

    let worker: Worker | null = null;
    let workerUrl: string | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;

    try {
      const workerCode = `
        setInterval(() => {
          self.postMessage('tick');
        }, 20000);
      `;
      const blob = new Blob([workerCode], { type: 'application/javascript' });
      workerUrl = URL.createObjectURL(blob);
      worker = new Worker(workerUrl);
      worker.onmessage = () => {
        pingServer();
      };
    } catch {
      fallbackTimer = setInterval(pingServer, 20000);
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        pingServer();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    pingServer();

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (worker) worker.terminate();
      if (workerUrl) URL.revokeObjectURL(workerUrl);
      if (fallbackTimer) clearInterval(fallbackTimer);
    };
  }, []);

  // Prevent browser tab throttling/discarding during active downloads or channel extractions
  const hasActiveBackgroundWork = useMemo(
    () => isProcessingAllTabs || tabs.some((t) => t.isBatchRunning || t.isResolving),
    [isProcessingAllTabs, tabs]
  );

  useEffect(() => {
    if (!hasActiveBackgroundWork) return;

    let wakeLockSentinel: any = null;
    let audioCtx: AudioContext | null = null;
    let releaseLockFn: (() => void) | null = null;

    // 1. Screen Wake Lock (best effort)
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
      (navigator as any).wakeLock
        .request('screen')
        .then((sentinel: any) => {
          wakeLockSentinel = sentinel;
        })
        .catch(() => {});
    }

    // 2. Web Locks API prevents Chrome Intensive Wake-Up Throttling / freezing while downloading
    if (typeof navigator !== 'undefined' && 'locks' in navigator && (navigator as any).locks?.request) {
      const holdPromise = new Promise<void>((resolve) => {
        releaseLockFn = resolve;
      });
      (navigator as any).locks.request('streamvault_active_batch', () => holdPromise).catch(() => {});
    }

    // 3. Inaudible Web Audio Context keeps tab active in Chrome while processing multi-minute ZIP downloads
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        const oscillator = audioCtx.createOscillator();
        const gainNode = audioCtx.createGain();
        gainNode.gain.value = 0.00001;
        oscillator.frequency.value = 1;
        oscillator.connect(gainNode);
        gainNode.connect(audioCtx.destination);
        oscillator.start();
      }
    } catch {
      // Ignore autoplay restriction if user gesture expired
    }

    return () => {
      if (wakeLockSentinel) wakeLockSentinel.release().catch(() => {});
      if (releaseLockFn) releaseLockFn();
      if (audioCtx) audioCtx.close().catch(() => {});
    };
  }, [hasActiveBackgroundWork]);

  // Active tab helper
  const activeTab = useMemo(() => {
    return tabs.find((t) => t.id === activeTabId) || tabs[0] || createDefaultBatchTab('batch-1', 'Batch 1');
  }, [tabs, activeTabId]);

  // Helper to update a specific tab by ID
  const updateTabById = (tabId: string, updater: Partial<BatchTab> | ((prev: BatchTab) => BatchTab)) => {
    setTabs((prev) =>
      prev.map((t) => {
        if (t.id !== tabId) return t;
        return typeof updater === 'function' ? updater(t) : { ...t, ...updater };
      })
    );
  };

  // Helper to update active tab
  const updateActiveTab = (updater: Partial<BatchTab> | ((prev: BatchTab) => BatchTab)) => {
    updateTabById(activeTab.id, updater);
  };

  // Tab management actions
  const handleAddTab = () => {
    const nextNum = tabs.length + 1;
    const newId = `batch-${Date.now()}`;
    const newTab = createDefaultBatchTab(newId, `Batch ${nextNum}`, 'links');
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newId);
  };

  const handleAddChannelTab = () => {
    const channelTabsCount = tabs.filter((t) => t.tabType === 'channel').length + 1;
    const newId = `channel-batch-${Date.now()}`;
    const newTab = createDefaultBatchTab(newId, `Channels ${channelTabsCount}`, 'channel');
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newId);
  };

  const handleRenameTab = (tabId: string, newName: string) => {
    updateTabById(tabId, { name: newName });
  };

  const handleDeleteTab = (tabId: string) => {
    if (tabs.length <= 1) {
      // If only 1 tab exists, reset it to clean state
      const cleanTab = createDefaultBatchTab('batch-1', 'Batch 1', 'links');
      setTabs([cleanTab]);
      setActiveTabId('batch-1');
      return;
    }
    const remaining = tabs.filter((t) => t.id !== tabId);
    setTabs(remaining);
    if (activeTabId === tabId) {
      setActiveTabId(remaining[0].id);
    }
  };

  // Extract valid URLs from active tab's input (supports video/shorts URLs in links mode, or channel URLs/@handles in channel mode)
  const parsedInputUrls = useMemo(() => {
    const tokens = activeTab.rawInput
      .split(/[\r\n,\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (activeTab.tabType === 'channel') {
      return tokens.filter(
        (s) =>
          s.includes('youtube.com') ||
          /^@[a-zA-Z0-9_.-]+$/.test(s) ||
          /^UC[a-zA-Z0-9_-]{22}$/.test(s)
      );
    }
    return tokens.filter(
      (s) => s.includes('youtube.com') || s.includes('youtu.be') || /^[a-zA-Z0-9_-]{11}$/.test(s)
    );
  }, [activeTab.rawInput, activeTab.tabType]);

  const inputStats = useMemo(() => {
    const shortsCount = parsedInputUrls.filter((u) => u.includes('/shorts/')).length;
    return {
      total: parsedInputUrls.length,
      shorts: shortsCount,
      videos: parsedInputUrls.length - shortsCount,
    };
  }, [parsedInputUrls]);

  // Resolve bulk URLs for a specific tab
  const handleResolveUrls = async (targetUrlsParam?: string[], targetTabId?: string) => {
    const currentTab = targetTabId ? tabs.find((t) => t.id === targetTabId) || activeTab : activeTab;
    const urlsToResolve = targetUrlsParam || (currentTab.rawInput
      .split(/[\r\n,\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && (s.includes('youtube.com') || s.includes('youtu.be') || /^[a-zA-Z0-9_-]{11}$/.test(s))));

    if (urlsToResolve.length === 0) return;

    updateTabById(currentTab.id, {
      isResolving: true,
      batchStatusText: `Fetching HD metadata & caption status for ${urlsToResolve.length} links...`,
    });

    try {
      const response = await fetch('/api/resolve-bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: urlsToResolve }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to resolve URLs');
      }

      const startOffset = currentTab.queue.length;
      const newItems: QueueItem[] = (data.items || []).map((item: any, idx: number) => {
        const segments = item.transcriptSegments || undefined;
        const title = item.title || `YouTube Media ${idx + 1}`;
        return {
          id: `${item.videoId || 'invalid'}_${Date.now()}_${idx}`,
          linkIndex: startOffset + idx + 1,
          originalUrl: item.originalUrl,
          videoId: item.videoId,
          valid: Boolean(item.valid),
          error: item.error,
          title,
          author: item.author || 'YouTube Creator',
          thumbnailUrl: item.thumbnailUrl || '',
          isShort: Boolean(item.isShort),
          durationSeconds: item.durationSeconds || (item.isShort ? 45 : 180),
          selected: Boolean(item.valid),
          selectedResolution: currentTab.config.defaultResolution,
          includeAudio: currentTab.config.mediaMode !== 'video_only',
          includeTranscript: currentTab.config.downloadTranscripts,
          includeThumbnail: currentTab.config.downloadThumbnails,
          hasNativeTranscript: Boolean(item.hasNativeTranscript),
          transcriptSource: item.hasNativeTranscript ? 'youtube_captions' : 'none',
          transcriptSegments: segments,
          transcriptSrt: item.transcriptSrt || (segments ? formatSrtFromSegments(segments) : undefined),
          transcriptTxt: item.transcriptTxt
            ? toCleanContinuousText(item.transcriptTxt)
            : segments
              ? toCleanContinuousText(segments)
              : undefined,
          status: 'idle',
          progress: 0,
        };
      });

      updateTabById(currentTab.id, (t) => {
        const combined = [...t.queue, ...newItems];
        return {
          ...t,
          queue: combined.map((it, i) => ({ ...it, linkIndex: i + 1 })),
          batchStatusText: `Loaded ${newItems.length} items into ${t.name}.`,
          isResolving: false,
        };
      });
    } catch (err: any) {
      updateTabById(currentTab.id, {
        batchStatusText: `Error: ${err?.message || 'Could not resolve links'}`,
        isResolving: false,
      });
    }
  };

  // Extract videos & shorts from multiple YouTube channels (24h / 7d / Full Channel)
  const handleExtractChannels = async (targetChannelsParam?: string[], targetTabId?: string) => {
    const currentTab = targetTabId ? tabs.find((t) => t.id === targetTabId) || activeTab : activeTab;
    const channelUrls =
      targetChannelsParam ||
      currentTab.rawInput
        .split(/[\r\n,\s]+/)
        .map((s) => s.trim())
        .filter(
          (s) =>
            s.length > 0 &&
            (s.includes('youtube.com') ||
              /^@[a-zA-Z0-9_.-]+$/.test(s) ||
              /^UC[a-zA-Z0-9_-]{22}$/.test(s))
        );

    if (channelUrls.length === 0) return;

    const rangeLabel =
      currentTab.channelTimeRange === '24h'
        ? 'Last 24 Hours'
        : currentTab.channelTimeRange === '7d'
          ? 'Last 7 Days'
          : 'Full Channel';

    updateTabById(currentTab.id, {
      isResolving: true,
      batchStatusText: `Extracting ${rangeLabel} videos from ${channelUrls.length} channel(s)...`,
    });

    try {
      const response = await fetch('/api/extract-channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelUrls,
          timeRange: currentTab.channelTimeRange,
          contentType: currentTab.channelContentType,
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to extract channel videos');
      }

      const channels = (data.channels || []) as any[];
      const summaries: ChannelSummary[] = [];
      const extractedItems: QueueItem[] = [];

      for (const ch of channels) {
        const chVideos = Array.isArray(ch.videos) ? ch.videos : [];
        summaries.push({
          channelIndex: ch.channelIndex,
          inputUrl: ch.inputUrl,
          channelUrl: ch.channelUrl || ch.inputUrl,
          valid: Boolean(ch.valid),
          error: ch.error,
          channelId: ch.channelId || '',
          channelUsername: ch.channelUsername || '',
          channelTitle: ch.channelTitle || '',
          channelFolderName: ch.channelFolderName,
          extractedCount: chVideos.length,
        });

        chVideos.forEach((vid: any, vIdx: number) => {
          extractedItems.push({
            id: `${vid.videoId}_${ch.channelIndex}_${Date.now()}_${vIdx}`,
            linkIndex: vIdx + 1, // Numbered 1..N cleanly inside this channel's folder
            originalUrl: vid.originalUrl,
            videoId: vid.videoId,
            valid: true,
            title: vid.title || `YouTube Media ${vIdx + 1}`,
            author: vid.author || ch.channelTitle || 'YouTube Creator',
            thumbnailUrl: vid.thumbnailUrl || '',
            isShort: Boolean(vid.isShort),
            durationSeconds: vid.durationSeconds || (vid.isShort ? 45 : 180),
            selected: true,
            selectedResolution: currentTab.config.defaultResolution,
            includeAudio: currentTab.config.mediaMode !== 'video_only',
            includeTranscript: currentTab.config.downloadTranscripts,
            includeThumbnail: currentTab.config.downloadThumbnails,
            hasNativeTranscript: false,
            transcriptSource: 'none',
            status: 'idle',
            progress: 0,
            channelIndex: ch.channelIndex,
            channelUsername: ch.channelUsername,
            channelFolderName: ch.channelFolderName,
            publishedText: vid.publishedText,
            publishedAtMs: vid.publishedAtMs ?? null,
            publishedTimeExact: Boolean(vid.publishedTimeExact),
          });
        });
      }

      const emptyCount = summaries.filter((s) => s.extractedCount === 0).length;
      updateTabById(currentTab.id, {
        extractedChannels: summaries,
        queue: extractedItems,
        isResolving: false,
        batchStatusText: `Extracted ${extractedItems.length} videos across ${summaries.length} channel(s) (${rangeLabel})${
          emptyCount > 0 ? ` · ${emptyCount} channel(s) had no content found (empty folder ready)` : ''
        }.`,
      });
    } catch (err: any) {
      updateTabById(currentTab.id, {
        batchStatusText: `Error: ${err?.message || 'Could not extract channel videos'}`,
        isResolving: false,
      });
    }
  };

  // Open all empty channels in new browser tabs without window.open (uses temporary anchor clicks)
  const handleOpenAllEmptyChannels = (emptyChannels: ChannelSummary[]) => {
    for (const ch of emptyChannels) {
      const targetUrl = ch.channelUrl || ch.inputUrl;
      if (!targetUrl) continue;
      const a = document.createElement('a');
      a.href = targetUrl.startsWith('http') ? targetUrl : `https://www.youtube.com/${targetUrl.replace(/^\/+/, '')}`;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  };

  // Manually resolve and add pasted video/Shorts links directly into an empty channel's numbered folder
  const handleAddManualLinksToEmptyChannel = async (ch: ChannelSummary) => {
    const draftKey = `${activeTab.id}::${ch.channelIndex}`;
    const rawDraft = manualLinksDrafts[draftKey] || '';
    const urlsToResolve = rawDraft
      .split(/[\r\n,\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && (s.includes('youtube.com') || s.includes('youtu.be') || /^[a-zA-Z0-9_-]{11}$/.test(s)));

    if (urlsToResolve.length === 0) return;

    setResolvingEmptyChannelKey(draftKey);
    updateActiveTab({
      batchStatusText: `Adding ${urlsToResolve.length} manual link(s) into folder [${ch.channelFolderName}]...`,
    });

    try {
      const response = await fetch('/api/resolve-bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: urlsToResolve }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to resolve manual links');
      }

      const resolvedRaw = Array.isArray(data.items) ? data.items : [];
      const validResolvedCount = resolvedRaw.filter((it: any) => Boolean(it.valid)).length;
      const existingInChannel = activeTab.queue.filter(
        (q) => q.channelFolderName === ch.channelFolderName
      ).length;

      const newItems: QueueItem[] = resolvedRaw.map((item: any, idx: number) => {
        const segments = item.transcriptSegments || undefined;
        return {
          id: `${item.videoId || 'invalid'}_ch${ch.channelIndex}_${Date.now()}_${idx}`,
          linkIndex: existingInChannel + idx + 1,
          originalUrl: item.originalUrl,
          videoId: item.videoId,
          valid: Boolean(item.valid),
          error: item.error,
          title: item.title || `YouTube Media ${idx + 1}`,
          author: item.author || ch.channelTitle || ch.channelUsername || 'YouTube Creator',
          thumbnailUrl: item.thumbnailUrl || '',
          isShort: Boolean(item.isShort),
          durationSeconds: item.durationSeconds || (item.isShort ? 45 : 180),
          selected: Boolean(item.valid),
          selectedResolution: activeTab.config.defaultResolution,
          includeAudio: activeTab.config.mediaMode !== 'video_only',
          includeTranscript: activeTab.config.downloadTranscripts,
          includeThumbnail: activeTab.config.downloadThumbnails,
          hasNativeTranscript: Boolean(item.hasNativeTranscript),
          transcriptSource: item.hasNativeTranscript ? 'youtube_captions' : 'none',
          transcriptSegments: segments,
          transcriptSrt: item.transcriptSrt || (segments ? formatSrtFromSegments(segments) : undefined),
          transcriptTxt: item.transcriptTxt
            ? toCleanContinuousText(item.transcriptTxt)
            : segments
              ? toCleanContinuousText(segments)
              : undefined,
          status: 'idle',
          progress: 0,
          channelIndex: ch.channelIndex,
          channelUsername: ch.channelUsername,
          channelFolderName: ch.channelFolderName,
          publishedText: 'Added Manually',
          publishedAtMs: null,
          publishedTimeExact: false,
        };
      });

      updateActiveTab((t) => ({
        ...t,
        queue: [...t.queue, ...newItems],
        extractedChannels: (t.extractedChannels || []).map((summary) =>
          summary.channelIndex === ch.channelIndex
            ? { ...summary, extractedCount: summary.extractedCount + validResolvedCount }
            : summary
        ),
        batchStatusText: `Added ${validResolvedCount} manual link(s) to [${ch.channelFolderName}].`,
      }));
      setManualLinksDrafts((prev) => ({ ...prev, [draftKey]: '' }));
    } catch (err: any) {
      updateActiveTab({
        batchStatusText: `Error adding manual links: ${err?.message || 'Failed to resolve URLs'}`,
      });
    } finally {
      setResolvingEmptyChannelKey(null);
    }
  };

  const handleCopyChannelExtractedLinks = async () => {
    const urls = activeTab.queue.filter((q) => q.valid).map((q) => q.originalUrl);
    if (urls.length === 0) return;
    try {
      await navigator.clipboard.writeText(urls.join('\n'));
      setCopiedChannelLinks(true);
      setTimeout(() => setCopiedChannelLinks(false), 2500);
    } catch {
      // Fallback: download txt if clipboard denied
      const txtName = `${buildTabZipBaseName(activeTab.name)}_Links.txt`;
      triggerBrowserDownload(new Blob([urls.join('\n')], { type: 'text/plain;charset=utf-8' }), txtName);
    }
  };

  const handleExportChannelLinksTxt = () => {
    const urls = activeTab.queue.filter((q) => q.valid).map((q) => q.originalUrl);
    if (urls.length === 0) return;
    const txtName = `${buildTabZipBaseName(activeTab.name)}_Links.txt`;
    triggerBrowserDownload(new Blob([urls.join('\n')], { type: 'text/plain;charset=utf-8' }), txtName);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const content = String(event.target?.result || '');
      updateActiveTab((t) => ({
        ...t,
        rawInput: t.rawInput.trim() ? `${t.rawInput.trim()}\n${content.trim()}` : content.trim(),
      }));
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  // Update global resolution for active tab
  const handleGlobalResolutionChange = (res: VideoResolution) => {
    updateActiveTab((t) => ({
      ...t,
      config: { ...t.config, defaultResolution: res },
      queue: t.queue.map((item) => ({ ...item, selectedResolution: res })),
    }));
  };

  // Fetch direct YouTube transcript for single item
  const transcribeQueueItem = async (
    item: QueueItem,
    targetTabId: string,
    forceReload: boolean = false
  ): Promise<{ srt: string; txt: string; segments: any[]; source: QueueItem['transcriptSource'] } | null> => {
    if (!item.videoId) return null;

    if (!forceReload && item.transcriptTxt) {
      const cleanTxt = toCleanContinuousText(item.transcriptTxt);
      return {
        srt: item.transcriptSrt || (item.transcriptSegments ? formatSrtFromSegments(item.transcriptSegments) : ''),
        txt: cleanTxt,
        segments: item.transcriptSegments || [],
        source: 'youtube_captions',
      };
    }

    updateTabById(targetTabId, (t) => ({
      ...t,
      queue: t.queue.map((q) =>
        q.id === item.id ? { ...q, status: 'transcribing', statusMessage: 'Fetching YouTube transcript...' } : q
      ),
    }));

    try {
      const res = await fetch('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: item.videoId }),
      });

      if (!res.ok) throw new Error('No YouTube captions available');
      const data = await res.json();
      const cleanTxt = toCleanContinuousText(data.txt || data.segments || []);

      const updatedFields = {
        hasNativeTranscript: true,
        transcriptSegments: data.segments,
        transcriptSrt: data.srt,
        transcriptTxt: cleanTxt,
        transcriptSource: 'youtube_captions' as const,
        status: 'idle' as const,
        statusMessage: undefined,
      };

      updateTabById(targetTabId, (t) => ({
        ...t,
        queue: t.queue.map((q) => (q.id === item.id ? { ...q, ...updatedFields } : q)),
      }));

      setInspectingItem((prev) => (prev && prev.id === item.id ? { ...prev, ...updatedFields } : prev));

      return {
        srt: data.srt,
        txt: cleanTxt,
        segments: data.segments,
        source: 'youtube_captions',
      };
    } catch {
      updateTabById(targetTabId, (t) => ({
        ...t,
        queue: t.queue.map((q) =>
          q.id === item.id ? { ...q, status: 'idle', statusMessage: 'No YT captions' } : q
        ),
      }));
      return null;
    }
  };

  // Trigger browser download
  const triggerBrowserDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  // Fetch HD thumbnail blob from backend proxy (avoids CORS for ZIP bundling)
  const fetchThumbnailBlob = async (videoId: string, filename: string): Promise<Blob> => {
    const params = new URLSearchParams({ videoId, filename });
    const res = await fetch(`/api/download-thumbnail?${params.toString()}`);
    if (!res.ok) {
      throw new Error(`Failed to fetch thumbnail for ${videoId}`);
    }
    return await res.blob();
  };

  // Fetch binary blob for single video or audio stream (with automatic resolution step-down for videos)
  const fetchMediaBlob = async (
    item: QueueItem,
    type: 'video' | 'audio',
    filename: string,
    targetTab: BatchTab
  ): Promise<{ blob: Blob; resolvedQuality: string }> => {
    const resolutionsToTry: string[] =
      type === 'video' ? getResolutionStepDownLadder(item.selectedResolution) : ['audio'];

    let lastError: Error | null = null;

    for (let resIdx = 0; resIdx < resolutionsToTry.length; resIdx++) {
      const candidateRes = resolutionsToTry[resIdx];
      const isStepDown = type === 'video' && resIdx > 0;

      updateTabById(targetTab.id, (t) => ({
        ...t,
        queue: t.queue.map((q) =>
          q.id === item.id
            ? {
                ...q,
                status: 'downloading',
                progress: Math.max(q.progress, 10),
                statusMessage:
                  type === 'audio'
                    ? 'Preparing audio stream...'
                    : isStepDown
                      ? `${resolutionsToTry[resIdx - 1]} unavailable, trying ${candidateRes}...`
                      : `Preparing ${candidateRes} video stream...`,
              }
            : q
        ),
      }));

      try {
        // Step 1: Prepare & probe stream
        const prepRes = await fetch('/api/prepare-stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            videoId: item.videoId || '',
            type,
            resolution: type === 'video' ? candidateRes : item.selectedResolution,
            audioBitrate: targetTab.config.audioBitrate,
          }),
        });

        if (!prepRes.ok) {
          const errData = await prepRes.json().catch(() => ({}));
          throw new Error(errData.error || `Failed to prepare ${type} stream`);
        }

        const prepData = (await prepRes.json()) as {
          downloadUrl: string;
          totalBytes: number;
          acceptRanges: boolean;
          contentType: string;
          resolvedQuality: string;
        };

        const effectiveQuality = prepData.resolvedQuality || candidateRes;
        const isServerTranscodeAudio =
          type === 'audio' && (targetTab.config.audioFormat === 'wav' || targetTab.config.audioFormat === 'm4a');

        // Step 2: Chunked range for large long-form HD videos >15MB
        const CHUNK_SIZE = 10 * 1024 * 1024;
        if (!isServerTranscodeAudio && prepData.totalBytes > 15 * 1024 * 1024 && prepData.acceptRanges) {
          const totalBytes = prepData.totalBytes;
          const totalMB = (totalBytes / (1024 * 1024)).toFixed(1);
          const numChunks = Math.ceil(totalBytes / CHUNK_SIZE);
          const chunks: ArrayBuffer[] = new Array(numChunks);
          let downloadedBytes = 0;
          let nextChunkIndex = 0;

          const fetchSingleChunk = async (chunkIdx: number): Promise<void> => {
            const start = chunkIdx * CHUNK_SIZE;
            const end = Math.min(start + CHUNK_SIZE - 1, totalBytes - 1);
            const chunkParams = new URLSearchParams({
              url: prepData.downloadUrl,
              start: String(start),
              end: String(end),
            });

            let lastErr: any = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                const cRes = await fetch(`/api/download-chunk?${chunkParams.toString()}`);
                if (!cRes.ok) throw new Error(`Chunk ${chunkIdx + 1} HTTP ${cRes.status}`);
                const buf = await cRes.arrayBuffer();
                chunks[chunkIdx] = buf;
                downloadedBytes += buf.byteLength;
                const pct = Math.min(98, Math.round((downloadedBytes / totalBytes) * 100));
                const doneMB = (downloadedBytes / (1024 * 1024)).toFixed(1);

                updateTabById(targetTab.id, (t) => ({
                  ...t,
                  queue: t.queue.map((q) =>
                    q.id === item.id
                      ? {
                          ...q,
                          progress: pct,
                          statusMessage: `${doneMB} / ${totalMB} MB · ${effectiveQuality} (${pct}%)`,
                        }
                      : q
                  ),
                }));
                return;
              } catch (e) {
                lastErr = e;
                await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
              }
            }
            throw lastErr || new Error(`Failed downloading chunk ${chunkIdx + 1}`);
          };

          const workerCount = Math.min(3, numChunks);
          const runWorker = async () => {
            while (nextChunkIndex < numChunks) {
              const idx = nextChunkIndex++;
              await fetchSingleChunk(idx);
            }
          };

          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
          return {
            blob: new Blob(chunks, { type: prepData.contentType || (type === 'audio' ? 'audio/mpeg' : 'video/mp4') }),
            resolvedQuality: effectiveQuality,
          };
        }

        // Step 3: Single stream
        const params = new URLSearchParams({
          videoId: item.videoId || '',
          type,
          resolution: type === 'video' ? candidateRes : item.selectedResolution,
          audioFormat: targetTab.config.audioFormat,
          audioBitrate: targetTab.config.audioBitrate,
          filename,
          title: item.title,
          author: item.author,
          isShort: String(item.isShort),
          url: prepData.downloadUrl,
        });

        const response = await fetch(`/api/download-media?${params.toString()}`);
        if (!response.ok) {
          throw new Error(`Failed to download ${type} stream`);
        }
        const blob = await response.blob();
        return { blob, resolvedQuality: effectiveQuality };
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err || `Failed ${candidateRes}`));
        // If there's another lower resolution in ladder, loop automatically continues to step down
      }
    }

    throw lastError || new Error(`Failed to download ${type} stream`);
  };

  // Download a single item immediately
  const handleDownloadSingleItem = async (item: QueueItem, overrideMode?: DownloadMediaMode) => {
    if (!item.videoId) return;
    const activeMode = overrideMode || activeTab.config.mediaMode;

    updateActiveTab((t) => ({
      ...t,
      queue: t.queue.map((q) => (q.id === item.id ? { ...q, status: 'downloading', progress: 25, statusMessage: 'Preparing stream...' } : q)),
    }));

    try {
      let videoError: string | null = null;
      let resolvedVideoQuality: string | null = null;

      // 1. Video (with automatic resolution step-down 1080p -> 720p -> 480p -> 360p)
      if (activeMode === 'video_only' || activeMode === 'video_and_audio') {
        try {
          const videoFilename = buildFormattedFilename(item, activeTab.config, 'mp4');
          const videoRes = await fetchMediaBlob(item, 'video', videoFilename, activeTab);
          resolvedVideoQuality = videoRes.resolvedQuality;
          triggerBrowserDownload(videoRes.blob, videoFilename);
        } catch (vErr: any) {
          if (activeMode === 'video_only') throw vErr;
          videoError = vErr?.message || 'Video stream unavailable';
        }
      }

      updateActiveTab((t) => ({
        ...t,
        queue: t.queue.map((q) => (q.id === item.id ? { ...q, progress: 65 } : q)),
      }));

      // 2. Audio
      if (activeMode === 'audio_only' || activeMode === 'video_and_audio') {
        const audioFilename = buildFormattedFilename(item, activeTab.config, activeTab.config.audioFormat);
        const audioRes = await fetchMediaBlob(item, 'audio', audioFilename, activeTab);
        triggerBrowserDownload(audioRes.blob, audioFilename);
      }

      // 3. Transcript
      if (activeTab.config.downloadTranscripts) {
        const tData = await transcribeQueueItem(item, activeTab.id, false);
        if (tData && tData.txt) {
          if (activeTab.config.transcriptFormat === 'txt' || activeTab.config.transcriptFormat === 'both') {
            const txtFilename = buildFormattedFilename(item, activeTab.config, 'txt');
            triggerBrowserDownload(new Blob([tData.txt], { type: 'text/plain;charset=utf-8' }), txtFilename);
          }
          if (activeTab.config.transcriptFormat === 'srt' || activeTab.config.transcriptFormat === 'both') {
            const srtFilename = buildFormattedFilename(item, activeTab.config, 'srt');
            triggerBrowserDownload(new Blob([tData.srt], { type: 'text/plain;charset=utf-8' }), srtFilename);
          }
        }
      }

      // 4. HD Thumbnail (when selected in batch settings)
      if (activeTab.config.downloadThumbnails && item.videoId) {
        try {
          const thumbFilename = buildFormattedFilename(item, activeTab.config, 'jpg');
          const thumbBlob = await fetchThumbnailBlob(item.videoId, thumbFilename);
          triggerBrowserDownload(thumbBlob, thumbFilename);
        } catch {
          // Non-fatal if thumbnail couldn't be retrieved alongside media
        }
      }

      const steppedDown =
        resolvedVideoQuality &&
        item.selectedResolution !== 'best' &&
        resolvedVideoQuality !== item.selectedResolution;

      const finalStatus = videoError
        ? 'Audio Ready (Video unavailable)'
        : steppedDown
          ? `Downloaded (${resolvedVideoQuality})`
          : resolvedVideoQuality
            ? `Downloaded (${resolvedVideoQuality})`
            : 'Downloaded';

      updateActiveTab((t) => ({
        ...t,
        queue: t.queue.map((q) =>
          q.id === item.id ? { ...q, status: 'completed', progress: 100, statusMessage: finalStatus } : q
        ),
      }));
    } catch (err: any) {
      updateActiveTab((t) => ({
        ...t,
        queue: t.queue.map((q) =>
          q.id === item.id ? { ...q, status: 'error', progress: 0, statusMessage: err?.message || 'Error' } : q
        ),
      }));
    }
  };

  // Bulk execution for a specific tab (Each tab makes its own separate ZIP)
  const handleRunBulkDownloadForTab = async (
    targetTab: BatchTab,
    deliveryMethod: 'direct_folder' | 'zip_bundle'
  ): Promise<boolean> => {
    const selectedItems = targetTab.queue.filter((q) => q.selected && q.valid && q.videoId);
    const emptyFolders = getEmptyChannelFolders(targetTab);
    if (selectedItems.length === 0 && emptyFolders.length === 0) return false;

    updateTabById(targetTab.id, {
      isBatchRunning: true,
      batchOverallProgress: 0,
      batchStatusText:
        deliveryMethod === 'zip_bundle'
          ? `Building ZIP for [${targetTab.name}] (${selectedItems.length} items${
              emptyFolders.length > 0 ? ` + ${emptyFolders.length} empty channel folder(s)` : ''
            }${targetTab.config.downloadThumbnails && selectedItems.length > 0 ? ' + Thumbnails' : ''})...`
          : `Exporting ${selectedItems.length} items${
              emptyFolders.length > 0 ? ` + ${emptyFolders.length} empty channel folder(s)` : ''
            } to your Downloads folder...`,
    });

    const zip = deliveryMethod === 'zip_bundle' ? new JSZip() : null;
    let dirRootHandle: any = null;
    if (!zip && typeof window !== 'undefined' && 'showDirectoryPicker' in window) {
      try {
        dirRootHandle = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
      } catch (fsErr: any) {
        if (fsErr?.name === 'AbortError') {
          updateTabById(targetTab.id, { isBatchRunning: false, batchStatusText: 'Folder selection cancelled.' });
          return false;
        }
        // Fallback to standard browser downloads if iframe blocks showDirectoryPicker
        dirRootHandle = null;
      }
    }

    const writeToDirectDestination = async (folderName: string | undefined, subfolder: string, filename: string, data: Blob | string) => {
      if (dirRootHandle) {
        try {
          let targetDir = dirRootHandle;
          if (folderName) {
            targetDir = await targetDir.getDirectoryHandle(folderName, { create: true });
          }
          if (subfolder) {
            targetDir = await targetDir.getDirectoryHandle(subfolder, { create: true });
          }
          const fileHandle = await targetDir.getFileHandle(filename, { create: true });
          const writable = await fileHandle.createWritable();
          await writable.write(data);
          await writable.close();
          return;
        } catch {
          // Fall through to standard browser download
        }
      }
      const blob = typeof data === 'string' ? new Blob([data], { type: 'text/plain;charset=utf-8' }) : data;
      const flatName = folderName ? `${folderName} - ${filename}` : filename;
      triggerBrowserDownload(blob, flatName);
    };

    const buildZipPath = (item: QueueItem, innerPath: string) =>
      item.channelFolderName ? `${item.channelFolderName}/${innerPath}` : innerPath;

    let completedCount = 0;
    const concurrency = Math.max(1, Math.min(targetTab.config.concurrency, 5));
    let currentIndex = 0;

    const processNext = async (): Promise<void> => {
      while (currentIndex < selectedItems.length) {
        const idx = currentIndex++;
        const item = selectedItems[idx];

        updateTabById(targetTab.id, (t) => ({
          ...t,
          queue: t.queue.map((q) =>
            q.id === item.id ? { ...q, status: 'downloading', progress: 20, statusMessage: 'Fetching HD stream...' } : q
          ),
        }));

        try {
          let videoError: string | null = null;
          let resolvedVideoQuality: string | null = null;

          // 1. Video (automatic step-down 1080p -> 720p -> 480p -> 360p)
          if (targetTab.config.mediaMode === 'video_only' || targetTab.config.mediaMode === 'video_and_audio') {
            try {
              const videoFilename = buildFormattedFilename(item, targetTab.config, 'mp4');
              const videoRes = await fetchMediaBlob(item, 'video', videoFilename, targetTab);
              resolvedVideoQuality = videoRes.resolvedQuality;
              if (zip) {
                zip.file(buildZipPath(item, videoFilename), videoRes.blob);
              } else {
                await writeToDirectDestination(item.channelFolderName, '', videoFilename, videoRes.blob);
              }
            } catch (vErr: any) {
              if (targetTab.config.mediaMode === 'video_only') throw vErr;
              videoError = vErr?.message || 'Video stream unavailable';
            }
          }

          updateTabById(targetTab.id, (t) => ({
            ...t,
            queue: t.queue.map((q) => (q.id === item.id ? { ...q, progress: 60 } : q)),
          }));

          // 2. Audio
          if (targetTab.config.mediaMode === 'audio_only' || targetTab.config.mediaMode === 'video_and_audio') {
            const audioFilename = buildFormattedFilename(item, targetTab.config, targetTab.config.audioFormat);
            const audioRes = await fetchMediaBlob(item, 'audio', audioFilename, targetTab);
            const audioSubfolder = targetTab.config.mediaMode === 'video_and_audio' ? 'audio' : '';
            if (zip) {
              const folderPrefix = audioSubfolder ? `${audioSubfolder}/` : '';
              zip.file(buildZipPath(item, `${folderPrefix}${audioFilename}`), audioRes.blob);
            } else {
              await writeToDirectDestination(item.channelFolderName, audioSubfolder, audioFilename, audioRes.blob);
            }
          }

          // 3. Transcript
          if (targetTab.config.downloadTranscripts) {
            const tData = await transcribeQueueItem(item, targetTab.id, false);
            if (tData && tData.txt) {
              if (targetTab.config.transcriptFormat === 'txt' || targetTab.config.transcriptFormat === 'both') {
                const txtFilename = buildFormattedFilename(item, targetTab.config, 'txt');
                if (zip) {
                  zip.file(buildZipPath(item, `transcripts/${txtFilename}`), tData.txt);
                } else {
                  await writeToDirectDestination(item.channelFolderName, 'transcripts', txtFilename, tData.txt);
                }
              }
              if (targetTab.config.transcriptFormat === 'srt' || targetTab.config.transcriptFormat === 'both') {
                const srtFilename = buildFormattedFilename(item, targetTab.config, 'srt');
                if (zip) {
                  zip.file(buildZipPath(item, `transcripts/${srtFilename}`), tData.srt);
                } else {
                  await writeToDirectDestination(item.channelFolderName, 'transcripts', srtFilename, tData.srt);
                }
              }
            }
          }

          // 4. HD Thumbnail (when selected for this batch, packed in ZIP alongside videos or downloaded directly)
          if (targetTab.config.downloadThumbnails && item.videoId) {
            try {
              const thumbFilename = buildFormattedFilename(item, targetTab.config, 'jpg');
              const thumbBlob = await fetchThumbnailBlob(item.videoId, thumbFilename);
              if (zip) {
                zip.file(buildZipPath(item, `thumbnails/${thumbFilename}`), thumbBlob);
              } else {
                await writeToDirectDestination(item.channelFolderName, 'thumbnails', thumbFilename, thumbBlob);
              }
            } catch {
              // Non-fatal if thumbnail unavailable
            }
          }

          completedCount++;
          const pct = Math.round((completedCount / selectedItems.length) * 100);
          const steppedDown =
            resolvedVideoQuality &&
            item.selectedResolution !== 'best' &&
            resolvedVideoQuality !== item.selectedResolution;
          const finalItemStatus = videoError
            ? 'Audio Ready (Video unavailable)'
            : steppedDown
              ? `Ready (${resolvedVideoQuality})`
              : resolvedVideoQuality
                ? `Ready (${resolvedVideoQuality})`
                : 'Ready';

          updateTabById(targetTab.id, (t) => ({
            ...t,
            batchOverallProgress: pct,
            batchStatusText: `Processed ${completedCount} of ${selectedItems.length} items (${pct}%)`,
            queue: t.queue.map((q) =>
              q.id === item.id ? { ...q, status: 'completed', progress: 100, statusMessage: finalItemStatus } : q
            ),
          }));
        } catch (err: any) {
          updateTabById(targetTab.id, (t) => ({
            ...t,
            queue: t.queue.map((q) =>
              q.id === item.id ? { ...q, status: 'error', progress: 0, statusMessage: err?.message || 'Failed' } : q
            ),
          }));
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => processNext()));

    // Ensure empty numbered channel folders are created when requested
    if (emptyFolders.length > 0) {
      for (const emptyCh of emptyFolders) {
        if (zip) {
          zip.folder(emptyCh.channelFolderName);
        } else if (dirRootHandle) {
          try {
            await dirRootHandle.getDirectoryHandle(emptyCh.channelFolderName, { create: true });
          } catch {
            // Ignore directory creation failure if permission denied
          }
        }
      }
    }

    if (zip && (completedCount > 0 || emptyFolders.length > 0)) {
      updateTabById(targetTab.id, { batchStatusText: `Compressing ZIP for [${targetTab.name}]...` });
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const zipBaseName = buildTabZipBaseName(targetTab.name);
      triggerBrowserDownload(zipBlob, `${zipBaseName}.zip`);
      updateTabById(targetTab.id, {
        batchOverallProgress: 100,
        batchStatusText: `Exported ${completedCount} items${
          emptyFolders.length > 0 ? ` + ${emptyFolders.length} empty channel folder(s)` : ''
        }${targetTab.config.downloadThumbnails && completedCount > 0 ? ' + HD Thumbnails' : ''} into ${zipBaseName}.zip.`,
        isBatchRunning: false,
      });
      return true;
    } else if (completedCount > 0 || emptyFolders.length > 0) {
      updateTabById(targetTab.id, {
        batchOverallProgress: 100,
        batchStatusText:
          completedCount > 0
            ? `Completed downloading ${completedCount} items${emptyFolders.length > 0 ? ` + ${emptyFolders.length} empty folder(s)` : ''} for [${targetTab.name}].`
            : `Created ${emptyFolders.length} empty channel folder(s) for [${targetTab.name}].`,
        isBatchRunning: false,
      });
      return true;
    }

    updateTabById(targetTab.id, { isBatchRunning: false });
    return false;
  };

  // Download All for active tab
  const handleRunBulkDownloadActive = (deliveryMethod: 'direct_folder' | 'zip_bundle') => {
    handleRunBulkDownloadForTab(activeTab, deliveryMethod);
  };

  // Separate Bulk Download ONLY Transcripts (.TXT Clean Text) into ZIP
  const handleDownloadOnlyTranscripts = async (deliveryMethod: 'zip_bundle' | 'direct_folder' = 'zip_bundle') => {
    const selectedItems = activeTab.queue.filter((q) => q.selected && q.valid && q.videoId);
    if (selectedItems.length === 0) return;

    updateActiveTab({
      isBatchRunning: true,
      batchOverallProgress: 0,
      batchStatusText:
        deliveryMethod === 'zip_bundle'
          ? `Fetching YouTube clean .TXT transcripts for [${activeTab.name}] (${selectedItems.length} videos)...`
          : `Downloading YouTube clean .TXT transcripts for [${activeTab.name}]...`,
    });

    const zip = deliveryMethod === 'zip_bundle' ? new JSZip() : null;
    let exportedCount = 0;
    let processedCount = 0;

    for (const item of selectedItems) {
      const tData = await transcribeQueueItem(item, activeTab.id, false);
      processedCount++;
      const pct = Math.round((processedCount / selectedItems.length) * 100);
      updateActiveTab({ batchOverallProgress: pct });

      if (tData && tData.txt) {
        const cleanTxt = toCleanContinuousText(tData.txt);
        const txtFilename = buildFormattedFilename(item, activeTab.config, 'txt');
        const zipTxtPath = item.channelFolderName ? `${item.channelFolderName}/${txtFilename}` : txtFilename;
        if (zip) {
          zip.file(zipTxtPath, cleanTxt);
        } else {
          triggerBrowserDownload(new Blob([cleanTxt], { type: 'text/plain;charset=utf-8' }), txtFilename);
        }
        if (activeTab.config.transcriptFormat === 'srt' || activeTab.config.transcriptFormat === 'both') {
          const srtFilename = buildFormattedFilename(item, activeTab.config, 'srt');
          const zipSrtPath = item.channelFolderName ? `${item.channelFolderName}/${srtFilename}` : srtFilename;
          if (zip) {
            zip.file(zipSrtPath, tData.srt);
          } else {
            triggerBrowserDownload(new Blob([tData.srt], { type: 'text/plain;charset=utf-8' }), srtFilename);
          }
        }
        exportedCount++;
      }
    }

    if (zip && exportedCount > 0) {
      updateActiveTab({ batchStatusText: 'Compressing Transcripts-Only .ZIP archive...' });
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const zipBaseName = buildTabZipBaseName(activeTab.name);
      triggerBrowserDownload(zipBlob, `${zipBaseName}_Transcripts.zip`);
      updateActiveTab({
        batchStatusText: `Exported ${exportedCount} clean .TXT transcripts in ${zipBaseName}_Transcripts.zip.`,
        isBatchRunning: false,
      });
    } else if (exportedCount > 0) {
      updateActiveTab({
        batchStatusText: `Downloaded ${exportedCount} clean .TXT transcripts for [${activeTab.name}].`,
        isBatchRunning: false,
      });
    } else {
      updateActiveTab({
        batchStatusText: 'No native YouTube captions were found for the selected videos.',
        isBatchRunning: false,
      });
    }
  };

  // Download single item's clean .TXT transcript immediately
  const handleDownloadSingleTranscriptTxt = async (item: QueueItem) => {
    const tData = await transcribeQueueItem(item, activeTab.id, false);
    if (!tData || !tData.txt) return;
    const cleanTxt = toCleanContinuousText(tData.txt);
    const txtFilename = buildFormattedFilename(item, activeTab.config, 'txt');
    triggerBrowserDownload(new Blob([cleanTxt], { type: 'text/plain;charset=utf-8' }), txtFilename);
  };

  // Download single item's HD thumbnail (.JPG) immediately
  const handleDownloadSingleThumbnail = async (item: QueueItem) => {
    if (!item.videoId) return;
    const thumbFilename = buildFormattedFilename(item, activeTab.config, 'jpg');
    updateActiveTab((t) => ({
      ...t,
      queue: t.queue.map((q) =>
        q.id === item.id ? { ...q, status: 'downloading', progress: 50, statusMessage: 'Fetching HD thumbnail...' } : q
      ),
    }));
    try {
      const blob = await fetchThumbnailBlob(item.videoId, thumbFilename);
      triggerBrowserDownload(blob, thumbFilename);
      updateActiveTab((t) => ({
        ...t,
        queue: t.queue.map((q) =>
          q.id === item.id ? { ...q, status: 'completed', progress: 100, statusMessage: 'Thumbnail Ready (.JPG)' } : q
        ),
      }));
    } catch (err: any) {
      updateActiveTab((t) => ({
        ...t,
        queue: t.queue.map((q) =>
          q.id === item.id ? { ...q, status: 'error', progress: 0, statusMessage: err?.message || 'Thumbnail failed' } : q
        ),
      }));
    }
  };

  // Bulk Download ONLY HD Thumbnails (.JPG) into ZIP or directly
  const handleDownloadOnlyThumbnails = async (deliveryMethod: 'zip_bundle' | 'direct_folder' = 'zip_bundle') => {
    const selectedItems = activeTab.queue.filter((q) => q.selected && q.valid && q.videoId);
    if (selectedItems.length === 0) return;

    updateActiveTab({
      isBatchRunning: true,
      batchOverallProgress: 0,
      batchStatusText:
        deliveryMethod === 'zip_bundle'
          ? `Fetching HD .JPG thumbnails for [${activeTab.name}] (${selectedItems.length} videos)...`
          : `Downloading HD .JPG thumbnails for [${activeTab.name}]...`,
    });

    const zip = deliveryMethod === 'zip_bundle' ? new JSZip() : null;
    let exportedCount = 0;
    let processedCount = 0;

    for (const item of selectedItems) {
      if (!item.videoId) continue;
      const thumbFilename = buildFormattedFilename(item, activeTab.config, 'jpg');
      const zipThumbPath = item.channelFolderName ? `${item.channelFolderName}/${thumbFilename}` : thumbFilename;
      try {
        const blob = await fetchThumbnailBlob(item.videoId, thumbFilename);
        if (zip) {
          zip.file(zipThumbPath, blob);
        } else {
          triggerBrowserDownload(blob, thumbFilename);
        }
        exportedCount++;
        updateActiveTab((t) => ({
          ...t,
          queue: t.queue.map((q) =>
            q.id === item.id ? { ...q, status: 'completed', progress: 100, statusMessage: 'Thumbnail Ready' } : q
          ),
        }));
      } catch {
        updateActiveTab((t) => ({
          ...t,
          queue: t.queue.map((q) =>
            q.id === item.id ? { ...q, status: 'error', progress: 0, statusMessage: 'No Thumbnail' } : q
          ),
        }));
      }
      processedCount++;
      updateActiveTab({ batchOverallProgress: Math.round((processedCount / selectedItems.length) * 100) });
    }

    if (zip && exportedCount > 0) {
      updateActiveTab({ batchStatusText: 'Compressing Thumbnails-Only .ZIP archive...' });
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const zipBaseName = buildTabZipBaseName(activeTab.name);
      triggerBrowserDownload(zipBlob, `${zipBaseName}_Thumbnails.zip`);
      updateActiveTab({
        batchStatusText: `Exported ${exportedCount} HD thumbnails in ${zipBaseName}_Thumbnails.zip.`,
        isBatchRunning: false,
      });
    } else if (exportedCount > 0) {
      updateActiveTab({
        batchStatusText: `Downloaded ${exportedCount} HD thumbnails for [${activeTab.name}].`,
        isBatchRunning: false,
      });
    } else {
      updateActiveTab({
        batchStatusText: 'Could not retrieve thumbnails for the selected videos.',
        isBatchRunning: false,
      });
    }
  };

  // Helper to auto-resolve tab if it has pending raw URLs (supports both Link Tabs and Channel Tabs)
  const resolveTabIfNeeded = async (tab: BatchTab): Promise<BatchTab> => {
    if (tab.queue.length > 0) return tab;
    const tokens = tab.rawInput
      .split(/[\r\n,\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    if (tab.tabType === 'channel') {
      const chUrls = tokens.filter(
        (s) =>
          s.includes('youtube.com') ||
          /^@[a-zA-Z0-9_.-]+$/.test(s) ||
          /^UC[a-zA-Z0-9_-]{22}$/.test(s)
      );
      if (chUrls.length === 0) return tab;

      try {
        const response = await fetch('/api/extract-channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channelUrls: chUrls,
            timeRange: tab.channelTimeRange,
            contentType: tab.channelContentType,
          }),
        });
        const data = await response.json();
        if (!response.ok) return tab;

        const summaries: ChannelSummary[] = [];
        const extractedItems: QueueItem[] = [];
        for (const ch of data.channels || []) {
          const chVideos = Array.isArray(ch.videos) ? ch.videos : [];
          summaries.push({
            channelIndex: ch.channelIndex,
            inputUrl: ch.inputUrl,
            channelUrl: ch.channelUrl || ch.inputUrl,
            valid: Boolean(ch.valid),
            error: ch.error,
            channelId: ch.channelId || '',
            channelUsername: ch.channelUsername || '',
            channelTitle: ch.channelTitle || '',
            channelFolderName: ch.channelFolderName,
            extractedCount: chVideos.length,
          });
          chVideos.forEach((vid: any, vIdx: number) => {
            extractedItems.push({
              id: `${vid.videoId}_${ch.channelIndex}_${Date.now()}_${vIdx}`,
              linkIndex: vIdx + 1,
              originalUrl: vid.originalUrl,
              videoId: vid.videoId,
              valid: true,
              title: vid.title || `YouTube Media ${vIdx + 1}`,
              author: vid.author || ch.channelTitle || 'YouTube Creator',
              thumbnailUrl: vid.thumbnailUrl || '',
              isShort: Boolean(vid.isShort),
              durationSeconds: vid.durationSeconds || (vid.isShort ? 45 : 180),
              selected: true,
              selectedResolution: tab.config.defaultResolution,
              includeAudio: tab.config.mediaMode !== 'video_only',
              includeTranscript: tab.config.downloadTranscripts,
              includeThumbnail: tab.config.downloadThumbnails,
              hasNativeTranscript: false,
              transcriptSource: 'none',
              status: 'idle',
              progress: 0,
              channelIndex: ch.channelIndex,
              channelUsername: ch.channelUsername,
              channelFolderName: ch.channelFolderName,
              publishedText: vid.publishedText,
              publishedAtMs: vid.publishedAtMs ?? null,
              publishedTimeExact: Boolean(vid.publishedTimeExact),
            });
          });
        }
        const updatedTab: BatchTab = {
          ...tab,
          extractedChannels: summaries,
          queue: extractedItems,
          batchStatusText: `Auto-extracted ${extractedItems.length} videos across ${summaries.length} channels.`,
          isResolving: false,
        };
        updateTabById(tab.id, updatedTab);
        return updatedTab;
      } catch {
        return tab;
      }
    }

    const urls = tokens.filter(
      (s) => s.includes('youtube.com') || s.includes('youtu.be') || /^[a-zA-Z0-9_-]{11}$/.test(s)
    );
    if (urls.length === 0) return tab;

    try {
      const response = await fetch('/api/resolve-bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls }),
      });
      const data = await response.json();
      if (!response.ok) return tab;

      const newItems: QueueItem[] = (data.items || []).map((item: any, idx: number) => {
        const segments = item.transcriptSegments || undefined;
        const title = item.title || `YouTube Media ${idx + 1}`;
        return {
          id: `${item.videoId || 'invalid'}_${Date.now()}_${idx}`,
          linkIndex: idx + 1,
          originalUrl: item.originalUrl,
          videoId: item.videoId,
          valid: Boolean(item.valid),
          error: item.error,
          title,
          author: item.author || 'YouTube Creator',
          thumbnailUrl: item.thumbnailUrl || '',
          isShort: Boolean(item.isShort),
          durationSeconds: item.durationSeconds || (item.isShort ? 45 : 180),
          selected: Boolean(item.valid),
          selectedResolution: tab.config.defaultResolution,
          includeAudio: tab.config.mediaMode !== 'video_only',
          includeTranscript: tab.config.downloadTranscripts,
          includeThumbnail: tab.config.downloadThumbnails,
          hasNativeTranscript: Boolean(item.hasNativeTranscript),
          transcriptSource: item.hasNativeTranscript ? 'youtube_captions' : 'none',
          transcriptSegments: segments,
          transcriptSrt: item.transcriptSrt || (segments ? formatSrtFromSegments(segments) : undefined),
          transcriptTxt: item.transcriptTxt
            ? toCleanContinuousText(item.transcriptTxt)
            : segments
              ? toCleanContinuousText(segments)
              : undefined,
          status: 'idle',
          progress: 0,
        };
      });

      const updatedTab: BatchTab = {
        ...tab,
        queue: newItems,
        batchStatusText: `Auto-loaded ${newItems.length} items.`,
        isResolving: false,
      };
      updateTabById(tab.id, updatedTab);
      return updatedTab;
    } catch {
      return tab;
    }
  };

  // Process & Download Each Tab's ZIP Automatically sequentially
  const handleProcessAndDownloadAllTabsZip = async () => {
    setIsProcessingAllTabs(true);
    setAllTabsProgress(0);
    setAllTabsProgressText(`Scanning all ${tabs.length} batches for links...`);

    // 1. Auto-resolve any tabs that have rawInput links waiting
    const currentTabsState: BatchTab[] = [];
    for (const tab of tabs) {
      if (tab.queue.length === 0 && tab.rawInput.trim().length > 0) {
        setAllTabsProgressText(`Scanning & fetching links for [${tab.name}]...`);
        const resolved = await resolveTabIfNeeded(tab);
        currentTabsState.push(resolved);
      } else {
        currentTabsState.push(tab);
      }
    }

    const tabsToProcess = currentTabsState.filter(
      (t) =>
        t.queue.some((q) => q.selected && q.valid && q.videoId) ||
        getEmptyChannelFolders(t).length > 0
    );

    if (tabsToProcess.length === 0) {
      setIsProcessingAllTabs(false);
      setAllTabsProgressText('');
      updateActiveTab({
        batchStatusText: 'No valid links found across any batches. Paste YouTube links into any tab first!',
      });
      return;
    }

    setAllTabsProgressText(`Starting sequential processing of ${tabsToProcess.length} batches...`);
    let doneTabs = 0;

    for (const tab of tabsToProcess) {
      setActiveTabId(tab.id); // Visually focus the current tab being processed
      setAllTabsProgressText(
        `Batch ${doneTabs + 1} of ${tabsToProcess.length}: Processing [${tab.name}] & generating separate ZIP...`
      );

      // Run bulk download for this tab (builds separate ZIP and triggers individual browser download)
      await handleRunBulkDownloadForTab(tab, 'zip_bundle');

      doneTabs++;
      const overallPct = Math.round((doneTabs / tabsToProcess.length) * 100);
      setAllTabsProgress(overallPct);

      // Delay to ensure browser comfortably receives and downloads each ZIP file
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }

    setAllTabsProgressText(`Completed! Successfully processed and downloaded individual ZIPs for all ${doneTabs} batches.`);
    setTimeout(() => {
      setIsProcessingAllTabs(false);
      setAllTabsProgressText('');
    }, 4500);
  };

  // Filtered queue items for active tab
  const filteredQueue = useMemo(() => {
    return activeTab.queue.filter((item) => {
      if (filterType === 'shorts' && !item.isShort) return false;
      if (filterType === 'videos' && item.isShort) return false;
      if (filterType === 'completed' && item.status !== 'completed') return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          item.title.toLowerCase().includes(q) ||
          item.author.toLowerCase().includes(q) ||
          (item.videoId || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [activeTab.queue, filterType, searchQuery]);

  const selectedCount = activeTab.queue.filter((q) => q.selected && q.valid).length;
  const shortsInQueueCount = activeTab.queue.filter((q) => q.isShort).length;
  const emptyExtractedChannels = useMemo(
    () => (activeTab.extractedChannels || []).filter((ch) => ch.extractedCount === 0),
    [activeTab.extractedChannels]
  );
  const emptyFoldersReadyCount = useMemo(() => getEmptyChannelFolders(activeTab).length, [activeTab]);
  const canExportZipOrFolder = selectedCount > 0 || emptyFoldersReadyCount > 0;

  // Live filename preview example
  const previewExampleItem = activeTab.queue[0] || {
    linkIndex: 1,
    title: 'Mastering Cinematic B-Roll in 60 Seconds',
    videoId: 'jNQXAC9IVRw',
  };

  const previewFilenameExtension =
    activeTab.config.mediaMode === 'audio_only' ? activeTab.config.audioFormat : 'mp4';
  const previewFilename = buildFormattedFilename(
    previewExampleItem,
    activeTab.config,
    previewFilenameExtension
  );

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col font-sans">
      {/* Top Bar Contract */}
      <header className="sticky top-0 z-30 flex items-center justify-between border-b border-slate-800/80 bg-[#0B0F17]/95 px-6 py-3.5 backdrop-blur-md">
        <div className="flex items-center gap-3">
          <a href="#top" className="font-display text-lg font-bold tracking-tight text-white flex items-center gap-2">
            <span className="bg-gradient-to-r from-emerald-400 to-teal-300 bg-clip-text text-transparent">
              StreamVault
            </span>
            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono uppercase tracking-wider text-slate-400">
              Multi-Batch
            </span>
          </a>
        </div>

        <nav className="hidden md:flex items-center gap-6 text-xs font-medium text-slate-400">
          <span className="text-slate-300 font-semibold">Active: {activeTab.name}</span>
          <span aria-hidden="true">·</span>
          <span>{tabs.length} Batches Configured</span>
          <span aria-hidden="true">·</span>
          <span>Default: 1080p Full HD</span>
        </nav>

        <div className="flex items-center gap-2.5">
          <button
            onClick={handleAddChannelTab}
            className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/50 bg-violet-950/40 px-3.5 py-2 text-xs font-semibold text-violet-200 transition-colors hover:bg-violet-900/50 whitespace-nowrap"
            title="Open a new YouTube Channel Extractor tab"
          >
            <Tv className="h-3.5 w-3.5 text-violet-400" />
            <span>+ Channel Tab</span>
          </button>

          <button
            onClick={() => {
              if (activeTab.tabType === 'channel') {
                updateActiveTab({ rawInput: SAMPLE_CHANNEL_URLS.join('\n') });
                handleExtractChannels(SAMPLE_CHANNEL_URLS);
              } else {
                updateActiveTab({ rawInput: SAMPLE_BULK_URLS.join('\n') });
                handleResolveUrls(SAMPLE_BULK_URLS);
              }
            }}
            disabled={activeTab.isResolving}
            className="rounded-lg border border-slate-700 bg-slate-800/80 px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap disabled:opacity-50"
            title={activeTab.tabType === 'channel' ? 'Load sample YouTube channels' : 'Load sample YouTube URLs'}
          >
            {activeTab.tabType === 'channel' ? 'Load Sample Channels' : 'Load Sample Batch'}
          </button>

          <button
            onClick={handleClearHistoryAndCache}
            disabled={isClearingCache || hasActiveBackgroundWork}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors whitespace-nowrap disabled:opacity-40 ${
              confirmClearCache
                ? 'border-rose-500 bg-rose-600 text-white hover:bg-rose-500'
                : 'border-slate-700 bg-slate-800/80 text-slate-300 hover:border-rose-500/50 hover:text-rose-200 hover:bg-rose-950/30'
            }`}
            title="Clear saved tabs, localStorage history, and backend media cache"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>
              {isClearingCache
                ? 'Clearing...'
                : confirmClearCache
                  ? 'Confirm Clear All?'
                  : `Clear History${localCacheBytes > 0 ? ` (${formatCacheBytes(localCacheBytes)})` : ''}`}
            </span>
          </button>

          <button
            onClick={() => handleRunBulkDownloadActive('zip_bundle')}
            disabled={!canExportZipOrFolder || activeTab.isBatchRunning}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 whitespace-nowrap disabled:opacity-40"
            title={`Download ${buildTabZipBaseName(activeTab.name)}.zip`}
          >
            <FileArchive className="h-3.5 w-3.5" />
            <span>
              Download {buildTabZipBaseName(activeTab.name)}.zip (
              {selectedCount > 0 ? selectedCount : `${emptyFoldersReadyCount} empty`}
              )
            </span>
          </button>
        </div>
      </header>

      {/* Main 1440px Container */}
      <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 sm:px-6 py-5 space-y-5">
        {/* Multi-Batch Tabs Strip */}
        <BatchTabsBar
          tabs={tabs}
          activeTabId={activeTabId}
          onSelectTab={(id) => setActiveTabId(id)}
          onAddTab={handleAddTab}
          onAddChannelTab={handleAddChannelTab}
          onRenameTab={handleRenameTab}
          onDeleteTab={handleDeleteTab}
          onProcessAllTabsZip={handleProcessAndDownloadAllTabsZip}
          isProcessingAll={isProcessingAllTabs}
          allTabsStatusText={allTabsProgressText}
          allTabsProgress={allTabsProgress}
        />

        {/* Top Row: Bulk Link Ingestion / Channel Extractor + Pipeline Settings for Active Tab */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5" id="ingest-section">
          {/* Left 5 Columns: Bulk Link Input OR Multi-Channel Video Extractor */}
          <section className="lg:col-span-5 flex flex-col justify-between rounded-xl border border-slate-800/90 bg-[#0F1623] p-5">
            <div>
              {/* Tab Mode Switcher: Direct Links vs Channel Extractor */}
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-[#0B0F17] p-1">
                  <button
                    onClick={() => updateActiveTab({ tabType: 'links' })}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                      activeTab.tabType === 'links'
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    Direct Links
                  </button>
                  <button
                    onClick={() => updateActiveTab({ tabType: 'channel' })}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                      activeTab.tabType === 'channel'
                        ? 'bg-violet-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Tv className="h-3.5 w-3.5" />
                    Channel Extractor
                  </button>
                </div>

                <span className="text-[11px] font-mono text-slate-400">
                  ZIP: <strong className="text-slate-200">{buildTabZipBaseName(activeTab.name)}.zip</strong>
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-2">
                  <h1 className="text-base font-semibold text-white flex items-center gap-2">
                    <span>{activeTab.tabType === 'channel' ? '01. Channel Links:' : '01. Bulk Links:'}</span>
                    {isRenamingActiveTab ? (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={activeTabNameDraft}
                          onChange={(e) => setActiveTabNameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              if (activeTabNameDraft.trim()) {
                                handleRenameTab(activeTab.id, activeTabNameDraft.trim());
                              }
                              setIsRenamingActiveTab(false);
                            } else if (e.key === 'Escape') {
                              setIsRenamingActiveTab(false);
                            }
                          }}
                          autoFocus
                          className="w-36 rounded bg-slate-900 px-2 py-0.5 text-xs font-bold text-white border border-emerald-400 focus:outline-none"
                        />
                        <button
                          onClick={() => {
                            if (activeTabNameDraft.trim()) {
                              handleRenameTab(activeTab.id, activeTabNameDraft.trim());
                            }
                            setIsRenamingActiveTab(false);
                          }}
                          className="rounded bg-emerald-600 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-emerald-500"
                        >
                          Save
                        </button>
                        <button
                          onClick={() => setIsRenamingActiveTab(false)}
                          className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:text-white"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <span className="text-emerald-400 font-bold underline decoration-emerald-500/40">
                        {activeTab.name}
                      </span>
                    )}
                  </h1>

                  {!isRenamingActiveTab && (
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => {
                          setActiveTabNameDraft(activeTab.name);
                          setIsRenamingActiveTab(true);
                        }}
                        className="rounded p-1 text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                        title="Rename this batch"
                        aria-label="Rename this batch"
                      >
                        <Edit2 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => handleDeleteTab(activeTab.id)}
                        className="rounded p-1 text-slate-400 hover:text-rose-400 hover:bg-rose-950/40 transition-colors"
                        title={tabs.length === 1 ? 'Clear this batch' : `Delete ${activeTab.name}`}
                        aria-label="Delete this batch"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 text-xs text-slate-400 font-mono tabular-nums">
                  {activeTab.tabType === 'channel' ? (
                    <span>{inputStats.total} {inputStats.total === 1 ? 'channel' : 'channels'}</span>
                  ) : (
                    <>
                      <span>{inputStats.total} links</span>
                      <span aria-hidden="true">·</span>
                      <span>{inputStats.videos} vids</span>
                      <span aria-hidden="true">·</span>
                      <span>{inputStats.shorts} shorts</span>
                    </>
                  )}
                </div>
              </div>

              {activeTab.tabType === 'channel' ? (
                <>
                  <p className="text-xs text-slate-400 mb-2.5 leading-relaxed">
                    Paste multiple YouTube channel URLs or <span className="font-mono text-slate-200">@handles</span> (one per line). Each channel gets its own numbered folder (<span className="font-mono text-violet-300">01 username</span>, <span className="font-mono text-violet-300">02 username</span>...).
                  </p>

                  <textarea
                    value={activeTab.rawInput}
                    onChange={(e) => updateActiveTab({ rawInput: e.target.value })}
                    rows={5}
                    placeholder={'Paste multiple YouTube Channel links (one per line)...\nhttps://www.youtube.com/@mkbhd\nhttps://www.youtube.com/@veritasium\nhttps://www.youtube.com/channel/UC...'}
                    className="w-full rounded-lg border border-violet-500/30 bg-[#0B0F17] p-3.5 font-mono text-xs leading-relaxed text-slate-200 placeholder-slate-600 focus:border-violet-500 focus:outline-none"
                  />

                  {/* Channel Extraction Filters: Time Range + Content Type */}
                  <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="flex items-center gap-1 text-[11px] font-medium text-slate-300 mb-1">
                        <Clock className="h-3 w-3 text-violet-400" />
                        <span>Time Range</span>
                      </label>
                      <select
                        value={activeTab.channelTimeRange}
                        onChange={(e) =>
                          updateActiveTab({ channelTimeRange: e.target.value as ChannelTimeRange })
                        }
                        className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-2 text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                      >
                        <option value="24h">Last 24 Hours</option>
                        <option value="7d">Last 7 Days</option>
                        <option value="all">Full Channel (All URLs)</option>
                      </select>
                    </div>

                    <div>
                      <label className="flex items-center gap-1 text-[11px] font-medium text-slate-300 mb-1">
                        <Film className="h-3 w-3 text-violet-400" />
                        <span>Content Type</span>
                      </label>
                      <select
                        value={activeTab.channelContentType}
                        onChange={(e) =>
                          updateActiveTab({ channelContentType: e.target.value as ChannelContentType })
                        }
                        className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-2 text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                      >
                        <option value="all">All (Long Videos + Shorts)</option>
                        <option value="videos">Long Videos Only</option>
                        <option value="shorts">Shorts Only</option>
                      </select>
                    </div>
                  </div>

                  {/* Empty Channel Folder Option */}
                  <div className="mt-3 rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2">
                    <label className="inline-flex items-center gap-2 cursor-pointer text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={activeTab.config.includeEmptyChannelFolders}
                        onChange={(e) =>
                          updateActiveTab((t) => ({
                            ...t,
                            config: { ...t.config, includeEmptyChannelFolders: e.target.checked },
                          }))
                        }
                        className="h-4 w-4 rounded border-slate-700 bg-slate-900 text-violet-500 focus:ring-0"
                      />
                      <span>
                        Create empty numbered folder (e.g. <span className="font-mono text-violet-300">02 username</span>) if no content is found
                      </span>
                    </label>
                  </div>

                  {/* Extracted Channel Folder Summary + Copy/Export Links */}
                  {activeTab.extractedChannels && activeTab.extractedChannels.length > 0 && (
                    <div className="mt-3 rounded-lg border border-violet-500/30 bg-violet-950/20 p-2.5 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-violet-200 flex items-center gap-1.5">
                          <Folder className="h-3.5 w-3.5 text-violet-400" />
                          Channel Folders ({activeTab.extractedChannels.length})
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={handleCopyChannelExtractedLinks}
                            disabled={activeTab.queue.length === 0}
                            className="inline-flex items-center gap-1 rounded border border-violet-500/40 bg-slate-900 px-2 py-1 text-[11px] font-medium text-violet-200 hover:bg-violet-900/40 disabled:opacity-40"
                          >
                            {copiedChannelLinks ? (
                              <Check className="h-3 w-3 text-emerald-400" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            {copiedChannelLinks ? 'Copied URLs!' : `Copy ${activeTab.queue.length} URLs`}
                          </button>
                          <button
                            onClick={handleExportChannelLinksTxt}
                            disabled={activeTab.queue.length === 0}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                          >
                            <FileText className="h-3 w-3 text-sky-400" />
                            Links .TXT
                          </button>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto">
                        {activeTab.extractedChannels.map((ch) => (
                          <span
                            key={`${ch.channelIndex}-${ch.channelFolderName}`}
                            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-mono ${
                              ch.valid
                                ? 'bg-slate-900/90 text-slate-200 border border-slate-700'
                                : 'bg-rose-950/60 text-rose-300 border border-rose-500/40'
                            }`}
                            title={ch.error || ch.inputUrl}
                          >
                            <Folder className="h-3 w-3 text-violet-400" />
                            <span>{ch.channelFolderName}</span>
                            <span className={ch.extractedCount > 0 ? 'text-emerald-400' : 'text-amber-400'}>
                              ({ch.extractedCount > 0 ? ch.extractedCount : 'empty'})
                            </span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Clickable Empty Channels List + Open All + Manual Video Links Input */}
                  {emptyExtractedChannels.length > 0 && (
                    <div className="mt-3 rounded-lg border border-amber-500/40 bg-amber-950/20 p-3 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-amber-200 flex items-center gap-1.5">
                          <AlertCircle className="h-3.5 w-3.5 text-amber-400" />
                          No Content Found ({emptyExtractedChannels.length}) — Empty Folders Ready
                        </span>
                        <button
                          onClick={() => handleOpenAllEmptyChannels(emptyExtractedChannels)}
                          className="inline-flex items-center gap-1 rounded-md border border-amber-500/50 bg-amber-900/40 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-800/60 transition-colors"
                          title="Opens each empty channel in a new tab (if browser blocks multiple tabs, allow pop-ups or click links below)"
                        >
                          <ExternalLink className="h-3 w-3" />
                          Open All in New Tabs ({emptyExtractedChannels.length})
                        </button>
                      </div>

                      <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                        {emptyExtractedChannels.map((ch) => {
                          const draftKey = `${activeTab.id}::${ch.channelIndex}`;
                          const draftVal = manualLinksDrafts[draftKey] || '';
                          const rawLink = ch.channelUrl || ch.inputUrl;
                          const href = rawLink.startsWith('http')
                            ? rawLink
                            : `https://www.youtube.com/${rawLink.replace(/^\/+/, '')}`;
                          const isAdding = resolvingEmptyChannelKey === draftKey;

                          return (
                            <div
                              key={draftKey}
                              className="rounded-md border border-slate-800 bg-[#0B0F17]/90 p-2 space-y-1.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-violet-300">
                                  <Folder className="h-3 w-3" />
                                  {ch.channelFolderName}
                                </span>
                                <a
                                  href={href}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 underline truncate max-w-[260px]"
                                  title={href}
                                >
                                  <span className="truncate">{rawLink}</span>
                                  <ExternalLink className="h-3 w-3 shrink-0" />
                                </a>
                              </div>

                              <div className="flex items-center gap-1.5">
                                <textarea
                                  rows={1}
                                  value={draftVal}
                                  onChange={(e) =>
                                    setManualLinksDrafts((prev) => ({
                                      ...prev,
                                      [draftKey]: e.target.value,
                                    }))
                                  }
                                  placeholder={`Optional: paste manual video/Shorts URLs for ${ch.channelFolderName}...`}
                                  className="flex-1 rounded border border-slate-700 bg-slate-900/90 px-2 py-1 font-mono text-[11px] text-slate-200 placeholder-slate-500 focus:border-violet-500 focus:outline-none resize-y"
                                />
                                <button
                                  onClick={() => handleAddManualLinksToEmptyChannel(ch)}
                                  disabled={isAdding || !draftVal.trim()}
                                  className="inline-flex items-center gap-1 rounded bg-violet-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-violet-500 disabled:opacity-40 whitespace-nowrap"
                                >
                                  <Plus className="h-3 w-3" />
                                  {isAdding ? 'Adding...' : 'Add Links'}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p className="text-xs text-slate-400 mb-3 leading-relaxed">
                    Paste unlimited YouTube video or Shorts URLs (one per line). Order is preserved from <span className="font-mono text-slate-200">1</span> to <span className="font-mono text-slate-200">N</span> for this batch.
                  </p>

                  <textarea
                    value={activeTab.rawInput}
                    onChange={(e) => updateActiveTab({ rawInput: e.target.value })}
                    rows={7}
                    placeholder={'Paste YouTube or Shorts URLs here (one per line)...\nhttps://www.youtube.com/watch?v=...\nhttps://www.youtube.com/shorts/...'}
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 font-mono text-xs leading-relaxed text-slate-200 placeholder-slate-600 focus:border-emerald-500 focus:outline-none"
                  />
                </>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-800/70">
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.csv"
                  onChange={handleFileUpload}
                  className="hidden"
                />
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap"
                >
                  <Upload className="h-3.5 w-3.5" />
                  Import .TXT / .CSV
                </button>
                <button
                  onClick={() => updateActiveTab({ rawInput: '', extractedChannels: [] })}
                  className="rounded-lg px-2.5 py-2 text-xs text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-200 whitespace-nowrap"
                >
                  Clear Text
                </button>
              </div>

              {activeTab.tabType === 'channel' ? (
                <button
                  onClick={() => handleExtractChannels()}
                  disabled={activeTab.isResolving || parsedInputUrls.length === 0}
                  className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-violet-500 disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${activeTab.isResolving ? 'animate-spin' : ''}`} />
                  {activeTab.isResolving
                    ? 'Extracting Channels...'
                    : `Extract from ${parsedInputUrls.length} ${parsedInputUrls.length === 1 ? 'Channel' : 'Channels'}`}
                </button>
              ) : (
                <button
                  onClick={() => handleResolveUrls()}
                  disabled={activeTab.isResolving || parsedInputUrls.length === 0}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${activeTab.isResolving ? 'animate-spin' : ''}`} />
                  {activeTab.isResolving ? 'Scanning Links...' : `Add ${parsedInputUrls.length} Links to ${activeTab.name}`}
                </button>
              )}
            </div>
          </section>

          {/* Right 7 Columns: Resolution (Default 1080p + Best), Audio, File Naming (1..N), and Clean TXT Config */}
          <section
            id="config-section"
            className="lg:col-span-7 rounded-xl border border-slate-800/90 bg-[#0F1623] p-5 flex flex-col justify-between space-y-5"
          >
            {/* Section A: Resolution & Audio Selector */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <h2 className="text-base font-semibold text-white">
                  02. Resolution, Audio &amp; Naming ({activeTab.name})
                </h2>
                <span className="text-xs text-emerald-400 font-mono">
                  Default: 1080p HD (Best available supported)
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                {/* Media Mode */}
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Download Mode
                  </label>
                  <select
                    value={activeTab.config.mediaMode}
                    onChange={(e) =>
                      updateActiveTab((t) => ({
                        ...t,
                        config: { ...t.config, mediaMode: e.target.value as DownloadMediaMode },
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
                  >
                    <option value="video_only">HD Video (.MP4)</option>
                    <option value="audio_only">Audio Only (.MP3 / .WAV / .M4A)</option>
                    <option value="video_and_audio">Both HD Video + Separate Audio</option>
                  </select>
                </div>

                {/* Video Resolution: Default 1080p, with best option */}
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Video Resolution (Default: 1080p)
                  </label>
                  <select
                    value={activeTab.config.defaultResolution}
                    onChange={(e) => handleGlobalResolutionChange(e.target.value as VideoResolution)}
                    disabled={activeTab.config.mediaMode === 'audio_only'}
                    className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none disabled:opacity-50"
                  >
                    <option value="1080p">1080p (Full HD) [Default]</option>
                    <option value="best">Best Available (Max HD / 4K)</option>
                    <option value="2160p">2160p (4K Ultra HD)</option>
                    <option value="1440p">1440p (2K QHD)</option>
                    <option value="720p">720p (Standard HD)</option>
                    <option value="480p">480p (Medium)</option>
                    <option value="360p">360p (Data Saver)</option>
                  </select>
                </div>

                {/* Audio Format & Bitrate */}
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Audio Format &amp; Quality
                  </label>
                  <div className="flex gap-2">
                    <select
                      value={activeTab.config.audioFormat}
                      onChange={(e) =>
                        updateActiveTab((t) => ({
                          ...t,
                          config: { ...t.config, audioFormat: e.target.value as AudioFormat },
                        }))
                      }
                      className="w-1/2 rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-2 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
                    >
                      <option value="mp3">MP3</option>
                      <option value="m4a">M4A</option>
                      <option value="wav">WAV</option>
                    </select>
                    <select
                      value={activeTab.config.audioBitrate}
                      onChange={(e) =>
                        updateActiveTab((t) => ({
                          ...t,
                          config: { ...t.config, audioBitrate: e.target.value as '320' | '256' | '128' },
                        }))
                      }
                      className="w-1/2 rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-2 text-xs text-slate-100 font-mono tabular-nums focus:border-emerald-500 focus:outline-none"
                    >
                      <option value="320">320 kbps</option>
                      <option value="256">256 kbps</option>
                      <option value="128">128 kbps</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>

            {/* Section B: File Naming Rules (Original Title vs 1 to Nth Link Numbering) */}
            <div id="naming-section" className="border-t border-slate-800/80 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                <span className="text-xs font-semibold text-slate-200">
                  File Naming Rule (Original Title vs Link Numbering 1 to N)
                </span>
                <span className="font-mono text-xs text-emerald-400 truncate max-w-md">
                  Preview: {previewFilename}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-[11px] text-slate-400 mb-1">Naming Pattern</label>
                  <select
                    value={activeTab.config.namingPattern}
                    onChange={(e) =>
                      updateActiveTab((t) => ({
                        ...t,
                        config: { ...t.config, namingPattern: e.target.value as NamingPattern },
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
                  >
                    <option value="number_and_title">Link Number (1..N) + Original Title</option>
                    <option value="number_only">Link Number Only (1 to Nth)</option>
                    <option value="original_title">Original Video Title Only</option>
                    <option value="custom_prefix_number">Custom Prefix + Link Number (1..N)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Number Format</label>
                  <select
                    value={activeTab.config.numberPadding}
                    onChange={(e) =>
                      updateActiveTab((t) => ({
                        ...t,
                        config: { ...t.config, numberPadding: e.target.value as NumberPadding },
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-2 text-xs font-mono text-slate-100 focus:border-emerald-500 focus:outline-none"
                  >
                    <option value="pad2">01, 02 ... N</option>
                    <option value="none">1, 2 ... N</option>
                    <option value="pad3">001, 002 ... N</option>
                  </select>
                </div>

                <div>
                  {activeTab.config.namingPattern === 'custom_prefix_number' ? (
                    <>
                      <label className="block text-[11px] text-slate-400 mb-1">Custom Prefix</label>
                      <input
                        type="text"
                        value={activeTab.config.customPrefix}
                        onChange={(e) =>
                          updateActiveTab((t) => ({
                            ...t,
                            config: { ...t.config, customPrefix: e.target.value },
                          }))
                        }
                        placeholder="Clip"
                        className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-2 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
                      />
                    </>
                  ) : (
                    <>
                      <label className="block text-[11px] text-slate-400 mb-1">Start Number</label>
                      <input
                        type="number"
                        min={1}
                        value={activeTab.config.startIndex}
                        onChange={(e) =>
                          updateActiveTab((t) => ({
                            ...t,
                            config: {
                              ...t.config,
                              startIndex: Math.max(1, parseInt(e.target.value || '1', 10)),
                            },
                          }))
                        }
                        className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-2 text-xs font-mono tabular-nums text-slate-100 focus:border-emerald-500 focus:outline-none"
                      />
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Section C: Direct YouTube Transcript & HD Thumbnail Downloader Options */}
            <div className="border-t border-slate-800/80 pt-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-4">
                  <label className="inline-flex items-center gap-2 cursor-pointer text-xs text-slate-200">
                    <input
                      type="checkbox"
                      checked={activeTab.config.downloadTranscripts}
                      onChange={(e) =>
                        updateActiveTab((t) => ({
                          ...t,
                          config: { ...t.config, downloadTranscripts: e.target.checked },
                        }))
                      }
                      className="h-4 w-4 rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-0"
                    />
                    <span>
                      Include Direct YouTube Transcripts (<strong className="font-mono text-emerald-400">.TXT Clean Text</strong> — No Timestamps / No Line Breaks) with Download All
                    </span>
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={activeTab.config.transcriptFormat}
                    onChange={(e) =>
                      updateActiveTab((t) => ({
                        ...t,
                        config: { ...t.config, transcriptFormat: e.target.value as TranscriptFormat },
                      }))
                    }
                    className="rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-200 focus:border-emerald-500 focus:outline-none"
                  >
                    <option value="txt">.TXT Clean Text Only (No Timestamps / No Line Breaks)</option>
                    <option value="both">Both Clean .TXT + .SRT Subtitles</option>
                    <option value="srt">.SRT Subtitles Only</option>
                  </select>

                  <button
                    onClick={() => handleDownloadOnlyTranscripts('zip_bundle')}
                    disabled={activeTab.isBatchRunning || selectedCount === 0}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/50 bg-emerald-950/60 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition-colors hover:bg-emerald-900/70 whitespace-nowrap disabled:opacity-40"
                  >
                    <FileText className="h-3.5 w-3.5 text-emerald-400" />
                    Only Transcripts (.ZIP)
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-800/60 pt-3">
                <label className="inline-flex items-center gap-2 cursor-pointer text-xs text-slate-200">
                  <input
                    type="checkbox"
                    checked={activeTab.config.downloadThumbnails}
                    onChange={(e) =>
                      updateActiveTab((t) => ({
                        ...t,
                        config: { ...t.config, downloadThumbnails: e.target.checked },
                      }))
                    }
                    className="h-4 w-4 rounded border-slate-700 bg-slate-900 text-amber-500 focus:ring-0"
                  />
                  <span>
                    Include HD Video Thumbnails (<strong className="font-mono text-amber-400">.JPG Max-Res</strong>) inside ZIP &amp; with Video Downloads
                  </span>
                </label>

                <button
                  onClick={() => handleDownloadOnlyThumbnails('zip_bundle')}
                  disabled={activeTab.isBatchRunning || selectedCount === 0}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/50 bg-amber-950/50 px-3 py-1.5 text-xs font-semibold text-amber-200 transition-colors hover:bg-amber-900/60 whitespace-nowrap disabled:opacity-40"
                >
                  <ImageIcon className="h-3.5 w-3.5 text-amber-400" />
                  Only Thumbnails (.ZIP)
                </button>
              </div>
            </div>
          </section>
        </div>

        {/* Batch Action & Delivery Bar */}
        <section
          id="queue-section"
          className="rounded-xl border border-slate-800/90 bg-[#0F1623] p-4 flex flex-col gap-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            {/* Filter Tabs & Search */}
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800">
                <button
                  onClick={() => setFilterType('all')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    filterType === 'all'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  All in {activeTab.name} ({activeTab.queue.length})
                </button>
                <button
                  onClick={() => setFilterType('videos')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    filterType === 'videos'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Videos ({activeTab.queue.length - shortsInQueueCount})
                </button>
                <button
                  onClick={() => setFilterType('shorts')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    filterType === 'shorts'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Shorts ({shortsInQueueCount})
                </button>
                <button
                  onClick={() => setFilterType('completed')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    filterType === 'completed'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Completed ({activeTab.queue.filter((q) => q.status === 'completed').length})
                </button>
              </div>

              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search title or video ID..."
                  className="w-52 rounded-lg border border-slate-800 bg-[#0B0F17] py-1.5 pl-8 pr-3 text-xs text-slate-200 placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            {/* Delivery Actions: Only Transcripts ZIP + Only Thumbnails ZIP + Direct Folder + Tab ZIP + All Tabs ZIP */}
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                onClick={() => handleDownloadOnlyThumbnails('zip_bundle')}
                disabled={activeTab.isBatchRunning || selectedCount === 0}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-950/50 px-3.5 py-2 text-xs font-semibold text-amber-200 transition-colors hover:bg-amber-900/60 whitespace-nowrap disabled:opacity-40"
                title="Download ONLY HD .JPG thumbnails in a ZIP archive for this batch"
              >
                <ImageIcon className="h-4 w-4 text-amber-400" />
                Thumbnails (.ZIP) ({selectedCount})
              </button>

              <button
                onClick={() => handleDownloadOnlyTranscripts('zip_bundle')}
                disabled={activeTab.isBatchRunning || selectedCount === 0}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-950/50 px-3.5 py-2 text-xs font-semibold text-sky-200 transition-colors hover:bg-sky-900/60 whitespace-nowrap disabled:opacity-40"
                title="Download ONLY clean .TXT transcripts in a ZIP archive for this batch"
              >
                <FileText className="h-4 w-4 text-sky-400" />
                Transcripts (.ZIP) ({selectedCount})
              </button>

              <button
                onClick={() => handleRunBulkDownloadActive('direct_folder')}
                disabled={activeTab.isBatchRunning || !canExportZipOrFolder}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-4 py-2 text-xs font-semibold text-emerald-200 transition-colors hover:bg-emerald-900/60 whitespace-nowrap disabled:opacity-40"
              >
                <FolderDown className="h-4 w-4 text-emerald-400" />
                Direct to Folder ({selectedCount > 0 ? selectedCount : `${emptyFoldersReadyCount} empty`})
              </button>

              <button
                onClick={() => handleRunBulkDownloadActive('zip_bundle')}
                disabled={activeTab.isBatchRunning || !canExportZipOrFolder}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 whitespace-nowrap disabled:opacity-40"
              >
                <FileArchive className="h-4 w-4" />
                Download {buildTabZipBaseName(activeTab.name)}.zip (
                {selectedCount > 0 ? selectedCount : `${emptyFoldersReadyCount} empty`}
                )
              </button>

              {/* Automatic Process & Download Each Tab ZIP Button */}
              <button
                onClick={handleProcessAndDownloadAllTabsZip}
                disabled={
                  isProcessingAllTabs ||
                  tabs.every(
                    (t) =>
                      t.queue.filter((q) => q.selected && q.valid).length === 0 &&
                      !t.rawInput.trim()
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-teal-600 to-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-md transition-all hover:from-teal-500 hover:to-emerald-500 whitespace-nowrap disabled:opacity-40"
                title="Process every tab sequentially and download each tab's individual ZIP automatically"
              >
                <FolderArchiveIcon className="h-4 w-4" />
                <span>Process &amp; Download All Tabs ZIP</span>
              </button>
            </div>
          </div>

          {/* Progress & Status Bar for Active Tab */}
          {(activeTab.batchStatusText || activeTab.isBatchRunning) && (
            <div className="flex flex-col gap-1.5 rounded-lg border border-slate-800 bg-[#0B0F17] px-4 py-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-300 font-medium">
                  [{activeTab.name}] {activeTab.batchStatusText}
                </span>
                {activeTab.isBatchRunning && (
                  <span className="font-mono tabular-nums text-emerald-400">
                    {activeTab.batchOverallProgress || 0}%
                  </span>
                )}
              </div>
              {activeTab.isBatchRunning && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full bg-emerald-500 transition-transform duration-200 origin-left"
                    style={{ transform: `scaleX(${Math.max(0.03, (activeTab.batchOverallProgress || 0) / 100)})` }}
                  />
                </div>
              )}
            </div>
          )}

          {/* High-Density Batch Queue Table */}
          {activeTab.queue.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-[#0B0F17]/50 py-16 px-4 text-center">
              {activeTab.tabType === 'channel' ? (
                <>
                  <Tv className="h-10 w-10 text-violet-500/70 mb-3" />
                  <h3 className="text-sm font-semibold text-slate-200">
                    Channel Queue for &ldquo;{activeTab.name}&rdquo; is Empty
                  </h3>
                  <p className="mt-1 max-w-md text-xs text-slate-400">
                    Paste one or more YouTube channel URLs above, choose Last 24 Hours / Last 7 Days / Full Channel and Videos or Shorts, then click Extract. Each channel is saved into its own numbered folder (e.g. <span className="font-mono text-violet-300">01 username</span>) inside <span className="font-mono text-emerald-300">{buildTabZipBaseName(activeTab.name)}.zip</span>!
                  </p>
                  <div className="mt-4 flex items-center gap-3">
                    <button
                      onClick={() => {
                        updateActiveTab({ rawInput: SAMPLE_CHANNEL_URLS.join('\n') });
                        handleExtractChannels(SAMPLE_CHANNEL_URLS);
                      }}
                      disabled={activeTab.isResolving}
                      className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-violet-500"
                    >
                      <Tv className="h-3.5 w-3.5" />
                      Extract Sample Channels into {activeTab.name}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <Film className="h-10 w-10 text-slate-600 mb-3" />
                  <h3 className="text-sm font-semibold text-slate-200">
                    Queue for &ldquo;{activeTab.name}&rdquo; is Empty
                  </h3>
                  <p className="mt-1 max-w-md text-xs text-slate-400">
                    Paste any YouTube Videos or Shorts URLs into the box above and click &ldquo;Add Links to {activeTab.name}&rdquo;. Each batch tab operates independently and downloads as <span className="font-mono text-emerald-300">{buildTabZipBaseName(activeTab.name)}.zip</span>!
                  </p>
                  <div className="mt-4 flex items-center gap-3">
                    <button
                      onClick={() => {
                        updateActiveTab({ rawInput: SAMPLE_BULK_URLS.join('\n') });
                        handleResolveUrls(SAMPLE_BULK_URLS);
                      }}
                      disabled={activeTab.isResolving}
                      className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Load Sample Links into {activeTab.name}
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-800/90 bg-[#0B0F17]">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-[11px] font-semibold text-slate-400">
                    <th className="py-3 pl-4 pr-2 w-10">
                      <button
                        onClick={() => {
                          const allSelected = activeTab.queue.every((q) => q.selected);
                          updateActiveTab((t) => ({
                            ...t,
                            queue: t.queue.map((q) => ({ ...q, selected: !allSelected && q.valid })),
                          }));
                        }}
                        className="text-slate-400 hover:text-white"
                        aria-label="Toggle select all"
                      >
                        {activeTab.queue.length > 0 && activeTab.queue.every((q) => q.selected) ? (
                          <CheckSquare className="h-4 w-4 text-emerald-400" />
                        ) : (
                          <Square className="h-4 w-4" />
                        )}
                      </button>
                    </th>
                    <th className="py-3 px-2 w-12 font-mono">#</th>
                    <th className="py-3 px-3">Media &amp; Metadata</th>
                    <th className="py-3 px-3">Output Filename Preview (1..N / Title)</th>
                    <th className="py-3 px-3 w-36">Resolution</th>
                    <th className="py-3 px-3 w-44">YouTube Transcript (.TXT)</th>
                    <th className="py-3 pl-3 pr-4 text-right w-56">Quick Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 text-xs">
                  {filteredQueue.map((item) => {
                    const videoOutputName = buildFormattedFilename(item, activeTab.config, 'mp4');
                    const audioOutputName = buildFormattedFilename(item, activeTab.config, activeTab.config.audioFormat);
                    const primaryPreviewName =
                      activeTab.config.mediaMode === 'audio_only' ? audioOutputName : videoOutputName;

                    return (
                      <tr
                        key={item.id}
                        className={`transition-colors hover:bg-slate-900/40 ${
                          !item.selected ? 'opacity-60' : ''
                        }`}
                      >
                        {/* Select Checkbox */}
                        <td className="py-3 pl-4 pr-2 align-middle">
                          <button
                            onClick={() =>
                              updateActiveTab((t) => ({
                                ...t,
                                queue: t.queue.map((q) => (q.id === item.id ? { ...q, selected: !q.selected } : q)),
                              }))
                            }
                            disabled={!item.valid}
                            className="text-slate-400 hover:text-white disabled:opacity-30"
                          >
                            {item.selected ? (
                              <CheckSquare className="h-4 w-4 text-emerald-400" />
                            ) : (
                              <Square className="h-4 w-4" />
                            )}
                          </button>
                        </td>

                        {/* Link Number (1 to Nth) */}
                        <td className="py-3 px-2 align-middle font-mono tabular-nums text-slate-400">
                          {String(activeTab.config.startIndex + item.linkIndex - 1).padStart(2, '0')}
                        </td>

                        {/* Thumbnail + Title + Metadata */}
                        <td className="py-3 px-3 align-middle">
                          <div className="flex items-center gap-3">
                            <div className="relative h-11 w-19 shrink-0 overflow-hidden rounded bg-slate-800 border border-slate-700/60 flex items-center justify-center">
                              {item.thumbnailUrl && !failedThumbIds[item.id] ? (
                                <img
                                  src={item.thumbnailUrl}
                                  alt={item.title}
                                  referrerPolicy="no-referrer"
                                  onError={() =>
                                    setFailedThumbIds((prev) => ({ ...prev, [item.id]: true }))
                                  }
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <Film className="h-4 w-4 text-slate-500" />
                              )}
                            </div>

                            <div className="min-w-0 max-w-md">
                              <div className="font-medium text-slate-100 truncate">
                                {item.title}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                                {item.channelFolderName && (
                                  <>
                                    <span className="inline-flex items-center gap-1 rounded bg-violet-500/15 border border-violet-500/30 px-1.5 py-0.2 font-mono text-[10px] text-violet-300">
                                      <Folder className="h-2.5 w-2.5" />
                                      {item.channelFolderName}
                                    </span>
                                    <span aria-hidden="true">·</span>
                                  </>
                                )}
                                <span className={item.isShort ? 'text-amber-400 font-medium' : 'text-slate-300'}>
                                  {item.isShort ? 'YouTube Short (9:16)' : 'YouTube Video (16:9)'}
                                </span>
                                <span aria-hidden="true">·</span>
                                <span className="truncate max-w-[140px]">{item.author}</span>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono tabular-nums">
                                  {formatDuration(item.durationSeconds)}
                                </span>
                                {item.publishedText && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="text-slate-400">{item.publishedText}</span>
                                  </>
                                )}
                                {item.status !== 'idle' && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span
                                      className={`inline-flex items-center gap-1 font-medium ${
                                        item.status === 'completed'
                                          ? 'text-emerald-400'
                                          : item.status === 'error'
                                            ? 'text-rose-400'
                                            : 'text-amber-300'
                                      }`}
                                    >
                                      {item.status === 'completed' && (
                                        <CheckCircle2 className="h-3 w-3" />
                                      )}
                                      {item.status === 'error' && (
                                        <AlertCircle className="h-3 w-3" />
                                      )}
                                      {item.statusMessage || item.status}
                                    </span>
                                  </>
                                )}
                              </div>

                              {(activeTab.tabType === 'channel' || item.publishedAtMs || item.publishedText) && (
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                                  <span className="inline-flex items-center gap-1 rounded bg-slate-900/90 border border-slate-700/80 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                                    <Clock className="h-2.5 w-2.5 text-emerald-400 shrink-0" />
                                    <span>
                                      {formatPakistanTime(
                                        item.publishedAtMs,
                                        item.publishedText,
                                        item.publishedTimeExact
                                      )}
                                    </span>
                                  </span>
                                  {item.publishedText && (
                                    <span className="text-[10px] text-slate-500">
                                      ({item.publishedText})
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>

                        {/* Output Filename Preview */}
                        <td className="py-3 px-3 align-middle">
                          <div
                            className="font-mono text-xs text-slate-200 truncate max-w-[280px]"
                            title={item.channelFolderName ? `${item.channelFolderName}/${primaryPreviewName}` : primaryPreviewName}
                          >
                            {item.channelFolderName ? (
                              <span>
                                <span className="text-violet-300">{item.channelFolderName}/</span>
                                {primaryPreviewName}
                              </span>
                            ) : (
                              primaryPreviewName
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
                            {[
                              activeTab.config.mediaMode === 'video_and_audio' ? `+ ${audioOutputName}` : null,
                              activeTab.config.downloadTranscripts
                                ? `+ .${activeTab.config.transcriptFormat === 'both' ? 'srt/.txt' : activeTab.config.transcriptFormat}`
                                : null,
                              activeTab.config.downloadThumbnails ? '+ .jpg' : null,
                            ]
                              .filter(Boolean)
                              .join(' ') || 'Direct stream'}
                          </div>
                        </td>

                        {/* Per-Item Resolution Override: Default 1080p, with best option */}
                        <td className="py-3 px-3 align-middle">
                          <select
                            value={item.selectedResolution}
                            onChange={(e) => {
                              const newRes = e.target.value as VideoResolution;
                              updateActiveTab((t) => ({
                                ...t,
                                queue: t.queue.map((q) => (q.id === item.id ? { ...q, selectedResolution: newRes } : q)),
                              }));
                            }}
                            disabled={activeTab.config.mediaMode === 'audio_only'}
                            aria-label={`Resolution for ${item.title}`}
                            className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-xs font-mono tabular-nums text-slate-200 focus:border-emerald-500 focus:outline-none disabled:opacity-40"
                          >
                            <option value="1080p">1080p (Default)</option>
                            <option value="best">Best (Max HD)</option>
                            <option value="2160p">2160p 4K</option>
                            <option value="1440p">1440p 2K</option>
                            <option value="720p">720p HD</option>
                            <option value="480p">480p</option>
                            <option value="360p">360p</option>
                          </select>
                        </td>

                        {/* Direct YouTube Transcript Status & Inspector */}
                        <td className="py-3 px-3 align-middle">
                          <div className="flex flex-col items-start gap-1">
                            <span className="text-[11px] text-slate-400">
                              {item.transcriptTxt
                                ? 'Clean .TXT Ready'
                                : 'No Captions on YT'}
                            </span>
                            <button
                              onClick={() => setInspectingItem(item)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 hover:text-emerald-300 transition-colors whitespace-nowrap"
                            >
                              <FileText className="h-3.5 w-3.5" />
                              {item.transcriptTxt
                                ? 'View / Copy Clean .TXT'
                                : 'Check YT Captions'}
                            </button>
                          </div>
                        </td>

                        {/* Row Quick Actions: Video, Audio, Clean TXT, Remove */}
                        <td className="py-3 pl-3 pr-4 align-middle text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              onClick={() => handleDownloadSingleItem(item, 'video_only')}
                              disabled={item.status === 'downloading'}
                              title="Download HD Video (.MP4)"
                              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/90 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap disabled:opacity-40"
                            >
                              <Download className="h-3.5 w-3.5 text-emerald-400" />
                              MP4
                            </button>
                            <button
                              onClick={() => handleDownloadSingleItem(item, 'audio_only')}
                              disabled={item.status === 'downloading'}
                              title={`Download Audio (.${activeTab.config.audioFormat.toUpperCase()})`}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/90 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap disabled:opacity-40"
                            >
                              <Music className="h-3.5 w-3.5 text-sky-400" />
                              {activeTab.config.audioFormat.toUpperCase()}
                            </button>
                            <button
                              onClick={() => handleDownloadSingleTranscriptTxt(item)}
                              disabled={item.status === 'transcribing'}
                              title="Download Direct YouTube Clean .TXT Transcript (No Timestamps, No Line Breaks)"
                              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/90 px-2 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap disabled:opacity-40"
                            >
                              <FileText className="h-3.5 w-3.5 text-amber-400" />
                              TXT
                            </button>
                            <button
                              onClick={() => handleDownloadSingleThumbnail(item)}
                              disabled={item.status === 'downloading' || !item.videoId}
                              title="Download HD Video Thumbnail (.JPG)"
                              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/90 px-2 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap disabled:opacity-40"
                            >
                              <ImageIcon className="h-3.5 w-3.5 text-purple-400" />
                              JPG
                            </button>
                            <button
                              onClick={() =>
                                updateActiveTab((t) => ({
                                  ...t,
                                  queue: t.queue
                                    .filter((q) => q.id !== item.id)
                                    .map((q, idx) => ({ ...q, linkIndex: idx + 1 })),
                                }))
                              }
                              title="Remove from queue"
                              className="rounded-md p-1.5 text-slate-500 transition-colors hover:bg-slate-800 hover:text-rose-400"
                              aria-label="Remove item"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Queue Footer Controls */}
          {activeTab.queue.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs text-slate-400">
              <div className="flex items-center gap-3">
                <span>
                  Batch <strong className="font-semibold text-white">{activeTab.name}</strong>: Showing{' '}
                  <strong className="font-mono text-slate-200">{filteredQueue.length}</strong> of{' '}
                  <strong className="font-mono text-slate-200">{activeTab.queue.length}</strong> items
                </span>
                <span aria-hidden="true">·</span>
                <div className="inline-flex items-center gap-1.5">
                  <Sliders className="h-3.5 w-3.5 text-slate-500" />
                  <span>Parallel Streams:</span>
                  <select
                    value={activeTab.config.concurrency}
                    onChange={(e) =>
                      updateActiveTab((t) => ({
                        ...t,
                        config: { ...t.config, concurrency: parseInt(e.target.value, 10) },
                      }))
                    }
                    className="rounded border border-slate-700 bg-[#0B0F17] px-1.5 py-0.5 font-mono text-xs text-slate-200"
                  >
                    <option value={1}>1x Sequential</option>
                    <option value={3}>3x Fast Parallel</option>
                    <option value={5}>5x Turbo Parallel</option>
                  </select>
                </div>
              </div>

              <button
                onClick={() => {
                  updateActiveTab({ queue: [], batchStatusText: '' });
                }}
                className="text-xs text-rose-400 hover:text-rose-300 transition-colors"
              >
                Clear Queue for {activeTab.name}
              </button>
            </div>
          )}
        </section>

        {/* Section 04: Multi-Batch Global Operations & All-Tabs Automatic Downloader */}
        <section
          id="multi-batch-pipeline"
          className="rounded-xl border border-emerald-500/30 bg-gradient-to-b from-[#0F1623] to-[#0A101A] p-5 shadow-xl space-y-4"
        >
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded bg-emerald-500/20 text-emerald-400 font-bold text-xs">
                  04
                </span>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  Multi-Batch Sequential Pipeline (Auto-ZIP Per Tab)
                </h2>
              </div>
              <p className="mt-1 text-xs text-slate-400 max-w-2xl leading-relaxed">
                Run all batch tabs in one sequence. StreamVault processes each tab independently, fetches its YouTube videos or Shorts in Full HD 1080p / Best quality, compiles clean transcripts, generates a separate ZIP for each tab, and automatically triggers an individual download for each batch one by one.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={handleProcessAndDownloadAllTabsZip}
                disabled={isProcessingAllTabs || tabs.every((t) => t.queue.length === 0 && !t.rawInput.trim())}
                className="inline-flex items-center gap-2.5 rounded-xl bg-gradient-to-r from-emerald-500 via-teal-500 to-emerald-600 px-5 py-3 text-xs sm:text-sm font-bold text-white shadow-lg shadow-emerald-950/60 hover:from-emerald-400 hover:to-teal-400 transition-all disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap active:scale-[0.99]"
                title="Automatically processes each tab and downloads its individual ZIP archive"
              >
                <FolderArchiveIcon className="h-5 w-5" />
                <span>
                  {isProcessingAllTabs
                    ? 'Processing Batches Sequentially...'
                    : `⚡ Process All Tabs & Auto-Download Each ZIP (${tabs.filter((t) => t.queue.some((q) => q.selected && q.valid) || t.rawInput.trim()).length}/${tabs.length})`}
                </span>
              </button>
            </div>
          </div>

          {/* Real-time multi-tab progress indicator */}
          {isProcessingAllTabs && (
            <div className="flex flex-col gap-2 rounded-lg border border-emerald-500/40 bg-emerald-950/40 p-3.5">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-2 font-semibold text-emerald-300">
                  <RefreshCw className="h-4 w-4 animate-spin text-emerald-400" />
                  {allTabsProgressText || 'Processing batches sequentially...'}
                </span>
                <span className="font-mono font-bold text-emerald-400 tabular-nums">
                  {allTabsProgress}%
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full bg-gradient-to-r from-emerald-500 to-teal-400 transition-all duration-300"
                  style={{ width: `${Math.max(3, allTabsProgress)}%` }}
                />
              </div>
            </div>
          )}

          {/* Cards for each configured batch */}
          <div className="pt-2">
            <div className="text-xs font-semibold text-slate-300 mb-2.5 flex items-center justify-between">
              <span>All Configured Batches ({tabs.length}):</span>
              <div className="flex items-center gap-3">
                <button
                  onClick={handleAddChannelTab}
                  className="inline-flex items-center gap-1 text-xs text-violet-400 hover:text-violet-300 transition-colors"
                >
                  <Tv className="h-3.5 w-3.5" />
                  <span>Add Channel Tab</span>
                </button>
                <button
                  onClick={handleAddTab}
                  className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300 transition-colors"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Another Batch</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
              {tabs.map((tab, idx) => {
                const validCount = tab.queue.filter((q) => q.valid).length;
                const rawCount = tab.rawInput.split(/[\r\n,\s]+/).filter((s) => s.trim().length > 0).length;
                const effectiveCount = validCount > 0 ? validCount : rawCount;
                const isActive = tab.id === activeTabId;

                return (
                  <div
                    key={tab.id}
                    onClick={() => setActiveTabId(tab.id)}
                    className={`cursor-pointer rounded-lg border p-3 flex flex-col justify-between transition-all ${
                      isActive
                        ? 'border-emerald-500/60 bg-slate-800/90 ring-1 ring-emerald-500/30 shadow-md'
                        : 'border-slate-800 bg-[#0B0F17]/80 hover:border-slate-700 hover:bg-slate-800/40'
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-1 mb-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {tab.tabType === 'channel' && (
                            <span className="rounded bg-violet-500/20 border border-violet-500/40 px-1 py-0.2 text-[9px] font-mono font-bold text-violet-300 shrink-0">
                              CH
                            </span>
                          )}
                          <span className="font-bold text-xs text-slate-100 truncate">
                            {tab.name || `Batch ${idx + 1}`}
                          </span>
                        </div>
                        <span className="rounded-full bg-slate-900 border border-slate-700 px-2 py-0.5 text-[10px] font-mono text-emerald-400 shrink-0">
                          {effectiveCount} {tab.tabType === 'channel' && validCount === 0 ? (effectiveCount === 1 ? 'ch' : 'chs') : effectiveCount === 1 ? 'link' : 'links'}
                        </span>
                      </div>

                      <div className="text-[11px] text-slate-400 space-y-0.5">
                        <div>
                          Mode:{' '}
                          <span className="text-slate-200">
                            {tab.tabType === 'channel'
                              ? `Channel (${tab.channelTimeRange === 'all' ? 'Full' : tab.channelTimeRange})`
                              : tab.config.mediaMode === 'video_only'
                                ? 'HD Video (MP4)'
                                : tab.config.mediaMode === 'audio_only'
                                  ? `Audio (${tab.config.audioFormat.toUpperCase()})`
                                  : 'Video + Audio'}
                          </span>
                        </div>
                        <div>
                          ZIP Name:{' '}
                          <span className="text-emerald-400 font-mono">
                            {buildTabZipBaseName(tab.name)}.zip
                          </span>
                        </div>
                        {tab.config.downloadThumbnails && (
                          <div>
                            Thumbnails:{' '}
                            <span className="text-amber-400 font-mono">Included (.JPG)</span>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex items-center justify-between gap-1">
                      <button
                        onClick={async (e) => {
                          e.stopPropagation();
                          const readyTab = tab.queue.length === 0 && tab.rawInput.trim() ? await resolveTabIfNeeded(tab) : tab;
                          handleRunBulkDownloadForTab(readyTab, 'zip_bundle');
                        }}
                        disabled={
                          (effectiveCount === 0 && getEmptyChannelFolders(tab).length === 0) ||
                          tab.isBatchRunning
                        }
                        className="inline-flex items-center gap-1 rounded bg-emerald-600/90 px-2 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                        title={`Download ${buildTabZipBaseName(tab.name)}.zip`}
                      >
                        <FileArchive className="h-3 w-3" />
                        <span>Download ZIP</span>
                      </button>

                      <div className="flex items-center gap-1">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setActiveTabId(tab.id);
                            setActiveTabNameDraft(tab.name);
                            setIsRenamingActiveTab(true);
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                          }}
                          className="rounded p-1 text-slate-400 hover:text-white hover:bg-slate-700"
                          title="Rename batch"
                        >
                          <Edit2 className="h-3 w-3" />
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteTab(tab.id);
                          }}
                          className="rounded p-1 text-slate-400 hover:text-rose-400 hover:bg-rose-950/40"
                          title={tabs.length === 1 ? 'Clear batch' : 'Delete batch'}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      </main>

      {/* Quiet Footer */}
      <footer className="border-t border-slate-800/70 py-4 px-6 text-center text-xs text-slate-500">
        StreamVault Bulk Studio · Multi-Batch Tabs Support · Independent Zip Creation Per Batch · Sequential All-Batches Download · Default 1080p Resolution
      </footer>

      {/* Direct YouTube Transcript Inspector Modal */}
      <TranscriptModal
        item={inspectingItem}
        config={activeTab.config}
        onClose={() => setInspectingItem(null)}
        onFetchDirectTranscript={async (targetItem) => {
          await transcribeQueueItem(targetItem, activeTab.id, true);
        }}
      />
    </div>
  );
}
