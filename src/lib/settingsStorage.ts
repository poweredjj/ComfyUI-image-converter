import type { CompressionSettings } from '../types/converter';

const STORAGE_KEY = 'comfyui_image_converter_settings_v2';
const LEGACY_STORAGE_KEY = 'comfyui_image_converter_settings_v1';

export const DEFAULT_SETTINGS: CompressionSettings = {
  format: 'avif',
  avif: {
    crf: 18,
    speed: 8,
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
  concurrency: 4,
  engine: 'gpu',
  thumbnailSize: 'm',
  splitDirection: 'vertical',
};

export function loadSettings(): CompressionSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      // Carry over non-compression UI preferences from v1 if present, applying new compression defaults (AVIF + CRF 18)
      const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacyRaw) {
        const legacy = JSON.parse(legacyRaw);
        return {
          ...DEFAULT_SETTINGS,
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
      return DEFAULT_SETTINGS;
    }
    const parsed = JSON.parse(raw);
    const rawCrf = parsed?.avif?.crf;
    const clampedCrf =
      typeof rawCrf === 'number' && Number.isFinite(rawCrf)
        ? Math.max(0, Math.min(63, Math.round(rawCrf)))
        : DEFAULT_SETTINGS.avif.crf;

    return {
      format:
        parsed.format === 'avif' || parsed.format === 'jpeg' || parsed.format === 'png'
          ? parsed.format
          : DEFAULT_SETTINGS.format,
      avif: {
        ...DEFAULT_SETTINGS.avif,
        ...(parsed.avif || {}),
        crf: clampedCrf,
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
      concurrency:
        parsed.concurrency === 1 ||
        parsed.concurrency === 2 ||
        parsed.concurrency === 4 ||
        parsed.concurrency === 8
          ? parsed.concurrency
          : DEFAULT_SETTINGS.concurrency,
      engine:
        parsed.engine === 'gpu' || parsed.engine === 'cpu'
          ? parsed.engine
          : DEFAULT_SETTINGS.engine,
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
    avif: settings.avif,
    jpeg: settings.jpeg,
    png: settings.png,
    resizeScale: settings.resizeScale,
  });
}
