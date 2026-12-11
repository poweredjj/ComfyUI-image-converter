import { extractComfyMetadata } from '../lib/comfyMetadata';
import {
  convertComfyImageCore,
  generateThumbnailCore,
  measureSampleBytesPerPixelCore,
} from '../lib/encodeCore';
import type {
  ComfyMetadata,
  CompressionSettings,
  SourceFormat,
} from '../types/converter';

export type WorkerRequest =
  | {
      id: number;
      type: 'convert';
      file: File;
      metadata: ComfyMetadata;
      settings: CompressionSettings;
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
        warningMessage?: string;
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
        msg.settings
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
      const { format, metadata } = extractComfyMetadata(bytes, msg.file.name);
      let width = 1024;
      let height = 1024;
      if (typeof createImageBitmap === 'function') {
        try {
          const bmp = await createImageBitmap(msg.file);
          width = bmp.width;
          height = bmp.height;
          bmp.close();
        } catch {
          // fallback dimensions if bitmap decode fails
        }
      }
      const response: WorkerResponse = {
        id: msg.id,
        type: 'inspect',
        ok: true,
        payload: { format, metadata, width, height },
      };
      (self as unknown as Worker).postMessage(response);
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
