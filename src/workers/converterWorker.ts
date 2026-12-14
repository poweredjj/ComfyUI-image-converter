import {
  extractComfyMetadata,
  extractImageDimensionsFromBytes,
} from '../lib/comfyMetadata';
import {
  convertComfyImageCore,
  type ConvertExpectedIdentity,
  detectComputeCapabilitiesCore,
  generateThumbnailCore,
  generateThumbnailFromBitmapCore,
  measureSampleBytesPerPixelCore,
} from '../lib/encodeCore';
import type {
  ComfyMetadata,
  CompressionSettings,
  ComputeCapabilities,
  QualityMetrics,
  SourceFormat,
} from '../types/converter';

export type WorkerRequest =
  | {
      id: number;
      type: 'convert';
      file: File;
      metadata: ComfyMetadata;
      settings: CompressionSettings;
      expected?: ConvertExpectedIdentity;
    }
  | {
      id: number;
      type: 'estimate';
      settings: CompressionSettings;
    }
  | {
      id: number;
      type: 'inspect';
      file: File;
    }
  | {
      id: number;
      type: 'thumbnail';
      file: File;
      maxDim?: number;
    }
  | {
      id: number;
      type: 'capabilities';
    };

export type WorkerResponse =
  | {
      id: number;
      type: 'convert';
      ok: true;
      payload: {
        buffer: ArrayBuffer;
        mimeType: string;
        width: number;
        height: number;
        format: CompressionSettings['format'];
        metadataVerified: boolean;
        qualityMetrics?: QualityMetrics;
        warningMessage?: string;
        correlationId?: string;
      };
    }
  | {
      id: number;
      type: 'estimate';
      ok: true;
      bpp: number;
    }
  | {
      id: number;
      type: 'inspect';
      ok: true;
      payload: {
        format: SourceFormat;
        metadata: ComfyMetadata;
        width: number;
        height: number;
        thumbnailBuffer?: ArrayBuffer;
        thumbnailMimeType?: string;
      };
    }
  | {
      id: number;
      type: 'thumbnail';
      ok: true;
      payload: {
        buffer: ArrayBuffer;
        mimeType: string;
      };
    }
  | {
      id: number;
      type: 'capabilities';
      ok: true;
      capabilities: ComputeCapabilities;
    }
  | {
      id: number;
      type: WorkerRequest['type'];
      ok: false;
      error: string;
    };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  try {
    if (msg.type === 'convert') {
      const payload = await convertComfyImageCore(
        msg.file,
        msg.metadata,
        msg.settings,
        msg.expected
      );
      const response: WorkerResponse = {
        id: msg.id,
        type: 'convert',
        ok: true,
        payload,
      };
      (self as unknown as Worker).postMessage(response, [payload.buffer]);
      return;
    }

    if (msg.type === 'estimate') {
      const bpp = await measureSampleBytesPerPixelCore(msg.settings);
      const response: WorkerResponse = {
        id: msg.id,
        type: 'estimate',
        ok: true,
        bpp,
      };
      (self as unknown as Worker).postMessage(response);
      return;
    }

    if (msg.type === 'inspect') {
      const bytes = new Uint8Array(await msg.file.arrayBuffer());
      if (bytes.length === 0) {
        throw new Error('NotFoundError: File could not be read (0 bytes)');
      }
      const { format, metadata } = extractComfyMetadata(bytes, msg.file.name);
      if (msg.file.lastModified) {
        metadata.timestamps = {
          ...(metadata.timestamps || {}),
          lastModified: metadata.timestamps?.lastModified ?? msg.file.lastModified,
        };
      }

      const headerDims = extractImageDimensionsFromBytes(bytes, format);
      let width = headerDims?.width ?? 1024;
      let height = headerDims?.height ?? 1024;
      let thumbnailBuffer: ArrayBuffer | undefined;
      let thumbnailMimeType: string | undefined;

      if (typeof createImageBitmap === 'function') {
        let timedOut = false;
        const bitmapTask = (async () => {
          const bmp = await createImageBitmap(msg.file);
          if (timedOut) {
            bmp.close();
            return;
          }
          width = bmp.width;
          height = bmp.height;
          try {
            const thumb = await generateThumbnailFromBitmapCore(bmp, 224);
            if (!timedOut) {
              thumbnailBuffer = thumb.buffer;
              thumbnailMimeType = thumb.mimeType;
            }
          } catch {
            // ignore thumbnail error
          } finally {
            bmp.close();
          }
        })();

        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            bitmapTask.catch(() => {
              // fallback to headerDims if bitmap decode fails
            }),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                timedOut = true;
                resolve();
              }, 2500);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }

      const response: WorkerResponse = {
        id: msg.id,
        type: 'inspect',
        ok: true,
        payload: {
          format,
          metadata,
          width,
          height,
          thumbnailBuffer,
          thumbnailMimeType,
        },
      };
      const transfer = thumbnailBuffer ? [thumbnailBuffer] : [];
      (self as unknown as Worker).postMessage(response, transfer);
      return;
    }

    if (msg.type === 'thumbnail') {
      const payload = await generateThumbnailCore(msg.file, msg.maxDim ?? 224);
      const response: WorkerResponse = {
        id: msg.id,
        type: 'thumbnail',
        ok: true,
        payload,
      };
      (self as unknown as Worker).postMessage(response, [payload.buffer]);
      return;
    }

    if (msg.type === 'capabilities') {
      const capabilities = await detectComputeCapabilitiesCore();
      const response: WorkerResponse = {
        id: msg.id,
        type: 'capabilities',
        ok: true,
        capabilities,
      };
      (self as unknown as Worker).postMessage(response);
    }
  } catch (err) {
    const response: WorkerResponse = {
      id: msg.id,
      type: msg.type,
      ok: false,
      error: err instanceof Error ? err.message : 'Worker processing failed',
    };
    (self as unknown as Worker).postMessage(response);
  }
};
