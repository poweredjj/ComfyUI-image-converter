import encodeAvif from '@jsquash/avif/encode';
import encodeJpeg from '@jsquash/jpeg/encode';
import UPNG from 'upng-js';
import {
  extractComfyMetadata,
  injectAvifMetadata,
  injectJpegMetadata,
  injectPngMetadata,
} from './comfyMetadata';
import { getSettingsSignature } from './settingsStorage';
import type {
  ComfyMetadata,
  CompressionSettings,
  TargetFormat,
} from '../types/converter';

export interface WorkerEncodedPayload {
  buffer: ArrayBuffer;
  mimeType: string;
  width: number;
  height: number;
  format: TargetFormat;
  metadataVerified: boolean;
  warningMessage?: string;
}

const SAMPLE_SIZE = 192;
let cachedSampleImageData: ImageData | null = null;
const bppCache = new Map<string, number>();

export function getTargetMimeType(format: TargetFormat): string {
  switch (format) {
    case 'avif':
      return 'image/avif';
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
  }
}

export async function decodeFileToImageDataWorkerSafe(
  file: File,
  resizeScale: number
): Promise<{ imageData: ImageData; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  const targetWidth = Math.max(1, Math.round(bitmap.width * resizeScale));
  const targetHeight = Math.max(1, Math.round(bitmap.height * resizeScale));

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      bitmap.close();
      throw new Error('Unable to acquire OffscreenCanvas 2D context');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    bitmap.close();
    const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);
    return { imageData, width: targetWidth, height: targetHeight };
  }

  // Fallback for environments without OffscreenCanvas (only possible on main thread)
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bitmap.close();
    throw new Error('Unable to acquire 2D canvas context');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
  bitmap.close();
  const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);
  return { imageData, width: targetWidth, height: targetHeight };
}

async function encodeViaCanvasFallback(
  imageData: ImageData,
  mime: string,
  quality01: number
): Promise<Uint8Array> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(imageData.width, imageData.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas unavailable');
    ctx.putImageData(imageData, 0, 0);
    const blob = await canvas.convertToBlob({ type: mime, quality: quality01 });
    return new Uint8Array(await blob.arrayBuffer());
  }

  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.putImageData(imageData, 0, 0);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error(`Browser could not encode ${mime}`))),
      mime,
      quality01
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

export async function encodeRawImageDataCore(
  imageData: ImageData,
  settings: CompressionSettings
): Promise<Uint8Array> {
  if (settings.format === 'avif') {
    try {
      const buffer = await encodeAvif(imageData, {
        quality: settings.avif.lossless ? 100 : settings.avif.quality,
        speed: settings.avif.speed,
        subsample: settings.avif.subsample === '444' || settings.avif.lossless ? 3 : 1,
        lossless: settings.avif.lossless,
        bitDepth: 8,
      });
      return new Uint8Array(buffer);
    } catch {
      return encodeViaCanvasFallback(
        imageData,
        'image/avif',
        settings.avif.quality / 100
      );
    }
  }

  if (settings.format === 'jpeg') {
    try {
      const buffer = await encodeJpeg(imageData, {
        quality: settings.jpeg.quality,
        progressive: settings.jpeg.progressive,
        auto_subsample: settings.jpeg.subsample === '420',
        chroma_subsample: settings.jpeg.subsample === '420' ? 2 : 1,
      });
      return new Uint8Array(buffer);
    } catch {
      return encodeViaCanvasFallback(
        imageData,
        'image/jpeg',
        settings.jpeg.quality / 100
      );
    }
  }

  const cnum = settings.png.mode === 'quantized' ? settings.png.maxColors : 0;
  const rgbaCopy = new Uint8Array(imageData.data.length);
  rgbaCopy.set(imageData.data);
  const pngArrayBuffer = UPNG.encode(
    [rgbaCopy.buffer],
    imageData.width,
    imageData.height,
    cnum
  );
  return new Uint8Array(pngArrayBuffer);
}

