export type VideoResolution = '1080p' | 'best' | '2160p' | '1440p' | '720p' | '480p' | '360p';
export type AudioFormat = 'mp3' | 'm4a' | 'wav';
export type DownloadMediaMode = 'video_only' | 'audio_only' | 'video_and_audio';
export type NamingPattern = 'original_title' | 'number_only' | 'number_and_title' | 'custom_prefix_number';
export type NumberPadding = 'none' | 'pad2' | 'pad3';
export type TranscriptFormat = 'txt' | 'srt' | 'both';
export type BatchTabType = 'links' | 'channel';
export type ChannelTimeRange = '24h' | '7d' | 'all';
export type ChannelContentType = 'all' | 'videos' | 'shorts';

export interface ChannelSummary {
  channelIndex: number;
  inputUrl: string;
  channelUrl?: string;
  valid: boolean;
  error?: string;
  channelId: string;
  channelUsername: string;
  channelTitle: string;
  channelFolderName: string; // e.g., "01 usernamexyz"
  extractedCount: number;
}

export interface TranscriptSegment {
  start: number;
  duration: number;
  text: string;
}

export interface QueueItem {
  id: string;
  linkIndex: number; // 1 to Nth link order
  originalUrl: string;
  videoId: string | null;
  valid: boolean;
  error?: string;
  title: string;
  author: string;
  thumbnailUrl: string;
  isShort: boolean;
  durationSeconds: number;
  selected: boolean;
  selectedResolution: VideoResolution;
  includeAudio: boolean;
  includeTranscript: boolean;
  includeThumbnail: boolean;
  hasNativeTranscript: boolean;
  transcriptSource: 'youtube_captions' | 'none';
  transcriptSegments?: TranscriptSegment[];
  transcriptSrt?: string;
  transcriptTxt?: string; // Clean continuous text: no timestamps, no line breaks
  status: 'idle' | 'resolving' | 'transcribing' | 'downloading' | 'completed' | 'error';
  progress: number;
  statusMessage?: string;
  channelIndex?: number;
  channelUsername?: string;
  channelFolderName?: string; // e.g., "01 usernamexyz"
  publishedText?: string;
  publishedAtMs?: number | null;
  publishedTimeExact?: boolean;
}

export interface BatchConfig {
  mediaMode: DownloadMediaMode;
  defaultResolution: VideoResolution;
  audioFormat: AudioFormat;
  audioBitrate: '320' | '256' | '128';
  namingPattern: NamingPattern;
  numberPadding: NumberPadding;
  startIndex: number;
  customPrefix: string;
  sanitizeSpaces: boolean;
  downloadTranscripts: boolean; // Include clean .txt transcripts when clicking Download All
  transcriptFormat: TranscriptFormat;
  downloadThumbnails: boolean; // Include HD .jpg thumbnails when downloading videos / ZIP
  includeEmptyChannelFolders: boolean; // Create empty numbered channel folders even if 0 videos found
  concurrency: number; // Parallel streams (1, 3, 5)
  deliveryMethod: 'direct_folder' | 'zip_bundle';
}

export interface BatchTab {
  id: string;
  name: string;
  tabType: BatchTabType;
  rawInput: string;
  queue: QueueItem[];
  config: BatchConfig;
  channelTimeRange: ChannelTimeRange;
  channelContentType: ChannelContentType;
  extractedChannels?: ChannelSummary[];
  batchStatusText?: string;
  batchOverallProgress?: number;
  isResolving?: boolean;
  isBatchRunning?: boolean;
}

export const createDefaultBatchConfig = (): BatchConfig => ({
  mediaMode: 'video_only',
  defaultResolution: '1080p',
  audioFormat: 'mp3',
  audioBitrate: '320',
  namingPattern: 'number_and_title',
  numberPadding: 'pad2',
  startIndex: 1,
  customPrefix: 'YT_Clip',
  sanitizeSpaces: false,
  downloadTranscripts: false, // Disabled by default as requested
  transcriptFormat: 'txt',
  downloadThumbnails: false, // Enabled via checkbox when user wants thumbnails in ZIP/downloads
  includeEmptyChannelFolders: true, // Always create numbered channel folder even when no content is found
  concurrency: 3,
  deliveryMethod: 'zip_bundle',
});

