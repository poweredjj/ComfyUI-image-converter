import React, { useEffect } from 'react';
import {
  BookOpen,
  Cpu,
  ExternalLink,
  Github,
  Info,
  Scale,
  ShieldCheck,
  Workflow,
  X,
} from 'lucide-react';

interface CreditsModalProps {
  open: boolean;
  onClose: () => void;
}

const REPO_URL = 'https://github.com/poweredjj/ComfyUI-image-converter';
const LICENSE_URL =
  'https://github.com/poweredjj/ComfyUI-image-converter/blob/main/LICENSE';
const COMFYUI_URL = 'https://github.com/Comfy-Org/ComfyUI';
const COMFYUI_FRONTEND_URL = 'https://github.com/Comfy-Org/ComfyUI_frontend';

export const CreditsModal: React.FC<CreditsModalProps> = ({ open, onClose }) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-[1px] flex items-center justify-center p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="credits-modal-title"
    >
      <div
        className="w-full max-w-2xl max-h-[85vh] bg-[#13161C] border border-[#2A303C] rounded-lg flex flex-col overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#262C36] flex items-start justify-between gap-4 shrink-0">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-8 h-8 rounded-md border border-[#4A9EFF]/40 bg-[#4A9EFF]/15 flex items-center justify-center shrink-0 mt-0.5">
              <Info className="w-4 h-4 text-[#4A9EFF]" />
            </div>
            <div className="min-w-0">
              <h3
                id="credits-modal-title"
                className="font-display text-sm font-semibold text-[#E6EAF0]"
              >
                Credits, Source &amp; License
              </h3>
              <p className="text-xs text-[#8E97A4] mt-0.5 leading-snug">
                Open-source local image converter for ComfyUI &amp; Automatic1111 · GNU GPL-3.0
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

        {/* Scrollable Content */}
        <div className="flex-1 min-h-0 overflow-y-auto bg-[#0B0D11] p-5 space-y-4">
          {/* Source Repository & License */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="rounded-lg border border-[#242A33] bg-[#13161C] p-3.5 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#E6EAF0]">
                <Github className="w-4 h-4 text-[#4A9EFF] shrink-0" />
                <span>Source Repository</span>
              </div>
              <p className="text-[11px] text-[#8E97A4] leading-relaxed">
                Publicly available source code, issue tracker, and documentation on GitHub:
              </p>
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-mono text-[#4A9EFF] hover:text-[#93C5FD] break-all transition-colors"
              >
                <span>github.com/poweredjj/ComfyUI-image-converter</span>
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
            </div>

            <div className="rounded-lg border border-[#242A33] bg-[#13161C] p-3.5 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#E6EAF0]">
                <Scale className="w-4 h-4 text-[#22C55E] shrink-0" />
                <span>GNU GPL-3.0 License</span>
              </div>
              <p className="text-[11px] text-[#8E97A4] leading-relaxed">
                Free and open-source software under the{' '}
                <strong className="text-[#E6EAF0] font-medium">
                  GNU General Public License v3.0
                </strong>
                . Anyone may inspect, use, modify, and redistribute it under GPL-3.0 terms (without warranty).
              </p>
              <a
                href={LICENSE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-mono text-[#22C55E] hover:text-[#86EFAC] transition-colors"
              >
                <span>View LICENSE (GPL-3.0)</span>
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
            </div>
          </div>

          {/* ComfyUI Attribution & Mechanisms Used */}
          <div className="rounded-lg border border-[#242A33] bg-[#13161C] overflow-hidden">
            <div className="px-4 py-2.5 border-b border-[#222832] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Workflow className="w-4 h-4 text-[#4A9EFF]" />
                <span className="text-xs font-semibold text-[#E6EAF0]">
                  ComfyUI Compatibility &amp; Mechanisms Used
                </span>
              </div>
              <div className="flex items-center gap-3 text-[11px]">
                <a
                  href={COMFYUI_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[#4A9EFF] hover:text-[#93C5FD] transition-colors"
                >
                  <span>ComfyUI</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
                <a
                  href={COMFYUI_FRONTEND_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[#4A9EFF] hover:text-[#93C5FD] transition-colors"
                >
                  <span>ComfyUI_frontend</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
            <div className="p-4 space-y-2.5 text-xs text-[#8E97A4] leading-relaxed">
              <p>
                Metadata handling is modeled directly after{' '}
                <a
                  href={COMFYUI_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[#E6EAF0] underline decoration-[#4A9EFF]/50 hover:text-[#4A9EFF]"
                >
                  ComfyUI
                </a>{' '}
                and{' '}
                <a
                  href={COMFYUI_FRONTEND_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[#E6EAF0] underline decoration-[#4A9EFF]/50 hover:text-[#4A9EFF]"
                >
                  ComfyUI_frontend
                </a>{' '}
                parsers so converted images reload cleanly inside ComfyUI:
              </p>
              <ul className="space-y-1.5 text-[11px] list-disc pl-4 text-[#9CA3AF]">
                <li>
                  <strong className="text-[#E6EAF0]">PNG tEXt / iTXt Chunks:</strong>{' '}
                  Preserves native <span className="font-mono text-[#E6EAF0]">workflow</span>,{' '}
                  <span className="font-mono text-[#E6EAF0]">prompt</span>, and Automatic1111{' '}
                  <span className="font-mono text-[#E6EAF0]">parameters</span> chunks 1:1 alongside{' '}
                  <span className="font-mono text-[#E6EAF0]">tIME</span> and{' '}
                  <span className="font-mono text-[#E6EAF0]">pHYs</span>.
                </li>
                <li>
                  <strong className="text-[#E6EAF0]">AVIF ISOBMFF Exif Extraction &amp; Injection:</strong>{' '}
                  Writes <span className="font-mono text-[#E6EAF0]">Prompt:</span> (IFD0 0x010f) and{' '}
                  <span className="font-mono text-[#E6EAF0]">Workflow:</span> (IFD0 0x0110) matching ComfyUI&apos;s AVIF reader, plus A1111{' '}
                  <span className="font-mono text-[#E6EAF0]">parameters</span> in{' '}
                  <span className="font-mono text-[#E6EAF0]">UserComment</span> /{' '}
                  <span className="font-mono text-[#E6EAF0]">ImageDescription</span>.
                </li>
                <li>
                  <strong className="text-[#E6EAF0]">Automatic1111 → ComfyUI AVIF Bridge:</strong>{' '}
                  Mirrors ComfyUI&apos;s <span className="font-mono text-[#E6EAF0]">importA1111</span> workflow builder when saving A1111-only images as AVIF so dropping the output into ComfyUI reconstructs the node graph while keeping original parameters intact.
                </li>
                <li>
                  <strong className="text-[#E6EAF0]">Sidecar Enrichment &amp; 1:1 Verification:</strong>{' '}
                  Pairs companion <span className="font-mono text-[#E6EAF0]">.txt</span> /{' '}
                  <span className="font-mono text-[#E6EAF0]">.info</span> files and re-parses every encoded output to confirm metadata integrity.
                </li>
              </ul>
            </div>
          </div>

          {/* Usage & Privacy + Tech Stack */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="rounded-lg border border-[#242A33] bg-[#13161C] p-3.5 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#E6EAF0]">
                <ShieldCheck className="w-4 h-4 text-[#22C55E] shrink-0" />
                <span>Usage &amp; Local Privacy</span>
              </div>
              <p className="text-[11px] text-[#8E97A4] leading-relaxed">
                Drop images or folders, adjust AVIF/JPEG/PNG settings, compare side-by-side, and export a directory-preserving ZIP. All decoding, metadata inspection, and encoding execute locally in your browser — no files are ever uploaded. Temporary working cache auto-clears every 24 hours.
              </p>
            </div>

            <div className="rounded-lg border border-[#242A33] bg-[#13161C] p-3.5 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#E6EAF0]">
                <Cpu className="w-4 h-4 text-[#4A9EFF] shrink-0" />
                <span>Open-Source Engines Used</span>
              </div>
              <p className="text-[11px] text-[#8E97A4] leading-relaxed">
                Built with{' '}
                <span className="font-mono text-[#E6EAF0]">@jsquash/avif</span> (libaom),{' '}
                <span className="font-mono text-[#E6EAF0]">@jsquash/jpeg</span> (MozJPEG),{' '}
                <span className="font-mono text-[#E6EAF0]">upng-js</span>,{' '}
                <span className="font-mono text-[#E6EAF0]">pako</span>,{' '}
                <span className="font-mono text-[#E6EAF0]">jszip</span>, custom Web Worker STORE-ZIP streaming, WebGL2, and WebCodecs APIs.
              </p>
            </div>
          </div>

          {/* Quick How-To Note */}
          <div className="rounded-md border border-[#242A33] bg-[#0F1217] px-3.5 py-2.5 flex items-start gap-2.5 text-[11px] text-[#8E97A4] leading-relaxed">
            <BookOpen className="w-3.5 h-3.5 text-[#4A9EFF] shrink-0 mt-0.5" />
            <span>
              Note: ComfyUI currently reads workflows from dropped <strong className="text-[#E6EAF0]">PNG</strong> and <strong className="text-[#E6EAF0]">AVIF</strong> files (not JPEG). Choose AVIF or PNG when you plan to drop converted images back into ComfyUI.
            </span>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[#262C36] bg-[#101318] flex items-center justify-between gap-3 shrink-0">
          <span className="text-[11px] text-[#6B7482] font-mono">
            GPL-3.0 · Open Source
          </span>
          <div className="flex items-center gap-2">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="px-3 py-1.5 text-xs font-medium text-[#E6EAF0] bg-[#1A1E26] hover:bg-[#242A35] border border-[#2F3746] rounded-md transition-colors inline-flex items-center gap-1.5"
            >
              <Github className="w-3.5 h-3.5 text-[#4A9EFF]" />
              <span>GitHub</span>
            </a>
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
