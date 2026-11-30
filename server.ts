import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import { createDecipheriv, createHash } from 'crypto';
import { Readable } from 'stream';
import dotenv from 'dotenv';
import { YoutubeTranscript } from 'youtube-transcript';

dotenv.config();

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Rejection:', reason);
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface TranscriptSegment {
  start: number;
  duration: number;
  text: string;
}

const SAVETUBE_SECRET_KEY_HEX = 'C5D58EF67A7584E4A29F6C35BBC4EB12';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36';

interface SaveTubeDecodedInfo {
  id: string;
  key: string;
  title: string;
  duration: number;
  thumbnail: string;
  video_formats?: Array<{
    height?: number;
    quality: number;
    url?: string;
    label?: string;
  }>;
  audio_formats?: Array<{
    quality: number;
    label?: string;
  }>;
}

interface ResolvedStreamCacheEntry {
  downloadUrl: string;
  totalBytes: number;
  acceptRanges: boolean;
  contentType: string;
  resolvedQuality: string;
  timestamp: number;
}

// Cache resolved CDN URLs for 15 minutes to avoid redundant mux waits
const streamCache = new Map<string, ResolvedStreamCacheEntry>();

function decodeSaveTubePayload(encryptedBase64: string): SaveTubeDecodedInfo {
  const data = Buffer.from(encryptedBase64, 'base64');
  const iv = data.subarray(0, 16);
  const content = data.subarray(16);
  const key = Buffer.from(SAVETUBE_SECRET_KEY_HEX, 'hex');
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  const decrypted = Buffer.concat([decipher.update(content), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8'));
}

const HEALTHY_SAVETUBE_CDNS = [
  'cdn400.savetube.vip',
  'cdn401.savetube.vip',
  'cdn403.savetube.vip',
  'cdn405.savetube.vip',
  'cdn406.savetube.vip',
];
const DEAD_SAVETUBE_CDNS = new Set(['cdn402.savetube.vip', 'cdn404.savetube.vip']);

function getOrderedHealthyCdns(preferredCdn?: string): string[] {
  const pool = [...HEALTHY_SAVETUBE_CDNS];
  // Shuffle backup order lightly for load distribution
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  if (preferredCdn && !DEAD_SAVETUBE_CDNS.has(preferredCdn)) {
    return [preferredCdn, ...pool.filter((c) => c !== preferredCdn)];
  }
  return pool;
}

async function getSaveTubeCdn(): Promise<string> {
  try {
    const res = await fetch('https://media.savetube.vip/api/random-cdn', {
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const data = (await res.json()) as { cdn?: string };
      if (data.cdn && !DEAD_SAVETUBE_CDNS.has(data.cdn)) {
        return data.cdn;
      }
    }
  } catch {
    // Fallback to known active CDN node
  }
  return HEALTHY_SAVETUBE_CDNS[Math.floor(Math.random() * HEALTHY_SAVETUBE_CDNS.length)];
}

async function fetchSaveTubeVideoInfoOnCdn(
  videoId: string,
  cdn: string,
  timeoutMs: number = 10000
): Promise<{ cdn: string; info: SaveTubeDecodedInfo } | null> {
  if (DEAD_SAVETUBE_CDNS.has(cdn)) return null;
  try {
    const infoRes = await fetch(`https://${cdn}/v2/info`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': BROWSER_USER_AGENT,
        Referer: 'https://save-tube.com/',
      },
      body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${videoId}` }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!infoRes.ok) return null;
    const infoJson = (await infoRes.json()) as { status?: boolean; data?: string };
    if (!infoJson.data) return null;

    const decoded = decodeSaveTubePayload(infoJson.data);
    if (decoded && decoded.key) {
      return { cdn, info: decoded };
    }
  } catch {
    // Ignore failed CDN node
  }
  return null;
}

async function fetchSaveTubeVideoInfo(videoId: string): Promise<{ cdn: string; info: SaveTubeDecodedInfo } | null> {
  const randomCandidate = await getSaveTubeCdn();
  const candidates = getOrderedHealthyCdns(randomCandidate).slice(0, 3);

  for (const cdn of candidates) {
    const result = await fetchSaveTubeVideoInfoOnCdn(videoId, cdn, 5500);
    if (result) return result;
  }
  return null;
}

async function probeStreamMetadata(downloadUrl: string, defaultType: 'video' | 'audio'): Promise<{
  isValid: boolean;
  totalBytes: number;
  acceptRanges: boolean;
  contentType: string;
}> {
  const fallbackMime = defaultType === 'audio' ? 'audio/mpeg' : 'video/mp4';
  try {
    const headRes = await fetch(downloadUrl, {
      method: 'HEAD',
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });
    if (headRes.ok) {
      const len = parseInt(headRes.headers.get('content-length') || '0', 10);
      const ranges = (headRes.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');
      const ct = (headRes.headers.get('content-type') || fallbackMime).toLowerCase();
      if (!ct.includes('text/html') && len > 1000) {
        return { isValid: true, totalBytes: len, acceptRanges: ranges, contentType: ct };
      }
    }
  } catch {
    // Fallback to 1-byte Range probe
  }

  try {
    const rangeRes = await fetch(downloadUrl, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Range: 'bytes=0-0',
      },
      signal: AbortSignal.timeout(10000),
    });
    const contentType = (rangeRes.headers.get('content-type') || fallbackMime).toLowerCase();
    const contentRange = rangeRes.headers.get('content-range') || '';
    const totalMatch = contentRange.match(/\/(\d+)$/);
    const totalBytes = totalMatch
      ? parseInt(totalMatch[1], 10)
      : parseInt(rangeRes.headers.get('content-length') || '0', 10);
    const acceptRanges = rangeRes.status === 206 || Boolean(totalMatch);
    const isValid =
      (rangeRes.status === 200 || rangeRes.status === 206) &&
      !contentType.includes('text/html') &&
      (totalBytes === 0 || totalBytes > 1000);
    if (rangeRes.body) {
      try {
        await rangeRes.body.cancel();
      } catch {
        // ignore
      }
    }
    return { isValid, totalBytes, acceptRanges, contentType };
  } catch {
    return { isValid: false, totalBytes: 0, acceptRanges: false, contentType: fallbackMime };
  }
}

async function fetchFlvtoAudioWithPolling(videoId: string): Promise<string | null> {
  const maxAttempts = 15;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 1500));
      }
      const flvRes = await fetch('https://ht.flvto.online/converter', {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          'Content-Type': 'application/json',
          origin: 'https://ht.flvto.online',
          referer: `https://ht.flvto.online/button?url=https://www.youtube.com/watch?v=${videoId}&fileType=mp3`,
        },
        body: JSON.stringify({ id: videoId, fileType: 'mp3' }),
        signal: AbortSignal.timeout(10000),
      });

      if (!flvRes.ok) continue;
      const data = (await flvRes.json()) as {
        status?: string;
        progress?: number;
        link?: string;
      };

      if (data.status === 'success' || data.status === 'ok' || (data.link && data.link.startsWith('http'))) {
        if (data.link) return data.link;
      }
    } catch {
      // Continue polling
    }
  }
  return null;
}

interface CliptoVideoInfo {
  title?: string;
  author?: string;
  thumbnail?: string;
  durationSeconds: number;
  availableResolutions: string[];
}

async function fetchCliptoVideoInfo(videoId: string): Promise<CliptoVideoInfo | null> {
  try {
    const res = await fetch('https://www.clipto.com/api/youtube', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': BROWSER_USER_AGENT,
        Origin: 'https://www.clipto.com',
        Referer: 'https://www.clipto.com/media-downloader/youtube-downloader',
      },
      body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${videoId}` }),
      signal: AbortSignal.timeout(7000),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      success?: boolean;
      title?: string;
      author?: string;
      thumbnail?: string;
      duration?: number;
      medias?: Array<{ type?: string; quality?: string; label?: string }>;
    };

    if (!data?.success) return null;

    const durationSeconds =
      typeof data.duration === 'number' && !isNaN(data.duration) && data.duration > 0
        ? Math.round(data.duration)
        : 0;

    const parsedQualities = new Set<number>();
    for (const m of data.medias || []) {
      if (m?.type !== 'video') continue;
      const match = String(m.quality || m.label || '').match(/(\d{3,4})p/i);
      if (match) {
        const q = parseInt(match[1], 10);
        if (!isNaN(q) && q >= 360) parsedQualities.add(q);
      }
    }

    const availableResolutions = Array.from(parsedQualities)
      .sort((a, b) => b - a)
      .map((q) => `${q}p`);

    return {
      title: data.title,
      author: data.author,
      thumbnail: data.thumbnail,
      durationSeconds,
      availableResolutions,
    };
  } catch {
    return null;
  }
}

async function fetchFlvtoQuickDuration(videoId: string): Promise<number> {
  try {
    const res = await fetch('https://ht.flvto.online/converter', {
      method: 'POST',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        'Content-Type': 'application/json',
        origin: 'https://ht.flvto.online',
        referer: `https://ht.flvto.online/button?url=https://www.youtube.com/watch?v=${videoId}&fileType=mp3`,
      },
      body: JSON.stringify({ id: videoId, fileType: 'mp3' }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return 0;
    const data = (await res.json()) as { duration?: number | string };
    const sec = Number(data?.duration || 0);
    return sec > 0 && !isNaN(sec) ? Math.round(sec) : 0;
  } catch {
    return 0;
  }
}

