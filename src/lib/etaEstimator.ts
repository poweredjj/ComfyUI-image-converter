import type { CompressionSettings } from '../types/converter';

const ROLLING_WINDOW_SIZE = 24;
const MAX_CACHE_ENTRIES = 32;

// Cached real measured single-worker encode time (ms per megapixel) per settings bucket
const measuredMsPerMpCache = new Map<string, number>();

function getConfigKey(settings: CompressionSettings): string {
  const effortBucket = Math.max(0, Math.min(10, Math.round(settings.avif.effort)));
  return `${settings.engine}|${settings.avif.qualityMode}|${effortBucket}|${settings.avif.subsample}`;
}

function getBaselineMsPerMp(settings: CompressionSettings): number {
  const effort = Math.max(0, Math.min(10, Math.round(settings.avif.effort)));
  const isGpu = settings.engine === 'gpu';
  const isAutoCrf = settings.avif.qualityMode === 'targetSsim';
  const is444 = settings.avif.subsample === '444';

  // Lightweight conservative prior (ms per megapixel for a single worker) used only
  // before the very first real image completes for this settings bucket.
  let base: number;
  if (isGpu) {
    base = 450 + effort * 120;
  } else {
    // libaom WASM effort cliff starts steeply past effort 5 (speed < 5)
    base = effort <= 4 ? 1400 + effort * 450 : 3200 + Math.pow(effort - 4, 2.25) * 1800;
  }

  if (is444) base *= 1.35;
  if (isAutoCrf) base *= 3.2;
  return base;
}

export function recordMeasuredThroughput(
  settings: CompressionSettings,
  pixels: number,
  durationMs: number
): void {
  if (
    !Number.isFinite(pixels) ||
    !Number.isFinite(durationMs) ||
    pixels <= 0 ||
    durationMs < 20
  ) {
    return;
  }
  const mp = pixels / 1_000_000;
  if (mp <= 0) return;

  const sampleMsPerMp = durationMs / mp;
  if (!Number.isFinite(sampleMsPerMp) || sampleMsPerMp <= 0) return;

  const key = getConfigKey(settings);
  const existing = measuredMsPerMpCache.get(key);
  const next =
    existing === undefined
      ? sampleMsPerMp
      : existing * 0.55 + sampleMsPerMp * 0.45;

  if (!measuredMsPerMpCache.has(key) && measuredMsPerMpCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = measuredMsPerMpCache.keys().next().value;
    if (oldestKey !== undefined) {
      measuredMsPerMpCache.delete(oldestKey);
    }
  }
  measuredMsPerMpCache.set(key, next);
}

interface SampleEntry {
  mp: number;
  durationMs: number;
}

export interface ProgressiveEtaSnapshot {
  elapsedSeconds: number;
  etaSeconds: number | null;
}

export class ProgressiveEtaEstimator {
  private readonly settings: CompressionSettings;
  private readonly startedAt: number;
  private readonly maxWorkers: number;
  private readonly priorMsPerMp: number;

  private completedImages = 0;
  private completedMp = 0;
  private totalItemDurationMs = 0;

  private readonly window: SampleEntry[] = [];
  private windowIndex = 0;
  private windowMp = 0;
  private windowDurationMs = 0;

  private smoothedEtaSeconds: number | null = null;
  private lastSampleCountAtSmooth = -1;
  private lastEstimateAtMs: number;

  constructor(
    settings: CompressionSettings,
    maxWorkers: number,
    startedAt = Date.now()
  ) {
    this.settings = settings;
    this.startedAt = startedAt;
    this.lastEstimateAtMs = startedAt;
    this.maxWorkers = Math.max(1, Math.floor(maxWorkers));
    this.priorMsPerMp =
      measuredMsPerMpCache.get(getConfigKey(settings)) ??
      getBaselineMsPerMp(settings);
  }

  recordImageComplete(pixels: number, durationMs: number): void {
    if (
      !Number.isFinite(pixels) ||
      !Number.isFinite(durationMs) ||
      pixels <= 0 ||
      durationMs <= 0
    ) {
      return;
    }
    const mp = pixels / 1_000_000;
    const clampedMs = Math.max(1, durationMs);

    this.completedImages++;
    this.completedMp += mp;
    this.totalItemDurationMs += clampedMs;

    if (this.window.length < ROLLING_WINDOW_SIZE) {
      this.window.push({ mp, durationMs: clampedMs });
      this.windowMp += mp;
      this.windowDurationMs += clampedMs;
    } else {
      const evicted = this.window[this.windowIndex];
      this.windowMp -= evicted.mp;
      this.windowDurationMs -= evicted.durationMs;
      this.window[this.windowIndex] = { mp, durationMs: clampedMs };
      this.windowMp += mp;
      this.windowDurationMs += clampedMs;
      this.windowIndex = (this.windowIndex + 1) % ROLLING_WINDOW_SIZE;
    }

    recordMeasuredThroughput(this.settings, pixels, clampedMs);
  }

