import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, FolderPlus, ShieldCheck, Upload, X } from 'lucide-react';
import { AuditOverlay } from './components/AuditOverlay';
import { CacheModal } from './components/CacheModal';
import { CreditsModal } from './components/CreditsModal';
import { MetadataModal } from './components/MetadataModal';
import { QueuePanel } from './components/QueuePanel';
import {
  ReportModal,
  type ConversionSummaryStats,
  type NoticeReportState,
} from './components/ReportModal';
import { SettingsPanel } from './components/SettingsPanel';
import { SideBySideComparator } from './components/SideBySideComparator';
import { TopBar } from './components/TopBar';
import {
  CACHE_TTL_MS,
  clearQueueWorkingBuffers,
  collectBrowserCacheAudit,
  isCacheExpired,
  loadCacheMetadata,
  purgeExpiredCacheIfNeeded,
  purgeTransientBrowserOriginStores,
  saveCacheMetadata,
  type BrowserCacheAudit,
} from './lib/cacheManager';
import {
  addSidecarRecordToIndex,
  captureDataTransferSnapshot,
  type CapturedDataTransferSnapshot,
  createPathLengthCollector,
  createSidecarIndex,
  type DiscoveredFile,
  type DiskScanError,
  ensureDirectoryPermission,
  exportBlobToFolderTree,
  extractDropDirectoryHandles,
  finalizePathLengthCheck,
  findSidecarsFromIndex,
  formatDiskAccessError,
  getParentDirectory,
  isAvifFile,
  isFileSystemAccessAvailable,
  isUnderConvertedDirectory,
  normalizeRelativePath,
  parseSidecarRecord,
  type PathLengthCollector,
  type PathLengthSummary,
  pickDirectoryHandle,
  queryDirectoryPermissionState,
  readDiskBackupAndOutputFiles,
  recordPathForLimitCheck,
  replaceExtension,
  scanCapturedDataTransfer,
  type ScanDiagnostics,
  scanDiskDirectoryRW,
  scanFileListWithSidecars,
  type SidecarIndex,
  type SidecarTextRecord,
  writeConvertedItemInPlace,
} from './lib/fileScanner';
import { mergeSidecarMetadata } from './lib/comfyMetadata';
import {
  abortBatchConversions,
  BatchCancelledError,
  cancelThumbnailsForIds,
  clearIdleWorkerCaches,
  convertImageInWorker,
  createZipStreamSession,
  detectComputeCapabilitiesInWorker,
  enqueueThumbnailInWorker,
  inspectImageInWorker,
  notifyUserInteraction,
  setBatchConversionPriority,
  type ZipStreamSession,
} from './lib/workerPool';
import {
  clearAllSettingsStorage,
  DEFAULT_SETTINGS,
  getSettingsSignature,
  loadSettings,
  resolveConcurrencyLimits,
  saveSettings,
} from './lib/settingsStorage';
import {
  clearEstimatorCache,
  computeStorageSummary,
  measureSampleBytesPerPixel,
} from './lib/storageEstimator';
import {
  ProgressiveEtaEstimator,
  recordMeasuredThroughput,
} from './lib/etaEstimator';
import {
  auditAddDiskWriteDuration,
  auditBeginBatch,
  auditFinishBatch,
  auditRecordFirstBatchOutput,
  auditRecordScanDuration,
  auditRecordSidecarReconcileDuration,
  auditRecordStateFlush,
  auditRecordThumbnailQueued,
  auditRecordThumbnailReady,
  auditSetQueueCount,
  isPerfAuditEnabled,
} from './lib/perfAudit';
import type {
  CompressionSettings,
  ComputeCapabilities,
  DiskDirHandleRW,
  ImageQueueItem,
  OperationState,
  ReportListItem,
  TargetFormat,
} from './types/converter';

const EAGER_THUMBNAIL_LIMIT = 100;

const IDLE_OPERATION: OperationState = {
  active: false,
  kind: 'idle',
  label: 'Ready',
  completed: 0,
  total: 0,
  currentFileName: '',
};

