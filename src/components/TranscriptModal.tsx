import React, { useState } from 'react';
import { X, Download, Copy, Check, RefreshCw, FileText } from 'lucide-react';
import { QueueItem, BatchConfig, buildFormattedFilename, toCleanContinuousText } from '../types';

interface TranscriptModalProps {
  item: QueueItem | null;
  config: BatchConfig;
  onClose: () => void;
  onFetchDirectTranscript: (item: QueueItem) => Promise<void>;
}

export const TranscriptModal: React.FC<TranscriptModalProps> = ({
  item,
  config,
  onClose,
  onFetchDirectTranscript,
}) => {
  const [copied, setCopied] = useState(false);
  const [activeTab, setActiveTab] = useState<'txt' | 'srt'>('txt');
  const [isFetching, setIsFetching] = useState(false);

  if (!item) return null;

  const segments = item.transcriptSegments || [];
  const cleanTxt =
    item.transcriptTxt ||
    (segments.length > 0 ? toCleanContinuousText(segments) : '');

  const handleFetchDirect = async () => {
    setIsFetching(true);
    try {
      await onFetchDirectTranscript(item);
    } finally {
      setIsFetching(false);
    }
  };

  const handleCopy = () => {
    const content = activeTab === 'srt' ? item.transcriptSrt || '' : cleanTxt;
    if (!content) return;
    navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleDownloadFile = (ext: 'txt' | 'srt') => {
    const content = ext === 'srt' ? item.transcriptSrt || '' : cleanTxt;
    if (!content) return;
    const filename = buildFormattedFilename(item, config, ext);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-3xl flex-col rounded-xl border border-slate-800 bg-[#0F1623] shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between border-b border-slate-800/80 px-6 py-4">
          <div className="min-w-0 pr-4">
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <span className="font-mono tabular-nums">#{item.linkIndex}</span>
              <span aria-hidden="true">·</span>
              <span>{item.isShort ? 'YouTube Short' : 'YouTube Video'}</span>
              <span aria-hidden="true">·</span>
              <span>
                {cleanTxt
                  ? 'Direct YouTube Transcript (Clean .TXT — No Timestamps / No Line Breaks)'
                  : 'No YouTube Captions Found'}
              </span>
            </div>
            <h3 className="mt-1 truncate text-base font-semibold text-slate-100">{item.title}</h3>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
            aria-label="Close transcript inspector"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 bg-[#0B0F17]/60 px-6 py-3">
          <div className="flex items-center gap-1 rounded-lg bg-slate-900 p-1 border border-slate-800">
            <button
              onClick={() => setActiveTab('txt')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'txt'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Clean Text (.TXT — No Timestamps / No Line Breaks)
            </button>
            <button
              onClick={() => setActiveTab('srt')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'srt'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Subtitles (.SRT)
            </button>
          </div>

          <button
            onClick={handleFetchDirect}
            disabled={isFetching}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`} />
            {isFetching ? 'Fetching from YouTube...' : 'Reload from YouTube'}
          </button>
        </div>

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-6">
          {!cleanTxt ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <FileText className="h-10 w-10 text-slate-600 mb-3" />
              <p className="text-sm font-medium text-slate-200">
                No YouTube captions available for this video.
              </p>
              <p className="mt-1 max-w-md text-xs text-slate-400">
                Transcripts are fetched directly from YouTube captions. Click below to retry fetching direct captions from YouTube.
              </p>
              <button
                onClick={handleFetchDirect}
                disabled={isFetching}
                className="mt-4 inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} />
                {isFetching ? 'Checking YouTube Captions...' : 'Fetch Direct YouTube Transcript'}
              </button>
            </div>
          ) : (
            <div className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] p-4 font-sans text-sm leading-relaxed text-slate-200">
              {activeTab === 'srt' ? (
                <pre className="font-mono text-xs whitespace-pre-wrap">{item.transcriptSrt}</pre>
              ) : (
                <p className="break-words">{cleanTxt}</p>
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        {Boolean(cleanTxt) && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800/80 px-6 py-3.5 bg-[#0B0F17]/90">
            <div className="text-xs text-slate-400 font-mono truncate max-w-xs">
              Output: {buildFormattedFilename(item, config, 'txt')}
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={handleCopy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? 'Copied Clean Text' : 'Copy Clean Text'}
              </button>
              <button
                onClick={() => handleDownloadFile('txt')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                Download Clean .TXT
              </button>
              <button
                onClick={() => handleDownloadFile('srt')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                Download .SRT
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
