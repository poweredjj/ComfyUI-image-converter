import { extractComfyMetadata } from './comfyMetadata';
import {
  convertComfyImageCore,
  detectComputeCapabilitiesCore,
  generateThumbnailCore,
  measureSampleBytesPerPixelCore,
} from './encodeCore';
import { readImageDimensions } from './fileScanner';
import type {
  ComfyMetadata,
  CompressionSettings,
  ComputeCapabilities,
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

export class BatchCancelledError extends Error {
  constructor(message = 'Batch conversion cancelled') {
    super(message);
    this.name = 'BatchCancelledError';
  }
}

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

  terminate(reason: string): void {
    this.worker.terminate();
    const err = new BatchCancelledError(reason);
    for (const task of this.pending.values()) {
      task.reject(err);
    }
    this.pending.clear();
    this.activeCount = 0;
  }
}

let nextRequestId = 1;
let previewWorker: ManagedWorker | null = null;
const batchWorkers: ManagedWorker[] = [];
const MAX_BATCH_WORKERS = 8;

// Priority gate: image conversions (preview & batch) and metadata reads take priority over thumbnails
let activeHighPriorityTasks = 0;
let batchConversionPriorityActive = false;

interface ThumbnailJob {
  itemId: string;
  file: File;
  onReady: (blobUrl: string) => void;
}

const thumbnailQueue: ThumbnailJob[] = [];
let activeThumbnailWorkers = 0;
const MAX_THUMBNAIL_CONCURRENCY = 2;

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

function hasConversionPriorityBlock(): boolean {
  return batchConversionPriorityActive || activeHighPriorityTasks > 0;
}

function pumpThumbnailQueue(): void {
  if (hasConversionPriorityBlock()) return;

  while (
    activeThumbnailWorkers < MAX_THUMBNAIL_CONCURRENCY &&
    thumbnailQueue.length > 0 &&
    !hasConversionPriorityBlock()
  ) {
    const job = thumbnailQueue.shift();
    if (!job) break;
    activeThumbnailWorkers++;

    void (async () => {
      try {
        let blob: Blob;
        if (!supportsWorkers()) {
          const payload = await generateThumbnailCore(job.file, 224);
          blob = new Blob([payload.buffer], { type: payload.mimeType });
        } else {
          const worker = getLeastBusyBatchWorker(2);
          const res = await worker.run(
            { type: 'thumbnail', file: job.file, maxDim: 224 },
            nextRequestId++
          );
          if (res.type !== 'thumbnail' || !res.ok) {
            throw new Error('Unexpected thumbnail worker response');
          }
          blob = new Blob([res.payload.buffer], { type: res.payload.mimeType });
        }
        job.onReady(URL.createObjectURL(blob));
      } catch {
        // Fallback silently if thumbnail generation fails for an image
      } finally {
        activeThumbnailWorkers--;
        if (!hasConversionPriorityBlock() && thumbnailQueue.length > 0) {
          // Yield a micro-tick so any queued conversion takes precedence
          setTimeout(pumpThumbnailQueue, 0);
        }
      }
    })();
  }
}

export function setBatchConversionPriority(active: boolean): void {
  batchConversionPriorityActive = active;
  if (!active) {
    pumpThumbnailQueue();
  }
}

export function abortBatchConversions(): void {
  const workersToStop = batchWorkers.splice(0, batchWorkers.length);
  for (const w of workersToStop) {
    w.terminate('Batch conversion cancelled');
  }
  batchConversionPriorityActive = false;
  if (!hasConversionPriorityBlock()) {
    setTimeout(pumpThumbnailQueue, 16);
  }
}

export function enqueueThumbnailInWorker(
  itemId: string,
  file: File,
  onReady: (blobUrl: string) => void
): void {
  thumbnailQueue.push({ itemId, file, onReady });
  pumpThumbnailQueue();
}

export function cancelThumbnailsForIds(ids?: Set<string>): void {
  if (!ids) {
    thumbnailQueue.length = 0;
    return;
  }
  for (let i = thumbnailQueue.length - 1; i >= 0; i--) {
    if (ids.has(thumbnailQueue[i].itemId)) {
      thumbnailQueue.splice(i, 1);
    }
  }
}

export async function convertImageInWorker(
  file: File,
  metadata: ComfyMetadata,
  settings: CompressionSettings,
  channel: 'preview' | 'batch'
): Promise<BackgroundConvertResult> {
  activeHighPriorityTasks++;
  try {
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
  } finally {
    activeHighPriorityTasks = Math.max(0, activeHighPriorityTasks - 1);
    if (!hasConversionPriorityBlock()) {
      setTimeout(pumpThumbnailQueue, 16);
    }
  }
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

export async function detectComputeCapabilitiesInWorker(): Promise<ComputeCapabilities> {
  if (!supportsWorkers()) {
    return detectComputeCapabilitiesCore();
  }
  const worker = getPreviewWorker();
  const res = await worker.run({ type: 'capabilities' }, nextRequestId++);
  if (res.type !== 'capabilities' || !res.ok) {
    return detectComputeCapabilitiesCore();
  }
  return res.capabilities;
}

export async function inspectImageInWorker(
  file: File,
  poolSize = 2
): Promise<BackgroundInspectResult> {
  activeHighPriorityTasks++;
  try {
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
  } finally {
    activeHighPriorityTasks = Math.max(0, activeHighPriorityTasks - 1);
    if (!hasConversionPriorityBlock()) {
      setTimeout(pumpThumbnailQueue, 16);
    }
  }
}
