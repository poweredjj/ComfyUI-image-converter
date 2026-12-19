import React from 'react';
import {
  Cpu,
  Database,
  Info,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { formatBytes } from '../lib/fileScanner';
import { resolveConcurrencyLimits } from '../lib/settingsStorage';
import type {
  CompressionSettings,
  ComputeCapabilities,
  StorageSummary,
} from '../types/converter';

interface SettingsPanelProps {
  settings: CompressionSettings;
  storageSummary: StorageSummary;
  capabilities: ComputeCapabilities | null;
  cacheBytes: number;
  isBusy: boolean;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  onChange: (next: CompressionSettings) => void;
  onReset: () => void;
  onOpenCachePanel: () => void;
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  settings,
  storageSummary,
  capabilities,
  cacheBytes,
  isBusy,
  isCollapsed,
  onToggleCollapse,
  onChange,
  onReset,
  onOpenCachePanel,
}) => {

  const gpuAdapters = capabilities?.gpuAdapters ?? [];
  const {
    cpuThreads,
    cpuMax,
    gpuMax,
    maxForEngine: maxConcurrency,
    effectiveConcurrency,
    gpuLimitReason,
    gpuAdapter: selectedGpu,
  } = resolveConcurrencyLimits(
    capabilities,
    settings.engine,
    settings.gpuId,
    settings.concurrency,
    settings.useMaxConcurrency
  );

  if (isCollapsed) {
    return (
      <aside className="w-10 shrink-0 border-l border-[#262C36] bg-[#13161C] flex flex-col items-center py-2.5 gap-3 select-none">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="p-1.5 rounded-md text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E242E] transition-colors cursor-pointer"
          title="Expand Compression Settings panel"
          aria-label="Expand Compression Settings panel"
        >
          <PanelRightOpen className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="flex-1 w-full flex flex-col items-center justify-center gap-3 text-[#8E97A4] hover:text-[#E6EAF0] transition-colors cursor-pointer"
          title="Expand Compression Settings panel"
        >
          <span className="[writing-mode:vertical-rl] text-[11px] font-medium tracking-wide uppercase">
            Settings (AVIF)
          </span>
        </button>
      </aside>
    );
  }

  return (
    <aside className="w-[300px] xl:w-[320px] shrink-0 border-l border-[#262C36] bg-[#13161C] flex flex-col min-h-0">
      <div className="px-4 py-3 border-b border-[#262C36] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="font-display text-sm font-semibold text-[#E6EAF0] truncate">
            Compression Settings
          </h2>
          {isBusy && (
            <span className="text-[10px] font-mono uppercase tracking-wide text-[#F59E0B] shrink-0">
              Locked
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={isBusy}
            onClick={onReset}
            className="px-2 py-1 text-[11px] font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2F3746] rounded-md disabled:opacity-40 transition-colors inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
            title="Reset compression settings to default values"
          >
            <RotateCcw className="w-3 h-3 text-[#4A9EFF]" />
            Reset
          </button>
          <button
            type="button"
            onClick={onToggleCollapse}
            className="p-1 rounded-md text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E242E] transition-colors cursor-pointer"
            title="Minimize Compression Settings panel"
            aria-label="Minimize Compression Settings panel"
          >
            <PanelRightClose className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-5 min-h-0">
        {/* Target Format Notice */}
        <div className="rounded-lg border border-[#263549] bg-[#101824] px-3 py-2.5 flex items-start gap-2.5">
          <Info className="w-4 h-4 text-[#4A9EFF] shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="text-xs font-medium text-[#E6EAF0]">
              Output Format: AVIF
            </p>
            <p className="text-[11px] text-[#8E97A4] leading-relaxed">
              All files will be converted to lossy AVIF to minimize file size while preserving ComfyUI workflows.
            </p>
          </div>
        </div>

        {/* Compute Engine Switcher (GPU vs CPU) */}
        <fieldset
          disabled={isBusy}
          className="space-y-5 min-w-0 border-0 p-0 m-0 disabled:opacity-60"
        >
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-[#8E97A4]">Compute Engine</span>
            <span className="text-[10px] font-mono text-[#6B7482]">
              {settings.engine === 'gpu'
                ? capabilities?.hasHardwareAv1
                  ? 'WebGL2 + HW AV1'
                  : capabilities?.hasWebGL2
                    ? 'WebGL2 + Native'
                    : 'Native Accelerated'
                : 'WASM Multi-Thread'}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1 p-1 bg-[#0C0E12] border border-[#242A33] rounded-lg">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                const nextMax = gpuMax;
                onChange({
                  ...settings,
                  engine: 'gpu',
                  concurrency: settings.useMaxConcurrency
                    ? nextMax
                    : Math.max(1, Math.min(nextMax, settings.concurrency)),
                });
              }}
              className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 flex items-center justify-center gap-1.5 ${
                settings.engine === 'gpu'
                  ? 'bg-[#252C38] text-[#4A9EFF]'
                  : 'text-[#8E97A4] hover:text-[#E6EAF0]'
              }`}
              title="Use WebGL2 GPU scaling, zero-readback canvas, WebCodecs AV1, and native browser encoders"
            >
              <Zap className="w-3.5 h-3.5" />
              GPU
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                const nextMax = cpuMax;
                onChange({
                  ...settings,
                  engine: 'cpu',
                  concurrency: settings.useMaxConcurrency
                    ? nextMax
                    : Math.max(1, Math.min(nextMax, settings.concurrency)),
                });
              }}
              className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 flex items-center justify-center gap-1.5 ${
                settings.engine === 'cpu'
                  ? 'bg-[#252C38] text-[#E6EAF0]'
                  : 'text-[#8E97A4] hover:text-[#E6EAF0]'
              }`}
              title="Use deterministic CPU WebAssembly encoder (libaom AVIF)"
            >
              <Cpu className="w-3.5 h-3.5" />
              CPU (WASM)
            </button>
          </div>

          {settings.engine === 'gpu' && gpuAdapters.length > 1 && (
            <div className="space-y-1 pt-0.5">
              <label
                htmlFor="gpu-adapter-select"
                className="block text-[11px] text-[#8E97A4]"
              >
                Active GPU Device ({gpuAdapters.length} detected)
              </label>
              <select
                id="gpu-adapter-select"
                disabled={isBusy}
                value={selectedGpu?.id || gpuAdapters[0].id}
                onChange={(e) => {
                  const nextId = e.target.value;
                  const nextGpuMax = resolveConcurrencyLimits(
                    capabilities,
                    'gpu',
                    nextId
                  ).gpuMax;
                  onChange({
                    ...settings,
                    gpuId: nextId,
                    concurrency: settings.useMaxConcurrency
                      ? nextGpuMax
                      : Math.max(1, Math.min(nextGpuMax, settings.concurrency)),
                  });
                }}
                className="w-full px-2.5 py-1.5 text-xs bg-[#0C0E12] border border-[#242A33] rounded-md text-[#E6EAF0] focus:outline-none focus:border-[#4A9EFF] disabled:opacity-60 cursor-pointer"
              >
                {gpuAdapters.map((g) => {
                  const adapterMax = resolveConcurrencyLimits(
                    capabilities,
                    'gpu',
                    g.id
                  ).gpuMax;
                  return (
                    <option key={g.id} value={g.id}>
                      {g.name} (max {adapterMax}×)
                    </option>
                  );
                })}
              </select>
            </div>
          )}

          <p className="text-[10px] text-[#6B7482] leading-relaxed">
            {settings.engine === 'gpu'
              ? !capabilities?.hasWebCodecsAv1 &&
                !capabilities?.hasNativeAvifBlob
                ? `${selectedGpu?.name || capabilities?.gpuRendererName || 'WebGL2'} active. Browser lacks WebCodecs AV1; AVIF uses WASM fallback.`
                : `${selectedGpu?.name || capabilities?.gpuRendererName || 'WebGL2 GPU'} scaling & hardware/native codecs active.`
              : `Uses software WASM codecs across up to ${cpuMax} of ${cpuThreads} CPU threads${cpuMax < cpuThreads ? ' (1 reserved for UI)' : ''}.`}
          </p>
        </div>

        {/* AVIF Controls */}
        <div className="space-y-4">
          <div className="space-y-3">
                <div className="space-y-1.5">
                  <span className="block text-xs text-[#8E97A4]">
                    Quality Mode
                  </span>
                  <div className="grid grid-cols-2 gap-1 p-1 bg-[#0C0E12] border border-[#242A33] rounded-lg">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() =>
                        onChange({
                          ...settings,
                          avif: { ...settings.avif, qualityMode: 'manual' },
                        })
                      }
                      className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed ${
                        settings.avif.qualityMode === 'manual'
                          ? 'bg-[#252C38] text-[#E6EAF0]'
                          : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                      }`}
                    >
                      Manual CRF
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() =>
                        onChange({
                          ...settings,
                          avif: { ...settings.avif, qualityMode: 'targetSsim' },
                        })
                      }
                      className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed ${
                        settings.avif.qualityMode === 'targetSsim'
                          ? 'bg-[#252C38] text-[#93C5FD]'
                          : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                      }`}
                      title="Automatically finds the smallest file size that still looks close to the original"
                    >
                      Auto-CRF
                    </button>
                  </div>
                </div>

                {settings.avif.qualityMode === 'manual' ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-[#8E97A4]">
                        CRF (Constant Rate Factor)
                      </span>
                      <span className="font-mono tabular-nums text-[#E6EAF0]">
                        {settings.avif.crf}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={63}
                      step={1}
                      disabled={isBusy}
                      value={settings.avif.crf}
                      onChange={(e) =>
                        onChange({
                          ...settings,
                          avif: {
                            ...settings.avif,
                            crf: Number(e.target.value),
                          },
                        })
                      }
                      className="w-full studio-slider disabled:cursor-not-allowed"
                    />
                    <div className="flex justify-between text-[10px] text-[#6B7482]">
                      <span>0 (Max Quality)</span>
                      <span>18 (Default)</span>
                      <span>63 (Smallest)</span>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-[#8E97A4]">
                        Minimum Visual Quality
                      </span>
                      <span className="font-mono tabular-nums text-[#93C5FD]">
                        {(settings.avif.targetSsim * 100).toFixed(1)}% (SSIM{' '}
                        {settings.avif.targetSsim.toFixed(3)})
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.95}
                      max={0.999}
                      step={0.001}
                      disabled={isBusy}
                      value={settings.avif.targetSsim}
                      onChange={(e) =>
                        onChange({
                          ...settings,
                          avif: {
                            ...settings.avif,
                            targetSsim: Number(e.target.value),
                          },
                        })
                      }
                      className="w-full studio-slider disabled:cursor-not-allowed"
                    />
                    <div className="flex justify-between text-[10px] text-[#6B7482]">
                      <span>Smaller files</span>
                      <span>Balanced (98.5%)</span>
                      <span>Near-identical</span>
                    </div>
                    <p className="text-[11px] text-[#8E97A4] leading-relaxed">
                      Automatically finds the smallest file size for each image without dropping below this quality level. Slide left to save more space, or right to keep finer details.
                    </p>
                  </div>
                )}
              </div>

            <div className="space-y-2">
              <span className="block text-xs text-[#8E97A4]">
                Chroma Subsampling
              </span>
              <div className="grid grid-cols-2 gap-1 p-1 bg-[#0C0E12] border border-[#242A33] rounded-lg">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() =>
                    onChange({
                      ...settings,
                      avif: { ...settings.avif, subsample: '420' },
                    })
                  }
                  className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed ${
                    settings.avif.subsample === '420'
                      ? 'bg-[#252C38] text-[#E6EAF0]'
                      : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                  }`}
                >
                  4:2:0 (Compact)
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() =>
                    onChange({
                      ...settings,
                      avif: { ...settings.avif, subsample: '444' },
                    })
                  }
                  className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed ${
                    settings.avif.subsample === '444'
                      ? 'bg-[#252C38] text-[#E6EAF0]'
                      : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                  }`}
                >
                  4:4:4 (Sharp)
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#8E97A4]">Effort (Speed)</span>
                <span
                  className={`font-mono tabular-nums ${
                    settings.avif.effort >= 8
                      ? 'text-[#FCA5A5]'
                      : settings.avif.effort >= 5
                        ? 'text-[#FDE68A]'
                        : 'text-[#E6EAF0]'
                  }`}
                >
                  {settings.avif.effort} / 10 (speed {10 - settings.avif.effort})
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={10}
                step={1}
                disabled={isBusy}
                value={settings.avif.effort}
                onChange={(e) =>
                  onChange({
                    ...settings,
                    avif: {
                      ...settings.avif,
                      effort: Number(e.target.value),
                    },
                  })
                }
                className="w-full studio-slider disabled:cursor-not-allowed"
              />
              <div className="flex justify-between text-[10px] text-[#6B7482]">
                <span>0 (Fastest)</span>
                <span>4 (Default)</span>
                <span>10 (Max Effort)</span>
              </div>
              {settings.avif.effort >= 5 && (
                <p
                  className={`text-[10px] leading-relaxed ${
                    settings.avif.effort >= 8
                      ? 'text-[#FCA5A5]'
                      : 'text-[#FDE68A]'
                  }`}
                >
                  {settings.avif.effort >= 8
                    ? 'Very slow: software AVIF encoding at effort 8–10 (speed 2–0) can take several minutes per high-res image for minimal extra savings.'
                    : 'Slower: effort 5–7 (speed 5–3) is significantly slower than default effort 4 (speed 6) with modest size reduction.'}
                </p>
              )}

              <div className="pt-2 space-y-1.5">
                <label
                  className={`flex items-center justify-between gap-2 text-xs text-[#E6EAF0] ${
                    isBusy ? 'cursor-not-allowed' : 'cursor-pointer'
                  }`}
                >
                  <span>Retry at 0 after timeout</span>
                  <input
                    type="checkbox"
                    disabled={isBusy}
                    checked={settings.avif.retryAtEffortZeroOnTimeout}
                    onChange={(e) =>
                      onChange({
                        ...settings,
                        avif: {
                          ...settings.avif,
                          retryAtEffortZeroOnTimeout: e.target.checked,
                        },
                      })
                    }
                    className="accent-[#4A9EFF] w-4 h-4 rounded cursor-pointer disabled:cursor-not-allowed"
                  />
                </label>
                {settings.avif.retryAtEffortZeroOnTimeout && (
                  <div className="flex items-center justify-between gap-2 text-[11px] text-[#8E97A4]">
                    <label htmlFor="effort-timeout-seconds">Timeout</label>
                    <div className="flex items-center gap-1.5">
                      <input
                        id="effort-timeout-seconds"
                        type="number"
                        min={5}
                        max={300}
                        step={5}
                        disabled={isBusy}
                        value={settings.avif.effortTimeoutSeconds}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isFinite(raw)
                            ? Math.max(5, Math.min(300, Math.round(raw)))
                            : 30;
                          onChange({
                            ...settings,
                            avif: {
                              ...settings.avif,
                              effortTimeoutSeconds: clamped,
                            },
                          });
                        }}
                        className="w-16 px-2 py-0.5 text-right font-mono tabular-nums text-xs text-[#E6EAF0] bg-[#0C0E12] border border-[#242A33] rounded focus:outline-none focus:border-[#4A9EFF] disabled:cursor-not-allowed"
                      />
                      <span className="font-mono text-[#6B7482]">s</span>
                    </div>
                  </div>
                )}
                <p className="text-[10px] text-[#6B7482] leading-relaxed">
                  {settings.avif.retryAtEffortZeroOnTimeout
                    ? settings.avif.effort > 0
                      ? `If a single image exceeds ${settings.avif.effortTimeoutSeconds}s, its worker is aborted and that image retries once at effort 0 (speed 10).`
                      : 'Currently at effort 0 — timeout retry applies only when effort is above 0.'
                    : 'Aborts a slow image after the timeout threshold and retries it once at effort 0 (speed 10).'}
                </p>
              </div>
            </div>
          </div>

        {/* Shared Resize, AVIF Policy & Disk Backup Conflict */}
        <div className="pt-4 border-t border-[#222832] space-y-4">
          <div className="space-y-1.5">
            <label
              className={`flex items-center justify-between gap-2 text-xs text-[#E6EAF0] ${
                isBusy ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
              }`}
            >
              <span>Recompress AVIF</span>
              <input
                type="checkbox"
                disabled={isBusy}
                checked={settings.recompressAvif}
                onChange={(e) =>
                  onChange({ ...settings, recompressAvif: e.target.checked })
                }
                className="accent-[#4A9EFF] w-4 h-4 rounded cursor-pointer disabled:cursor-not-allowed"
              />
            </label>
            <p className="text-[10px] text-[#6B7482] leading-relaxed">
              Off by default: skips existing .avif files when writing directly to dropped folders and treats .avif as unsupported in ZIP mode.
            </p>
          </div>

          <div className="space-y-2">
            <span className="block text-xs text-[#8E97A4]">
              Disk Backup (_converted) Conflict
            </span>
            <div className="grid grid-cols-2 gap-1 p-1 bg-[#0C0E12] border border-[#242A33] rounded-lg">
              <button
                type="button"
                disabled={isBusy}
                onClick={() =>
                  onChange({ ...settings, diskCollisionPolicy: 'rename' })
                }
                className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:opacity-60 ${
                  settings.diskCollisionPolicy === 'rename'
                    ? 'bg-[#252C38] text-[#E6EAF0]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
              >
                Rename Backup
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() =>
                  onChange({ ...settings, diskCollisionPolicy: 'overwrite' })
                }
                className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer disabled:opacity-60 ${
                  settings.diskCollisionPolicy === 'overwrite'
                    ? 'bg-[#252C38] text-[#E6EAF0]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
              >
                Overwrite
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-[#8E97A4]">
                Batch Concurrency ({settings.engine === 'gpu' ? 'GPU' : 'CPU'})
              </span>
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-[#E6EAF0] tabular-nums">
                  {effectiveConcurrency}× / {maxConcurrency}×
                </span>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() =>
                    onChange({
                      ...settings,
                      useMaxConcurrency: !settings.useMaxConcurrency,
                      concurrency: maxConcurrency,
                    })
                  }
                  className={`px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded border transition-colors cursor-pointer disabled:opacity-50 ${
                    settings.useMaxConcurrency || effectiveConcurrency === maxConcurrency
                      ? 'bg-[#4A9EFF]/20 border-[#4A9EFF]/60 text-[#93C5FD]'
                      : 'bg-[#0C0E12] border-[#2A303C] text-[#8E97A4] hover:text-[#E6EAF0]'
                  }`}
                  title={`Set to max available ${settings.engine.toUpperCase()} concurrency (${maxConcurrency}×)`}
                >
                  MAX
                </button>
              </div>
            </div>
            <input
              type="range"
              min={1}
              max={maxConcurrency}
              step={1}
              disabled={isBusy}
              value={effectiveConcurrency}
              onChange={(e) => {
                const val = Number(e.target.value);
                onChange({
                  ...settings,
                  concurrency: val,
                  useMaxConcurrency: val >= maxConcurrency,
                });
              }}
              className="w-full studio-slider disabled:opacity-50"
            />
            <div className="flex justify-between gap-2 text-[10px] text-[#6B7482] font-mono">
              <span>1×</span>
              <span className="text-right">
                {settings.engine === 'cpu'
                  ? cpuMax < cpuThreads
                    ? `CPU: ${cpuMax}/${cpuThreads} threads (1 reserved for UI)`
                    : `CPU: ${cpuThreads} thread${cpuThreads === 1 ? '' : 's'}`
                  : gpuLimitReason === 'hw-av1'
                    ? `HW AV1: ${gpuMax} session${gpuMax === 1 ? '' : 's'} (CPU: ${cpuThreads}T)`
                    : gpuLimitReason === 'cpu-native'
                      ? `Native AVIF capped by CPU: ${gpuMax}/${cpuThreads}T`
                      : gpuLimitReason === 'cpu-wasm'
                        ? `WASM fallback capped by CPU: ${gpuMax}/${cpuThreads}T`
                        : gpuLimitReason === 'cpu-threads'
                          ? `Capped by CPU headroom: ${gpuMax}/${cpuThreads}T`
                          : gpuLimitReason === 'webgl-slots'
                            ? `GPU slots: ${gpuMax} (CPU: ${cpuThreads}T)`
                            : `Detecting GPU (cap ${gpuMax}/${cpuThreads}T)`}
              </span>
            </div>
          </div>
        </div>
        </fieldset>

        {/* Calibrated Storage Estimate Card */}
        <div className="pt-4 border-t border-[#222832] space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-[#E6EAF0]">
              Forecasted Size (Estimate)
            </span>
            <span className="font-mono text-[#8E97A4]">
              {storageSummary.isEstimating
                ? '...'
                : `${storageSummary.estimatedBpp.toFixed(2)} B/px`}
            </span>
          </div>
          <div className="rounded-lg border border-[#242A33] bg-[#0F1217] p-3 space-y-1.5 text-xs">
            <div className="flex justify-between">
              <span className="text-[#8E97A4]">Est. Output Total</span>
              <span className="font-mono text-[#E6EAF0]">
                {storageSummary.isEstimating
                  ? 'Calculating...'
                  : formatBytes(storageSummary.estimatedTotalOutputBytes)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#8E97A4]">
                {storageSummary.estimatedNetDeltaBytes >= 0
                  ? 'Est. Space Saved'
                  : 'Est. Added Space'}
              </span>
              <span
                className={`font-mono ${
                  storageSummary.estimatedNetDeltaBytes >= 0
                    ? 'text-[#22C55E]'
                    : 'text-[#F59E0B]'
                }`}
              >
                {storageSummary.isEstimating
                  ? '...'
                  : `${
                      storageSummary.estimatedNetDeltaBytes >= 0 ? '-' : '+'
                    }${formatBytes(
                      Math.abs(storageSummary.estimatedNetDeltaBytes)
                    )} (${
                      storageSummary.estimatedNetDeltaBytes >= 0 ? '-' : '+'
                    }${Math.abs(storageSummary.estimatedDeltaPercent).toFixed(1)}%)`}
              </span>
            </div>
            <p className="text-[10px] text-[#6B7482] pt-1 leading-relaxed">
              Projection is an estimate derived from encoding an internal reference sample with your current settings plus actual queued metadata sizes.
            </p>
          </div>
        </div>

        {/* ComfyUI Metadata Compatibility Info */}
        <div className="pt-3 border-t border-[#222832] space-y-1.5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[#E6EAF0]">
            <ShieldCheck className="w-3.5 h-3.5 text-[#22C55E] shrink-0" />
            <span>ComfyUI Workflow Preservation</span>
          </div>
          <p className="text-[11px] leading-relaxed text-[#8E97A4]">
            Preserves workflow, prompt JSON, and A1111 parameters 1:1 inside an ISOBMFF Exif box (and adds a ComfyUI-compatible workflow bridge for A1111-only sources so dropping AVIF into ComfyUI loads the workflow).
          </p>
        </div>
      </div>

      {/* Reset & Cache footer */}
      <div className="px-4 py-2.5 border-t border-[#262C36] bg-[#13161C] shrink-0">
        <button
          type="button"
          disabled={isBusy}
          onClick={onReset}
          className="w-full py-1.5 px-3 rounded-md bg-[#1A1E26] hover:bg-[#242A35] border border-[#2F3746] text-xs font-medium text-[#E6EAF0] transition-colors inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          title="Restore all compression settings in this panel to defaults"
        >
          <RotateCcw className="w-3.5 h-3.5 text-[#4A9EFF] shrink-0" />
          Reset Compression Settings
        </button>
      </div>
      <div className="px-4 py-2 border-t border-[#262C36] bg-[#101318] flex items-center justify-between gap-2 text-[11px] text-[#6B7482] shrink-0">
        <span className="truncate">Auto-clean cache: 24h</span>
        <button
          type="button"
          onClick={onOpenCachePanel}
          className="text-[#8E97A4] hover:text-[#E6EAF0] inline-flex items-center gap-1.5 font-mono transition-colors shrink-0 cursor-pointer"
          title="Open Browser Cache audit & cleanup panel"
        >
          <Database className="w-3 h-3 text-[#4A9EFF]" />
          <span>{formatBytes(cacheBytes)}</span>
        </button>
      </div>
    </aside>
  );
};
