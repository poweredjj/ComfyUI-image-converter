import React, { useState } from 'react';
import { Check, Copy, Download, X } from 'lucide-react';
import { formatBytes } from '../lib/fileScanner';
import type { ImageQueueItem } from '../types/converter';

interface MetadataModalProps {
  item: ImageQueueItem | null;
  onClose: () => void;
}

export const MetadataModal: React.FC<MetadataModalProps> = ({
  item,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<'workflow' | 'prompt' | 'extra'>(
    () => {
      if (!item) return 'workflow';
      if (item.metadata.hasWorkflow) return 'workflow';
      if (item.metadata.hasPrompt) return 'prompt';
      if (
        item.metadata.parameters ||
        Object.keys(item.metadata.extraTextChunks).length > 0
      ) {
        return 'extra';
      }
      return 'workflow';
    }
  );
  const [copied, setCopied] = useState(false);

  if (!item) return null;

  const { metadata } = item;

  const formatPrettyJson = (raw?: string) => {
    if (!raw) return 'Not present in this image.';
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  };

  const hasExtraChunks = Object.keys(metadata.extraTextChunks).length > 0;
  const hasExtraData = Boolean(metadata.parameters || hasExtraChunks);

  const hasActiveContent =
    activeTab === 'workflow'
      ? Boolean(metadata.workflowJson)
      : activeTab === 'prompt'
        ? Boolean(metadata.promptJson)
        : hasExtraData;

  const currentContent =
    activeTab === 'workflow'
      ? formatPrettyJson(metadata.workflowJson)
      : activeTab === 'prompt'
        ? formatPrettyJson(metadata.promptJson)
        : metadata.parameters && !hasExtraChunks
          ? metadata.parameters
          : metadata.parameters && hasExtraChunks
            ? `${metadata.parameters}\n\n--- Extra Metadata ---\n${JSON.stringify(
                metadata.extraTextChunks,
                null,
                2
              )}`
            : hasExtraChunks
              ? JSON.stringify(metadata.extraTextChunks, null, 2)
              : 'Not present in this image.';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(currentContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  };

  const handleDownloadJson = () => {
    if (!hasActiveContent) return;
    const baseName = item.name.replace(/\.[^/.]+$/, '') || item.name;
    const isPlainTextParams = activeTab === 'extra' && Boolean(metadata.parameters);
    const fileName = `${baseName}.${isPlainTextParams ? 'txt' : 'json'}`;
    const blob = new Blob([currentContent], {
      type: isPlainTextParams
        ? 'text/plain;charset=utf-8'
        : 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-6"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[82vh] bg-[#13161C] border border-[#2A303C] rounded-lg flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-[#262C36] flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0 flex-1">
            <h3 className="font-display text-sm font-semibold text-[#E6EAF0] truncate">
              Metadata Inspector · {item.name}
            </h3>
            <p className="text-xs text-[#8E97A4] font-mono mt-0.5">
              Source: {metadata.rawContainer} · {formatBytes(metadata.totalMetadataBytes)} payload
              {metadata.nodeCount !== undefined ? ` · ${metadata.nodeCount} nodes` : ''}
              {metadata.detectedModel ? ` · ${metadata.detectedModel}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-[#8E97A4] hover:text-[#E6EAF0] hover:bg-[#1E232C] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-2 border-b border-[#262C36] bg-[#101318] flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-1">
            {(
              [
                ['workflow', 'Workflow JSON', metadata.hasWorkflow],
                ['prompt', 'Prompt API JSON', metadata.hasPrompt],
                ['extra', 'A1111 / Parameters', hasExtraData],
              ] as const
            ).map(([key, label, present]) => (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  activeTab === key
                    ? 'bg-[#222834] text-[#E6EAF0]'
                    : 'text-[#8E97A4] hover:text-[#E6EAF0]'
                }`}
              >
                {label}
                {!present ? ' (empty)' : ''}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleDownloadJson}
              disabled={!hasActiveContent}
              className="px-2.5 py-1 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2A303C] rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download className="w-3.5 h-3.5" />
              Download
            </button>

            <button
              type="button"
              onClick={handleCopy}
              className="px-2.5 py-1 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2A303C] rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[#22C55E]" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  Copy
                </>
              )}
            </button>
          </div>
        </div>

        <pre className="flex-1 overflow-auto p-5 bg-[#0B0D11] text-xs font-mono text-[#CBD5E1] leading-relaxed">
          {currentContent}
        </pre>
      </div>
    </div>
  );
};
