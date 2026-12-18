export interface ScrollAuditMetrics {
  status: 'idle' | 'running' | 'completed';
  avgFps: number | null;
  minFps: number | null;
  framesSampled: number;
  maxDomRowsDuringScroll: number;
  thumbsBeforeScroll: number;
  thumbsAfterScroll: number;
  completedAt: string | null;
}

export interface AuditKpiCheck {
  id: string;
  label: string;
  valueText: string;
  thresholdText: string;
  status: 'pass' | 'fail' | 'pending';
}

export interface PerfAuditSnapshot {
  enabled: boolean;
  queueItemsCount: number;
  domRowsCurrent: number;
  maxDomRowsObserved: number;
  eagerThumbnailsQueued: number;
  onDemandThumbnailsQueued: number;
  totalThumbnailsReady: number;
  stateFlushCount: number;
  statePatchesApplied: number;
  scanDurationMs: number | null;
  sidecarReconcileMs: number | null;
  batchMode: 'none' | 'zip' | 'disk';
  batchConvertDurationMs: number | null;
  firstBatchOutputMs: number | null;
  zipFinalizeMs: number | null;
  diskWriteDurationMs: number | null;
  longTasksOver50ms: number;
  longTasksOver200ms: number;
  maxLongTaskMs: number;
  totalBlockingMs: number;
  currentHeapBytes: number | null;
  peakHeapBytes: number | null;
  convertedTrapItemsDetected: number;
  scrollAudit: ScrollAuditMetrics;
  capturedAt: string;
}

interface PerformanceMemoryLike {
  usedJSHeapSize?: number;
}

const AUDIT_ENABLED = (() => {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('audit') === '1';
  } catch {
    return false;
  }
})();

export function isPerfAuditEnabled(): boolean {
  return AUDIT_ENABLED;
}

const state: PerfAuditSnapshot = {
  enabled: AUDIT_ENABLED,
  queueItemsCount: 0,
  domRowsCurrent: 0,
  maxDomRowsObserved: 0,
  eagerThumbnailsQueued: 0,
  onDemandThumbnailsQueued: 0,
  totalThumbnailsReady: 0,
  stateFlushCount: 0,
  statePatchesApplied: 0,
  scanDurationMs: null,
  sidecarReconcileMs: null,
  batchMode: 'none',
  batchConvertDurationMs: null,
  firstBatchOutputMs: null,
  zipFinalizeMs: null,
  diskWriteDurationMs: null,
  longTasksOver50ms: 0,
  longTasksOver200ms: 0,
  maxLongTaskMs: 0,
  totalBlockingMs: 0,
  currentHeapBytes: null,
  peakHeapBytes: null,
  convertedTrapItemsDetected: 0,
  scrollAudit: {
    status: 'idle',
    avgFps: null,
    minFps: null,
    framesSampled: 0,
    maxDomRowsDuringScroll: 0,
    thumbsBeforeScroll: 0,
    thumbsAfterScroll: 0,
    completedAt: null,
  },
  capturedAt: new Date().toISOString(),
};

const listeners = new Set<() => void>();
let observerStarted = false;
let batchStartTs: number | null = null;

function notifyListeners() {
  if (!AUDIT_ENABLED) return;
  for (const fn of listeners) fn();
}

function sampleMemoryAndDom() {
  if (!AUDIT_ENABLED || typeof document === 'undefined') return;
  const rows = document.querySelectorAll('[data-audit-queue-row]').length;
  state.domRowsCurrent = rows;
  if (rows > state.maxDomRowsObserved) {
    state.maxDomRowsObserved = rows;
  }
  const perfMem = (performance as unknown as { memory?: PerformanceMemoryLike })
    .memory;
  if (perfMem && typeof perfMem.usedJSHeapSize === 'number') {
    state.currentHeapBytes = perfMem.usedJSHeapSize;
    if (
      state.peakHeapBytes === null ||
      perfMem.usedJSHeapSize > state.peakHeapBytes
    ) {
      state.peakHeapBytes = perfMem.usedJSHeapSize;
    }
  }
  state.capturedAt = new Date().toISOString();
}

