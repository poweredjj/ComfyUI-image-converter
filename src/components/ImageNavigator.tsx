import React, { useMemo, useRef, useState } from 'react';
import { Compass, GripHorizontal, Maximize2, X, ZoomIn, ZoomOut } from 'lucide-react';

interface ImageNavigatorProps {
  imageUrl: string;
  imageName: string;
  imgWidth: number;
  imgHeight: number;
  paneWidth: number;
  paneHeight: number;
  scale: number;
  pan: { x: number; y: number };
  zoomMode: 'fit' | 'custom';
  checkerboard: boolean;
  onPanChange: (nextPan: { x: number; y: number }) => void;
  onZoomChange: (nextScale: number, focusImgPoint?: { x: number; y: number }) => void;
  onFit: () => void;
  onClose: () => void;
}

const MIN_SCALE = 0.05;
const MAX_SCALE = 16;
const NAV_MAX_W = 208;
const NAV_MAX_H = 152;

function scaleToSlider(s: number): number {
  const clamped = Math.max(MIN_SCALE, Math.min(MAX_SCALE, s));
  const minLog = Math.log(MIN_SCALE);
  const maxLog = Math.log(MAX_SCALE);
  return ((Math.log(clamped) - minLog) / (maxLog - minLog)) * 100;
}

function sliderToScale(val: number): number {
  const minLog = Math.log(MIN_SCALE);
  const maxLog = Math.log(MAX_SCALE);
  return Math.exp(minLog + (Math.max(0, Math.min(100, val)) / 100) * (maxLog - minLog));
}