export const createDefaultBatchTab = (
  id: string,
  name: string,
  tabType: BatchTabType = 'links'
): BatchTab => ({
  id,
  name,
  tabType,
  rawInput: '', // Empty by default as requested
  queue: [],    // Empty by default as requested
  config: createDefaultBatchConfig(),
  channelTimeRange: '7d',
  channelContentType: 'all',
  extractedChannels: [],
  batchStatusText: '',
  batchOverallProgress: 0,
  isResolving: false,
  isBatchRunning: false,
});

export function buildTabZipBaseName(tabName: string): string {
  const cleaned = (tabName || 'Batch')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return cleaned || 'Batch';
}

export function sanitizeFilePart(input: string, replaceSpacesWithUnderscore: boolean): string {
  const cleaned = input
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110);
  if (!cleaned) return 'YouTube_Media';
  return replaceSpacesWithUnderscore ? cleaned.replace(/\s+/g, '_') : cleaned;
}

export function formatIndexNumber(index: number, padding: NumberPadding): string {
  if (padding === 'pad2') return String(index).padStart(2, '0');
  if (padding === 'pad3') return String(index).padStart(3, '0');
  return String(index);
}

export function buildFormattedFilename(
  item: { linkIndex: number; title: string; videoId: string | null },
  config: BatchConfig,
  extension: string
): string {
  const effectiveNum = config.startIndex + (item.linkIndex - 1);
  const numStr = formatIndexNumber(effectiveNum, config.numberPadding);
  const cleanTitle = sanitizeFilePart(item.title || item.videoId || 'Video', config.sanitizeSpaces);
  const cleanPrefix = sanitizeFilePart(config.customPrefix || 'Video', config.sanitizeSpaces);
  const sep = config.sanitizeSpaces ? '_' : ' - ';

  let base = cleanTitle;
  switch (config.namingPattern) {
    case 'original_title':
      base = cleanTitle;
      break;
    case 'number_only':
      base = numStr;
      break;
    case 'number_and_title':
      base = `${numStr}${sep}${cleanTitle}`;
      break;
    case 'custom_prefix_number':
      base = `${cleanPrefix}_${numStr}`;
      break;
  }

  return `${base}.${extension.replace(/^\./, '')}`;
}

export function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '0:45';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatPakistanTime(
  publishedAtMs?: number | null,
  fallbackText?: string,
  exact?: boolean
): string {
  if (publishedAtMs && !isNaN(publishedAtMs)) {
    try {
      const formatted = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Karachi',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: exact ? '2-digit' : undefined,
        hour12: true,
      })
        .format(new Date(publishedAtMs))
        .replace(/\b(am|pm)\b/gi, (m) => m.toUpperCase());
      return `${exact ? '' : '~'}${formatted} PKT`;
    } catch {
      // Fallback below
    }
  }
  return fallbackText ? `${fallbackText} (PKT n/a)` : 'Upload time unavailable';
}

// Convert segments or raw text into clean continuous text with NO timestamps and NO line breaks
export function toCleanContinuousText(segmentsOrText: TranscriptSegment[] | string): string {
  const raw = Array.isArray(segmentsOrText)
    ? segmentsOrText.map((s) => s.text || '').join(' ')
    : String(segmentsOrText || '');

  return raw
    .replace(/\[\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\]/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const SAMPLE_BULK_URLS = [
  'https://www.youtube.com/watch?v=jNQXAC9IVRw',
  'https://www.youtube.com/shorts/M7lc1UVf-VE',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://www.youtube.com/shorts/9bZkp7q19f0',
  'https://www.youtube.com/watch?v=fJ9rUzIMcZQ',
];

export const SAMPLE_CHANNEL_URLS = [
  'https://www.youtube.com/@mkbhd',
  'https://www.youtube.com/@veritasium',
];
