import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileWarning,
  X,
} from 'lucide-react';
import { formatBytes } from '../lib/fileScanner';
import type { ReportListItem } from '../types/converter';

export interface ConversionSummaryStats {
  convertedCount: number;
  failedCount?: number;
  totalDurationSeconds: number;
  avgSecondsPerFile: number;
  totalSourceBytes: number;
  totalOutputBytes: number;
  savedPercent: number;
  savedBytes: number;
}

export interface NoticeReportState {
  variant: 'skipped' | 'verification-error' | 'success';
  title: string;
  subtitle: string;
  summary?: ConversionSummaryStats;
  items: ReportListItem[];
  footerText?: string;
}

interface ReportModalProps {
  report: NoticeReportState | null;
  onClose: () => void;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0.00 s';
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 60) return `${seconds.toFixed(2)} s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds - mins * 60;
  if (mins < 60) return `${mins}m ${secs.toFixed(1)}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m ${Math.round(secs)}s`;
}

export const ReportModal: React.FC<ReportModalProps> = ({ report, onClose }) => {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [report]);

  useEffect(() => {
    if (!report) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [report, onClose]);

  const clipboardText = useMemo(() => {
    if (!report) return '';
    const sections: string[] = [`${report.title}\n${report.subtitle}`];
    if (report.summary) {
      const s = report.summary;
      const savedSign = s.savedBytes >= 0 ? '-' : '+';
      sections.push(
        [
          `Converted files: ${s.convertedCount}${s.failedCount ? ` (${s.failedCount} failed)` : ''}`,
          `Conversion time: ${formatDuration(s.totalDurationSeconds)}`,
          `Average per file: ${formatDuration(s.avgSecondsPerFile)}`,
          `Source total: ${formatBytes(s.totalSourceBytes)}`,
          `Output total: ${formatBytes(s.totalOutputBytes)}`,
          `Space saved: ${savedSign}${Math.abs(s.savedPercent).toFixed(1)}% (${savedSign}${formatBytes(Math.abs(s.savedBytes))})`,
        ].join('\n')
      );
    }
    if (report.items.length > 0) {
      const lines = report.items.map((it, idx) => {
        const sizeStr = it.size !== undefined ? ` (${formatBytes(it.size)})` : '';
        const renameStr =
          it.renameFrom && it.renameTo
            ? `\n   Original: ${it.renameFrom}\n   Shortened backup (_converted/): ${it.renameTo}`
            : '';
        return `${idx + 1}. ${it.path}${sizeStr} — ${it.detail}${renameStr}`;
      });
      sections.push(lines.join('\n'));
    }
    return sections.join('\n\n');
  }, [report]);

  if (!report) return null;

  const isError = report.variant === 'verification-error';
  const isSuccess = report.variant === 'success';
  const AccentIcon = isSuccess
    ? CheckCircle2
    : isError
      ? AlertTriangle
      : FileWarning;
  const accentTextClass = isSuccess
    ? 'text-[#22C55E]'
    : isError
      ? 'text-[#EF4444]'
      : 'text-[#F59E0B]';
  const accentBgClass = isSuccess
    ? 'bg-[#22C55E]/15 border-[#22C55E]/40'
    : isError
      ? 'bg-[#EF4444]/15 border-[#EF4444]/40'
      : 'bg-[#F59E0B]/15 border-[#F59E0B]/40';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(clipboardText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = clipboardText;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      } catch {
        // ignore
      }
    }
  };

  const s = report.summary;
  const savedPositive = s ? s.savedBytes >= 0 : true;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-[1px] flex items-center justify-center p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="report-modal-title"
    >
      <div
        className="w-full max-w-2xl max-h-[82vh] bg-[#13161C] border border-[#2A303C] rounded-lg flex flex-col overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#262C36] flex items-start justify-between gap-4 shrink-0">
          <div className="flex items-start gap-3 min-w-0">
            <div
              className={`w-8 h-8 rounded-md border flex items-center justify-center shrink-0 mt-0.5 ${accentBgClass}`}
            >
              <AccentIcon className={`w-4 h-4 ${accentTextClass}`} />
            </div>
            <div className="min-w-0">
              <h3
                id="report-modal-title"
                className="font-display text-sm font-semibold text-[#E6EAF0]"
              >
                {report.title}
              </h3>
              <p className="text-xs text-[#8E97A4] mt-0.5 leading-snug">
                {report.subtitle}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E232C] transition-colors cursor-pointer shrink-0"
            title="Close"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Optional Conversion Summary Metrics */}
        {s && (
          <div className="px-5 py-4 border-b border-[#262C36] bg-[#0F1218] shrink-0">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
              <div className="rounded-md border border-[#232934] bg-[#13171F] px-3 py-2">
                <div className="text-[11px] text-[#8E97A4]">
                  Converted Files
                </div>
                <div className="text-sm font-mono font-semibold text-[#E6EAF0] tabular-nums mt-0.5">
                  {s.convertedCount}
                  {s.failedCount ? (
                    <span className="text-xs font-normal text-[#FCA5A5] ml-1.5">
                      ({s.failedCount} failed)
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="rounded-md border border-[#232934] bg-[#13171F] px-3 py-2">
                <div className="text-[11px] text-[#8E97A4]">
                  Conversion Time
                </div>
                <div className="text-sm font-mono font-semibold text-[#E6EAF0] tabular-nums mt-0.5">
                  {formatDuration(s.totalDurationSeconds)}
                </div>
              </div>

              <div className="rounded-md border border-[#232934] bg-[#13171F] px-3 py-2">
                <div className="text-[11px] text-[#8E97A4]">
                  Avg. Time / File
                </div>
                <div className="text-sm font-mono font-semibold text-[#93C5FD] tabular-nums mt-0.5">
                  {formatDuration(s.avgSecondsPerFile)}
                </div>
              </div>

              <div className="rounded-md border border-[#232934] bg-[#13171F] px-3 py-2">
                <div className="text-[11px] text-[#8E97A4]">
                  Source Size (Total)
                </div>
                <div className="text-sm font-mono font-semibold text-[#E6EAF0] tabular-nums mt-0.5">
                  {formatBytes(s.totalSourceBytes)}
                </div>
              </div>

              <div className="rounded-md border border-[#232934] bg-[#13171F] px-3 py-2">
                <div className="text-[11px] text-[#8E97A4]">
                  Output Size (Total)
                </div>
                <div className="text-sm font-mono font-semibold text-[#E6EAF0] tabular-nums mt-0.5">
                  {formatBytes(s.totalOutputBytes)}
                </div>
              </div>

              <div className="rounded-md border border-[#232934] bg-[#13171F] px-3 py-2">
                <div className="text-[11px] text-[#8E97A4]">
                  {savedPositive ? 'Space Saved' : 'Space Added'}
                </div>
                <div
                  className={`text-sm font-mono font-semibold tabular-nums mt-0.5 ${
                    savedPositive ? 'text-[#22C55E]' : 'text-[#F59E0B]'
                  }`}
                >
                  {savedPositive ? '' : '+'}
                  {Math.abs(s.savedPercent).toFixed(1)}%
                  <span className="text-[11px] font-normal text-[#8E97A4] ml-1.5">
                    ({savedPositive ? '-' : '+'}
                    {formatBytes(Math.abs(s.savedBytes))})
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Scrollable List (when errors or skipped files exist) */}
        {report.items.length > 0 && (
          <div className="flex-1 min-h-0 overflow-y-auto bg-[#0B0D11] divide-y divide-[#1B2029]">
            {report.items.map((item, idx) => (
              <div
                key={`${item.path}-${idx}`}
                className="px-5 py-2.5 flex items-start justify-between gap-4 hover:bg-[#11151D] transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-mono text-[#E6EAF0] break-all select-text">
                    {item.path}
                  </div>
                  <div
                    className={`text-[11px] mt-0.5 break-words select-text ${
                      isError ? 'text-[#FCA5A5]' : 'text-[#9CA3AF]'
                    }`}
                  >
                    {item.detail}
                  </div>
                  {item.renameFrom && item.renameTo && (
                    <div className="mt-1.5 rounded border border-[#252B36] bg-[#11151C] px-2.5 py-1.5 space-y-1 text-[11px] font-mono select-text">
                      <div className="flex items-start gap-2 min-w-0">
                        <span className="text-[#8E97A4] shrink-0 w-16">
                          Original
                        </span>
                        <span className="text-[#CBD5E1] break-all min-w-0">
                          {item.renameFrom}
                        </span>
                      </div>
                      <div className="flex items-start gap-2 min-w-0">
                        <span className="text-[#34D399] shrink-0 w-16">
                          Backup →
                        </span>
                        <span className="text-[#6EE7B7] break-all min-w-0">
                          {item.renameTo}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
                {item.size !== undefined && (
                  <span className="text-[11px] font-mono text-[#6B7482] shrink-0 pt-0.5">
                    {formatBytes(item.size)}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Footer Actions */}
        <div className="px-5 py-3 border-t border-[#262C36] bg-[#101318] flex items-center justify-between gap-3 shrink-0">
          <span className="text-xs font-mono text-[#8E97A4]">
            {report.footerText ??
              (report.items.length > 0
                ? `${report.items.length} ${report.items.length === 1 ? 'issue' : 'issues'} listed`
                : s
                  ? 'All operations verified cleanly'
                  : '')}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopy}
              className="px-3 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2F3746] rounded-md transition-colors inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[#22C55E]" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-[#4A9EFF]" />
                  {report.items.length > 0 ? 'Copy List' : 'Copy Summary'}
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 text-xs font-semibold text-[#0B0E14] bg-[#4A9EFF] hover:bg-[#3B8EEF] rounded-md transition-colors cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
