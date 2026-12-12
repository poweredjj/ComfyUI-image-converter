import JSZip from 'jszip';
import {
  extractComfyMetadata,
  extractImageDimensionsFromBytes,
} from './comfyMetadata';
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
import type { ZipWorkerRequest, ZipWorkerResponse } from '../workers/zipWorker';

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
  thumbnailBuffer?: ArrayBuffer;
  thumbnailMimeType?: string;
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
  private pending = new Map<
    number,
    PendingTask & { timer?: ReturnType<typeof setTimeout> }
  >();
  public activeCount = 0;
  public dead = false;

  constructor() {
    this.worker = new Worker(
      new URL('../workers/converterWorker.ts', import.meta.url),
      { type: 'module' }
    );
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const res = event.data;
      const task = this.pending.get(res.id);
      if (!task) return;
      if (task.timer !== undefined) clearTimeout(task.timer);
      this.pending.delete(res.id);
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (res.ok) {
        task.resolve(res);
      } else {
        task.reject(new Error(res.error));
      }
    };
    const failAll = (message: string) => {
      this.dead = true;
      const error = new Error(message);
      for (const task of this.pending.values()) {
        if (task.timer !== undefined) clearTimeout(task.timer);
        task.reject(error);
      }
      this.pending.clear();
      this.activeCount = 0;
    };
    this.worker.onerror = (err) => {
      failAll(err.message || 'Background worker error');
    };
    this.worker.onmessageerror = () => {
      failAll('Worker message deserialization failed');
    };
  }

  run(
    req: WorkerRequestPayload,
    nextId: number,
    timeoutMs?: number
  ): Promise<WorkerResponse> {
    if (this.dead) {
      return Promise.reject(new Error('Background worker is no longer active'));
    }
    this.activeCount++;
    const fullReq = { ...req, id: nextId } as WorkerRequest;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          const pendingTask = this.pending.get(nextId);
          if (!pendingTask) return;
          this.pending.delete(nextId);
          this.activeCount = Math.max(0, this.activeCount - 1);
          this.dead = true;
          try {
            this.worker.terminate();
          } catch {
            // ignore
          }
          for (const other of this.pending.values()) {
            if (other.timer !== undefined) clearTimeout(other.timer);
            other.reject(new Error('Background worker timed out'));
          }
          this.pending.clear();
          this.activeCount = 0;
          reject(new Error('Background worker timed out'));
        }, timeoutMs);
      }
      this.pending.set(nextId, { resolve, reject, timer });
      try {
        this.worker.postMessage(fullReq);
      } catch (err) {
        if (timer !== undefined) clearTimeout(timer);
        this.pending.delete(nextId);
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.dead = true;
        reject(err instanceof Error ? err : new Error('Failed to post message to worker'));
      }
    });
  }

  terminate(reason: string): void {
    this.dead = true;
    try {
      this.worker.terminate();
    } catch {
      // ignore
    }
    const err = new BatchCancelledError(reason);
    for (const task of this.pending.values()) {
      if (task.timer !== undefined) clearTimeout(task.timer);
      task.reject(err);
    }
    this.pending.clear();
    this.activeCount = 0;
  }
}

let nextRequestId = 1;
let previewWorker: ManagedWorker | null = null;
const batchWorkers: ManagedWorker[] = [];
const MAX_BATCH_WORKERS = 64;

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
  if (!previewWorker || previewWorker.dead) {
    previewWorker = new ManagedWorker();
  }
  return previewWorker;
}

function getLeastBusyBatchWorker(targetPoolSize: number): ManagedWorker {
  const limit = Math.max(1, Math.min(MAX_BATCH_WORKERS, targetPoolSize));
  for (let i = 0; i < batchWorkers.length; i++) {
    if (batchWorkers[i].dead) {
      batchWorkers[i] = new ManagedWorker();
    }
  }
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

async function inspectImageMainThreadFallback(
  file: File
): Promise<BackgroundInspectResult> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) {
    throw new Error('NotFoundError: File could not be read (0 bytes)');
  }
  const { format, metadata } = extractComfyMetadata(bytes, file.name);
  if (file.lastModified) {
    metadata.timestamps = {
      ...(metadata.timestamps || {}),
      lastModified: metadata.timestamps?.lastModified ?? file.lastModified,
    };
  }
  const headerDims = extractImageDimensionsFromBytes(bytes, format);
  if (headerDims) {
    return { format, metadata, width: headerDims.width, height: headerDims.height };
  }
  const dims = await readImageDimensions(file).catch(() => ({
    width: 1024,
    height: 1024,
  }));
  return { format, metadata, width: dims.width, height: dims.height };
}