export async function convertComfyImageCore(
  sourceFile: File,
  metadata: ComfyMetadata,
  settings: CompressionSettings
): Promise<WorkerEncodedPayload> {
  const { imageData, width, height } = await decodeFileToImageDataWorkerSafe(
    sourceFile,
    settings.resizeScale
  );

  const rawEncoded = await encodeRawImageDataCore(imageData, settings);

  let finalBytes: Uint8Array = rawEncoded;
  let warningMessage: string | undefined;

  if (settings.format === 'png') {
    finalBytes = injectPngMetadata(
      rawEncoded,
      metadata,
      settings.png.stripNonComfyChunks
    );
  } else if (settings.format === 'jpeg') {
    const jpegRes = injectJpegMetadata(rawEncoded, metadata);
    finalBytes = jpegRes.bytes;
    if (jpegRes.exifLimitExceeded) {
      warningMessage = jpegRes.warningMessage;
    }
  } else if (settings.format === 'avif') {
    finalBytes = injectAvifMetadata(rawEncoded, metadata);
  }

  let metadataVerified = true;
  if (metadata.hasWorkflow || metadata.hasPrompt || metadata.parameters) {
    const verify = extractComfyMetadata(
      finalBytes,
      `out.${settings.format === 'jpeg' ? 'jpg' : settings.format}`
    );
    const workflowOk = !metadata.hasWorkflow || verify.metadata.hasWorkflow;
    const promptOk = !metadata.hasPrompt || verify.metadata.hasPrompt;
    metadataVerified = workflowOk && promptOk;

    if (!metadataVerified && !warningMessage) {
      warningMessage =
        'Partial metadata preserved; verify workflow in ComfyUI before deleting source.';
    }
  }

  const copied = new Uint8Array(finalBytes.length);
  copied.set(finalBytes);

  return {
    buffer: copied.buffer,
    mimeType: getTargetMimeType(settings.format),
    width,
    height,
    format: settings.format,
    metadataVerified,
    warningMessage,
  };
}

function getInternalCalibrationSample(): ImageData {
  if (cachedSampleImageData) return cachedSampleImageData;

  const data = new Uint8ClampedArray(SAMPLE_SIZE * SAMPLE_SIZE * 4);
  for (let y = 0; y < SAMPLE_SIZE; y++) {
    for (let x = 0; x < SAMPLE_SIZE; x++) {
      const idx = (y * SAMPLE_SIZE + x) * 4;
      const nx = x / SAMPLE_SIZE;
      const ny = y / SAMPLE_SIZE;

      const dx = nx - 0.45;
      const dy = ny - 0.4;
      const radial = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) * 1.8);
      const wave =
        Math.sin(nx * 24) * Math.cos(ny * 20) * 18 +
        Math.sin((nx + ny) * 42) * 10;
      const edgeMask = nx > 0.28 && nx < 0.72 && ny > 0.25 && ny < 0.78 ? 1 : 0;
      const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const grain = ((hash - Math.floor(hash)) - 0.5) * 14;

      data[idx] = Math.min(
        255,
        Math.max(0, 42 + radial * 150 + edgeMask * 38 + wave + grain)
      );
      data[idx + 1] = Math.min(
        255,
        Math.max(0, 48 + ny * 95 + radial * 85 + edgeMask * 18 + wave * 0.6 + grain)
      );
      data[idx + 2] = Math.min(
        255,
        Math.max(0, 65 + (1 - nx) * 110 + radial * 70 - edgeMask * 12 + grain)
      );
      data[idx + 3] = 255;
    }
  }

  cachedSampleImageData = new ImageData(data, SAMPLE_SIZE, SAMPLE_SIZE);
  return cachedSampleImageData;
}

export async function measureSampleBytesPerPixelCore(
  settings: CompressionSettings
): Promise<number> {
  const sig = getSettingsSignature(settings);
  const cached = bppCache.get(sig);
  if (cached !== undefined) return cached;

  const sample = getInternalCalibrationSample();
  const sampleBytes = await encodeRawImageDataCore(sample, {
    ...settings,
    resizeScale: 1,
  });

  const payloadBytes = Math.max(256, sampleBytes.length - 350);
  const bpp = payloadBytes / (SAMPLE_SIZE * SAMPLE_SIZE);
  bppCache.set(sig, bpp);
  return bpp;
}

export async function generateThumbnailCore(
  file: File,
  maxDim = 224
): Promise<{ buffer: ArrayBuffer; mimeType: string }> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      throw new Error('OffscreenCanvas unavailable for thumbnail');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    try {
      const blob = await canvas.convertToBlob({
        type: 'image/webp',
        quality: 0.78,
      });
      return { buffer: await blob.arrayBuffer(), mimeType: blob.type || 'image/webp' };
    } catch {
      const blob = await canvas.convertToBlob({
        type: 'image/jpeg',
        quality: 0.8,
      });
      return { buffer: await blob.arrayBuffer(), mimeType: blob.type || 'image/jpeg' };
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Canvas unavailable for thumbnail');
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Thumbnail encode failed'))),
      'image/jpeg',
      0.8
    );
  });
  return { buffer: await blob.arrayBuffer(), mimeType: blob.type || 'image/jpeg' };
}