interface AltchaChallenge {
  algorithm?: string;
  challenge: string;
  maxnumber?: number;
  salt: string;
  signature: string;
}

function solveAltchaChallenge(ch: AltchaChallenge): string {
  const max = typeof ch.maxnumber === 'number' && ch.maxnumber > 0 ? ch.maxnumber : 500000;
  let solutionNumber = -1;
  for (let i = 0; i <= max; i++) {
    const hex = createHash('sha256').update(`${ch.salt}${i}`).digest('hex');
    if (hex === ch.challenge) {
      solutionNumber = i;
      break;
    }
  }
  if (solutionNumber < 0) {
    throw new Error('Failed to solve ALTCHA proof-of-work challenge');
  }
  return Buffer.from(
    JSON.stringify({
      algorithm: ch.algorithm || 'SHA-256',
      challenge: ch.challenge,
      number: solutionNumber,
      salt: ch.salt,
      signature: ch.signature,
    })
  ).toString('base64');
}

async function createAmp4Session(): Promise<{ cookieHeader: string; csrfToken: string } | null> {
  try {
    const homeRes = await fetch('https://amp4.cc/', {
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!homeRes.ok) return null;

    const getSetCookie = (homeRes.headers as any).getSetCookie;
    const setCookies: string[] = typeof getSetCookie === 'function' ? getSetCookie.call(homeRes.headers) : [];
    const cookieHeader = setCookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
    const html = await homeRes.text();
    const csrfToken = html.match(/name="csrf-token"\s+content="([^"]+)"/i)?.[1] || '';
    if (!cookieHeader || !csrfToken) return null;
    return { cookieHeader, csrfToken };
  } catch {
    return null;
  }
}

async function resolveAmp4Stream(
  session: { cookieHeader: string; csrfToken: string },
  videoId: string,
  type: 'video' | 'audio',
  qualityValue: string
): Promise<{ finalUrl: string; durationSeconds?: number } | null> {
  try {
    const capRes = await fetch('https://amp4.cc/captcha?context=POST%3A%2Fconvert', {
      headers: {
        Cookie: session.cookieHeader,
        Referer: 'https://amp4.cc/',
        'User-Agent': BROWSER_USER_AGENT,
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!capRes.ok) return null;
    const challenge = (await capRes.json()) as AltchaChallenge;
    if (!challenge?.challenge || !challenge?.salt) return null;

    const altchaToken = solveAltchaChallenge(challenge);

    const form = new FormData();
    form.append('url', `https://www.youtube.com/watch?v=${videoId}`);
    form.append('type', type);
    form.append('format', type === 'audio' ? 'mp3' : 'mp4');
    form.append('quality', qualityValue);
    form.append('altcha', altchaToken);
    form.append('altcha_context', 'POST:/convert');
    form.append('company_website', '');
    form.append('_token', session.csrfToken);

    const convRes = await fetch('https://amp4.cc/convert', {
      method: 'POST',
      headers: {
        Cookie: session.cookieHeader,
        Origin: 'https://amp4.cc',
        Referer: 'https://amp4.cc/',
        'X-CSRF-TOKEN': session.csrfToken,
        'User-Agent': BROWSER_USER_AGENT,
      },
      body: form,
      signal: AbortSignal.timeout(15000),
    });

    if (!convRes.ok) return null;
    const convJson = (await convRes.json()) as {
      ok?: boolean;
      data?: { token?: string; ws_token?: string };
    };
    const token = convJson?.data?.token;
    const wsToken = convJson?.data?.ws_token;
    if (!convJson?.ok || !token || !wsToken) return null;

    const wsResult = await new Promise<{ worker?: string; file?: string; duration?: string } | null>(
      (resolve) => {
        const ws = new globalThis.WebSocket('wss://amp4.cc/ws', 'json');
        let settled = false;
        let duration: string | undefined;

        const finish = (val: { worker?: string; file?: string; duration?: string } | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          try {
            ws.close();
          } catch {
            // ignore
          }
          resolve(val);
        };

        const timeout = setTimeout(() => finish(null), 65000);

        ws.addEventListener('open', () => {
          try {
            ws.send(JSON.stringify({ jid: token, token: wsToken }));
          } catch {
            finish(null);
          }
        });

        ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as {
              event?: string;
              done?: boolean;
              worker?: string;
              file?: string;
              duration?: string;
              error?: unknown;
            };
            if (msg.duration) duration = msg.duration;
            if (msg.event === 'file' && msg.done) {
              finish({ worker: msg.worker, file: msg.file, duration });
            } else if (msg.event === 'error' || msg.error) {
              finish(null);
            }
          } catch {
            // ignore non-JSON frame
          }
        });

        ws.addEventListener('error', () => finish(null));
        ws.addEventListener('close', () => finish(null));
      }
    );

    if (!wsResult) return null;

    const parsedDur = wsResult.duration ? parseDurationTextToSeconds(wsResult.duration, 0) : 0;

    // Resolve https://amp4.cc/d/<token> redirect to the direct cookieless CDN file URL
    try {
      const headRes = await fetch(`https://amp4.cc/d/${token}`, {
        method: 'HEAD',
        headers: {
          Cookie: session.cookieHeader,
          Referer: 'https://amp4.cc/',
          'User-Agent': BROWSER_USER_AGENT,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(12000),
      });
      if (headRes.ok && headRes.url && !headRes.url.endsWith(`/d/${token}`)) {
        return { finalUrl: headRes.url, durationSeconds: parsedDur || undefined };
      }
    } catch {
      // Fallback to constructing worker CDN URL if HEAD fails
    }

    if (wsResult.worker && wsResult.file) {
      return {
        finalUrl: `https://${wsResult.worker}.ampx.cc/dl/${token}/${encodeURIComponent(wsResult.file)}`,
        durationSeconds: parsedDur || undefined,
      };
    }

    return null;
  } catch {
    return null;
  }
}

