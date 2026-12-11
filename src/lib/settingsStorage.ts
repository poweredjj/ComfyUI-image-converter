import type { CompressionSettings } from '../types/converter';

const STORAGE_KEY = 'comfyui_image_converter_settings_v1';

export const DEFAULT_SETTINGS: CompressionSettings = {
  format: 'avif',
  avif: {
    quality: 72,
    speed: 6,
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
  concurrency: 2,
  thumbnailSize: 'm',
  splitDirection: 'vertical',
};

export function loadSettings(): CompressionSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw);
    return {
      format:
        parsed.format === 'avif' || parsed.format === 'jpeg' || parsed.format === 'png'
          ? parsed.format
          : DEFAULT_SETTINGS.format,
      avif: {
        ...DEFAULT_SETTINGS.avif,
        ...(parsed.avif || {}),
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
        parsed.concurrency === 1 || parsed.concurrency === 2 || parsed.concurrency === 4
          ? parsed.concurrency
          : DEFAULT_SETTINGS.concurrency,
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
    avif: settings.avif,
    jpeg: settings.jpeg,
    png: settings.png,
    resizeScale: settings.resizeScale,
  });
}
