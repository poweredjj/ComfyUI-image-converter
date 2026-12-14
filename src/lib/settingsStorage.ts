import type { CompressionSettings } from '../types/converter';

export const SETTINGS_STORAGE_KEY = 'comfyui_image_converter_settings_v4';
export const LEGACY_SETTINGS_KEYS = [
  'comfyui_image_converter_settings_v3',
  'comfyui_image_converter_settings_v2',
  'comfyui_image_converter_settings_v1',
];

function getInitialCpuDefaultConcurrency(): number {
  if (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) {
    return Math.max(1, Math.min(8, navigator.hardwareConcurrency));
  }
  return 4;
}

export const DEFAULT_SETTINGS: CompressionSettings = {
  format: 'avif',
  avif: {
    crf: 18,
    speed: 0, // Effort 10/10 (max compression)
    subsample: '420',
    lossless: false,
    qualityMode: 'manual',
    targetSsim: 0.985,
  },
  png: {
    mode: 'lossless',
    maxColors: 256,
    stripNonComfyChunks: false,
  },
  recompressAvif: false,
  diskCollisionPolicy: 'rename',
  resizeScale: 1,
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

    const rawSpeed = parsed?.avif?.speed;
    const clampedSpeed =
      typeof rawSpeed === 'number' && Number.isFinite(rawSpeed)
        ? Math.max(0, Math.min(9, Math.round(rawSpeed)))
        : DEFAULT_SETTINGS.avif.speed;

    const rawTargetSsim = parsed?.avif?.targetSsim;
    const clampedTargetSsim =
      typeof rawTargetSsim === 'number' && Number.isFinite(rawTargetSsim)
        ? Math.max(0.9, Math.min(0.999, Math.round(rawTargetSsim * 1000) / 1000))
        : DEFAULT_SETTINGS.avif.targetSsim;

    const rawConc = parsed?.concurrency;
    const clampedConc =
      typeof rawConc === 'number' && Number.isFinite(rawConc)
        ? Math.max(1, Math.min(64, Math.round(rawConc)))
        : DEFAULT_SETTINGS.concurrency;

    return {
      format:
        parsed.format === 'avif' || parsed.format === 'png'
          ? parsed.format
          : 'avif', // Migrate removed 'jpeg' target cleanly to 'avif'
      avif: {
        ...DEFAULT_SETTINGS.avif,
        ...(parsed.avif || {}),
        crf: clampedCrf,
        speed: clampedSpeed,
        qualityMode:
          parsed?.avif?.qualityMode === 'targetSsim' ? 'targetSsim' : 'manual',
        targetSsim: clampedTargetSsim,
      },
      png: {
        ...DEFAULT_SETTINGS.png,
        ...(parsed.png || {}),
      },
      recompressAvif: Boolean(parsed.recompressAvif),
      diskCollisionPolicy:
        parsed.diskCollisionPolicy === 'overwrite' ? 'overwrite' : 'rename',
      resizeScale:
        parsed.resizeScale === 1 ||
        parsed.resizeScale === 0.75 ||
        parsed.resizeScale === 0.5
          ? parsed.resizeScale
          : DEFAULT_SETTINGS.resizeScale,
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
      copyUnsupportedFiles: Boolean(parsed.copyUnsupportedFiles),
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
    format: settings.format,
    engine: settings.engine,
    gpuId: settings.gpuId,
    avif: settings.avif,
    png: settings.png,
    resizeScale: settings.resizeScale,
  });
}
