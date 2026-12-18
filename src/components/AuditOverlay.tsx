import React, { useEffect, useState } from 'react';
import { Activity, CheckCircle2, Download, Play, RotateCcw, XCircle } from 'lucide-react';
import { formatBytes } from '../lib/fileScanner';
import {
  buildExportableAuditReport,
  evaluateAuditKpis,
  getPerfAuditSnapshot,
  resetPerfAuditMetrics,
  runAutomatedScrollAudit,
  subscribePerfAudit,
  type PerfAuditSnapshot,
} from '../lib/perfAudit';

export const AuditOverlay: React.FC = () => {
  const [snap, setSnap] = useState<PerfAuditSnapshot>(() =>
    getPerfAuditSnapshot()
  );
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    setSnap(getPerfAuditSnapshot());
    return subscribePerfAudit(() => {
      setSnap(getPerfAuditSnapshot());
    });
  }, []);

  const kpis = evaluateAuditKpis(snap);

  const handleExportJson = () => {
    const report = buildExportableAuditReport();
    const blob = new Blob([JSON.stringify(report, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `perf-audit-${snap.queueItemsCount}-items-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={() => setCollapsed(false)}
        className="fixed bottom-3 right-3 z-50 px-3 py-1.5 rounded-md bg-[#131822] border border-[#4A9EFF]/50 text-xs font-mono text-[#93C5FD] shadow-lg flex items-center gap-2 hover:bg-[#1B2432] cursor-pointer"
      >
        <Activity className="w-3.5 h-3.5 text-[#4A9EFF]" />
        Audit HUD ({snap.queueItemsCount})
      </button>
    );
  }

  return (
    <div className="fixed bottom-3 right-3 z-50 w-[410px] max-w-[calc(100vw-24px)] rounded-lg bg-[#0F1217]/95 backdrop-blur border border-[#2F3B4D] shadow-2xl text-[#E6EAF0] overflow-hidden">
      <div className="px-3 py-2 border-b border-[#242B36] bg-[#131822] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Activity className="w-4 h-4 text-[#4A9EFF] shrink-0" />
          <span className="text-xs font-semibold tracking-wide">
            Performance Audit (?audit=1)
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={resetPerfAuditMetrics}
            className="p-1 rounded text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E242E] cursor-pointer"
            title="Reset counters"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            className="px-1.5 py-0.5 text-[11px] font-mono text-[#8E97A4] hover:text-[#E6EAF0] rounded hover:bg-[#1E242E] cursor-pointer"
          >
            Hide
          </button>
        </div>
      </div>

      <div className="p-3 space-y-2.5 max-h-[65vh] overflow-y-auto text-[11px]">
        <div className="grid grid-cols-3 gap-1.5 font-mono">
          <div className="p-1.5 rounded bg-[#141923] border border-[#222936]">
            <div className="text-[#8E97A4]">Queue / DOM</div>
            <div className="text-[#E6EAF0] font-semibold tabular-nums">
              {snap.queueItemsCount} / {snap.domRowsCurrent}
            </div>
          </div>
          <div className="p-1.5 rounded bg-[#141923] border border-[#222936]">
            <div className="text-[#8E97A4]">Flushes</div>
            <div className="text-[#E6EAF0] font-semibold tabular-nums">
              {snap.stateFlushCount} ({snap.statePatchesApplied})
            </div>
          </div>
          <div className="p-1.5 rounded bg-[#141923] border border-[#222936]">
            <div className="text-[#8E97A4]">Peak Heap</div>
            <div className="text-[#93C5FD] font-semibold tabular-nums">
              {snap.peakHeapBytes !== null
                ? formatBytes(snap.peakHeapBytes)
                : 'N/A'}
            </div>
          </div>
        </div>

        {(snap.scanDurationMs !== null || snap.batchConvertDurationMs !== null) && (
          <div className="grid grid-cols-2 gap-1.5 font-mono">
            <div className="p-1.5 rounded bg-[#141923] border border-[#222936]">
              <div className="text-[#8E97A4]">Scan / Reconcile</div>
              <div className="text-[#E6EAF0] tabular-nums">
                {snap.scanDurationMs !== null ? `${snap.scanDurationMs}ms` : '—'}
                {' / '}
                {snap.sidecarReconcileMs !== null
                  ? `${snap.sidecarReconcileMs}ms`
                  : '—'}
              </div>
            </div>
            <div className="p-1.5 rounded bg-[#141923] border border-[#222936]">
              <div className="text-[#8E97A4]">
                Batch ({snap.batchMode.toUpperCase()})
              </div>
              <div className="text-[#E6EAF0] tabular-nums">
                {snap.batchConvertDurationMs !== null
                  ? `${snap.batchConvertDurationMs}ms`
                  : '—'}
                {snap.firstBatchOutputMs !== null
                  ? ` (1st ${snap.firstBatchOutputMs}ms)`
                  : ''}
              </div>
            </div>
          </div>
        )}

        <div className="space-y-1">
          {kpis.map((k) => (
            <div
              key={k.id}
              className="px-2 py-1.5 rounded bg-[#141923] border border-[#222936] flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {k.status === 'pass' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[#22C55E] shrink-0" />
                ) : k.status === 'fail' ? (
                  <XCircle className="w-3.5 h-3.5 text-[#EF4444] shrink-0" />
                ) : (
                  <span className="w-2 h-2 rounded-full bg-[#4A5260] mx-0.5 shrink-0" />
                )}
                <span className="text-[#C8D0DC] truncate">{k.label}</span>
              </div>
              <div className="text-right font-mono shrink-0">
                <span
                  className={
                    k.status === 'pass'
                      ? 'text-[#22C55E]'
                      : k.status === 'fail'
                        ? 'text-[#EF4444]'
                        : 'text-[#8E97A4]'
                  }
                >
                  {k.valueText}
                </span>
              </div>
            </div>
          ))}
        </div>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            disabled={
              snap.queueItemsCount === 0 || snap.scrollAudit.status === 'running'
            }
            onClick={() => void runAutomatedScrollAudit()}
            className="flex-1 py-1.5 px-2.5 rounded bg-[#4A9EFF] hover:bg-[#3B8EEF] disabled:bg-[#232A36] disabled:text-[#6B7482] text-[#0B0E14] font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
          >
            <Play className="w-3 h-3 fill-current" />
            {snap.scrollAudit.status === 'running'
              ? 'Scrolling Queue...'
              : 'Run Scroll & Thumbs Audit'}
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            className="py-1.5 px-2.5 rounded bg-[#1B2432] hover:bg-[#253144] border border-[#2F3B4D] text-[#E6EAF0] font-medium flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-[#4A9EFF]" />
            Export JSON
          </button>
        </div>
      </div>
    </div>
  );
};
