import JSZip from 'jszip';
import {
  extractComfyMetadata,
  extractImageDimensionsFromBytes,
} from './comfyMetadata';
import {
  clearEncodeCoreCaches,
  convertComfyImageCore,
  type ConvertExpectedIdentity,
  detectComputeCapabilitiesCore,
  generateThumbnailCore,
  measureSampleBytesPerPixelCore,
} from './encodeCore';
import { normalizeRelativePath, readImageDimensions } from './fileScanner';
import {
  getCpuMaxConcurrency,
  getHardwareCpuThreads,
} from './settingsStorage';
import type {
  ComfyMetadata,
  CompressionSettings,
  ComputeCapabilities,
  QualityMetrics,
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
  qualityMetrics?: QualityMetrics;
  warningMessage?: string;
  correlationId?: string;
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

export class WorkerTimeoutError extends Error {
  constructor(message = 'Background worker timed out') {
    super(message);
    this.name = 'WorkerTimeoutError';
  }
}

type WorkerRequestPayload = DistributiveOmit<WorkerRequest, 'id'>;

class ManagedWorker {
  private worker: Worker;
  private pending = new Map<
    number,
    PendingTask & { timer?: ReturnType<typeof setTimeout> }
  >();
  private convertChain: Promise<void> = Promise.resolve();
  public activeCount = 0;
  public activeConvertCount = 0;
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
      this.activeConvertCount = 0;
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
            other.reject(new WorkerTimeoutError('Background worker timed out'));
          }
          this.pending.clear();
          this.activeCount = 0;
          this.activeConvertCount = 0;
          reject(new WorkerTimeoutError('Background worker timed out'));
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

  runConvertExclusive(
    req: Extract<WorkerRequestPayload, { type: 'convert' }>,
    getNextId: () => number,
    timeoutMs?: number
  ): Promise<WorkerResponse> {
    this.activeConvertCount++;
    const task = this.convertChain.then(() =>
      this.run(req, getNextId(), timeoutMs)
    );
    this.convertChain = task.then(
      () => undefined,
      () => undefined
    );
    return task.finally(() => {
      this.activeConvertCount = Math.max(0, this.activeConvertCount - 1);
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
    this.activeConvertCount = 0;
  }
}

let nextRequestId = 1;
let previewWorker: ManagedWorker | null = null;
const batchWorkers: ManagedWorker[] = [];
const inspectWorkers: ManagedWorker[] = [];
const MAX_BATCH_WORKERS = 64;
const MAX_INSPECT_WORKERS = 6;

// Priority gate: preview conversions, user interactions, and prioritized visible thumbnails take precedence over batch queue dispatch
let activePreviewTasks = 0;
let previewEpoch = 0;
let activePriorityThumbnails = 0;
let batchConversionPriorityActive = false;
let interactivePriorityUntil = 0;
let interactionCooldownTimer: ReturnType<typeof setTimeout> | null = null;
let batchAbortEpoch = 0;
const batchGateWaiters: Array<() => void> = [];

interface ThumbnailJob {
  itemId: string;
  file: File;
  prioritized: boolean;
  onReady: (blobUrl: string, byteSize: number) => void;
}

const priorityThumbnailStack: ThumbnailJob[] = [];
const backgroundThumbnailQueue: ThumbnailJob[] = [];
let backgroundThumbnailHead = 0;
const queuedThumbnailIds = new Set<string>();
const cancelledThumbnailIds = new Set<string>();
let activeThumbnailWorkers = 0;
const MAX_THUMBNAIL_CONCURRENCY = 2;

export type InteractionPriorityReason =
  | 'select'
  | 'scroll'
  | 'settings'
  | 'preview';

export function isBatchYielding(): boolean {
  return (
    activePreviewTasks > 0 ||
    activePriorityThumbnails > 0 ||
    priorityThumbnailStack.length > 0 ||
    Date.now() < interactivePriorityUntil
  );
}

function scheduleCooldownTimerIfNeeded(): void {
  const remainingMs = interactivePriorityUntil - Date.now();
  if (remainingMs <= 0) {
    if (interactionCooldownTimer !== null) {
      clearTimeout(interactionCooldownTimer);
      interactionCooldownTimer = null;
    }
    return;
  }
  if (interactionCooldownTimer !== null) {
    clearTimeout(interactionCooldownTimer);
  }
  interactionCooldownTimer = setTimeout(() => {
    interactionCooldownTimer = null;
    pumpBatchGate();
  }, remainingMs + 5);
}

function pumpBatchGate(): void {
  if (Date.now() < interactivePriorityUntil) {
    scheduleCooldownTimerIfNeeded();
    return;
  }
  if (interactionCooldownTimer !== null) {
    clearTimeout(interactionCooldownTimer);
    interactionCooldownTimer = null;
  }
  if (
    activePreviewTasks > 0 ||
    activePriorityThumbnails > 0 ||
    priorityThumbnailStack.length > 0
  ) {
    return;
  }
  if (batchGateWaiters.length > 0) {
    const waiters = batchGateWaiters.splice(0, batchGateWaiters.length);
    for (const wake of waiters) {
      wake();
    }
  }
}

export function notifyUserInteraction(
  reason: InteractionPriorityReason,
  cooldownMs?: number
): void {
  const defaultMs =
    reason === 'settings'
      ? 650
      : reason === 'select'
        ? 500
        : reason === 'scroll'
          ? 400
          : 350;
  const duration = Math.max(0, cooldownMs ?? defaultMs);
  const nextUntil = Date.now() + duration;
  if (nextUntil > interactivePriorityUntil) {
    interactivePriorityUntil = nextUntil;
  }
  scheduleCooldownTimerIfNeeded();
  pumpThumbnailQueue();
}

async function waitForBatchSlot(expectedEpoch: number): Promise<void> {
  while (isBatchYielding()) {
    if (expectedEpoch !== batchAbortEpoch) {
      throw new BatchCancelledError('Batch conversion cancelled');
    }
    scheduleCooldownTimerIfNeeded();
    await new Promise<void>((resolve) => {
      batchGateWaiters.push(resolve);
    });
    if (expectedEpoch !== batchAbortEpoch) {
      throw new BatchCancelledError('Batch conversion cancelled');
    }
  }
}

function getQueuedThumbnailCount(): number {
  return (
    priorityThumbnailStack.length +
    Math.max(0, backgroundThumbnailQueue.length - backgroundThumbnailHead)
  );
}

function dequeueThumbnailJob(): ThumbnailJob | undefined {
  while (priorityThumbnailStack.length > 0) {
    const job = priorityThumbnailStack.pop()!;
    queuedThumbnailIds.delete(job.itemId);
    if (cancelledThumbnailIds.has(job.itemId)) {
      cancelledThumbnailIds.delete(job.itemId);
      continue;
    }
    return job;
  }
  if (batchConversionPriorityActive) {
    return undefined;
  }
  while (backgroundThumbnailHead < backgroundThumbnailQueue.length) {
    const job = backgroundThumbnailQueue[backgroundThumbnailHead++];
    if (backgroundThumbnailHead >= 256 && backgroundThumbnailHead * 2 >= backgroundThumbnailQueue.length) {
      backgroundThumbnailQueue.splice(0, backgroundThumbnailHead);
      backgroundThumbnailHead = 0;
    }
    queuedThumbnailIds.delete(job.itemId);
    if (cancelledThumbnailIds.has(job.itemId)) {
      cancelledThumbnailIds.delete(job.itemId);
      continue;
    }
    return job;
  }
  if (backgroundThumbnailQueue.length > 0) {
    backgroundThumbnailQueue.length = 0;
    backgroundThumbnailHead = 0;
  }
  return undefined;
}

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
  const hardwareLimit = getCpuMaxConcurrency(getHardwareCpuThreads());
  const normalizedTarget = Number.isFinite(targetPoolSize)
    ? Math.floor(targetPoolSize)
    : 1;
  const limit = Math.max(
    1,
    Math.min(MAX_BATCH_WORKERS, hardwareLimit, normalizedTarget)
  );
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
    if (
      batchWorkers[i].activeConvertCount < best.activeConvertCount ||
      (batchWorkers[i].activeConvertCount === best.activeConvertCount &&
        batchWorkers[i].activeCount < best.activeCount)
    ) {
      best = batchWorkers[i];
    }
  }
  return best;
}

