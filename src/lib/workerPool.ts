import { extractComfyMetadata } from './comfyMetadata';
import {
  convertComfyImageCore,
  measureSampleBytesPerPixelCore,
} from './encodeCore';
import { readImageDimensions } from './fileScanner';
import type {
  ComfyMetadata,
  CompressionSettings,
  SourceFormat,
  TargetFormat,
} from '../types/converter';
import type { WorkerRequest, WorkerResponse } from '../workers/converterWorker';

export interface BackgroundConvertResult {
  blob: Blob;
  width: number;
  height: number;
  format: TargetFormat;
  metadataVerified: boolean;
  warningMessage?: string;
}

export interface BackgroundInspectResult {
  format: SourceFormat;
  metadata: ComfyMetadata;
  width: number;
  height: number;
}

interface PendingTask {
  resolve: (res: WorkerResponse) => void;
  reject: (err: Error) => void;
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown
  ? Omit<T, K>
  : never;

type WorkerRequestPayload = DistributiveOmit<WorkerRequest, 'id'>;

class ManagedWorker {
  private worker: Worker;
  private pending = new Map<number, PendingTask>();
  public activeCount = 0;

  constructor() {
    this.worker = new Worker(
      new URL('../workers/converterWorker.ts', import.meta.url),
      { type: 'module' }
    );
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const res = event.data;
      const task = this.pending.get(res.id);
      if (!task) return;
      this.pending.delete(res.id);
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (res.ok) {
        task.resolve(res);
      } else {
        task.reject(new Error(res.error));
      }
    };
    this.worker.onerror = (err) => {
      const error = new Error(err.message || 'Background worker error');
      for (const task of this.pending.values()) {
        task.reject(error);
      }
      this.pending.clear();
      this.activeCount = 0;
    };
  }

  run(req: WorkerRequestPayload, nextId: number): Promise<WorkerResponse> {
    this.activeCount++;
    const fullReq = { ...req, id: nextId } as WorkerRequest;
    return new Promise((resolve, reject) => {
      this.pending.set(nextId, { resolve, reject });
      this.worker.postMessage(fullReq);
    });
  }
}

let nextRequestId = 1;
let previewWorker: ManagedWorker | null = null;
const batchWorkers: ManagedWorker[] = [];
const MAX_BATCH_WORKERS = 4;

function supportsWorkers(): boolean {
  return typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
}

function getPreviewWorker(): ManagedWorker {
  if (!previewWorker) {
    previewWorker = new ManagedWorker();
  }
  return previewWorker;
}

function getLeastBusyBatchWorker(targetPoolSize: number): ManagedWorker {
  const limit = Math.max(1, Math.min(MAX_BATCH_WORKERS, targetPoolSize));
  while (batchWorkers.length < limit) {
    batchWorkers.push(new ManagedWorker());
  }
  let best = batchWorkers[0];
  for (let i = 1; i < limit; i++) {
    if (batchWorkers[i].activeCount < best.activeCount) {
      best = batchWorkers[i];
    }
  }
  return best;
}

export async function convertImageInWorker(
  file: File,
  metadata: ComfyMetadata,
  settings: CompressionSettings,
  channel: 'preview' | 'batch'
): Promise<BackgroundConvertResult> {
  if (!supportsWorkers()) {
    const payload = await convertComfyImageCore(file, metadata, settings);
    return {
      blob: new Blob([payload.buffer], { type: payload.mimeType }),
      width: payload.width,
      height: payload.height,
      format: payload.format,
      metadataVerified: payload.metadataVerified,
      warningMessage: payload.warningMessage,
    };
  }

  const worker =
    channel === 'preview'
      ? getPreviewWorker()
      : getLeastBusyBatchWorker(settings.concurrency);

  const res = await worker.run(
    { type: 'convert', file, metadata, settings },
    nextRequestId++
  );

  if (res.type !== 'convert' || !res.ok) {
    throw new Error('Unexpected worker response');
  }

  const { payload } = res;
  return {
    blob: new Blob([payload.buffer], { type: payload.mimeType }),
    width: payload.width,
    height: payload.height,
    format: payload.format,
    metadataVerified: payload.metadataVerified,
    warningMessage: payload.warningMessage,
  };
}

export async function estimateBppInWorker(
  settings: CompressionSettings
): Promise<number> {
  if (!supportsWorkers()) {
    return measureSampleBytesPerPixelCore(settings);
  }

  const worker = getPreviewWorker();
  const res = await worker.run({ type: 'estimate', settings }, nextRequestId++);
  if (res.type !== 'estimate' || !res.ok) {
    throw new Error('Unexpected worker estimate response');
  }
  return res.bpp;
}

export async function inspectImageInWorker(
  file: File,
  poolSize = 2
): Promise<BackgroundInspectResult> {
  if (!supportsWorkers()) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { format, metadata } = extractComfyMetadata(bytes, file.name);
    const dims = await readImageDimensions(file).catch(() => ({
      width: 1024,
      height: 1024,
    }));
    return { format, metadata, width: dims.width, height: dims.height };
  }

  const worker = getLeastBusyBatchWorker(poolSize);
  const res = await worker.run({ type: 'inspect', file }, nextRequestId++);
  if (res.type !== 'inspect' || !res.ok) {
    throw new Error('Unexpected worker inspect response');
  }
  return res.payload;
}
