import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  Download,
  ExternalLink,
  File as FileIcon,
  FolderOpen,
  FolderOutput,
  FolderSync,
  Image as ImageIcon,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { formatBytes } from '../lib/fileScanner';
import type {
  ImageQueueItem,
  StorageSummary,
  ThumbnailSize,
} from '../types/converter';

interface QueuePanelProps {
  items: ImageQueueItem[];
  selectedId: string | null;
  isBusy: boolean;
  isScanning?: boolean;
  isConvertingBatch: boolean;
  isConvertAndDownloadBusy?: boolean;
  isConvertInPlaceBusy?: boolean;
  thumbnailSize: ThumbnailSize;
  copyUnsupportedFiles: boolean;
  recompressAvif: boolean;
  diskAccessOnDrop: boolean;
  hasDiskFolderLinked: boolean;
  linkedDiskFolderName?: string;
  hasPendingDiskFolder?: boolean;
  pendingDiskFolderName?: string;
  diskAccessSupported: boolean;
  isEmbeddedIframe?: boolean;
  storageSummary: StorageSummary;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  onSelect: (id: string) => void;
  onUserScroll?: () => void;
  onVisibleRangeChange?: (startIndex: number, endIndex: number) => void;
  onThumbnailSizeChange: (size: ThumbnailSize) => void;
  onCopyUnsupportedFilesChange: (enabled: boolean) => void;
  onRecompressAvifChange: (enabled: boolean) => void;
  onDiskAccessOnDropChange: (enabled: boolean) => void;
  onGrantPendingDiskAccessClick?: () => void;
  onDownloadOne: (item: ImageQueueItem) => void;
  onRemoveOne: (id: string) => void;
  onConvertAll: () => void;
  onConvertAndDownloadAll: () => void;
  onConvertInPlaceDisk: () => void;
  onSaveToFolder: () => void;
  onCancelBatch: () => void;
  onDownloadAllConverted: () => void;
  onAddFilesClick: () => void;
  onAddFolderClick: () => void;
}

const THUMB_CONFIG: Record<
  ThumbnailSize,
  {
    rowHeight: number;
    gap: number;
    padY: number;
    padX: number;
    rowHeightClass: string;
    thumbSizeClass: string;
    iconSizeClass: string;
    titleClass: string;
    metaClass: string;
    containerBgClass: string;
    rowBorderClass: string;
  }
> = {
  s: {
    rowHeight: 52,
    gap: 1,
    padY: 0,
    padX: 0,
    rowHeightClass: 'h-[52px]',
    thumbSizeClass: 'w-[52px] h-[52px]',
    iconSizeClass: 'w-4 h-4',
    titleClass: 'text-xs',
    metaClass: 'text-[11px]',
    containerBgClass: 'bg-[#1D222B]',
    rowBorderClass: 'overflow-hidden',
  },
  m: {
    rowHeight: 76,
    gap: 1,
    padY: 0,
    padX: 0,
    rowHeightClass: 'h-[76px]',
    thumbSizeClass: 'w-[76px] h-[76px]',
    iconSizeClass: 'w-5 h-5',
    titleClass: 'text-[13px]',
    metaClass: 'text-[11px]',
    containerBgClass: 'bg-[#1D222B]',
    rowBorderClass: 'overflow-hidden',
  },
  l: {
    rowHeight: 108,
    gap: 1,
    padY: 0,
    padX: 0,
    rowHeightClass: 'h-[108px]',
    thumbSizeClass: 'w-[108px] h-[108px]',
    iconSizeClass: 'w-6 h-6',
    titleClass: 'text-[13px]',
    metaClass: 'text-xs',
    containerBgClass: 'bg-[#1D222B]',
    rowBorderClass: 'overflow-hidden',
  },
};

