import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, FileWarning, X } from 'lucide-react';
import { formatBytes } from '../lib/fileScanner';
import type { ReportListItem } from '../types/converter';

export interface NoticeReportState {
  variant: 'skipped' | 'verification-error';
  title: string;
  subtitle: string;
  items: ReportListItem[];
}

interface ReportModalProps {
  report: NoticeReportState | null;
  onClose: () => void;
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
    const header = `${report.title}\n${report.subtitle}\n`;
    const lines = report.items.map((it, idx) => {
      const sizeStr = it.size !== undefined ? ` (${formatBytes(it.size)})` : '';
      return `${idx + 1}. ${it.path}${sizeStr} — ${it.detail}`;
    });
    return `${header}\n${lines.join('\n')}`;
  }, [report]);

  if (!report) return null;

  const isError = report.variant === 'verification-error';
  const AccentIcon = isError ? AlertTriangle : FileWarning;
  const accentTextClass = isError ? 'text-[#EF4444]' : 'text-[#F59E0B]';
  const accentBgClass = isError
    ? 'bg-[#EF4444]/15 border-[#EF4444]/40'
    : 'bg-[#F59E0B]/15 border-[#F59E0B]/40';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(clipboardText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback textarea copy in restricted environments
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

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-[1px] flex items-center justify-center p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="report-modal-title"
    >
      <div
        className="w-full max-w-2xl max-h-[80vh] bg-[#13161C] border border-[#2A303C] rounded-lg flex flex-col overflow-hidden shadow-2xl"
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

        {/* Scrollable List */}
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
              </div>
              {item.size !== undefined && (
                <span className="text-[11px] font-mono text-[#6B7482] shrink-0 pt-0.5">
                  {formatBytes(item.size)}
                </span>
              )}
            </div>
          ))}
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3 border-t border-[#262C36] bg-[#101318] flex items-center justify-between gap-3 shrink-0">
          <span className="text-xs font-mono text-[#8E97A4]">
            {report.items.length} {report.items.length === 1 ? 'file' : 'files'} listed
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
                  Copy List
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