function getLeastBusyInspectWorker(targetPoolSize: number): ManagedWorker {
  const limit = Math.max(1, Math.min(MAX_INSPECT_WORKERS, targetPoolSize));
  for (let i = 0; i < inspectWorkers.length; i++) {
    if (inspectWorkers[i].dead) {
      inspectWorkers[i] = new ManagedWorker();
    }
  }
  while (inspectWorkers.length < limit) {
    inspectWorkers.push(new ManagedWorker());
  }
  let best = inspectWorkers[0];
  for (let i = 1; i < limit; i++) {
    if (inspectWorkers[i].activeCount < best.activeCount) {
      best = inspectWorkers[i];
    }
  }
  return best;
}

function canDispatchMoreThumbnails(): boolean {
  if (activePreviewTasks > 0) return false;
  if (priorityThumbnailStack.length > 0) return true;
  if (batchConversionPriorityActive) return false;
  return backgroundThumbnailHead < backgroundThumbnailQueue.length;
}

function pumpThumbnailQueue(): void {
  if (!canDispatchMoreThumbnails()) return;

  while (
    activeThumbnailWorkers < MAX_THUMBNAIL_CONCURRENCY &&
    canDispatchMoreThumbnails()
  ) {
    const job = dequeueThumbnailJob();
    if (!job) break;
    activeThumbnailWorkers++;
    if (job.prioritized) {
      activePriorityThumbnails++;
    }

    void (async () => {
      try {
        let blob: Blob;
        if (!supportsWorkers()) {
          const payload = await generateThumbnailCore(job.file, 224);
          blob = new Blob([payload.buffer], { type: payload.mimeType });
        } else {
          const worker = getLeastBusyInspectWorker(2);
          const res = await worker.run(
            { type: 'thumbnail', file: job.file, maxDim: 224 },
            nextRequestId++,
            15_000
          );
          if (res.type !== 'thumbnail' || !res.ok) {
            throw new Error('Unexpected thumbnail worker response');
          }
          blob = new Blob([res.payload.buffer], { type: res.payload.mimeType });
        }
        job.onReady(URL.createObjectURL(blob), blob.size);
      } catch {
        // Fallback silently if thumbnail generation fails for an image
      } finally {
        activeThumbnailWorkers = Math.max(0, activeThumbnailWorkers - 1);
        if (job.prioritized) {
          activePriorityThumbnails = Math.max(0, activePriorityThumbnails - 1);
        }
        pumpBatchGate();
        if (canDispatchMoreThumbnails()) {
          // Yield a micro-tick so any queued preview takes precedence
          setTimeout(pumpThumbnailQueue, 0);
        }
      }
    })();
  }
}