async function resolveRealDownloadUrl(options: {
  videoId: string;
  type: 'video' | 'audio';
  resolution: string; // e.g., '2160p', '1440p', '1080p', '720p', '480p', '360p'
  audioBitrate?: string; // e.g., '320', '256', '128'
}): Promise<ResolvedStreamCacheEntry> {
  const cacheKey = `${options.videoId}_${options.type}_${options.resolution}_${options.audioBitrate || '128'}`;
  const cached = streamCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < 15 * 60 * 1000) {
    return cached;
  }

  const isBestRequested = options.resolution.toLowerCase() === 'best';
  const requestedNumeric =
    options.type === 'audio'
      ? ['320', '256', '128', '92'].includes(String(options.audioBitrate))
        ? parseInt(String(options.audioBitrate), 10)
        : 320
      : isBestRequested
        ? 2160
        : parseInt(options.resolution.replace(/[^0-9]/g, ''), 10) || 1080;

  let knownDurationSeconds = 0;

  // Engine 1: SaveTube Multi-CDN Cluster (Handles both Shorts & Long-Form HD Videos)
  const st = await fetchSaveTubeVideoInfo(options.videoId);
  if (st) {
    if (st.info.duration > 0) knownDurationSeconds = st.info.duration;
    const cdnContextCache = new Map<string, { cdn: string; info: SaveTubeDecodedInfo }>();
    cdnContextCache.set(st.cdn, st);
    const backupCdns = getOrderedHealthyCdns(st.cdn).slice(0, 3);

    const getContextForCdn = async (cdn: string) => {
      const existing = cdnContextCache.get(cdn);
      if (existing) return existing;
      const fetched = await fetchSaveTubeVideoInfoOnCdn(options.videoId, cdn, 7000);
      if (fetched) {
        cdnContextCache.set(cdn, fetched);
        return fetched;
      }
      return null;
    };

    if (options.type === 'audio') {
      for (const cdn of backupCdns.slice(0, 2)) {
        try {
          const ctx = await getContextForCdn(cdn);
          if (!ctx) continue;

          const dlRes = await fetch(`https://${ctx.cdn}/download`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': BROWSER_USER_AGENT,
              Referer: 'https://save-tube.com/',
            },
            body: JSON.stringify({
              downloadType: 'audio',
              quality: '128',
              key: ctx.info.key,
            }),
            signal: AbortSignal.timeout(8000),
          });

          if (dlRes.ok) {
            const dlJson = (await dlRes.json()) as {
              status?: boolean;
              data?: { downloadUrl?: string };
            };
            const url = dlJson.data?.downloadUrl;
            if (url) {
              const meta = await probeStreamMetadata(url, 'audio');
              if (meta.isValid) {
                const entry: ResolvedStreamCacheEntry = {
                  downloadUrl: url,
                  totalBytes: meta.totalBytes,
                  acceptRanges: meta.acceptRanges,
                  contentType: meta.contentType,
                  resolvedQuality: `${requestedNumeric}kbps`,
                  timestamp: Date.now(),
                };
                streamCache.set(cacheKey, entry);
                return entry;
              }
            }
          }
        } catch {
          // Try backup CDN or fall through to Engine 2
        }
      }
    } else {
      const reportedFormats = (st.info.video_formats || []).map((f) => Number(f.quality));
      const has4KOr2K = reportedFormats.includes(2160) || reportedFormats.includes(1440);

      let qualitiesToTry: string[] = [];
      if (isBestRequested) {
        qualitiesToTry = has4KOr2K
          ? ['2160', '1440', '1080', '720', '480', '360']
          : ['1080', '720', '480', '360'];
      } else {
        const standardLadder = [2160, 1440, 1080, 720, 480, 360];
        const descendingFromRequested = standardLadder
          .filter((q) => q <= requestedNumeric)
          .map(String);
        qualitiesToTry = Array.from(
          new Set([String(requestedNumeric), ...descendingFromRequested, '360'])
        );
      }

      for (const q of qualitiesToTry) {
        const qNum = parseInt(q, 10) || 720;
        const muxTimeoutMs = qNum >= 1080 ? 22000 : 18000;

        for (const cdn of backupCdns.slice(0, 2)) {
          try {
            const ctx = await getContextForCdn(cdn);
            if (!ctx) continue;

            const dlRes = await fetch(`https://${ctx.cdn}/download`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'User-Agent': BROWSER_USER_AGENT,
                Referer: 'https://save-tube.com/',
              },
              body: JSON.stringify({
                downloadType: 'video',
                quality: q,
                key: ctx.info.key,
              }),
              signal: AbortSignal.timeout(muxTimeoutMs),
            });

            if (dlRes.ok) {
              const dlJson = (await dlRes.json()) as {
                status?: boolean;
                data?: { downloadUrl?: string };
                message?: string;
              };

              const url = dlJson.data?.downloadUrl;
              if (url) {
                const meta = await probeStreamMetadata(url, 'video');
                if (meta.isValid) {
                  const entry: ResolvedStreamCacheEntry = {
                    downloadUrl: url,
                    totalBytes: meta.totalBytes,
                    acceptRanges: meta.acceptRanges,
                    contentType: meta.contentType,
                    resolvedQuality: `${q}p`,
                    timestamp: Date.now(),
                  };
                  streamCache.set(cacheKey, entry);
                  return entry;
                }
              }
            }
          } catch {
            // Try next CDN or step down to lower resolution
          }
        }
      }
    }
  }

  // Engine 2 (Audio): Flvto Multi-Poll Converter Engine (Guaranteed fallback for MP3 audio)
  if (options.type === 'audio') {
    const audioUrl = await fetchFlvtoAudioWithPolling(options.videoId);
    if (audioUrl) {
      const meta = await probeStreamMetadata(audioUrl, 'audio');
      if (meta.isValid) {
        const entry: ResolvedStreamCacheEntry = {
          downloadUrl: audioUrl,
          totalBytes: meta.totalBytes,
          acceptRanges: meta.acceptRanges,
          contentType: meta.contentType,
          resolvedQuality: `${requestedNumeric}kbps`,
          timestamp: Date.now(),
        };
        streamCache.set(cacheKey, entry);
        return entry;
      }
    }
  }

  // Engine 3: amp4.cc ALTCHA + WebSocket Mux Engine (Full-HD 1080p -> 360p fallback + audio backup)
  const amp4Session = await createAmp4Session();
  if (amp4Session) {
    if (options.type === 'audio') {
      const ampAudio = await resolveAmp4Stream(amp4Session, options.videoId, 'audio', `${requestedNumeric}k`);
      if (ampAudio?.finalUrl) {
        const meta = await probeStreamMetadata(ampAudio.finalUrl, 'audio');
        if (meta.isValid) {
          const entry: ResolvedStreamCacheEntry = {
            downloadUrl: ampAudio.finalUrl,
            totalBytes: meta.totalBytes,
            acceptRanges: meta.acceptRanges,
            contentType: meta.contentType,
            resolvedQuality: `${requestedNumeric}kbps`,
            timestamp: Date.now(),
          };
          streamCache.set(cacheKey, entry);
          return entry;
        }
      }
    } else {
      // Query Clipto formats quickly so we skip non-existent 4K/2K resolutions when max is 1080p/720p
      const cliptoInfo = await fetchCliptoVideoInfo(options.videoId);
      if (cliptoInfo?.durationSeconds && cliptoInfo.durationSeconds > 0) {
        knownDurationSeconds = cliptoInfo.durationSeconds;
      }

      const cliptoNums = (cliptoInfo?.availableResolutions || [])
        .map((r) => parseInt(r.replace(/[^0-9]/g, ''), 10))
        .filter((n) => !isNaN(n) && n >= 360);
      const maxAvailableNum = cliptoNums.length > 0 ? Math.max(...cliptoNums) : 1080;

      const standardLadder = [2160, 1440, 1080, 720, 480, 360];
      const effectiveCeiling = Math.min(requestedNumeric, Math.max(maxAvailableNum, 360));
      const ampQualities = Array.from(
        new Set(
          standardLadder
            .filter((q) => q <= effectiveCeiling)
            .concat([360])
        )
      );

      for (const qNum of ampQualities) {
        const qLabel = `${qNum}p`;
        const ampVideo = await resolveAmp4Stream(amp4Session, options.videoId, 'video', qLabel);
        if (ampVideo?.durationSeconds && ampVideo.durationSeconds > 0) {
          knownDurationSeconds = ampVideo.durationSeconds;
        }
        if (ampVideo?.finalUrl) {
          const meta = await probeStreamMetadata(ampVideo.finalUrl, 'video');
          if (meta.isValid) {
            const entry: ResolvedStreamCacheEntry = {
              downloadUrl: ampVideo.finalUrl,
              totalBytes: meta.totalBytes,
              acceptRanges: meta.acceptRanges,
              contentType: meta.contentType,
              resolvedQuality: qLabel,
              timestamp: Date.now(),
            };
            streamCache.set(cacheKey, entry);
            return entry;
          }
        }
      }
    }
  }

  const durationMin = knownDurationSeconds > 0 ? Math.round(knownDurationSeconds / 60) : 0;
  if (options.type === 'video' && durationMin > 15) {
    throw new Error(
      `Video stream resolution for ${options.videoId} (${durationMin} min) is temporarily unavailable across all fallback resolutions (1080p–360p). Try downloading as high-quality MP3 audio or extract the full YouTube captions/transcript.`
    );
  }

  throw new Error(`Could not resolve stream for video ${options.videoId} across resolutions (1080p–360p). Switch to MP3 audio or retry shortly.`);
}

function isAllowedUpstreamHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    return (
      host.endsWith('.savetube.vip') ||
      host.endsWith('.savetube.me') ||
      host.endsWith('.123tokyo.xyz') ||
      host.endsWith('.flvto.online') ||
      host.endsWith('.googlevideo.com') ||
      host === 'amp4.cc' ||
      host.endsWith('.amp4.cc') ||
      host === 'ampx.cc' ||
      host.endsWith('.ampx.cc')
    );
  } catch {
    return false;
  }
}