export const QueuePanel: React.FC<QueuePanelProps> = ({
  items,
  selectedId,
  isBusy,
  isScanning = false,
  isConvertingBatch,
  isConvertAndDownloadBusy,
  isConvertInPlaceBusy,
  thumbnailSize,
  copyUnsupportedFiles,
  recompressAvif,
  diskAccessOnDrop,
  hasDiskFolderLinked,
  linkedDiskFolderName,
  hasPendingDiskFolder = false,
  pendingDiskFolderName,
  diskAccessSupported,
  isEmbeddedIframe = false,
  storageSummary,
  isCollapsed,
  onToggleCollapse,
  onSelect,
  onUserScroll,
  onVisibleRangeChange,
  onThumbnailSizeChange,
  onCopyUnsupportedFilesChange,
  onRecompressAvifChange,
  onDiskAccessOnDropChange,
  onGrantPendingDiskAccessClick,
  onDownloadOne,
  onRemoveOne,
  onConvertAll,
  onConvertAndDownloadAll,
  onConvertInPlaceDisk,
  onSaveToFolder,
  onCancelBatch,
  onDownloadAllConverted,
  onAddFilesClick,
  onAddFolderClick,
}) => {
  const listContainerRef = useRef<HTMLDivElement>(null);
  const programmaticScrollRef = useRef(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(640);

  const sizeCfg = THUMB_CONFIG[thumbnailSize];
  const stride = sizeCfg.rowHeight + sizeCfg.gap;

  useEffect(() => {
    const el = listContainerRef.current;
    if (!el || isCollapsed) return;
    const updateSize = () => {
      setViewportHeight(el.clientHeight || 640);
    };
    updateSize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isCollapsed, items.length === 0]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const layoutRef = useRef({
    padY: sizeCfg.padY,
    rowHeight: sizeCfg.rowHeight,
    stride,
  });
  layoutRef.current = {
    padY: sizeCfg.padY,
    rowHeight: sizeCfg.rowHeight,
    stride,
  };

  useEffect(() => {
    if (!selectedId || isCollapsed) return;
    const container = listContainerRef.current;
    if (!container) return;
    const currentItems = itemsRef.current;
    const idx = currentItems.findIndex((it) => it.id === selectedId);
    if (idx < 0) return;

    const { padY, rowHeight, stride: currentStride } = layoutRef.current;
    const itemTop = padY + idx * currentStride;
    const itemBottom = itemTop + rowHeight;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;

    if (itemTop < viewTop) {
      programmaticScrollRef.current = true;
      container.scrollTop = itemTop;
    } else if (itemBottom > viewBottom) {
      programmaticScrollRef.current = true;
      container.scrollTop = Math.max(0, itemBottom - container.clientHeight);
    }
  }, [selectedId, isCollapsed]);

  const { visibleStart, visibleEnd, renderStart, renderEnd, totalListHeight } =
    useMemo(() => {
      const count = items.length;
      if (count === 0) {
        return {
          visibleStart: 0,
          visibleEnd: -1,
          renderStart: 0,
          renderEnd: -1,
          totalListHeight: 0,
        };
      }
      const totalH =
        sizeCfg.padY * 2 + Math.max(0, count * stride - sizeCfg.gap);
      const maxScroll = Math.max(0, totalH - viewportHeight);
      const clampedScroll = Math.min(Math.max(0, scrollTop), maxScroll);
      const vStart = Math.max(
        0,
        Math.floor((clampedScroll - sizeCfg.padY) / stride)
      );
      const vEnd = Math.min(
        count - 1,
        Math.ceil((clampedScroll + viewportHeight - sizeCfg.padY) / stride)
      );
      const overscan = 6;
      return {
        visibleStart: vStart,
        visibleEnd: vEnd,
        renderStart: Math.max(0, vStart - overscan),
        renderEnd: Math.min(count - 1, vEnd + overscan),
        totalListHeight: totalH,
      };
    }, [items.length, scrollTop, viewportHeight, sizeCfg.padY, sizeCfg.gap, stride]);

  useEffect(() => {
    if (isCollapsed || items.length === 0 || visibleEnd < visibleStart) return;
    onVisibleRangeChange?.(visibleStart, visibleEnd);
  }, [isCollapsed, items.length, visibleStart, visibleEnd, onVisibleRangeChange]);

  const convertedItemsCount = useMemo(() => {
    let count = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if ((it.status === 'converted' || it.status === 'warning') && it.convertedBlob) {
        count++;
      }
    }
    return count;
  }, [items]);

  const actualSaved = storageSummary.actualNetDeltaBytes >= 0;
  const estSaved = storageSummary.estimatedNetDeltaBytes >= 0;

  if (isCollapsed) {
    return (
      <aside className="w-10 shrink-0 border-r border-[#262C36] bg-[#13161C] flex flex-col items-center py-2.5 gap-3 select-none">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="p-1.5 rounded-md text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E242E] transition-colors cursor-pointer"
          title="Expand Queue panel"
          aria-label="Expand Queue panel"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="flex-1 w-full flex flex-col items-center justify-center gap-3 text-[#8E97A4] hover:text-[#E6EAF0] transition-colors cursor-pointer"
          title="Expand Queue panel"
        >
          <span className="[writing-mode:vertical-rl] rotate-180 text-[11px] font-medium tracking-wide uppercase">
            Queue ({items.length})
          </span>
        </button>
      </aside>
    );
  }

  return (
    <aside className="w-[400px] xl:w-[430px] min-w-0 shrink-0 border-r border-[#262C36] bg-[#13161C] flex flex-col min-h-0 overflow-hidden relative">
      {/* Panel Title & Minimize Header */}
      <div className="px-4 py-3 border-b border-[#262C36] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="font-display text-sm font-semibold text-[#E6EAF0] truncate">
            Queue
          </h2>
          <span className="text-[11px] font-mono text-[#8E97A4]">
            ({items.length})
          </span>
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="p-1 rounded-md text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E242E] transition-colors cursor-pointer"
          title="Minimize Queue panel"
          aria-label="Minimize Queue panel"
        >
          <PanelLeftClose className="w-4 h-4" />
        </button>
      </div>

      {/* Dropzone Header */}
      <div className="p-3 border-b border-[#262C36] shrink-0 space-y-2">
        <div className="rounded-lg border border-dashed border-[#2E3542] bg-[#0F1217] px-3.5 py-2.5 space-y-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <Upload className="w-4 h-4 text-[#4A9EFF] shrink-0" />
            <div className="min-w-0">
              <p className="text-xs font-medium text-[#E6EAF0] truncate">
                Drop images or folders anywhere
              </p>
              <p className="text-[11px] text-[#8E97A4] truncate">
                Input: PNG, JPEG, WebP, AVIF → Output: AVIF
              </p>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              disabled={isBusy}
              onClick={onAddFilesClick}
              className="px-2 py-1 text-[11px] font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2C3340] rounded transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50"
            >
              Add Files
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={onAddFolderClick}
              className="px-2 py-1 text-[11px] font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2C3340] rounded transition-colors whitespace-nowrap cursor-pointer inline-flex items-center justify-center gap-1 disabled:opacity-50"
            >
              <FolderOpen className="w-3 h-3 shrink-0" />
              Add Folder
            </button>
            <label
              className={`px-1.5 py-1 text-[11px] font-medium border rounded transition-colors whitespace-nowrap inline-flex items-center justify-center gap-1.5 select-none ${
                isBusy || !diskAccessSupported
                  ? 'opacity-50 cursor-not-allowed text-[#8E97A4] bg-[#141820] border-[#262C36]'
                  : diskAccessOnDrop
                    ? 'text-[#93C5FD] bg-[#1B283A] hover:bg-[#22344C] border-[#4A9EFF]/50 cursor-pointer'
                    : 'text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border-[#2C3340] cursor-pointer'
              }`}
              title={
                diskAccessSupported
                  ? 'When enabled, dragging and dropping a folder asks the browser for Read/Write access to that dropped folder so Convert in Place (_converted) works directly'
                  : 'Requires a Chromium desktop browser (Chrome / Edge) with File System Access API'
              }
            >
              <input
                type="checkbox"
                checked={diskAccessOnDrop && diskAccessSupported}
                disabled={isBusy || !diskAccessSupported}
                onChange={(e) => onDiskAccessOnDropChange(e.target.checked)}
                className="sr-only"
              />
              <span
                aria-hidden="true"
                className={`relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full transition-colors ${
                  diskAccessOnDrop && diskAccessSupported
                    ? 'bg-[#4A9EFF]'
                    : 'bg-[#2C3340]'
                }`}
              >
                <span
                  className={`inline-block h-2.5 w-2.5 transform rounded-full bg-[#0F1217] transition-transform ${
                    diskAccessOnDrop && diskAccessSupported
                      ? 'translate-x-3'
                      : 'translate-x-0.5'
                  }`}
                />
              </span>
              <span>Disk access</span>
            </label>
          </div>
        </div>

        {hasDiskFolderLinked && (
          <div className="px-2.5 py-1.5 rounded border border-[#4A9EFF]/35 bg-[#121C29] flex items-center justify-between gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 text-[#93C5FD] min-w-0 truncate">
              <FolderSync className="w-3.5 h-3.5 shrink-0 text-[#4A9EFF]" />
              <span className="truncate font-mono">
                {linkedDiskFolderName || 'Linked Folder'}
              </span>
            </span>
            <span className="text-[10px] font-mono text-[#8E97A4] shrink-0">
              Originals → _converted/
            </span>
          </div>
        )}

        {!hasDiskFolderLinked && diskAccessOnDrop && hasPendingDiskFolder && (
          <div className="px-2.5 py-1.5 rounded border border-[#F59E0B]/40 bg-[#1B1812] flex items-center justify-between gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 text-[#FDE68A] min-w-0 truncate">
              <FolderSync className="w-3.5 h-3.5 shrink-0 text-[#F59E0B]" />
              <span className="truncate font-mono">
                {pendingDiskFolderName || 'Dropped Folder'}
              </span>
            </span>
            {isEmbeddedIframe ? (
              <a
                href={typeof window !== 'undefined' ? window.location.href : '#'}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2 py-0.5 text-[10px] font-semibold text-[#E6EAF0] bg-[#262B35] hover:bg-[#313846] border border-[#3B4354] rounded transition-colors shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
              >
                <ExternalLink className="w-3 h-3 text-[#4A9EFF]" />
                Open in New Tab
              </a>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                onClick={onGrantPendingDiskAccessClick}
                className="px-2 py-0.5 text-[10px] font-semibold text-[#0C0E12] bg-[#10B981] hover:bg-[#34D399] rounded transition-colors shrink-0 cursor-pointer disabled:opacity-50"
              >
                Grant Access
              </button>
            )}
          </div>
        )}

        {!hasDiskFolderLinked &&
          !hasPendingDiskFolder &&
          diskAccessOnDrop &&
          diskAccessSupported &&
          isEmbeddedIframe && (
            <div className="px-2.5 py-1.5 rounded border border-[#F59E0B]/35 bg-[#1B1812] flex items-center justify-between gap-2 text-[11px]">
              <span className="text-[#FDE68A] truncate">
                Preview iframe blocks folder write access
              </span>
              <a
                href={typeof window !== 'undefined' ? window.location.href : '#'}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2 py-0.5 text-[10px] font-semibold text-[#E6EAF0] bg-[#262B35] hover:bg-[#313846] border border-[#3B4354] rounded transition-colors shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
              >
                <ExternalLink className="w-3 h-3 text-[#4A9EFF]" />
                Open in New Tab
              </a>
            </div>
          )}
      </div>

      {/* Top List Toolbar: Thumbnail Size S / M / L & Ingest Toggles */}
      <div className="px-3.5 py-1.5 border-b border-[#222832] bg-[#11151B] flex items-center justify-between gap-2 shrink-0">
        <span className="text-[11px] font-medium text-[#8E97A4] font-mono">
          {items.length} {items.length === 1 ? 'item' : 'items'}
        </span>
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-[#6B7482]">Thumbnails</span>
          <div className="flex items-center bg-[#0B0D11] border border-[#242A33] rounded p-0.5">
            {(['s', 'm', 'l'] as ThumbnailSize[]).map((sz) => (
              <button
                key={sz}
                type="button"
                onClick={() => onThumbnailSizeChange(sz)}
                className={`px-2 py-0.5 text-[11px] font-mono font-semibold uppercase rounded transition-colors cursor-pointer ${
                  thumbnailSize === sz
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
                title={`Thumbnail size ${sz.toUpperCase()}`}
              >
                {sz.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="px-3.5 py-1.5 border-b border-[#222832] bg-[#0F1319] shrink-0 space-y-1.5">
        {(() => {
          const isDiskAccessActive = diskAccessOnDrop && diskAccessSupported;
          const isCopyUnsupportedDisabled = isBusy || isDiskAccessActive;
          return (
            <label
              className={`flex items-center justify-between gap-2 w-full select-none ${
                isCopyUnsupportedDisabled
                  ? 'opacity-50 cursor-not-allowed'
                  : 'cursor-pointer'
              }`}
              title={
                isDiskAccessActive
                  ? 'Not applicable when Disk access is enabled — non-image files remain untouched on disk'
                  : 'Copy non-image files (excluding .txt files used for metadata enrichment) unchanged into the output, preserving folder structure'
              }
            >
              <span className="text-[11px] font-medium text-[#C8D0DC]">
                Copy unsupported files
              </span>
              <input
                type="checkbox"
                checked={isDiskAccessActive ? false : copyUnsupportedFiles}
                disabled={isCopyUnsupportedDisabled}
                onChange={(e) => onCopyUnsupportedFilesChange(e.target.checked)}
                className="w-3.5 h-3.5 accent-[#4A9EFF] rounded cursor-pointer disabled:cursor-not-allowed"
              />
            </label>
          );
        })()}

        <label
          className={`flex items-center justify-between gap-2 w-full select-none ${
            isBusy ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
          }`}
          title="When disabled (default), existing .avif files are treated as unsupported in ZIP mode and skipped when writing directly to dropped folders"
        >
          <span className="text-[11px] font-medium text-[#C8D0DC]">
            Recompress AVIF
          </span>
          <input
            type="checkbox"
            checked={recompressAvif}
            disabled={isBusy}
            onChange={(e) => onRecompressAvifChange(e.target.checked)}
            className="w-3.5 h-3.5 accent-[#4A9EFF] rounded cursor-pointer disabled:cursor-not-allowed"
          />
        </label>
      </div>

      {/* Table Header */}
      <div className="grid grid-cols-[minmax(0,1fr)_64px_64px] items-center px-3.5 py-2 border-b border-[#262C36] bg-[#101318] text-[11px] font-medium text-[#8E97A4] shrink-0">
        <span>Name</span>
        <span className="text-center">Converted</span>
        <span className="text-right">Download</span>
      </div>

      {/* Queue List (Virtualized) */}
      <div
        ref={listContainerRef}
        data-audit-queue-list="true"
        onScroll={(e) => {
          setScrollTop(e.currentTarget.scrollTop);
          if (programmaticScrollRef.current) {
            programmaticScrollRef.current = false;
            return;
          }
          onUserScroll?.();
        }}
        className="flex-1 overflow-y-auto min-h-0"
      >
        {items.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center px-6 py-10 text-center">
            <Upload className="w-8 h-8 text-[#363E4D] mb-3" />
            <p className="text-sm font-medium text-[#E6EAF0] mb-1">
              Queue is empty
            </p>
            <p className="text-xs text-[#8E97A4] max-w-[250px] leading-relaxed">
              Drag and drop ComfyUI renders or entire output folders anywhere on the window. Full workflow and prompt metadata will be preserved.
            </p>
          </div>
        ) : (
          <div
            className={`relative w-full ${sizeCfg.containerBgClass}`}
            style={{ height: `${totalListHeight}px` }}
          >
            {items.slice(renderStart, renderEnd + 1).map((item, offset) => {
              const index = renderStart + offset;
              const topPx = sizeCfg.padY + index * stride;
              const isSelected = item.id === selectedId;
              const isPassthrough = item.itemKind === 'passthrough';
              const isDone =
                item.status === 'converted' || item.status === 'warning';
              const hasFolder = item.relativePath.includes('/');
              const folderPrefix = hasFolder
                ? item.relativePath.slice(0, item.relativePath.lastIndexOf('/'))
                : '';

              let deltaText = '';
              if (!isPassthrough && item.convertedSize !== undefined) {
                const diffPct =
                  item.sourceSize > 0
                    ? Math.round(
                        ((item.convertedSize - item.sourceSize) / item.sourceSize) * 100
                      )
                    : 0;
                deltaText = `${formatBytes(item.convertedSize)} (${diffPct > 0 ? '+' : ''}${diffPct}%)`;
              }

              return (
                <div
                  key={item.id}
                  data-audit-queue-row={item.id}
                  onClick={() => onSelect(item.id)}
                  style={{
                    position: 'absolute',
                    top: `${topPx}px`,
                    left: `${sizeCfg.padX}px`,
                    right: `${sizeCfg.padX}px`,
                  }}
                  className={`group grid grid-cols-[minmax(0,1fr)_64px_64px] items-stretch pr-2.5 cursor-pointer transition-colors ${sizeCfg.rowHeightClass} ${sizeCfg.rowBorderClass} ${
                    isSelected
                      ? 'bg-[#1B2432] ring-1 ring-inset ring-[#4A9EFF]/50'
                      : 'bg-[#141820] hover:bg-[#181D26]'
                  }`}
                >
                  {/* Full-Height Thumbnail + Name Column */}
                  <div className="min-w-0 h-full min-h-0 pr-2 flex items-center gap-3">
                    <div
                      className={`${sizeCfg.thumbSizeClass} relative shrink-0 bg-[#0B0D11] border-r border-[#242A33] overflow-hidden flex items-center justify-center`}
                    >
                      {isPassthrough ? (
                        <div className="flex flex-col items-center justify-center gap-0.5 text-[#8E97A4]">
                          <FileIcon className={`${sizeCfg.iconSizeClass} text-[#60A5FA]`} />
                          {thumbnailSize !== 's' && (
                            <span className="text-[9px] font-mono uppercase text-[#6B7482] max-w-[60px] truncate">
                              {(item.name.includes('.')
                                ? item.name.slice(item.name.lastIndexOf('.') + 1)
                                : 'FILE'
                              ).slice(0, 5)}
                            </span>
                          )}
                        </div>
                      ) : item.thumbnailUrl ? (
                        <img
                          src={item.thumbnailUrl}
                          alt={item.name}
                          decoding="async"
                          referrerPolicy="no-referrer"
                          className="absolute inset-0 w-full h-full object-cover object-center block"
                        />
                      ) : (
                        <ImageIcon className={`${sizeCfg.iconSizeClass} text-[#2B3342]`} />
                      )}
                    </div>

                    <div className="min-w-0 flex-1 flex flex-col justify-center py-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`${sizeCfg.titleClass} font-medium truncate leading-tight ${
                            isSelected ? 'text-white' : 'text-[#E6EAF0]'
                          }`}
                          title={item.relativePath}
                        >
                          {item.name}
                        </span>
                      </div>
                      <div
                        className={`flex items-center gap-1.5 ${sizeCfg.metaClass} text-[#8E97A4] font-mono truncate mt-0.5`}
                      >
                        <span>{formatBytes(item.sourceSize)}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {isPassthrough
                            ? isDone
                              ? 'Copied (unchanged)'
                              : 'Copy unchanged'
                            : item.metadata.hasWorkflow
                              ? 'Workflow'
                              : item.metadata.hasPrompt
                                ? 'Prompt'
                                : item.metadata.parameters
                                  ? 'A1111'
                                  : Object.keys(item.metadata.extraTextChunks).length > 0
                                    ? 'Extra meta'
                                    : 'No metadata'}
                        </span>
                        {deltaText ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span
                              className={
                                (item.convertedSize ?? 0) <= item.sourceSize
                                  ? 'text-[#22C55E]'
                                  : 'text-[#F59E0B]'
                              }
                            >
                              {deltaText}
                            </span>
                          </>
                        ) : null}
                        {!isPassthrough && item.qualityMetrics ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-[#93C5FD] tabular-nums">
                              SSIM {item.qualityMetrics.ssim.toFixed(3)}
                            </span>
                          </>
                        ) : null}
                      </div>
                      {hasFolder && thumbnailSize !== 's' && (
                        <div
                          className="text-[11px] text-[#6B7482] truncate mt-0.5"
                          title={folderPrefix}
                        >
                          {folderPrefix}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Converted Column (checkmark if yes) */}
                  <div className="flex items-center justify-center">
                    {item.status === 'converting' && (
                      <Loader2 className="w-4 h-4 text-[#4A9EFF] animate-spin" />
                    )}
                    {item.status === 'queued' && (
                      <span className="text-[11px] font-mono text-[#8E97A4]">
                        Queued
                      </span>
                    )}
                    {item.status === 'converted' && (
                      <span
                        className="inline-flex items-center justify-center w-6 h-6 rounded-md bg-[#22C55E]/15 text-[#22C55E]"
                        title={
                          item.diskExportState === 'moved_and_written'
                            ? `Original moved to ${item.diskConvertedBackupPath || '_converted'} · Saved ${item.diskOutputPath || 'on disk'}`
                            : isPassthrough
                              ? 'Copied byte-for-byte unchanged'
                              : 'Converted · Metadata & dates verified 1:1'
                        }
                      >
                        <Check className="w-4 h-4 stroke-[2.5]" />
                      </span>
                    )}
                    {item.status === 'warning' && (
                      <span
                        className="inline-flex items-center justify-center w-6 h-6 rounded-md bg-[#F59E0B]/15 text-[#F59E0B]"
                        title={item.statusMessage || 'Converted with warning'}
                      >
                        <AlertTriangle className="w-3.5 h-3.5" />
                      </span>
                    )}
                    {item.status === 'error' && (
                      <span
                        className="text-[11px] font-medium text-[#EF4444]"
                        title={item.statusMessage || 'Conversion error'}
                      >
                        Error
                      </span>
                    )}
                    {item.status === 'idle' && (
                      <span className="text-xs text-[#4A5260]">—</span>
                    )}
                  </div>

                  {/* Download Column */}
                  <div className="flex items-center justify-end gap-1">
                    <button
                      type="button"
                      disabled={item.status === 'converting'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDownloadOne(item);
                      }}
                      className={`p-1.5 rounded-md border transition-colors cursor-pointer disabled:cursor-wait ${
                        isPassthrough || (isDone && item.convertedBlob)
                          ? 'text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#252B36] border-[#2A303C]'
                          : 'text-[#6B7482] bg-[#141820]/60 border-[#262C36]/70 opacity-45 hover:opacity-100 hover:text-[#E6EAF0] hover:bg-[#1E242E] hover:border-[#2A303C]'
                      }`}
                      title={
                        item.status === 'converting'
                          ? 'Converting...'
                          : isPassthrough
                            ? 'Download unchanged file'
                            : isDone && item.convertedBlob
                              ? `Download converted ${item.convertedFormat?.toUpperCase()}`
                              : 'Convert and download'
                      }
                      aria-label={`Download ${item.name}`}
                    >
                      {item.status === 'converting' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[#4A9EFF]" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveOne(item.id);
                      }}
                      className="p-1.5 rounded-md text-[#6B7482] hover:text-[#EF4444] opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity disabled:pointer-events-none cursor-pointer"
                      title="Remove from queue"
                      aria-label={`Remove ${item.name}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Disk Space Counter & Calibrated Forecast (Estimate) */}
      <div className="border-t border-[#262C36] bg-[#101318] px-3.5 py-2.5 shrink-0 space-y-2">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-[#8E97A4]">
            {storageSummary.convertedCount > 0
              ? actualSaved
                ? 'Total Disk Saved'
                : 'Added Disk Space'
              : 'Total Disk Saved'}
          </span>
          {storageSummary.convertedCount > 0 ? (
            <span
              className={`font-mono font-medium ${
                actualSaved ? 'text-[#22C55E]' : 'text-[#F59E0B]'
              }`}
            >
              {actualSaved
                ? `-${formatBytes(storageSummary.actualNetDeltaBytes)}`
                : `+${formatBytes(Math.abs(storageSummary.actualNetDeltaBytes))}`}
              {' · '}
              {actualSaved ? '-' : '+'}
              {Math.abs(storageSummary.actualDeltaPercent).toFixed(1)}%
            </span>
          ) : (
            <span className="font-mono text-[#6B7482]">0 B · 0.0%</span>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px] pt-1.5 border-t border-[#1C212A]">
          <span className="text-[#8E97A4] truncate">
            {items.length > 0
              ? `Projected (${storageSummary.sampleFormat.toUpperCase()} · Estimate)`
              : `Sample Forecast (${storageSummary.sampleFormat.toUpperCase()} · Estimate)`}
          </span>
          <span
            className={`font-mono shrink-0 ${
              storageSummary.isEstimating
                ? 'text-[#6B7482]'
                : estSaved
                  ? 'text-[#93C5FD]'
                  : 'text-[#FBBF24]'
            }`}
            title="Estimated from an internal procedural studio sample encoded with your current compression settings"
          >
            {storageSummary.isEstimating
              ? 'Estimating...'
              : `${
                  estSaved
                    ? `-${formatBytes(storageSummary.estimatedNetDeltaBytes)}`
                    : `+${formatBytes(Math.abs(storageSummary.estimatedNetDeltaBytes))}`
                } (${estSaved ? '-' : '+'}${Math.abs(
                  storageSummary.estimatedDeltaPercent
                ).toFixed(0)}% est.)`}
          </span>
        </div>
      </div>

      {/* Bottom Sticky Actions */}
      <div className="p-3 border-t border-[#262C36] bg-[#13161C] flex flex-col gap-2 shrink-0">
        {(hasDiskFolderLinked || (diskAccessOnDrop && hasPendingDiskFolder)) && (
          isConvertingBatch ? (
            <button
              type="button"
              onClick={onCancelBatch}
              className="w-full py-2 px-3 rounded-md bg-[#EF4444]/15 hover:bg-[#EF4444]/25 border border-[#EF4444]/50 text-[#FCA5A5] font-semibold text-xs transition-colors whitespace-nowrap flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              Stop Disk Conversion
            </button>
          ) : (
            <button
              type="button"
              disabled={items.length === 0 || (isConvertInPlaceBusy ?? isBusy)}
              onClick={onConvertInPlaceDisk}
              className="w-full py-2 px-3 rounded-md bg-[#4A9EFF] hover:bg-[#3B8EEF] disabled:bg-[#232A36] disabled:text-[#6B7482] text-[#0B0E14] font-semibold text-xs transition-colors whitespace-nowrap flex items-center justify-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
              title={
                isScanning
                  ? 'Start converting loaded images on disk now and process remaining incoming files as they finish loading'
                  : 'Move each verified original to <folder>/_converted/ and save converted output directly in its original location'
              }
            >
              <FolderSync className="w-3.5 h-3.5 shrink-0" />
              {isScanning && items.length > 0 && !(isConvertInPlaceBusy ?? isBusy)
                ? 'Convert in Place...'
                : 'Convert in Place (_converted)'}
            </button>
          )
        )}

        <div className="flex items-center gap-2">
          {isConvertingBatch &&
          !(hasDiskFolderLinked || (diskAccessOnDrop && hasPendingDiskFolder)) ? (
            <button
              type="button"
              onClick={onCancelBatch}
              className="flex-1 py-2 px-3 rounded-md bg-[#EF4444]/15 hover:bg-[#EF4444]/25 border border-[#EF4444]/50 text-[#FCA5A5] font-semibold text-xs transition-colors whitespace-nowrap flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              Stop Conversion
            </button>
          ) : (
            <button
              type="button"
              disabled={items.length === 0 || isBusy}
              onClick={onConvertAll}
              className={`flex-1 py-2 px-3 rounded-md font-semibold text-xs transition-colors whitespace-nowrap flex items-center justify-center gap-1.5 cursor-pointer disabled:cursor-not-allowed ${
                hasDiskFolderLinked || (diskAccessOnDrop && hasPendingDiskFolder)
                  ? 'bg-[#1D232D] hover:bg-[#262E3B] disabled:opacity-45 border border-[#2F3746] text-[#E6EAF0]'
                  : 'bg-[#4A9EFF] hover:bg-[#3B8EEF] disabled:bg-[#232A36] disabled:text-[#6B7482] text-[#0B0E14]'
              }`}
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              Convert All
            </button>
          )}
          <button
            type="button"
            disabled={convertedItemsCount === 0 || isBusy}
            onClick={onDownloadAllConverted}
            className="flex-1 py-2 px-3 rounded-md bg-[#1D232D] hover:bg-[#262E3B] disabled:opacity-45 border border-[#2F3746] text-[#E6EAF0] font-medium text-xs transition-colors whitespace-nowrap flex items-center justify-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
          >
            <Archive className="w-3.5 h-3.5 text-[#4A9EFF]" />
            Download ZIP
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={
              items.length === 0 || (isConvertAndDownloadBusy ?? isBusy)
            }
            onClick={onConvertAndDownloadAll}
            className="py-2 px-2.5 rounded-md bg-[#1B283A] hover:bg-[#22344C] disabled:bg-[#191E27] disabled:opacity-45 border border-[#4A9EFF]/40 disabled:border-[#262C36] text-[#E6EAF0] font-semibold text-xs transition-colors whitespace-nowrap flex items-center justify-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
            title={
              isScanning
                ? 'Start converting loaded images now and wait until all remaining incoming files finish loading before finalizing the ZIP'
                : 'Convert any missing or outdated images and stream all outputs directly into a fast STORE ZIP archive'
            }
          >
            <Archive className="w-3.5 h-3.5 text-[#4A9EFF] shrink-0" />
            {isScanning && items.length > 0 && !(isConvertAndDownloadBusy ?? isBusy)
              ? 'Convert & ZIP...'
              : 'Convert & ZIP'}
          </button>
          <button
            type="button"
            disabled={items.length === 0 || isBusy}
            onClick={onSaveToFolder}
            className="py-2 px-2.5 rounded-md bg-[#1A1E26] hover:bg-[#242A35] disabled:bg-[#191E27] disabled:opacity-45 border border-[#2F3746] disabled:border-[#262C36] text-[#E6EAF0] font-semibold text-xs transition-colors whitespace-nowrap flex items-center justify-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
            title="Convert and write files directly into a chosen output folder (no ZIP)"
          >
            <FolderOutput className="w-3.5 h-3.5 text-[#4A9EFF] shrink-0" />
            Save to Folder
          </button>
        </div>
      </div>
    </aside>
  );
};
