import encodeAvif from '@jsquash/avif/encode';
import encodeJpeg from '@jsquash/jpeg/encode';
import UPNG from 'upng-js';
import {
  extractComfyMetadata,
  injectAvifMetadata,
  injectJpegMetadata,
  injectPngMetadata,
} from './comfyMetadata';
import type {
  ComfyMetadata,
  CompressionSettings,
  TargetFormat,
} from '../types/converter';

export interface EncodedResult {
  blob: Blob;
  bytes: Uint8Array;
  width: number;
  height: number;
  format: TargetFormat;
  metadataVerified: boolean;
  warningMessage?: string;
}

function getMimeType(format: TargetFormat): string {
  switch (format) {
    case 'avif':
      return 'image/avif';
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
  }
}

export async function decodeFileToImageData(
  file: File,
  resizeScale: number
): Promise<{ imageData: ImageData; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  const targetWidth = Math.max(1, Math.round(bitmap.width * resizeScale));
  const targetHeight = Math.max(1, Math.round(bitmap.height * resizeScale));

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

export async function encodeRawImageData(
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
      // Fallback to native canvas AVIF encoder if available in browser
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

  // PNG via UPNG-js (lossless cnum=0 or quantized palette)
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

export async function convertComfyImage(
  sourceFile: File,
  metadata: ComfyMetadata,
  settings: CompressionSettings
): Promise<EncodedResult> {
  const { imageData, width, height } = await decodeFileToImageData(
    sourceFile,
    settings.resizeScale
  );

  const rawEncoded = await encodeRawImageData(imageData, settings);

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

  // Round-trip metadata verification on the actual converted binary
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
  const blob = new Blob([copied.buffer], { type: getMimeType(settings.format) });

  return {
    blob,
    bytes: finalBytes,
    width,
    height,
    format: settings.format,
    metadataVerified,
    warningMessage,
  };
}