function extractYouTubeInfo(rawUrl: string): { videoId: string | null; isShort: boolean; cleanUrl: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { videoId: null, isShort: false, cleanUrl: '' };

  let isShort = false;
  let videoId: string | null = null;

  try {
    const urlObj = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const host = urlObj.hostname.replace('www.', '').replace('m.', '');

    if (host === 'youtu.be') {
      videoId = urlObj.pathname.slice(1).split('/')[0] || null;
    } else if (host.includes('youtube.com')) {
      if (urlObj.pathname.startsWith('/shorts/')) {
        isShort = true;
        videoId = urlObj.pathname.split('/shorts/')[1]?.split('/')[0]?.split('?')[0] || null;
      } else if (urlObj.pathname.startsWith('/watch')) {
        videoId = urlObj.searchParams.get('v');
      } else if (
        urlObj.pathname.startsWith('/embed/') ||
        urlObj.pathname.startsWith('/v/') ||
        urlObj.pathname.startsWith('/live/')
      ) {
        const parts = urlObj.pathname.split('/');
        videoId = parts[2] || null;
      }
    }
  } catch {
    const shortMatch = trimmed.match(/youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/);
    if (shortMatch) {
      videoId = shortMatch[1];
      isShort = true;
    } else {
      const idMatch = trimmed.match(/(?:v=|youtu\.be\/|\/embed\/|\/shorts\/|^)([a-zA-Z0-9_-]{11})(?:[?&/]|$)/);
      if (idMatch) {
        videoId = idMatch[1];
      }
    }
  }

  if (videoId && videoId.length === 11) {
    const cleanUrl = isShort
      ? `https://www.youtube.com/shorts/${videoId}`
      : `https://www.youtube.com/watch?v=${videoId}`;
    return { videoId, isShort, cleanUrl };
  }

  return { videoId: null, isShort: false, cleanUrl: trimmed };
}

