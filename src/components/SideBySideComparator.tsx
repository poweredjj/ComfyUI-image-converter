import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Columns2,
  Compass,
  Contrast,
  Download,
  File as FileIcon,
  FileCode2,
  Grid,
  Loader2,
  Maximize,
  Maximize2,
  Minimize,
  Play,
  Rows2,
  SplitSquareHorizontal,
  Square,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { formatBytes } from '../lib/fileScanner';
import type {
  DiffAmplification,
  ImageQueueItem,
  SplitDirection,
} from '../types/converter';
import { ImageNavigator } from './ImageNavigator';

interface SideBySideComparatorProps {
  item: ImageQueueItem | null;
  splitDirection: SplitDirection;
  onSplitDirectionChange: (direction: SplitDirection) => void;
  onConvertSingle: (item: ImageQueueItem) => void;
  onDownloadOne?: (item: ImageQueueItem) => void;
  onSourceImageError?: (item: ImageQueueItem) => void;
  onOpenMetadata: () => void;
}

export const SideBySideComparator: React.FC<SideBySideComparatorProps> = ({
  item,
  splitDirection,
  onSplitDirectionChange,
  onConvertSingle,
  onDownloadOne,
  onSourceImageError,
  onOpenMetadata,
}) => {
  const containerRef = useRef<HTMLElement>(null);
  const leftPaneRef = useRef<HTMLDivElement>(null);
  const [paneSize, setPaneSize] = useState({ width: 400, height: 400 });
  const [zoomMode, setZoomMode] = useState<'fit' | 'custom'>('fit');
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [checkerboard, setCheckerboard] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [holdingBefore, setHoldingBefore] = useState(false);
  const [sourceLoadError, setSourceLoadError] = useState(false);
  const [wipePercent, setWipePercent] = useState(50);
  const [diffAmp, setDiffAmp] = useState<DiffAmplification>('off');
  const [diffCanvasDims, setDiffCanvasDims] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const diffCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wipeContainerRef = useRef<HTMLDivElement | null>(null);
  const wipeDraggingRef = useRef(false);
  const [showNavigator, setShowNavigator] = useState<boolean>(() => {
    try {
      return localStorage.getItem('comfy-navigator-open') === '1';
    } catch {
      return false;
    }
  });

  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  }>({ active: false, moved: false, startX: 0, startY: 0, origPanX: 0, origPanY: 0 });

  const imgWidth = item?.width || 1024;
  const imgHeight = item?.height || 1024;

  const computeFitTransform = useCallback(
    (pw: number, ph: number, iw: number, ih: number) => {
      const pad = 8;
      const availW = Math.max(40, pw - pad * 2);
      const availH = Math.max(40, ph - pad * 2);
      const fitScale = Math.min(availW / iw, availH / ih);
      const x = (pw - iw * fitScale) / 2;
      const y = (ph - ih * fitScale) / 2;
      return { scale: fitScale, x, y };
    },
    []
  );

  // Measure left pane container whenever an image is mounted or window resizes
  const hasItem = Boolean(item);
  useLayoutEffect(() => {
    const el = leftPaneRef.current;
    if (!el) return;

    const updateSize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setPaneSize({ width: w, height: h });
      }
    };
    updateSize();

    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasItem, splitDirection]);

  // Ensure hold-to-compare state never gets stuck across item/mode switches or window blur
  useEffect(() => {
    setHoldingBefore(false);
  }, [item?.id, splitDirection]);

  // Reset source-image error flag whenever switching items or receiving a refreshed source URL
  useEffect(() => {
    setSourceLoadError(false);
  }, [item?.id, item?.sourceUrl]);

  useEffect(() => {
    const resetHold = () => setHoldingBefore(false);
    window.addEventListener('blur', resetHold);
    return () => window.removeEventListener('blur', resetHold);
  }, []);

  // Re-fit when switching selected image, toggling split/fullscreen, or resizing while in fit mode
  useEffect(() => {
    if (!item) return;
    if (zoomMode === 'fit') {
      const el = leftPaneRef.current;
      const pw = el && el.clientWidth > 0 ? el.clientWidth : paneSize.width;
      const ph = el && el.clientHeight > 0 ? el.clientHeight : paneSize.height;
      const fit = computeFitTransform(pw, ph, item.width, item.height);
      setScale(fit.scale);
      setPan({ x: fit.x, y: fit.y });
    }
  }, [
    item?.id,
    item?.width,
    item?.height,
    paneSize.width,
    paneSize.height,
    splitDirection,
    isFullscreen,
    zoomMode,
    computeFitTransform,
  ]);

  // Preserve custom zoom when switching images; only re-center at the same scale if completely off-screen
  useEffect(() => {
    if (!item || zoomMode !== 'custom') return;
    const el = leftPaneRef.current;
    const pw = el && el.clientWidth > 0 ? el.clientWidth : paneSize.width;
    const ph = el && el.clientHeight > 0 ? el.clientHeight : paneSize.height;
    const scaledW = item.width * scale;
    const scaledH = item.height * scale;
    const isOffScreen =
      pan.x + scaledW < 24 ||
      pan.x > pw - 24 ||
      pan.y + scaledH < 24 ||
      pan.y > ph - 24;
    if (isOffScreen) {
      setPan({
        x: (pw - scaledW) / 2,
        y: (ph - scaledH) / 2,
      });
    }
    // Intentionally run only when switching to a different image
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id]);

  const enteredNativeFsRef = useRef(false);

  // Exit fullscreen if queue becomes empty
  useEffect(() => {
    if (!item && isFullscreen) {
      setIsFullscreen(false);
    }
  }, [item, isFullscreen]);

  // Support Escape key and browser fullscreen exit events
  useEffect(() => {
    if (!isFullscreen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        enteredNativeFsRef.current = false;
        setIsFullscreen(false);
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
        }
      }
    };

    const handleFsChange = () => {
      if (!document.fullscreenElement && enteredNativeFsRef.current) {
        enteredNativeFsRef.current = false;
        setIsFullscreen(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('fullscreenchange', handleFsChange);
    };
  }, [isFullscreen]);

  // Keyboard fine adjustment for Wipe Curtain (ArrowLeft / ArrowRight)
  useEffect(() => {
    if (splitDirection !== 'wipe' || !item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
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
      e.preventDefault();
      const step = e.shiftKey ? 10 : 2;
      setWipePercent((prev) =>
        Math.max(0, Math.min(100, prev + (e.key === 'ArrowRight' ? step : -step)))
      );
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [splitDirection, item]);

  const activeDisplayUrl = item?.previewUrl || item?.convertedUrl;

  // Render amplified pixel difference canvas when Diff overlay is active
  useEffect(() => {
    if (diffAmp === 'off' || !item || item.itemKind === 'passthrough' || !activeDisplayUrl) {
      setDiffCanvasDims(null);
      return;
    }

    let cancelled = false;
    const loadImg = (src: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
      });

    void Promise.all([loadImg(item.sourceUrl), loadImg(activeDisplayUrl)])
      .then(([srcImg, outImg]) => {
        if (cancelled) return;
        const maxDim = 2048;
        const scaleDown = Math.min(
          1,
          maxDim / Math.max(1, item.width, item.height)
        );
        const w = Math.max(1, Math.round(item.width * scaleDown));
        const h = Math.max(1, Math.round(item.height * scaleDown));

        const c1 = document.createElement('canvas');
        c1.width = w;
        c1.height = h;
        const ctx1 = c1.getContext('2d', { willReadFrequently: true });

        const c2 = document.createElement('canvas');
        c2.width = w;
        c2.height = h;
        const ctx2 = c2.getContext('2d', { willReadFrequently: true });

        const targetCanvas = diffCanvasRef.current;
        if (!ctx1 || !ctx2 || !targetCanvas) return;

        ctx1.drawImage(srcImg, 0, 0, w, h);
        ctx2.drawImage(outImg, 0, 0, w, h);

        const d1 = ctx1.getImageData(0, 0, w, h).data;
        const d2 = ctx2.getImageData(0, 0, w, h).data;

        targetCanvas.width = w;
        targetCanvas.height = h;
        const outCtx = targetCanvas.getContext('2d');
        if (!outCtx) return;

        const outImgData = outCtx.createImageData(w, h);
        const out = outImgData.data;
        const amp = diffAmp;

        for (let i = 0; i < out.length; i += 4) {
          out[i] = Math.min(255, Math.abs(d1[i] - d2[i]) * amp);
          out[i + 1] = Math.min(255, Math.abs(d1[i + 1] - d2[i + 1]) * amp);
          out[i + 2] = Math.min(255, Math.abs(d1[i + 2] - d2[i + 2]) * amp);
          out[i + 3] = 255;
        }
        outCtx.putImageData(outImgData, 0, 0);
        setDiffCanvasDims({ width: w, height: h });
      })
      .catch(() => {
        if (!cancelled) setDiffCanvasDims(null);
      });

    return () => {
      cancelled = true;
    };
  }, [diffAmp, item?.id, item?.sourceUrl, item?.width, item?.height, item?.itemKind, activeDisplayUrl]);

  const handleToggleFullscreen = () => {
    const next = !isFullscreen;
    setIsFullscreen(next);
    if (next) {
      const el = containerRef.current;
      if (el && typeof el.requestFullscreen === 'function' && document.fullscreenEnabled) {
        void el
          .requestFullscreen()
          .then(() => {
            enteredNativeFsRef.current = true;
          })
          .catch(() => {
            enteredNativeFsRef.current = false;
          });
      }
    } else {
      enteredNativeFsRef.current = false;
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
    }
  };

  const applyZoomAtCenter = (targetScale: number) => {
    const clamped = Math.max(0.05, Math.min(16, targetScale));
    const cx = paneSize.width / 2;
    const cy = paneSize.height / 2;
    const imgX = (cx - pan.x) / scale;
    const imgY = (cy - pan.y) / scale;
    setZoomMode('custom');
    setScale(clamped);
    setPan({
      x: cx - imgX * clamped,
      y: cy - imgY * clamped,
    });
  };

  const handleFit = () => {
    setZoomMode('fit');
    const el = leftPaneRef.current;
    const pw = el && el.clientWidth > 0 ? el.clientWidth : paneSize.width;
    const ph = el && el.clientHeight > 0 ? el.clientHeight : paneSize.height;
    const fit = computeFitTransform(pw, ph, imgWidth, imgHeight);
    setScale(fit.scale);
    setPan({ x: fit.x, y: fit.y });
  };

  const handleOneToOne = () => {
    applyZoomAtCenter(1);
  };

  const handleToggleNavigator = () => {
    setShowNavigator((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('comfy-navigator-open', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  const handleNavigatorPanChange = useCallback((nextPan: { x: number; y: number }) => {
    setZoomMode('custom');
    setPan(nextPan);
  }, []);

  const handleNavigatorZoomChange = useCallback(
    (nextScale: number, focusImgPoint?: { x: number; y: number }) => {
      const clamped = Math.max(0.05, Math.min(16, nextScale));
      if (focusImgPoint) {
        setZoomMode('custom');
        setScale(clamped);
        setPan({
          x: paneSize.width / 2 - focusImgPoint.x * clamped,
          y: paneSize.height / 2 - focusImgPoint.y * clamped,
        });
        return;
      }
      const cx = paneSize.width / 2;
      const cy = paneSize.height / 2;
      const imgX = (cx - pan.x) / scale;
      const imgY = (cy - pan.y) / scale;
      setZoomMode('custom');
      setScale(clamped);
      setPan({
        x: cx - imgX * clamped,
        y: cy - imgY * clamped,
      });
    },
    [paneSize.width, paneSize.height, pan.x, pan.y, scale]
  );

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!item) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const cursorX = e.clientX - rect.left;
    const cursorY = e.clientY - rect.top;

    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextScale = Math.max(0.05, Math.min(16, scale * factor));
    const imgX = (cursorX - pan.x) / scale;
    const imgY = (cursorY - pan.y) / scale;

    setZoomMode('custom');
    setScale(nextScale);
    setPan({
      x: cursorX - imgX * nextScale,
      y: cursorY - imgY * nextScale,
    });
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!item) return;
    if (zoomMode !== 'fit') {
      handleFit();
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const pw = rect.width > 0 ? rect.width : paneSize.width;
    const ph = rect.height > 0 ? rect.height : paneSize.height;
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;

    const rawImgX = (clickX - pan.x) / scale;
    const rawImgY = (clickY - pan.y) / scale;
    const imgX = Math.max(0, Math.min(item.width, rawImgX));
    const imgY = Math.max(0, Math.min(item.height, rawImgY));

    setZoomMode('custom');
    setScale(1);
    setPan({
      x: pw / 2 - imgX,
      y: ph / 2 - imgY,
    });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!item || e.button !== 0) return;
    if (splitDirection === 'single') {
      setHoldingBefore(true);
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      origPanX: pan.x,
      origPanY: pan.y,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (!dragRef.current.moved) {
      if (Math.hypot(dx, dy) < 3) return;
      dragRef.current.moved = true;
    }
    setZoomMode('custom');
    setPan({
      x: dragRef.current.origPanX + dx,
      y: dragRef.current.origPanY + dy,
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    setHoldingBefore(false);
    if (dragRef.current.active) {
      dragRef.current.active = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
  };

  if (!item) {
    return (
      <main className="flex-1 min-w-0 bg-[#0C0E12] flex flex-col items-center justify-center p-8 text-center">
        <div className="max-w-md space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#E6EAF0]">
            Side-by-Side Compression Inspector
          </h2>
          <p className="text-sm text-[#8E97A4] leading-relaxed">
            Add ComfyUI images or output folders on the left to inspect original vs. compressed pixels side-by-side at 1:1 native zoom, verify SSIM/PSNR fidelity, and confirm workflow preservation.
          </p>
          <div className="pt-2 flex items-center justify-center gap-4 text-xs text-[#6B7482] font-mono">
            <span>PNG tEXt/iTXt</span>
            <span aria-hidden="true">·</span>
            <span>AVIF ISOBMFF Exif</span>
            <span aria-hidden="true">·</span>
            <span>SSIM / Wipe / Diff</span>
          </div>
        </div>
      </main>
    );
  }

  if (item.itemKind === 'passthrough') {
    return (
      <main className="flex-1 min-w-0 bg-[#0C0E12] flex flex-col min-h-0">
        <div className="shrink-0 bg-[#101318] border-b border-[#262C36] h-9 px-4 flex items-center justify-between gap-3">
          <span className="text-xs font-medium text-[#E6EAF0] truncate">
            {item.name}
          </span>
          <span className="text-xs font-mono text-[#60A5FA] shrink-0">
            {formatBytes(item.sourceSize)} · Copy unchanged
          </span>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
          <div className="w-12 h-12 rounded-xl bg-[#1A2230] border border-[#2D394D] flex items-center justify-center mb-4">
            <FileIcon className="w-6 h-6 text-[#60A5FA]" />
          </div>
          <h2 className="font-display text-base font-semibold text-[#E6EAF0] mb-1.5">
            Passthrough File (Unchanged)
          </h2>
          <p className="text-xs font-mono text-[#93C5FD] break-all max-w-lg mb-2">
            {item.relativePath}
          </p>
          <p className="text-xs text-[#8E97A4] max-w-md leading-relaxed mb-5">
            This non-image file will be copied byte-for-byte unchanged into the exported archive at its original subfolder path and filename.
          </p>
          {onDownloadOne && (
            <button
              type="button"
              onClick={() => onDownloadOne(item)}
              className="px-3.5 py-1.5 rounded-md bg-[#1A1E26] hover:bg-[#242A35] border border-[#2F3746] text-xs font-medium text-[#E6EAF0] inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[#4A9EFF]" />
              Download Unchanged File
            </button>
          )}
        </div>
      </main>
    );
  }

  const usingPreview = Boolean(item.previewUrl);
  const hasConverted = Boolean(item.previewUrl || item.convertedUrl);
  const displayUrl = item.previewUrl || item.convertedUrl;
  const effectiveSourceUrl =
    sourceLoadError && displayUrl ? displayUrl : item.sourceUrl;
  const showSourceFallbackNote = sourceLoadError && Boolean(displayUrl);
  const showSourceLoadingPlaceholder = sourceLoadError && !displayUrl;
  const handleSourceImgError = () => {
    if (!sourceLoadError) {
      setSourceLoadError(true);
      onSourceImageError?.(item);
    }
  };
  const displaySize = usingPreview ? item.previewSize : item.convertedSize;
  const displayFormat = usingPreview ? item.previewFormat : item.convertedFormat;
  const displayWidth =
    (usingPreview ? item.previewWidth : item.convertedWidth) ?? item.width;
  const displayHeight =
    (usingPreview ? item.previewHeight : item.convertedHeight) ?? item.height;
  const displayVerified = usingPreview
    ? Boolean(item.previewVerified)
    : item.metadataVerified;
  const displayMetrics = usingPreview
    ? item.previewQualityMetrics
    : item.qualityMetrics;
  const displayError =
    item.previewError || (!usingPreview && item.status === 'error' ? item.statusMessage : undefined);
  const isUpdatingPreview = Boolean(
    item.isPreviewing || (!usingPreview && item.status === 'converting')
  );

  const sizeDiffBytes =
    displaySize !== undefined ? item.sourceSize - displaySize : null;
  const sizeDiffPct =
    displaySize !== undefined && item.sourceSize > 0
      ? ((item.sourceSize - displaySize) / item.sourceSize) * 100
      : null;

  const zoomPercent = Math.round(scale * 100);
  const pixelated = scale >= 2;

  return (
    <main
      ref={containerRef}
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 bg-[#0C0E12] flex flex-col min-h-0'
          : 'flex-1 min-w-0 bg-[#0C0E12] flex flex-col min-h-0'
      }
    >
      {/* Fixed-Height Comparator Header (Reserved Message Bar + Controls Bar) */}
      <div className="shrink-0 bg-[#101318] border-b border-[#262C36]">
        {/* Row 1: Fixed-height File Info & Reserved Status/Message Slot */}
        <div className="h-9 px-4 border-b border-[#1B2029] flex items-center justify-between gap-3 overflow-hidden">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <span className="text-xs font-medium text-[#E6EAF0] truncate">
              {item.name}
            </span>
            <span className="text-xs font-mono text-[#8E97A4] shrink-0">
              {item.width}×{item.height}
            </span>
          </div>

          <div className="shrink-0 flex items-center justify-end gap-2.5 min-w-[210px] text-xs font-mono tabular-nums whitespace-nowrap">
            {displayMetrics && hasConverted && !displayError && (
              <span
                className="inline-flex items-center gap-1.5 text-[#C8D0DC] pr-2 border-r border-[#242A33]"
                title="Structural Similarity Index (SSIM), Peak Signal-to-Noise Ratio (PSNR), and chosen CRF"
              >
                {displayMetrics.ssim >= 0.98 ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[#22C55E] shrink-0" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-[#F59E0B] shrink-0" />
                )}
                <span>SSIM {displayMetrics.ssim.toFixed(3)}</span>
                <span className="text-[#6B7482]" aria-hidden="true">·</span>
                <span className="text-[#8E97A4]">
                  {displayMetrics.psnr >= 99.9
                    ? 'Lossless'
                    : `${displayMetrics.psnr.toFixed(1)} dB`}
                </span>
                {displayMetrics.chosenCrf !== undefined && (
                  <>
                    <span className="text-[#6B7482]" aria-hidden="true">·</span>
                    <span className="text-[#93C5FD]">
                      CRF {displayMetrics.chosenCrf}
                    </span>
                  </>
                )}
              </span>
            )}
            {displayError ? (
              <span
                className="text-[#EF4444] truncate max-w-[280px]"
                title={displayError}
              >
                {displayError || 'Preview error'}
              </span>
            ) : sizeDiffBytes !== null &&
              sizeDiffPct !== null &&
              displaySize !== undefined ? (
              <span
                className={`inline-flex items-center gap-1.5 ${
                  sizeDiffBytes >= 0 ? 'text-[#22C55E]' : 'text-[#F59E0B]'
                }`}
              >
                {isUpdatingPreview && (
                  <Loader2 className="w-3 h-3 text-[#4A9EFF] animate-spin shrink-0" />
                )}
                <span>
                  {formatBytes(item.sourceSize)} → {formatBytes(displaySize)} (
                  {sizeDiffBytes >= 0 ? '-' : '+'}
                  {Math.abs(sizeDiffPct).toFixed(1)}%)
                </span>
              </span>
            ) : isUpdatingPreview || !hasConverted ? (
              <span className="inline-flex items-center gap-1.5 text-[#93C5FD]">
                <Loader2 className="w-3 h-3 text-[#4A9EFF] animate-spin shrink-0" />
                <span>Generating preview...</span>
              </span>
            ) : null}
          </div>
        </div>

        {/* Row 2: Fixed-height Non-Wrapping Comparator Controls */}
        <div className="h-10 px-3 flex items-center justify-between gap-2 overflow-x-auto">
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onOpenMetadata}
              className="px-2 py-1 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#232934] border border-[#2A303C] rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              title="Inspect extracted ComfyUI workflow & prompt metadata"
            >
              <FileCode2 className="w-3.5 h-3.5 text-[#4A9EFF]" />
              Metadata
            </button>
            <button
              type="button"
              onClick={handleToggleNavigator}
              aria-pressed={showNavigator}
              className={`px-2 py-1 text-xs font-medium border rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                showNavigator
                  ? 'bg-[#4A9EFF]/15 border-[#4A9EFF]/60 text-[#93C5FD]'
                  : 'bg-[#1A1E26] hover:bg-[#232934] border-[#2A303C] text-[#E6EAF0]'
              }`}
              title="Toggle Photoshop-style Navigator minimap for zooming and independent panning"
            >
              <Compass
                className={`w-3.5 h-3.5 ${
                  showNavigator ? 'text-[#EF4444]' : 'text-[#4A9EFF]'
                }`}
              />
              Navigator
            </button>
            <button
              type="button"
              onClick={() => {
                setDiffAmp((prev) =>
                  prev === 'off' ? 4 : prev === 4 ? 12 : prev === 12 ? 1 : 'off'
                );
              }}
              aria-pressed={diffAmp !== 'off'}
              className={`px-2 py-1 text-xs font-medium border rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                diffAmp !== 'off'
                  ? 'bg-[#4A9EFF]/15 border-[#4A9EFF]/60 text-[#93C5FD]'
                  : 'bg-[#1A1E26] hover:bg-[#232934] border-[#2A303C] text-[#E6EAF0]'
              }`}
              title="Cycle Amplified Pixel Difference Map (Off → 4× → 12× → 1×)"
            >
              <Contrast className="w-3.5 h-3.5 text-[#4A9EFF]" />
              <span className="font-mono tabular-nums">
                {diffAmp === 'off' ? 'Diff' : `Diff ${diffAmp}×`}
              </span>
            </button>
          </div>

          <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
            <button
              type="button"
              onClick={() => setCheckerboard((v) => !v)}
              className={`p-1.5 rounded-md border transition-colors cursor-pointer ${
                checkerboard
                  ? 'bg-[#4A9EFF]/15 border-[#4A9EFF]/50 text-[#4A9EFF]'
                  : 'bg-[#1A1E26] border-[#2A303C] text-[#8E97A4] hover:text-[#E6EAF0]'
              }`}
              title="Toggle transparency checkerboard"
            >
              <Grid className="w-3.5 h-3.5" />
            </button>

            <div
              className="flex items-center bg-[#1A1E26] border border-[#2A303C] rounded-md p-0.5"
              role="group"
              aria-label="Comparison view mode"
            >
              <button
                type="button"
                onClick={() => onSplitDirectionChange('vertical')}
                className={`p-1 rounded transition-colors cursor-pointer ${
                  splitDirection === 'vertical'
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
                title="Vertical split (side-by-side)"
                aria-label="Vertical split"
              >
                <Columns2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onSplitDirectionChange('horizontal')}
                className={`p-1 rounded transition-colors cursor-pointer ${
                  splitDirection === 'horizontal'
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
                title="Horizontal split (top & bottom)"
                aria-label="Horizontal split"
              >
                <Rows2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onSplitDirectionChange('wipe')}
                className={`p-1 rounded transition-colors cursor-pointer ${
                  splitDirection === 'wipe'
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
                title="Wipe curtain overlay (drag divider or press Left/Right arrows)"
                aria-label="Wipe curtain overlay"
              >
                <SplitSquareHorizontal className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onSplitDirectionChange('single')}
                className={`p-1 rounded transition-colors cursor-pointer ${
                  splitDirection === 'single'
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
                title="Single view (hold left mouse button for Before)"
                aria-label="Single view hold to compare"
              >
                <Square className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={handleToggleFullscreen}
              className={`p-1.5 rounded-md border transition-colors cursor-pointer ${
                isFullscreen
                  ? 'bg-[#4A9EFF] border-[#4A9EFF] text-[#0B0E14]'
                  : 'bg-[#1A1E26] border-[#2A303C] text-[#8E97A4] hover:text-[#E6EAF0]'
              }`}
              title={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen comparison'}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen comparison'}
            >
              {isFullscreen ? (
                <Minimize className="w-3.5 h-3.5" />
              ) : (
                <Maximize className="w-3.5 h-3.5" />
              )}
            </button>

            <div className="flex items-center bg-[#1A1E26] border border-[#2A303C] rounded-md p-0.5">
              <button
                type="button"
                onClick={handleFit}
                className={`px-2 py-1 text-xs font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                  zoomMode === 'fit'
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
              >
                <span className="inline-flex items-center gap-1">
                  <Maximize2 className="w-3 h-3" />
                  Fit
                </span>
              </button>
              <button
                type="button"
                onClick={handleOneToOne}
                className={`px-2 py-1 text-xs font-mono font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                  zoomMode === 'custom' && Math.abs(scale - 1) < 0.01
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
                title="1:1 native pixel zoom (100%)"
              >
                1:1
              </button>
              <button
                type="button"
                onClick={() => applyZoomAtCenter(2)}
                className={`px-2 py-1 text-xs font-mono font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                  zoomMode === 'custom' && Math.abs(scale - 2) < 0.01
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
              >
                200%
              </button>
              <button
                type="button"
                onClick={() => applyZoomAtCenter(4)}
                className={`px-2 py-1 text-xs font-mono font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                  zoomMode === 'custom' && Math.abs(scale - 4) < 0.01
                    ? 'bg-[#4A9EFF] text-[#0B0E14]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
              >
                400%
              </button>
            </div>

            <button
              type="button"
              onClick={() => applyZoomAtCenter(scale / 1.25)}
              className="p-1.5 rounded-md bg-[#1A1E26] border border-[#2A303C] text-[#8E97A4] hover:text-[#E6EAF0] transition-colors cursor-pointer"
              title="Zoom out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="w-11 text-center text-xs font-mono text-[#E6EAF0]">
              {zoomPercent}%
            </span>
            <button
              type="button"
              onClick={() => applyZoomAtCenter(scale * 1.25)}
              className="p-1.5 rounded-md bg-[#1A1E26] border border-[#2A303C] text-[#8E97A4] hover:text-[#E6EAF0] transition-colors cursor-pointer"
              title="Zoom in"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Synchronized Split Panes, Wipe Curtain, or Single Hold-to-Compare Pane + Optional Floating Navigator */}
      <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
      {splitDirection === 'wipe' ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="h-8 shrink-0 px-3 border-b border-[#1E232C] bg-[#0F1217] flex items-center justify-between gap-2 text-xs whitespace-nowrap overflow-hidden">
            <span className="font-medium text-[#E6EAF0] flex items-center gap-2 min-w-0 truncate">
              <span>Before · {item.sourceFormat.toUpperCase()}</span>
              <span className="text-[#4A5260]" aria-hidden="true">/</span>
              <span
                className={hasConverted ? 'text-[#93C5FD]' : 'text-[#F59E0B]'}
                title={
                  usingPreview && item.previewEngineFallback
                    ? 'GPU busy converting queue — preview rendered on CPU'
                    : undefined
                }
              >
                {diffAmp !== 'off'
                  ? `Diff ${diffAmp}×`
                  : hasConverted
                    ? `${usingPreview ? (item.previewEngineFallback ? 'Preview (CPU)' : 'Preview') : 'After'}${displayFormat ? ` · ${displayFormat.toUpperCase()}` : ''}`
                    : isUpdatingPreview
                      ? 'Original (converting...)'
                      : 'Original'}
              </span>
              {displayVerified && hasConverted && (
                <span className="inline-flex items-center gap-1 text-[11px] text-[#22C55E] shrink-0">
                  <CheckCircle2 className="w-3 h-3" />
                  Verified
                </span>
              )}
            </span>
            <span className="font-mono tabular-nums text-[#8E97A4] shrink-0">
              Wipe {Math.round(wipePercent)}% ·{' '}
              {displaySize !== undefined
                ? `${formatBytes(item.sourceSize)} → ${formatBytes(displaySize)}`
                : `${formatBytes(item.sourceSize)}`}
            </span>
          </div>

          <div
            ref={(el) => {
              leftPaneRef.current = el;
              wipeContainerRef.current = el;
            }}
            onWheel={handleWheel}
            onDoubleClick={handleDoubleClick}
            onPointerDown={handlePointerDown}
            onPointerMove={(e) => {
              if (wipeDraggingRef.current && wipeContainerRef.current) {
                const rect = wipeContainerRef.current.getBoundingClientRect();
                if (rect.width > 0) {
                  const pct = ((e.clientX - rect.left) / rect.width) * 100;
                  setWipePercent(Math.max(0, Math.min(100, pct)));
                }
                return;
              }
              handlePointerMove(e);
            }}
            onPointerUp={(e) => {
              wipeDraggingRef.current = false;
              handlePointerUp(e);
            }}
            onPointerCancel={(e) => {
              wipeDraggingRef.current = false;
              handlePointerUp(e);
            }}
            className={`flex-1 relative overflow-hidden cursor-grab active:cursor-grabbing select-none ${
              checkerboard ? 'checkerboard-bg' : 'bg-[#090B0E]'
            }`}
          >
            {/* Right / Bottom Layer: Converted (or Amplified Diff Map when active) */}
            {hasConverted ? (
              <>
                <img
                  src={displayUrl}
                  alt={`Converted ${item.name}`}
                  draggable={false}
                  referrerPolicy="no-referrer"
                  style={{
                    width: `${item.width}px`,
                    height: `${item.height}px`,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                    transformOrigin: '0 0',
                    imageRendering: pixelated ? 'pixelated' : 'auto',
                    visibility: diffAmp !== 'off' && diffCanvasDims ? 'hidden' : 'visible',
                  }}
                  className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                />
                <canvas
                  ref={diffCanvasRef}
                  style={{
                    width: `${item.width}px`,
                    height: `${item.height}px`,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                    transformOrigin: '0 0',
                    imageRendering: 'pixelated',
                    display: diffAmp !== 'off' ? 'block' : 'none',
                  }}
                  className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                />
              </>
            ) : showSourceLoadingPlaceholder ? (
              <div className="absolute inset-0 bg-[#090B0E] flex flex-col items-center justify-center p-6 text-center pointer-events-none">
                <Loader2 className="w-6 h-6 text-[#4A9EFF] animate-spin mb-2" />
                <span className="text-xs text-[#8E97A4]">
                  Loading preview from disk...
                </span>
              </div>
            ) : (
              <img
                src={effectiveSourceUrl}
                alt={`Original ${item.name} (awaiting conversion)`}
                draggable={false}
                referrerPolicy="no-referrer"
                onError={handleSourceImgError}
                style={{
                  width: `${item.width}px`,
                  height: `${item.height}px`,
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                  transformOrigin: '0 0',
                  imageRendering: pixelated ? 'pixelated' : 'auto',
                }}
                className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
              />
            )}

            {/* Left / Clipped Layer: Original */}
            <div
              className="absolute inset-0 pointer-events-none overflow-hidden"
              style={{ clipPath: `inset(0 ${100 - wipePercent}% 0 0)` }}
            >
              {!showSourceLoadingPlaceholder && (
                <img
                  src={effectiveSourceUrl}
                  alt={`Original ${item.name}`}
                  draggable={false}
                  referrerPolicy="no-referrer"
                  onError={handleSourceImgError}
                  style={{
                    width: `${item.width}px`,
                    height: `${item.height}px`,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                    transformOrigin: '0 0',
                    imageRendering: pixelated ? 'pixelated' : 'auto',
                  }}
                  className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                />
              )}
            </div>

            {/* Wipe Curtain Divider Handle */}
            <div
              role="slider"
              aria-label="Before and after curtain position"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(wipePercent)}
              tabIndex={0}
              onPointerDown={(e) => {
                e.stopPropagation();
                if (e.button !== 0) return;
                wipeDraggingRef.current = true;
                wipeContainerRef.current?.setPointerCapture(e.pointerId);
              }}
              style={{ left: `${wipePercent}%` }}
              className="absolute inset-y-0 -translate-x-1/2 w-5 flex items-center justify-center cursor-ew-resize z-10 group"
              title="Drag wipe divider · ArrowLeft / ArrowRight to nudge"
            >
              <div className="w-0.5 h-full bg-[#4A9EFF] shadow-[0_0_8px_rgba(74,158,255,0.6)]" />
              <div className="absolute w-6 h-8 rounded border border-[#4A9EFF] bg-[#13161C]/95 flex items-center justify-center shadow-lg">
                <div className="flex gap-0.5">
                  <span className="w-0.5 h-3 bg-[#93C5FD] rounded-full" />
                  <span className="w-0.5 h-3 bg-[#93C5FD] rounded-full" />
                </div>
              </div>
            </div>

            {/* Subtle Corner Labels */}
            <div className="absolute top-3 left-3 px-2 py-0.5 rounded bg-[#13161C]/85 border border-[#2A303C] text-[10px] font-mono text-[#E6EAF0] pointer-events-none">
              BEFORE
            </div>
            <div
              className={`absolute top-3 right-3 px-2 py-0.5 rounded bg-[#13161C]/90 border text-[10px] font-mono pointer-events-none inline-flex items-center gap-1.5 ${
                hasConverted
                  ? 'border-[#2A303C] text-[#93C5FD]'
                  : 'border-[#F59E0B]/50 text-[#F59E0B] font-semibold'
              }`}
            >
              {diffAmp !== 'off' && hasConverted ? (
                `DIFF ${diffAmp}×`
              ) : hasConverted ? (
                'AFTER'
              ) : (
                <>
                  {isUpdatingPreview && (
                    <Loader2 className="w-3 h-3 text-[#F59E0B] animate-spin shrink-0" />
                  )}
                  ORIGINAL
                </>
              )}
            </div>
          </div>
        </div>
      ) : splitDirection === 'single' ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="h-8 shrink-0 px-3 border-b border-[#1E232C] bg-[#0F1217] flex items-center justify-between gap-2 text-xs whitespace-nowrap overflow-hidden">
            {holdingBefore || (!hasConverted && !displayError) ? (
              <span className="font-medium text-[#F59E0B] flex items-center gap-1.5 min-w-0 truncate">
                {holdingBefore
                  ? `Before · Original · ${item.sourceFormat.toUpperCase()}`
                  : isUpdatingPreview
                    ? `Original · ${item.sourceFormat.toUpperCase()} (converting...)`
                    : `Original · ${item.sourceFormat.toUpperCase()}`}
              </span>
            ) : (
              <span className="font-medium text-[#E6EAF0] flex items-center gap-1.5 min-w-0 truncate">
                <span
                  className="shrink-0"
                  title={
                    usingPreview && item.previewEngineFallback
                      ? 'GPU busy converting queue — preview rendered on CPU'
                      : undefined
                  }
                >
                  {diffAmp !== 'off'
                    ? `Diff ${diffAmp}×`
                    : `After · ${usingPreview ? (item.previewEngineFallback ? 'Preview (CPU)' : 'Preview') : 'Converted'}${displayFormat ? ` · ${displayFormat.toUpperCase()}` : ''}`}
                </span>
                {displayVerified && hasConverted && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-[#22C55E] shrink-0">
                    <CheckCircle2 className="w-3 h-3" />
                    {item.metadata.hasWorkflow
                      ? 'Workflow Verified'
                      : item.metadata.parameters
                        ? 'A1111 Verified'
                        : 'Metadata Verified'}
                  </span>
                )}
              </span>
            )}
            <span className="font-mono text-[#8E97A4] shrink-0">
              {holdingBefore || (!hasConverted && !displayError)
                ? `${item.width}×${item.height} · ${formatBytes(item.sourceSize)}`
                : displaySize !== undefined
                  ? `${displayWidth}×${displayHeight} · ${formatBytes(displaySize)}`
                  : 'Not generated'}
            </span>
          </div>

          <div
            ref={leftPaneRef}
            onWheel={handleWheel}
            onDoubleClick={handleDoubleClick}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            className={`flex-1 relative overflow-hidden select-none ${
              zoomMode === 'custom' ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
            } ${checkerboard ? 'checkerboard-bg' : 'bg-[#090B0E]'}`}
          >
            {/* Keep both Original and Converted decoded in DOM for instant zero-flicker Before/After toggle */}
            {!showSourceLoadingPlaceholder && (
              <img
                src={effectiveSourceUrl}
                alt={`Original ${item.name}`}
                draggable={false}
                referrerPolicy="no-referrer"
                onError={handleSourceImgError}
                style={{
                  width: `${item.width}px`,
                  height: `${item.height}px`,
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                  transformOrigin: '0 0',
                  imageRendering: pixelated ? 'pixelated' : 'auto',
                  visibility:
                    holdingBefore || (!hasConverted && !displayError)
                      ? 'visible'
                      : 'hidden',
                }}
                className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
              />
            )}
            {showSourceLoadingPlaceholder && (holdingBefore || (!hasConverted && !displayError)) && (
              <div className="absolute inset-0 bg-[#090B0E] flex flex-col items-center justify-center p-6 text-center pointer-events-none">
                <Loader2 className="w-6 h-6 text-[#4A9EFF] animate-spin mb-2" />
                <span className="text-xs text-[#8E97A4]">
                  Loading preview from disk...
                </span>
              </div>
            )}

            {hasConverted ? (
              <>
                <img
                  src={displayUrl}
                  alt={`Converted ${item.name}`}
                  draggable={false}
                  referrerPolicy="no-referrer"
                  style={{
                    width: `${item.width}px`,
                    height: `${item.height}px`,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                    transformOrigin: '0 0',
                    imageRendering: pixelated ? 'pixelated' : 'auto',
                    visibility:
                      holdingBefore || (diffAmp !== 'off' && diffCanvasDims)
                        ? 'hidden'
                        : 'visible',
                  }}
                  className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                />
                <canvas
                  ref={diffCanvasRef}
                  style={{
                    width: `${item.width}px`,
                    height: `${item.height}px`,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                    transformOrigin: '0 0',
                    imageRendering: 'pixelated',
                    display: !holdingBefore && diffAmp !== 'off' ? 'block' : 'none',
                  }}
                  className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                />
              </>
            ) : !holdingBefore && displayError ? (
              <div className="absolute inset-0 bg-[#090B0E] flex flex-col items-center justify-center p-6 text-center">
                <p className="text-sm font-medium text-[#E6EAF0] mb-1">
                  Preview generation failed
                </p>
                <p className="text-xs text-[#8E97A4] max-w-[260px] mb-4">
                  {displayError ||
                    'Unable to encode this image with the selected settings.'}
                </p>
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => onConvertSingle(item)}
                  className="px-4 py-2 rounded-md bg-[#4A9EFF] hover:bg-[#3B8EEF] text-[#0B0E14] text-xs font-semibold transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  Retry Preview
                </button>
              </div>
            ) : null}

            {(holdingBefore || (!hasConverted && !displayError)) && (
              <div className="absolute top-3 left-3 px-2.5 py-1 rounded bg-[#13161C]/90 border border-[#F59E0B]/50 text-[11px] font-mono font-semibold text-[#F59E0B] pointer-events-none inline-flex items-center gap-1.5">
                {holdingBefore ? (
                  'BEFORE · ORIGINAL'
                ) : (
                  <>
                    {isUpdatingPreview && (
                      <Loader2 className="w-3 h-3 text-[#F59E0B] animate-spin shrink-0" />
                    )}
                    ORIGINAL
                    {isUpdatingPreview ? ' · CONVERTING...' : ''}
                  </>
                )}
              </div>
            )}

            {!holdingBefore && isUpdatingPreview && hasConverted && (
              <div className="absolute top-3 right-3 px-2.5 py-1.5 rounded-md bg-[#13161C]/90 border border-[#2A303C] text-xs text-[#E6EAF0] flex items-center gap-1.5 pointer-events-none">
                <Loader2 className="w-3.5 h-3.5 text-[#4A9EFF] animate-spin" />
                Updating preview...
              </div>
            )}
          </div>
        </div>
      ) : (
        <div
          className={`flex-1 min-h-0 grid ${
            splitDirection === 'vertical'
              ? 'grid-cols-2 divide-x divide-[#262C36]'
              : 'grid-rows-2 divide-y divide-[#262C36]'
          }`}
        >
          {/* Left Pane: Original */}
          <div className="relative flex flex-col min-h-0 overflow-hidden">
            <div className="h-8 shrink-0 px-3 border-b border-[#1E232C] bg-[#0F1217] flex items-center justify-between gap-2 text-xs whitespace-nowrap overflow-hidden">
              <span className="font-medium text-[#E6EAF0] truncate">
                Original · {item.sourceFormat.toUpperCase()}
              </span>
              <span className="font-mono text-[#8E97A4] shrink-0">
                {formatBytes(item.sourceSize)}
              </span>
            </div>
            <div
              ref={leftPaneRef}
              onWheel={handleWheel}
              onDoubleClick={handleDoubleClick}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className={`flex-1 relative overflow-hidden cursor-grab active:cursor-grabbing select-none ${
                checkerboard ? 'checkerboard-bg' : 'bg-[#090B0E]'
              }`}
            >
              {showSourceLoadingPlaceholder ? (
                <div className="absolute inset-0 bg-[#090B0E] flex flex-col items-center justify-center p-6 text-center pointer-events-none">
                  <Loader2 className="w-6 h-6 text-[#4A9EFF] animate-spin mb-2" />
                  <span className="text-xs text-[#8E97A4]">
                    Loading preview from disk...
                  </span>
                </div>
              ) : (
                <>
                  <img
                    src={effectiveSourceUrl}
                    alt={`Original ${item.name}`}
                    draggable={false}
                    referrerPolicy="no-referrer"
                    onError={handleSourceImgError}
                    style={{
                      width: `${item.width}px`,
                      height: `${item.height}px`,
                      transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                      transformOrigin: '0 0',
                      imageRendering: pixelated ? 'pixelated' : 'auto',
                    }}
                    className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                  />
                  {showSourceFallbackNote && (
                    <div
                      className="absolute top-3 left-3 px-2 py-0.5 rounded bg-[#13161C]/90 border border-[#2A303C] text-[10px] font-mono text-[#93C5FD] pointer-events-none"
                      title="Original file was moved to _converted/; showing converted image"
                    >
                      MOVED → SHOWING CONVERTED
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Right Pane: Converted / Preview / Diff */}
          <div className="relative flex flex-col min-h-0 overflow-hidden">
            <div className="h-8 shrink-0 px-3 border-b border-[#1E232C] bg-[#0F1217] flex items-center justify-between gap-2 text-xs whitespace-nowrap overflow-hidden">
              <span
                className={`font-medium flex items-center gap-1.5 min-w-0 truncate ${
                  !hasConverted && !displayError
                    ? 'text-[#F59E0B]'
                    : 'text-[#E6EAF0]'
                }`}
              >
                <span
                  className="shrink-0"
                  title={
                    usingPreview && item.previewEngineFallback
                      ? 'GPU busy converting queue — preview rendered on CPU'
                      : undefined
                  }
                >
                  {diffAmp !== 'off' && hasConverted
                    ? `Diff ${diffAmp}×`
                    : hasConverted
                      ? `${usingPreview ? (item.previewEngineFallback ? 'Preview (CPU)' : 'Preview') : 'Converted'}${displayFormat ? ` · ${displayFormat.toUpperCase()}` : ''}`
                      : !displayError
                        ? isUpdatingPreview
                          ? 'Original (converting...)'
                          : 'Original'
                        : 'Conversion failed'}
                </span>
                {displayVerified && hasConverted && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-[#22C55E] shrink-0">
                    <CheckCircle2 className="w-3 h-3" />
                    {item.metadata.hasWorkflow
                      ? 'Workflow Verified'
                      : item.metadata.parameters
                        ? 'A1111 Verified'
                        : 'Metadata Verified'}
                  </span>
                )}
              </span>
              <span className="font-mono text-[#8E97A4] shrink-0">
                {displaySize !== undefined
                  ? `${displayWidth}×${displayHeight} · ${formatBytes(displaySize)}`
                  : !displayError
                    ? `${item.width}×${item.height} · ${formatBytes(item.sourceSize)}`
                    : 'Failed'}
              </span>
            </div>

            {hasConverted ? (
              <div
                onWheel={handleWheel}
                onDoubleClick={handleDoubleClick}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                className={`flex-1 relative overflow-hidden cursor-grab active:cursor-grabbing select-none ${
                  checkerboard ? 'checkerboard-bg' : 'bg-[#090B0E]'
                }`}
              >
                <img
                  src={displayUrl}
                  alt={`Converted ${item.name}`}
                  draggable={false}
                  referrerPolicy="no-referrer"
                  style={{
                    width: `${item.width}px`,
                    height: `${item.height}px`,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                    transformOrigin: '0 0',
                    imageRendering: pixelated ? 'pixelated' : 'auto',
                    visibility: diffAmp !== 'off' && diffCanvasDims ? 'hidden' : 'visible',
                  }}
                  className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                />
                <canvas
                  ref={diffCanvasRef}
                  style={{
                    width: `${item.width}px`,
                    height: `${item.height}px`,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                    transformOrigin: '0 0',
                    imageRendering: 'pixelated',
                    display: diffAmp !== 'off' ? 'block' : 'none',
                  }}
                  className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                />
                {isUpdatingPreview && (
                  <div className="absolute top-3 right-3 px-2.5 py-1.5 rounded-md bg-[#13161C]/90 border border-[#2A303C] text-xs text-[#E6EAF0] flex items-center gap-1.5 pointer-events-none">
                    <Loader2 className="w-3.5 h-3.5 text-[#4A9EFF] animate-spin" />
                    Updating preview...
                  </div>
                )}
              </div>
            ) : displayError ? (
              <div className="flex-1 bg-[#090B0E] flex flex-col items-center justify-center p-6 text-center">
                <p className="text-sm font-medium text-[#E6EAF0] mb-1">
                  Preview generation failed
                </p>
                <p className="text-xs text-[#8E97A4] max-w-[260px] mb-4">
                  {displayError ||
                    'Unable to encode this image with the selected settings.'}
                </p>
                <button
                  type="button"
                  onClick={() => onConvertSingle(item)}
                  className="px-4 py-2 rounded-md bg-[#4A9EFF] hover:bg-[#3B8EEF] text-[#0B0E14] text-xs font-semibold transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  Retry Preview
                </button>
              </div>
            ) : (
              <div
                onWheel={handleWheel}
                onDoubleClick={handleDoubleClick}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                className={`flex-1 relative overflow-hidden cursor-grab active:cursor-grabbing select-none ${
                  checkerboard ? 'checkerboard-bg' : 'bg-[#090B0E]'
                }`}
              >
                {showSourceLoadingPlaceholder ? (
                  <div className="absolute inset-0 bg-[#090B0E] flex flex-col items-center justify-center p-6 text-center pointer-events-none">
                    <Loader2 className="w-6 h-6 text-[#4A9EFF] animate-spin mb-2" />
                    <span className="text-xs text-[#8E97A4]">
                      Loading preview from disk...
                    </span>
                  </div>
                ) : (
                  <img
                    src={effectiveSourceUrl}
                    alt={`Original ${item.name} (awaiting conversion)`}
                    draggable={false}
                    referrerPolicy="no-referrer"
                    onError={handleSourceImgError}
                    style={{
                      width: `${item.width}px`,
                      height: `${item.height}px`,
                      transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                      transformOrigin: '0 0',
                      imageRendering: pixelated ? 'pixelated' : 'auto',
                    }}
                    className="absolute top-0 left-0 max-w-none pointer-events-none select-none"
                  />
                )}
                <div className="absolute top-3 right-3 px-2.5 py-1 rounded bg-[#13161C]/90 border border-[#F59E0B]/50 text-[11px] font-mono font-semibold text-[#F59E0B] pointer-events-none inline-flex items-center gap-1.5">
                  {isUpdatingPreview && (
                    <Loader2 className="w-3 h-3 text-[#F59E0B] animate-spin shrink-0" />
                  )}
                  ORIGINAL
                  {isUpdatingPreview ? ' · CONVERTING...' : ''}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

        {showNavigator && (
          <ImageNavigator
            imageUrl={effectiveSourceUrl}
            imageName={item.name}
            imgWidth={imgWidth}
            imgHeight={imgHeight}
            paneWidth={paneSize.width}
            paneHeight={paneSize.height}
            scale={scale}
            pan={pan}
            zoomMode={zoomMode}
            checkerboard={checkerboard}
            onPanChange={handleNavigatorPanChange}
            onZoomChange={handleNavigatorZoomChange}
            onFit={handleFit}
            onClose={() => {
              setShowNavigator(false);
              try {
                localStorage.setItem('comfy-navigator-open', '0');
              } catch {
                // ignore
              }
            }}
          />
        )}
      </div>

      {/* Subtle Bottom Helper Strip */}
      <div className="h-7 shrink-0 border-t border-[#1D222B] bg-[#0F1217] px-4 flex items-center justify-between gap-3 overflow-hidden text-[11px] text-[#6B7482]">
        <span className="truncate">
          {splitDirection === 'wipe'
            ? 'Drag wipe handle or press Left/Right arrows · Drag image to pan · Scroll to zoom · Double-click Fit / 100%'
            : splitDirection === 'single'
              ? 'Hold left click for Before · Drag to pan · Scroll to zoom · Double-click to toggle Fit / 100%'
              : 'Drag to pan · Scroll to zoom · Double-click to toggle Fit / 100%'}
        </span>
        <span className="font-mono shrink-0">
          {item.metadata.hasWorkflow
            ? `Workflow: ${item.metadata.nodeCount ?? '?'} nodes`
            : item.metadata.hasPrompt
              ? 'Prompt API attached'
              : item.metadata.parameters
                ? 'A1111 parameters attached'
                : Object.keys(item.metadata.extraTextChunks).length > 0
                  ? 'Extra metadata attached'
                  : 'No AI metadata detected'}
        </span>
      </div>
    </main>
  );
};
