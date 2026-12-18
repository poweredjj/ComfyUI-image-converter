import type {
  CompressionSettings,
  ComputeCapabilities,
  ComputeEngine,
  GpuAdapterInfo,
} from '../types/converter';

export const SETTINGS_STORAGE_KEY = 'comfyui_image_converter_settings_v4';
export const LEGACY_SETTINGS_KEYS = [
  'comfyui_image_converter_settings_v3',
  'comfyui_image_converter_settings_v2',
  'comfyui_image_converter_settings_v1',
];

export type GpuConcurrencyLimitReason =
  | 'hw-av1'
  | 'cpu-native'
  | 'cpu-wasm'
  | 'cpu-threads'
  | 'webgl-slots'
  | 'probing';

export interface ConcurrencyLimits {
  cpuThreads: number;
  cpuMax: number;
  gpuMax: number;
  maxForEngine: number;
  effectiveConcurrency: number;
  gpuLimitReason: GpuConcurrencyLimitReason;
  gpuAdapter?: GpuAdapterInfo;
}

export function getHardwareCpuThreads(
  capabilities?: ComputeCapabilities | null
): number {
  const probed = capabilities?.cpuThreads;
  if (typeof probed === 'number' && Number.isFinite(probed) && probed >= 1) {
    return Math.max(1, Math.floor(probed));
  }
  if (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) {
    return Math.max(1, Math.floor(navigator.hardwareConcurrency));
  }
  return 4;
}

/**
 * Maximum safe batch workers without starving the main UI thread, preview worker,
 * or OS/disk I/O. Reserves 1 logical thread when >= 4 threads are available.
 */
export function getCpuMaxConcurrency(cpuThreads: number): number {
  const threads = Math.max(1, Math.floor(cpuThreads));
  return threads >= 4 ? threads - 1 : threads;
}

export function resolveConcurrencyLimits(
  capabilities: ComputeCapabilities | null | undefined,
  engine: ComputeEngine,
  gpuId?: string,
  requestedConcurrency?: number,
  useMaxConcurrency?: boolean
): ConcurrencyLimits {
  const cpuThreads = getHardwareCpuThreads(capabilities);
  const cpuMax = getCpuMaxConcurrency(cpuThreads);
  const gpuAdapters = capabilities?.gpuAdapters ?? [];
  const selectedGpu =
    gpuAdapters.find((g) => g.id === gpuId) ?? gpuAdapters[0];

  let gpuMax: number;
  let gpuLimitReason: GpuConcurrencyLimitReason;

  if (!capabilities) {
    gpuMax = Math.max(1, Math.min(4, cpuMax));
    gpuLimitReason = 'probing';
  } else {
    const adapterEst = Math.max(
      1,
      Math.floor(
        selectedGpu?.estimatedMaxConcurrency ??
          capabilities.gpuMaxConcurrency ??
          cpuMax
      )
    );
    const adapterHasHwAv1 = Boolean(
      selectedGpu ? selectedGpu.hasHardwareAv1 : capabilities.hasHardwareAv1
    );

    if (capabilities.hasNativeAvifBlob) {
      // encodeIsolatedCanvas prefers convertToBlob('image/avif'), which typically runs on CPU threads
      gpuMax = Math.max(1, Math.min(adapterEst, cpuMax));
      gpuLimitReason = adapterEst < cpuMax ? 'webgl-slots' : 'cpu-native';
    } else if (adapterHasHwAv1) {
      // Hardware WebCodecs AV1 sessions still rely on CPU threads for decode, mux, and verification
      gpuMax = Math.max(1, Math.min(adapterEst, cpuMax));
      gpuLimitReason = adapterEst <= cpuMax ? 'hw-av1' : 'cpu-threads';
    } else {
      // Software WebCodecs or WASM libaom fallback runs on CPU threads
      gpuMax = Math.max(1, Math.min(adapterEst, cpuMax));
      gpuLimitReason = adapterEst < cpuMax ? 'webgl-slots' : 'cpu-wasm';
    }
  }

  const maxForEngine = engine === 'cpu' ? cpuMax : gpuMax;
  const clampedRequested =
    typeof requestedConcurrency === 'number' &&
    Number.isFinite(requestedConcurrency)
      ? Math.max(1, Math.round(requestedConcurrency))
      : 1;
  const effectiveConcurrency = useMaxConcurrency
    ? maxForEngine
    : Math.max(1, Math.min(maxForEngine, clampedRequested));

  return {
    cpuThreads,
    cpuMax,
    gpuMax,
    maxForEngine,
    effectiveConcurrency,
    gpuLimitReason,
    gpuAdapter: selectedGpu,
  };
}

function getInitialCpuDefaultConcurrency(): number {
  return Math.min(8, getCpuMaxConcurrency(getHardwareCpuThreads()));
}

export const DEFAULT_SETTINGS: CompressionSettings = {
  avif: {
    crf: 18,
    effort: 4,
    retryAtEffortZeroOnTimeout: false,
    effortTimeoutSeconds: 30,
    subsample: '420',
    qualityMode: 'manual',
    targetSsim: 0.985,
  },
  recompressAvif: false,
  diskAccessOnDrop: false,
  diskCollisionPolicy: 'rename',
  concurrency: getInitialCpuDefaultConcurrency(),
  useMaxConcurrency: false,
  engine: 'gpu',
  gpuId: undefined,
  thumbnailSize: 's',
  splitDirection: 'vertical',
  copyUnsupportedFiles: false,
};