export function setBatchConversionPriority(active: boolean): void {
  batchConversionPriorityActive = active;
  if (!active) {
    pumpBatchGate();
    pumpThumbnailQueue();
  }
}

export function abortBatchConversions(): void {
  batchAbortEpoch++;
  interactivePriorityUntil = 0;
  if (interactionCooldownTimer !== null) {
    clearTimeout(interactionCooldownTimer);
    interactionCooldownTimer = null;
  }
  const workersToStop = batchWorkers.splice(0, batchWorkers.length);
  for (const w of workersToStop) {
    w.terminate('Batch conversion cancelled');
  }
  batchConversionPriorityActive = false;
  if (batchGateWaiters.length > 0) {
    const waiters = batchGateWaiters.splice(0, batchGateWaiters.length);
    for (const wake of waiters) {
      wake();
    }
  }
  if (canDispatchMoreThumbnails()) {
    setTimeout(pumpThumbnailQueue, 16);
  }
}

export function enqueueThumbnailInWorker(
  itemId: string,
  file: File,
  onReady: (blobUrl: string, byteSize: number) => void,
  options?: { prioritize?: boolean }
): void {
  const prioritize = Boolean(options?.prioritize);
  cancelledThumbnailIds.delete(itemId);
  if (queuedThumbnailIds.has(itemId)) {
    if (prioritize) {
      priorityThumbnailStack.push({ itemId, file, prioritized: true, onReady });
      pumpThumbnailQueue();
    }
    return;
  }
  queuedThumbnailIds.add(itemId);
  if (prioritize) {
    priorityThumbnailStack.push({ itemId, file, prioritized: true, onReady });
  } else {
    backgroundThumbnailQueue.push({ itemId, file, prioritized: false, onReady });
  }
  pumpThumbnailQueue();
}

