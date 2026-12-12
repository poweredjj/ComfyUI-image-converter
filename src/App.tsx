import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, FolderPlus, Upload, X } from 'lucide-react';
import { MetadataModal } from './components/MetadataModal';
import { QueuePanel } from './components/QueuePanel';
import { SettingsPanel } from './components/SettingsPanel';
import { SideBySideComparator } from './components/SideBySideComparator';
import { TopBar } from './components/TopBar';
import {
  captureDataTransferSnapshot,
  type CapturedDataTransferSnapshot,
  type DiscoveredFile,
  findSidecarsForImage,
  parseSidecarRecord,
  replaceExtension,
  scanCapturedDataTransfer,
  type ScanDiagnostics,
  scanFileListWithSidecars,
  type SidecarTextRecord,
} from './lib/fileScanner';
import { mergeSidecarMetadata } from './lib/comfyMetadata';
import {
  abortBatchConversions,
  BatchCancelledError,
  cancelThumbnailsForIds,
  convertImageInWorker,
  createZipStreamSession,
  detectComputeCapabilitiesInWorker,
  enqueueThumbnailInWorker,
  inspectImageInWorker,
  setBatchConversionPriority,
  type ZipStreamSession,
} from './lib/workerPool';
import {
  DEFAULT_SETTINGS,
  getSettingsSignature,
  loadSettings,
  saveSettings,
} from './lib/settingsStorage';
import {
  computeStorageSummary,
  measureSampleBytesPerPixel,
} from './lib/storageEstimator';
import type {
  CompressionSettings,
  ComputeCapabilities,
  ImageQueueItem,
  OperationState,
  TargetFormat,
} from './types/converter';

const IDLE_OPERATION: OperationState = {
  active: false,
  kind: 'idle',
  label: 'Ready',
  completed: 0,
  total: 0,
  currentFileName: '',
};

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

