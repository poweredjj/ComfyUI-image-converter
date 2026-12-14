import React, { useEffect } from 'react';
import {
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  HardDrive,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type { BrowserCacheAudit } from '../lib/cacheManager';
import { formatBytes } from '../lib/fileScanner';

interface CacheModalProps {
  open: boolean;
  audit: BrowserCacheAudit | null;
  isRefreshing: boolean;
  isBusy: boolean;
  lastActionNote: string | null;
  onRefresh: () => void;
  onClearCache: () => void;
  onResetSavedSettings: () => void;
  onClose: () => void;
}

function formatCountdown(ms: number): string {
  const totalMins = Math.max(0, Math.floor(ms / 60_000));
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hrs > 0) return `${hrs}h ${mins.toString().padStart(2, '0')}m`;
  return `${mins}m`;
}

function formatTimestamp(ts: number | null): string {
  if (!ts) return 'Never';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return 'Unknown';
  }
}

export const CacheModal: React.FC<CacheModalProps> = ({
  open,
  audit,
  isRefreshing,
  isBusy,
  lastActionNote,
  onRefresh,
  onClearCache,
  onResetSavedSettings,
  onClose,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const workingBytes = audit?.workingCacheBytes ?? 0;
  const persistentBytes = audit?.localStorageTotalBytes ?? 0;
  const totalOccupiedBytes = workingBytes + persistentBytes;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-[1px] flex items-center justify-center p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="cache-modal-title"
    >
      <div
        className="w-full max-w-2xl max-h-[85vh] bg-[#13161C] border border-[#2A303C] rounded-lg flex flex-col overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#262C36] flex items-start justify-between gap-4 shrink-0">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-8 h-8 rounded-md border border-[#4A9EFF]/40 bg-[#4A9EFF]/15 flex items-center justify-center shrink-0 mt-0.5">
              <Database className="w-4 h-4 text-[#4A9EFF]" />
            </div>
            <div className="min-w-0">
              <h3
                id="cache-modal-title"
                className="font-display text-sm font-semibold text-[#E6EAF0]"
              >
                Browser Cache &amp; Temporary Files
              </h3>
              <p className="text-xs text-[#8E97A4] mt-0.5 leading-snug">
                Full audit of temporary working buffers, worker memory, and browser storage · Auto-clears every 24 hours
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E232C] transition-colors cursor-pointer shrink-0"
            title="Close"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto bg-[#0B0D11] p-5 space-y-4">
          {lastActionNote && (
            <div className="rounded-md border border-[#22C55E]/40 bg-[#22C55E]/10 px-3 py-2 flex items-center gap-2 text-xs text-[#86EFAC]">
              <CheckCircle2 className="w-4 h-4 text-[#22C55E] shrink-0" />
              <span>{lastActionNote}</span>
            </div>
          )}

          {/* Top Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="rounded-lg border border-[#242A33] bg-[#13161C] p-3.5 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-[#8E97A4]">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <HardDrive className="w-3.5 h-3.5 text-[#4A9EFF]" />
                  Working Cache Occupied
                </span>
                <span className="font-mono text-[11px] text-[#6B7482]">
                  Total: {formatBytes(totalOccupiedBytes)}
                </span>
              </div>
              <div className="font-mono text-xl font-semibold text-[#E6EAF0] tabular-nums">
                {formatBytes(workingBytes)}
              </div>
              <p className="text-[11px] text-[#6B7482]">
                {audit && audit.originUsageBytes !== null && audit.originQuotaBytes !== null
                  ? `Browser origin quota: ${formatBytes(audit.originUsageBytes)} / ${formatBytes(audit.originQuotaBytes)}`
                  : 'All conversions stay local in your browser'}
              </p>
            </div>

            <div className="rounded-lg border border-[#242A33] bg-[#13161C] p-3.5 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-[#8E97A4]">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Clock className="w-3.5 h-3.5 text-[#22C55E]" />
                  24h Auto-Cleanup
                </span>
                <span className="text-[10px] font-mono text-[#22C55E] uppercase">
                  Active
                </span>
              </div>
              <div className="font-mono text-xl font-semibold text-[#E6EAF0] tabular-nums">
                {audit ? formatCountdown(audit.expiresInMs) : '24h 00m'}
              </div>
              <p className="text-[11px] text-[#6B7482] truncate">
                Last auto-purge: {formatTimestamp(audit?.meta.lastAutoPurgeAt ?? null)}
              </p>
            </div>
          </div>

          {/* Section 1: In-Memory Working Files */}
          <div className="rounded-lg border border-[#242A33] bg-[#13161C] overflow-hidden">
            <div className="px-4 py-2.5 border-b border-[#222832] flex items-center justify-between">
              <span className="text-xs font-semibold text-[#E6EAF0]">
                Session Working Files (RAM / Blob URLs)
              </span>
              <span className="text-[11px] font-mono text-[#8E97A4]">
                Cleared on button or 24h TTL
              </span>
            </div>
            <div className="divide-y divide-[#1D222B] text-xs">
              <div className="px-4 py-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[#E6EAF0]">Converted Image Outputs</div>
                  <div className="text-[11px] text-[#6B7482]">
                    Ready blobs cached in queue for preview, ZIP, &amp; folder export
                  </div>
                </div>
                <div className="text-right font-mono shrink-0">
                  <div className="text-[#E6EAF0]">
                    {formatBytes(audit?.convertedBlobsBytes ?? 0)}
                  </div>
                  <div className="text-[11px] text-[#6B7482]">
                    {audit?.convertedBlobsCount ?? 0} blobs
                  </div>
                </div>
              </div>

              <div className="px-4 py-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[#E6EAF0]">Generated Queue Thumbnails</div>
                  <div className="text-[11px] text-[#6B7482]">
                    224px WebP/PNG thumbnails generated by background workers
                  </div>
                </div>
                <div className="text-right font-mono shrink-0">
                  <div className="text-[#E6EAF0]">
                    {formatBytes(audit?.thumbnailsBytes ?? 0)}
                  </div>
                  <div className="text-[11px] text-[#6B7482]">
                    {audit?.thumbnailsCount ?? 0} urls
                  </div>
                </div>
              </div>

              <div className="px-4 py-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[#E6EAF0]">Comparison Previews &amp; Sidecar Text</div>
                  <div className="text-[11px] text-[#6B7482]">
                    Temporary preview buffers &amp; cached .txt metadata records
                  </div>
                </div>
                <div className="text-right font-mono shrink-0">
                  <div className="text-[#E6EAF0]">
                    {formatBytes(
                      (audit?.previewsBytes ?? 0) + (audit?.sidecarRecordsBytes ?? 0)
                    )}
                  </div>
                  <div className="text-[11px] text-[#6B7482]">
                    {audit?.previewsCount ?? 0} previews · {audit?.sidecarRecordsCount ?? 0} txt
                  </div>
                </div>
              </div>

              <div className="px-4 py-2 flex items-center justify-between gap-4">
                <div className="flex items-start gap-2">
                  <Cpu className="w-3.5 h-3.5 text-[#8E97A4] shrink-0 mt-0.5" />
                  <div>
                    <div className="text-[#E6EAF0]">
                      Encoder Calibration &amp; Worker Pools
                    </div>
                    <div className="text-[11px] text-[#6B7482]">
                      Idle Web Workers retain WASM heaps &amp; WebGL2 offscreen canvases until cleared
                    </div>
                  </div>
                </div>
                <div className="text-right font-mono shrink-0">
                  <div className="text-[#E6EAF0]">
                    {formatBytes(audit?.encoderCacheBytes ?? 0)}
                  </div>
                  <div className="text-[11px] text-[#6B7482]">
                    {audit?.workerPool.totalWorkers ?? 0} workers · {audit?.encoderCacheEntries ?? 0} BPP keys
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Section 2: Persistent Browser Storage */}
          <div className="rounded-lg border border-[#242A33] bg-[#13161C] overflow-hidden">
            <div className="px-4 py-2.5 border-b border-[#222832] flex items-center justify-between">
              <span className="text-xs font-semibold text-[#E6EAF0]">
                Persistent Browser Storage Audit
              </span>
              <span className="text-[11px] font-mono text-[#8E97A4]">
                Disk / Origin Stores
              </span>
            </div>
            <div className="divide-y divide-[#1D222B] text-xs">
              <div className="px-4 py-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[#E6EAF0]">localStorage (Active Settings &amp; UI)</div>
                  <div className="text-[11px] text-[#6B7482]">
                    Compression settings (v4) and panel collapse state (kept across cache clean)
                  </div>
                </div>
                <div className="text-right font-mono shrink-0">
                  <div className="text-[#E6EAF0]">
                    {formatBytes(audit?.localStorageSettingsBytes ?? 0)}
                  </div>
                  <div className="text-[11px] text-[#6B7482]">Persistent</div>
                </div>
              </div>

              <div className="px-4 py-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[#E6EAF0]">Legacy Settings &amp; SessionStorage</div>
                  <div className="text-[11px] text-[#6B7482]">
                    Old v1–v3 keys or transient session keys
                  </div>
                </div>
                <div className="text-right font-mono shrink-0">
                  <div className="text-[#E6EAF0]">
                    {formatBytes(
                      (audit?.localStorageLegacyBytes ?? 0) +
                        (audit?.sessionStorageBytes ?? 0)
                    )}
                  </div>
                  <div className="text-[11px] text-[#6B7482]">
                    {audit?.localStorageLegacyCount ?? 0} legacy · {audit?.sessionStorageCount ?? 0} session
                  </div>
                </div>
              </div>

              <div className="px-4 py-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[#E6EAF0]">
                    IndexedDB, Cache API, OPFS &amp; Service Workers
                  </div>
                  <div className="text-[11px] text-[#6B7482]">
                    App stores 0 files here; checked &amp; purged automatically if present
                  </div>
                </div>
                <div className="text-right font-mono shrink-0">
                  <div className="text-[#E6EAF0]">
                    {formatBytes(
                      (audit?.cacheStorageBytes ?? 0) + (audit?.opfsBytes ?? 0)
                    )}
                  </div>
                  <div className="text-[11px] text-[#6B7482]">
                    {audit?.indexedDbNames.length ?? 0} IDB · {audit?.cacheStorageNames.length ?? 0} Cache · {audit?.opfsFilesCount ?? 0} OPFS · {audit?.serviceWorkerCount ?? 0} SW
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Info Note on Queued Disk References */}
          <div className="rounded-md border border-[#242A33] bg-[#0F1217] px-3.5 py-2.5 text-[11px] text-[#8E97A4] leading-relaxed">
            Queued source files ({audit?.sourceQueueCount ?? 0} files,{' '}
            <span className="font-mono text-[#E6EAF0]">
              {formatBytes(audit?.sourceQueueReferenceBytes ?? 0)}
            </span>{' '}
            on your drive) are read directly via lightweight File handles without copying originals into browser storage. Clearing working cache frees converted blobs, thumbnails, previews, and idle worker WASM memory while keeping your file list intact.
          </div>
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3 border-t border-[#262C36] bg-[#101318] flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onRefresh}
              disabled={isRefreshing}
              className="px-3 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2F3746] rounded-md transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 text-[#4A9EFF] ${
                  isRefreshing ? 'animate-spin' : ''
                }`}
              />
              Refresh Audit
            </button>
            <button
              type="button"
              onClick={onResetSavedSettings}
              disabled={isBusy}
              className="px-2.5 py-1.5 text-xs font-medium text-[#8E97A4] hover:text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2F3746] rounded-md transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              title="Reset saved compression settings in localStorage"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset Saved Settings
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClearCache}
              disabled={isBusy}
              className="px-3.5 py-1.5 text-xs font-semibold text-white bg-[#DC2626] hover:bg-[#EF4444] rounded-md transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear Cache
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1E242E] hover:bg-[#28303D] border border-[#2F3746] rounded-md transition-colors cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