export function cancelThumbnailsForIds(ids?: Set<string>): void {
  if (!ids) {
    priorityThumbnailStack.length = 0;
    backgroundThumbnailQueue.length = 0;
    backgroundThumbnailHead = 0;
    queuedThumbnailIds.clear();
    cancelledThumbnailIds.clear();
    pumpBatchGate();
    return;
  }
  for (const id of ids) {
    if (queuedThumbnailIds.has(id)) {
      cancelledThumbnailIds.add(id);
    }
  }
}

export interface WorkerPoolStats {
  previewWorkers: number;
  batchWorkers: number;
  inspectWorkers: number;
  totalWorkers: number;
  activeTasks: number;
  queuedThumbnails: number;
}

export function getWorkerPoolStats(): WorkerPoolStats {
  let activeTasks = activeThumbnailWorkers;
  let previewCount = 0;
  if (previewWorker && !previewWorker.dead) {
    previewCount = 1;
    activeTasks += previewWorker.activeCount;
  }
  let liveBatch = 0;
  for (const w of batchWorkers) {
    if (!w.dead) {
      liveBatch++;
      activeTasks += w.activeCount;
    }
  }
  let liveInspect = 0;
  for (const w of inspectWorkers) {
    if (!w.dead) {
      liveInspect++;
      activeTasks += w.activeCount;
    }
  }
  return {
    previewWorkers: previewCount,
    batchWorkers: liveBatch,
    inspectWorkers: liveInspect,
    totalWorkers: previewCount + liveBatch + liveInspect,
    activeTasks,
    queuedThumbnails: getQueuedThumbnailCount(),
  };
}

export function clearIdleWorkerCaches(): {
  terminatedWorkers: number;
  keptBusyWorkers: number;
} {
  priorityThumbnailStack.length = 0;
  backgroundThumbnailQueue.length = 0;
  backgroundThumbnailHead = 0;
  queuedThumbnailIds.clear();
  cancelledThumbnailIds.clear();
  clearEncodeCoreCaches();

  let terminatedWorkers = 0;
  let keptBusyWorkers = 0;

  if (previewWorker) {
    if (previewWorker.activeCount === 0 && previewWorker.activeConvertCount === 0) {
      previewWorker.terminate('Cache cleared');
      previewWorker = null;
      terminatedWorkers++;
    } else {
      keptBusyWorkers++;
    }
  }

  for (let i = batchWorkers.length - 1; i >= 0; i--) {
    const w = batchWorkers[i];
    if (w.activeCount === 0 && w.activeConvertCount === 0) {
      w.terminate('Cache cleared');
      batchWorkers.splice(i, 1);
      terminatedWorkers++;
    } else {
      keptBusyWorkers++;
    }
  }

  for (let i = inspectWorkers.length - 1; i >= 0; i--) {
    const w = inspectWorkers[i];
    if (w.activeCount === 0 && w.activeConvertCount === 0) {
      w.terminate('Cache cleared');
      inspectWorkers.splice(i, 1);
      terminatedWorkers++;
    } else {
      keptBusyWorkers++;
    }
  }

  return { terminatedWorkers, keptBusyWorkers };
}