function ensureObserversStarted() {
  if (!AUDIT_ENABLED || observerStarted || typeof window === 'undefined') return;
  observerStarted = true;

  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const dur = entry.duration;
          if (dur > 50) {
            state.longTasksOver50ms++;
            state.totalBlockingMs += dur - 50;
          }
          if (dur > 200) {
            state.longTasksOver200ms++;
          }
          if (dur > state.maxLongTaskMs) {
            state.maxLongTaskMs = dur;
          }
        }
        notifyListeners();
      });
      obs.observe({ entryTypes: ['longtask'] });
    } catch {
      // LongTask observer unsupported in this runtime
    }
  }

  window.setInterval(() => {
    sampleMemoryAndDom();
    notifyListeners();
  }, 500);

  (
    window as unknown as {
      __comfyPerfAudit?: {
        getSnapshot: () => PerfAuditSnapshot;
        evaluateKpis: () => AuditKpiCheck[];
        runScrollAudit: () => Promise<ScrollAuditMetrics>;
        exportReport: () => PerfAuditSnapshot & { kpis: AuditKpiCheck[] };
        reset: () => void;
      };
    }
  ).__comfyPerfAudit = {
    getSnapshot: getPerfAuditSnapshot,
    evaluateKpis: () => evaluateAuditKpis(getPerfAuditSnapshot()),
    runScrollAudit: runAutomatedScrollAudit,
    exportReport: buildExportableAuditReport,
    reset: resetPerfAuditMetrics,
  };
}