export async function inspectImageInWorker(
  file: File,
  poolSize = 2
): Promise<BackgroundInspectResult> {
  if (!supportsWorkers()) {
    return inspectImageMainThreadFallback(file);
  }

  const cappedPool = Math.max(2, Math.min(6, poolSize));
  const worker = getLeastBusyBatchWorker(cappedPool);
  try {
    const res = await worker.run({ type: 'inspect', file }, nextRequestId++, 8000);
    if (res.type !== 'inspect' || !res.ok) {
      throw new Error('Unexpected worker inspect response');
    }
    return res.payload;
  } catch (err) {
    if (err instanceof BatchCancelledError) {
      throw err;
    }
    return inspectImageMainThreadFallback(file);
  }
}

export interface ZipStreamSession {
  addFile: (path: string, blob: Blob, lastModified: number) => Promise<void>;
  finalize: () => Promise<{ blob: Blob; entriesCount: number }>;
  abort: () => void;
}

export async function createZipStreamSession(): Promise<ZipStreamSession> {
  if (typeof Worker === 'undefined') {
    const zip = new JSZip();
    const usedPaths = new Set<string>();
    let count = 0;

    const dedup = (rawPath: string) => {
      const clean = rawPath.replace(/^\/+/, '') || 'image.bin';
      if (!usedPaths.has(clean)) {
        usedPaths.add(clean);
        return clean;
      }
      const dot = clean.lastIndexOf('.');
      const stem = dot > 0 ? clean.slice(0, dot) : clean;
      const ext = dot > 0 ? clean.slice(dot) : '';
      let counter = 2;
      while (usedPaths.has(`${stem} (${counter})${ext}`)) counter++;
      const unique = `${stem} (${counter})${ext}`;
      usedPaths.add(unique);
      return unique;
    };

    return {
      addFile: async (path, blob, lastModified) => {
        const uniquePath = dedup(path);
        zip.file(uniquePath, blob, {
          compression: 'STORE',
          date: new Date(lastModified || Date.now()),
        });
        count++;
      },
      finalize: async () => {
        const blob = await zip.generateAsync({
          type: 'blob',
          compression: 'STORE',
        });
        return { blob, entriesCount: count };
      },
      abort: () => {
        usedPaths.clear();
      },
    };
  }

  const worker = new Worker(
    new URL('../workers/zipWorker.ts', import.meta.url),
    { type: 'module' }
  );
  let seq = 1;
  const pending = new Map<
    number,
    {
      resolve: (res: ZipWorkerResponse) => void;
      reject: (err: Error) => void;
    }
  >();

  worker.onmessage = (e: MessageEvent<ZipWorkerResponse>) => {
    const res = e.data;
    const task = pending.get(res.id);
    if (!task) return;
    pending.delete(res.id);
    if (res.ok) task.resolve(res);
    else task.reject(new Error(res.error));
  };

  worker.onerror = (err) => {
    const error = new Error(err.message || 'ZIP worker error');
    for (const task of pending.values()) {
      task.reject(error);
    }
    pending.clear();
  };

  const send = (
    req: DistributiveOmit<ZipWorkerRequest, 'id'>,
    transfer: Transferable[] = []
  ): Promise<ZipWorkerResponse> => {
    const id = seq++;
    const full = { ...req, id } as ZipWorkerRequest;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.postMessage(full, transfer);
    });
  };

  await send({ type: 'init' });

  // Serialize blob arrayBuffer transfers in insertion order while encoding runs in parallel
  let enqueueChain = Promise.resolve();

  return {
    addFile: (path, blob, lastModified) => {
      const task = enqueueChain.then(async () => {
        const buf = await blob.arrayBuffer();
        await send(
          { type: 'add', path, buffer: buf, lastModified },
          [buf]
        );
      });
      enqueueChain = task.catch(() => {});
      return task;
    },
    finalize: async () => {
      await enqueueChain;
      const res = await send({ type: 'finalize' });
      worker.terminate();
      if (res.type !== 'finalize' || !res.ok) {
        throw new Error('Unexpected ZIP finalize response');
      }
      return { blob: res.blob, entriesCount: res.entriesCount };
    },
    abort: () => {
      for (const task of pending.values()) {
        task.reject(new BatchCancelledError('ZIP packaging aborted'));
      }
      pending.clear();
      worker.terminate();
    },
  };
}
