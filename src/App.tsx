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

  // Calibrated internal sample estimate state
  const [estimatedBpp, setEstimatedBpp] = useState<number>(0.18);
  const [isEstimating, setIsEstimating] = useState<boolean>(true);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const cancelBatchRef = useRef<boolean>(false);
  const dragDepthRef = useRef<number>(0);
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
    settings.avif.quality,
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

  const ingestDiscoveredFiles = useCallback(
    async (discovered: DiscoveredFile[]) => {
      if (discovered.length === 0) {
        setOperation(IDLE_OPERATION);
        return;
      }

      setOperation({
        active: true,
        kind: 'scanning',
        label: 'Reading image metadata',
        completed: 0,
        total: discovered.length,
        currentFileName: discovered[0].file.name,
      });

      const newItems: ImageQueueItem[] = [];
      const chunkSize = 6;

      for (let i = 0; i < discovered.length; i += chunkSize) {
        const slice = discovered.slice(i, i + chunkSize);
        const batchResults = await Promise.all(
          slice.map(async ({ file, relativePath }) => {
            try {
              const { format, metadata, width, height } =
                await inspectImageInWorker(file, settings.concurrency);
              const sourceUrl = URL.createObjectURL(file);
              const item: ImageQueueItem = {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
                name: file.name,
                relativePath: relativePath.replace(/^\/+/, ''),
                sourceFile: file,
                sourceUrl,
                sourceFormat: format,
                sourceSize: file.size,
                width,
                height,
                metadata,
                status: 'idle',
                metadataVerified: false,
              };
              return item;
            } catch {
              return null;
            }
          })
        );

        for (const res of batchResults) {
          if (res) newItems.push(res);
        }

        const doneCount = Math.min(discovered.length, i + slice.length);
        setOperation({
          active: true,
          kind: 'scanning',
          label: 'Reading image metadata',
          completed: doneCount,
          total: discovered.length,
          currentFileName: slice[slice.length - 1]?.file.name || '',
        });
      }

      if (newItems.length > 0) {
        setItems((prev) => [...prev, ...newItems]);
        setSelectedId((prev) => prev ?? newItems[0].id);

        // Immediately schedule background thumbnail generation (lowest priority, yields to conversions)
        for (const newItem of newItems) {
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

      setOperation(IDLE_OPERATION);
    },
    [settings.concurrency]
  );

  const handleDropDataTransfer = useCallback(
    async (dt: DataTransfer) => {
      if (operation.active) return;
      setOperation({
        active: true,
        kind: 'scanning',
        label: 'Scanning dropped files & folders',
        completed: 0,
        total: 0,
        currentFileName: '',
      });
      const discovered = await scanDataTransfer(dt, (count, currentName) => {
        setOperation({
          active: true,
          kind: 'scanning',
          label: 'Scanning dropped files & folders',
          completed: count,
          total: 0,
          currentFileName: currentName,
        });
      });
      await ingestDiscoveredFiles(discovered);
    },
    [ingestDiscoveredFiles, operation.active]
  );

  const handleFileInputChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      const discovered = scanFileList(files);
      await ingestDiscoveredFiles(discovered);
    }
    e.target.value = '';
  };

  const handleRemoveOne = (id: string) => {
    cancelThumbnailsForIds(new Set([id]));
    setItems((prev) => {
      const target = prev.find((it) => it.id === id);
      if (target) {
        URL.revokeObjectURL(target.sourceUrl);
        if (target.thumbnailUrl) URL.revokeObjectURL(target.thumbnailUrl);
        if (target.convertedUrl) URL.revokeObjectURL(target.convertedUrl);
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
    for (const item of items) {
      URL.revokeObjectURL(item.sourceUrl);
      if (item.thumbnailUrl) URL.revokeObjectURL(item.thumbnailUrl);
      if (item.convertedUrl) URL.revokeObjectURL(item.convertedUrl);
    }
    setItems([]);
    setSelectedId(null);
  };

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
            ? { ...it, status: 'converting', statusMessage: undefined }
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
          return;
        }
        const nextUrl = URL.createObjectURL(result.blob);

        setItems((prev) =>
          prev.map((it) => {
            if (it.id !== item.id) return it;
            if (it.convertedUrl) URL.revokeObjectURL(it.convertedUrl);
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
            };
          })
        );
      } catch (err) {
        if (
          err instanceof BatchCancelledError ||
          (channel === 'batch' && cancelBatchRef.current)
        ) {
          setItems((prev) =>
            prev.map((it) =>
              it.id === item.id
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
          return;
        }
        if (abortIfStaleSig && sig !== latestSigRef.current) {
          return;
        }
        const msg =
          err instanceof Error ? err.message : 'Failed to encode image';
        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  status: 'error',
                  statusMessage: msg,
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
    await convertItemWithSettings(item, settings, sig, 'preview');
  };

  // Automatically generate/update preview in background worker whenever selected image or settings change
  const currentSettingsSig = getSettingsSignature(settings);
  useEffect(() => {
    if (operation.active || !selectedId) return;
    const target = itemsRef.current.find((it) => it.id === selectedId);
    if (!target) return;
    if (target.status === 'converting' || target.status === 'queued') return;
    if (
      target.settingsSignature === currentSettingsSig &&
      (target.convertedUrl || target.status === 'error')
    ) {
      return;
    }

    const delay = target.convertedUrl ? 220 : 40;
    const timer = window.setTimeout(() => {
      const latest = itemsRef.current.find((it) => it.id === selectedId);
      if (!latest || latest.status === 'converting') return;
      if (
        latest.settingsSignature === currentSettingsSig &&
        (latest.convertedUrl || latest.status === 'error')
      ) {
        return;
      }
      void convertItemWithSettings(
        latest,
        settings,
        currentSettingsSig,
        'preview',
        true
      );
    }, delay);

    return () => window.clearTimeout(timer);
  }, [selectedId, currentSettingsSig, operation.active, items.length, convertItemWithSettings, settings]);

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
    setOperation({
      active: true,
      kind: 'converting',
      label: `Converting batch to ${settings.format.toUpperCase()}`,
      completed: 0,
      total,
      currentFileName: targets[0]?.name || '',
    });

    let cursor = 0;
    const workerCount = Math.min(settings.concurrency, targets.length);

    const runWorker = async () => {
      while (cursor < targets.length && !cancelBatchRef.current) {
        const index = cursor++;
        const target = targets[index];
        if (!target) break;

        setOperation((prev) => ({
          ...prev,
          currentFileName: target.name,
        }));

        await convertItemWithSettings(target, settings, sig, 'batch');
        completed++;

        setOperation((prev) => ({
          ...prev,
          completed,
          currentFileName: target.name,
        }));
      }
    };

    setBatchConversionPriority(true);
    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    } finally {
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
    abortBatchConversions();
    setOperation(IDLE_OPERATION);
  };

  const handleDownloadOne = (item: ImageQueueItem) => {
    if (!item.convertedBlob || !item.convertedFormat) return;
    const outName = replaceExtension(item.name, item.convertedFormat);
    triggerBlobDownload(item.convertedBlob, outName);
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
          onConvertSingle={handleConvertSingle}
          onOpenMetadata={() => setMetadataModalOpen(true)}
        />

        <SettingsPanel
          settings={settings}
          storageSummary={storageSummary}
          onChange={setSettings}
          onReset={() => setSettings(DEFAULT_SETTINGS)}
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