export function loadSettings(): CompressionSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      for (const legacyKey of LEGACY_SETTINGS_KEYS) {
        const legacyRaw = localStorage.getItem(legacyKey);
        if (legacyRaw) {
          const legacy = JSON.parse(legacyRaw);
          return {
            ...DEFAULT_SETTINGS,
            engine:
              legacy.engine === 'gpu' || legacy.engine === 'cpu'
                ? legacy.engine
                : DEFAULT_SETTINGS.engine,
            splitDirection:
              legacy.splitDirection === 'vertical' ||
              legacy.splitDirection === 'horizontal' ||
              legacy.splitDirection === 'wipe'
                ? legacy.splitDirection
                : DEFAULT_SETTINGS.splitDirection,
          };
        }
      }
      return DEFAULT_SETTINGS;
    }

    const parsed = JSON.parse(raw);
    const rawCrf = parsed?.avif?.crf;
    const clampedCrf =
      typeof rawCrf === 'number' && Number.isFinite(rawCrf)
        ? Math.max(0, Math.min(63, Math.round(rawCrf)))
        : DEFAULT_SETTINGS.avif.crf;

    const rawTargetSsim = parsed?.avif?.targetSsim;
    const clampedTargetSsim =
      typeof rawTargetSsim === 'number' && Number.isFinite(rawTargetSsim)
        ? Math.max(0.9, Math.min(0.999, Math.round(rawTargetSsim * 1000) / 1000))
        : DEFAULT_SETTINGS.avif.targetSsim;

    const rawEffort = parsed?.avif?.effort;
    const clampedEffort =
      typeof rawEffort === 'number' && Number.isFinite(rawEffort)
        ? Math.max(0, Math.min(10, Math.round(rawEffort)))
        : DEFAULT_SETTINGS.avif.effort;

    const rawEffortTimeout = parsed?.avif?.effortTimeoutSeconds;
    const clampedEffortTimeout =
      typeof rawEffortTimeout === 'number' && Number.isFinite(rawEffortTimeout)
        ? Math.max(5, Math.min(300, Math.round(rawEffortTimeout)))
        : DEFAULT_SETTINGS.avif.effortTimeoutSeconds;

    const initialCpuMax = getCpuMaxConcurrency(getHardwareCpuThreads());
    const rawConc = parsed?.concurrency;
    const clampedConc =
      typeof rawConc === 'number' && Number.isFinite(rawConc)
        ? Math.max(1, Math.min(initialCpuMax, Math.round(rawConc)))
        : DEFAULT_SETTINGS.concurrency;

    return {
      avif: {
        crf: clampedCrf,
        effort: clampedEffort,
        retryAtEffortZeroOnTimeout: Boolean(
          parsed?.avif?.retryAtEffortZeroOnTimeout
        ),
        effortTimeoutSeconds: clampedEffortTimeout,
        subsample:
          parsed?.avif?.subsample === '444' ? '444' : '420',
        qualityMode:
          parsed?.avif?.qualityMode === 'targetSsim' ? 'targetSsim' : 'manual',
        targetSsim: clampedTargetSsim,
      },
      recompressAvif: Boolean(parsed.recompressAvif),
      diskAccessOnDrop: Boolean(parsed.diskAccessOnDrop),
      diskCollisionPolicy:
        parsed.diskCollisionPolicy === 'overwrite' ? 'overwrite' : 'rename',
      concurrency: clampedConc,
      useMaxConcurrency: Boolean(parsed.useMaxConcurrency),
      engine:
        parsed.engine === 'gpu' || parsed.engine === 'cpu'
          ? parsed.engine
          : DEFAULT_SETTINGS.engine,
      gpuId: typeof parsed.gpuId === 'string' ? parsed.gpuId : undefined,
      thumbnailSize:
        parsed.thumbnailSize === 's' ||
        parsed.thumbnailSize === 'm' ||
        parsed.thumbnailSize === 'l'
          ? parsed.thumbnailSize
          : DEFAULT_SETTINGS.thumbnailSize,
      splitDirection:
        parsed.splitDirection === 'vertical' ||
        parsed.splitDirection === 'horizontal' ||
        parsed.splitDirection === 'wipe' ||
        parsed.splitDirection === 'single'
          ? parsed.splitDirection
          : DEFAULT_SETTINGS.splitDirection,
      copyUnsupportedFiles: Boolean(parsed.diskAccessOnDrop)
        ? false
        : Boolean(parsed.copyUnsupportedFiles),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: CompressionSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

export function clearLegacySettingsKeys(): number {
  let removed = 0;
  try {
    for (const key of LEGACY_SETTINGS_KEYS) {
      if (localStorage.getItem(key) !== null) {
        localStorage.removeItem(key);
        removed++;
      }
    }
  } catch {
    // ignore storage errors
  }
  return removed;
}

export function clearAllSettingsStorage(): void {
  try {
    localStorage.removeItem(SETTINGS_STORAGE_KEY);
    for (const key of LEGACY_SETTINGS_KEYS) {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore storage errors
  }
}

export function getSettingsSignature(settings: CompressionSettings): string {
  return JSON.stringify({
    format: 'avif',
    engine: settings.engine,
    gpuId: settings.gpuId,
    avif: {
      crf: settings.avif.crf,
      effort: settings.avif.effort,
      subsample: settings.avif.subsample,
      qualityMode: settings.avif.qualityMode,
      targetSsim: settings.avif.targetSsim,
    },
  });
}
