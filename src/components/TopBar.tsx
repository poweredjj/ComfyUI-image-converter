import React from 'react';
import { Database, FolderPlus, ImagePlus, Info, Trash2, X } from 'lucide-react';
import { formatBytes } from '../lib/fileScanner';
import type { OperationState, StorageSummary } from '../types/converter';

interface TopBarProps {
  operation: OperationState;
  storageSummary: StorageSummary;
  totalItems: number;
  convertedCount: number;
  cacheBytes: number;
  onAddFilesClick: () => void;
  onAddFolderClick: () => void;
  onClearQueue: () => void;
  onCancelOperation: () => void;
  onOpenCachePanel: () => void;
  onOpenCreditsPanel: () => void;
}

function formatDurationCompact(totalSec: number): string {
  const sec = Math.max(0, Math.round(totalSec));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return `${mins}m ${remSec.toString().padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export const TopBar: React.FC<TopBarProps> = ({
  operation,
  storageSummary,
  totalItems,
  convertedCount,
  cacheBytes,
  onAddFilesClick,
  onAddFolderClick,
  onClearQueue,
  onCancelOperation,
  onOpenCachePanel,
  onOpenCreditsPanel,
}) => {
  const pct =
    operation.total > 0
      ? Math.min(100, Math.round((operation.completed / operation.total) * 100))
      : 0;

  const etaLabel =
    operation.kind === 'converting'
      ? operation.etaSeconds !== undefined && operation.etaSeconds !== null
        ? `~${formatDurationCompact(operation.etaSeconds)} left`
        : 'Estimating ETA...'
      : null;

  const elapsedLabel =
    operation.kind === 'converting' && operation.elapsedSeconds !== undefined
      ? formatDurationCompact(operation.elapsedSeconds)
      : null;

  const processedSourceBytes = operation.processedSourceBytes ?? 0;
  const processedOutputBytes = operation.processedOutputBytes ?? 0;
  const hasSpaceDelta =
    operation.kind === 'converting' && processedSourceBytes > 0;
  const savedBytes = processedSourceBytes - processedOutputBytes;
  const spaceDeltaLabel = hasSpaceDelta
    ? `${savedBytes >= 0 ? '-' : '+'}${formatBytes(Math.abs(savedBytes))}`
    : null;

  const hasIdleSpaceDelta =
    storageSummary.convertedCount > 0 &&
    storageSummary.convertedSourceBytes > 0;
  const idleSavedBytes = storageSummary.actualNetDeltaBytes;
  const idleSpaceDeltaLabel = hasIdleSpaceDelta
    ? `${idleSavedBytes >= 0 ? '-' : '+'}${formatBytes(Math.abs(idleSavedBytes))}`
    : null;

  return (
    <header className="h-14 shrink-0 border-b border-[#262C36] bg-[#13161C] px-5 flex items-center justify-between gap-6">
      {/* Zone 1: Brand Title */}
      <div className="flex items-center gap-3 shrink-0">
        <span className="font-display text-base font-semibold tracking-tight text-[#E6EAF0] whitespace-nowrap">
          ComfyUI Image Converter
        </span>
      </div>

      {/* Zone 2: Live Operation Name & Progress Bar */}
      <div className="flex-1 max-w-3xl min-w-0 flex items-center justify-center">
        {operation.active ? (
          <div className="w-full min-w-0 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-3 text-xs mb-1.5">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span className="text-[#E6EAF0] font-medium truncate min-w-0">
                    {operation.label}
                    {operation.currentFileName ? (
                      <span className="text-[#8E97A4] font-normal">
                        {' '}
                        · {operation.currentFileName}
                      </span>
                    ) : null}
                  </span>
                  {spaceDeltaLabel ? (
                    <span
                      className={`font-mono font-semibold tabular-nums shrink-0 ${
                        savedBytes >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]'
                      }`}
                      title={
                        savedBytes >= 0
                          ? `Space saved: ${formatBytes(savedBytes)} (${formatBytes(processedSourceBytes)} → ${formatBytes(processedOutputBytes)})`
                          : `Disk usage increased: ${formatBytes(Math.abs(savedBytes))} (${formatBytes(processedSourceBytes)} → ${formatBytes(processedOutputBytes)})`
                      }
                    >
                      {spaceDeltaLabel}
                    </span>
                  ) : null}
                </div>
                <span className="font-mono text-[#4A9EFF] shrink-0">
                  {operation.total > 0
                    ? `${operation.completed}/${operation.total} · ${pct}%`
                    : `${operation.completed} found`}
                  {etaLabel ? (
                    <span className="text-[#E6EAF0]"> · {etaLabel}</span>
                  ) : null}
                  {elapsedLabel ? (
                    <span className="text-[#6B7482]"> ({elapsedLabel})</span>
                  ) : null}
                </span>
              </div>
              <div className="h-1.5 w-full bg-[#1F242D] rounded-full overflow-hidden">
                <div
                  className="h-full bg-[#4A9EFF] transition-[width] duration-150 ease-out"
                  style={{
                    width: operation.total > 0 ? `${pct}%` : '40%',
                  }}
                />
              </div>
            </div>
            {(operation.kind === 'converting' || operation.kind === 'scanning') && (
              <button
                type="button"
                onClick={onCancelOperation}
                className="px-2.5 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1E232C] hover:bg-[#2A313D] border border-[#2F3744] rounded-md transition-colors whitespace-nowrap shrink-0 flex items-center gap-1 cursor-pointer"
                title={
                  operation.kind === 'scanning'
                    ? 'Stop reading remaining files'
                    : 'Cancel active batch'
                }
              >
                <X className="w-3.5 h-3.5" />
                Cancel
              </button>
            )}
          </div>
        ) : (
          <div className="w-full flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-3 text-xs mb-1.5">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span className="text-[#8E97A4] truncate min-w-0">
                    {totalItems === 0
                      ? 'Idle · Drop ComfyUI images or folders to begin'
                      : `Ready · ${totalItems} ${totalItems === 1 ? 'file' : 'files'} queued · ${convertedCount} converted`}
                  </span>
                  {idleSpaceDeltaLabel ? (
                    <span
                      className={`font-mono font-semibold tabular-nums shrink-0 ${
                        idleSavedBytes >= 0
                          ? 'text-[#22C55E]'
                          : 'text-[#EF4444]'
                      }`}
                      title={
                        idleSavedBytes >= 0
                          ? `Space saved: ${formatBytes(idleSavedBytes)} (${formatBytes(storageSummary.convertedSourceBytes)} → ${formatBytes(storageSummary.convertedOutputBytes)})`
                          : `Disk usage increased: ${formatBytes(Math.abs(idleSavedBytes))} (${formatBytes(storageSummary.convertedSourceBytes)} → ${formatBytes(storageSummary.convertedOutputBytes)})`
                      }
                    >
                      {idleSpaceDeltaLabel}
                    </span>
                  ) : null}
                </div>
                <span className="font-mono text-[#8E97A4] shrink-0">
                  {totalItems > 0
                    ? `${Math.round((convertedCount / totalItems) * 100)}%`
                    : '0%'}
                </span>
              </div>
              <div className="h-1.5 w-full bg-[#1C2129] rounded-full overflow-hidden">
                <div
                  className="h-full bg-[#22C55E] transition-[width] duration-200 ease-out"
                  style={{
                    width:
                      totalItems > 0
                        ? `${Math.round((convertedCount / totalItems) * 100)}%`
                        : '0%',
                  }}
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Zone 3: Quick Actions */}
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onAddFilesClick}
          disabled={operation.active}
          className="px-3 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#222833] border border-[#2A303C] rounded-md transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
        >
          <ImagePlus className="w-3.5 h-3.5 text-[#4A9EFF]" />
          Add Files
        </button>
        <button
          type="button"
          onClick={onAddFolderClick}
          disabled={operation.active}
          className="px-3 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#222833] border border-[#2A303C] rounded-md transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
        >
          <FolderPlus className="w-3.5 h-3.5 text-[#4A9EFF]" />
          Add Folder
        </button>
        <button
          type="button"
          onClick={onOpenCachePanel}
          className="px-2.5 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#222833] border border-[#2A303C] rounded-md transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
          title="Inspect browser working cache & 24h auto-clean"
        >
          <Database className="w-3.5 h-3.5 text-[#4A9EFF]" />
          <span>Cache</span>
          <span className="font-mono text-[11px] text-[#8E97A4]">
            {formatBytes(cacheBytes)}
          </span>
        </button>
        <button
          type="button"
          onClick={onOpenCreditsPanel}
          className="px-2.5 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#222833] border border-[#2A303C] rounded-md transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
          title="Credits, GitHub source, ComfyUI attribution & GPL-3.0 license"
        >
          <Info className="w-3.5 h-3.5 text-[#4A9EFF]" />
          <span>Credits</span>
        </button>
        {totalItems > 0 && (
          <button
            type="button"
            onClick={onClearQueue}
            disabled={operation.active}
            className="px-2.5 py-1.5 text-xs font-medium text-[#8E97A4] hover:text-[#EF4444] bg-[#1A1E26] hover:bg-[#222833] border border-[#2A303C] rounded-md transition-colors whitespace-nowrap shrink-0 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
            title="Clear queue"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Clear
          </button>
        )}
      </div>
    </header>
  );
};
