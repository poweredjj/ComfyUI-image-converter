import type { CompressionSettings } from '../types/converter';

const STORAGE_KEY = 'comfyui_image_converter_settings_v3';
const LEGACY_KEYS = [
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
  },
  jpeg: {
    quality: 88,
    progressive: true,
    subsample: '420',
  },
  png: {
    mode: 'lossless',
    maxColors: 256,
    stripNonComfyChunks: false,
  },
  resizeScale: 1,
  concurrency: getInitialCpuDefaultConcurrency(),
  useMaxConcurrency: false,
  engine: 'gpu',
  gpuId: undefined,
  thumbnailSize: 'm',
  splitDirection: 'vertical',
};

export function loadSettings(): CompressionSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      for (const legacyKey of LEGACY_KEYS) {
        const legacyRaw = localStorage.getItem(legacyKey);
        if (legacyRaw) {
          const legacy = JSON.parse(legacyRaw);
          return {
            ...DEFAULT_SETTINGS,
            engine:
              legacy.engine === 'gpu' || legacy.engine === 'cpu'
                ? legacy.engine
                : DEFAULT_SETTINGS.engine,
            thumbnailSize:
              legacy.thumbnailSize === 's' ||
              legacy.thumbnailSize === 'm' ||
              legacy.thumbnailSize === 'l'
                ? legacy.thumbnailSize
                : DEFAULT_SETTINGS.thumbnailSize,
            splitDirection:
              legacy.splitDirection === 'vertical' ||
              legacy.splitDirection === 'horizontal'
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

    const rawConc = parsed?.concurrency;
    const clampedConc =
      typeof rawConc === 'number' && Number.isFinite(rawConc)
        ? Math.max(1, Math.min(64, Math.round(rawConc)))
        : DEFAULT_SETTINGS.concurrency;

    return {
      format:
        parsed.format === 'avif' || parsed.format === 'jpeg' || parsed.format === 'png'
          ? parsed.format
          : DEFAULT_SETTINGS.format,
      avif: {
        ...DEFAULT_SETTINGS.avif,
        ...(parsed.avif || {}),
        crf: clampedCrf,
        speed: clampedSpeed,
      },
      jpeg: {
        ...DEFAULT_SETTINGS.jpeg,
        ...(parsed.jpeg || {}),
      },
      png: {
        ...DEFAULT_SETTINGS.png,
        ...(parsed.png || {}),
      },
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
        parsed.splitDirection === 'vertical' || parsed.splitDirection === 'horizontal'
          ? parsed.splitDirection
          : DEFAULT_SETTINGS.splitDirection,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: CompressionSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

export function getSettingsSignature(settings: CompressionSettings): string {
  return JSON.stringify({
    format: settings.format,
    engine: settings.engine,
    gpuId: settings.gpuId,
    avif: settings.avif,
    jpeg: settings.jpeg,
    png: settings.png,
    resizeScale: settings.resizeScale,
  });
}