export async function convertImageInWorker(
  file: File,
  metadata: ComfyMetadata,
  settings: CompressionSettings,
  channel: 'preview' | 'batch',
  expectedIdentity?: ConvertExpectedIdentity
): Promise<BackgroundConvertResult> {
  const isPreview = channel === 'preview';
  const myEpoch = batchAbortEpoch;
  const myPreviewEpoch = isPreview ? ++previewEpoch : 0;
  if (isPreview) {
    // Supersede any in-flight or queued stale preview so switching images or settings
    // never waits indefinitely behind an older slow/stalled preview encode.
    if (
      previewWorker &&
      !previewWorker.dead &&
      (previewWorker.activeCount > 0 || previewWorker.activeConvertCount > 0)
    ) {
      previewWorker.terminate('Preview superseded');
      previewWorker = null;
    }
    activePreviewTasks++;
  } else {
    await waitForBatchSlot(myEpoch);
  }
  const correlationId =
    expectedIdentity?.correlationId ||
    `job-${nextRequestId}-${Math.random().toString(36).slice(2, 8)}`;
  const expected: ConvertExpectedIdentity = {
    correlationId,
    expectedName: expectedIdentity?.expectedName ?? file.name,
    expectedSize: expectedIdentity?.expectedSize ?? file.size,
    expectedWidth: expectedIdentity?.expectedWidth,
    expectedHeight: expectedIdentity?.expectedHeight,
  };

  try {
    let payload: {
      buffer: ArrayBuffer;
      mimeType: string;
      width: number;
      height: number;
      format: TargetFormat;
      metadataVerified: boolean;
      qualityMetrics?: QualityMetrics;
      warningMessage?: string;
      correlationId?: string;
    };

    let retriedAtEffortZero = false;
    const timeoutSec = Math.max(
      5,
      Math.min(300, Math.round(settings.avif.effortTimeoutSeconds ?? 30))
    );
    const shouldRetryAtZero =
      Boolean(settings.avif.retryAtEffortZeroOnTimeout) &&
      settings.avif.effort > 0;
    const attemptTimeoutMs = shouldRetryAtZero ? timeoutSec * 1000 : undefined;

    if (!supportsWorkers()) {
      payload = await convertComfyImageCore(file, metadata, settings, expected);
    } else {
      const dispatchConvert = async (
        runSettings: CompressionSettings,
        timeoutMs?: number
      ) => {
        const worker =
          channel === 'preview'
            ? getPreviewWorker()
            : getLeastBusyBatchWorker(runSettings.concurrency);

        const res = await worker.runConvertExclusive(
          { type: 'convert', file, metadata, settings: runSettings, expected },
          () => nextRequestId++,
          timeoutMs
        );

        if (res.type !== 'convert' || !res.ok) {
          throw new Error('Unexpected worker response');
        }
        return res.payload;
      };

      try {
        payload = await dispatchConvert(settings, attemptTimeoutMs);
      } catch (err) {
        if (
          err instanceof BatchCancelledError ||
          myEpoch !== batchAbortEpoch ||
          (isPreview && myPreviewEpoch !== previewEpoch)
        ) {
          throw err instanceof BatchCancelledError
            ? err
            : new BatchCancelledError(
                isPreview ? 'Preview superseded' : 'Batch conversion cancelled'
              );
        }
        if (shouldRetryAtZero && err instanceof WorkerTimeoutError) {
          retriedAtEffortZero = true;
          const retrySettings: CompressionSettings = {
            ...settings,
            avif: {
              ...settings.avif,
              effort: 0,
            },
          };
          payload = await dispatchConvert(retrySettings, undefined);
        } else if (
          err instanceof Error &&
          err.message === 'Background worker is no longer active'
        ) {
          // A previous task on the same queued worker timed out and terminated it;
          // dispatch this untouched task cleanly on a fresh worker with original settings.
          payload = await dispatchConvert(settings, attemptTimeoutMs);
        } else {
          throw err;
        }
      }
    }

    if (payload.correlationId !== correlationId) {
      throw new Error(
        `Worker correlation mismatch for ${file.name}: expected ${correlationId}, got ${payload.correlationId ?? 'none'}`
      );
    }
    if (expected.expectedWidth && expected.expectedHeight) {
      const expectedOutW = Math.max(1, expected.expectedWidth);
      const expectedOutH = Math.max(1, expected.expectedHeight);
      if (payload.width !== expectedOutW || payload.height !== expectedOutH) {
        throw new Error(
          `Output dimension mismatch for ${file.name}: expected ${expectedOutW}x${expectedOutH}, got ${payload.width}x${payload.height}`
        );
      }
    }

    const retryNote = retriedAtEffortZero
      ? `Timed out after ${timeoutSec}s at effort ${settings.avif.effort}; retried once at effort 0 (speed 10).`
      : undefined;
    const warningMessage = retryNote
      ? payload.warningMessage
        ? `${retryNote} ${payload.warningMessage}`
        : retryNote
      : payload.warningMessage;

    return {
      blob: new Blob([payload.buffer], { type: payload.mimeType }),
      width: payload.width,
      height: payload.height,
      format: payload.format,
      metadataVerified: payload.metadataVerified,
      qualityMetrics: payload.qualityMetrics,
      warningMessage,
      correlationId: payload.correlationId,
    };
  } finally {
    if (channel === 'preview') {
      activePreviewTasks = Math.max(0, activePreviewTasks - 1);
      pumpBatchGate();
      if (canDispatchMoreThumbnails()) {
        setTimeout(pumpThumbnailQueue, 0);
      }
    }
  }
}