function formatSrtTimestamp(seconds: number): string {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function segmentsToSrt(segments: TranscriptSegment[]): string {
  return segments
    .map((seg, idx) => {
      const start = formatSrtTimestamp(seg.start);
      const end = formatSrtTimestamp(seg.start + Math.max(seg.duration, 1.5));
      return `${idx + 1}\n${start} --> ${end}\n${seg.text.trim()}\n`;
    })
    .join('\n');
}

function segmentsToCleanTxt(segments: TranscriptSegment[]): string {
  return segments
    .map((seg) => seg.text.trim())
    .join(' ')
    .replace(/\[\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\]/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTimestampToSeconds(ts: string): number {
  const parts = ts.split(':').map((p) => parseFloat(p));
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

async function fetchDirectYouTubeTranscript(videoId: string): Promise<{
  segments: TranscriptSegment[];
  cleanTxt: string;
  srt: string;
} | null> {
  // Primary Direct YouTube Caption Extractor (bypasses Cloud Run IP block & supports all languages)
  try {
    const res = await fetch(`https://youtube-transcript.ai/transcript/${videoId}.txt`, {
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      let raw = await res.text();
      if (raw.includes('# No captions available') || !raw.includes('## Transcript')) {
        const langMatch = raw.match(/Other available languages:\s*([^\n]+)/i);
        if (langMatch) {
          const codeMatch = langMatch[1].match(/\(([a-zA-Z0-9_-]+)\)/);
          if (codeMatch && codeMatch[1]) {
            const resLang = await fetch(
              `https://youtube-transcript.ai/transcript/${videoId}.txt?lang=${encodeURIComponent(codeMatch[1])}`,
              {
                headers: { 'User-Agent': BROWSER_USER_AGENT },
                signal: AbortSignal.timeout(8000),
              }
            );
            if (resLang.ok) {
              raw = await resLang.text();
            }
          }
        }
      }

      if (raw.includes('## Transcript')) {
        const bodyPart = raw.split('## Transcript')[1]?.split(/\n---\r?\n/)[0]?.trim() || '';
        if (bodyPart) {
          const segments: TranscriptSegment[] = [];
          const regex = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*([^\[]+)/g;
          let match: RegExpExecArray | null;
          while ((match = regex.exec(bodyPart)) !== null) {
            const startSec = parseTimestampToSeconds(match[1]);
            const cleanLine = match[2]
              .replace(/[\r\n]+/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
            if (cleanLine) {
              segments.push({
                start: startSec,
                duration: 3,
                text: cleanLine,
              });
            }
          }

          // Calculate durations from consecutive timestamps
          for (let i = 0; i < segments.length - 1; i++) {
            const diff = segments[i + 1].start - segments[i].start;
            if (diff > 0) segments[i].duration = diff;
          }

          const cleanTxt = bodyPart
            .replace(/\[\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\]/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&#39;/g, "'")
            .replace(/&quot;/g, '"')
            .replace(/[\r\n]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

          if (cleanTxt.length > 0) {
            const finalSegments =
              segments.length > 0 ? segments : [{ start: 0, duration: 5, text: cleanTxt }];
            return {
              segments: finalSegments,
              cleanTxt,
              srt: segmentsToSrt(finalSegments),
            };
          }
        }
      }
    }
  } catch {
    // Fallback to YoutubeTranscript below
  }

  // Secondary Direct YouTube Transcript Fallback
  try {
    const rawTranscript = await YoutubeTranscript.fetchTranscript(videoId);
    if (Array.isArray(rawTranscript) && rawTranscript.length > 0) {
      const segments: TranscriptSegment[] = rawTranscript.map((item) => ({
        start: Number(item.offset || 0) / (item.offset > 10000 ? 1000 : 1),
        duration: Number(item.duration || 2) / (item.duration > 10000 ? 1000 : 1),
        text: item.text
          .replace(/&amp;/g, '&')
          .replace(/&#39;/g, "'")
          .replace(/&quot;/g, '"')
          .replace(/[\r\n]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
      }));
      const cleanTxt = segmentsToCleanTxt(segments);
      if (cleanTxt) {
        return {
          segments,
          cleanTxt,
          srt: segmentsToSrt(segments),
        };
      }
    }
  } catch {
    // No captions available on YouTube for this video
  }

  return null;
}

async function resolveSingleVideo(rawUrl: string, index: number) {
  const { videoId, isShort, cleanUrl } = extractYouTubeInfo(rawUrl);
  if (!videoId) {
    return {
      index,
      originalUrl: rawUrl,
      videoId: null,
      valid: false,
      error: 'Invalid YouTube video or Shorts URL',
    };
  }

  let title = `YouTube ${isShort ? 'Short' : 'Video'} (${videoId})`;
  let author = 'YouTube Creator';
  let thumbnailUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  let durationSeconds = isShort ? 45 : 180;
  let detectedShort = isShort;
  let availableResolutions = ['2160p', '1440p', '1080p', '720p', '480p', '360p'];
  let hasNativeTranscript = false;
  let nativeSegments: TranscriptSegment[] = [];
  let transcriptTxt: string | undefined;
  let transcriptSrt: string | undefined;

  const [oembedResult, cliptoResult, saveTubeResult, transcriptResult] = await Promise.allSettled([
    fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`, {
      signal: AbortSignal.timeout(5000),
    }).then((r) => (r.ok ? r.json() : null)),
    fetchCliptoVideoInfo(videoId),
    fetchSaveTubeVideoInfo(videoId),
    fetchDirectYouTubeTranscript(videoId),
  ]);

  let hasAccurateDuration = false;

  if (oembedResult.status === 'fulfilled' && oembedResult.value) {
    const data = oembedResult.value as { title?: string; author_name?: string; thumbnail_url?: string };
    if (data.title) title = data.title;
    if (data.author_name) author = data.author_name;
    if (data.thumbnail_url) thumbnailUrl = data.thumbnail_url;
  }

  if (cliptoResult.status === 'fulfilled' && cliptoResult.value) {
    const cp = cliptoResult.value;
    if (cp.title) title = cp.title;
    if (cp.author) author = cp.author;
    if (cp.thumbnail) thumbnailUrl = cp.thumbnail;
    if (cp.durationSeconds > 0) {
      durationSeconds = cp.durationSeconds;
      hasAccurateDuration = true;
      if (cp.durationSeconds <= 60 && isShort) {
        detectedShort = true;
      }
    }
    if (cp.availableResolutions.length > 0) {
      availableResolutions = cp.availableResolutions;
    }
  }

  if (saveTubeResult.status === 'fulfilled' && saveTubeResult.value) {
    const stInfo = saveTubeResult.value.info;
    if (stInfo.title) title = stInfo.title;
    if (stInfo.duration && stInfo.duration > 0) {
      durationSeconds = stInfo.duration;
      hasAccurateDuration = true;
      if (stInfo.duration <= 60 && isShort) {
        detectedShort = true;
      }
    }
    if (Array.isArray(stInfo.video_formats) && stInfo.video_formats.length > 0) {
      const qualities = Array.from(
        new Set(
          stInfo.video_formats
            .map((f) => f.quality)
            .filter((q) => q >= 360)
            .sort((a, b) => b - a)
            .map((q) => `${q}p`)
        )
      );
      if (qualities.length > 0) {
        availableResolutions = qualities;
      }
    }
  }

  if (!hasAccurateDuration) {
    const flvDur = await fetchFlvtoQuickDuration(videoId);
    if (flvDur > 0) {
      durationSeconds = flvDur;
      hasAccurateDuration = true;
    }
  }

  if (title.toLowerCase().includes('#shorts') || title.toLowerCase().includes('#short')) {
    detectedShort = true;
  }

  if (transcriptResult.status === 'fulfilled' && transcriptResult.value) {
    hasNativeTranscript = true;
    nativeSegments = transcriptResult.value.segments;
    transcriptTxt = transcriptResult.value.cleanTxt;
    transcriptSrt = transcriptResult.value.srt;
  }

  return {
    index,
    originalUrl: cleanUrl,
    videoId,
    valid: true,
    title,
    author,
    thumbnailUrl,
    isShort: detectedShort,
    durationSeconds,
    availableResolutions,
    hasNativeTranscript,
    transcriptSegments: nativeSegments.length > 0 ? nativeSegments : undefined,
    transcriptTxt,
    transcriptSrt,
    transcriptSource: hasNativeTranscript ? 'youtube_captions' : 'none',
  };
}

type ChannelTimeRange = '24h' | '7d' | 'all';
type ChannelContentType = 'all' | 'videos' | 'shorts';

interface ExtractedChannelVideo {
  videoId: string;
  originalUrl: string;
  title: string;
  author: string;
  thumbnailUrl: string;
  isShort: boolean;
  durationSeconds: number;
  publishedText: string;
  publishedAtMs: number | null;
  publishedTimeExact: boolean;
  channelIndex: number;
  channelUsername: string;
  channelTitle: string;
  channelFolderName: string;
  channelId: string;
}

const YOUTUBE_SCRAPE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

function sanitizeFolderPart(input: string): string {
  return (
    input
      .replace(/^@+/, '')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || 'Channel'
  );
}

function normalizeChannelUrl(rawInput: string): { baseUrl: string | null; inputHandle: string | null } {
  const trimmed = rawInput.trim();
  if (!trimmed) return { baseUrl: null, inputHandle: null };

  if (/^@[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    return {
      baseUrl: `https://www.youtube.com/${trimmed}`,
      inputHandle: trimmed.slice(1),
    };
  }

  if (/^UC[a-zA-Z0-9_-]{22}$/.test(trimmed)) {
    return {
      baseUrl: `https://www.youtube.com/channel/${trimmed}`,
      inputHandle: null,
    };
  }

  try {
    const urlObj = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const host = urlObj.hostname.replace(/^www\./, '').replace(/^m\./, '');
    if (!host.includes('youtube.com')) {
      return { baseUrl: null, inputHandle: null };
    }

    const parts = urlObj.pathname.split('/').filter(Boolean);
    if (parts.length === 0) return { baseUrl: null, inputHandle: null };

    if (parts[0].startsWith('@')) {
      return {
        baseUrl: `https://www.youtube.com/${parts[0]}`,
        inputHandle: parts[0].slice(1),
      };
    }

    if (['channel', 'c', 'user'].includes(parts[0]) && parts[1]) {
      return {
        baseUrl: `https://www.youtube.com/${parts[0]}/${parts[1]}`,
        inputHandle: parts[0] !== 'channel' ? parts[1] : null,
      };
    }

    // Legacy vanity path like youtube.com/mkbhd
    if (!['watch', 'shorts', 'playlist', 'feed', 'results'].includes(parts[0])) {
      return {
        baseUrl: `https://www.youtube.com/${parts[0]}`,
        inputHandle: parts[0],
      };
    }
  } catch {
    // ignore invalid URL
  }

  return { baseUrl: null, inputHandle: null };
}

function parseDurationTextToSeconds(text?: string, fallback: number = 180): number {
  if (!text) return fallback;
  const cleaned = text.trim();
  if (!cleaned || /live|shorts/i.test(cleaned)) return fallback;
  const parts = cleaned.split(':').map((p) => parseInt(p, 10));
  if (parts.some((n) => isNaN(n))) return fallback;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 1) return parts[0];
  return fallback;
}

function parseRelativeTimeMs(text?: string): number | null {
  if (!text) return null;
  const lower = text.toLowerCase().trim();
  if (lower.includes('just now') || lower.includes('moment')) return 60 * 1000;

  const fullMatch = lower.match(/(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/);
  if (fullMatch) {
    const val = parseInt(fullMatch[1], 10);
    const unit = fullMatch[2];
    const multipliers: Record<string, number> = {
      second: 1000,
      minute: 60 * 1000,
      hour: 60 * 60 * 1000,
      day: 24 * 60 * 60 * 1000,
      week: 7 * 24 * 60 * 60 * 1000,
      month: 30 * 24 * 60 * 60 * 1000,
      year: 365 * 24 * 60 * 60 * 1000,
    };
    return val * (multipliers[unit] || 0);
  }

  // Handle compact lockupViewModel format: "6h ago", "15m ago", "6d ago", "2w ago", "1mo ago", "1y ago"
  const shortMatch = lower.match(/(\d+)\s*(s|m|h|d|w|mo|y)\s+ago/);
  if (shortMatch) {
    const val = parseInt(shortMatch[1], 10);
    const unit = shortMatch[2];
    const shortMult: Record<string, number> = {
      s: 1000,
      m: 60 * 1000,
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
      w: 7 * 24 * 60 * 60 * 1000,
      mo: 30 * 24 * 60 * 60 * 1000,
      y: 365 * 24 * 60 * 60 * 1000,
    };
    return val * (shortMult[unit] || 0);
  }

  return null;
}

function isWithinTimeRange(
  publishedAtMs: number | null,
  publishedText: string,
  timeRange: ChannelTimeRange,
  nowMs: number
): boolean {
  if (timeRange === 'all') return true;
  const cutoffMs = timeRange === '24h' ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;

  if (publishedAtMs !== null) {
    return nowMs - publishedAtMs <= cutoffMs;
  }

  const relAgeMs = parseRelativeTimeMs(publishedText);
  if (relAgeMs !== null) {
    if (timeRange === '24h') {
      // "1 day ago" on YouTube means >= 24h
      return relAgeMs < 24 * 60 * 60 * 1000;
    }
    return relAgeMs <= cutoffMs;
  }

  return false;
}

function extractYtInitialDataFromHtml(html: string): { data: any | null; apiKey: string | null } {
  const apiKey = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1] || null;
  const marker = 'var ytInitialData = ';
  const startIdx = html.indexOf(marker);
  if (startIdx === -1) return { data: null, apiKey };
  const jsonStart = startIdx + marker.length;
  const endIdx = html.indexOf(';</script>', jsonStart);
  if (endIdx === -1) return { data: null, apiKey };
  try {
    return { data: JSON.parse(html.slice(jsonStart, endIdx)), apiKey };
  } catch {
    return { data: null, apiKey };
  }
}

async function fetchChannelRssTimestamps(channelId: string): Promise<Map<string, { publishedMs: number; publishedText: string }>> {
  const map = new Map<string, { publishedMs: number; publishedText: string }>();
  if (!channelId) return map;
  try {
    const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, {
      headers: YOUTUBE_SCRAPE_HEADERS,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return map;
    const xml = await res.text();
    const entries = xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g);
    for (const match of entries) {
      const body = match[1];
      const videoId = body.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1];
      const published = body.match(/<published>([^<]+)<\/published>/)?.[1];
      if (videoId && published) {
        const ms = Date.parse(published);
        if (!isNaN(ms)) {
          map.set(videoId, {
            publishedMs: ms,
            publishedText: new Date(ms).toLocaleDateString('en-US', {
              month: 'short',
              day: 'numeric',
              year: 'numeric',
            }),
          });
        }
      }
    }
  } catch {
    // RSS optional fallback
  }
  return map;
}

async function fetchShortExactPublishDate(videoId: string): Promise<{ publishedMs: number | null; publishedText: string }> {
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: YOUTUBE_SCRAPE_HEADERS,
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return { publishedMs: null, publishedText: '' };
    const html = await res.text();
    const dateText =
      html.match(/"dateText":\{"simpleText":"([^"]+)"\}/)?.[1] ||
      html.match(/itemprop="datePublished" content="([^"]+)"/)?.[1] ||
      '';
    if (dateText) {
      const parsed = Date.parse(dateText.replace(/^(Premiered|Streamed live on)\s+/i, ''));
      return {
        publishedMs: isNaN(parsed) ? null : parsed,
        publishedText: dateText,
      };
    }
  } catch {
    // ignore
  }
  return { publishedMs: null, publishedText: '' };
}

async function fetchBrowseContinuation(apiKey: string, token: string): Promise<any[]> {
  try {
    const res = await fetch(`https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...YOUTUBE_SCRAPE_HEADERS,
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20250201.00.00',
            hl: 'en',
            gl: 'US',
          },
        },
        continuation: token,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as any;
    const actions = json?.onResponseReceivedActions || [];
    for (const action of actions) {
      if (action?.appendContinuationItemsAction?.continuationItems) {
        return action.appendContinuationItemsAction.continuationItems;
      }
      if (action?.reloadContinuationItemsCommand?.continuationItems) {
        return action.reloadContinuationItemsCommand.continuationItems;
      }
    }
  } catch {
    // ignore continuation error
  }
  return [];
}

async function extractSingleChannel(
  rawUrl: string,
  channelIndex: number,
  timeRange: ChannelTimeRange,
  contentType: ChannelContentType
) {
  const { baseUrl, inputHandle } = normalizeChannelUrl(rawUrl);
  if (!baseUrl) {
    const fallbackUrl = rawUrl.trim().startsWith('http')
      ? rawUrl.trim()
      : rawUrl.trim().startsWith('@')
        ? `https://www.youtube.com/${rawUrl.trim()}`
        : `https://www.youtube.com`;
    return {
      channelIndex,
      inputUrl: rawUrl,
      channelUrl: fallbackUrl,
      valid: false,
      error: 'Invalid YouTube channel URL or @handle',
      channelId: '',
      channelUsername: '',
      channelTitle: '',
      channelFolderName: `${String(channelIndex).padStart(2, '0')} Invalid`,
      videos: [] as ExtractedChannelVideo[],
    };
  }

  const resolvedChannelPageUrl =
    contentType === 'shorts'
      ? `${baseUrl}/shorts`
      : contentType === 'videos'
        ? `${baseUrl}/videos`
        : `${baseUrl}/videos`;

  const nowMs = Date.now();
  const initialTab = contentType === 'shorts' ? 'shorts' : 'videos';

  try {
    const primaryRes = await fetch(`${baseUrl}/${initialTab}`, {
      headers: YOUTUBE_SCRAPE_HEADERS,
      signal: AbortSignal.timeout(12000),
    });
    if (!primaryRes.ok) {
      throw new Error(`Channel returned HTTP ${primaryRes.status}`);
    }
    const primaryHtml = await primaryRes.text();
    const { data: primaryData, apiKey } = extractYtInitialDataFromHtml(primaryHtml);
    if (!primaryData) {
      throw new Error('Could not read YouTube channel metadata');
    }

    const meta = primaryData?.metadata?.channelMetadataRenderer || {};
    const channelId = String(meta.externalId || '');
    const channelTitle = String(meta.title || inputHandle || 'YouTube Channel');

    let username = inputHandle || '';
    const vanity = String(meta.vanityChannelUrl || '');
    const vanityHandle = vanity.match(/@([^/?#]+)/)?.[1];
    if (vanityHandle) {
      username = vanityHandle;
    } else if (!username) {
      username = channelTitle;
    }

    const cleanUsername = sanitizeFolderPart(username);
    const channelFolderName = `${String(channelIndex).padStart(2, '0')} ${cleanUsername}`;

    const rssMap = await fetchChannelRssTimestamps(channelId);
    const extractedVideos: ExtractedChannelVideo[] = [];
    const seenVideoIds = new Set<string>();

    const getTabGridContents = (ytData: any, tabHint: 'videos' | 'shorts') => {
      const tabs = ytData?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
      const selected =
        tabs.find((t: any) => t?.tabRenderer?.selected) ||
        tabs.find((t: any) => t?.tabRenderer?.title?.toLowerCase() === tabHint);
      return selected?.tabRenderer?.content?.richGridRenderer?.contents || [];
    };

    const maxPages = timeRange === 'all' ? 30 : 4;

    // 1. Extract Long Videos (/videos tab)
    if (contentType === 'all' || contentType === 'videos') {
      let gridContents = getTabGridContents(primaryData, 'videos');
      let page = 0;
      let stopOlder = false;

      while (gridContents.length > 0 && page < maxPages && !stopOlder) {
        let nextToken: string | null = null;
        let olderStreak = 0;

        for (const entry of gridContents) {
          if (entry?.continuationItemRenderer) {
            nextToken =
              entry.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token || null;
            continue;
          }

          const vr = entry?.richItemRenderer?.content?.videoRenderer;
          const lvm = entry?.richItemRenderer?.content?.lockupViewModel;

          let videoId = '';
          let title = '';
          let lengthText = '';
          let pubTextFromGrid = '';

          if (vr && vr.videoId) {
            videoId = String(vr.videoId);
            title =
              vr.title?.runs?.map((r: any) => r.text).join('') ||
              vr.title?.simpleText ||
              `Video ${videoId}`;
            lengthText =
              vr.lengthText?.simpleText ||
              vr.thumbnailOverlays?.find((o: any) => o.thumbnailOverlayTimeStatusRenderer)
                ?.thumbnailOverlayTimeStatusRenderer?.text?.simpleText ||
              '';
            pubTextFromGrid = vr.publishedTimeText?.simpleText || '';
          } else if (lvm && lvm.contentId) {
            videoId = String(lvm.contentId);
            const lm = lvm.metadata?.lockupMetadataViewModel;
            title = lm?.title?.content || `Video ${videoId}`;
            const overlays = lvm.contentImage?.thumbnailViewModel?.overlays || [];
            for (const ov of overlays) {
              const badgeText = ov?.thumbnailBottomOverlayViewModel?.badges?.[0]?.thumbnailBadgeViewModel?.text;
              if (badgeText) {
                lengthText = String(badgeText);
                break;
              }
            }
            const metaRows = lm?.metadata?.contentMetadataViewModel?.metadataRows || [];
            for (const row of metaRows) {
              for (const part of row?.metadataParts || []) {
                const candidate = part?.accessibilityLabel || part?.text?.content || '';
                if (/ago/i.test(candidate)) {
                  pubTextFromGrid = candidate;
                }
              }
            }
          }

          if (!videoId || seenVideoIds.has(videoId)) continue;

          const rssInfo = rssMap.get(videoId);
          const rawPubText = pubTextFromGrid || rssInfo?.publishedText || '';
          const relAge = parseRelativeTimeMs(rawPubText);
          const publishedAtMs = rssInfo?.publishedMs ?? (relAge !== null ? nowMs - relAge : null);

          if (!isWithinTimeRange(publishedAtMs, rawPubText, timeRange, nowMs)) {
            if (timeRange !== 'all') {
              olderStreak++;
              if (olderStreak >= 8) {
                stopOlder = true;
              }
            }
            continue;
          }

          olderStreak = 0;
          seenVideoIds.add(videoId);
          extractedVideos.push({
            videoId,
            originalUrl: `https://www.youtube.com/watch?v=${videoId}`,
            title,
            author: channelTitle,
            thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            isShort: false,
            durationSeconds: parseDurationTextToSeconds(lengthText, 180),
            publishedText: rawPubText || 'Recent',
            publishedAtMs,
            publishedTimeExact: Boolean(rssInfo?.publishedMs),
            channelIndex,
            channelUsername: cleanUsername,
            channelTitle,
            channelFolderName,
            channelId,
          });
        }

        if (!nextToken || !apiKey || stopOlder) break;
        page++;
        gridContents = await fetchBrowseContinuation(apiKey, nextToken);
      }
    }

    // 2. Extract Shorts (/shorts tab)
    if (contentType === 'all' || contentType === 'shorts') {
      let shortsData = primaryData;
      let shortsApiKey = apiKey;

      if (initialTab !== 'shorts') {
        try {
          const sRes = await fetch(`${baseUrl}/shorts`, {
            headers: YOUTUBE_SCRAPE_HEADERS,
            signal: AbortSignal.timeout(12000),
          });
          if (sRes.ok) {
            const sHtml = await sRes.text();
            const parsed = extractYtInitialDataFromHtml(sHtml);
            shortsData = parsed.data;
            shortsApiKey = parsed.apiKey || apiKey;
          } else {
            shortsData = null;
          }
        } catch {
          shortsData = null;
        }
      }

      if (shortsData) {
        let gridContents = getTabGridContents(shortsData, 'shorts');
        let page = 0;
        let stopOlderShorts = false;
        const candidateShorts: Array<{ videoId: string; title: string }> = [];

        while (gridContents.length > 0 && page < maxPages && !stopOlderShorts) {
          let nextToken: string | null = null;

          for (const entry of gridContents) {
            if (entry?.continuationItemRenderer) {
              nextToken =
                entry.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token || null;
              continue;
            }

            const vm = entry?.richItemRenderer?.content?.shortsLockupViewModel;
            const reel = entry?.richItemRenderer?.content?.reelItemRenderer;

            let videoId: string | null = null;
            let title = '';

            if (vm) {
              videoId =
                vm.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId ||
                vm.entityId?.replace(/^shorts-shelf-item-/, '') ||
                null;
              title =
                vm.overlayMetadata?.primaryText?.content ||
                String(vm.accessibilityText || '').replace(/,\s*[\d.,KMB]+\s+views.*$/i, '') ||
                '';
            } else if (reel) {
              videoId = reel.videoId || null;
              title = reel.headline?.simpleText || '';
            }

            if (!videoId || seenVideoIds.has(videoId)) continue;
            seenVideoIds.add(videoId);
            candidateShorts.push({
              videoId,
              title: title.trim() || `YouTube Short (${videoId})`,
            });
          }

          if (timeRange !== 'all') {
            // Top page of shorts (48 items) is plenty for 24h / 7d unless channel uploads >48 shorts/week
            if (candidateShorts.length >= 48) break;
          }
          if (!nextToken || !shortsApiKey) break;
          page++;
          gridContents = await fetchBrowseContinuation(shortsApiKey, nextToken);
        }

        if (timeRange === 'all') {
          for (const sh of candidateShorts) {
            const rssInfo = rssMap.get(sh.videoId);
            extractedVideos.push({
              videoId: sh.videoId,
              originalUrl: `https://www.youtube.com/shorts/${sh.videoId}`,
              title: sh.title,
              author: channelTitle,
              thumbnailUrl: `https://i.ytimg.com/vi/${sh.videoId}/hqdefault.jpg`,
              isShort: true,
              durationSeconds: 45,
              publishedText: rssInfo?.publishedText || 'Short',
              publishedAtMs: rssInfo?.publishedMs ?? null,
              publishedTimeExact: Boolean(rssInfo?.publishedMs),
              channelIndex,
              channelUsername: cleanUsername,
              channelTitle,
              channelFolderName,
              channelId,
            });
          }
        } else {
          // Filter recent Shorts using RSS first, then parallel batch metadata check stopping once items are older than range
          const cutoffMs = timeRange === '24h' ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
          let consecutiveOld = 0;

          for (let i = 0; i < candidateShorts.length && consecutiveOld < 4; i += 5) {
            const slice = candidateShorts.slice(i, i + 5);
            const checked = await Promise.all(
              slice.map(async (sh) => {
                const rssInfo = rssMap.get(sh.videoId);
                if (rssInfo) {
                  return { ...sh, publishedMs: rssInfo.publishedMs, publishedText: rssInfo.publishedText, exact: true };
                }
                const metaInfo = await fetchShortExactPublishDate(sh.videoId);
                return { ...sh, ...metaInfo, exact: false };
              })
            );

            for (const item of checked) {
              if (item.publishedMs !== null) {
                const ageMs = nowMs - item.publishedMs;
                const effectiveCutoff = !item.exact && timeRange === '24h' ? 36 * 60 * 60 * 1000 : cutoffMs;
                if (ageMs <= effectiveCutoff) {
                  consecutiveOld = 0;
                  extractedVideos.push({
                    videoId: item.videoId,
                    originalUrl: `https://www.youtube.com/shorts/${item.videoId}`,
                    title: item.title,
                    author: channelTitle,
                    thumbnailUrl: `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`,
                    isShort: true,
                    durationSeconds: 45,
                    publishedText: item.publishedText || 'Recent Short',
                    publishedAtMs: item.publishedMs,
                    publishedTimeExact: Boolean(item.exact),
                    channelIndex,
                    channelUsername: cleanUsername,
                    channelTitle,
                    channelFolderName,
                    channelId,
                  });
                } else {
                  consecutiveOld++;
                }
              }
            }
          }
        }
      }
    }

    // Sort newest first when timestamps exist
    extractedVideos.sort((a, b) => (b.publishedAtMs || 0) - (a.publishedAtMs || 0));

    return {
      channelIndex,
      inputUrl: rawUrl,
      channelUrl: resolvedChannelPageUrl,
      valid: true,
      channelId,
      channelUsername: cleanUsername,
      channelTitle,
      channelFolderName,
      videos: extractedVideos,
    };
  } catch (err: any) {
    return {
      channelIndex,
      inputUrl: rawUrl,
      channelUrl: resolvedChannelPageUrl,
      valid: false,
      error: err?.message || 'Failed to extract channel videos',
      channelId: '',
      channelUsername: inputHandle || '',
      channelTitle: '',
      channelFolderName: `${String(channelIndex).padStart(2, '0')} ${sanitizeFolderPart(inputHandle || 'Channel')}`,
      videos: [] as ExtractedChannelVideo[],
    };
  }
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '10mb' }));

  // Lightweight heartbeat endpoint to prevent proxy/container sleep during background batch downloads
  app.get('/api/ping', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({ ok: true, ts: Date.now() });
  });

  // Clear backend in-memory stream cache & any leftover temporary audio conversion files
  app.post('/api/clear-cache', (_req, res) => {
    const clearedStreams = streamCache.size;
    streamCache.clear();

    let clearedTempFiles = 0;
    try {
      const tmpDir = os.tmpdir();
      const entries = fs.readdirSync(tmpDir);
      for (const name of entries) {
        if (/^(?:in|out)_[^/\\]+\.(?:mp3|wav|m4a|mp4|tmp)$/i.test(name)) {
          try {
            fs.unlinkSync(path.join(tmpDir, name));
            clearedTempFiles++;
          } catch {
            // ignore locked or already deleted temp file
          }
        }
      }
    } catch {
      // ignore tmpdir scan errors
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, clearedStreams, clearedTempFiles });
  });

  // 1. Bulk URL Resolution Endpoint (No artificial limit)
  app.post('/api/resolve-bulk', async (req, res) => {
    try {
      const { urls } = req.body as { urls?: string[] };
      if (!Array.isArray(urls) || urls.length === 0) {
        res.status(400).json({ error: 'Please provide at least one YouTube or Shorts URL.' });
        return;
      }

      const results = [];
      const chunkSize = 8;
      for (let i = 0; i < urls.length; i += chunkSize) {
        const slice = urls.slice(i, i + chunkSize);
        const batchResolved = await Promise.all(
          slice.map((u, idx) => resolveSingleVideo(u, i + idx + 1))
        );
        results.push(...batchResolved);
      }

      res.json({ items: results });
    } catch (error: any) {
      console.error('Error in /api/resolve-bulk:', error);
      res.status(500).json({ error: error?.message || 'Failed to resolve YouTube URLs.' });
    }
  });

  // 1b. Multi-Channel Video & Shorts Extractor Endpoint (24h, 7d, Full Channel)
  app.post('/api/extract-channels', async (req, res) => {
    try {
      const { channelUrls, timeRange, contentType } = req.body as {
        channelUrls?: string[];
        timeRange?: ChannelTimeRange;
        contentType?: ChannelContentType;
      };

      if (!Array.isArray(channelUrls) || channelUrls.length === 0) {
        res.status(400).json({ error: 'Please provide at least one YouTube channel URL or @handle.' });
        return;
      }

      const safeRange: ChannelTimeRange = ['24h', '7d', 'all'].includes(String(timeRange))
        ? (timeRange as ChannelTimeRange)
        : '7d';
      const safeContent: ChannelContentType = ['all', 'videos', 'shorts'].includes(String(contentType))
        ? (contentType as ChannelContentType)
        : 'all';

      const channels = [];
      const chunkSize = 4;
      for (let i = 0; i < channelUrls.length; i += chunkSize) {
        const slice = channelUrls.slice(i, i + chunkSize);
        const batch = await Promise.all(
          slice.map((u, idx) => extractSingleChannel(u, i + idx + 1, safeRange, safeContent))
        );
        channels.push(...batch);
      }

      res.json({ channels });
    } catch (error: any) {
      console.error('Error in /api/extract-channels:', error);
      res.status(500).json({ error: error?.message || 'Failed to extract channel videos.' });
    }
  });

  // 2. Prepare Stream Endpoint (Resolves CDN URL + file size so Long-Form >32MB videos can download in 10MB chunks)
  app.post('/api/prepare-stream', async (req, res) => {
    try {
      const { videoId, type, resolution, audioBitrate } = req.body as {
        videoId: string;
        type?: 'video' | 'audio';
        resolution?: string;
        audioBitrate?: string;
      };

      if (!videoId || videoId.length !== 11) {
        res.status(400).json({ error: 'Valid 11-character YouTube videoId is required.' });
        return;
      }

      const resolved = await resolveRealDownloadUrl({
        videoId,
        type: type === 'audio' ? 'audio' : 'video',
        resolution: resolution || '1080p',
        audioBitrate: audioBitrate || '320',
      });

      res.json(resolved);
    } catch (error: any) {
      console.error('Error in /api/prepare-stream:', error);
      res.status(500).json({
        error: error?.message || 'Failed to prepare video stream.',
      });
    }
  });

  // 3. Chunked Range Proxy Endpoint (Bypasses Cloud Run 32MB response cap for large Long-Form HD videos)
  app.get('/api/download-chunk', async (req, res) => {
    const rawUrl = String(req.query.url || '');
    const start = parseInt(String(req.query.start || '0'), 10);
    const end = parseInt(String(req.query.end || '0'), 10);

    if (!rawUrl || !isAllowedUpstreamHost(rawUrl)) {
      res.status(400).json({ error: 'Invalid or disallowed upstream stream URL.' });
      return;
    }

    if (isNaN(start) || isNaN(end) || end < start || end - start > 25 * 1024 * 1024) {
      res.status(400).json({ error: 'Invalid byte range requested.' });
      return;
    }

    try {
      const upstreamRes = await fetch(rawUrl, {
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Range: `bytes=${start}-${end}`,
        },
        signal: AbortSignal.timeout(45000),
      });

      if (!upstreamRes.ok || !upstreamRes.body) {
        throw new Error(`Upstream range request returned HTTP ${upstreamRes.status}`);
      }

      const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
      const contentLength = upstreamRes.headers.get('content-length');

      res.status(200);
      res.setHeader('Content-Type', contentType);
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }
      res.setHeader('Cache-Control', 'no-store');

      const nodeStream = Readable.fromWeb(upstreamRes.body as any);
      nodeStream.on('error', (err) => {
        console.error('Chunk stream error:', err);
        res.end();
      });
      nodeStream.pipe(res);
    } catch (error: any) {
      console.error('Error in /api/download-chunk:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: error?.message || 'Chunk download failed.' });
      }
    }
  });

  // 4. Direct YouTube Transcript Endpoint (No AI - fetches native/auto captions directly from YouTube as clean continuous text)
  app.post('/api/transcribe', async (req, res) => {
    try {
      const { videoId } = req.body as { videoId: string };

      if (!videoId) {
        res.status(400).json({ error: 'Missing videoId' });
        return;
      }

      const direct = await fetchDirectYouTubeTranscript(videoId);
      if (!direct) {
        res.status(404).json({
          error: 'No captions available on YouTube for this video.',
        });
        return;
      }

      res.json({
        videoId,
        source: 'youtube_captions',
        segments: direct.segments,
        srt: direct.srt,
        txt: direct.cleanTxt,
      });
    } catch (error: any) {
      console.error('Error in /api/transcribe:', error);
      res.status(500).json({
        error: error?.message || 'Failed to fetch YouTube transcript.',
      });
    }
  });

  // 5. Direct Media Stream Endpoint (For <=20MB files & WAV/M4A FFmpeg conversion)
  app.get('/api/download-media', async (req, res) => {
    const videoId = String(req.query.videoId || '');
    const type = (req.query.type === 'audio' ? 'audio' : 'video') as 'video' | 'audio';
    const resolution = String(req.query.resolution || '1080p');
    const audioFormat = String(req.query.audioFormat || 'mp3');
    const audioBitrate = String(req.query.audioBitrate || '320');
    const filename = String(req.query.filename || `${videoId}.${type === 'audio' ? audioFormat : 'mp4'}`);
    const preResolvedUrl = String(req.query.url || '');

    if (!videoId || videoId.length !== 11) {
      res.status(400).json({ error: 'Valid 11-character YouTube videoId is required.' });
      return;
    }

    const safeDispositionFilename = encodeURIComponent(filename).replace(/['()]/g, escape);
    const asciiFilename = filename.replace(/[^\x20-\x7E]/g, '_');

    try {
      const downloadUrl =
        preResolvedUrl && isAllowedUpstreamHost(preResolvedUrl)
          ? preResolvedUrl
          : (
              await resolveRealDownloadUrl({
                videoId,
                type,
                resolution,
                audioBitrate,
              })
            ).downloadUrl;

      const upstreamRes = await fetch(downloadUrl, {
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
        },
        signal: AbortSignal.timeout(60000),
      });

      if (!upstreamRes.ok || !upstreamRes.body) {
        throw new Error(`Upstream media CDN returned HTTP ${upstreamRes.status}`);
      }

      if (type === 'audio' && (audioFormat === 'wav' || audioFormat === 'm4a')) {
        const tmpId = `${videoId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const tmpIn = path.join(os.tmpdir(), `in_${tmpId}.mp3`);
        const tmpOut = path.join(os.tmpdir(), `out_${tmpId}.${audioFormat}`);

        const arrayBuf = await upstreamRes.arrayBuffer();
        fs.writeFileSync(tmpIn, Buffer.from(arrayBuf));

        const codecArgs =
          audioFormat === 'wav'
            ? ['-c:a', 'pcm_s16le']
            : ['-c:a', 'aac', '-b:a', `${audioBitrate}k`];

        await new Promise<void>((resolve, reject) => {
          const ff = spawn('ffmpeg', ['-y', '-i', tmpIn, ...codecArgs, tmpOut]);
          ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
          ff.on('error', reject);
        });

        const stat = fs.statSync(tmpOut);
        res.setHeader('Content-Type', audioFormat === 'wav' ? 'audio/wav' : 'audio/mp4');
        res.setHeader('Content-Length', stat.size);
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${asciiFilename}"; filename*=UTF-8''${safeDispositionFilename}`
        );

        const stream = fs.createReadStream(tmpOut);
        stream.pipe(res);
        stream.on('close', () => {
          try {
            if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
            if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
          } catch {
            // ignore cleanup errors
          }
        });
        return;
      }

      const contentType = type === 'audio' ? 'audio/mpeg' : 'video/mp4';
      const contentLength = upstreamRes.headers.get('content-length');

      res.setHeader('Content-Type', contentType);
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFilename}"; filename*=UTF-8''${safeDispositionFilename}`
      );

      const nodeStream = Readable.fromWeb(upstreamRes.body as any);
      nodeStream.on('error', (err) => {
        console.error('Stream pipe error:', err);
        if (!res.headersSent) {
          res.status(500).end();
        } else {
          res.end();
        }
      });
      nodeStream.pipe(res);
    } catch (error: any) {
      console.error('Error in /api/download-media:', error);
      if (!res.headersSent) {
        res.status(500).json({
          error: error?.message || 'Failed to download real YouTube media stream.',
        });
      }
    }
  });

  // 6. HD Video Thumbnail Downloader Endpoint (maxresdefault -> sddefault -> hqdefault -> mqdefault)
  app.get('/api/download-thumbnail', async (req, res) => {
    const videoId = String(req.query.videoId || '');
    const filename = String(req.query.filename || `${videoId}.jpg`);

    if (!videoId || videoId.length !== 11) {
      res.status(400).json({ error: 'Valid 11-character YouTube videoId is required.' });
      return;
    }

    const safeDispositionFilename = encodeURIComponent(filename).replace(/['()]/g, escape);
    const asciiFilename = filename.replace(/[^\x20-\x7E]/g, '_');

    const variants = ['maxresdefault.jpg', 'sddefault.jpg', 'hqdefault.jpg', 'mqdefault.jpg'];
    for (const variant of variants) {
      try {
        const thumbRes = await fetch(`https://i.ytimg.com/vi/${videoId}/${variant}`, {
          headers: { 'User-Agent': BROWSER_USER_AGENT },
          signal: AbortSignal.timeout(8000),
        });
        if (!thumbRes.ok) continue;

        const ct = (thumbRes.headers.get('content-type') || 'image/jpeg').toLowerCase();
        if (!ct.startsWith('image/')) continue;

        const arrayBuf = await thumbRes.arrayBuffer();
        if (arrayBuf.byteLength < 2000) continue; // Skip placeholder thumbnails

        const buffer = Buffer.from(arrayBuf);
        res.setHeader('Content-Type', ct);
        res.setHeader('Content-Length', buffer.length);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${asciiFilename}"; filename*=UTF-8''${safeDispositionFilename}`
        );
        res.send(buffer);
        return;
      } catch {
        // Try next resolution variant
      }
    }

    res.status(404).json({ error: `Could not fetch thumbnail for video ${videoId}` });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`StreamVault Bulk Studio server running at http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal error starting server:', err);
  process.exit(1);
});