function revokeItemObjectUrls(item: ImageQueueItem): void {
  if (item.sourceUrl) URL.revokeObjectURL(item.sourceUrl);
  if (item.thumbnailUrl) URL.revokeObjectURL(item.thumbnailUrl);
  if (item.convertedUrl) URL.revokeObjectURL(item.convertedUrl);
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function isEmbeddedInIframe(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

interface DropNotice {
  title: string;
  message: string;
  details?: string;
  showAddFolderButton?: boolean;
  showOpenNewTabLink?: boolean;
  showGrantDiskAccessButton?: boolean;
  showPathReportButton?: boolean;
}

function isScanErrorPathTooLong(detail: string): boolean {
  const lower = detail.toLowerCase();
  return (
    lower.includes('notfounderror') ||
    lower.includes('max_path') ||
    lower.includes('enametoolong') ||
    lower.includes('path too long')
  );
}

function buildPathLengthReport(
  summary: PathLengthSummary,
  options: { diskAccessMode: boolean }
): NoticeReportState | null {
  if (summary.flaggedCount === 0) return null;

  const isCritical =
    summary.unreadableCount > 0 || summary.exceedsOutputEvenAtRootCount > 0;
  const count = summary.flaggedCount;
  const noun = count === 1 ? 'File' : 'Files';

  const title =
    summary.unreadableCount > 0
      ? `Path Length Limit Exceeded (${count} ${noun})`
      : summary.exceedsOutputEvenAtRootCount > 0 ||
          summary.exceedsBackupEvenAtRootCount > 0
        ? `Paths Exceed Windows 259-Char Limit (${count} ${noun})`
        : `Long Paths Near Windows Limit (${count} ${noun})`;

  const subtitleParts: string[] = [
    `Longest relative path: ${summary.maxRelativeLength} chars (Windows MAX_PATH is 259 chars; _converted/ adds +11 and Chrome .crswap adds +7).`,
  ];

  if (summary.unreadableCount > 0) {
    subtitleParts.push(
      `${summary.unreadableCount} file(s) could not be read by the browser because the full path exceeded 259 chars.`
    );
  }

  subtitleParts.push(
    options.diskAccessMode
      ? 'Original backup filenames inside _converted/ will be automatically shortened (full original names are saved in _converted/_backup_names.txt). Output .avif filenames stay unchanged so matching sidecars remain linked.'
      : 'If you later use Disk Access (in-place _converted/ backups), backup filenames inside _converted/ will be automatically shortened (mapped in _converted/_backup_names.txt). Output .avif filenames stay unchanged.'
  );

  if (summary.exceedsOutputEvenAtRootCount > 0) {
    subtitleParts.push(
      `${summary.exceedsOutputEvenAtRootCount} output .avif file(s) exceed 259 chars (incl. .crswap) even from a drive root — shorten their filenames/subfolders or enable Windows LongPathsEnabled.`
    );
  } else if (summary.minParentBudgetForOutput <= 20) {
    const safeBudget = Math.max(0, summary.minParentBudgetForOutput);
    subtitleParts.push(
      `Keep parent folders before this root folder to <= ${safeBudget} char(s) (e.g. V:\\) so .avif writes succeed.`
    );
  }

  const items: ReportListItem[] = summary.examples.map((ex) => {
    const parts: string[] = [];
    if (ex.unreadableDuringScan) {
      parts.push('Unreadable during scan (MAX_PATH)');
    } else if (ex.exceedsOutputEvenAtRoot) {
      parts.push('Output .avif + .crswap exceeds 259 even at drive root');
    } else if (ex.exceedsBackupEvenAtRoot) {
      parts.push('Full _converted/ backup + .crswap exceeds 259 even at drive root');
    } else {
      parts.push(
        `Max parent prefix: ${Math.max(0, ex.maxParentCharsForBackup)} chars for full backup (${Math.max(0, ex.maxParentCharsForOutput)} chars for .avif)`
      );
    }

    parts.push(`Path ${ex.origLen} chars`);
    if (ex.shortenedBackupFileName && ex.shortenedBackupLen !== null) {
      parts.push(
        `_converted/ backup: ${ex.backupLen} → ${ex.shortenedBackupLen} chars (filename ${ex.originalFileName.length} → ${ex.shortenedBackupFileName.length} chars)`
      );
    } else {
      parts.push(
        `Backup filename cannot be shortened further (deep subfolder path)`
      );
    }

    return {
      path: ex.relativePath,
      size: ex.size,
      detail: parts.join(' · '),
      renameFrom: ex.shortenedBackupFileName ? ex.originalFileName : undefined,
      renameTo: ex.shortenedBackupFileName ?? undefined,
    };
  });

  const shown = summary.examples.length;
  const footerText =
    count > shown
      ? `Showing first ${shown} of ${count} affected ${noun.toLowerCase()}`
      : `${count} affected ${noun.toLowerCase()}`;

  return {
    variant: isCritical ? 'verification-error' : 'skipped',
    title,
    subtitle: subtitleParts.join(' '),
    items,
    footerText,
  };
}

function buildEmptyDropNotice(
  diag: ScanDiagnostics,
  ingestReadErrors: string[] = []
): DropNotice {
  const errors = [
    ...diag.entryReadErrors,
    ...diag.handleErrors,
    ...diag.fileReadErrors,
    ...ingestReadErrors,
  ].slice(0, 4);

  const dirList =
    diag.directoryNames.length > 0
      ? diag.directoryNames.slice(0, 3).join(', ') +
        (diag.directoryNames.length > 3 ? ` (+${diag.directoryNames.length - 3})` : '')
      : '';

  const detailsParts: string[] = [];
  if (errors.length > 0) {
    detailsParts.push(`errors=[${errors.join(' | ')}]`);
  }
  detailsParts.push(
    `entryDirs=${diag.entryDirectoryCount}(${diag.entryFilesFound}f)`,
    `handleDirs=${diag.handleDirectoryCount}(${diag.handleFilesFound}f)`,
    `items=${diag.itemCount}`,
    `files=${diag.filesLength}`,
    `zeroByte=${diag.zeroByteFiles}`,
    `other=${diag.unsupportedFiles}`,
    `types=[${diag.types.join(',') || 'none'}]`
  );
  const details = detailsParts.join(' · ');

  const looksLikeFolderDrop =
    diag.directoryNames.length > 0 ||
    diag.entryDirectoryCount > 0 ||
    diag.handleDirectoryCount > 0 ||
    (diag.zeroByteFiles > 0 && diag.unsupportedFiles === 0);

  const embedded = isEmbeddedInIframe();
  const hasNotFound = errors.some((err) => err.includes('NotFoundError'));
  const hasLongFilenames = errors.some((err) => err.length >= 120);

  if (looksLikeFolderDrop) {
    const folderLabel = dirList ? ` "${dirList}"` : '';
    if (hasNotFound && hasLongFilenames) {
      return {
        title: `Cannot read long filenames inside folder${folderLabel} (Windows 260-char path limit)`,
        message:
          'Chrome threw NotFoundError opening files inside this folder because "folder path + filename" exceeds Windows\' 260-character MAX_PATH limit. Move the folder to a shorter path (e.g. V:\\tmp\\) or drag the image files directly into the window instead of the folder.',
        details,
        showAddFolderButton: true,
        showOpenNewTabLink: embedded,
      };
    }
    if (errors.length > 0) {
      return {
        title: `Could not read dropped folder${folderLabel}`,
        message: embedded
          ? 'The browser blocked or failed to read files inside this folder. Try Add Folder, Open in New Tab, or drag the files directly (note: Windows paths >260 chars also fail in Chrome).'
          : 'The browser failed to read files inside this folder. If paths exceed 260 characters on Windows, move the folder closer to the drive root or drag the files directly.',
        details,
        showAddFolderButton: true,
        showOpenNewTabLink: embedded,
      };
    }
    return {
      title: `Browser returned 0 readable files for folder${folderLabel}`,
      message: embedded
        ? 'Chrome returned an empty directory inside the embedded preview iframe. Use Add Folder here, or click Open in New Tab to drag folders directly.'
        : 'Chromium returned 0 entries for the dropped folder (common on virtual/mapped drives like V:\\). Click Add Folder to load it via the system folder picker.',
      details,
      showAddFolderButton: true,
      showOpenNewTabLink: embedded,
    };
  }

  if (diag.unsupportedFiles > 0) {
    return {
      title: 'No supported images found',
      message: `Skipped ${diag.unsupportedFiles} non-image file(s). Supported formats: PNG, JPEG, WebP, and AVIF.`,
      details,
      showAddFolderButton: false,
    };
  }

  return {
    title: 'Nothing imported from drop',
    message:
      'The browser did not expose readable image files from this drag-and-drop operation. Try dragging the files directly or use Add Folder / Add Files.',
    details,
    showAddFolderButton: true,
    showOpenNewTabLink: embedded,
  };
}

function getDiscoveredKey(d: DiscoveredFile): string {
  const norm = normalizeRelativePath(d.relativePath) || d.file.name;
  return `${norm.toLowerCase()}|${d.file.size}|${d.file.lastModified}`;
}

function getDiscoveredFallbackKey(d: DiscoveredFile): string {
  const norm = normalizeRelativePath(d.relativePath) || d.file.name;
  return `${norm.toLowerCase()}|${d.file.size}`;
}

function getQueueItemKey(item: ImageQueueItem): string {
  const norm = normalizeRelativePath(item.relativePath) || item.name;
  return `${norm.toLowerCase()}|${item.sourceSize}|${item.sourceFile.lastModified}`;
}

function getQueueItemFallbackKey(item: ImageQueueItem): string {
  const norm = normalizeRelativePath(item.relativePath) || item.name;
  return `${norm.toLowerCase()}|${item.sourceSize}`;
}

function createPassthroughQueueItem(
  file: File,
  relativePath: string
): ImageQueueItem {
  const cleanRel = normalizeRelativePath(relativePath) || file.name;
  return {
    id: `pt-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    itemKind: 'passthrough',
    name: file.name,
    relativePath: cleanRel,
    sourceFile: file,
    sourceUrl: '',
    sourceFormat: 'unknown',
    sourceSize: file.size,
    width: 0,
    height: 0,
    metadata: {
      extraTextChunks: {},
      hasWorkflow: false,
      hasPrompt: false,
      rawContainer: 'Unchanged file',
      totalMetadataBytes: 0,
    },
    status: 'idle',
    metadataVerified: true,
  };
}

function getUnsupportedReasonLabel(fileName: string): string {
  if (fileName.toLowerCase().endsWith('.avif')) {
    return 'AVIF recompression disabled (enable "Recompress AVIF" to re-encode)';
  }
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot).toLowerCase() : '';
  return ext ? `Unsupported format (${ext})` : 'Unsupported file format';
}

export default function App() {
  const [settings, setSettings] = useState<CompressionSettings>(() =>
    loadSettings()
  );
  const [items, setItems] = useState<ImageQueueItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [operation, setOperation] = useState<OperationState>(IDLE_OPERATION);
  const [metadataModalOpen, setMetadataModalOpen] = useState(false);
  const [cacheModalOpen, setCacheModalOpen] = useState(false);
  const [creditsModalOpen, setCreditsModalOpen] = useState(false);
  const [cacheAudit, setCacheAudit] = useState<BrowserCacheAudit | null>(null);
  const [isRefreshingCacheAudit, setIsRefreshingCacheAudit] = useState(false);
  const [cacheActionNote, setCacheActionNote] = useState<string | null>(null);
  const [isGlobalDragging, setIsGlobalDragging] = useState(false);
  const [dropNotice, setDropNotice] = useState<DropNotice | null>(null);
  const [reportModal, setReportModal] = useState<NoticeReportState | null>(null);
  const [pathWarningReport, setPathWarningReport] =
    useState<NoticeReportState | null>(null);
  const [leftPanelCollapsed, setLeftPanelCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('comfy-panel-left-collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('comfy-panel-right-collapsed') === '1';
    } catch {
      return false;
    }
  });

  // Calibrated internal sample estimate & worker GPU capabilities
  const [estimatedBpp, setEstimatedBpp] = useState<number>(0.18);
  const [isEstimating, setIsEstimating] = useState<boolean>(true);
  const [capabilities, setCapabilities] = useState<ComputeCapabilities | null>(
    null
  );

  const [isScanning, setIsScanning] = useState(false);
  const [isBatchZipActive, setIsBatchZipActive] = useState(false);
  const [isBatchDiskActive, setIsBatchDiskActive] = useState(false);
  const [linkedDiskFolderName, setLinkedDiskFolderName] = useState<string | null>(
    null
  );
  const [pendingDiskFolderName, setPendingDiskFolderName] = useState<
    string | null
  >(null);
  const diskAccessSupported = useMemo(() => isFileSystemAccessAvailable(), []);
  const embeddedInIframe = useMemo(() => isEmbeddedInIframe(), []);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const linkedDiskRootHandleRef = useRef<DiskDirHandleRW | null>(null);
  const linkedDiskRootHandlesRef = useRef<
    Array<{ handle: DiskDirHandleRW; initialRelativePath: string }>
  >([]);
  const pendingDiskHandlesRef = useRef<DiskDirHandleRW[]>([]);
  const diskScanIssuesRef = useRef<ReportListItem[]>([]);
  const cancelBatchRef = useRef<boolean>(false);
  const scanAbortRef = useRef<AbortController | null>(null);
  const zipSessionRef = useRef<ZipStreamSession | null>(null);
  const dragDepthRef = useRef<number>(0);
  const pendingDownloadIdsRef = useRef<Set<string>>(new Set());
  const sidecarMapRef = useRef<Map<string, SidecarTextRecord>>(new Map());
  const sidecarIndexRef = useRef<SidecarIndex>(createSidecarIndex());
  const unsupportedRegistryRef = useRef<Map<string, DiscoveredFile>>(new Map());
  const copyUnsupportedRef = useRef<boolean>(settings.copyUnsupportedFiles);
  copyUnsupportedRef.current = settings.copyUnsupportedFiles;
  const recompressAvifRef = useRef<boolean>(settings.recompressAvif);
  recompressAvifRef.current = settings.recompressAvif;
  const diskAccessOnDropRef = useRef<boolean>(settings.diskAccessOnDrop);
  diskAccessOnDropRef.current = settings.diskAccessOnDrop;
  const itemsRef = useRef<ImageQueueItem[]>(items);
  const itemsByIdRef = useRef<Map<string, ImageQueueItem>>(new Map());
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  const requestedThumbnailIdsRef = useRef<Set<string>>(new Set());
  const pendingItemPatchesRef = useRef<Map<string, Partial<ImageQueueItem>>>(
    new Map()
  );
  const flushPatchesTimerRef = useRef<number | null>(null);
  const latestSigRef = useRef<string>(getSettingsSignature(settings));
  latestSigRef.current = getSettingsSignature(settings);
  const isScanningRef = useRef<boolean>(false);
  const isBatchZipActiveRef = useRef<boolean>(false);
  const isBatchDiskActiveRef = useRef<boolean>(false);
  const isOperationActiveRef = useRef<boolean>(false);
  isOperationActiveRef.current = operation.active;
  const activeBatchSettingsRef = useRef<{
    settings: CompressionSettings;
    sig: string;
  } | null>(null);
  const activeScanPromiseRef = useRef<Promise<unknown> | null>(null);
  const scanWaitersRef = useRef<Set<() => void>>(new Set());
  const refreshedBackupSourceIdsRef = useRef<Set<string>>(new Set());
  const inFlightDiskHydrateIdsRef = useRef<Set<string>>(new Set());
  const previewDispatchSeqRef = useRef<number>(0);
  const activePreviewMetaRef = useRef<{
    itemId: string;
    sig: string;
  } | null>(null);

  const notifyScanOrBatchWaiters = useCallback(() => {
    const waiters = Array.from(scanWaitersRef.current);
    scanWaitersRef.current.clear();
    for (const wake of waiters) {
      wake();
    }
  }, []);

  useEffect(() => {
    notifyScanOrBatchWaiters();
  }, [items, isScanning, notifyScanOrBatchWaiters]);

  const commitItemsArray = useCallback(
    (next: ImageQueueItem[], indexChanged = true) => {
      itemsRef.current = next;
      if (indexChanged) {
        const nextMap = new Map<string, ImageQueueItem>();
        for (let i = 0; i < next.length; i++) {
          nextMap.set(next[i].id, next[i]);
        }
        itemsByIdRef.current = nextMap;
      }
      setItems(next);
      if (isPerfAuditEnabled()) {
        let trapCount = 0;
        for (let i = 0; i < next.length; i++) {
          if (isUnderConvertedDirectory(next[i].relativePath)) {
            trapCount++;
          }
        }
        auditSetQueueCount(next.length, trapCount);
      }
    },
    []
  );

  const flushPendingItemPatches = useCallback(() => {
    if (flushPatchesTimerRef.current !== null) {
      window.clearTimeout(flushPatchesTimerRef.current);
      flushPatchesTimerRef.current = null;
    }
    const pending = pendingItemPatchesRef.current;
    if (pending.size === 0) return;

    const batch = new Map(pending);
    pending.clear();

    const prev = itemsRef.current;
    let changed = false;
    let patchedCount = 0;
    const next = prev.slice();

    for (let i = 0; i < next.length; i++) {
      const current = next[i];
      const patch = batch.get(current.id);
      if (!patch) continue;
      changed = true;
      patchedCount++;
      if (
        'thumbnailUrl' in patch &&
        current.thumbnailUrl &&
        patch.thumbnailUrl !== current.thumbnailUrl
      ) {
        URL.revokeObjectURL(current.thumbnailUrl);
      }
      if (
        'convertedUrl' in patch &&
        current.convertedUrl &&
        patch.convertedUrl !== current.convertedUrl
      ) {
        URL.revokeObjectURL(current.convertedUrl);
      }
      if (
        'sourceUrl' in patch &&
        current.sourceUrl &&
        patch.sourceUrl !== current.sourceUrl
      ) {
        URL.revokeObjectURL(current.sourceUrl);
      }
      if (
        'previewUrl' in patch &&
        current.previewUrl &&
        patch.previewUrl !== current.previewUrl
      ) {
        URL.revokeObjectURL(current.previewUrl);
      }
      const updated = { ...current, ...patch };
      next[i] = updated;
      itemsByIdRef.current.set(updated.id, updated);
    }

    if (changed) {
      itemsRef.current = next;
      setItems(next);
      auditRecordStateFlush(patchedCount);
    }
  }, []);

  const queueItemPatch = useCallback(
    (id: string, patch: Partial<ImageQueueItem>, immediate = false) => {
      const pending = pendingItemPatchesRef.current;
      const existingPatch = pending.get(id);
      if (existingPatch) {
        if (
          'thumbnailUrl' in patch &&
          existingPatch.thumbnailUrl &&
          patch.thumbnailUrl !== existingPatch.thumbnailUrl
        ) {
          URL.revokeObjectURL(existingPatch.thumbnailUrl);
        }
        if (
          'convertedUrl' in patch &&
          existingPatch.convertedUrl &&
          patch.convertedUrl !== existingPatch.convertedUrl
        ) {
          URL.revokeObjectURL(existingPatch.convertedUrl);
        }
        if (
          'sourceUrl' in patch &&
          existingPatch.sourceUrl &&
          patch.sourceUrl !== existingPatch.sourceUrl
        ) {
          URL.revokeObjectURL(existingPatch.sourceUrl);
        }
        if (
          'previewUrl' in patch &&
          existingPatch.previewUrl &&
          patch.previewUrl !== existingPatch.previewUrl
        ) {
          URL.revokeObjectURL(existingPatch.previewUrl);
        }
        pending.set(id, { ...existingPatch, ...patch });
      } else {
        pending.set(id, patch);
      }

      const cached = itemsByIdRef.current.get(id);
      if (cached) {
        itemsByIdRef.current.set(id, { ...cached, ...patch });
      }

      if (immediate) {
        flushPendingItemPatches();
      } else if (flushPatchesTimerRef.current === null) {
        flushPatchesTimerRef.current = window.setTimeout(
          flushPendingItemPatches,
          85
        );
      }
    },
    [flushPendingItemPatches]
  );

  const enqueueThumbnailForItem = useCallback(
    (item: ImageQueueItem, prioritize: boolean) => {
      if (
        item.itemKind === 'passthrough' ||
        item.thumbnailUrl ||
        requestedThumbnailIdsRef.current.has(item.id)
      ) {
        return;
      }
      requestedThumbnailIdsRef.current.add(item.id);
      auditRecordThumbnailQueued(prioritize ? 'on-demand' : 'eager');
      enqueueThumbnailInWorker(
        item.id,
        item.sourceFile,
        (thumbUrl, thumbSize) => {
          const existing = itemsByIdRef.current.get(item.id);
          if (!existing) {
            URL.revokeObjectURL(thumbUrl);
            return;
          }
          auditRecordThumbnailReady();
          queueItemPatch(item.id, {
            thumbnailUrl: thumbUrl,
            thumbnailSize: thumbSize,
          });
        },
        { prioritize }
      );
    },
    [queueItemPatch]
  );

  const handleEnsureThumbnailsForRange = useCallback(
    (startIndex: number, endIndex: number) => {
      const list = itemsRef.current;
      if (list.length === 0) return;
      const batchActive =
        activeBatchSettingsRef.current !== null ||
        isBatchZipActiveRef.current ||
        isBatchDiskActiveRef.current;
      const from = Math.max(0, startIndex - (batchActive ? 1 : 4));
      const to = Math.min(list.length - 1, endIndex + (batchActive ? 2 : 12));
      for (let i = from; i <= to; i++) {
        const it = list[i];
        if (!it || it.itemKind === 'passthrough' || it.thumbnailUrl) continue;
        enqueueThumbnailForItem(it, true);
      }
    },
    [enqueueThumbnailForItem]
  );

  const handleSelectItem = useCallback(
    (nextId: string | null) => {
      setSelectedId(nextId);
      if (!nextId) return;
      const target = itemsByIdRef.current.get(nextId);
      if (target && target.itemKind !== 'passthrough' && !target.thumbnailUrl) {
        enqueueThumbnailForItem(target, true);
      }
      if (
        isScanningRef.current ||
        isOperationActiveRef.current ||
        isBatchZipActiveRef.current ||
        isBatchDiskActiveRef.current
      ) {
        notifyUserInteraction('select', 500);
      }
    },
    [enqueueThumbnailForItem]
  );

  const handleUserQueueScroll = useCallback(() => {
    if (
      isScanningRef.current ||
      isOperationActiveRef.current ||
      isBatchZipActiveRef.current ||
      isBatchDiskActiveRef.current
    ) {
      notifyUserInteraction('scroll', 400);
    }
  }, []);

  // Resolve active batch concurrency against probed CPU threads (with UI headroom) or real GPU capacity
  const effectiveConcurrency = useMemo(
    () =>
      resolveConcurrencyLimits(
        capabilities,
        settings.engine,
        settings.gpuId,
        settings.concurrency,
        settings.useMaxConcurrency
      ).effectiveConcurrency,
    [
      capabilities,
      settings.engine,
      settings.gpuId,
      settings.useMaxConcurrency,
      settings.concurrency,
    ]
  );

  const effectiveSettings = useMemo<CompressionSettings>(
    () =>
      effectiveConcurrency === settings.concurrency
        ? settings
        : { ...settings, concurrency: effectiveConcurrency },
    [settings, effectiveConcurrency]
  );

  // Enable webkitdirectory attribute on folder input element
  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, []);

  // Probe worker GPU/WebCodecs capabilities once on mount
  useEffect(() => {
    let active = true;
    void detectComputeCapabilitiesInWorker()
      .then((caps) => {
        if (active) setCapabilities(caps);
      })
      .catch(() => {
        // ignore
      });
    return () => {
      active = false;
    };
  }, []);

  // Keyboard navigation (ArrowUp / ArrowDown) across queue list
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (metadataModalOpen || cacheModalOpen || creditsModalOpen) return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;

      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable
        ) {
          return;
        }
      }

      const list = itemsRef.current;
      if (list.length === 0) return;

      e.preventDefault();
      const prev = selectedIdRef.current;
      const currentIdx = prev ? list.findIndex((it) => it.id === prev) : -1;
      const nextId =
        e.key === 'ArrowDown'
          ? currentIdx === -1
            ? list[0].id
            : list[Math.min(list.length - 1, currentIdx + 1)].id
          : currentIdx === -1
            ? list[list.length - 1].id
            : list[Math.max(0, currentIdx - 1)].id;
      handleSelectItem(nextId);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [metadataModalOpen, cacheModalOpen, creditsModalOpen, handleSelectItem]);

  // Persist compression settings to localStorage whenever changed
  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  // Recalibrate internal procedural sample estimate when compression settings change
  useEffect(() => {
    let cancelled = false;
    setIsEstimating(true);
    const delayMs =
      isOperationActiveRef.current || activeBatchSettingsRef.current !== null
        ? 450
        : 160;
    const timer = window.setTimeout(async () => {
      try {
        const bpp = await measureSampleBytesPerPixel(settings);
        if (!cancelled) {
          setEstimatedBpp(bpp);
          setIsEstimating(false);
        }
      } catch {
        if (!cancelled) {
          setIsEstimating(false);
        }
      }
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    settings.engine,
    settings.gpuId,
    settings.avif.crf,
    settings.avif.subsample,
    settings.avif.qualityMode,
    settings.avif.targetSsim,
  ]);

  // Revoke object URLs & timers on unmount
  useEffect(() => {
    return () => {
      if (flushPatchesTimerRef.current !== null) {
        window.clearTimeout(flushPatchesTimerRef.current);
        flushPatchesTimerRef.current = null;
      }
      cancelThumbnailsForIds();
      for (const item of itemsRef.current) {
        revokeItemObjectUrls(item);
      }
    };
  }, []);

  // Prevent default browser file-open navigation everywhere & clean up drag state on dragend
  useEffect(() => {
    const prevent = (e: DragEvent) => {
      e.preventDefault();
    };
    const resetDrag = () => {
      dragDepthRef.current = 0;
      setIsGlobalDragging(false);
    };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    window.addEventListener('dragend', resetDrag);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
      window.removeEventListener('dragend', resetDrag);
    };
  }, []);

  const streamIngest = useCallback(
    async (
      driveScan: (
        pushFile: (discovered: DiscoveredFile) => void,
        pushTextFile: (discovered: DiscoveredFile) => void,
        pushUnsupportedFile: (discovered: DiscoveredFile) => void,
        signal: AbortSignal
      ) => Promise<unknown>,
      ingestOptions?: { pathCollector?: PathLengthCollector; diskAccessMode?: boolean }
    ) => {
      const ingestStartTs = performance.now();
      const abortController = new AbortController();
      scanAbortRef.current = abortController;
      isScanningRef.current = true;
      setIsScanning(true);

      const isAnyBatchStreaming = () =>
        isBatchZipActiveRef.current || isBatchDiskActiveRef.current;

      if (!isAnyBatchStreaming()) {
        setOperation({
          active: true,
          kind: 'scanning',
          label: 'Scanning & reading images',
          completed: 0,
          total: 0,
          currentFileName: '',
        });
      }

      const pendingQueue: DiscoveredFile[] = [];
      let pendingQueueCursor = 0;
      const readyBuffer: ImageQueueItem[] = [];
      const inFlightTextReads = new Set<Promise<void>>();
      const batchUnsupportedRaw: DiscoveredFile[] = [];
      const batchTextRaw: DiscoveredFile[] = [];
      const readErrors: string[] = [];
      const readErrorItems: ReportListItem[] = [];
      const pathCollector =
        ingestOptions?.pathCollector ??
        createPathLengthCollector({ targetFormat: 'avif', maxExamples: 5 });
      const checkDiskAccessMode =
        ingestOptions?.diskAccessMode ?? diskAccessOnDropRef.current;
      let discoveredCount = 0;
      let inspectedCount = 0;
      let addedCount = 0;
      let passthroughAddedCount = 0;
      let lastFileName = '';
      let scanFinished = false;
      let activeWorkers = 0;
      const maxInspectWorkers = Math.max(1, Math.min(4, effectiveConcurrency));

      let resolveAllDone: (() => void) | null = null;
      const allDonePromise = new Promise<void>((resolve) => {
        resolveAllDone = resolve;
      });

      const hasPendingQueueWork = () => pendingQueueCursor < pendingQueue.length;

      const checkDone = () => {
        if (
          (scanFinished || abortController.signal.aborted) &&
          activeWorkers === 0 &&
          (!hasPendingQueueWork() || abortController.signal.aborted)
        ) {
          resolveAllDone?.();
        }
      };

      const flushUi = () => {
        if (readyBuffer.length > 0) {
          const batch = readyBuffer.splice(0, readyBuffer.length);
          const prevList = itemsRef.current;
          const prevLen = prevList.length;
          const next = [...prevList, ...batch];
          for (let i = 0; i < batch.length; i++) {
            itemsByIdRef.current.set(batch[i].id, batch[i]);
          }
          itemsRef.current = next;
          setItems(next);
          setSelectedId((prev) => prev ?? batch[0].id);
          if (isPerfAuditEnabled()) {
            let trapCount = 0;
            for (let i = 0; i < batch.length; i++) {
              if (isUnderConvertedDirectory(batch[i].relativePath)) {
                trapCount++;
              }
            }
            auditSetQueueCount(next.length, trapCount);
          }

          // Only eagerly enqueue thumbnails for the first 100 items on the list;
          // further items load thumbnails on demand as they scroll into view.
          const eagerRoom = Math.max(0, EAGER_THUMBNAIL_LIMIT - prevLen);
          for (let i = 0; i < eagerRoom && i < batch.length; i++) {
            const newItem = batch[i];
            if (newItem.itemKind !== 'passthrough' && !newItem.thumbnailUrl) {
              enqueueThumbnailForItem(newItem, false);
            }
          }
          notifyScanOrBatchWaiters();
        }

        if (!abortController.signal.aborted && !isAnyBatchStreaming()) {
          setOperation({
            active: true,
            kind: 'scanning',
            label: scanFinished
              ? 'Reading image metadata'
              : 'Scanning & reading images',
            completed: inspectedCount,
            total: discoveredCount,
            currentFileName: lastFileName,
          });
        }
      };

      const pumpInspectors = () => {
        while (
          activeWorkers < maxInspectWorkers &&
          hasPendingQueueWork() &&
          !abortController.signal.aborted
        ) {
          const idx = pendingQueueCursor++;
          const entry = pendingQueue[idx];
          pendingQueue[idx] = undefined!;
          if (pendingQueueCursor === pendingQueue.length) {
            pendingQueue.length = 0;
            pendingQueueCursor = 0;
          }
          if (!entry) break;
          activeWorkers++;

          void (async () => {
            try {
              if (inFlightTextReads.size > 0) {
                await Promise.allSettled(inFlightTextReads);
                if (abortController.signal.aborted) return;
              }
              const {
                format,
                metadata,
                width,
                height,
                thumbnailBuffer,
                thumbnailMimeType,
              } = await inspectImageInWorker(entry.file, maxInspectWorkers);
              if (abortController.signal.aborted) return;

              const cleanRelPath =
                normalizeRelativePath(entry.relativePath) || entry.file.name;
              const matchedSidecars = findSidecarsFromIndex(
                cleanRelPath,
                sidecarIndexRef.current
              );
              const mergedMetadata = mergeSidecarMetadata(
                metadata,
                matchedSidecars
              );

              const sourceUrl = URL.createObjectURL(entry.file);
              const thumbnailUrl = thumbnailBuffer
                ? URL.createObjectURL(
                    new Blob([thumbnailBuffer], {
                      type: thumbnailMimeType || 'image/webp',
                    })
                  )
                : undefined;

              const item: ImageQueueItem = {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
                itemKind: 'image',
                name: entry.file.name,
                relativePath: cleanRelPath,
                sourceFile: entry.file,
                sourceUrl,
                thumbnailUrl,
                thumbnailSize: thumbnailBuffer?.byteLength,
                sourceFormat: format,
                sourceSize: entry.file.size,
                width,
                height,
                metadata: mergedMetadata,
                status: 'idle',
                metadataVerified: false,
                diskHandles: entry.diskHandles,
              };
              readyBuffer.push(item);
              addedCount++;
              lastFileName = entry.file.name;

              // Immediately flush the very first item so the list updates without delay
              if (readyBuffer.length === 1 && itemsRef.current.length === 0) {
                flushUi();
              }
            } catch (err) {
              if (!abortController.signal.aborted) {
                const cleanErrPath =
                  normalizeRelativePath(entry.relativePath) || entry.file.name;
                const msg =
                  err instanceof Error
                    ? `${err.name}: ${err.message}`
                    : String(err);
                if (readErrors.length < 12) {
                  readErrors.push(`${entry.file.name}: ${msg}`);
                }
                if (readErrorItems.length < 1000) {
                  readErrorItems.push({
                    path: cleanErrPath,
                    detail: formatDiskAccessError(
                      err,
                      cleanErrPath,
                      'read image'
                    ),
                    size: entry.file.size,
                  });
                }
              }
            } finally {
              inspectedCount++;
              activeWorkers--;
              if (!abortController.signal.aborted) {
                pumpInspectors();
              }
              checkDone();
            }
          })();
        }
        checkDone();
      };

      const onAbort = () => {
        pendingQueue.length = 0;
        pendingQueueCursor = 0;
        checkDone();
      };
      abortController.signal.addEventListener('abort', onAbort, { once: true });

      const flushTimer = window.setInterval(flushUi, 75);
      const skippedUnsupported: Array<{ discovered: DiscoveredFile; detail: string }> = [];

      const runIngest = async () => {
        try {
          try {
            await driveScan(
              (discovered) => {
                if (abortController.signal.aborted) return;
                discoveredCount++;
                recordPathForLimitCheck(
                  pathCollector,
                  discovered.relativePath || discovered.file.name,
                  {
                    fileName: discovered.file.name,
                    size: discovered.file.size,
                    diskAccessMode: checkDiskAccessMode,
                  }
                );
                pendingQueue.push(discovered);
                if (!lastFileName) lastFileName = discovered.file.name;
                pumpInspectors();
              },
              (textDiscovered) => {
                if (abortController.signal.aborted) return;
                batchTextRaw.push(textDiscovered);
                const task = (async () => {
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  try {
                    const content = await Promise.race([
                      textDiscovered.file.text(),
                      new Promise<string>((_, reject) => {
                        timer = setTimeout(
                          () => reject(new Error('Sidecar read timeout')),
                          4000
                        );
                      }),
                    ]);
                    if (abortController.signal.aborted) return;
                    const cleanPath =
                      normalizeRelativePath(textDiscovered.relativePath) ||
                      textDiscovered.file.name;
                    const record = parseSidecarRecord(cleanPath, content);
                    if (record) {
                      sidecarMapRef.current.set(cleanPath.toLowerCase(), record);
                      addSidecarRecordToIndex(sidecarIndexRef.current, record);
                    }
                  } catch (err) {
                    if (!abortController.signal.aborted) {
                      const cleanErrPath =
                        normalizeRelativePath(textDiscovered.relativePath) ||
                        textDiscovered.file.name;
                      if (readErrorItems.length < 1000) {
                        readErrorItems.push({
                          path: cleanErrPath,
                          detail: formatDiskAccessError(
                            err,
                            cleanErrPath,
                            'read sidecar .txt'
                          ),
                          size: textDiscovered.file.size,
                        });
                      }
                    }
                  } finally {
                    if (timer !== undefined) clearTimeout(timer);
                  }
                })();
                inFlightTextReads.add(task);
                void task.finally(() => {
                  inFlightTextReads.delete(task);
                });
              },
              (unsupportedDiscovered) => {
                if (abortController.signal.aborted) return;
                batchUnsupportedRaw.push(unsupportedDiscovered);
              },
              abortController.signal
            );
          } catch {
            // Ensure already-discovered files still finish inspection even if scan throws
          }

          scanFinished = true;
          checkDone();
          await allDonePromise;
          if (inFlightTextReads.size > 0) {
            await Promise.allSettled(inFlightTextReads);
          }
        } finally {
          window.clearInterval(flushTimer);
          abortController.signal.removeEventListener('abort', onAbort);
          flushUi();
          flushPendingItemPatches();

          // Reconcile all sidecars against both newly added and pre-existing image items in O(1) per item
          if (
            !abortController.signal.aborted &&
            sidecarIndexRef.current.byDirAndStem.size > 0
          ) {
            const reconcileStart = performance.now();
            const prev = itemsRef.current;
            let reconciledAny = false;
            const next = prev.slice();
            for (let i = 0; i < next.length; i++) {
              const it = next[i];
              if (it.itemKind === 'passthrough') continue;
              const sidecars = findSidecarsFromIndex(
                it.relativePath,
                sidecarIndexRef.current
              );
              if (!sidecars.txt && !sidecars.info) continue;
              const nextMeta = mergeSidecarMetadata(it.metadata, sidecars);
              if (nextMeta === it.metadata) continue;
              reconciledAny = true;
              if (isAnyBatchStreaming() && it.status !== 'idle') {
                // Never reset queued/converting/converted items mid-batch; workers read latest metadata
                const updated = { ...it, metadata: nextMeta };
                next[i] = updated;
                itemsByIdRef.current.set(updated.id, updated);
              } else {
                if (it.convertedUrl) URL.revokeObjectURL(it.convertedUrl);
                if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
                const updated: ImageQueueItem = {
                  ...it,
                  metadata: nextMeta,
                  status: 'idle',
                  statusMessage: undefined,
                  convertedBlob: undefined,
                  convertedUrl: undefined,
                  convertedFormat: undefined,
                  convertedSize: undefined,
                  convertedWidth: undefined,
                  convertedHeight: undefined,
                  qualityMetrics: undefined,
                  metadataVerified: false,
                  settingsSignature: undefined,
                  isPreviewing: false,
                  previewUrl: undefined,
                  previewFormat: undefined,
                  previewSize: undefined,
                  previewWidth: undefined,
                  previewHeight: undefined,
                  previewVerified: undefined,
                  previewSettingsSignature: undefined,
                  previewError: undefined,
                };
                next[i] = updated;
                itemsByIdRef.current.set(updated.id, updated);
              }
            }
            if (reconciledAny) {
              itemsRef.current = next;
              setItems(next);
            }
            auditRecordSidecarReconcileDuration(
              performance.now() - reconcileStart
            );
          }

          // Classify unsupported files vs .txt files actually used for metadata enrichment (O(1) lookup)
          if (!abortController.signal.aborted) {
            const matchedSidecarPaths = new Set<string>();
            if (
              batchTextRaw.length > 0 &&
              sidecarIndexRef.current.byDirAndStem.size > 0
            ) {
              const cur = itemsRef.current;
              for (let i = 0; i < cur.length; i++) {
                const it = cur[i];
                if (it.itemKind === 'passthrough') continue;
                const matched = findSidecarsFromIndex(
                  it.relativePath,
                  sidecarIndexRef.current
                );
                for (const mp of matched.matchedPaths) {
                  matchedSidecarPaths.add(mp.toLowerCase());
                }
              }
            }

            const batchCandidates: Array<{
              discovered: DiscoveredFile;
              detail: string;
            }> = [];
            const seenBatchKeys = new Set<string>();

            for (const d of batchUnsupportedRaw) {
              const cleanRel =
                normalizeRelativePath(d.relativePath) || d.file.name;
              const normDiscovered: DiscoveredFile = {
                file: d.file,
                relativePath: cleanRel,
              };
              const k = getDiscoveredKey(normDiscovered);
              if (seenBatchKeys.has(k)) continue;
              seenBatchKeys.add(k);
              batchCandidates.push({
                discovered: normDiscovered,
                detail: getUnsupportedReasonLabel(d.file.name),
              });
            }

            for (const t of batchTextRaw) {
              const cleanRel =
                normalizeRelativePath(t.relativePath) || t.file.name;
              if (matchedSidecarPaths.has(cleanRel.toLowerCase())) {
                continue;
              }
              const normDiscovered: DiscoveredFile = {
                file: t.file,
                relativePath: cleanRel,
              };
              const k = getDiscoveredKey(normDiscovered);
              if (seenBatchKeys.has(k)) continue;
              seenBatchKeys.add(k);
              batchCandidates.push({
                discovered: normDiscovered,
                detail:
                  'Unmatched .txt file (not paired with any image for metadata)',
              });
            }

            const passthroughToAppend: ImageQueueItem[] = [];
            const existingKeys = new Set<string>();
            if (batchCandidates.length > 0 && copyUnsupportedRef.current) {
              for (const it of itemsRef.current) {
                existingKeys.add(getQueueItemKey(it));
              }
            }

            for (const cand of batchCandidates) {
              const k = getDiscoveredKey(cand.discovered);
              unsupportedRegistryRef.current.set(k, cand.discovered);
              if (copyUnsupportedRef.current) {
                if (!existingKeys.has(k)) {
                  existingKeys.add(k);
                  passthroughToAppend.push(
                    createPassthroughQueueItem(
                      cand.discovered.file,
                      cand.discovered.relativePath
                    )
                  );
                }
              } else {
                skippedUnsupported.push(cand);
              }
            }

            if (passthroughToAppend.length > 0) {
              passthroughAddedCount = passthroughToAppend.length;
              const next = [...itemsRef.current, ...passthroughToAppend];
              for (const pt of passthroughToAppend) {
                itemsByIdRef.current.set(pt.id, pt);
              }
              itemsRef.current = next;
              setItems(next);
              setSelectedId((prev) => prev ?? passthroughToAppend[0].id);
            }
          }

          if (scanAbortRef.current === abortController) {
            scanAbortRef.current = null;
          }
          if (activeScanPromiseRef.current === scanPromise) {
            activeScanPromiseRef.current = null;
          }
          isScanningRef.current = false;
          setIsScanning(false);
          if (!isAnyBatchStreaming()) {
            setOperation(IDLE_OPERATION);
          }
          auditRecordScanDuration(performance.now() - ingestStartTs);
          auditSetQueueCount(itemsRef.current.length);
          notifyScanOrBatchWaiters();
        }

        return {
          addedCount,
          passthroughAddedCount,
          discoveredCount,
          readErrors,
          readErrorItems,
          skippedUnsupported,
          pathLengthSummary: finalizePathLengthCheck(pathCollector),
        };
      };

      const scanPromise = runIngest();
      activeScanPromiseRef.current = scanPromise;
      return scanPromise;
    },
    [
      effectiveConcurrency,
      enqueueThumbnailForItem,
      flushPendingItemPatches,
      notifyScanOrBatchWaiters,
    ]
  );

  const registerDiskScanIssues = useCallback((issues: ReportListItem[]) => {
    if (issues.length === 0) return;
    const seen = new Set(
      diskScanIssuesRef.current.map((it) => `${it.path}::${it.detail}`)
    );
    for (const err of issues) {
      const k = `${err.path}::${err.detail}`;
      if (!seen.has(k)) {
        seen.add(k);
        diskScanIssuesRef.current.push(err);
      }
    }
  }, []);

  const mergeLinkedDiskHandles = useCallback(
    async (
      entries: Array<{ handle: DiskDirHandleRW; initialRelativePath: string }>
    ) => {
      const current = [...linkedDiskRootHandlesRef.current];
      for (const entry of entries) {
        let alreadyLinked = false;
        for (const existing of current) {
          if (existing.handle === entry.handle) {
            alreadyLinked = true;
            break;
          }
          if (typeof existing.handle.isSameEntry === 'function') {
            try {
              if (await existing.handle.isSameEntry(entry.handle)) {
                alreadyLinked = true;
                break;
              }
            } catch {
              // ignore
            }
          }
        }
        if (!alreadyLinked) {
          current.push(entry);
        }
      }
      linkedDiskRootHandlesRef.current = current;
      linkedDiskRootHandleRef.current = current[0]?.handle ?? null;
      if (current.length === 0) {
        setLinkedDiskFolderName(null);
      } else if (current.length === 1) {
        setLinkedDiskFolderName(current[0].handle.name);
      } else {
        setLinkedDiskFolderName(
          `${current[0].handle.name} (+${current.length - 1})`
        );
      }
    },
    []
  );

  const setPendingDiskHandles = useCallback((handles: DiskDirHandleRW[]) => {
    pendingDiskHandlesRef.current = handles;
    if (handles.length === 0) {
      setPendingDiskFolderName(null);
    } else if (handles.length === 1) {
      setPendingDiskFolderName(handles[0].name);
    } else {
      setPendingDiskFolderName(`${handles[0].name} (+${handles.length - 1})`);
    }
  }, []);

  const mergePendingDiskHandles = useCallback(
    async (newHandles: DiskDirHandleRW[]) => {
      const next = [...pendingDiskHandlesRef.current];
      for (const h of newHandles) {
        let duplicate = false;
        for (const existing of next) {
          if (existing === h) {
            duplicate = true;
            break;
          }
          if (typeof existing.isSameEntry === 'function') {
            try {
              if (await existing.isSameEntry(h)) {
                duplicate = true;
                break;
              }
            } catch {
              // ignore
            }
          }
        }
        if (!duplicate) {
          next.push(h);
        }
      }
      setPendingDiskHandles(next);
    },
    [setPendingDiskHandles]
  );

  const grantPendingDiskAccess = useCallback(async (): Promise<
    ImageQueueItem[] | null
  > => {
    if (
      operation.active ||
      isScanningRef.current ||
      pendingDiskHandlesRef.current.length === 0
    ) {
      return itemsRef.current;
    }

    const pending = [...pendingDiskHandlesRef.current];
    const granted: DiskDirHandleRW[] = [];
    const remaining: DiskDirHandleRW[] = [];

    for (const dirHandle of pending) {
      const ok = await ensureDirectoryPermission(dirHandle, 'readwrite');
      if (ok) {
        granted.push(dirHandle);
      } else {
        remaining.push(dirHandle);
      }
    }

    setPendingDiskHandles(remaining);

    if (granted.length === 0) {
      const firstPerm = await queryDirectoryPermissionState(pending[0], 'readwrite');
      const embedded = isEmbeddedInIframe();
      setDropNotice({
        title: `Disk Access Permission Not Granted for "${pending[0].name}"`,
        message: embedded
          ? 'Browser security blocks folder read/write permission inside an embedded preview iframe. Open in New Tab to link dropped folders.'
          : firstPerm === 'denied'
            ? 'Read/write permission was denied in the browser prompt. Click the address bar site-settings icon to allow file editing, or re-drop the folder.'
            : 'Read/write permission was not granted. Your files remain loaded in read-only mode for ZIP or Save to Folder.',
        showOpenNewTabLink: embedded,
        showGrantDiskAccessButton: !embedded && firstPerm !== 'denied',
      });
      return null;
    }

    await mergeLinkedDiskHandles(
      granted.map((handle) => ({ handle, initialRelativePath: handle.name }))
    );

    const existingKeys = new Set(
      itemsRef.current.map((it) => getQueueItemKey(it))
    );
    const existingFallbackKeys = new Set(
      itemsRef.current.map((it) => getQueueItemFallbackKey(it))
    );
    const scannedHandleMap = new Map<string, DiscoveredFile['diskHandles']>();
    const scannedFallbackHandleMap = new Map<
      string,
      DiscoveredFile['diskHandles']
    >();
    const newDiscoveries: DiscoveredFile[] = [];
    const scanErrors: DiskScanError[] = [];

    for (const dirHandle of granted) {
      await scanDiskDirectoryRW(dirHandle, {
        initialRelativePath: dirHandle.name,
        recompressAvif: recompressAvifRef.current,
        onFile: (discovered) => {
          const key = getDiscoveredKey(discovered);
          const fallbackKey = getDiscoveredFallbackKey(discovered);
          if (discovered.diskHandles) {
            scannedHandleMap.set(key, discovered.diskHandles);
            scannedFallbackHandleMap.set(fallbackKey, discovered.diskHandles);
          }
          if (!existingKeys.has(key) && !existingFallbackKeys.has(fallbackKey)) {
            existingKeys.add(key);
            existingFallbackKeys.add(fallbackKey);
            newDiscoveries.push(discovered);
          }
        },
        onTextFile: () => {
          // sidecars were already scanned on drop
        },
        onError: (err) => scanErrors.push(err),
      });
    }

    let upgradedItems = itemsRef.current;
    if (scannedHandleMap.size > 0 || scannedFallbackHandleMap.size > 0) {
      const next = itemsRef.current.map((it) => {
        const matchedHandles =
          scannedHandleMap.get(getQueueItemKey(it)) ??
          scannedFallbackHandleMap.get(getQueueItemFallbackKey(it));
        if (!matchedHandles) return it;
        return { ...it, diskHandles: matchedHandles };
      });
      commitItemsArray(next);
      upgradedItems = next;
    }

    let readErrorItems: ReportListItem[] = [];
    if (newDiscoveries.length > 0) {
      const extraIngest = await streamIngest(
        async (pushFile, _pushText, _pushUnsupported, signal) => {
          for (const d of newDiscoveries) {
            if (signal.aborted) break;
            pushFile(d);
          }
        }
      );
      readErrorItems = extraIngest.readErrorItems;
      upgradedItems = itemsRef.current;
    }

    const combinedIssues = [...scanErrors, ...readErrorItems];
    registerDiskScanIssues(combinedIssues);

    const grantPathCollector = createPathLengthCollector({
      targetFormat: 'avif',
      maxExamples: 5,
    });
    for (const err of scanErrors) {
      if (isScanErrorPathTooLong(err.detail)) {
        recordPathForLimitCheck(grantPathCollector, err.path, {
          unreadableDuringScan: true,
          diskAccessMode: true,
        });
      }
    }
    for (const it of upgradedItems) {
      if (it.itemKind === 'passthrough') continue;
      recordPathForLimitCheck(
        grantPathCollector,
        it.relativePath || it.name,
        {
          fileName: it.name,
          size: it.sourceSize,
          diskAccessMode: true,
        }
      );
    }
    const grantPathReport = buildPathLengthReport(
      finalizePathLengthCheck(grantPathCollector),
      { diskAccessMode: true }
    );
    setPathWarningReport(grantPathReport);

    if (combinedIssues.length > 0) {
      setDropNotice({
        title: `Linked "${granted[0].name}" with ${combinedIssues.length} unreadable path/lock issue${combinedIssues.length === 1 ? '' : 's'}`,
        message: grantPathReport
          ? 'Long paths exceeded Windows MAX_PATH. Backup filenames in _converted/ will be shortened automatically; open the path examples for before/after names.'
          : 'Some files or folders could not be read (Windows path limits, locked files, or permissions). They will appear in the end-of-conversion report.',
        details: combinedIssues
          .slice(0, 3)
          .map((e) => `${e.path}: ${e.detail}`)
          .join(' | '),
        showPathReportButton: Boolean(grantPathReport),
      });
      if (grantPathReport) {
        setReportModal(grantPathReport);
      }
    } else if (remaining.length > 0) {
      setDropNotice({
        title: `Linked "${granted[0].name}", ${remaining.length} folder(s) still need permission`,
        message: grantPathReport
          ? 'Click "Grant Disk Access" to authorize the remaining dropped folder(s). Some paths are near Windows MAX_PATH — backup names in _converted/ will be shortened.'
          : 'Click "Grant Disk Access" to authorize the remaining dropped folder(s).',
        showGrantDiskAccessButton: true,
        showPathReportButton: Boolean(grantPathReport),
      });
      if (grantPathReport) {
        setReportModal(grantPathReport);
      }
    } else if (grantPathReport) {
      const sample = grantPathReport.items[0];
      setDropNotice({
        title: grantPathReport.title,
        message:
          'Backup filenames inside _converted/ will be automatically shortened (mapped in _converted/_backup_names.txt). Click "View Examples" to see before/after names.',
        details:
          sample?.renameFrom && sample?.renameTo
            ? `Example: ${sample.renameFrom} → ${sample.renameTo}`
            : sample?.path,
        showPathReportButton: true,
      });
      setReportModal(grantPathReport);
    } else {
      setDropNotice(null);
    }

    return upgradedItems;
  }, [
    operation.active,
    mergeLinkedDiskHandles,
    registerDiskScanIssues,
    setPendingDiskHandles,
    streamIngest,
  ]);

  const handleGrantPendingDiskAccessClick = useCallback(() => {
    void grantPendingDiskAccess();
  }, [grantPendingDiskAccess]);

  const handleToggleDiskAccessOnDrop = useCallback(
    async (enabled: boolean) => {
      diskAccessOnDropRef.current = enabled;
      if (enabled) {
        copyUnsupportedRef.current = false;
        setSettings((prev) => ({
          ...prev,
          diskAccessOnDrop: true,
          copyUnsupportedFiles: false,
        }));
        const removedIds = new Set<string>();
        const next = itemsRef.current.filter((it) => {
          if (it.itemKind === 'passthrough') {
            removedIds.add(it.id);
            pendingItemPatchesRef.current.delete(it.id);
            revokeItemObjectUrls(it);
            return false;
          }
          return true;
        });
        if (removedIds.size > 0) {
          commitItemsArray(next);
          if (selectedIdRef.current && removedIds.has(selectedIdRef.current)) {
            setSelectedId(next[0]?.id ?? null);
          }
        }
      } else {
        setSettings((prev) => ({ ...prev, diskAccessOnDrop: false }));
      }
      if (
        enabled &&
        pendingDiskHandlesRef.current.length > 0 &&
        !operation.active &&
        !isScanningRef.current
      ) {
        await grantPendingDiskAccess();
      }
    },
    [operation.active, grantPendingDiskAccess, commitItemsArray]
  );

  const handleDropSnapshot = useCallback(
    async (snapshot: CapturedDataTransferSnapshot) => {
      if (operation.active) return;

      let nonDirSnapshotForIngest: CapturedDataTransferSnapshot | null = null;
      const grantedDiskFolders: DiskDirHandleRW[] = [];
      const ungrantedDiskFolders: DiskDirHandleRW[] = [];

      if (isFileSystemAccessAvailable()) {
        const { dirHandles, nonDirectorySnapshot } =
          await extractDropDirectoryHandles(snapshot);
        const eligibleDirHandles = dirHandles.filter(
          (dir) => dir.name.trim().toLowerCase() !== '_converted'
        );
        if (eligibleDirHandles.length > 0) {
          if (diskAccessOnDropRef.current) {
            for (const dirHandle of eligibleDirHandles) {
              const ok = await ensureDirectoryPermission(dirHandle, 'readwrite');
              if (ok) {
                grantedDiskFolders.push(dirHandle);
              } else {
                ungrantedDiskFolders.push(dirHandle);
              }
            }
            if (grantedDiskFolders.length > 0) {
              nonDirSnapshotForIngest = nonDirectorySnapshot;
            }
          } else {
            ungrantedDiskFolders.push(...eligibleDirHandles);
          }
        }
      }

      if (grantedDiskFolders.length > 0) {
        if (ungrantedDiskFolders.length > 0) {
          await mergePendingDiskHandles(ungrantedDiskFolders);
        } else {
          setPendingDiskHandles([]);
        }
        await mergeLinkedDiskHandles(
          grantedDiskFolders.map((handle) => ({
            handle,
            initialRelativePath: handle.name,
          }))
        );

        const existingKeys = new Set(
          itemsRef.current.map((it) => getQueueItemKey(it))
        );
        const scanErrors: DiskScanError[] = [];
        let skippedAvifCount = 0;
        let nonDirDiagnostics: ScanDiagnostics | null = null;

        const ingestResult = await streamIngest(
          async (pushFile, pushTextFile, pushUnsupportedFile, signal) => {
            for (const dirHandle of grantedDiskFolders) {
              if (signal.aborted) break;
              const res = await scanDiskDirectoryRW(dirHandle, {
                initialRelativePath: dirHandle.name,
                recompressAvif: recompressAvifRef.current,
                onFile: (discovered) => {
                  const key = getDiscoveredKey(discovered);
                  if (!existingKeys.has(key)) {
                    existingKeys.add(key);
                    pushFile(discovered);
                  }
                },
                onTextFile: pushTextFile,
                onSkippedAvif: () => {
                  skippedAvifCount++;
                },
                onError: (err) => scanErrors.push(err),
                signal,
              });
              void res;
            }

            if (
              !signal.aborted &&
              nonDirSnapshotForIngest &&
              (nonDirSnapshotForIngest.items.length > 0 ||
                nonDirSnapshotForIngest.files.length > 0)
            ) {
              await scanCapturedDataTransfer(nonDirSnapshotForIngest, {
                recompressAvif: recompressAvifRef.current,
                skipConvertedDirs: true,
                onFile: (discovered) => {
                  const key = getDiscoveredKey(discovered);
                  if (!existingKeys.has(key)) {
                    existingKeys.add(key);
                    pushFile(discovered);
                  }
                },
                onTextFile: pushTextFile,
                onUnsupportedFile: pushUnsupportedFile,
                onDiagnostics: (d) => {
                  nonDirDiagnostics = d;
                },
                signal,
              });
            }
          }
        );

        const combinedDiskIssues: ReportListItem[] = [
          ...scanErrors,
          ...ingestResult.readErrorItems,
        ];
        registerDiskScanIssues(combinedDiskIssues);

        const diskPathCollector = createPathLengthCollector({
          targetFormat: 'avif',
          maxExamples: 5,
        });
        for (const err of scanErrors) {
          if (isScanErrorPathTooLong(err.detail)) {
            recordPathForLimitCheck(diskPathCollector, err.path, {
              unreadableDuringScan: true,
              diskAccessMode: true,
            });
          }
        }
        for (const ex of ingestResult.pathLengthSummary.examples) {
          recordPathForLimitCheck(diskPathCollector, ex.relativePath, {
            fileName: ex.originalFileName,
            size: ex.size,
            diskAccessMode: true,
          });
        }
        const mergedDiskPathSummary = finalizePathLengthCheck(diskPathCollector);
        const totalFlagged =
          ingestResult.pathLengthSummary.flaggedCount +
          scanErrors.filter((e) => isScanErrorPathTooLong(e.detail)).length;
        const diskPathReport = buildPathLengthReport(
          {
            ...mergedDiskPathSummary,
            flaggedCount: Math.max(mergedDiskPathSummary.flaggedCount, totalFlagged),
            unreadableCount: Math.max(
              mergedDiskPathSummary.unreadableCount,
              ingestResult.pathLengthSummary.unreadableCount
            ),
            exceedsBackupEvenAtRootCount: Math.max(
              mergedDiskPathSummary.exceedsBackupEvenAtRootCount,
              ingestResult.pathLengthSummary.exceedsBackupEvenAtRootCount
            ),
            exceedsOutputEvenAtRootCount: Math.max(
              mergedDiskPathSummary.exceedsOutputEvenAtRootCount,
              ingestResult.pathLengthSummary.exceedsOutputEvenAtRootCount
            ),
            maxRelativeLength: Math.max(
              mergedDiskPathSummary.maxRelativeLength,
              ingestResult.pathLengthSummary.maxRelativeLength
            ),
            minParentBudgetForOutput: Math.min(
              mergedDiskPathSummary.minParentBudgetForOutput,
              ingestResult.pathLengthSummary.minParentBudgetForOutput
            ),
            minParentBudgetForBackup: Math.min(
              mergedDiskPathSummary.minParentBudgetForBackup,
              ingestResult.pathLengthSummary.minParentBudgetForBackup
            ),
          },
          { diskAccessMode: true }
        );
        setPathWarningReport(diskPathReport);

        if (ingestResult.skippedUnsupported.length > 0) {
          const count = ingestResult.skippedUnsupported.length;
          setReportModal({
            variant: 'skipped',
            title: `Skipped ${count} Unsupported ${count === 1 ? 'File' : 'Files'}`,
            subtitle:
              'Non-image files (excluding .txt files used for metadata enrichment) were skipped. Enable "Copy unsupported files" to include them unchanged.',
            items: ingestResult.skippedUnsupported.map(({ discovered, detail }) => ({
              path: discovered.relativePath,
              detail,
              size: discovered.file.size,
            })),
          });
        }

        const totalLoaded =
          ingestResult.addedCount + ingestResult.passthroughAddedCount;
        if (totalLoaded === 0) {
          if (combinedDiskIssues.length > 0) {
            setDropNotice({
              title: `Failed to read files in "${grantedDiskFolders[0].name}" (${combinedDiskIssues.length} error${combinedDiskIssues.length === 1 ? '' : 's'})`,
              message: diskPathReport
                ? 'Windows path length (>259 chars) prevented reading files. Click "View Examples" to see affected paths and shortened backup names.'
                : 'Windows path length (>260 chars), file locks, or permissions prevented reading the folder contents. See the error report for details.',
              details: combinedDiskIssues
                .slice(0, 3)
                .map((e) => `${e.path}: ${e.detail}`)
                .join(' | '),
              showPathReportButton: Boolean(diskPathReport),
            });
            setReportModal(
              diskPathReport ?? {
                variant: 'verification-error',
                title: `Disk Folder Scan Errors (${combinedDiskIssues.length})`,
                subtitle:
                  'These folders or files could not be accessed (e.g. Windows MAX_PATH, locked files, or permissions).',
                items: combinedDiskIssues,
              }
            );
          } else if (skippedAvifCount > 0) {
            setDropNotice({
              title: `Skipped ${skippedAvifCount} existing .avif file(s) in "${grantedDiskFolders[0].name}"`,
              message:
                'No other PNG, JPEG, or WebP images were found. Enable "Recompress AVIF" in the queue panel if you want to re-encode existing AVIF files.',
            });
          } else if (nonDirDiagnostics) {
            setDropNotice(
              buildEmptyDropNotice(nonDirDiagnostics, ingestResult.readErrors)
            );
          } else {
            setDropNotice({
              title: `No supported images found in "${grantedDiskFolders[0].name}"`,
              message:
                'Subfolders named "_converted" are automatically skipped to avoid re-processing backed-up originals.',
            });
          }
        } else if (combinedDiskIssues.length > 0) {
          const sample = diskPathReport?.items[0];
          setDropNotice({
            title: `Linked "${grantedDiskFolders[0].name}" (${totalLoaded} loaded, ${combinedDiskIssues.length} unreadable)`,
            message: diskPathReport
              ? 'Paths exceeded Windows 259-char limit. Backup filenames in _converted/ will be automatically shortened — click "View Examples" for before/after names.'
              : 'Some files or folders could not be read (Windows path limits, locked files, or permissions). They will be included in the end-of-conversion error report.',
            details:
              sample?.renameFrom && sample?.renameTo
                ? `Example: ${sample.renameFrom} → ${sample.renameTo}`
                : combinedDiskIssues
                    .slice(0, 3)
                    .map((e) => `${e.path}: ${e.detail}`)
                    .join(' | '),
            showPathReportButton: Boolean(diskPathReport),
          });
          if (diskPathReport && ingestResult.skippedUnsupported.length === 0) {
            setReportModal(diskPathReport);
          }
        } else if (diskPathReport) {
          const sample = diskPathReport.items[0];
          setDropNotice({
            title: diskPathReport.title,
            message:
              'Backup filenames inside _converted/ will be automatically shortened (mapped in _converted/_backup_names.txt). Click "View Examples" to see before/after names.',
            details:
              sample?.renameFrom && sample?.renameTo
                ? `Example: ${sample.renameFrom} → ${sample.renameTo}`
                : sample?.path,
            showGrantDiskAccessButton: ungrantedDiskFolders.length > 0,
            showPathReportButton: true,
          });
          if (ingestResult.skippedUnsupported.length === 0) {
            setReportModal(diskPathReport);
          }
        } else if (ungrantedDiskFolders.length > 0) {
          setDropNotice({
            title: `Linked "${grantedDiskFolders[0].name}", ${ungrantedDiskFolders.length} folder(s) need permission`,
            message:
              'Click "Grant Disk Access" to authorize write access for the remaining dropped folder(s).',
            showGrantDiskAccessButton: true,
          });
        } else {
          setDropNotice(null);
        }
        return;
      }

      if (ungrantedDiskFolders.length > 0) {
        await mergePendingDiskHandles(ungrantedDiskFolders);
      }

      let diagnostics: ScanDiagnostics | null = null;
      const ingestResult = await streamIngest(
        (pushFile, pushTextFile, pushUnsupportedFile, signal) =>
          scanCapturedDataTransfer(snapshot, {
            recompressAvif: recompressAvifRef.current,
            skipConvertedDirs: true,
            onFile: pushFile,
            onTextFile: pushTextFile,
            onUnsupportedFile: pushUnsupportedFile,
            onDiagnostics: (d) => {
              diagnostics = d;
            },
            signal,
          })
      );

      if (ingestResult.readErrorItems.length > 0) {
        registerDiskScanIssues(ingestResult.readErrorItems);
      }

      if (ingestResult.skippedUnsupported.length > 0) {
        const count = ingestResult.skippedUnsupported.length;
        setReportModal({
          variant: 'skipped',
          title: `Skipped ${count} Unsupported ${count === 1 ? 'File' : 'Files'}`,
          subtitle:
            'Non-image files (excluding .txt files used for metadata enrichment) were skipped. Enable "Copy unsupported files" to include them unchanged.',
          items: ingestResult.skippedUnsupported.map(({ discovered, detail }) => ({
            path: discovered.relativePath,
            detail,
            size: discovered.file.size,
          })),
        });
      }

      const dropPathReport = buildPathLengthReport(
        ingestResult.pathLengthSummary,
        { diskAccessMode: diskAccessOnDropRef.current }
      );
      setPathWarningReport(dropPathReport);

      const totalLoaded =
        ingestResult.addedCount + ingestResult.passthroughAddedCount;
      const finalDiag = diagnostics as ScanDiagnostics | null;
      if (totalLoaded > 0) {
        if (ungrantedDiskFolders.length > 0 && diskAccessOnDropRef.current) {
          const embedded = isEmbeddedInIframe();
          const firstName = ungrantedDiskFolders[0].name;
          setDropNotice({
            title:
              ungrantedDiskFolders.length === 1
                ? `Grant Disk Access for "${firstName}"`
                : `Grant Disk Access for ${ungrantedDiskFolders.length} Dropped Folders`,
            message: embedded
              ? 'Files were loaded in read-only mode because embedded preview iframes block folder write permission. Open in New Tab to enable Convert in Place (_converted).'
              : dropPathReport
                ? 'Files loaded in read-only mode. Long paths were also detected — click "View Examples" to see shortened _converted/ backup names.'
                : 'Files were loaded in read-only mode. Click "Grant Disk Access" to let the browser prompt for write access on the dropped folder.',
            showOpenNewTabLink: embedded,
            showGrantDiskAccessButton: !embedded,
            showPathReportButton: Boolean(dropPathReport),
          });
          if (dropPathReport && ingestResult.skippedUnsupported.length === 0) {
            setReportModal(dropPathReport);
          }
        } else if (dropPathReport) {
          const sample = dropPathReport.items[0];
          setDropNotice({
            title: dropPathReport.title,
            message:
              'Backup filenames inside _converted/ will be automatically shortened (mapped in _converted/_backup_names.txt). Click "View Examples" to see before/after names.',
            details:
              sample?.renameFrom && sample?.renameTo
                ? `Example: ${sample.renameFrom} → ${sample.renameTo}`
                : sample?.path,
            showPathReportButton: true,
          });
          if (ingestResult.skippedUnsupported.length === 0) {
            setReportModal(dropPathReport);
          }
        } else if (ingestResult.readErrors.length > 0) {
          setDropNotice({
            title: `Loaded ${totalLoaded} file(s), skipped ${ingestResult.readErrors.length} unreadable file(s)`,
            message:
              'Some files failed to read (on Windows, paths exceeding 260 characters cause NotFoundError in Chrome).',
            details: `errors=[${ingestResult.readErrors.slice(0, 3).join(' | ')}]`,
          });
        } else {
          setDropNotice(null);
        }
      } else if (ingestResult.skippedUnsupported.length > 0) {
        setDropNotice(null);
      } else if (finalDiag) {
        setDropNotice(buildEmptyDropNotice(finalDiag, ingestResult.readErrors));
      }
    },
    [
      streamIngest,
      operation.active,
      mergeLinkedDiskHandles,
      mergePendingDiskHandles,
      setPendingDiskHandles,
      registerDiskScanIssues,
    ]
  );

  const handleFileInputChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const inputEl = e.currentTarget;
    const files = inputEl.files;
    if (operation.active) {
      inputEl.value = '';
      setDropNotice({
        title: 'Operation in progress',
        message: 'Wait for the active scan or conversion to finish before adding more files.',
      });
      return;
    }

    if (!files || files.length === 0) {
      inputEl.value = '';
      setDropNotice({
        title: 'Folder picker returned 0 files',
        message:
          'The browser did not return any readable files from the selected folder. If paths exceed Windows\' 260-character limit, try moving the folder closer to the drive root (e.g. V:\\tmp\\) or dragging the files directly.',
        showAddFolderButton: true,
      });
      return;
    }

    const { images, textFiles, unsupportedFiles } = scanFileListWithSidecars(
      files,
      { recompressAvif: recompressAvifRef.current, skipConvertedDirs: true }
    );
    const totalSelected = files.length;

    try {
      if (
        images.length > 0 ||
        textFiles.length > 0 ||
        unsupportedFiles.length > 0
      ) {
        const ingestResult = await streamIngest(
          async (pushFile, pushTextFile, pushUnsupportedFile, signal) => {
            for (const txtEntry of textFiles) {
              if (signal.aborted) break;
              pushTextFile(txtEntry);
            }
            for (const entry of images) {
              if (signal.aborted) break;
              pushFile(entry);
            }
            for (const unsupEntry of unsupportedFiles) {
              if (signal.aborted) break;
              pushUnsupportedFile(unsupEntry);
            }
          }
        );

        if (ingestResult.readErrorItems.length > 0) {
          const seen = new Set(
            diskScanIssuesRef.current.map((it) => `${it.path}::${it.detail}`)
          );
          for (const err of ingestResult.readErrorItems) {
            const k = `${err.path}::${err.detail}`;
            if (!seen.has(k)) {
              seen.add(k);
              diskScanIssuesRef.current.push(err);
            }
          }
        }

        if (ingestResult.skippedUnsupported.length > 0) {
          const count = ingestResult.skippedUnsupported.length;
          setReportModal({
            variant: 'skipped',
            title: `Skipped ${count} Unsupported ${count === 1 ? 'File' : 'Files'}`,
            subtitle:
              'Non-image files (excluding .txt files used for metadata enrichment) were skipped. Enable "Copy unsupported files" to include them unchanged.',
            items: ingestResult.skippedUnsupported.map(
              ({ discovered, detail }) => ({
                path: discovered.relativePath,
                detail,
                size: discovered.file.size,
              })
            ),
          });
        }

        const pickPathReport = buildPathLengthReport(
          ingestResult.pathLengthSummary,
          { diskAccessMode: diskAccessOnDropRef.current }
        );
        setPathWarningReport(pickPathReport);

        const totalLoaded =
          ingestResult.addedCount + ingestResult.passthroughAddedCount;
        if (totalLoaded > 0) {
          if (pickPathReport) {
            const sample = pickPathReport.items[0];
            setDropNotice({
              title: pickPathReport.title,
              message:
                'Backup filenames inside _converted/ will be automatically shortened (mapped in _converted/_backup_names.txt). Click "View Examples" to see before/after names.',
              details:
                sample?.renameFrom && sample?.renameTo
                  ? `Example: ${sample.renameFrom} → ${sample.renameTo}`
                  : sample?.path,
              showPathReportButton: true,
            });
            if (ingestResult.skippedUnsupported.length === 0) {
              setReportModal(pickPathReport);
            }
          } else if (ingestResult.readErrors.length > 0) {
            setDropNotice({
              title: `Loaded ${totalLoaded} file(s), skipped ${ingestResult.readErrors.length} unreadable file(s)`,
              message:
                'Some files could not be read by Chrome (on Windows, folder + filename > 260 characters causes NotFoundError).',
              details: `errors=[${ingestResult.readErrors.slice(0, 3).join(' | ')}]`,
            });
          } else {
            setDropNotice(null);
          }
        } else if (ingestResult.skippedUnsupported.length > 0) {
          setDropNotice(null);
        } else if (images.length === 0) {
          setDropNotice({
            title: 'No supported images found in selection',
            message: `Loaded ${textFiles.length} sidecar text file(s), but none of the ${totalSelected} selected file(s) are PNG, JPEG, WebP, or AVIF images.`,
          });
        } else {
          const hasNotFound = ingestResult.readErrors.some((err) =>
            err.includes('NotFoundError')
          );
          const hasLongNames = images.some(
            (img) =>
              img.relativePath.length >= 160 || img.file.name.length >= 140
          );
          setDropNotice({
            title:
              hasNotFound && hasLongNames
                ? 'Cannot read selected files (Windows 260-char path limit)'
                : `Failed to read ${images.length} selected image(s)`,
            message:
              hasNotFound && hasLongNames
                ? 'Chrome threw NotFoundError reading files inside this folder because "folder path + filename" exceeds Windows\' 260-character MAX_PATH limit. Move the folder to a shorter path (e.g. V:\\tmp\\) or drag the image files directly into the window.'
                : 'The browser enumerated the files but could not read their contents. Try dragging the files directly instead of the folder.',
            details:
              ingestResult.readErrors.length > 0
                ? `errors=[${ingestResult.readErrors.slice(0, 3).join(' | ')}]`
                : `selected=${totalSelected} · images=${images.length}`,
            showAddFolderButton: true,
          });
        }
      } else {
        setDropNotice({
          title: 'No supported images found in selection',
          message: `Skipped ${totalSelected} file(s). Supported formats: PNG, JPEG, WebP, and AVIF.`,
        });
      }
    } finally {
      inputEl.value = '';
    }
  };

  const handleRemoveOne = (id: string) => {
    cancelThumbnailsForIds(new Set([id]));
    requestedThumbnailIdsRef.current.delete(id);
    pendingItemPatchesRef.current.delete(id);
    pendingDownloadIdsRef.current.delete(id);
    const target = itemsByIdRef.current.get(id);
    if (target) {
      revokeItemObjectUrls(target);
    }
    const next = itemsRef.current.filter((it) => it.id !== id);
    itemsByIdRef.current.delete(id);
    commitItemsArray(next, false);
    if (selectedId === id) {
      setSelectedId(next[0]?.id ?? null);
    }
  };

  const handleClearQueue = () => {
    if (flushPatchesTimerRef.current !== null) {
      window.clearTimeout(flushPatchesTimerRef.current);
      flushPatchesTimerRef.current = null;
    }
    cancelThumbnailsForIds();
    requestedThumbnailIdsRef.current.clear();
    pendingItemPatchesRef.current.clear();
    pendingDownloadIdsRef.current.clear();
    sidecarMapRef.current.clear();
    sidecarIndexRef.current = createSidecarIndex();
    unsupportedRegistryRef.current.clear();
    linkedDiskRootHandleRef.current = null;
    linkedDiskRootHandlesRef.current = [];
    setPendingDiskHandles([]);
    diskScanIssuesRef.current = [];
    setLinkedDiskFolderName(null);
    setDropNotice(null);
    setReportModal(null);
    setPathWarningReport(null);
    for (const item of itemsRef.current) {
      revokeItemObjectUrls(item);
    }
    commitItemsArray([]);
    setSelectedId(null);
    clearIdleWorkerCaches();
  };

  const refreshCacheAudit = useCallback(async () => {
    setIsRefreshingCacheAudit(true);
    try {
      const nextAudit = await collectBrowserCacheAudit(
        itemsRef.current,
        sidecarMapRef.current.values()
      );
      setCacheAudit(nextAudit);
    } finally {
      setIsRefreshingCacheAudit(false);
    }
  }, []);

  const executeClearWorkingCache = useCallback(
    async (reason: 'manual' | 'auto-24h') => {
      if (
        isOperationActiveRef.current ||
        isScanningRef.current ||
        isBatchZipActiveRef.current ||
        isBatchDiskActiveRef.current
      ) {
        return;
      }

      cancelThumbnailsForIds();
      requestedThumbnailIdsRef.current.clear();
      pendingItemPatchesRef.current.clear();
      pendingDownloadIdsRef.current.clear();
      clearEstimatorCache();
      clearIdleWorkerCaches();
      await purgeTransientBrowserOriginStores();

      const next = clearQueueWorkingBuffers(itemsRef.current);
      commitItemsArray(next);

      const now = Date.now();
      const prevMeta = loadCacheMetadata(now);
      saveCacheMetadata({
        createdAt: now,
        lastClearedAt: now,
        lastAutoPurgeAt:
          reason === 'auto-24h' ? now : prevMeta.lastAutoPurgeAt,
        ttlMs: CACHE_TTL_MS,
      });

      setCacheActionNote(
        reason === 'auto-24h'
          ? 'Working cache automatically purged after 24 hours.'
          : 'Working cache cleared (blobs, thumbnails, previews, worker WASM pools, and transient stores).'
      );
      await refreshCacheAudit();
    },
    [refreshCacheAudit]
  );

  const handleResetSavedSettings = useCallback(async () => {
    if (
      isOperationActiveRef.current ||
      isScanningRef.current ||
      isBatchZipActiveRef.current
    ) {
      return;
    }
    clearAllSettingsStorage();
    try {
      localStorage.removeItem('comfy-panel-left-collapsed');
      localStorage.removeItem('comfy-panel-right-collapsed');
    } catch {
      // ignore
    }
    setLeftPanelCollapsed(false);
    setRightPanelCollapsed(false);
    setSettings(DEFAULT_SETTINGS);
    setCacheActionNote('Saved browser settings reset to defaults.');
    await refreshCacheAudit();
  }, [refreshCacheAudit]);

  // Run 24h auto-purge check on startup, periodically every 60s, and on tab visibility restore
  useEffect(() => {
    let active = true;
    const runCheck = async () => {
      if (!active) return;
      if (
        isOperationActiveRef.current ||
        isScanningRef.current ||
        isBatchZipActiveRef.current
      ) {
        return;
      }
      const meta = loadCacheMetadata();
      if (isCacheExpired(meta)) {
        await executeClearWorkingCache('auto-24h');
      }
    };

    void purgeExpiredCacheIfNeeded().then(() => {
      if (active) {
        void refreshCacheAudit();
      }
    });

    const intervalId = window.setInterval(() => {
      void runCheck();
    }, 60_000);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void runCheck();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      active = false;
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [executeClearWorkingCache, refreshCacheAudit]);

  // Keep cache audit updated whenever queue items change or Cache modal opens
  useEffect(() => {
    if (cacheModalOpen) {
      setCacheActionNote(null);
      void refreshCacheAudit();
    }
  }, [cacheModalOpen, refreshCacheAudit]);

  const handleToggleCopyUnsupportedFiles = useCallback(
    (enabled: boolean) => {
      if (enabled && diskAccessOnDropRef.current && diskAccessSupported) {
        copyUnsupportedRef.current = false;
        setSettings((prev) =>
          prev.copyUnsupportedFiles
            ? { ...prev, copyUnsupportedFiles: false }
            : prev
        );
        return;
      }
      copyUnsupportedRef.current = enabled;
      setSettings((prev) => ({ ...prev, copyUnsupportedFiles: enabled }));

      if (enabled) {
        const existingKeys = new Set(
          itemsRef.current.map((it) => getQueueItemKey(it))
        );
        const toAdd: ImageQueueItem[] = [];
        for (const d of unsupportedRegistryRef.current.values()) {
          const k = getDiscoveredKey(d);
          if (existingKeys.has(k)) continue;
          existingKeys.add(k);
          toAdd.push(createPassthroughQueueItem(d.file, d.relativePath));
        }
        if (toAdd.length > 0) {
          const next = [...itemsRef.current, ...toAdd];
          commitItemsArray(next);
          setSelectedId((prev) => prev ?? toAdd[0].id);
        }
      } else {
        const removedIds = new Set<string>();
        const next = itemsRef.current.filter((it) => {
          if (it.itemKind === 'passthrough') {
            removedIds.add(it.id);
            pendingItemPatchesRef.current.delete(it.id);
            revokeItemObjectUrls(it);
            return false;
          }
          return true;
        });
        commitItemsArray(next);
        if (selectedId && removedIds.has(selectedId)) {
          setSelectedId(next[0]?.id ?? null);
        }
      }
    },
    [selectedId, diskAccessSupported, commitItemsArray]
  );

  const handleToggleRecompressAvif = useCallback(
    async (enabled: boolean) => {
      if (
        operation.active ||
        isScanningRef.current ||
        isBatchZipActiveRef.current ||
        isBatchDiskActiveRef.current
      ) {
        return;
      }
      recompressAvifRef.current = enabled;
      setSettings((prev) => ({ ...prev, recompressAvif: enabled }));

      if (enabled) {
        const avifEntries: Array<{ key: string; discovered: DiscoveredFile }> =
          [];
        for (const [key, d] of unsupportedRegistryRef.current.entries()) {
          if (isAvifFile(d.file)) {
            avifEntries.push({ key, discovered: d });
          }
        }
        if (avifEntries.length > 0) {
          const avifKeySet = new Set(avifEntries.map((e) => e.key));
          for (const e of avifEntries) {
            unsupportedRegistryRef.current.delete(e.key);
          }

          const next = itemsRef.current.filter((it) => {
            if (
              it.itemKind === 'passthrough' &&
              avifKeySet.has(getQueueItemKey(it))
            ) {
              pendingItemPatchesRef.current.delete(it.id);
              revokeItemObjectUrls(it);
              return false;
            }
            return true;
          });
          commitItemsArray(next);

          await streamIngest(
            async (pushFile, _pushText, _pushUnsupported, signal) => {
              for (const entry of avifEntries) {
                if (signal.aborted) break;
                pushFile(entry.discovered);
              }
            }
          );
        }

        const linkedEntries =
          linkedDiskRootHandlesRef.current.length > 0
            ? linkedDiskRootHandlesRef.current
            : linkedDiskRootHandleRef.current
              ? [
                  {
                    handle: linkedDiskRootHandleRef.current,
                    initialRelativePath: '',
                  },
                ]
              : [];

        if (linkedEntries.length > 0) {
          const existingKeys = new Set(
            itemsRef.current.map((it) => getQueueItemKey(it))
          );
          const extraScanErrors: DiskScanError[] = [];
          const resIngest = await streamIngest(
            async (pushFile, pushTextFile, _pushUnsupported, signal) => {
              for (const entry of linkedEntries) {
                if (signal.aborted) break;
                if (entry.handle.name.trim().toLowerCase() === '_converted') {
                  continue;
                }
                await scanDiskDirectoryRW(entry.handle, {
                  initialRelativePath: entry.initialRelativePath,
                  recompressAvif: true,
                  onFile: (discovered) => {
                    const key = getDiscoveredKey(discovered);
                    if (
                      isAvifFile(discovered.file) &&
                      !existingKeys.has(key)
                    ) {
                      existingKeys.add(key);
                      pushFile(discovered);
                    }
                  },
                  onTextFile: pushTextFile,
                  onError: (err) => extraScanErrors.push(err),
                  signal,
                });
              }
            }
          );
          if (extraScanErrors.length > 0 || resIngest.readErrorItems.length > 0) {
            registerDiskScanIssues([
              ...extraScanErrors,
              ...resIngest.readErrorItems,
            ]);
          }
        }
      } else {
        const existingKeys = new Set(
          itemsRef.current.map((it) => getQueueItemKey(it))
        );
        const removedIds = new Set<string>();
        const passthroughAdditions: ImageQueueItem[] = [];
        const next: ImageQueueItem[] = [];

        for (const it of itemsRef.current) {
          if (it.itemKind !== 'passthrough' && isAvifFile(it.sourceFile)) {
            removedIds.add(it.id);
            pendingItemPatchesRef.current.delete(it.id);
            requestedThumbnailIdsRef.current.delete(it.id);
            revokeItemObjectUrls(it);

            if (!it.diskHandles) {
              const discovered: DiscoveredFile = {
                file: it.sourceFile,
                relativePath: it.relativePath,
              };
              const k = getDiscoveredKey(discovered);
              unsupportedRegistryRef.current.set(k, discovered);
              if (copyUnsupportedRef.current && !existingKeys.has(k)) {
                existingKeys.add(k);
                passthroughAdditions.push(
                  createPassthroughQueueItem(
                    discovered.file,
                    discovered.relativePath
                  )
                );
              }
            }
            continue;
          }
          next.push(it);
        }

        const combined = [...next, ...passthroughAdditions];
        commitItemsArray(combined);
        if (selectedId && removedIds.has(selectedId)) {
          setSelectedId(combined[0]?.id ?? null);
        }
      }
    },
    [
      operation.active,
      selectedId,
      streamIngest,
      commitItemsArray,
      registerDiskScanIssues,
    ]
  );

  const handleSettingsChange = useCallback(
    (next: CompressionSettings) => {
      if (
        (isScanningRef.current ||
          isOperationActiveRef.current ||
          isBatchZipActiveRef.current ||
          isBatchDiskActiveRef.current) &&
        (next.avif.crf !== settings.avif.crf ||
          next.avif.qualityMode !== settings.avif.qualityMode ||
          next.avif.targetSsim !== settings.avif.targetSsim ||
          next.avif.subsample !== settings.avif.subsample)
      ) {
        notifyUserInteraction('settings', 650);
      }
      if (next.recompressAvif !== settings.recompressAvif) {
        setSettings(next);
        void handleToggleRecompressAvif(next.recompressAvif);
        return;
      }
      setSettings(next);
    },
    [
      settings.recompressAvif,
      settings.avif.crf,
      settings.avif.qualityMode,
      settings.avif.targetSsim,
      settings.avif.subsample,
      handleToggleRecompressAvif,
    ]
  );

  const handleResetSettings = useCallback(() => {
    const nextSettings: CompressionSettings = {
      ...DEFAULT_SETTINGS,
      thumbnailSize: settings.thumbnailSize,
      splitDirection: settings.splitDirection,
      copyUnsupportedFiles: settings.copyUnsupportedFiles,
      diskAccessOnDrop: settings.diskAccessOnDrop,
    };
    setSettings(nextSettings);
    if (nextSettings.recompressAvif !== settings.recompressAvif) {
      void handleToggleRecompressAvif(nextSettings.recompressAvif);
    }
  }, [
    settings.thumbnailSize,
    settings.splitDirection,
    settings.copyUnsupportedFiles,
    settings.diskAccessOnDrop,
    settings.recompressAvif,
    handleToggleRecompressAvif,
  ]);

  const convertItemWithSettings = useCallback(
    async (
      item: ImageQueueItem,
      activeSettings: CompressionSettings,
      sig: string,
      channel: 'preview' | 'batch',
      abortIfStaleSig = false
    ): Promise<{
      blob: Blob;
      format: TargetFormat;
      passthrough?: boolean;
      errorMessage?: string;
    } | null> => {
      if (item.itemKind === 'passthrough') {
        try {
          // Verify original file bytes are readable before marking copied
          const verifySlice = await item.sourceFile.slice(0, Math.min(64, item.sourceFile.size)).arrayBuffer();
          if (item.sourceFile.size > 0 && verifySlice.byteLength === 0) {
            throw new Error(`Could not read passthrough file ${item.relativePath}`);
          }
          queueItemPatch(
            item.id,
            {
              status: 'converted',
              statusMessage: undefined,
              convertedBlob: item.sourceFile,
              convertedSize: item.sourceFile.size,
              metadataVerified: true,
              settingsSignature: sig,
            },
            channel === 'preview'
          );
          if (pendingDownloadIdsRef.current.has(item.id)) {
            pendingDownloadIdsRef.current.delete(item.id);
            triggerBlobDownload(item.sourceFile, item.name);
          }
          return {
            blob: item.sourceFile,
            format: 'avif',
            passthrough: true,
          };
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Failed to read passthrough file';
          queueItemPatch(
            item.id,
            { status: 'error', statusMessage: msg },
            channel === 'preview'
          );
          return { blob: new Blob(), format: 'avif', errorMessage: msg };
        }
      }

      const batchCtx = activeBatchSettingsRef.current;
      const isolatePreview = channel === 'preview' && batchCtx !== null;
      const previewOffloadedToCpu =
        isolatePreview &&
        batchCtx.settings.engine === 'gpu' &&
        activeSettings.engine === 'gpu';
      const dispatchSettings: CompressionSettings = previewOffloadedToCpu
        ? { ...activeSettings, engine: 'cpu' }
        : activeSettings;

      if (isolatePreview) {
        queueItemPatch(
          item.id,
          {
            isPreviewing: true,
            previewError: undefined,
          },
          true
        );
      } else {
        queueItemPatch(
          item.id,
          {
            status: 'converting',
            statusMessage: undefined,
            isPreviewing: channel === 'preview',
            previewError: undefined,
          },
          channel === 'preview'
        );
      }

      const myPreviewToken =
        channel === 'preview' ? ++previewDispatchSeqRef.current : 0;
      if (channel === 'preview') {
        activePreviewMetaRef.current = { itemId: item.id, sig };
      }

      try {
        const expectedOutW = Math.max(1, item.width);
        const expectedOutH = Math.max(1, item.height);
        const expectedSrcPath =
          normalizeRelativePath(item.relativePath || item.name) || item.name;

        const convertStartMs = performance.now();
        const result = await convertImageInWorker(
          item.sourceFile,
          item.metadata,
          dispatchSettings,
          channel,
          {
            expectedName: item.name,
            expectedSize: item.sourceSize,
            expectedWidth: item.width,
            expectedHeight: item.height,
          }
        );
        if (channel === 'preview') {
          recordMeasuredThroughput(
            dispatchSettings,
            Math.max(1, item.width * item.height),
            performance.now() - convertStartMs
          );
        }

        if (result.width !== expectedOutW || result.height !== expectedOutH) {
          throw new Error(
            `Output dimension mismatch for ${expectedSrcPath}: expected ${expectedOutW}x${expectedOutH}, got ${result.width}x${result.height}`
          );
        }
        if (result.blob.size === 0) {
          throw new Error(`Encoder produced empty output for ${expectedSrcPath}`);
        }

        if (abortIfStaleSig && sig !== latestSigRef.current) {
          if (isolatePreview) {
            queueItemPatch(item.id, { isPreviewing: false }, true);
          } else {
            const latest = itemsByIdRef.current.get(item.id) ?? item;
            queueItemPatch(
              item.id,
              {
                isPreviewing: false,
                status: latest.convertedUrl
                  ? latest.statusMessage
                    ? 'warning'
                    : 'converted'
                  : 'idle',
              },
              channel === 'preview'
            );
          }
          return null;
        }
        const nextUrl = URL.createObjectURL(result.blob);

        if (isolatePreview) {
          queueItemPatch(
            item.id,
            {
              isPreviewing: false,
              previewUrl: nextUrl,
              previewFormat: result.format,
              previewSize: result.blob.size,
              previewWidth: result.width,
              previewHeight: result.height,
              previewQualityMetrics: result.qualityMetrics,
              previewVerified: result.metadataVerified,
              previewSettingsSignature: sig,
              previewError: undefined,
              previewEngineFallback: previewOffloadedToCpu,
            },
            true
          );
        } else {
          const latest = itemsByIdRef.current.get(item.id) ?? item;
          const keepSeparatePreview =
            channel === 'batch' &&
            (Boolean(latest.isPreviewing) ||
              Boolean(
                latest.previewUrl &&
                  latest.previewSettingsSignature &&
                  latest.previewSettingsSignature !== sig
              ));

          queueItemPatch(
            item.id,
            {
              status: result.warningMessage ? 'warning' : 'converted',
              statusMessage: result.warningMessage,
              convertedBlob: result.blob,
              convertedUrl: nextUrl,
              convertedFormat: result.format,
              convertedSize: result.blob.size,
              convertedWidth: result.width,
              convertedHeight: result.height,
              qualityMetrics: result.qualityMetrics,
              metadataVerified: result.metadataVerified,
              settingsSignature: sig,
              ...(keepSeparatePreview
                ? {}
                : {
                    isPreviewing: false,
                    previewUrl: undefined,
                    previewFormat: undefined,
                    previewSize: undefined,
                    previewWidth: undefined,
                    previewHeight: undefined,
                    previewVerified: undefined,
                    previewQualityMetrics: undefined,
                    previewSettingsSignature: undefined,
                    previewError: undefined,
                    previewEngineFallback: undefined,
                  }),
            },
            channel === 'preview'
          );
        }

        if (!isolatePreview && pendingDownloadIdsRef.current.has(item.id)) {
          pendingDownloadIdsRef.current.delete(item.id);
          const outName = replaceExtension(item.name, result.format);
          triggerBlobDownload(result.blob, outName);
        }

        return { blob: result.blob, format: result.format };
      } catch (err) {
        if (!isolatePreview) {
          pendingDownloadIdsRef.current.delete(item.id);
        }
        const latest = itemsByIdRef.current.get(item.id) ?? item;
        if (
          err instanceof BatchCancelledError ||
          (channel === 'batch' && cancelBatchRef.current)
        ) {
          if (isolatePreview) {
            queueItemPatch(item.id, { isPreviewing: false }, true);
          } else {
            queueItemPatch(
              item.id,
              {
                isPreviewing: false,
                status: latest.convertedUrl
                  ? latest.statusMessage
                    ? 'warning'
                    : 'converted'
                  : 'idle',
              },
              channel === 'preview'
            );
          }
          return null;
        }
        if (abortIfStaleSig && sig !== latestSigRef.current) {
          if (isolatePreview) {
            queueItemPatch(item.id, { isPreviewing: false }, true);
          } else {
            queueItemPatch(
              item.id,
              {
                isPreviewing: false,
                status: latest.convertedUrl
                  ? latest.statusMessage
                    ? 'warning'
                    : 'converted'
                  : 'idle',
              },
              channel === 'preview'
            );
          }
          return null;
        }
        const msg =
          err instanceof Error ? err.message : 'Failed to encode image';
        if (isolatePreview) {
          queueItemPatch(
            item.id,
            {
              isPreviewing: false,
              previewError: msg,
              previewSettingsSignature: sig,
            },
            true
          );
        } else {
          queueItemPatch(
            item.id,
            {
              isPreviewing: false,
              status: 'error',
              statusMessage: msg,
              previewError: msg,
              settingsSignature: sig,
            },
            channel === 'preview'
          );
        }
        return { blob: new Blob(), format: 'avif', errorMessage: msg };
      } finally {
        if (
          channel === 'preview' &&
          previewDispatchSeqRef.current === myPreviewToken
        ) {
          activePreviewMetaRef.current = null;
        }
      }
    },
    [queueItemPatch]
  );

  const handleConvertSingle = async (item: ImageQueueItem) => {
    if (item.itemKind === 'passthrough') return;
    if (
      isScanningRef.current ||
      isOperationActiveRef.current ||
      isBatchZipActiveRef.current ||
      isBatchDiskActiveRef.current
    ) {
      notifyUserInteraction('preview', 350);
    }
    const sig = getSettingsSignature(effectiveSettings);
    await convertItemWithSettings(item, effectiveSettings, sig, 'preview', true);
  };

  const hydrateMovedDiskItem = useCallback(
    async (item: ImageQueueItem, forceBackupRefresh = false) => {
      if (
        item.diskExportState !== 'moved_and_written' ||
        !item.diskHandles?.parentDirHandle
      ) {
        return;
      }
      if (inFlightDiskHydrateIdsRef.current.has(item.id)) return;

      const needBackup =
        forceBackupRefresh || !refreshedBackupSourceIdsRef.current.has(item.id);
      const needOutput = !item.convertedUrl;
      if (!needBackup && !needOutput) return;

      inFlightDiskHydrateIdsRef.current.add(item.id);
      try {
        const { backupFile, outputFile } = await readDiskBackupAndOutputFiles({
          parentDirHandle: item.diskHandles.parentDirHandle,
          backupPath: item.diskConvertedBackupPath,
          outputPath: item.diskOutputPath,
          readBackup: needBackup,
          readOutput: needOutput,
        });

        const patch: Partial<ImageQueueItem> = {};
        if (needBackup) {
          refreshedBackupSourceIdsRef.current.add(item.id);
        }
        if (backupFile) {
          patch.sourceFile = backupFile;
          patch.sourceUrl = URL.createObjectURL(backupFile);
        }
        if (outputFile) {
          const latest = itemsByIdRef.current.get(item.id);
          if (!latest?.convertedUrl) {
            patch.convertedBlob = outputFile;
            patch.convertedUrl = URL.createObjectURL(outputFile);
            patch.convertedSize = outputFile.size;
            patch.convertedFormat = 'avif';
            patch.convertedWidth = latest?.width ?? item.width;
            patch.convertedHeight = latest?.height ?? item.height;
          }
        }
        if (Object.keys(patch).length > 0) {
          queueItemPatch(item.id, patch, true);
        }
      } finally {
        inFlightDiskHydrateIdsRef.current.delete(item.id);
      }
    },
    [queueItemPatch]
  );

  // Hydrate moved original backup (_converted/) and released converted output from disk when selecting an already-converted item
  const selectedDiskExportState = selectedId
    ? itemsByIdRef.current.get(selectedId)?.diskExportState
    : undefined;
  useEffect(() => {
    if (!selectedId || selectedDiskExportState !== 'moved_and_written') return;
    const target = itemsByIdRef.current.get(selectedId);
    if (!target) return;
    if (
      !target.convertedUrl ||
      !refreshedBackupSourceIdsRef.current.has(target.id)
    ) {
      void hydrateMovedDiskItem(target, false);
    }
  }, [selectedId, selectedDiskExportState, hydrateMovedDiskItem]);

  // Automatically compress selected image in background worker whenever selected image or settings change (including live during batch processing)
  const currentSettingsSig = getSettingsSignature(effectiveSettings);
  useEffect(() => {
    if (!selectedId) return;
    const target = itemsByIdRef.current.get(selectedId);
    if (!target || target.itemKind === 'passthrough') return;
    const activePreview = activePreviewMetaRef.current;
    if (
      target.isPreviewing &&
      activePreview?.itemId === selectedId &&
      activePreview?.sig === currentSettingsSig
    ) {
      return;
    }

    const batchCtx = activeBatchSettingsRef.current;
    if (
      target.status === 'converting' &&
      (batchCtx
        ? batchCtx.sig === currentSettingsSig
        : activePreview?.itemId === selectedId &&
          activePreview?.sig === currentSettingsSig)
    ) {
      return;
    }

    if (target.convertedUrl && target.settingsSignature === currentSettingsSig) {
      if (target.previewUrl || target.previewError) {
        queueItemPatch(
          target.id,
          {
            previewUrl: undefined,
            previewFormat: undefined,
            previewSize: undefined,
            previewWidth: undefined,
            previewHeight: undefined,
            previewVerified: undefined,
            previewQualityMetrics: undefined,
            previewSettingsSignature: undefined,
            previewError: undefined,
            previewEngineFallback: undefined,
          },
          true
        );
      }
      return;
    }

    if (
      (target.previewUrl &&
        target.previewSettingsSignature === currentSettingsSig) ||
      (target.previewError &&
        target.previewSettingsSignature === currentSettingsSig) ||
      (!batchCtx &&
        target.status === 'error' &&
        target.settingsSignature === currentSettingsSig) ||
      (target.diskExportState === 'moved_and_written' &&
        !target.previewUrl &&
        target.settingsSignature === currentSettingsSig)
    ) {
      return;
    }

    const hasExistingVisual = Boolean(target.previewUrl || target.convertedUrl);
    const delay = hasExistingVisual ? 200 : 40;
    const timer = window.setTimeout(() => {
      const latest = itemsByIdRef.current.get(selectedId);
      if (!latest || latest.itemKind === 'passthrough') {
        return;
      }
      const latestPreview = activePreviewMetaRef.current;
      if (
        latest.isPreviewing &&
        latestPreview?.itemId === selectedId &&
        latestPreview?.sig === currentSettingsSig
      ) {
        return;
      }
      const latestBatchCtx = activeBatchSettingsRef.current;
      if (
        latest.status === 'converting' &&
        (latestBatchCtx
          ? latestBatchCtx.sig === currentSettingsSig
          : latestPreview?.itemId === selectedId &&
            latestPreview?.sig === currentSettingsSig)
      ) {
        return;
      }
      if (
        (latest.convertedUrl &&
          latest.settingsSignature === currentSettingsSig) ||
        (latest.previewUrl &&
          latest.previewSettingsSignature === currentSettingsSig) ||
        (latest.previewError &&
          latest.previewSettingsSignature === currentSettingsSig) ||
        (!latestBatchCtx &&
          latest.status === 'error' &&
          latest.settingsSignature === currentSettingsSig) ||
        (latest.diskExportState === 'moved_and_written' &&
          !latest.convertedUrl &&
          !latest.previewUrl &&
          latest.settingsSignature === currentSettingsSig)
      ) {
        return;
      }
      void convertItemWithSettings(
        latest,
        effectiveSettings,
        currentSettingsSig,
        'preview',
        true
      );
    }, delay);

    return () => window.clearTimeout(timer);
  }, [
    selectedId,
    currentSettingsSig,
    items.length,
    convertItemWithSettings,
    effectiveSettings,
    queueItemPatch,
  ]);

  const handleConvertAll = async () => {
    if (operation.active || items.length === 0) return;

    const batchSettings: CompressionSettings = {
      ...effectiveSettings,
      avif: { ...effectiveSettings.avif },
    };
    const sig = getSettingsSignature(batchSettings);
    const staleOrPending = items.filter((it) => {
      if (it.itemKind === 'passthrough') {
        return it.status !== 'converted' || !it.convertedBlob;
      }
      return (
        (it.status !== 'converted' && it.status !== 'warning') ||
        it.settingsSignature !== sig
      );
    });
    const targets = staleOrPending.length > 0 ? staleOrPending : items;
    const targetIds = new Set(targets.map((t) => t.id));
    const batchErrors = new Map<string, string>();
    const verifiedSuccessIds = new Set<string>();

    cancelBatchRef.current = false;

    const nextQueued = itemsRef.current.map((it) =>
      targetIds.has(it.id)
        ? { ...it, status: 'queued' as const, statusMessage: undefined }
        : it
    );
    commitItemsArray(nextQueued);

    let completed = 0;
    const total = targets.length;
    const totalPixels = targets.reduce(
      (sum, it) => sum + Math.max(1, it.width * it.height),
      0
    );
    let completedPixels = 0;
    let processedSourceBytes = 0;
    let processedOutputBytes = 0;
    const startedAt = Date.now();
    const workerCount = Math.min(batchSettings.concurrency, targets.length);
    const etaEstimator = new ProgressiveEtaEstimator(
      batchSettings,
      workerCount,
      startedAt
    );
    let currentFileName = targets[0]?.name || '';

    const computeTiming = () =>
      etaEstimator.estimate(
        totalPixels,
        completedPixels,
        Math.max(0, total - completed)
      );

    const initialTiming = computeTiming();
    setOperation({
      active: true,
      kind: 'converting',
      label: `Converting (${batchSettings.engine.toUpperCase()}) to AVIF`,
      completed: 0,
      total,
      currentFileName,
      startedAt,
      elapsedSeconds: initialTiming.elapsedSeconds,
      etaSeconds: initialTiming.etaSeconds,
    });

    const etaTimer = window.setInterval(() => {
      if (cancelBatchRef.current) return;
      const { elapsedSeconds, etaSeconds } = computeTiming();
      setOperation((prev) =>
        prev.active && prev.kind === 'converting'
          ? {
              ...prev,
              completed,
              currentFileName,
              elapsedSeconds,
              etaSeconds,
              processedSourceBytes,
              processedOutputBytes,
            }
          : prev
      );
    }, 500);

    let cursor = 0;
    const startedIds = new Set<string>();
    const pendingById = new Map<string, ImageQueueItem>();
    for (const t of targets) {
      pendingById.set(t.id, t);
    }
    const takeNextTarget = (): ImageQueueItem | undefined => {
      const selId = selectedIdRef.current;
      if (selId && !startedIds.has(selId) && pendingById.has(selId)) {
        const prioritized = pendingById.get(selId)!;
        pendingById.delete(selId);
        startedIds.add(selId);
        return prioritized;
      }
      while (cursor < targets.length) {
        const candidate = targets[cursor++];
        if (!candidate || startedIds.has(candidate.id)) continue;
        pendingById.delete(candidate.id);
        startedIds.add(candidate.id);
        return candidate;
      }
      return undefined;
    };

    let lastOpUiUpdateTs = 0;

    const pushBatchProgressUi = (force = false) => {
      if (cancelBatchRef.current) return;
      const now = performance.now();
      if (!force && now - lastOpUiUpdateTs < 120) return;
      lastOpUiUpdateTs = now;
      const { elapsedSeconds, etaSeconds } = computeTiming();
      setOperation((prev) =>
        prev.active && prev.kind === 'converting'
          ? {
              ...prev,
              completed,
              currentFileName,
              elapsedSeconds,
              etaSeconds,
              processedSourceBytes,
              processedOutputBytes,
            }
          : prev
      );
    };

    const runWorker = async () => {
      while (!cancelBatchRef.current) {
        const rawTarget = takeNextTarget();
        if (!rawTarget) break;
        const target = itemsByIdRef.current.get(rawTarget.id) ?? rawTarget;

        currentFileName = target.name;
        pushBatchProgressUi(false);

        const itemStartMs = performance.now();
        const res = await convertItemWithSettings(
          target,
          batchSettings,
          sig,
          'batch'
        );
        const itemDurationMs = performance.now() - itemStartMs;
        if (res && !res.errorMessage && (res.passthrough || res.blob.size > 0)) {
          verifiedSuccessIds.add(target.id);
          if (!res.passthrough && res.blob.size > 0) {
            processedSourceBytes += target.sourceSize;
            processedOutputBytes += res.blob.size;
            etaEstimator.recordImageComplete(
              Math.max(1, target.width * target.height),
              itemDurationMs
            );
          }
        } else if (res?.errorMessage) {
          batchErrors.set(target.id, res.errorMessage);
        } else if (!cancelBatchRef.current) {
          batchErrors.set(target.id, 'Conversion did not produce an output');
        }
        completed++;
        completedPixels += Math.max(1, target.width * target.height);
        currentFileName = target.name;
        pushBatchProgressUi(completed === total);
      }
    };

    activeBatchSettingsRef.current = { settings: batchSettings, sig };
    setBatchConversionPriority(true);
    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    } finally {
      window.clearInterval(etaTimer);
      activeBatchSettingsRef.current = null;
      setBatchConversionPriority(false);
    }

    flushPendingItemPatches();

    // Revert any unstarted or interrupted items back cleanly if user cancelled
    if (cancelBatchRef.current) {
      const next = itemsRef.current.map((it) =>
        it.status === 'queued' || it.status === 'converting'
          ? {
              ...it,
              status: it.convertedUrl
                ? it.statusMessage
                  ? ('warning' as const)
                  : ('converted' as const)
                : ('idle' as const),
            }
          : it
      );
      commitItemsArray(next);
    } else {
      // Post-conversion completeness check over all items in queue
      const issues: ReportListItem[] = [];
      for (const it of itemsRef.current) {
        const path = normalizeRelativePath(it.relativePath || it.name) || it.name;
        const recordedErr = batchErrors.get(it.id);
        if (recordedErr) {
          issues.push({ path, detail: recordedErr, size: it.sourceSize });
          continue;
        }
        if (it.itemKind === 'passthrough') {
          if (
            !verifiedSuccessIds.has(it.id) &&
            (it.status !== 'converted' || !it.convertedBlob)
          ) {
            issues.push({
              path,
              detail: it.statusMessage || 'Passthrough file was not copied cleanly',
              size: it.sourceSize,
            });
          }
          continue;
        }

        const expectedW = Math.max(1, it.width);
        const expectedH = Math.max(1, it.height);

        if (it.status === 'error') {
          issues.push({
            path,
            detail: it.statusMessage || 'Conversion failed',
            size: it.sourceSize,
          });
        } else if (
          (it.status !== 'converted' && it.status !== 'warning') ||
          !it.convertedBlob ||
          it.convertedBlob.size === 0 ||
          it.settingsSignature !== sig
        ) {
          if (!verifiedSuccessIds.has(it.id)) {
            issues.push({
              path,
              detail:
                it.statusMessage ||
                `Not converted cleanly (status: ${it.status})`,
              size: it.sourceSize,
            });
          }
        } else if (
          it.convertedWidth !== expectedW ||
          it.convertedHeight !== expectedH
        ) {
          issues.push({
            path,
            detail: `Dimension mismatch: expected ${expectedW}x${expectedH}, got ${it.convertedWidth ?? '?'}x${it.convertedHeight ?? '?'}`,
            size: it.sourceSize,
          });
        }
      }

      const allIssues = [...diskScanIssuesRef.current, ...issues];
      if (allIssues.length > 0) {
        setReportModal({
          variant: 'verification-error',
          title: `Conversion Incomplete (${allIssues.length} issue${allIssues.length === 1 ? '' : 's'})`,
          subtitle:
            'Some files failed verification, were unreadable on disk, or were not converted. Review the errors below before discarding originals.',
          items: allIssues,
        });
      }
    }

    setOperation(IDLE_OPERATION);
  };

  const handleConvertAndDownloadAll = async () => {
    const canStartDuringScan =
      isScanningRef.current || operation.kind === 'scanning';
    if (
      isBatchZipActiveRef.current ||
      (operation.active && !canStartDuringScan) ||
      itemsRef.current.length === 0
    ) {
      return;
    }

    isBatchZipActiveRef.current = true;
    setIsBatchZipActive(true);
    cancelBatchRef.current = false;

    const batchSettings: CompressionSettings = {
      ...effectiveSettings,
      avif: { ...effectiveSettings.avif },
    };
    const sig = getSettingsSignature(batchSettings);

    let zipSession: ZipStreamSession | null = null;
    try {
      zipSession = await createZipStreamSession();
      zipSessionRef.current = zipSession;
      auditBeginBatch('zip');
    } catch (err) {
      isBatchZipActiveRef.current = false;
      setIsBatchZipActive(false);
      setReportModal({
        variant: 'verification-error',
        title: 'ZIP Packaging Failed to Start',
        subtitle: 'Could not initialize the archive worker for export.',
        items: [
          {
            path: 'archive.zip',
            detail: err instanceof Error ? err.message : 'Worker initialization failed',
          },
        ],
      });
      return;
    }

    const zipAddPromises: Promise<void>[] = [];
    const expectedZipTargetsById = new Map<
      string,
      {
        itemId: string;
        sourcePath: string;
        targetPath: string;
        writtenPath?: string;
      }
    >();
    const batchErrors = new Map<string, string>();
    const zipWriteErrors = new Map<string, string>();
    const verifiedConvertedIds = new Set<string>();

    const queueZipEntry = (
      item: ImageQueueItem,
      blob: Blob,
      format: TargetFormat,
      isPassthrough = false
    ) => {
      if (!zipSession || cancelBatchRef.current) return;
      const cleanSrcPath =
        normalizeRelativePath(item.relativePath || item.name) || item.name;
      const outPath = isPassthrough
        ? cleanSrcPath
        : replaceExtension(cleanSrcPath, format);

      if (getParentDirectory(outPath) !== getParentDirectory(cleanSrcPath)) {
        const msg = `Target folder invariant violation: "${cleanSrcPath}" -> "${outPath}"`;
        zipWriteErrors.set(item.id, msg);
        return;
      }

      const record: {
        itemId: string;
        sourcePath: string;
        targetPath: string;
        writtenPath?: string;
      } = {
        itemId: item.id,
        sourcePath: cleanSrcPath,
        targetPath: outPath,
      };
      expectedZipTargetsById.set(item.id, record);

      zipAddPromises.push(
        zipSession
          .addFile(outPath, blob, item.sourceFile.lastModified)
          .then((writtenPath) => {
            record.writtenPath = writtenPath;
            auditRecordFirstBatchOutput();
            if (
              !isPassthrough &&
              itemsRef.current.length > 250 &&
              item.id !== selectedIdRef.current
            ) {
              queueItemPatch(item.id, {
                convertedBlob: undefined,
                convertedUrl: undefined,
                previewUrl: undefined,
              });
            }
          })
          .catch((err) => {
            if (!cancelBatchRef.current) {
              zipWriteErrors.set(
                item.id,
                err instanceof Error ? err.message : 'ZIP write failed'
              );
            }
          })
      );
    };

    const handledIds = new Set<string>();
    const pendingConvertQueue: ImageQueueItem[] = [];
    const startedZipIds = new Set<string>();
    const pendingZipById = new Map<string, ImageQueueItem>();
    let pendingConvertCursor = 0;
    let scanCursor = 0;
    let discoveredTargetCount = 0;
    let packedReadyCount = 0;
    let totalPixels = 0;
    let completed = 0;
    let completedPixels = 0;
    let processedSourceBytes = 0;
    let processedOutputBytes = 0;
    let activeConvertWorkers = 0;
    const startedAt = Date.now();
    let currentFileName = '';

    const collectNewItems = () => {
      const list = itemsRef.current;
      const newlyQueuedIds: string[] = [];
      while (scanCursor < list.length) {
        const it = list[scanCursor++];
        if (handledIds.has(it.id)) continue;
        handledIds.add(it.id);

        if (it.itemKind === 'passthrough') {
          if (it.status === 'converted' && it.convertedBlob) {
            packedReadyCount++;
            verifiedConvertedIds.add(it.id);
            queueZipEntry(it, it.convertedBlob, 'avif', true);
          } else {
            pendingConvertQueue.push(it);
            pendingZipById.set(it.id, it);
            discoveredTargetCount++;
            if (!currentFileName) currentFileName = it.name;
            newlyQueuedIds.push(it.id);
          }
          continue;
        }

        if (
          (it.status === 'converted' || it.status === 'warning') &&
          it.settingsSignature === sig &&
          it.convertedBlob &&
          it.convertedFormat
        ) {
          const expectedW = Math.max(1, it.width);
          const expectedH = Math.max(1, it.height);
          if (
            it.convertedWidth === expectedW &&
            it.convertedHeight === expectedH &&
            it.convertedBlob.size > 0
          ) {
            packedReadyCount++;
            verifiedConvertedIds.add(it.id);
            queueZipEntry(it, it.convertedBlob, it.convertedFormat, false);
            continue;
          }
        }

        pendingConvertQueue.push(it);
        pendingZipById.set(it.id, it);
        discoveredTargetCount++;
        totalPixels += Math.max(1, it.width * it.height);
        if (!currentFileName) currentFileName = it.name;
        newlyQueuedIds.push(it.id);
      }

      if (newlyQueuedIds.length > 0) {
        for (const qid of newlyQueuedIds) {
          queueItemPatch(qid, { status: 'queued', statusMessage: undefined });
        }
        flushPendingItemPatches();
      }
    };

    const takeNextZipTarget = (): ImageQueueItem | undefined => {
      const selId = selectedIdRef.current;
      if (selId && !startedZipIds.has(selId) && pendingZipById.has(selId)) {
        const prioritized = pendingZipById.get(selId)!;
        pendingZipById.delete(selId);
        startedZipIds.add(selId);
        return prioritized;
      }
      while (pendingConvertCursor < pendingConvertQueue.length) {
        const candidate = pendingConvertQueue[pendingConvertCursor++];
        pendingConvertQueue[pendingConvertCursor - 1] = undefined!;
        if (!candidate || startedZipIds.has(candidate.id)) continue;
        pendingZipById.delete(candidate.id);
        startedZipIds.add(candidate.id);
        return candidate;
      }
      return undefined;
    };

    collectNewItems();

    const workerCount = Math.max(1, batchSettings.concurrency);
    const etaEstimator = new ProgressiveEtaEstimator(
      batchSettings,
      workerCount,
      startedAt
    );

    const computeTiming = () =>
      etaEstimator.estimate(
        totalPixels,
        completedPixels,
        Math.max(0, discoveredTargetCount - completed)
      );

    let lastZipOpUiUpdateTs = 0;
    const updateConvertingOperation = (waitingForScan = false, force = false) => {
      if (cancelBatchRef.current) return;
      const now = performance.now();
      if (!force && !waitingForScan && now - lastZipOpUiUpdateTs < 120) {
        return;
      }
      lastZipOpUiUpdateTs = now;
      const { elapsedSeconds, etaSeconds } = computeTiming();
      const totalForBar = Math.max(1, discoveredTargetCount);
      setOperation({
        active: true,
        kind: 'converting',
        label: waitingForScan
          ? `Waiting for remaining files to load (${batchSettings.engine.toUpperCase()})`
          : isScanningRef.current
            ? `Converting & loading files (${batchSettings.engine.toUpperCase()})`
            : `Converting & packing ZIP (${batchSettings.engine.toUpperCase()})`,
        completed,
        total: discoveredTargetCount > 0 ? totalForBar : 0,
        currentFileName,
        startedAt,
        elapsedSeconds,
        etaSeconds,
        processedSourceBytes,
        processedOutputBytes,
      });
    };

    const verifyAndReportPostZip = (
      zipRes: { entriesCount: number; writtenPaths: string[] } | null,
      zipFatalError?: string
    ) => {
      const issues: ReportListItem[] = [];
      const writtenPathSet = new Set(zipRes?.writtenPaths ?? []);

      for (const it of itemsRef.current) {
        const cleanSrcPath =
          normalizeRelativePath(it.relativePath || it.name) || it.name;
        const bErr = batchErrors.get(it.id);
        if (bErr) {
          issues.push({ path: cleanSrcPath, detail: bErr, size: it.sourceSize });
          continue;
        }
        const zErr = zipWriteErrors.get(it.id);
        if (zErr) {
          issues.push({ path: cleanSrcPath, detail: zErr, size: it.sourceSize });
          continue;
        }

        if (it.itemKind !== 'passthrough') {
          const expectedW = Math.max(1, it.width);
          const expectedH = Math.max(1, it.height);
          if (!verifiedConvertedIds.has(it.id)) {
            if (it.status === 'error') {
              issues.push({
                path: cleanSrcPath,
                detail: it.statusMessage || 'Conversion failed',
                size: it.sourceSize,
              });
              continue;
            }
            if (
              (it.status !== 'converted' && it.status !== 'warning') ||
              !it.convertedBlob ||
              it.convertedBlob.size === 0 ||
              it.settingsSignature !== sig
            ) {
              issues.push({
                path: cleanSrcPath,
                detail:
                  it.statusMessage ||
                  `Not converted cleanly (status: ${it.status})`,
                size: it.sourceSize,
              });
              continue;
            }
            if (it.convertedWidth !== expectedW || it.convertedHeight !== expectedH) {
              issues.push({
                path: cleanSrcPath,
                detail: `Dimension mismatch: expected ${expectedW}x${expectedH}, got ${it.convertedWidth ?? '?'}x${it.convertedHeight ?? '?'}`,
                size: it.sourceSize,
              });
              continue;
            }
          }
        }

        const expectedRec = expectedZipTargetsById.get(it.id);
        if (!expectedRec) {
          issues.push({
            path: cleanSrcPath,
            detail: 'File was not queued into the ZIP archive',
            size: it.sourceSize,
          });
        } else if (zipRes) {
          if (
            !expectedRec.writtenPath ||
            !writtenPathSet.has(expectedRec.writtenPath)
          ) {
            issues.push({
              path: cleanSrcPath,
              detail: `Missing in finalized ZIP archive (expected "${expectedRec.targetPath}")`,
              size: it.sourceSize,
            });
          } else if (
            getParentDirectory(expectedRec.writtenPath) !==
            getParentDirectory(cleanSrcPath)
          ) {
            issues.push({
              path: cleanSrcPath,
              detail: `Directory mismatch in ZIP: "${expectedRec.writtenPath}"`,
              size: it.sourceSize,
            });
          }
        }
      }

      if (zipFatalError) {
        issues.push({
          path: 'archive.zip',
          detail: `Archive finalization error: ${zipFatalError}`,
        });
      } else if (zipRes && zipRes.entriesCount < itemsRef.current.length && issues.length === 0) {
        issues.push({
          path: 'archive.zip',
          detail: `Archive contains ${zipRes.entriesCount} entries for ${itemsRef.current.length} queue items`,
        });
      }

      const allIssues = [...diskScanIssuesRef.current, ...issues];
      if (allIssues.length > 0) {
        setReportModal({
          variant: 'verification-error',
          title: `Conversion / Export Issues (${allIssues.length} issue${allIssues.length === 1 ? '' : 's'})`,
          subtitle:
            'Some files could not be read, failed conversion, or failed ZIP verification. Review the affected files below.',
          items: allIssues,
        });
      }
    };

    if (
      discoveredTargetCount === 0 &&
      !isScanningRef.current &&
      activeScanPromiseRef.current === null
    ) {
      setOperation({
        active: true,
        kind: 'zipping',
        label: 'Packaging STORE ZIP archive',
        completed: packedReadyCount,
        total: packedReadyCount,
        currentFileName: '',
      });
      try {
        await Promise.all(zipAddPromises);
        if (!cancelBatchRef.current) {
          const zStart = performance.now();
          const zipRes = await zipSession.finalize();
          auditFinishBatch(performance.now() - zStart);
          if (zipRes.entriesCount > 0) {
            const stamp = new Date().toISOString().slice(0, 10);
            triggerBlobDownload(zipRes.blob, `comfyui-converted-${stamp}.zip`);
          }
          verifyAndReportPostZip(zipRes);
        } else {
          auditFinishBatch();
        }
      } catch (err) {
        auditFinishBatch();
        if (!cancelBatchRef.current) {
          verifyAndReportPostZip(
            null,
            err instanceof Error ? err.message : 'ZIP finalization failed'
          );
        }
      } finally {
        zipSessionRef.current = null;
        isBatchZipActiveRef.current = false;
        setIsBatchZipActive(false);
        setOperation(IDLE_OPERATION);
      }
      return;
    }

    updateConvertingOperation(false, true);

    const etaTimer = window.setInterval(() => {
      if (cancelBatchRef.current) return;
      const waiting =
        activeConvertWorkers === 0 &&
        pendingZipById.size === 0 &&
        (isScanningRef.current || activeScanPromiseRef.current !== null);
      updateConvertingOperation(waiting, true);
    }, 500);

    const waitForScanOrCancel = () =>
      new Promise<void>((resolve) => {
        if (cancelBatchRef.current) {
          resolve();
          return;
        }
        scanWaitersRef.current.add(resolve);
      });

    const runWorker = async () => {
      while (!cancelBatchRef.current) {
        collectNewItems();
        const queuedItem = takeNextZipTarget();
        if (queuedItem) {
          // Read latest item object from itemsByIdRef so late-arriving sidecars are always included
          const target = itemsByIdRef.current.get(queuedItem.id) ?? queuedItem;
          activeConvertWorkers++;
          currentFileName = target.name;
          updateConvertingOperation(false);

          try {
            const itemStartMs = performance.now();
            const res = await convertItemWithSettings(
              target,
              batchSettings,
              sig,
              'batch'
            );
            const itemDurationMs = performance.now() - itemStartMs;
            if (
              res &&
              !res.errorMessage &&
              (res.passthrough || res.blob.size > 0) &&
              !cancelBatchRef.current
            ) {
              verifiedConvertedIds.add(target.id);
              if (!res.passthrough && res.blob.size > 0) {
                processedSourceBytes += target.sourceSize;
                processedOutputBytes += res.blob.size;
                etaEstimator.recordImageComplete(
                  Math.max(1, target.width * target.height),
                  itemDurationMs
                );
              }
              queueZipEntry(
                target,
                res.blob,
                res.format,
                Boolean(res.passthrough)
              );
            } else if (res?.errorMessage && !cancelBatchRef.current) {
              batchErrors.set(target.id, res.errorMessage);
            } else if (!cancelBatchRef.current) {
              batchErrors.set(target.id, 'Conversion returned no output');
            }
          } finally {
            completed++;
            if (target.itemKind !== 'passthrough') {
              completedPixels += Math.max(1, target.width * target.height);
            }
            activeConvertWorkers--;
            currentFileName = target.name;
            updateConvertingOperation(false);
          }
          continue;
        }

        if (isScanningRef.current || activeScanPromiseRef.current !== null) {
          if (activeConvertWorkers === 0) {
            updateConvertingOperation(true);
          }
          await waitForScanOrCancel();
          continue;
        }

        collectNewItems();
        if (pendingZipById.size === 0) {
          break;
        }
      }
    };

    activeBatchSettingsRef.current = { settings: batchSettings, sig };
    setBatchConversionPriority(true);
    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      // Final safety barrier: if scan is somehow still settling, await it and convert any stragglers
      while (
        !cancelBatchRef.current &&
        (isScanningRef.current || activeScanPromiseRef.current !== null)
      ) {
        if (activeScanPromiseRef.current) {
          await activeScanPromiseRef.current;
        }
        collectNewItems();
        if (pendingZipById.size > 0) {
          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        } else {
          break;
        }
      }

      if (!cancelBatchRef.current) {
        collectNewItems();
        if (pendingZipById.size > 0) {
          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        }
      }
    } finally {
      window.clearInterval(etaTimer);
      activeBatchSettingsRef.current = null;
      setBatchConversionPriority(false);
    }

    flushPendingItemPatches();

    if (cancelBatchRef.current) {
      auditFinishBatch();
      zipSession.abort();
      zipSessionRef.current = null;
      isBatchZipActiveRef.current = false;
      setIsBatchZipActive(false);
      const next = itemsRef.current.map((it) =>
        it.status === 'queued' || it.status === 'converting'
          ? {
              ...it,
              status: it.convertedUrl
                ? it.statusMessage
                  ? ('warning' as const)
                  : ('converted' as const)
                : ('idle' as const),
            }
          : it
      );
      commitItemsArray(next);
      setOperation(IDLE_OPERATION);
      return;
    }

    try {
      setOperation({
        active: true,
        kind: 'zipping',
        label: 'Finalizing STORE ZIP archive',
        completed: itemsRef.current.length,
        total: itemsRef.current.length,
        currentFileName: '',
      });
      await Promise.all(zipAddPromises);
      const zStart = performance.now();
      const zipRes = await zipSession.finalize();
      auditFinishBatch(performance.now() - zStart);
      if (zipRes.entriesCount > 0) {
        const stamp = new Date().toISOString().slice(0, 10);
        triggerBlobDownload(zipRes.blob, `comfyui-converted-${stamp}.zip`);
      }
      verifyAndReportPostZip(zipRes);
    } catch (err) {
      auditFinishBatch();
      if (!cancelBatchRef.current) {
        verifyAndReportPostZip(
          null,
          err instanceof Error ? err.message : 'ZIP finalization failed'
        );
      }
    } finally {
      zipSessionRef.current = null;
      isBatchZipActiveRef.current = false;
      setIsBatchZipActive(false);
      setOperation(IDLE_OPERATION);
    }
  };

  const handleCancelOperation = () => {
    cancelBatchRef.current = true;
    scanAbortRef.current?.abort();
    abortBatchConversions();
    zipSessionRef.current?.abort();
    zipSessionRef.current = null;
    isBatchZipActiveRef.current = false;
    setIsBatchZipActive(false);
    isBatchDiskActiveRef.current = false;
    setIsBatchDiskActive(false);
    notifyScanOrBatchWaiters();
    setOperation(IDLE_OPERATION);
  };

  const handleDownloadOne = (item: ImageQueueItem) => {
    if (item.itemKind === 'passthrough') {
      triggerBlobDownload(item.sourceFile, item.name);
      return;
    }

    const isReady =
      (item.status === 'converted' || item.status === 'warning') &&
      item.convertedBlob &&
      item.convertedFormat;
    if (isReady && item.convertedBlob && item.convertedFormat) {
      const outName = replaceExtension(item.name, item.convertedFormat);
      triggerBlobDownload(item.convertedBlob, outName);
      return;
    }

    pendingDownloadIdsRef.current.add(item.id);
    if (item.status === 'converting' || item.status === 'queued') {
      return;
    }

    const sig = getSettingsSignature(effectiveSettings);
    void convertItemWithSettings(
      item,
      effectiveSettings,
      sig,
      'preview',
      false
    );
  };

  const handleDownloadAllConverted = async () => {
    const ready = items.filter((it) => {
      if (it.itemKind === 'passthrough') {
        return it.status === 'converted' && Boolean(it.convertedBlob);
      }
      return (
        (it.status === 'converted' || it.status === 'warning') &&
        Boolean(it.convertedBlob) &&
        Boolean(it.convertedFormat)
      );
    });
    if (ready.length === 0 || operation.active) return;

    setOperation({
      active: true,
      kind: 'zipping',
      label: 'Packing STORE ZIP archive',
      completed: 0,
      total: ready.length,
      currentFileName: '',
    });

    let zipSession: ZipStreamSession | null = null;
    try {
      zipSession = await createZipStreamSession();
      zipSessionRef.current = zipSession;

      for (let i = 0; i < ready.length; i++) {
        const item = ready[i];
        const cleanSrcPath =
          normalizeRelativePath(item.relativePath || item.name) || item.name;
        const outPath =
          item.itemKind === 'passthrough'
            ? cleanSrcPath
            : replaceExtension(cleanSrcPath, item.convertedFormat!);
        await zipSession.addFile(
          outPath,
          item.convertedBlob!,
          item.sourceFile.lastModified
        );
        setOperation({
          active: true,
          kind: 'zipping',
          label: 'Packing STORE ZIP archive',
          completed: i + 1,
          total: ready.length,
          currentFileName: item.name,
        });
      }

      const zipRes = await zipSession.finalize();
      if (zipRes.entriesCount > 0) {
        const stamp = new Date().toISOString().slice(0, 10);
        triggerBlobDownload(zipRes.blob, `comfyui-converted-${stamp}.zip`);
      }
    } catch (err) {
      setReportModal({
        variant: 'verification-error',
        title: 'ZIP Archive Creation Failed',
        subtitle: 'An error occurred while packing the converted files.',
        items: [
          {
            path: 'archive.zip',
            detail: err instanceof Error ? err.message : 'ZIP write error',
          },
        ],
      });
    } finally {
      zipSessionRef.current = null;
      setOperation(IDLE_OPERATION);
    }
  };

  const handleConvertInPlaceDisk = useCallback(async () => {
    const canStartDuringScan =
      isScanningRef.current || operation.kind === 'scanning';
    if (
      isBatchDiskActiveRef.current ||
      isBatchZipActiveRef.current ||
      (operation.active && !canStartDuringScan) ||
      itemsRef.current.length === 0
    ) {
      return;
    }

    if (
      !isScanningRef.current &&
      pendingDiskHandlesRef.current.length > 0 &&
      diskAccessOnDropRef.current
    ) {
      const grantedItems = await grantPendingDiskAccess();
      if (grantedItems === null) {
        if (!linkedDiskRootHandleRef.current) return;
      }
    }

    const uniqueRoots: DiskDirHandleRW[] = [];
    for (const linked of linkedDiskRootHandlesRef.current) {
      if (!uniqueRoots.includes(linked.handle)) {
        uniqueRoots.push(linked.handle);
      }
    }
    if (uniqueRoots.length === 0 && linkedDiskRootHandleRef.current) {
      uniqueRoots.push(linkedDiskRootHandleRef.current);
    }
    if (uniqueRoots.length === 0) {
      for (const it of itemsRef.current) {
        const rh = it.diskHandles?.rootDirHandle;
        if (rh && !uniqueRoots.includes(rh)) {
          uniqueRoots.push(rh);
        }
      }
    }
    if (uniqueRoots.length === 0) return;

    for (const rootHandle of uniqueRoots) {
      const rwOk = await ensureDirectoryPermission(rootHandle, 'readwrite');
      if (!rwOk) {
        setDropNotice({
          title: 'Folder Write Permission Denied',
          message:
            'Grant read/write permission to the linked folder to move originals into _converted/ and save converted files in place.',
        });
        return;
      }
    }

    isBatchDiskActiveRef.current = true;
    setIsBatchDiskActive(true);
    cancelBatchRef.current = false;
    auditBeginBatch('disk');

    const batchSettings: CompressionSettings = {
      ...effectiveSettings,
      avif: { ...effectiveSettings.avif },
    };
    const sig = getSettingsSignature(batchSettings);
    const diskErrors = new Map<string, string>();
    const verifiedDiskResults = new Map<
      string,
      {
        backupPath: string;
        outputPath: string;
        sourceSize: number;
        outputSize: number;
      }
    >();

    const allTargetItems: ImageQueueItem[] = [];
    const pendingDiskQueue: ImageQueueItem[] = [];
    const startedDiskIds = new Set<string>();
    const pendingDiskById = new Map<string, ImageQueueItem>();
    const handledIds = new Set<string>();
    let pendingDiskCursor = 0;
    let scanCursor = 0;
    let discoveredTargetCount = 0;
    let totalPixels = 0;
    let completed = 0;
    let completedPixels = 0;
    let processedSourceBytes = 0;
    let processedOutputBytes = 0;
    let activeDiskWorkers = 0;
    const startedAt = Date.now();
    let currentFileName = '';

    const collectNewDiskItems = () => {
      const list = itemsRef.current;
      const newlyQueuedIds: string[] = [];
      while (scanCursor < list.length) {
        const it = list[scanCursor++];
        if (handledIds.has(it.id)) continue;
        handledIds.add(it.id);

        if (
          it.itemKind === 'passthrough' ||
          !it.diskHandles ||
          it.diskExportState === 'moved_and_written' ||
          isUnderConvertedDirectory(it.relativePath) ||
          (!recompressAvifRef.current && isAvifFile(it.sourceFile))
        ) {
          continue;
        }

        allTargetItems.push(it);
        pendingDiskQueue.push(it);
        pendingDiskById.set(it.id, it);
        discoveredTargetCount++;
        totalPixels += Math.max(1, it.width * it.height);
        if (!currentFileName) currentFileName = it.name;
        newlyQueuedIds.push(it.id);
      }

      if (newlyQueuedIds.length > 0) {
        for (const qid of newlyQueuedIds) {
          queueItemPatch(qid, { status: 'queued', statusMessage: undefined });
        }
        flushPendingItemPatches();
      }
    };

    const takeNextDiskTarget = (): ImageQueueItem | undefined => {
      const selId = selectedIdRef.current;
      if (selId && !startedDiskIds.has(selId) && pendingDiskById.has(selId)) {
        const prioritized = pendingDiskById.get(selId)!;
        pendingDiskById.delete(selId);
        startedDiskIds.add(selId);
        return prioritized;
      }
      while (pendingDiskCursor < pendingDiskQueue.length) {
        const candidate = pendingDiskQueue[pendingDiskCursor++];
        pendingDiskQueue[pendingDiskCursor - 1] = undefined!;
        if (!candidate || startedDiskIds.has(candidate.id)) continue;
        pendingDiskById.delete(candidate.id);
        startedDiskIds.add(candidate.id);
        return candidate;
      }
      return undefined;
    };

    collectNewDiskItems();

    if (
      discoveredTargetCount === 0 &&
      !isScanningRef.current &&
      activeScanPromiseRef.current === null
    ) {
      auditFinishBatch();
      isBatchDiskActiveRef.current = false;
      setIsBatchDiskActive(false);
      setDropNotice({
        title: 'No pending disk images to convert',
        message:
          'All linked images have already been backed up to _converted/ and converted on disk.',
      });
      return;
    }

    const workerCount = Math.max(1, batchSettings.concurrency);
    const etaEstimator = new ProgressiveEtaEstimator(
      batchSettings,
      workerCount,
      startedAt
    );

    const computeTiming = () =>
      etaEstimator.estimate(
        totalPixels,
        completedPixels,
        Math.max(0, discoveredTargetCount - completed)
      );

    let lastDiskOpUiUpdateTs = 0;
    const updateDiskOperation = (waitingForScan = false, force = false) => {
      if (cancelBatchRef.current) return;
      const now = performance.now();
      if (!force && !waitingForScan && now - lastDiskOpUiUpdateTs < 120) {
        return;
      }
      lastDiskOpUiUpdateTs = now;
      const { elapsedSeconds, etaSeconds } = computeTiming();
      const totalForBar = Math.max(1, discoveredTargetCount);
      setOperation({
        active: true,
        kind: 'converting',
        label: waitingForScan
          ? `Waiting for remaining files to load (${batchSettings.engine.toUpperCase()})`
          : isScanningRef.current
            ? `Converting on disk & loading files (${batchSettings.engine.toUpperCase()})`
            : 'Converting & backing up originals to _converted/ (AVIF)',
        completed,
        total: discoveredTargetCount > 0 ? totalForBar : 0,
        currentFileName,
        startedAt,
        elapsedSeconds,
        etaSeconds,
        processedSourceBytes,
        processedOutputBytes,
      });
    };

    updateDiskOperation(false, true);

    const etaTimer = window.setInterval(() => {
      if (cancelBatchRef.current) return;
      const waiting =
        activeDiskWorkers === 0 &&
        pendingDiskById.size === 0 &&
        (isScanningRef.current || activeScanPromiseRef.current !== null);
      updateDiskOperation(waiting, true);
    }, 500);

    const waitForScanOrCancel = () =>
      new Promise<void>((resolve) => {
        if (cancelBatchRef.current) {
          resolve();
          return;
        }
        scanWaitersRef.current.add(resolve);
      });

    const runWorker = async () => {
      while (!cancelBatchRef.current) {
        collectNewDiskItems();
        const queuedItem = takeNextDiskTarget();

        if (queuedItem) {
          const target = itemsByIdRef.current.get(queuedItem.id) ?? queuedItem;
          activeDiskWorkers++;
          currentFileName = target.name;
          updateDiskOperation(false);

          try {
            let outBlob: Blob | undefined;
            let outFormat: TargetFormat | undefined;

            if (
              (target.status === 'converted' || target.status === 'warning') &&
              target.settingsSignature === sig &&
              target.convertedBlob &&
              target.convertedBlob.size > 0 &&
              target.convertedFormat
            ) {
              outBlob = target.convertedBlob;
              outFormat = target.convertedFormat;
            } else {
              const itemStartMs = performance.now();
              const res = await convertItemWithSettings(
                target,
                batchSettings,
                sig,
                'batch'
              );
              const itemDurationMs = performance.now() - itemStartMs;
              if (res?.errorMessage) {
                diskErrors.set(target.id, res.errorMessage);
              } else if (res && res.blob.size > 0) {
                outBlob = res.blob;
                outFormat = res.format;
                etaEstimator.recordImageComplete(
                  Math.max(1, target.width * target.height),
                  itemDurationMs
                );
              } else if (!cancelBatchRef.current) {
                diskErrors.set(target.id, 'Conversion returned empty output');
              }
            }

            if (
              outBlob &&
              outFormat &&
              target.diskHandles &&
              !cancelBatchRef.current
            ) {
              try {
                const wStart = performance.now();
                const { backupPath, outputPath } =
                  await writeConvertedItemInPlace({
                    parentDirHandle: target.diskHandles.parentDirHandle,
                    fileHandle: target.diskHandles.fileHandle,
                    sourceFile: target.sourceFile,
                    relativePath: target.relativePath,
                    outputBlob: outBlob,
                    targetFormat: outFormat,
                    collisionPolicy: batchSettings.diskCollisionPolicy,
                  });
                auditAddDiskWriteDuration(performance.now() - wStart);
                auditRecordFirstBatchOutput();
                processedSourceBytes += target.sourceSize;
                processedOutputBytes += outBlob.size;
                verifiedDiskResults.set(target.id, {
                  backupPath,
                  outputPath,
                  sourceSize: target.sourceSize,
                  outputSize: outBlob.size,
                });
                const releaseLargeQueueBlob =
                  (discoveredTargetCount > 250 || itemsRef.current.length > 250) &&
                  target.id !== selectedIdRef.current;
                queueItemPatch(
                  target.id,
                  releaseLargeQueueBlob
                    ? {
                        diskExportState: 'moved_and_written',
                        diskConvertedBackupPath: backupPath,
                        diskOutputPath: outputPath,
                        convertedBlob: undefined,
                        convertedUrl: undefined,
                        previewUrl: undefined,
                      }
                    : {
                        diskExportState: 'moved_and_written',
                        diskConvertedBackupPath: backupPath,
                        diskOutputPath: outputPath,
                      }
                );
                if (target.id === selectedIdRef.current) {
                  void hydrateMovedDiskItem(
                    {
                      ...target,
                      diskExportState: 'moved_and_written',
                      diskConvertedBackupPath: backupPath,
                      diskOutputPath: outputPath,
                    },
                    true
                  );
                }
              } catch (err) {
                const msg =
                  err instanceof Error ? err.message : 'Disk write failed';
                diskErrors.set(target.id, msg);
                queueItemPatch(target.id, {
                  status: 'error',
                  statusMessage: msg,
                  diskExportState: 'error',
                });
              }
            }
          } finally {
            completed++;
            completedPixels += Math.max(1, target.width * target.height);
            activeDiskWorkers--;
            currentFileName = target.name;
            updateDiskOperation(false);
          }
          continue;
        }

        if (isScanningRef.current || activeScanPromiseRef.current !== null) {
          if (activeDiskWorkers === 0) {
            updateDiskOperation(true);
          }
          await waitForScanOrCancel();
          continue;
        }

        collectNewDiskItems();
        if (pendingDiskById.size === 0) {
          break;
        }
      }
    };

    activeBatchSettingsRef.current = { settings: batchSettings, sig };
    setBatchConversionPriority(true);
    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      // Final safety barrier: wait for active folder scan to finish and drain any remaining items
      while (
        !cancelBatchRef.current &&
        (isScanningRef.current || activeScanPromiseRef.current !== null)
      ) {
        if (activeScanPromiseRef.current) {
          await activeScanPromiseRef.current;
        }
        collectNewDiskItems();
        if (pendingDiskById.size > 0) {
          await Promise.all(
            Array.from({ length: workerCount }, () => runWorker())
          );
        } else {
          break;
        }
      }

      if (!cancelBatchRef.current) {
        collectNewDiskItems();
        if (pendingDiskById.size > 0) {
          await Promise.all(
            Array.from({ length: workerCount }, () => runWorker())
          );
        }
      }
    } finally {
      window.clearInterval(etaTimer);
      activeBatchSettingsRef.current = null;
      setBatchConversionPriority(false);
    }

    flushPendingItemPatches();

    if (cancelBatchRef.current) {
      const next = itemsRef.current.map((it) =>
        it.status === 'queued' || it.status === 'converting'
          ? {
              ...it,
              status: it.convertedUrl
                ? it.statusMessage
                  ? ('warning' as const)
                  : ('converted' as const)
                : ('idle' as const),
            }
          : it
      );
      commitItemsArray(next);
    } else {
      const totalDurationSeconds = Math.max(
        0.001,
        (Date.now() - startedAt) / 1000
      );
      const issues: ReportListItem[] = [...diskScanIssuesRef.current];
      for (const target of allTargetItems) {
        const latest = itemsByIdRef.current.get(target.id) ?? target;
        const cleanPath =
          normalizeRelativePath(latest.relativePath || latest.name) ||
          latest.name;
        const recordedErr = diskErrors.get(target.id);
        const verified = verifiedDiskResults.get(target.id);
        if (recordedErr) {
          issues.push({
            path: cleanPath,
            detail: recordedErr,
            size: latest.sourceSize,
          });
        } else if (!verified) {
          issues.push({
            path: cleanPath,
            detail:
              latest.statusMessage ||
              'File was not moved to _converted/ and written on disk',
            size: latest.sourceSize,
          });
        }
      }

      let totalSourceBytes = 0;
      let totalOutputBytes = 0;
      for (const entry of verifiedDiskResults.values()) {
        totalSourceBytes += entry.sourceSize;
        totalOutputBytes += entry.outputSize;
      }
      const convertedCount = verifiedDiskResults.size;
      const avgSecondsPerFile =
        convertedCount > 0 ? totalDurationSeconds / convertedCount : 0;
      const savedBytes = totalSourceBytes - totalOutputBytes;
      const savedPercent =
        totalSourceBytes > 0 ? (savedBytes / totalSourceBytes) * 100 : 0;

      const summary: ConversionSummaryStats = {
        convertedCount,
        failedCount: issues.length,
        totalDurationSeconds,
        avgSecondsPerFile,
        totalSourceBytes,
        totalOutputBytes,
        savedPercent,
        savedBytes,
      };

      if (issues.length > 0) {
        setReportModal({
          variant: 'verification-error',
          title: `Disk In-Place Export Had ${issues.length} Issue${issues.length === 1 ? '' : 's'}`,
          subtitle:
            'Originals for failed or unreadable items were NOT deleted or overwritten. Review all path, lock, permission, and write issues below.',
          summary,
          items: issues,
        });
      } else {
        setReportModal({
          variant: 'success',
          title: 'In-Place Disk Conversion Complete',
          subtitle:
            'All queued images were converted to AVIF and original files were moved into _converted/ on disk.',
          summary,
          items: [],
        });
      }
    }

    auditFinishBatch();
    isBatchDiskActiveRef.current = false;
    setIsBatchDiskActive(false);
    setOperation(IDLE_OPERATION);
  }, [
    operation.active,
    operation.kind,
    effectiveSettings,
    convertItemWithSettings,
    grantPendingDiskAccess,
    queueItemPatch,
    flushPendingItemPatches,
    commitItemsArray,
  ]);

  const handleSaveToFolder = useCallback(async () => {
    if (operation.active || itemsRef.current.length === 0) return;

    let destRoot: DiskDirHandleRW;
    try {
      destRoot = await pickDirectoryHandle('readwrite');
    } catch (err) {
      const errName = (err as { name?: string })?.name;
      if (errName === 'AbortError') return;
      const msg = err instanceof Error ? err.message : String(err);
      const embedded = isEmbeddedInIframe();
      setDropNotice({
        title: 'Direct Folder Export Unavailable',
        message: embedded
          ? 'Browser security blocks folder write access inside an embedded preview iframe. Click "Open in New Tab" to save directly to folders, or use Convert & ZIP.'
          : msg.includes('unavailable')
            ? 'Direct folder saving requires a Chromium desktop browser (Chrome / Edge). Use Convert & ZIP in this browser.'
            : msg,
        showOpenNewTabLink: embedded,
      });
      return;
    }

    const batchSettings: CompressionSettings = {
      ...effectiveSettings,
      avif: { ...effectiveSettings.avif },
    };
    const sig = getSettingsSignature(batchSettings);
    const allItems = [...itemsRef.current];
    const pendingConvert = allItems.filter((it) => {
      if (it.itemKind === 'passthrough') {
        return it.status !== 'converted' || !it.convertedBlob;
      }
      return (
        (it.status !== 'converted' && it.status !== 'warning') ||
        !it.convertedBlob ||
        it.settingsSignature !== sig
      );
    });

    cancelBatchRef.current = false;
    const writeErrors: ReportListItem[] = [];
    const freshConverted = new Map<
      string,
      { blob: Blob; format: TargetFormat; errorMessage?: string }
    >();

    if (pendingConvert.length > 0) {
      const pendingSet = new Set(pendingConvert.map((p) => p.id));
      const nextQueued = itemsRef.current.map((it) =>
        pendingSet.has(it.id)
          ? { ...it, status: 'queued' as const, statusMessage: undefined }
          : it
      );
      commitItemsArray(nextQueued);

      let doneCount = 0;
      const totalPending = pendingConvert.length;
      const totalPendingPixels = pendingConvert.reduce(
        (sum, it) => sum + Math.max(1, it.width * it.height),
        0
      );
      let completedPendingPixels = 0;
      const startedAt = Date.now();
      const workerCount = Math.min(
        batchSettings.concurrency,
        pendingConvert.length
      );
      const etaEstimator = new ProgressiveEtaEstimator(
        batchSettings,
        workerCount,
        startedAt
      );
      let currentFileName = pendingConvert[0]?.name || '';
      const initialTiming = etaEstimator.estimate(
        totalPendingPixels,
        0,
        totalPending,
        startedAt
      );
      setOperation({
        active: true,
        kind: 'converting',
        label: `Converting before saving to "${destRoot.name}"`,
        completed: 0,
        total: totalPending,
        currentFileName,
        startedAt,
        elapsedSeconds: initialTiming.elapsedSeconds,
        etaSeconds: initialTiming.etaSeconds,
      });

      const etaTimer = window.setInterval(() => {
        if (cancelBatchRef.current) return;
        const { elapsedSeconds, etaSeconds } = etaEstimator.estimate(
          totalPendingPixels,
          completedPendingPixels,
          Math.max(0, totalPending - doneCount)
        );
        setOperation((prev) =>
          prev.active && prev.kind === 'converting'
            ? {
                ...prev,
                completed: doneCount,
                currentFileName,
                elapsedSeconds,
                etaSeconds,
              }
            : prev
        );
      }, 500);

      let cursor = 0;
      const startedIds = new Set<string>();
      const pendingById = new Map<string, ImageQueueItem>();
      for (const p of pendingConvert) {
        pendingById.set(p.id, p);
      }
      const takeNextPending = (): ImageQueueItem | undefined => {
        const selId = selectedIdRef.current;
        if (selId && !startedIds.has(selId) && pendingById.has(selId)) {
          const prioritized = pendingById.get(selId)!;
          pendingById.delete(selId);
          startedIds.add(selId);
          return prioritized;
        }
        while (cursor < pendingConvert.length) {
          const candidate = pendingConvert[cursor++];
          if (!candidate || startedIds.has(candidate.id)) continue;
          pendingById.delete(candidate.id);
          startedIds.add(candidate.id);
          return candidate;
        }
        return undefined;
      };

      const runConvert = async () => {
        while (!cancelBatchRef.current) {
          const item = takeNextPending();
          if (!item) break;
          const latest = itemsByIdRef.current.get(item.id) ?? item;
          currentFileName = latest.name;
          const itemStartMs = performance.now();
          const res = await convertItemWithSettings(
            latest,
            batchSettings,
            sig,
            'batch'
          );
          const itemDurationMs = performance.now() - itemStartMs;
          if (res) {
            freshConverted.set(latest.id, {
              blob: res.blob,
              format: res.format,
              errorMessage: res.errorMessage,
            });
            if (!res.errorMessage && !res.passthrough && res.blob.size > 0) {
              etaEstimator.recordImageComplete(
                Math.max(1, latest.width * latest.height),
                itemDurationMs
              );
            }
          }
          doneCount++;
          completedPendingPixels += Math.max(1, latest.width * latest.height);
          if (!cancelBatchRef.current) {
            const { elapsedSeconds, etaSeconds } = etaEstimator.estimate(
              totalPendingPixels,
              completedPendingPixels,
              Math.max(0, totalPending - doneCount)
            );
            setOperation((prev) =>
              prev.active && prev.kind === 'converting'
                ? {
                    ...prev,
                    completed: doneCount,
                    currentFileName: latest.name,
                    elapsedSeconds,
                    etaSeconds,
                  }
                : prev
            );
          }
        }
      };

      activeBatchSettingsRef.current = { settings: batchSettings, sig };
      setBatchConversionPriority(true);
      try {
        await Promise.all(
          Array.from({ length: workerCount }, () => runConvert())
        );
      } finally {
        window.clearInterval(etaTimer);
        activeBatchSettingsRef.current = null;
        setBatchConversionPriority(false);
      }
      flushPendingItemPatches();
    }

    if (cancelBatchRef.current) {
      const next = itemsRef.current.map((it) =>
        it.status === 'queued' || it.status === 'converting'
          ? {
              ...it,
              status: it.convertedUrl
                ? it.statusMessage
                  ? ('warning' as const)
                  : ('converted' as const)
                : ('idle' as const),
            }
          : it
      );
      commitItemsArray(next);
      setOperation(IDLE_OPERATION);
      return;
    }

    const latestItems = itemsRef.current;
    setOperation({
      active: true,
      kind: 'writing-disk',
      label: `Saving files to "${destRoot.name}"`,
      completed: 0,
      total: latestItems.length,
      currentFileName: '',
    });

    try {
      for (let i = 0; i < latestItems.length; i++) {
        const it = latestItems[i];
        const cleanSrcPath =
          normalizeRelativePath(it.relativePath || it.name) || it.name;
        const fresh = freshConverted.get(it.id);
        const blob =
          it.itemKind === 'passthrough'
            ? fresh?.blob ?? it.convertedBlob ?? it.sourceFile
            : fresh?.blob ?? it.convertedBlob;
        const outFormat = fresh?.format ?? it.convertedFormat ?? 'avif';
        const errDetail = fresh?.errorMessage ?? it.statusMessage;

        if (
          !blob ||
          blob.size === 0 ||
          Boolean(fresh?.errorMessage) ||
          (!fresh && it.status === 'error')
        ) {
          writeErrors.push({
            path: cleanSrcPath,
            detail: errDetail || 'Missing converted output',
            size: it.sourceSize,
          });
          continue;
        }

        const outPath =
          it.itemKind === 'passthrough'
            ? cleanSrcPath
            : replaceExtension(cleanSrcPath, outFormat);

        try {
          await exportBlobToFolderTree(destRoot, outPath, blob);
        } catch (err) {
          writeErrors.push({
            path: outPath,
            detail: err instanceof Error ? err.message : 'Folder write failed',
            size: blob.size,
          });
        }

        setOperation({
          active: true,
          kind: 'writing-disk',
          label: `Saving files to "${destRoot.name}"`,
          completed: i + 1,
          total: latestItems.length,
          currentFileName: outPath,
        });
      }
    } finally {
      setOperation(IDLE_OPERATION);
    }

    const allExportIssues = [...diskScanIssuesRef.current, ...writeErrors];
    if (allExportIssues.length > 0) {
      setReportModal({
        variant: 'verification-error',
        title: `Folder Export Incomplete (${allExportIssues.length} issue${allExportIssues.length === 1 ? '' : 's'})`,
        subtitle: `Some files could not be read or written into "${destRoot.name}". Review the errors below.`,
        items: allExportIssues,
      });
    }
  }, [
    operation.active,
    effectiveSettings,
    convertItemWithSettings,
    flushPendingItemPatches,
    commitItemsArray,
  ]);

  const selectedItem = useMemo(
    () => (selectedId ? itemsByIdRef.current.get(selectedId) ?? null : null),
    [items, selectedId]
  );

  const storageSummary = useMemo(
    () => computeStorageSummary(items, settings, estimatedBpp, isEstimating),
    [items, settings, estimatedBpp, isEstimating]
  );

  const totalProcessedCount = useMemo(() => {
    let count = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.itemKind === 'passthrough') {
        if (it.status === 'converted' && Boolean(it.convertedBlob)) count++;
      } else if (
        (it.status === 'converted' || it.status === 'warning') &&
        (Boolean(it.convertedBlob) ||
          it.convertedSize !== undefined ||
          it.diskExportState === 'moved_and_written')
      ) {
        count++;
      }
    }
    return count;
  }, [items]);

  const liveWorkingCacheBytes = useMemo(() => {
    let total = 0;
    for (const it of items) {
      if (it.itemKind !== 'passthrough' && it.convertedBlob) {
        total += it.convertedBlob.size;
      }
      if (it.thumbnailUrl && it.thumbnailSize) {
        total += it.thumbnailSize;
      }
      if (it.previewUrl && it.previewSize) {
        total += it.previewSize;
      }
    }
    if (cacheAudit) {
      total +=
        cacheAudit.sidecarRecordsBytes +
        cacheAudit.encoderCacheBytes +
        cacheAudit.localStorageLegacyBytes +
        cacheAudit.sessionStorageBytes +
        cacheAudit.cacheStorageBytes +
        cacheAudit.opfsBytes;
    }
    return total;
  }, [items, cacheAudit]);

  const hasDraggedFiles = (dt: DataTransfer | null): boolean => {
    if (!dt) return false;
    if (dt.types) {
      const types = Array.from(dt.types);
      if (
        types.some(
          (t) => t.toLowerCase() === 'files' || t === 'application/x-moz-file'
        )
      ) {
        return true;
      }
    }
    if (dt.items && Array.from(dt.items).some((it) => it.kind === 'file')) {
      return true;
    }
    return (dt.files?.length ?? 0) > 0;
  };

  const handleRootDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsGlobalDragging(true);
  };

  const handleRootDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleRootDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.relatedTarget === null) {
      dragDepthRef.current = 0;
      setIsGlobalDragging(false);
      return;
    }
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsGlobalDragging(false);
    }
  };

  const handleRootDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const dt = e.nativeEvent?.dataTransfer ?? e.dataTransfer;
    const snapshot = dt ? captureDataTransferSnapshot(dt) : null;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsGlobalDragging(false);
    if (!snapshot) return;
    if (operation.active) {
      setDropNotice({
        title: 'Operation in progress',
        message: 'Wait for the active scan or conversion to finish before dropping more files.',
      });
      return;
    }
    if (snapshot.items.length > 0 || snapshot.files.length > 0) {
      void handleDropSnapshot(snapshot);
    }
  };

  return (
    <div
      onDragEnter={handleRootDragEnter}
      onDragOver={handleRootDragOver}
      onDragLeave={handleRootDragLeave}
      onDrop={handleRootDrop}
      className="h-screen w-screen overflow-hidden bg-[#0C0E12] text-[#E6EAF0] flex flex-col relative"
    >
      {/* Hidden native file & folder pickers */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={
          settings.copyUnsupportedFiles
            ? undefined
            : 'image/png,image/jpeg,image/webp,image/avif,text/plain,.png,.jpg,.jpeg,.webp,.avif,.txt'
        }
        onChange={handleFileInputChange}
        className="hidden"
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...({
          webkitdirectory: '',
          directory: '',
        } as React.InputHTMLAttributes<HTMLInputElement>)}
        onChange={handleFileInputChange}
        className="hidden"
      />

      {/* Top Panel with Name & Progress Bar */}
      <TopBar
        operation={operation}
        storageSummary={storageSummary}
        totalItems={items.length}
        convertedCount={totalProcessedCount}
        cacheBytes={liveWorkingCacheBytes}
        onAddFilesClick={() => fileInputRef.current?.click()}
        onAddFolderClick={() => folderInputRef.current?.click()}
        onClearQueue={handleClearQueue}
        onCancelOperation={handleCancelOperation}
        onOpenCachePanel={() => setCacheModalOpen(true)}
        onOpenCreditsPanel={() => setCreditsModalOpen(true)}
      />

      {dropNotice && (
        <div className="shrink-0 bg-[#1B1812] border-b border-[#F59E0B]/40 px-4 py-2 flex items-start justify-between gap-4">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 text-[#F59E0B] shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#FDE68A]">
                {dropNotice.title}
              </div>
              <div className="text-xs text-[#D6C7A9] leading-snug">
                {dropNotice.message}
              </div>
              {dropNotice.details && (
                <div className="text-[11px] font-mono text-[#9CA3AF] mt-1 break-all select-text">
                  {dropNotice.details}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 mt-0.5">
            {dropNotice.showPathReportButton && pathWarningReport && (
              <button
                type="button"
                onClick={() => setReportModal(pathWarningReport)}
                className="px-2.5 py-1 text-xs font-medium text-[#0C0E12] bg-[#F59E0B] hover:bg-[#FBBF24] rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                View Examples
              </button>
            )}
            {dropNotice.showGrantDiskAccessButton && (
              <button
                type="button"
                disabled={operation.active || isScanning}
                onClick={() => void handleGrantPendingDiskAccessClick()}
                className="px-2.5 py-1 text-xs font-medium text-[#0C0E12] bg-[#10B981] hover:bg-[#34D399] rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                Grant Disk Access
              </button>
            )}
            {dropNotice.showAddFolderButton && (
              <button
                type="button"
                disabled={operation.active}
                onClick={() => folderInputRef.current?.click()}
                className="px-2.5 py-1 text-xs font-medium text-[#0C0E12] bg-[#F59E0B] hover:bg-[#FBBF24] rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                Add Folder
              </button>
            )}
            {dropNotice.showOpenNewTabLink && (
              <a
                href={typeof window !== 'undefined' ? window.location.href : '#'}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1 text-xs font-medium text-[#E6EAF0] bg-[#262B35] hover:bg-[#313846] border border-[#3B4354] rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap"
              >
                <ExternalLink className="w-3.5 h-3.5 text-[#4A9EFF]" />
                Open in New Tab
              </a>
            )}
            <button
              type="button"
              onClick={() => setDropNotice(null)}
              className="p-1 text-[#9CA3AF] hover:text-[#E6EAF0] rounded transition-colors cursor-pointer"
              title="Dismiss notice"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Main Three-Pane Studio Workbench */}
      <div className="flex-1 min-h-0 flex">
        <QueuePanel
          items={items}
          selectedId={selectedId}
          isBusy={operation.active}
          isScanning={isScanning}
          isConvertingBatch={operation.active && operation.kind === 'converting'}
          isConvertAndDownloadBusy={
            isBatchZipActive ||
            isBatchDiskActive ||
            (operation.active && operation.kind !== 'scanning')
          }
          isConvertInPlaceBusy={
            isBatchDiskActive ||
            isBatchZipActive ||
            (operation.active && operation.kind !== 'scanning')
          }
          thumbnailSize={settings.thumbnailSize}
          copyUnsupportedFiles={settings.copyUnsupportedFiles}
          recompressAvif={settings.recompressAvif}
          diskAccessOnDrop={settings.diskAccessOnDrop}
          hasDiskFolderLinked={Boolean(linkedDiskFolderName)}
          linkedDiskFolderName={linkedDiskFolderName ?? undefined}
          hasPendingDiskFolder={Boolean(pendingDiskFolderName)}
          pendingDiskFolderName={pendingDiskFolderName ?? undefined}
          diskAccessSupported={diskAccessSupported}
          isEmbeddedIframe={embeddedInIframe}
          storageSummary={storageSummary}
          isCollapsed={leftPanelCollapsed}
          onToggleCollapse={() =>
            setLeftPanelCollapsed((prev) => {
              const next = !prev;
              try {
                localStorage.setItem('comfy-panel-left-collapsed', next ? '1' : '0');
              } catch {
                // ignore
              }
              return next;
            })
          }
          onSelect={handleSelectItem}
          onUserScroll={handleUserQueueScroll}
          onVisibleRangeChange={handleEnsureThumbnailsForRange}
          onThumbnailSizeChange={(thumbnailSize) =>
            setSettings((prev) => ({ ...prev, thumbnailSize }))
          }
          onCopyUnsupportedFilesChange={handleToggleCopyUnsupportedFiles}
          onRecompressAvifChange={(enabled) => void handleToggleRecompressAvif(enabled)}
          onDiskAccessOnDropChange={(diskAccessOnDrop) =>
            void handleToggleDiskAccessOnDrop(diskAccessOnDrop)
          }
          onGrantPendingDiskAccessClick={handleGrantPendingDiskAccessClick}
          onDownloadOne={handleDownloadOne}
          onRemoveOne={handleRemoveOne}
          onConvertAll={handleConvertAll}
          onConvertAndDownloadAll={handleConvertAndDownloadAll}
          onConvertInPlaceDisk={() => void handleConvertInPlaceDisk()}
          onSaveToFolder={() => void handleSaveToFolder()}
          onCancelBatch={handleCancelOperation}
          onDownloadAllConverted={handleDownloadAllConverted}
          onAddFilesClick={() => fileInputRef.current?.click()}
          onAddFolderClick={() => folderInputRef.current?.click()}
        />

        <SideBySideComparator
          item={selectedItem}
          splitDirection={settings.splitDirection}
          onSplitDirectionChange={(splitDirection) => {
            if (
              isScanningRef.current ||
              isOperationActiveRef.current ||
              isBatchZipActiveRef.current ||
              isBatchDiskActiveRef.current
            ) {
              notifyUserInteraction('preview', 350);
            }
            setSettings((prev) => ({ ...prev, splitDirection }));
          }}
          onConvertSingle={handleConvertSingle}
          onDownloadOne={handleDownloadOne}
          onSourceImageError={(brokenItem) => {
            void hydrateMovedDiskItem(brokenItem, true);
          }}
          onOpenMetadata={() => setMetadataModalOpen(true)}
        />

        <SettingsPanel
          settings={settings}
          storageSummary={storageSummary}
          capabilities={capabilities}
          cacheBytes={liveWorkingCacheBytes}
          isBusy={operation.active && operation.kind === 'converting'}
          isCollapsed={rightPanelCollapsed}
          onToggleCollapse={() =>
            setRightPanelCollapsed((prev) => {
              const next = !prev;
              try {
                localStorage.setItem('comfy-panel-right-collapsed', next ? '1' : '0');
              } catch {
                // ignore
              }
              return next;
            })
          }
          onChange={handleSettingsChange}
          onReset={handleResetSettings}
          onOpenCachePanel={() => setCacheModalOpen(true)}
        />
      </div>

      {/* Global Drag & Drop Overlay */}
      {isGlobalDragging && (
        <div className="fixed inset-0 z-40 bg-[#0C0E12]/80 backdrop-blur-[2px] p-6 flex items-center justify-center pointer-events-none">
          <div className="w-full h-full rounded-xl border-2 border-dashed border-[#4A9EFF] bg-[#131822]/70 flex flex-col items-center justify-center text-center px-6">
            <div className="w-12 h-12 rounded-xl bg-[#4A9EFF]/15 border border-[#4A9EFF]/40 flex items-center justify-center mb-4">
              <Upload className="w-6 h-6 text-[#4A9EFF]" />
            </div>
            <p className="font-display text-lg font-semibold text-[#E6EAF0] mb-1">
              Drop images or folders anywhere
            </p>
            <p className="text-sm text-[#8E97A4]">
              Supports PNG, JPEG, WebP, and AVIF with multi-level folder scanning
            </p>
          </div>
        </div>
      )}

      {/* Metadata Inspector Modal */}
      {metadataModalOpen && selectedItem?.itemKind !== 'passthrough' && (
        <MetadataModal
          item={selectedItem}
          onClose={() => setMetadataModalOpen(false)}
        />
      )}

      {/* Browser Cache & Storage Audit Modal */}
      <CacheModal
        open={cacheModalOpen}
        audit={cacheAudit}
        isRefreshing={isRefreshingCacheAudit}
        isBusy={operation.active || isScanning || isBatchZipActive || isBatchDiskActive}
        lastActionNote={cacheActionNote}
        onRefresh={() => void refreshCacheAudit()}
        onClearCache={() => void executeClearWorkingCache('manual')}
        onResetSavedSettings={() => void handleResetSavedSettings()}
        onClose={() => setCacheModalOpen(false)}
      />

      {/* Credits, GitHub Source & GPL-3.0 License Modal */}
      <CreditsModal
        open={creditsModalOpen}
        onClose={() => setCreditsModalOpen(false)}
      />

      {/* Floating Scrollable Skipped / Conversion Verification Modal */}
      <ReportModal
        report={reportModal}
        onClose={() => setReportModal(null)}
      />

      {/* Opt-in Performance Audit HUD (?audit=1 only) */}
      {isPerfAuditEnabled() && <AuditOverlay />}
    </div>
  );
}