export async function estimateBppInWorker(
  settings: CompressionSettings
): Promise<number> {
  if (!supportsWorkers()) {
    return measureSampleBytesPerPixelCore(settings);
  }

  // Keep calibration estimates off previewWorker so they never compete with or get killed by preview superseding
  const worker = getLeastBusyInspectWorker(2);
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
  // Keep capability/WebGL2 context probing off previewWorker to avoid disrupting preview GPU state
  const worker = getLeastBusyInspectWorker(1);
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

  const hardwareLimit = getCpuMaxConcurrency(getHardwareCpuThreads());
  const normalizedPool = Number.isFinite(poolSize) ? Math.floor(poolSize) : 1;
  const cappedPool = Math.max(
    1,
    Math.min(MAX_INSPECT_WORKERS, hardwareLimit, normalizedPool)
  );
  const worker = getLeastBusyInspectWorker(cappedPool);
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
  addFile: (path: string, blob: Blob, lastModified: number) => Promise<string>;
  finalize: () => Promise<{ blob: Blob; entriesCount: number; writtenPaths: string[] }>;
  abort: () => void;
}

export async function createZipStreamSession(): Promise<ZipStreamSession> {
  if (typeof Worker === 'undefined') {
    const zip = new JSZip();
    const usedPaths = new Set<string>();
    const writtenPaths: string[] = [];
    let count = 0;

    const dedup = (rawPath: string) => {
      const clean = normalizeRelativePath(rawPath) || 'image.bin';
      if (!usedPaths.has(clean)) {
        usedPaths.add(clean);
        return clean;
      }
      const lastSlash = clean.lastIndexOf('/');
      const dir = lastSlash >= 0 ? clean.slice(0, lastSlash + 1) : '';
      const base = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
      const dot = base.lastIndexOf('.');
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : '';
      let counter = 2;
      while (usedPaths.has(`${dir}${stem} (${counter})${ext}`)) counter++;
      const unique = `${dir}${stem} (${counter})${ext}`;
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
        writtenPaths.push(uniquePath);
        count++;
        return uniquePath;
      },
      finalize: async () => {
        const blob = await zip.generateAsync({
          type: 'blob',
          compression: 'STORE',
        });
        return { blob, entriesCount: count, writtenPaths: [...writtenPaths] };
      },
      abort: () => {
        usedPaths.clear();
        writtenPaths.length = 0;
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
  let enqueueChain: Promise<unknown> = Promise.resolve();

  return {
    addFile: (path, blob, lastModified) => {
      const task = enqueueChain.then(async () => {
        const buf = await blob.arrayBuffer();
        const res = await send(
          { type: 'add', path, buffer: buf, lastModified },
          [buf]
        );
        if (res.type !== 'add' || !res.ok) {
          throw new Error('Unexpected ZIP add response');
        }
        return res.writtenPath;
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
      return {
        blob: res.blob,
        entriesCount: res.entriesCount,
        writtenPaths: res.writtenPaths,
      };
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