  estimate(
    totalPixels: number,
    completedPixels: number,
    remainingItems: number,
    nowMs = Date.now()
  ): ProgressiveEtaSnapshot {
    const elapsedMs = Math.max(0, nowMs - this.startedAt);
    const elapsedSeconds = elapsedMs / 1000;

    if (remainingItems <= 0) {
      this.smoothedEtaSeconds = 0;
      return { elapsedSeconds, etaSeconds: 0 };
    }

    const remainingMp = Math.max(0, (totalPixels - completedPixels) / 1_000_000);
    if (remainingMp <= 0) {
      return { elapsedSeconds, etaSeconds: this.smoothedEtaSeconds ?? 0 };
    }

    // Tail-aware parallelism: if fewer items remain than workers, they can't all be utilized
    const effectiveParallelism = Math.max(
      1,
      Math.min(this.maxWorkers, remainingItems)
    );

    let rawEtaSeconds: number;

    if (this.completedImages === 0) {
      // Early estimate from cached preview/batch rate or lightweight settings prior,
      // subtracting elapsed work already performed across the active first wave.
      const estTotalWallSec =
        ((remainingMp * this.priorMsPerMp) / effectiveParallelism) / 1000;
      const remainingFromPrior = estTotalWallSec - elapsedSeconds;
      rawEtaSeconds = Math.max(1, remainingFromPrior);
    } else {
      // Parallel-aware single-worker rate from cumulative + bounded rolling window
      const cumItemMsPerMp =
        this.completedMp > 0
          ? this.totalItemDurationMs / this.completedMp
          : this.priorMsPerMp;
      const windowItemMsPerMp =
        this.windowMp > 0
          ? this.windowDurationMs / this.windowMp
          : cumItemMsPerMp;

      // Blend early prior gently when we only have 1-2 samples to damp outlier first images
      const priorWeight =
        this.completedImages === 1
          ? 0.25
          : this.completedImages === 2
            ? 0.1
            : 0;
      const measuredItemMsPerMp =
        windowItemMsPerMp * 0.65 + cumItemMsPerMp * 0.35;
      const blendedItemMsPerMp =
        measuredItemMsPerMp * (1 - priorWeight) + this.priorMsPerMp * priorWeight;

      const itemRateWallSec =
        ((remainingMp * blendedItemMsPerMp) / effectiveParallelism) / 1000;

      // True wall-clock throughput (captures real contention, GC, and disk/ZIP overhead)
      const wallMsPerMp =
        this.completedMp > 0 ? elapsedMs / this.completedMp : 0;
      const wallRateSec =
        wallMsPerMp > 0 ? (remainingMp * wallMsPerMp) / 1000 : itemRateWallSec;

      // Smoothly transition from parallel-aware per-item speed (early, < 1 full wave)
      // toward real measured wall-clock throughput (mature, >= 2 waves).
      const wallBlend = Math.max(
        0,
        Math.min(0.65, ((this.completedImages - this.maxWorkers + 1) / this.maxWorkers) * 0.65)
      );
      rawEtaSeconds =
        itemRateWallSec * (1 - wallBlend) + wallRateSec * wallBlend;
    }

    if (!Number.isFinite(rawEtaSeconds) || rawEtaSeconds < 0) {
      return { elapsedSeconds, etaSeconds: this.smoothedEtaSeconds };
    }

    const dtSec = Math.max(0, (nowMs - this.lastEstimateAtMs) / 1000);
    this.lastEstimateAtMs = nowMs;

    if (this.smoothedEtaSeconds === null) {
      this.smoothedEtaSeconds = rawEtaSeconds;
      this.lastSampleCountAtSmooth = this.completedImages;
    } else if (this.completedImages !== this.lastSampleCountAtSmooth) {
      // Snap faster on early completions as real data arrives; smooth more firmly once mature
      const alpha =
        this.completedImages <= 1
          ? 0.85
          : this.completedImages <= this.maxWorkers
            ? 0.55
            : 0.3;
      this.smoothedEtaSeconds =
        this.smoothedEtaSeconds * (1 - alpha) + rawEtaSeconds * alpha;
      this.lastSampleCountAtSmooth = this.completedImages;
    } else if (this.completedImages === 0) {
      // Gently count down during the very first image without jumping past 1s floor
      this.smoothedEtaSeconds = Math.max(1, Math.min(this.smoothedEtaSeconds, rawEtaSeconds));
    } else {
      // Between completions, count down smoothly by actual elapsed time
      const drifted = Math.max(0.5, this.smoothedEtaSeconds - dtSec);
      this.smoothedEtaSeconds = Math.max(drifted, Math.min(this.smoothedEtaSeconds, rawEtaSeconds));
    }

    return {
      elapsedSeconds,
      etaSeconds: Math.max(0, this.smoothedEtaSeconds),
    };
  }
}
