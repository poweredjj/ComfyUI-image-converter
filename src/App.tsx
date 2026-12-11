import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import { Upload } from 'lucide-react';
import { MetadataModal } from './components/MetadataModal';
import { QueuePanel } from './components/QueuePanel';
import { SettingsPanel } from './components/SettingsPanel';
import { SideBySideComparator } from './components/SideBySideComparator';
import { TopBar } from './components/TopBar';
import {
  type DiscoveredFile,
  replaceExtension,
  scanDataTransfer,
  scanFileList,
} from './lib/fileScanner';
import {
  abortBatchConversions,
  BatchCancelledError,
  cancelThumbnailsForIds,
  convertImageInWorker,
  detectComputeCapabilitiesInWorker,
  enqueueThumbnailInWorker,
  inspectImageInWorker,
  setBatchConversionPriority,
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

export default function App() {
  const [settings, setSettings] = useState<CompressionSettings>(() =>
    loadSettings()
  );
  const [items, setItems] = useState<ImageQueueItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [operation, setOperation] = useState<OperationState>(IDLE_OPERATION);
  const [metadataModalOpen, setMetadataModalOpen] = useState(false);
  const [isGlobalDragging, setIsGlobalDragging] = useState(false);

  // Calibrated internal sample estimate & worker GPU capabilities
  const [estimatedBpp, setEstimatedBpp] = useState<number>(0.18);
  const [isEstimating, setIsEstimating] = useState<boolean>(true);
  const [capabilities, setCapabilities] = useState<ComputeCapabilities | null>(
    null
  );

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const cancelBatchRef = useRef<boolean>(false);
  const scanAbortRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef<number>(0);
  const pendingDownloadIdsRef = useRef<Set<string>>(new Set());
  const itemsRef = useRef<ImageQueueItem[]>(items);
  itemsRef.current = items;
  const latestSigRef = useRef<string>(getSettingsSignature(settings));
  latestSigRef.current = getSettingsSignature(settings);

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
        signal: AbortSignal
      ) => Promise<unknown>
    ) => {
      const abortController = new AbortController();
      scanAbortRef.current = abortController;

      setOperation({
        active: true,
        kind: 'scanning',
        label: 'Scanning & reading images',
        completed: 0,
        total: 0,
        currentFileName: '',
      });

      const pendingQueue: DiscoveredFile[] = [];
      const readyBuffer: ImageQueueItem[] = [];
      let discoveredCount = 0;
      let inspectedCount = 0;
      let lastFileName = '';
      let scanFinished = false;
      let activeWorkers = 0;
      const maxInspectWorkers = Math.max(4, settings.concurrency);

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
          setItems((prev) => [...prev, ...batch]);
          setSelectedId((prev) => prev ?? batch[0].id);

          for (const newItem of batch) {
            if (!newItem.thumbnailUrl) {
              enqueueThumbnailInWorker(newItem.id, newItem.sourceFile, (thumbUrl) => {
                const stillExists = itemsRef.current.some((it) => it.id === newItem.id);
                if (!stillExists) {
                  URL.revokeObjectURL(thumbUrl);
                  return;
                }
                setItems((prev) =>
                  prev.map((it) => {
                    if (it.id !== newItem.id) return it;
                    if (it.thumbnailUrl) URL.revokeObjectURL(it.thumbnailUrl);
                    return { ...it, thumbnailUrl: thumbUrl };
                  })
                );
              });
            }
          }
        }

        if (!abortController.signal.aborted) {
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
              const {
                format,
                metadata,
                width,
                height,
                thumbnailBuffer,
                thumbnailMimeType,
              } = await inspectImageInWorker(entry.file, settings.concurrency);
              if (abortController.signal.aborted) return;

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
                relativePath: entry.relativePath.replace(/^\/+/, ''),
                sourceFile: entry.file,
                sourceUrl,
                thumbnailUrl,
                sourceFormat: format,
                sourceSize: entry.file.size,
                width,
                height,
                metadata,
                status: 'idle',
                metadataVerified: false,
              };
              readyBuffer.push(item);
              lastFileName = entry.file.name;

              // Immediately flush the very first item so the list updates without delay
              if (readyBuffer.length === 1 && itemsRef.current.length === 0) {
                flushUi();
              }
            } catch {
              // Skip unreadable/cancelled file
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

      try {
        await driveScan((discovered) => {
          if (abortController.signal.aborted) return;
          discoveredCount++;
          pendingQueue.push(discovered);
          if (!lastFileName) lastFileName = discovered.file.name;
          pumpInspectors();
        }, abortController.signal);

        scanFinished = true;
        checkDone();
        await allDonePromise;
      } finally {
        window.clearInterval(flushTimer);
        abortController.signal.removeEventListener('abort', onAbort);
        flushUi();
        if (scanAbortRef.current === abortController) {
          scanAbortRef.current = null;
        }
        setOperation(IDLE_OPERATION);
      }
    },
    [settings.concurrency]
  );

  const handleDropDataTransfer = useCallback(
    async (dt: DataTransfer) => {
      if (operation.active) return;
      await streamIngest((pushFile, signal) =>
        scanDataTransfer(dt, { onFile: pushFile, signal })
      );
    },
    [streamIngest, operation.active]
  );

  const handleFileInputChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const files = e.target.files;
    if (files && files.length > 0 && !operation.active) {
      const discovered = scanFileList(files);
      e.target.value = '';
      if (discovered.length > 0) {
        await streamIngest(async (pushFile, signal) => {
          for (const entry of discovered) {
            if (signal.aborted) break;
            pushFile(entry);
          }
        });
      }
      return;
    }
    e.target.value = '';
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
    ) => {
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
          return;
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
          return;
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
          return;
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
      }
    },
    []
  );

  const handleConvertSingle = async (item: ImageQueueItem) => {
    if (operation.active) return;
    const sig = getSettingsSignature(settings);
    await convertItemWithSettings(item, settings, sig, 'preview', true);
  };

  // Automatically compress selected image in background worker whenever selected image or settings change
  const currentSettingsSig = getSettingsSignature(settings);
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
      void convertItemWithSettings(latest, settings, currentSettingsSig, 'preview', true);
    }, delay);

    return () => window.clearTimeout(timer);
  }, [
    selectedId,
    currentSettingsSig,
    operation.active,
    items.length,
    convertItemWithSettings,
    settings,
  ]);

  const handleConvertAll = async () => {
    if (operation.active || items.length === 0) return;

    const sig = getSettingsSignature(settings);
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
          it.width * it.height * settings.resizeScale * settings.resizeScale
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
      label: `Converting (${settings.engine.toUpperCase()}) to ${settings.format.toUpperCase()}`,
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
    const workerCount = Math.min(settings.concurrency, targets.length);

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

        await convertItemWithSettings(target, settings, sig, 'batch');
        completed++;
        completedPixels += Math.max(
          1,
          target.width *
            target.height *
            settings.resizeScale *
            settings.resizeScale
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

  const handleCancelOperation = () => {
    cancelBatchRef.current = true;
    scanAbortRef.current?.abort();
    abortBatchConversions();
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

    const sig = getSettingsSignature(settings);
    void convertItemWithSettings(item, settings, sig, 'preview', false);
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
      label: 'Building ZIP archive',
      completed: 0,
      total: ready.length,
      currentFileName: '',
    });

    try {
      const zip = new JSZip();
      const usedPaths = new Set<string>();

      for (let i = 0; i < ready.length; i++) {
        const item = ready[i];
        let outPath = replaceExtension(
          item.relativePath || item.name,
          item.convertedFormat!
        );

        // Ensure unique ZIP path if duplicate filenames were dropped from separate locations
        if (usedPaths.has(outPath)) {
          const dot = outPath.lastIndexOf('.');
          const stem = dot > 0 ? outPath.slice(0, dot) : outPath;
          const ext = dot > 0 ? outPath.slice(dot) : '';
          let counter = 2;
          while (usedPaths.has(`${stem} (${counter})${ext}`)) {
            counter++;
          }
          outPath = `${stem} (${counter})${ext}`;
        }
        usedPaths.add(outPath);

        zip.file(outPath, item.convertedBlob!);
        setOperation({
          active: true,
          kind: 'zipping',
          label: 'Packaging ZIP archive',
          completed: i + 1,
          total: ready.length,
          currentFileName: item.name,
        });
      }

      const zipBlob = await zip.generateAsync(
        { type: 'blob', compression: 'STORE' },
        (meta) => {
          setOperation({
            active: true,
            kind: 'zipping',
            label: 'Finalizing ZIP archive',
            completed: Math.round((meta.percent / 100) * ready.length),
            total: ready.length,
            currentFileName: meta.currentFile || '',
          });
        }
      );

      const stamp = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(zipBlob, `comfyui-converted-${stamp}.zip`);
    } finally {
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
    if (!dt?.types) return false;
    return Array.from(dt.types).includes('Files');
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
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsGlobalDragging(false);
    if (e.dataTransfer && e.dataTransfer.items?.length > 0) {
      void handleDropDataTransfer(e.dataTransfer);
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
        accept="image/png,image/jpeg,image/webp,image/avif,.png,.jpg,.jpeg,.webp,.avif"
        onChange={handleFileInputChange}
        className="hidden"
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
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

      {/* Main Three-Pane Studio Workbench */}
      <div className="flex-1 min-h-0 flex">
        <QueuePanel
          items={items}
          selectedId={selectedId}
          isBusy={operation.active}
          isConvertingBatch={operation.active && operation.kind === 'converting'}
          thumbnailSize={settings.thumbnailSize}
          storageSummary={storageSummary}
          onSelect={(id) => setSelectedId(id)}
          onThumbnailSizeChange={(thumbnailSize) =>
            setSettings((prev) => ({ ...prev, thumbnailSize }))
          }
          onDownloadOne={handleDownloadOne}
          onRemoveOne={handleRemoveOne}
          onConvertAll={handleConvertAll}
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