export const ImageNavigator: React.FC<ImageNavigatorProps> = ({
  imageUrl,
  imageName,
  imgWidth,
  imgHeight,
  paneWidth,
  paneHeight,
  scale,
  pan,
  zoomMode,
  checkerboard,
  onPanChange,
  onZoomChange,
  onFit,
  onClose,
}) => {
  const viewportBoxRef = useRef<HTMLDivElement>(null);
  const [panelOffset, setPanelOffset] = useState({ x: 0, y: 0 });

  const panDragRef = useRef<{
    active: boolean;
    mode: 'box' | 'jump';
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  }>({
    active: false,
    mode: 'jump',
    startX: 0,
    startY: 0,
    origPanX: 0,
    origPanY: 0,
  });

  const panelDragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origOffsetX: number;
    origOffsetY: number;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    origOffsetX: 0,
    origOffsetY: 0,
  });

  const safeW = Math.max(1, imgWidth);
  const safeH = Math.max(1, imgHeight);

  const { navW, navH, scaleX, scaleY } = useMemo(() => {
    const ratioScale = Math.min(NAV_MAX_W / safeW, NAV_MAX_H / safeH);
    const w = Math.max(36, Math.round(safeW * ratioScale));
    const h = Math.max(36, Math.round(safeH * ratioScale));
    return {
      navW: w,
      navH: h,
      scaleX: w / safeW,
      scaleY: h / safeH,
    };
  }, [safeW, safeH]);

  // Visible viewport rectangle in image coordinates -> navigator thumbnail coordinates
  const viewLeftImg = (0 - pan.x) / scale;
  const viewTopImg = (0 - pan.y) / scale;
  const viewWidthImg = paneWidth / scale;
  const viewHeightImg = paneHeight / scale;

  const boxLeft = viewLeftImg * scaleX;
  const boxTop = viewTopImg * scaleY;
  const boxWidth = viewWidthImg * scaleX;
  const boxHeight = viewHeightImg * scaleY;

  const isTinyBox = boxWidth < 10 || boxHeight < 10;
  const centerNavX = boxLeft + boxWidth / 2;
  const centerNavY = boxTop + boxHeight / 2;

  const centerMainViewOnNavPoint = (clientX: number, clientY: number) => {
    const el = viewportBoxRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const localX = Math.max(0, Math.min(navW, clientX - rect.left));
    const localY = Math.max(0, Math.min(navH, clientY - rect.top));
    const targetImgX = localX / scaleX;
    const targetImgY = localY / scaleY;
    onPanChange({
      x: paneWidth / 2 - targetImgX * scale,
      y: paneHeight / 2 - targetImgY * scale,
    });
  };

  const handleNavPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);

    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;

    const insideCurrentFrame =
      localX >= boxLeft &&
      localX <= boxLeft + boxWidth &&
      localY >= boxTop &&
      localY <= boxTop + boxHeight;

    if (insideCurrentFrame) {
      panDragRef.current = {
        active: true,
        mode: 'box',
        startX: e.clientX,
        startY: e.clientY,
        origPanX: pan.x,
        origPanY: pan.y,
      };
    } else {
      panDragRef.current = {
        active: true,
        mode: 'jump',
        startX: e.clientX,
        startY: e.clientY,
        origPanX: pan.x,
        origPanY: pan.y,
      };
      centerMainViewOnNavPoint(e.clientX, e.clientY);
    }
  };

  const handleNavPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panDragRef.current.active) return;
    e.stopPropagation();
    if (panDragRef.current.mode === 'box') {
      const dxNav = e.clientX - panDragRef.current.startX;
      const dyNav = e.clientY - panDragRef.current.startY;
      const dxImg = dxNav / scaleX;
      const dyImg = dyNav / scaleY;
      onPanChange({
        x: panDragRef.current.origPanX - dxImg * scale,
        y: panDragRef.current.origPanY - dyImg * scale,
      });
    } else {
      centerMainViewOnNavPoint(e.clientX, e.clientY);
    }
  };

  const handleNavPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (panDragRef.current.active) {
      panDragRef.current.active = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
  };

  const handleNavDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const el = viewportBoxRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const localX = Math.max(0, Math.min(navW, e.clientX - rect.left));
    const localY = Math.max(0, Math.min(navH, e.clientY - rect.top));
    const targetImgX = localX / scaleX;
    const targetImgY = localY / scaleY;

    if (zoomMode === 'fit' || scale < 0.99) {
      onZoomChange(1, { x: targetImgX, y: targetImgY });
    } else {
      onFit();
    }
  };

  const handleNavWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * factor));
    const el = viewportBoxRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      const localX = Math.max(0, Math.min(navW, e.clientX - rect.left));
      const localY = Math.max(0, Math.min(navH, e.clientY - rect.top));
      onZoomChange(nextScale, { x: localX / scaleX, y: localY / scaleY });
    } else {
      onZoomChange(nextScale);
    }
  };

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    panelDragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origOffsetX: panelOffset.x,
      origOffsetY: panelOffset.y,
    };
  };

  const handleHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panelDragRef.current.active) return;
    e.stopPropagation();
    const dx = e.clientX - panelDragRef.current.startX;
    const dy = e.clientY - panelDragRef.current.startY;
    setPanelOffset({
      x: Math.min(12, Math.max(-560, panelDragRef.current.origOffsetX + dx)),
      y: Math.min(12, Math.max(-420, panelDragRef.current.origOffsetY + dy)),
    });
  };

  const handleHeaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (panelDragRef.current.active) {
      panelDragRef.current.active = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
  };

  const zoomPercent = Math.round(scale * 100);
  const sliderVal = scaleToSlider(scale);

  return (
    <div
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      style={{
        transform: `translate3d(${panelOffset.x}px, ${panelOffset.y}px, 0)`,
      }}
      className="absolute bottom-3 right-3 z-20 w-[232px] rounded-lg border border-[#2D3542] bg-[#13161C]/95 backdrop-blur-md shadow-2xl select-none overflow-hidden"
      role="region"
      aria-label="Image Navigator"
    >
      {/* Draggable Title Bar */}
      <div
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerUp}
        onPointerCancel={handleHeaderPointerUp}
        className="px-2.5 py-1.5 border-b border-[#242A34] bg-[#101318] flex items-center justify-between gap-2 cursor-move"
        title="Drag to reposition Navigator panel"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Compass className="w-3.5 h-3.5 text-[#EF4444] shrink-0" />
          <span className="text-[11px] font-semibold text-[#E6EAF0] tracking-tight">
            Navigator
          </span>
          <GripHorizontal className="w-3 h-3 text-[#6B7482] shrink-0" />
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="text-[10px] font-mono text-[#8E97A4]">
            {zoomPercent}%
          </span>
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={onClose}
            className="p-0.5 rounded text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E242E] transition-colors cursor-pointer"
            title="Hide Navigator"
            aria-label="Hide Navigator"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Full Image Thumbnail + Red Viewport Frame */}
      <div className="p-2.5 flex flex-col items-center gap-2 bg-[#0B0D11]">
        <div
          ref={viewportBoxRef}
          onPointerDown={handleNavPointerDown}
          onPointerMove={handleNavPointerMove}
          onPointerUp={handleNavPointerUp}
          onPointerCancel={handleNavPointerUp}
          onDoubleClick={handleNavDoubleClick}
          onWheel={handleNavWheel}
          style={{ width: `${navW}px`, height: `${navH}px` }}
          className={`relative overflow-hidden rounded border border-[#28303D] cursor-crosshair ${
            checkerboard ? 'checkerboard-bg' : 'bg-[#07090C]'
          }`}
          title="Click or drag to move view · Double-click to zoom 100% / Fit · Scroll to zoom"
        >
          <img
            src={imageUrl}
            alt={`Navigator ${imageName}`}
            draggable={false}
            referrerPolicy="no-referrer"
            className="w-full h-full object-fill pointer-events-none select-none"
          />

          {/* Photoshop-style Red Viewport Frame + Subtle Outer Dimming */}
          <div
            style={{
              left: `${boxLeft}px`,
              top: `${boxTop}px`,
              width: `${Math.max(4, boxWidth)}px`,
              height: `${Math.max(4, boxHeight)}px`,
            }}
            className="absolute pointer-events-none border-2 border-[#EF4444] shadow-[0_0_0_9999px_rgba(0,0,0,0.42)]"
          />

          {/* Center Crosshair Indicator when deeply zoomed in */}
          {isTinyBox && (
            <div
              style={{
                left: `${centerNavX}px`,
                top: `${centerNavY}px`,
              }}
              className="absolute -translate-x-1/2 -translate-y-1/2 w-3 h-3 pointer-events-none"
            >
              <div className="absolute inset-x-0 top-1/2 h-px bg-[#EF4444]" />
              <div className="absolute inset-y-0 left-1/2 w-px bg-[#EF4444]" />
            </div>
          )}
        </div>

        {/* Photoshop-style Zoom Slider + Quick Presets */}
        <div className="w-full space-y-1.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onZoomChange(scale / 1.25)}
              className="p-1 rounded bg-[#181C23] hover:bg-[#232934] border border-[#28303D] text-[#8E97A4] hover:text-[#E6EAF0] transition-colors cursor-pointer shrink-0"
              title="Zoom out"
              aria-label="Zoom out"
            >
              <ZoomOut className="w-3 h-3" />
            </button>
            <input
              type="range"
              min={0}
              max={100}
              step={0.5}
              value={sliderVal}
              onChange={(e) => onZoomChange(sliderToScale(Number(e.target.value)))}
              className="flex-1 min-w-0 studio-slider"
              aria-label="Navigator zoom level"
            />
            <button
              type="button"
              onClick={() => onZoomChange(scale * 1.25)}
              className="p-1 rounded bg-[#181C23] hover:bg-[#232934] border border-[#28303D] text-[#8E97A4] hover:text-[#E6EAF0] transition-colors cursor-pointer shrink-0"
              title="Zoom in"
              aria-label="Zoom in"
            >
              <ZoomIn className="w-3 h-3" />
            </button>
          </div>

          <div className="grid grid-cols-4 gap-1 text-[10px] font-mono">
            <button
              type="button"
              onClick={onFit}
              className={`py-0.5 rounded border transition-colors cursor-pointer inline-flex items-center justify-center gap-0.5 ${
                zoomMode === 'fit'
                  ? 'bg-[#4A9EFF] border-[#4A9EFF] text-[#0B0E14] font-semibold'
                  : 'bg-[#181C23] border-[#28303D] text-[#8E97A4] hover:text-[#E6EAF0]'
              }`}
              title="Fit whole image in view"
            >
              <Maximize2 className="w-2.5 h-2.5" />
              Fit
            </button>
            {([1, 2, 4] as const).map((preset) => {
              const isActive =
                zoomMode === 'custom' && Math.abs(scale - preset) < 0.01;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onZoomChange(preset)}
                  className={`py-0.5 rounded border transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-[#4A9EFF] border-[#4A9EFF] text-[#0B0E14] font-semibold'
                      : 'bg-[#181C23] border-[#28303D] text-[#8E97A4] hover:text-[#E6EAF0]'
                  }`}
                >
                  {preset * 100}%
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