export function subscribePerfAudit(cb: () => void): () => void {
  if (!AUDIT_ENABLED) return () => {};
  ensureObserversStarted();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getPerfAuditSnapshot(): PerfAuditSnapshot {
  sampleMemoryAndDom();
  return {
    ...state,
    scrollAudit: { ...state.scrollAudit },
  };
}

export function resetPerfAuditMetrics(): void {
  if (!AUDIT_ENABLED) return;
  state.maxDomRowsObserved = 0;
  state.eagerThumbnailsQueued = 0;
  state.onDemandThumbnailsQueued = 0;
  state.totalThumbnailsReady = 0;
  state.stateFlushCount = 0;
  state.statePatchesApplied = 0;
  state.scanDurationMs = null;
  state.sidecarReconcileMs = null;
  state.batchMode = 'none';
  state.batchConvertDurationMs = null;
  state.firstBatchOutputMs = null;
  state.zipFinalizeMs = null;
  state.diskWriteDurationMs = null;
  state.longTasksOver50ms = 0;
  state.longTasksOver200ms = 0;
  state.maxLongTaskMs = 0;
  state.totalBlockingMs = 0;
  state.peakHeapBytes = state.currentHeapBytes;
  state.convertedTrapItemsDetected = 0;
  state.scrollAudit = {
    status: 'idle',
    avgFps: null,
    minFps: null,
    framesSampled: 0,
    maxDomRowsDuringScroll: 0,
    thumbsBeforeScroll: 0,
    thumbsAfterScroll: 0,
    completedAt: null,
  };
  batchStartTs = null;
  notifyListeners();
}

export function auditMark(name: string): void {
  if (!AUDIT_ENABLED || typeof performance === 'undefined') return;
  ensureObserversStarted();
  try {
    performance.mark(`audit:${name}`);
  } catch {
    // ignore
  }
}

export function auditMeasure(
  name: string,
  startMark: string,
  endMark: string
): number | null {
  if (!AUDIT_ENABLED || typeof performance === 'undefined') return null;
  try {
    const res = performance.measure(
      `audit:${name}`,
      `audit:${startMark}`,
      `audit:${endMark}`
    );
    return res.duration;
  } catch {
    return null;
  }
}

export function auditSetQueueCount(
  total: number,
  convertedTrapDelta = 0
): void {
  if (!AUDIT_ENABLED) return;
  ensureObserversStarted();
  state.queueItemsCount = total;
  if (convertedTrapDelta > 0) {
    state.convertedTrapItemsDetected += convertedTrapDelta;
  }
  sampleMemoryAndDom();
  notifyListeners();
}

export function auditRecordStateFlush(patchesApplied: number): void {
  if (!AUDIT_ENABLED) return;
  ensureObserversStarted();
  state.stateFlushCount++;
  state.statePatchesApplied += patchesApplied;
}

export function auditRecordThumbnailQueued(kind: 'eager' | 'on-demand'): void {
  if (!AUDIT_ENABLED) return;
  ensureObserversStarted();
  if (kind === 'eager') {
    state.eagerThumbnailsQueued++;
  } else {
    state.onDemandThumbnailsQueued++;
  }
}

export function auditRecordThumbnailReady(): void {
  if (!AUDIT_ENABLED) return;
  state.totalThumbnailsReady++;
}

export function auditRecordScanDuration(ms: number): void {
  if (!AUDIT_ENABLED) return;
  state.scanDurationMs = Math.round(ms * 100) / 100;
  notifyListeners();
}

export function auditRecordSidecarReconcileDuration(ms: number): void {
  if (!AUDIT_ENABLED) return;
  state.sidecarReconcileMs = Math.round(ms * 100) / 100;
  notifyListeners();
}

export function auditBeginBatch(mode: 'zip' | 'disk'): void {
  if (!AUDIT_ENABLED) return;
  ensureObserversStarted();
  batchStartTs = performance.now();
  state.batchMode = mode;
  state.firstBatchOutputMs = null;
  state.batchConvertDurationMs = null;
  state.zipFinalizeMs = null;
  state.diskWriteDurationMs = null;
  auditMark(`batch-${mode}-start`);
  notifyListeners();
}

export function auditRecordFirstBatchOutput(): void {
  if (!AUDIT_ENABLED || batchStartTs === null || state.firstBatchOutputMs !== null) {
    return;
  }
  state.firstBatchOutputMs = Math.round((performance.now() - batchStartTs) * 100) / 100;
  auditMark('batch-first-output');
  notifyListeners();
}

export function auditAddDiskWriteDuration(ms: number): void {
  if (!AUDIT_ENABLED) return;
  state.diskWriteDurationMs =
    Math.round(((state.diskWriteDurationMs ?? 0) + ms) * 100) / 100;
}

export function auditFinishBatch(zipFinalizeMs?: number): void {
  if (!AUDIT_ENABLED) return;
  if (batchStartTs !== null) {
    state.batchConvertDurationMs =
      Math.round((performance.now() - batchStartTs) * 100) / 100;
    batchStartTs = null;
  }
  if (typeof zipFinalizeMs === 'number') {
    state.zipFinalizeMs = Math.round(zipFinalizeMs * 100) / 100;
  }
  sampleMemoryAndDom();
  notifyListeners();
}

export async function runAutomatedScrollAudit(): Promise<ScrollAuditMetrics> {
  if (!AUDIT_ENABLED || typeof document === 'undefined') {
    return state.scrollAudit;
  }
  const container = document.querySelector(
    '[data-audit-queue-list]'
  ) as HTMLDivElement | null;
  if (!container) {
    return state.scrollAudit;
  }

  const thumbsBefore =
    state.eagerThumbnailsQueued + state.onDemandThumbnailsQueued;
  state.scrollAudit = {
    status: 'running',
    avgFps: null,
    minFps: null,
    framesSampled: 0,
    maxDomRowsDuringScroll: document.querySelectorAll('[data-audit-queue-row]')
      .length,
    thumbsBeforeScroll: thumbsBefore,
    thumbsAfterScroll: thumbsBefore,
    completedAt: null,
  };
  notifyListeners();

  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  const waypoints = [0, maxScroll * 0.25, maxScroll * 0.5, maxScroll * 0.8, maxScroll, 0];
  const segmentDurationMs = 550;

  let prevTs = performance.now();
  let segmentIndex = 0;
  let segmentStart = prevTs;
  const frameFpsList: number[] = [];
  let maxDom = state.scrollAudit.maxDomRowsDuringScroll;

  await new Promise<void>((resolve) => {
    const step = (now: number) => {
      const dt = now - prevTs;
      prevTs = now;
      if (dt > 0 && frameFpsList.length > 0 || dt > 1) {
        const fps = Math.min(240, 1000 / Math.max(1, dt));
        frameFpsList.push(fps);
      }

      const elapsed = now - segmentStart;
      const t = Math.min(1, elapsed / segmentDurationMs);
      const from = waypoints[segmentIndex];
      const to = waypoints[segmentIndex + 1];
      container.scrollTop = from + (to - from) * t;

      const domRows = document.querySelectorAll('[data-audit-queue-row]').length;
      if (domRows > maxDom) maxDom = domRows;

      if (t >= 1) {
        segmentIndex++;
        segmentStart = now;
        if (segmentIndex >= waypoints.length - 1) {
          resolve();
          return;
        }
      }
      window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  });

  // Let any on-demand visible range effect settle one tick
  await new Promise((r) => window.setTimeout(r, 120));

  const avgFps =
    frameFpsList.length > 0
      ? Math.round(
          (frameFpsList.reduce((a, b) => a + b, 0) / frameFpsList.length) * 10
        ) / 10
      : null;
  const minFps =
    frameFpsList.length > 0
      ? Math.round(Math.min(...frameFpsList) * 10) / 10
      : null;

  state.scrollAudit = {
    status: 'completed',
    avgFps,
    minFps,
    framesSampled: frameFpsList.length,
    maxDomRowsDuringScroll: maxDom,
    thumbsBeforeScroll: thumbsBefore,
    thumbsAfterScroll:
      state.eagerThumbnailsQueued + state.onDemandThumbnailsQueued,
    completedAt: new Date().toISOString(),
  };
  sampleMemoryAndDom();
  notifyListeners();
  return { ...state.scrollAudit };
}

export function evaluateAuditKpis(snap: PerfAuditSnapshot): AuditKpiCheck[] {
  const hasLargeQueue = snap.queueItemsCount >= 500;
  const effectiveMaxDom = Math.max(
    snap.maxDomRowsObserved,
    snap.scrollAudit.maxDomRowsDuringScroll
  );
  return [
    {
      id: 'virtualization',
      label: 'Queue DOM Virtualization',
      valueText: `${effectiveMaxDom} rows max`,
      thresholdText: '<= 35 DOM rows',
      status:
        snap.queueItemsCount === 0
          ? 'pending'
          : effectiveMaxDom <= 35
            ? 'pass'
            : 'fail',
    },
    {
      id: 'eager-cap',
      label: 'Eager Thumbnail Cap (<=100)',
      valueText: `${snap.eagerThumbnailsQueued} eager / ${snap.onDemandThumbnailsQueued} on-demand`,
      thresholdText: '<= 100 eager upfront',
      status:
        snap.queueItemsCount === 0
          ? 'pending'
          : snap.eagerThumbnailsQueued <= 100 &&
              (!hasLargeQueue ||
                snap.scrollAudit.status !== 'completed' ||
                snap.onDemandThumbnailsQueued > 0)
            ? 'pass'
            : 'fail',
    },
    {
      id: 'sidecar-reconcile',
      label: 'Sidecar Index Reconciliation',
      valueText:
        snap.sidecarReconcileMs !== null
          ? `${snap.sidecarReconcileMs.toFixed(1)} ms`
          : 'Waiting',
      thresholdText: '< 300 ms',
      status:
        snap.sidecarReconcileMs === null
          ? 'pending'
          : snap.sidecarReconcileMs < 300
            ? 'pass'
            : 'fail',
    },
    {
      id: 'long-tasks',
      label: 'Main-Thread Long Tasks',
      valueText: `${snap.longTasksOver200ms} (>200ms), peak ${Math.round(snap.maxLongTaskMs)} ms`,
      thresholdText: 'max < 250 ms',
      status:
        snap.queueItemsCount === 0
          ? 'pending'
          : snap.maxLongTaskMs < 250
            ? 'pass'
            : 'fail',
    },
    {
      id: 'scroll-fps',
      label: 'Virtual Scroll FPS',
      valueText:
        snap.scrollAudit.avgFps !== null
          ? `${snap.scrollAudit.avgFps} avg (min ${snap.scrollAudit.minFps})`
          : 'Not run',
      thresholdText: '>= 50 FPS',
      status:
        snap.scrollAudit.avgFps === null
          ? 'pending'
          : snap.scrollAudit.avgFps >= 50
            ? 'pass'
            : 'fail',
    },
    {
      id: 'converted-guard',
      label: '_converted Folder Exclusion',
      valueText: `${snap.convertedTrapItemsDetected} leaked`,
      thresholdText: '0 leaked',
      status:
        snap.queueItemsCount === 0
          ? 'pending'
          : snap.convertedTrapItemsDetected === 0
            ? 'pass'
            : 'fail',
    },
  ];
}

export function buildExportableAuditReport(): PerfAuditSnapshot & {
  kpis: AuditKpiCheck[];
} {
  const snapshot = getPerfAuditSnapshot();
  return {
    ...snapshot,
    kpis: evaluateAuditKpis(snapshot),
  };
}
