import React, { useState, useRef, useEffect } from 'react';
import { Plus, X, Edit2, Check, FolderArchive, Layers, PlayCircle, Tv } from 'lucide-react';
import { BatchTab } from '../types';

interface BatchTabsBarProps {
  tabs: BatchTab[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  onAddTab: () => void;
  onAddChannelTab: () => void;
  onRenameTab: (id: string, newName: string) => void;
  onDeleteTab: (id: string) => void;
  onProcessAllTabsZip: () => void;
  isProcessingAll: boolean;
  allTabsStatusText: string;
  allTabsProgress: number;
}

export const BatchTabsBar: React.FC<BatchTabsBarProps> = ({
  tabs,
  activeTabId,
  onSelectTab,
  onAddTab,
  onAddChannelTab,
  onRenameTab,
  onDeleteTab,
  onProcessAllTabsZip,
  isProcessingAll,
  allTabsStatusText,
  allTabsProgress,
}) => {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string>('');
  const editInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editingId && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingId]);

  const handleStartRename = (tab: BatchTab, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(tab.id);
    setEditingName(tab.name);
  };

  const handleSaveRename = (id: string) => {
    const trimmed = editingName.trim();
    if (trimmed) {
      onRenameTab(id, trimmed);
    }
    setEditingId(null);
  };

  const handleKeyDown = (e: React.KeyboardEvent, id: string) => {
    if (e.key === 'Enter') {
      handleSaveRename(id);
    } else if (e.key === 'Escape') {
      setEditingId(null);
    }
  };

  const tabsWithSelectedItems = tabs.filter(
    (t) => t.queue.some((q) => q.selected && q.valid) || t.rawInput.trim().length > 0
  ).length;

  return (
    <div className="rounded-xl border border-slate-800/90 bg-[#0F1623] p-3.5 shadow-lg">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Left: Tab Pill List with Add & Remove */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 max-w-full sm:max-w-2xl lg:max-w-3xl no-scrollbar">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-400 pl-1 pr-1.5 shrink-0">
            <Layers className="h-4 w-4 text-emerald-400" />
            <span className="hidden sm:inline font-bold">Batches:</span>
          </div>

          {tabs.map((tab, idx) => {
            const isActive = tab.id === activeTabId;
            const validCount = tab.queue.filter((q) => q.valid).length;
            const isEditing = editingId === tab.id;

            return (
              <div
                key={tab.id}
                onClick={() => onSelectTab(tab.id)}
                className={`group relative flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium transition-all cursor-pointer select-none shrink-0 ${
                  isActive
                    ? 'bg-slate-800 text-white border border-emerald-500/60 shadow-sm shadow-emerald-500/10 ring-1 ring-emerald-500/30'
                    : 'bg-[#0B0F17]/90 text-slate-400 hover:bg-slate-800/70 hover:text-slate-200 border border-slate-800'
                }`}
              >
                {isEditing ? (
                  <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                    <input
                      ref={editInputRef}
                      type="text"
                      value={editingName}
                      onChange={(e) => setEditingName(e.target.value)}
                      onBlur={() => handleSaveRename(tab.id)}
                      onKeyDown={(e) => handleKeyDown(e, tab.id)}
                      placeholder="Batch Name"
                      className="w-28 rounded bg-slate-900 px-2 py-0.5 text-xs font-semibold text-white border border-emerald-400 focus:outline-none focus:ring-1 focus:ring-emerald-400"
                    />
                    <button
                      onClick={() => handleSaveRename(tab.id)}
                      className="rounded p-1 text-emerald-400 hover:bg-emerald-950/60 hover:text-white"
                      title="Save batch name"
                      aria-label="Save batch name"
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                    <button
                      onClick={() => setEditingId(null)}
                      className="rounded p-1 text-slate-400 hover:bg-slate-900 hover:text-slate-200"
                      title="Cancel rename"
                      aria-label="Cancel rename"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <>
                    {tab.tabType === 'channel' && (
                      <span
                        className="inline-flex items-center gap-0.5 rounded bg-violet-500/20 border border-violet-500/40 px-1.5 py-0.2 text-[10px] font-mono font-bold text-violet-300"
                        title="YouTube Channel Extractor Tab"
                      >
                        <Tv className="h-2.5 w-2.5" />
                        CH
                      </span>
                    )}

                    <span
                      onDoubleClick={(e) => handleStartRename(tab, e)}
                      title="Double click to rename batch"
                      className="truncate max-w-[130px] font-semibold"
                    >
                      {tab.name || `Batch ${idx + 1}`}
                    </span>

                    {/* Count badge */}
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[10px] font-mono tabular-nums ${
                        validCount > 0
                          ? isActive
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                            : 'bg-slate-800 text-slate-300'
                          : 'bg-slate-900 text-slate-500'
                      }`}
                    >
                      {validCount}
                    </span>

                    {/* Edit / Rename Button (Always accessible) */}
                    <button
                      onClick={(e) => handleStartRename(tab, e)}
                      className="rounded p-1 text-slate-400 hover:text-white hover:bg-slate-700/60 transition-colors"
                      title="Edit/Rename this batch name"
                      aria-label={`Rename ${tab.name}`}
                    >
                      <Edit2 className="h-3 w-3" />
                    </button>

                    {/* Remove / Delete Tab Button */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteTab(tab.id);
                      }}
                      className="rounded p-1 text-slate-400 hover:text-rose-400 hover:bg-rose-950/40 transition-colors"
                      title={tabs.length === 1 ? 'Clear this batch' : `Remove/Delete ${tab.name}`}
                      aria-label={`Delete ${tab.name}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
              </div>
            );
          })}

          {/* Add Tab Button (+) */}
          <button
            onClick={onAddTab}
            className="flex items-center gap-1.5 rounded-lg border border-dashed border-emerald-600/50 bg-emerald-950/20 px-3 py-2 text-xs font-semibold text-emerald-300 transition-colors hover:border-emerald-500 hover:bg-emerald-950/40 hover:text-white shrink-0"
            title="Add a new independent video/shorts link batch tab"
            aria-label="Add new batch tab"
          >
            <Plus className="h-3.5 w-3.5 text-emerald-400" />
            <span>+ Add Batch</span>
          </button>

          {/* Add Channel Extractor Tab Button */}
          <button
            onClick={onAddChannelTab}
            className="flex items-center gap-1.5 rounded-lg border border-dashed border-violet-500/60 bg-violet-950/30 px-3 py-2 text-xs font-semibold text-violet-200 transition-colors hover:border-violet-400 hover:bg-violet-900/40 hover:text-white shrink-0"
            title="Add a new YouTube Channel Extractor tab (24h, 7d, Full Channel + Numbered User Folders)"
            aria-label="Add new channel tab"
          >
            <Tv className="h-3.5 w-3.5 text-violet-400" />
            <span>+ Channel Tab</span>
          </button>
        </div>

        {/* Right: Global Process & Download Each Tab ZIP */}
        <div className="flex items-center gap-2">
          <button
            onClick={onProcessAllTabsZip}
            disabled={isProcessingAll || tabsWithSelectedItems === 0}
            className="inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-md shadow-emerald-950 transition-all hover:from-emerald-500 hover:to-teal-500 disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
            title="Processes all tabs sequentially and downloads each tab's individual ZIP file automatically"
          >
            <FolderArchive className="h-4 w-4" />
            <span>
              {isProcessingAll
                ? 'Processing All Batches...'
                : `Process & Download Each Tab ZIP (${tabsWithSelectedItems}/${tabs.length})`}
            </span>
          </button>
        </div>
      </div>

      {/* Progress banner when processing all tabs */}
      {isProcessingAll && (
        <div className="mt-3 flex flex-col gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-950/40 px-3.5 py-2">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-medium text-emerald-300">
              <PlayCircle className="h-3.5 w-3.5 animate-spin text-emerald-400" />
              {allTabsStatusText || 'Processing batches sequentially...'}
            </span>
            <span className="font-mono tabular-nums text-emerald-400">{allTabsProgress}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full bg-emerald-500 transition-transform duration-200 origin-left"
              style={{ transform: `scaleX(${Math.max(0.02, allTabsProgress / 100)})` }}
            />
          </div>
        </div>
      )}
    </div>
  );
};