export default function App() {
  const [settings, setSettings] = useState<CompressionSettings>(() =>
    loadSettings()
  );
  const [items, setItems] = useState<ImageQueueItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [operation, setOperation] = useState<OperationState>(IDLE_OPERATION);
  const [metadataModalOpen, setMetadataModalOpen] = useState(false);
  const [isGlobalDragging, setIsGlobalDragging] = useState(false);
  const [dropNotice, setDropNotice] = useState<DropNotice | null>(null);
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

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const cancelBatchRef = useRef<boolean>(false);
  const scanAbortRef = useRef<AbortController | null>(null);
  const zipSessionRef = useRef<ZipStreamSession | null>(null);
  const dragDepthRef = useRef<number>(0);
  const pendingDownloadIdsRef = useRef<Set<string>>(new Set());
  const sidecarMapRef = useRef<Map<string, SidecarTextRecord>>(new Map());
  const itemsRef = useRef<ImageQueueItem[]>(items);
  itemsRef.current = items;
  const latestSigRef = useRef<string>(getSettingsSignature(settings));
  latestSigRef.current = getSettingsSignature(settings);
  const isScanningRef = useRef<boolean>(false);
  const isBatchZipActiveRef = useRef<boolean>(false);
  const activeScanPromiseRef = useRef<Promise<unknown> | null>(null);
  const scanWaitersRef = useRef<Set<() => void>>(new Set());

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

  // Resolve active batch concurrency against probed CPU threads or selected GPU capacity
  const effectiveConcurrency = useMemo(() => {
    const cpuMax = Math.max(
      1,
      capabilities?.cpuThreads ??
        (typeof navigator !== 'undefined' && navigator.hardwareConcurrency
          ? navigator.hardwareConcurrency
          : 4)
    );
    const gpuAdapters = capabilities?.gpuAdapters ?? [];
    const selectedGpu =
      gpuAdapters.find((g) => g.id === settings.gpuId) ?? gpuAdapters[0];
    const gpuMax = Math.max(
      1,
      selectedGpu?.estimatedMaxConcurrency ?? capabilities?.gpuMaxConcurrency ?? 4
    );
    const maxForEngine = settings.engine === 'cpu' ? cpuMax : gpuMax;
    if (settings.useMaxConcurrency) return maxForEngine;
    return Math.max(1, Math.min(maxForEngine, settings.concurrency));
  }, [
    capabilities,
    settings.engine,
    settings.gpuId,
    settings.useMaxConcurrency,
    settings.concurrency,
  ]);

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
      if (metadataModalOpen) return;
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
      setSelectedId((prev) => {
        const currentIdx = prev ? list.findIndex((it) => it.id === prev) : -1;
        if (e.key === 'ArrowDown') {
          if (currentIdx === -1) return list[0].id;
          return list[Math.min(list.length - 1, currentIdx + 1)].id;
        }
        if (currentIdx === -1) return list[list.length - 1].id;
        return list[Math.max(0, currentIdx - 1)].id;
      });
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [metadataModalOpen]);

  // Persist compression settings to localStorage whenever changed
  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  // Recalibrate internal procedural sample estimate when compression settings change
  useEffect(() => {
    let cancelled = false;
    setIsEstimating(true);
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
    }, 160);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    settings.format,
    settings.engine,
    settings.avif.crf,
    settings.avif.speed,
    settings.avif.subsample,
    settings.avif.lossless,
    settings.jpeg.quality,
    settings.jpeg.progressive,
    settings.jpeg.subsample,
    settings.png.mode,
    settings.png.maxColors,
    settings.png.stripNonComfyChunks,
  ]);

  // Revoke object URLs on unmount
  useEffect(() => {
    return () => {
      cancelThumbnailsForIds();
      for (const item of itemsRef.current) {
        URL.revokeObjectURL(item.sourceUrl);
        if (item.thumbnailUrl) URL.revokeObjectURL(item.thumbnailUrl);
        if (item.convertedUrl) URL.revokeObjectURL(item.convertedUrl);
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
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
        signal: AbortSignal
      ) => Promise<unknown>
    ) => {
      const abortController = new AbortController();
      scanAbortRef.current = abortController;
      isScanningRef.current = true;
      setIsScanning(true);

      if (!isBatchZipActiveRef.current) {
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
      const readyBuffer: ImageQueueItem[] = [];
      const textReadPromises: Promise<void>[] = [];
      const readErrors: string[] = [];
      let discoveredCount = 0;
      let inspectedCount = 0;
      let addedCount = 0;
      let lastFileName = '';
      let scanFinished = false;
      let activeWorkers = 0;
      const maxInspectWorkers = Math.max(4, effectiveConcurrency);

      let resolveAllDone: (() => void) | null = null;
      const allDonePromise = new Promise<void>((resolve) => {
        resolveAllDone = resolve;
      });

      const checkDone = () => {
        if (
          (scanFinished || abortController.signal.aborted) &&
          activeWorkers === 0 &&
          (pendingQueue.length === 0 || abortController.signal.aborted)
        ) {
          resolveAllDone?.();
        }
      };

      const flushUi = () => {
        if (readyBuffer.length > 0) {
          const batch = readyBuffer.splice(0, readyBuffer.length);
          setItems((prev) => {
            const next = [...prev, ...batch];
            itemsRef.current = next;
            return next;
          });
          setSelectedId((prev) => prev ?? batch[0].id);

          for (const newItem of batch) {
            if (!newItem.thumbnailUrl) {
              enqueueThumbnailInWorker(newItem.id, newItem.sourceFile, (thumbUrl) => {
                const stillExists = itemsRef.current.some((it) => it.id === newItem.id);
                if (!stillExists) {
                  URL.revokeObjectURL(thumbUrl);
                  return;
                }
                setItems((prev) => {
                  const next = prev.map((it) => {
                    if (it.id !== newItem.id) return it;
                    if (it.thumbnailUrl) URL.revokeObjectURL(it.thumbnailUrl);
                    return { ...it, thumbnailUrl: thumbUrl };
                  });
                  itemsRef.current = next;
                  return next;
                });
              });
            }
          }
          notifyScanOrBatchWaiters();
        }

        if (!abortController.signal.aborted && !isBatchZipActiveRef.current) {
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
          pendingQueue.length > 0 &&
          !abortController.signal.aborted
        ) {
          const entry = pendingQueue.shift();
          if (!entry) break;
          activeWorkers++;

          void (async () => {
            try {
              if (textReadPromises.length > 0) {
                await Promise.allSettled([...textReadPromises]);
                if (abortController.signal.aborted) return;
              }
              const {
                format,
                metadata,
                width,
                height,
                thumbnailBuffer,
                thumbnailMimeType,
              } = await inspectImageInWorker(entry.file, effectiveConcurrency);
              if (abortController.signal.aborted) return;

              const cleanRelPath = entry.relativePath.replace(/^\/+/, '');
              const matchedSidecars = findSidecarsForImage(
                cleanRelPath,
                sidecarMapRef.current.values()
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
                name: entry.file.name,
                relativePath: cleanRelPath,
                sourceFile: entry.file,
                sourceUrl,
                thumbnailUrl,
                sourceFormat: format,
                sourceSize: entry.file.size,
                width,
                height,
                metadata: mergedMetadata,
                status: 'idle',
                metadataVerified: false,
              };
              readyBuffer.push(item);
              addedCount++;
              lastFileName = entry.file.name;

              // Immediately flush the very first item so the list updates without delay
              if (readyBuffer.length === 1 && itemsRef.current.length === 0) {
                flushUi();
              }
            } catch (err) {
              if (!abortController.signal.aborted && readErrors.length < 12) {
                const msg =
                  err instanceof Error
                    ? `${err.name}: ${err.message}`
                    : String(err);
                readErrors.push(`${entry.file.name}: ${msg}`);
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
        checkDone();
      };
      abortController.signal.addEventListener('abort', onAbort, { once: true });

      const flushTimer = window.setInterval(flushUi, 60);

      const runIngest = async () => {
        try {
          try {
            await driveScan(
              (discovered) => {
                if (abortController.signal.aborted) return;
                discoveredCount++;
                pendingQueue.push(discovered);
                if (!lastFileName) lastFileName = discovered.file.name;
                pumpInspectors();
              },
              (textDiscovered) => {
                if (abortController.signal.aborted) return;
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
                    const cleanPath = textDiscovered.relativePath.replace(/^\/+/, '');
                    const record = parseSidecarRecord(cleanPath, content);
                    if (record) {
                      sidecarMapRef.current.set(cleanPath.toLowerCase(), record);
                    }
                  } catch {
                    // ignore unreadable or timed out text file
                  } finally {
                    if (timer !== undefined) clearTimeout(timer);
                  }
                })();
                textReadPromises.push(task);
              },
              abortController.signal
            );
          } catch {
            // Ensure already-discovered files still finish inspection even if scan throws
          }

          scanFinished = true;
          checkDone();
          await allDonePromise;
          await Promise.all(textReadPromises);
        } finally {
          window.clearInterval(flushTimer);
          abortController.signal.removeEventListener('abort', onAbort);
          flushUi();

          // Reconcile all sidecars against both newly added and pre-existing queue items
          if (!abortController.signal.aborted && sidecarMapRef.current.size > 0) {
            const allRecords = Array.from(sidecarMapRef.current.values());
            setItems((prev) => {
              const next = prev.map((it) => {
                const sidecars = findSidecarsForImage(it.relativePath, allRecords);
                if (!sidecars.txt && !sidecars.info) return it;
                const nextMeta = mergeSidecarMetadata(it.metadata, sidecars);
                if (nextMeta === it.metadata) return it;
                if (isBatchZipActiveRef.current && it.status !== 'idle' && it.status !== 'queued') {
                  return { ...it, metadata: nextMeta };
                }
                if (it.convertedUrl) URL.revokeObjectURL(it.convertedUrl);
                if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
                return {
                  ...it,
                  metadata: nextMeta,
                  status: 'idle' as const,
                  statusMessage: undefined,
                  convertedBlob: undefined,
                  convertedUrl: undefined,
                  convertedFormat: undefined,
                  convertedSize: undefined,
                  convertedWidth: undefined,
                  convertedHeight: undefined,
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
              });
              itemsRef.current = next;
              return next;
            });
          }

          if (scanAbortRef.current === abortController) {
            scanAbortRef.current = null;
          }
          if (activeScanPromiseRef.current === scanPromise) {
            activeScanPromiseRef.current = null;
          }
          isScanningRef.current = false;
          setIsScanning(false);
          if (!isBatchZipActiveRef.current) {
            setOperation(IDLE_OPERATION);
          }
          notifyScanOrBatchWaiters();
        }

        return { addedCount, discoveredCount, readErrors };
      };

      const scanPromise = runIngest();
      activeScanPromiseRef.current = scanPromise;
      return scanPromise;
    },
    [effectiveConcurrency, notifyScanOrBatchWaiters]
  );

  const handleDropSnapshot = useCallback(
    async (snapshot: CapturedDataTransferSnapshot) => {
      if (operation.active) return;
      let diagnostics: ScanDiagnostics | null = null;
      const ingestResult = await streamIngest((pushFile, pushTextFile, signal) =>
        scanCapturedDataTransfer(snapshot, {
          onFile: pushFile,
          onTextFile: pushTextFile,
          onDiagnostics: (d) => {
            diagnostics = d;
          },
          signal,
        })
      );

      const finalDiag = diagnostics as ScanDiagnostics | null;
      if (ingestResult.addedCount > 0) {
        if (ingestResult.readErrors.length > 0) {
          setDropNotice({
            title: `Loaded ${ingestResult.addedCount} image(s), skipped ${ingestResult.readErrors.length} unreadable file(s)`,
            message:
              'Some files failed to read (on Windows, paths exceeding 260 characters cause NotFoundError in Chrome).',
            details: `errors=[${ingestResult.readErrors.slice(0, 3).join(' | ')}]`,
          });
        } else {
          setDropNotice(null);
        }
      } else if (finalDiag) {
        setDropNotice(buildEmptyDropNotice(finalDiag, ingestResult.readErrors));
      }
    },
    [streamIngest, operation.active]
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

    const { images, textFiles } = scanFileListWithSidecars(files);
    const totalSelected = files.length;

    try {
      if (images.length > 0 || textFiles.length > 0) {
        const ingestResult = await streamIngest(
          async (pushFile, pushTextFile, signal) => {
            for (const txtEntry of textFiles) {
              if (signal.aborted) break;
              pushTextFile(txtEntry);
            }
            for (const entry of images) {
              if (signal.aborted) break;
              pushFile(entry);
            }
          }
        );

        if (ingestResult.addedCount > 0) {
          if (ingestResult.readErrors.length > 0) {
            setDropNotice({
              title: `Loaded ${ingestResult.addedCount} image(s), skipped ${ingestResult.readErrors.length} unreadable file(s)`,
              message:
                'Some files could not be read by Chrome (on Windows, folder + filename > 260 characters causes NotFoundError).',
              details: `errors=[${ingestResult.readErrors.slice(0, 3).join(' | ')}]`,
            });
          } else {
            setDropNotice(null);
          }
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
    pendingDownloadIdsRef.current.delete(id);
    setItems((prev) => {
      const target = prev.find((it) => it.id === id);
      if (target) {
        URL.revokeObjectURL(target.sourceUrl);
        if (target.thumbnailUrl) URL.revokeObjectURL(target.thumbnailUrl);
        if (target.convertedUrl) URL.revokeObjectURL(target.convertedUrl);
        if (target.previewUrl) URL.revokeObjectURL(target.previewUrl);
      }
      const next = prev.filter((it) => it.id !== id);
      if (selectedId === id) {
        setSelectedId(next[0]?.id ?? null);
      }
      return next;
    });
  };

  const handleClearQueue = () => {
    cancelThumbnailsForIds();
    pendingDownloadIdsRef.current.clear();
    sidecarMapRef.current.clear();
    setDropNotice(null);
    for (const item of items) {
      URL.revokeObjectURL(item.sourceUrl);
      if (item.thumbnailUrl) URL.revokeObjectURL(item.thumbnailUrl);
      if (item.convertedUrl) URL.revokeObjectURL(item.convertedUrl);
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setItems([]);
    setSelectedId(null);
  };

  const discardAllConverted = useCallback(() => {
    pendingDownloadIdsRef.current.clear();
    setItems((prev) =>
      prev.map((it) => {
        if (it.convertedUrl) URL.revokeObjectURL(it.convertedUrl);
        if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
        return {
          ...it,
          status: 'idle',
          statusMessage: undefined,
          convertedBlob: undefined,
          convertedUrl: undefined,
          convertedFormat: undefined,
          convertedSize: undefined,
          convertedWidth: undefined,
          convertedHeight: undefined,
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
      })
    );
  }, []);

  const handleSettingsChange = useCallback(
    (next: CompressionSettings) => {
      if (next.format !== settings.format) {
        discardAllConverted();
      }
      setSettings(next);
    },
    [settings.format, discardAllConverted]
  );

  const handleResetSettings = useCallback(() => {
    if (DEFAULT_SETTINGS.format !== settings.format) {
      discardAllConverted();
    }
    setSettings(DEFAULT_SETTINGS);
  }, [settings.format, discardAllConverted]);

  const convertItemWithSettings = useCallback(
    async (
      item: ImageQueueItem,
      activeSettings: CompressionSettings,
      sig: string,
      channel: 'preview' | 'batch',
      abortIfStaleSig = false
    ): Promise<{ blob: Blob; format: TargetFormat } | null> => {
      setItems((prev) =>
        prev.map((it) =>
          it.id === item.id
            ? {
                ...it,
                status: 'converting',
                statusMessage: undefined,
                isPreviewing: channel === 'preview',
                previewError: undefined,
              }
            : it
        )
      );

      try {
        const result = await convertImageInWorker(
          item.sourceFile,
          item.metadata,
          activeSettings,
          channel
        );
        if (abortIfStaleSig && sig !== latestSigRef.current) {
          setItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    isPreviewing: false,
                    status: it.convertedUrl
                      ? it.statusMessage
                        ? 'warning'
                        : 'converted'
                      : 'idle',
                  }
                : it
            )
          );
          return null;
        }
        const nextUrl = URL.createObjectURL(result.blob);

        setItems((prev) =>
          prev.map((it) => {
            if (it.id !== item.id) return it;
            if (it.convertedUrl) URL.revokeObjectURL(it.convertedUrl);
            if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
            return {
              ...it,
              status: result.warningMessage ? 'warning' : 'converted',
              statusMessage: result.warningMessage,
              convertedBlob: result.blob,
              convertedUrl: nextUrl,
              convertedFormat: result.format,
              convertedSize: result.blob.size,
              convertedWidth: result.width,
              convertedHeight: result.height,
              metadataVerified: result.metadataVerified,
              settingsSignature: sig,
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
          })
        );

        if (pendingDownloadIdsRef.current.has(item.id)) {
          pendingDownloadIdsRef.current.delete(item.id);
          const outName = replaceExtension(item.name, result.format);
          triggerBlobDownload(result.blob, outName);
        }

        return { blob: result.blob, format: result.format };
      } catch (err) {
        pendingDownloadIdsRef.current.delete(item.id);
        if (
          err instanceof BatchCancelledError ||
          (channel === 'batch' && cancelBatchRef.current)
        ) {
          setItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    isPreviewing: false,
                    status: it.convertedUrl
                      ? it.statusMessage
                        ? 'warning'
                        : 'converted'
                      : 'idle',
                  }
                : it
            )
          );
          return null;
        }
        if (abortIfStaleSig && sig !== latestSigRef.current) {
          setItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    isPreviewing: false,
                    status: it.convertedUrl
                      ? it.statusMessage
                        ? 'warning'
                        : 'converted'
                      : 'idle',
                  }
                : it
            )
          );
          return null;
        }
        const msg =
          err instanceof Error ? err.message : 'Failed to encode image';
        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  isPreviewing: false,
                  status: 'error',
                  statusMessage: msg,
                  previewError: msg,
                  settingsSignature: sig,
                }
              : it
          )
        );
        return null;
      }
    },
    []
  );

  const handleConvertSingle = async (item: ImageQueueItem) => {
    if (operation.active) return;
    const sig = getSettingsSignature(effectiveSettings);
    await convertItemWithSettings(item, effectiveSettings, sig, 'preview', true);
  };

  // Automatically compress selected image in background worker whenever selected image or settings change
  const currentSettingsSig = getSettingsSignature(effectiveSettings);
  useEffect(() => {
    if (operation.active || !selectedId) return;
    const target = itemsRef.current.find((it) => it.id === selectedId);
    if (!target) return;
    if (target.isPreviewing || target.status === 'converting' || target.status === 'queued') {
      return;
    }
    // Skip if already converted (or failed) under the exact active settings
    if (
      (target.convertedUrl && target.settingsSignature === currentSettingsSig) ||
      (target.status === 'error' && target.settingsSignature === currentSettingsSig)
    ) {
      return;
    }

    const delay = target.convertedUrl ? 220 : 40;
    const timer = window.setTimeout(() => {
      const latest = itemsRef.current.find((it) => it.id === selectedId);
      if (!latest || latest.isPreviewing || latest.status === 'converting') return;
      if (
        (latest.convertedUrl && latest.settingsSignature === currentSettingsSig) ||
        (latest.status === 'error' && latest.settingsSignature === currentSettingsSig)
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
    operation.active,
    items.length,
    convertItemWithSettings,
    effectiveSettings,
  ]);

  const handleConvertAll = async () => {
    if (operation.active || items.length === 0) return;

    const sig = getSettingsSignature(effectiveSettings);
    const staleOrPending = items.filter(
      (it) =>
        (it.status !== 'converted' && it.status !== 'warning') ||
        it.settingsSignature !== sig
    );
    const targets = staleOrPending.length > 0 ? staleOrPending : items;
    const targetIds = new Set(targets.map((t) => t.id));

    cancelBatchRef.current = false;

    setItems((prev) =>
      prev.map((it) =>
        targetIds.has(it.id) ? { ...it, status: 'queued', statusMessage: undefined } : it
      )
    );

    let completed = 0;
    const total = targets.length;
    const totalPixels = targets.reduce(
      (sum, it) =>
        sum +
        Math.max(
          1,
          it.width *
            it.height *
            effectiveSettings.resizeScale *
            effectiveSettings.resizeScale
        ),
      0
    );
    let completedPixels = 0;
    const startedAt = Date.now();
    let currentFileName = targets[0]?.name || '';

    const computeTiming = () => {
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const elapsedSeconds = elapsedMs / 1000;
      let etaSeconds: number | null = null;
      if (completed > 0 && completedPixels > 0) {
        const remainingPixels = Math.max(0, totalPixels - completedPixels);
        const msPerPixel = elapsedMs / completedPixels;
        etaSeconds = (remainingPixels * msPerPixel) / 1000;
      }
      return { elapsedSeconds, etaSeconds };
    };

    setOperation({
      active: true,
      kind: 'converting',
      label: `Converting (${effectiveSettings.engine.toUpperCase()}) to ${effectiveSettings.format.toUpperCase()}`,
      completed: 0,
      total,
      currentFileName,
      startedAt,
      elapsedSeconds: 0,
      etaSeconds: null,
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
            }
          : prev
      );
    }, 500);

    let cursor = 0;
    const workerCount = Math.min(effectiveSettings.concurrency, targets.length);

    const runWorker = async () => {
      while (cursor < targets.length && !cancelBatchRef.current) {
        const index = cursor++;
        const target = targets[index];
        if (!target) break;

        currentFileName = target.name;
        setOperation((prev) => ({
          ...prev,
          currentFileName,
        }));

        await convertItemWithSettings(target, effectiveSettings, sig, 'batch');
        completed++;
        completedPixels += Math.max(
          1,
          target.width *
            target.height *
            effectiveSettings.resizeScale *
            effectiveSettings.resizeScale
        );

        const { elapsedSeconds, etaSeconds } = computeTiming();
        setOperation((prev) => ({
          ...prev,
          completed,
          currentFileName: target.name,
          elapsedSeconds,
          etaSeconds,
        }));
      }
    };

    setBatchConversionPriority(true);
    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    } finally {
      window.clearInterval(etaTimer);
      setBatchConversionPriority(false);
    }

    // Revert any unstarted or interrupted items back cleanly if user cancelled
    if (cancelBatchRef.current) {
      setItems((prev) =>
        prev.map((it) =>
          it.status === 'queued' || it.status === 'converting'
            ? {
                ...it,
                status: it.convertedUrl
                  ? it.statusMessage
                    ? 'warning'
                    : 'converted'
                  : 'idle',
              }
            : it
        )
      );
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

    const sig = getSettingsSignature(effectiveSettings);

    let zipSession: ZipStreamSession | null = null;
    try {
      zipSession = await createZipStreamSession();
      zipSessionRef.current = zipSession;
    } catch {
      isBatchZipActiveRef.current = false;
      setIsBatchZipActive(false);
      return;
    }

    const zipAddPromises: Promise<void>[] = [];
    const queueZipEntry = (
      item: ImageQueueItem,
      blob: Blob,
      format: TargetFormat
    ) => {
      if (!zipSession || cancelBatchRef.current) return;
      const outPath = replaceExtension(item.relativePath || item.name, format);
      zipAddPromises.push(
        zipSession.addFile(outPath, blob, item.sourceFile.lastModified)
      );
    };

    const handledIds = new Set<string>();
    const pendingConvertQueue: ImageQueueItem[] = [];
    let discoveredTargetCount = 0;
    let packedReadyCount = 0;
    let totalPixels = 0;
    let completed = 0;
    let completedPixels = 0;
    let activeConvertWorkers = 0;
    const startedAt = Date.now();
    let currentFileName = '';

    const collectNewItems = () => {
      const newlyQueuedIds: string[] = [];
      for (const it of itemsRef.current) {
        if (handledIds.has(it.id)) continue;
        handledIds.add(it.id);

        if (
          (it.status === 'converted' || it.status === 'warning') &&
          it.settingsSignature === sig &&
          it.convertedBlob &&
          it.convertedFormat
        ) {
          packedReadyCount++;
          queueZipEntry(it, it.convertedBlob, it.convertedFormat);
        } else {
          pendingConvertQueue.push(it);
          discoveredTargetCount++;
          totalPixels += Math.max(
            1,
            it.width *
              it.height *
              effectiveSettings.resizeScale *
              effectiveSettings.resizeScale
          );
          if (!currentFileName) currentFileName = it.name;
          newlyQueuedIds.push(it.id);
        }
      }

      if (newlyQueuedIds.length > 0) {
        const queuedSet = new Set(newlyQueuedIds);
        setItems((prev) =>
          prev.map((it) =>
            queuedSet.has(it.id)
              ? { ...it, status: 'queued', statusMessage: undefined }
              : it
          )
        );
      }
    };

    collectNewItems();

    const computeTiming = () => {
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const elapsedSeconds = elapsedMs / 1000;
      let etaSeconds: number | null = null;
      if (completed > 0 && completedPixels > 0 && !isScanningRef.current) {
        const remainingPixels = Math.max(0, totalPixels - completedPixels);
        const msPerPixel = elapsedMs / completedPixels;
        etaSeconds = (remainingPixels * msPerPixel) / 1000;
      }
      return { elapsedSeconds, etaSeconds };
    };

    const updateConvertingOperation = (waitingForScan = false) => {
      if (cancelBatchRef.current) return;
      const { elapsedSeconds, etaSeconds } = computeTiming();
      const totalForBar = Math.max(1, discoveredTargetCount);
      setOperation({
        active: true,
        kind: 'converting',
        label: waitingForScan
          ? `Waiting for remaining files to load (${effectiveSettings.engine.toUpperCase()})`
          : isScanningRef.current
            ? `Converting & loading files (${effectiveSettings.engine.toUpperCase()})`
            : `Converting & packing ZIP (${effectiveSettings.engine.toUpperCase()})`,
        completed,
        total: discoveredTargetCount > 0 ? totalForBar : 0,
        currentFileName,
        startedAt,
        elapsedSeconds,
        etaSeconds,
      });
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
          const zipRes = await zipSession.finalize();
          if (zipRes.entriesCount > 0) {
            const stamp = new Date().toISOString().slice(0, 10);
            triggerBlobDownload(zipRes.blob, `comfyui-converted-${stamp}.zip`);
          }
        }
      } finally {
        zipSessionRef.current = null;
        isBatchZipActiveRef.current = false;
        setIsBatchZipActive(false);
        setOperation(IDLE_OPERATION);
      }
      return;
    }

    updateConvertingOperation(false);

    const etaTimer = window.setInterval(() => {
      if (cancelBatchRef.current) return;
      const waiting =
        activeConvertWorkers === 0 &&
        pendingConvertQueue.length === 0 &&
        (isScanningRef.current || activeScanPromiseRef.current !== null);
      updateConvertingOperation(waiting);
    }, 500);

    const waitForScanOrCancel = () =>
      new Promise<void>((resolve) => {
        if (cancelBatchRef.current) {
          resolve();
          return;
        }
        scanWaitersRef.current.add(resolve);
      });

    const workerCount = Math.max(1, effectiveSettings.concurrency);

    const runWorker = async () => {
      while (!cancelBatchRef.current) {
        collectNewItems();
        const target = pendingConvertQueue.shift();
        if (target) {
          activeConvertWorkers++;
          currentFileName = target.name;
          updateConvertingOperation(false);

          try {
            const res = await convertItemWithSettings(
              target,
              effectiveSettings,
              sig,
              'batch'
            );
            if (res && !cancelBatchRef.current) {
              queueZipEntry(target, res.blob, res.format);
            }
          } finally {
            completed++;
            completedPixels += Math.max(
              1,
              target.width *
                target.height *
                effectiveSettings.resizeScale *
                effectiveSettings.resizeScale
            );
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
        if (pendingConvertQueue.length === 0) {
          break;
        }
      }
    };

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
        if (pendingConvertQueue.length > 0) {
          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        } else {
          break;
        }
      }

      if (!cancelBatchRef.current) {
        collectNewItems();
        if (pendingConvertQueue.length > 0) {
          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        }
      }
    } finally {
      window.clearInterval(etaTimer);
      setBatchConversionPriority(false);
    }

    if (cancelBatchRef.current) {
      zipSession.abort();
      zipSessionRef.current = null;
      isBatchZipActiveRef.current = false;
      setIsBatchZipActive(false);
      setItems((prev) =>
        prev.map((it) =>
          it.status === 'queued' || it.status === 'converting'
            ? {
                ...it,
                status: it.convertedUrl
                  ? it.statusMessage
                    ? 'warning'
                    : 'converted'
                  : 'idle',
              }
            : it
        )
      );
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
      const zipRes = await zipSession.finalize();
      if (zipRes.entriesCount > 0) {
        const stamp = new Date().toISOString().slice(0, 10);
        triggerBlobDownload(zipRes.blob, `comfyui-converted-${stamp}.zip`);
      }
    } catch {
      // Ignore if aborted during finalization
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
    notifyScanOrBatchWaiters();
    setOperation(IDLE_OPERATION);
  };

  const handleDownloadOne = (item: ImageQueueItem) => {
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
    const ready = items.filter(
      (it) =>
        (it.status === 'converted' || it.status === 'warning') &&
        it.convertedBlob &&
        it.convertedFormat
    );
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
        const outPath = replaceExtension(
          item.relativePath || item.name,
          item.convertedFormat!
        );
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
    } finally {
      zipSessionRef.current = null;
      setOperation(IDLE_OPERATION);
    }
  };

  const selectedItem = useMemo(
    () => items.find((it) => it.id === selectedId) ?? null,
    [items, selectedId]
  );

  const storageSummary = useMemo(
    () => computeStorageSummary(items, settings, estimatedBpp, isEstimating),
    [items, settings, estimatedBpp, isEstimating]
  );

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
        accept="image/png,image/jpeg,image/webp,image/avif,text/plain,.png,.jpg,.jpeg,.webp,.avif,.txt"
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
        totalItems={items.length}
        convertedCount={storageSummary.convertedCount}
        onAddFilesClick={() => fileInputRef.current?.click()}
        onAddFolderClick={() => folderInputRef.current?.click()}
        onClearQueue={handleClearQueue}
        onCancelOperation={handleCancelOperation}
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
            (operation.active && operation.kind !== 'scanning')
          }
          thumbnailSize={settings.thumbnailSize}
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
          onSelect={(id) => setSelectedId(id)}
          onThumbnailSizeChange={(thumbnailSize) =>
            setSettings((prev) => ({ ...prev, thumbnailSize }))
          }
          onDownloadOne={handleDownloadOne}
          onRemoveOne={handleRemoveOne}
          onConvertAll={handleConvertAll}
          onConvertAndDownloadAll={handleConvertAndDownloadAll}
          onCancelBatch={handleCancelOperation}
          onDownloadAllConverted={handleDownloadAllConverted}
          onAddFilesClick={() => fileInputRef.current?.click()}
          onAddFolderClick={() => folderInputRef.current?.click()}
        />

        <SideBySideComparator
          item={selectedItem}
          isBusy={operation.active}
          splitDirection={settings.splitDirection}
          onSplitDirectionChange={(splitDirection) =>
            setSettings((prev) => ({ ...prev, splitDirection }))
          }
          onConvertSingle={handleConvertSingle}
          onOpenMetadata={() => setMetadataModalOpen(true)}
        />

        <SettingsPanel
          settings={settings}
          storageSummary={storageSummary}
          capabilities={capabilities}
          isBusy={operation.active}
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
      {metadataModalOpen && (
        <MetadataModal
          item={selectedItem}
          onClose={() => setMetadataModalOpen(false)}
        />
      )}
    </div>
  );
}
