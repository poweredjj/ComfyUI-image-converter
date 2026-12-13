import { inflate } from 'pako';
import type {
  ComfyMetadata,
  ImageTimestamps,
  PngTimeStamp,
  SourceFormat,
  TargetFormat,
} from '../types/converter';

const textDecoderUtf8 = new TextDecoder('utf-8', { fatal: false });
const textDecoderLatin1 = new TextDecoder('latin1');
const textEncoderUtf8 = new TextEncoder();

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Precompute CRC32 table for PNG chunks
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, initial = 0xffffffff): number {
  let c = initial >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeUint32BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function readUint16BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 8) | buf[offset + 1]) >>> 0;
}

function writeUint16BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 8) & 0xff;
  buf[offset + 1] = val & 0xff;
}

function readUintBE(buf: Uint8Array, offset: number, size: number): number {
  let val = 0;
  for (let i = 0; i < size; i++) {
    val = val * 256 + buf[offset + i];
  }
  return val;
}

function writeUintBE(buf: Uint8Array, offset: number, size: number, val: number): void {
  let v = Math.floor(val);
  for (let i = size - 1; i >= 0; i--) {
    buf[offset + i] = v & 0xff;
    v = Math.floor(v / 256);
  }
}

function readAscii(buf: Uint8Array, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length; i++) {
    s += String.fromCharCode(buf[offset + i]);
  }
  return s;
}

function writeAscii(buf: Uint8Array, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    buf[offset + i] = str.charCodeAt(i) & 0xff;
  }
}

function isPureAscii(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

export function detectSourceFormat(bytes: Uint8Array, filename?: string): SourceFormat {
  if (bytes.length >= 8) {
    let isPng = true;
    for (let i = 0; i < 8; i++) {
      if (bytes[i] !== PNG_SIGNATURE[i]) {
        isPng = false;
        break;
      }
    }
    if (isPng) return 'png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (
    bytes.length >= 12 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WEBP'
  ) {
    return 'webp';
  }
  if (bytes.length >= 12 && readAscii(bytes, 4, 4) === 'ftyp') {
    const brand = readAscii(bytes, 8, 4);
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') {
      return 'avif';
    }
  }
  const lower = (filename || '').toLowerCase();
  if (lower.endsWith('.png')) return 'png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'jpeg';
  if (lower.endsWith('.webp')) return 'webp';
  if (lower.endsWith('.avif')) return 'avif';
  return 'unknown';
}

export function extractImageDimensionsFromBytes(
  bytes: Uint8Array,
  formatHint?: SourceFormat
): { width: number; height: number } | null {
  const format =
    formatHint && formatHint !== 'unknown'
      ? formatHint
      : detectSourceFormat(bytes);

  if (format === 'png') {
    // Signature (8) + IHDR len (4) + "IHDR" (4) + width (4) + height (4)
    if (bytes.length >= 24 && readAscii(bytes, 12, 4) === 'IHDR') {
      const width = readUint32BE(bytes, 16);
      const height = readUint32BE(bytes, 20);
      if (width > 0 && height > 0) return { width, height };
    }
    return null;
  }

  if (format === 'jpeg') {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset + 1 < bytes.length && bytes[offset + 1] === 0xff) {
        offset++;
      }
      if (offset + 1 >= bytes.length) break;
      const marker = bytes[offset + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (offset + 4 > bytes.length) break;
      const segLen = readUint16BE(bytes, offset + 2);
      if (segLen < 2 || offset + 2 + segLen > bytes.length) break;

      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && offset + 9 <= bytes.length) {
        const height = readUint16BE(bytes, offset + 5);
        const width = readUint16BE(bytes, offset + 7);
        if (width > 0 && height > 0) return { width, height };
      }
      offset += 2 + segLen;
    }
    return null;
  }

  if (format === 'webp') {
    if (
      bytes.length < 30 ||
      readAscii(bytes, 0, 4) !== 'RIFF' ||
      readAscii(bytes, 8, 4) !== 'WEBP'
    ) {
      return null;
    }
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const fourCC = readAscii(bytes, offset, 4);
      const size =
        (bytes[offset + 4] |
          (bytes[offset + 5] << 8) |
          (bytes[offset + 6] << 16) |
          (bytes[offset + 7] << 24)) >>>
        0;
      const dataStart = offset + 8;
      if (dataStart + size > bytes.length) break;

      if (fourCC === 'VP8X' && size >= 10) {
        const w =
          1 +
          (bytes[dataStart + 4] |
            (bytes[dataStart + 5] << 8) |
            (bytes[dataStart + 6] << 16));
        const h =
          1 +
          (bytes[dataStart + 7] |
            (bytes[dataStart + 8] << 8) |
            (bytes[dataStart + 9] << 16));
        if (w > 0 && h > 0) return { width: w, height: h };
      } else if (fourCC === 'VP8 ' && size >= 10) {
        if (
          bytes[dataStart + 3] === 0x9d &&
          bytes[dataStart + 4] === 0x01 &&
          bytes[dataStart + 5] === 0x2a
        ) {
          const w = (bytes[dataStart + 6] | (bytes[dataStart + 7] << 8)) & 0x3fff;
          const h = (bytes[dataStart + 8] | (bytes[dataStart + 9] << 8)) & 0x3fff;
          if (w > 0 && h > 0) return { width: w, height: h };
        }
      } else if (fourCC === 'VP8L' && size >= 5 && bytes[dataStart] === 0x2f) {
        const bits =
          (bytes[dataStart + 1] |
            (bytes[dataStart + 2] << 8) |
            (bytes[dataStart + 3] << 16) |
            (bytes[dataStart + 4] << 24)) >>>
          0;
        const w = (bits & 0x3fff) + 1;
        const h = ((bits >>> 14) & 0x3fff) + 1;
        if (w > 0 && h > 0) return { width: w, height: h };
      }
      offset = dataStart + size + (size % 2);
    }
    return null;
  }

  if (format === 'avif') {
    const topBoxes = parseIsoBoxes(bytes, 0, bytes.length);
    const metaBox = topBoxes.find((b) => b.type === 'meta');
    if (!metaBox) return null;
    const subBoxes = parseIsoBoxes(
      bytes,
      metaBox.start + metaBox.headerSize + 4,
      metaBox.end
    );
    const iprpBox = subBoxes.find((b) => b.type === 'iprp');
    if (!iprpBox) return null;
    const iprpSub = parseIsoBoxes(
      bytes,
      iprpBox.start + iprpBox.headerSize,
      iprpBox.end
    );
    const ipcoBox = iprpSub.find((b) => b.type === 'ipco');
    if (!ipcoBox) return null;
    const ipcoSub = parseIsoBoxes(
      bytes,
      ipcoBox.start + ipcoBox.headerSize,
      ipcoBox.end
    );
    const ispeBox = ipcoSub.find((b) => b.type === 'ispe');
    if (ispeBox && ispeBox.size >= ispeBox.headerSize + 12) {
      const p = ispeBox.start + ispeBox.headerSize;
      const width = readUint32BE(bytes, p + 4);
      const height = readUint32BE(bytes, p + 8);
      if (width > 0 && height > 0) return { width, height };
    }
    return null;
  }

  return null;
}

function summarizeWorkflowStats(workflowJson?: string, promptJson?: string): {
  nodeCount?: number;
  detectedModel?: string;
} {
  let nodeCount: number | undefined;
  let detectedModel: string | undefined;

  if (workflowJson) {
    try {
      const wf = JSON.parse(workflowJson);
      if (Array.isArray(wf?.nodes)) {
        nodeCount = wf.nodes.length;
        for (const node of wf.nodes) {
          const type = String(node?.type || '');
          if (
            (type.includes('CheckpointLoader') ||
              type.includes('UNETLoader') ||
              type.includes('Loader')) &&
            Array.isArray(node?.widgets_values) &&
            typeof node.widgets_values[0] === 'string'
          ) {
            detectedModel = node.widgets_values[0];
            break;
          }
        }
      }
    } catch {
      // ignore invalid JSON during summary
    }
  }

  if (promptJson) {
    try {
      const pr = JSON.parse(promptJson);
      if (pr && typeof pr === 'object') {
        const keys = Object.keys(pr);
        if (nodeCount === undefined) {
          nodeCount = keys.length;
        }
        if (!detectedModel) {
          for (const key of keys) {
            const node = pr[key];
            const ckpt =
              node?.inputs?.ckpt_name ||
              node?.inputs?.unet_name ||
              node?.inputs?.model_name;
            if (typeof ckpt === 'string' && ckpt.length > 0) {
              detectedModel = ckpt;
              break;
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return { nodeCount, detectedModel };
}

export function formatExifDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function dateToPngTime(ms: number): PngTimeStamp {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

function pngTimeToExifDateTime(t: PngTimeStamp): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const ms = Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  const d = new Date(ms);
  return `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function exifDateTimeToPngTime(dt: string): PngTimeStamp | undefined {
  const m = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(dt.trim());
  if (!m) return undefined;
  const d = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
  return dateToPngTime(d.getTime());
}

export function resolveCanonicalTimestamps(ts?: ImageTimestamps): {
  exifDateTime?: string;
  exifDateTimeOriginal?: string;
  exifDateTimeDigitized?: string;
  pngTime?: PngTimeStamp;
} {
  if (!ts) return {};
  const fallbackDt =
    ts.exifDateTime ||
    ts.exifDateTimeOriginal ||
    (ts.pngTime ? pngTimeToExifDateTime(ts.pngTime) : undefined) ||
    (ts.lastModified ? formatExifDateTime(ts.lastModified) : undefined);

  const exifDateTime = ts.exifDateTime || fallbackDt;
  const exifDateTimeOriginal = ts.exifDateTimeOriginal || exifDateTime;
  const exifDateTimeDigitized = ts.exifDateTimeDigitized || exifDateTimeOriginal;

  const pngTime =
    ts.pngTime ||
    (ts.lastModified ? dateToPngTime(ts.lastModified) : undefined) ||
    (exifDateTimeOriginal ? exifDateTimeToPngTime(exifDateTimeOriginal) : undefined);

  return {
    exifDateTime,
    exifDateTimeOriginal,
    exifDateTimeDigitized,
    pngTime,
  };
}

function finalizeMetadata(partial: {
  workflowJson?: string;
  promptJson?: string;
  parameters?: string;
  extraTextChunks: Record<string, string>;
  timestamps?: ImageTimestamps;
  rawContainer: string;
}): ComfyMetadata {
  const { nodeCount, detectedModel } = summarizeWorkflowStats(
    partial.workflowJson,
    partial.promptJson
  );
  let totalBytes = 0;
  if (partial.workflowJson) totalBytes += textEncoderUtf8.encode(partial.workflowJson).length;
  if (partial.promptJson) totalBytes += textEncoderUtf8.encode(partial.promptJson).length;
  if (partial.parameters) totalBytes += textEncoderUtf8.encode(partial.parameters).length;
  for (const [k, v] of Object.entries(partial.extraTextChunks)) {
    totalBytes += textEncoderUtf8.encode(k).length + textEncoderUtf8.encode(v).length;
  }

  return {
    workflowJson: partial.workflowJson,
    promptJson: partial.promptJson,
    parameters: partial.parameters,
    extraTextChunks: partial.extraTextChunks,
    timestamps: partial.timestamps,
    hasWorkflow: Boolean(partial.workflowJson && partial.workflowJson.trim().length > 0),
    hasPrompt: Boolean(partial.promptJson && partial.promptJson.trim().length > 0),
    rawContainer: partial.rawContainer,
    nodeCount,
    detectedModel,
    totalMetadataBytes: totalBytes,
  };
}

function classifyTextPayload(
  rawText: string,
  target: {
    workflowJson?: string;
    promptJson?: string;
    parameters?: string;
  },
  preserveWhitespace = false
): 'workflow' | 'prompt' | 'parameters' | 'none' {
  const withoutNuls = rawText.replace(/\0+$/, '');
  const trimmed = withoutNuls.trim();
  if (!trimmed) return 'none';

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('workflow:')) {
    const body = trimmed.slice('workflow:'.length).trim();
    if (body && !target.workflowJson) target.workflowJson = body;
    return 'workflow';
  }
  if (lower.startsWith('prompt:')) {
    const body = trimmed.slice('prompt:'.length).trim();
    if (body && !target.promptJson) target.promptJson = body;
    return 'prompt';
  }
  if (lower.startsWith('parameters:')) {
    const bodyRaw = withoutNuls.replace(/^\s*parameters:\s*/i, '');
    const body = preserveWhitespace ? bodyRaw : bodyRaw.trim();
    if (body.trim() && !target.parameters) target.parameters = body;
    return 'parameters';
  }

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        let matched = false;
        if (parsed.workflow && !target.workflowJson) {
          target.workflowJson =
            typeof parsed.workflow === 'string'
              ? parsed.workflow
              : JSON.stringify(parsed.workflow);
          matched = true;
        }
        if (parsed.prompt && !target.promptJson) {
          target.promptJson =
            typeof parsed.prompt === 'string'
              ? parsed.prompt
              : JSON.stringify(parsed.prompt);
          matched = true;
        }
        if (Array.isArray(parsed.nodes) && !target.workflowJson) {
          target.workflowJson = trimmed;
          return 'workflow';
        }
        const firstVal = Object.values(parsed)[0] as Record<string, unknown> | undefined;
        if (
          firstVal &&
          typeof firstVal === 'object' &&
          'class_type' in firstVal &&
          !target.promptJson
        ) {
          target.promptJson = trimmed;
          return 'prompt';
        }
        if (matched) return 'workflow';
      }
    } catch {
      // not JSON
    }
  }

  if (trimmed.includes('Steps:') || trimmed.includes('Sampler:')) {
    if (!target.parameters) {
      target.parameters = preserveWhitespace ? withoutNuls : trimmed;
    }
    return 'parameters';
  }

  return 'none';
}

function encodeUtf16BE(str: string): Uint8Array {
  const out = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out[i * 2] = (code >>> 8) & 0xff;
    out[i * 2 + 1] = code & 0xff;
  }
  return out;
}

function decodeUtf16(bytes: Uint8Array, tiffLittleEndian: boolean): string {
  if (bytes.length < 2) return '';
  let start = 0;
  let le = tiffLittleEndian;

  // Respect explicit UTF-16 BOM if present
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    le = false;
    start = 2;
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    le = true;
    start = 2;
  } else {
    // Auto-detect UTF-16BE vs UTF-16LE (older A1111 files may write UTF-16BE inside II TIFF)
    let evenZeros = 0;
    let oddZeros = 0;
    const probeLen = Math.min(bytes.length - 1, 4096);
    for (let i = 0; i + 1 < probeLen; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] !== 0) evenZeros++;
      if (bytes[i + 1] === 0 && bytes[i] !== 0) oddZeros++;
    }
    if (evenZeros > oddZeros * 2 && evenZeros >= 2) le = false;
    else if (oddZeros > evenZeros * 2 && oddZeros >= 2) le = true;
  }

  const out: string[] = [];
  const chunk: number[] = [];
  for (let i = start; i + 1 < bytes.length; i += 2) {
    const u = le ? bytes[i] | (bytes[i + 1] << 8) : (bytes[i] << 8) | bytes[i + 1];
    if (u === 0) break;
    chunk.push(u);
    if (chunk.length >= 4096) {
      out.push(String.fromCharCode(...chunk));
      chunk.length = 0;
    }
  }
  if (chunk.length > 0) {
    out.push(String.fromCharCode(...chunk));
  }
  return out.join('');
}

// Parse TIFF / EXIF binary block (with or without leading "Exif\0\0")
export function parseExifBlock(rawBytes: Uint8Array): {
  workflowJson?: string;
  promptJson?: string;
  parameters?: string;
  extraTextChunks: Record<string, string>;
  timestamps: ImageTimestamps;
} {
  const result: {
    workflowJson?: string;
    promptJson?: string;
    parameters?: string;
    extraTextChunks: Record<string, string>;
    timestamps: ImageTimestamps;
  } = { extraTextChunks: {}, timestamps: {} };
  if (rawBytes.length < 8) return result;

  let offset = 0;
  // Check for "Exif\0\0"
  if (
    rawBytes.length >= 14 &&
    rawBytes[0] === 0x45 &&
    rawBytes[1] === 0x78 &&
    rawBytes[2] === 0x69 &&
    rawBytes[3] === 0x66 &&
    rawBytes[4] === 0x00 &&
    rawBytes[5] === 0x00
  ) {
    offset = 6;
  }

  const tiff = rawBytes.subarray(offset);
  if (tiff.length < 8) return result;

  const endianMarker = readAscii(tiff, 0, 2);
  if (endianMarker !== 'II' && endianMarker !== 'MM') return result;
  const le = endianMarker === 'II';

  const u16 = (pos: number): number =>
    pos + 2 > tiff.length
      ? 0
      : le
        ? tiff[pos] | (tiff[pos + 1] << 8)
        : (tiff[pos] << 8) | tiff[pos + 1];

  const u32 = (pos: number): number =>
    pos + 4 > tiff.length
      ? 0
      : le
        ? (tiff[pos] |
            (tiff[pos + 1] << 8) |
            (tiff[pos + 2] << 16) |
            (tiff[pos + 3] << 24)) >>>
          0
        : ((tiff[pos] << 24) |
            (tiff[pos + 1] << 16) |
            (tiff[pos + 2] << 8) |
            tiff[pos + 3]) >>>
          0;

  if (u16(2) !== 42) return result;
  const firstIfdOffset = u32(4);

  const visited = new Set<number>();
  let userCommentParameters: string | undefined;
  let imageDescriptionFallback: string | undefined;
  let xpCommentFallback: string | undefined;

  const parseExtraPayload = (rawText: string): boolean => {
    const trimmedExtra = rawText.replace(/\0+$/, '').trim();
    if (!trimmedExtra.startsWith('ComfyExtra:')) return false;
    try {
      const parsedExtra = JSON.parse(trimmedExtra.slice('ComfyExtra:'.length));
      if (parsedExtra && typeof parsedExtra === 'object') {
        for (const [k, v] of Object.entries(parsedExtra)) {
          if (typeof v === 'string') {
            result.extraTextChunks[k] = v;
          }
        }
      }
    } catch {
      // ignore malformed extra json
    }
    return true;
  };

  const readIfd = (ifdOffset: number, depth: number) => {
    if (depth > 4 || ifdOffset <= 0 || ifdOffset + 2 > tiff.length || visited.has(ifdOffset)) {
      return;
    }
    visited.add(ifdOffset);

    const rawEntryCount = u16(ifdOffset);
    const maxPossibleEntries = Math.floor((tiff.length - ifdOffset - 2) / 12);
    const entryCount = Math.min(rawEntryCount, Math.max(0, maxPossibleEntries), 4096);
    for (let i = 0; i < entryCount; i++) {
      const entryPos = ifdOffset + 2 + i * 12;
      if (entryPos + 12 > tiff.length) break;

      const tag = u16(entryPos);
      const type = u16(entryPos + 2);
      const count = u32(entryPos + 4);
      const valueOrOffset = entryPos + 8;

      const typeSizes: Record<number, number> = {
        1: 1, // BYTE
        2: 1, // ASCII
        3: 2, // SHORT
        4: 4, // LONG
        5: 8, // RATIONAL
        7: 1, // UNDEFINED
      };
      const elemSize = typeSizes[type] ?? 1;
      const byteLength = count * elemSize;

      // ExifIFD pointer (0x8769)
      if (tag === 0x8769 && (type === 4 || type === 3)) {
        const subOffset = type === 3 ? u16(valueOrOffset) : u32(valueOrOffset);
        readIfd(subOffset, depth + 1);
        continue;
      }

      const isTextTag =
        tag === 0x010f ||
        tag === 0x0110 ||
        tag === 0x010e ||
        tag === 0x927c ||
        tag === 0x9286 ||
        tag === 0x9c9c;
      const isDateTag =
        tag === 0x0132 ||
        tag === 0x9003 ||
        tag === 0x9004;

      if (!isTextTag && !isDateTag) {
        continue;
      }

      if (byteLength === 0) continue;
      const dataStart = byteLength <= 4 ? valueOrOffset : u32(valueOrOffset);
      if (dataStart + byteLength > tiff.length) continue;

      const slice = tiff.subarray(dataStart, dataStart + byteLength);
      let decoded = '';

      if (tag === 0x9286 && slice.length >= 8) {
        const prefix = readAscii(slice, 0, 8);
        const body = slice.subarray(8);
        if (prefix.startsWith('UNICODE')) {
          decoded = decodeUtf16(body, le);
        } else if (prefix.startsWith('ASCII')) {
          decoded = textDecoderUtf8.decode(body);
        } else {
          decoded = textDecoderUtf8.decode(slice);
        }
      } else if (tag === 0x9c9c) {
        // Windows XPComment is always UTF-16LE
        decoded = decodeUtf16(slice, true);
      } else {
        decoded = textDecoderUtf8.decode(slice);
      }

      if (isDateTag) {
        const cleanedDate = decoded.replace(/\0+$/, '').trim();
        if (cleanedDate) {
          if (tag === 0x0132 && !result.timestamps.exifDateTime) {
            result.timestamps.exifDateTime = cleanedDate;
          } else if (tag === 0x9003 && !result.timestamps.exifDateTimeOriginal) {
            result.timestamps.exifDateTimeOriginal = cleanedDate;
          } else if (tag === 0x9004 && !result.timestamps.exifDateTimeDigitized) {
            result.timestamps.exifDateTimeDigitized = cleanedDate;
          }
        }
        continue;
      }

      if (tag === 0x927c) {
        parseExtraPayload(decoded);
        continue;
      }

      if (tag === 0x9286) {
        if (parseExtraPayload(decoded)) {
          continue;
        }
        const withoutNuls = decoded.replace(/\0+$/, '');
        const kind = classifyTextPayload(withoutNuls, result, true);
        if (kind === 'parameters') {
          userCommentParameters = withoutNuls.replace(/^\s*parameters:\s*/i, '');
          result.parameters = userCommentParameters;
        } else if (kind === 'none' && withoutNuls.trim().length > 0 && !userCommentParameters) {
          // Preserve prompt-only or sidecar A1111 UserComment text verbatim
          userCommentParameters = withoutNuls;
        }
        continue;
      }

      if (tag === 0x9c9c) {
        const withoutNuls = decoded.replace(/\0+$/, '');
        const kind = classifyTextPayload(withoutNuls, result, true);
        if (kind === 'none' && withoutNuls.trim().length > 0 && !xpCommentFallback) {
          xpCommentFallback = withoutNuls;
        }
        continue;
      }

      if (tag === 0x010e) {
        const withoutNuls = decoded.replace(/\0+$/, '');
        const kind = classifyTextPayload(withoutNuls, result, true);
        if (kind === 'none' && withoutNuls.trim().length > 0 && !imageDescriptionFallback) {
          imageDescriptionFallback = withoutNuls;
        }
        continue;
      }

      classifyTextPayload(decoded, result);
    }

    const nextIfdPos = ifdOffset + 2 + entryCount * 12;
    if (nextIfdPos + 4 <= tiff.length) {
      const nextIfd = u32(nextIfdPos);
      if (nextIfd > 0) readIfd(nextIfd, depth + 1);
    }
  };

  readIfd(firstIfdOffset, 0);

  // Prefer A1111 UserComment (0x9286) over generic ImageDescription/XPComment fallbacks
  if (userCommentParameters !== undefined) {
    result.parameters = userCommentParameters;
  } else if (!result.parameters) {
    if (imageDescriptionFallback !== undefined) {
      result.parameters = imageDescriptionFallback;
    } else if (xpCommentFallback !== undefined) {
      result.parameters = xpCommentFallback;
    }
  }

  return result;
}

interface TiffEntry {
  tag: number;
  type: number;
  payload: Uint8Array;
  inlineLong?: number;
}

function serializeTiffWithIfds(
  ifd0Raw: TiffEntry[],
  exifRaw: TiffEntry[]
): Uint8Array {
  const ifd0Entries = [...ifd0Raw];
  const exifEntries = [...exifRaw].sort((a, b) => a.tag - b.tag);

  const hasExifIfd = exifEntries.length > 0;
  const ifd0Count = ifd0Entries.length + (hasExifIfd ? 1 : 0);
  const ifd0Size = 2 + ifd0Count * 12 + 4;
  const exifIfdOffset = 8 + ifd0Size;
  const exifIfdSize = hasExifIfd ? 2 + exifEntries.length * 12 + 4 : 0;

  if (hasExifIfd) {
    ifd0Entries.push({
      tag: 0x8769,
      type: 4,
      payload: new Uint8Array(4),
      inlineLong: exifIfdOffset,
    });
  }
  ifd0Entries.sort((a, b) => a.tag - b.tag);

  let dataCursor = 8 + ifd0Size + exifIfdSize;
  let totalDataSize = 0;
  for (const e of [...ifd0Entries, ...exifEntries]) {
    if (e.inlineLong === undefined && e.payload.length > 4) {
      totalDataSize += e.payload.length + (e.payload.length % 2);
    }
  }

  const out = new Uint8Array(dataCursor + totalDataSize);
  // Big-Endian Motorola header ("MM" + 42 + offset 8) matches piexif / A1111 so
  // ExifIFD.UserComment "UNICODE\0" + UTF-16BE is unambiguous in every EXIF reader.
  out[0] = 0x4d;
  out[1] = 0x4d;
  writeUint16BE(out, 2, 42);
  writeUint32BE(out, 4, 8);

  const writeIfdBlock = (ifdStart: number, entries: TiffEntry[]) => {
    writeUint16BE(out, ifdStart, entries.length);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const pos = ifdStart + 2 + i * 12;
      const count = e.inlineLong !== undefined ? 1 : e.payload.length;

      writeUint16BE(out, pos, e.tag);
      writeUint16BE(out, pos + 2, e.type);
      writeUint32BE(out, pos + 4, count);

      if (e.inlineLong !== undefined) {
        writeUint32BE(out, pos + 8, e.inlineLong >>> 0);
      } else if (count <= 4) {
        out.set(e.payload, pos + 8);
      } else {
        writeUint32BE(out, pos + 8, dataCursor);
        out.set(e.payload, dataCursor);
        dataCursor += count + (count % 2);
      }
    }
  };

  writeIfdBlock(8, ifd0Entries);
  if (hasExifIfd) {
    writeIfdBlock(exifIfdOffset, exifEntries);
  }
  return out;
}

export function buildDatesOnlyTiffBytes(timestamps?: ImageTimestamps): Uint8Array | null {
  const canonical = resolveCanonicalTimestamps(timestamps);
  if (!canonical.exifDateTime && !canonical.exifDateTimeOriginal && !canonical.exifDateTimeDigitized) {
    return null;
  }
  const ifd0: TiffEntry[] = [];
  const exif: TiffEntry[] = [];
  if (canonical.exifDateTime) {
    ifd0.push({
      tag: 0x0132,
      type: 2,
      payload: textEncoderUtf8.encode(canonical.exifDateTime + '\0'),
    });
  }
  if (canonical.exifDateTimeOriginal) {
    exif.push({
      tag: 0x9003,
      type: 2,
      payload: textEncoderUtf8.encode(canonical.exifDateTimeOriginal + '\0'),
    });
  }
  if (canonical.exifDateTimeDigitized) {
    exif.push({
      tag: 0x9004,
      type: 2,
      payload: textEncoderUtf8.encode(canonical.exifDateTimeDigitized + '\0'),
    });
  }
  return serializeTiffWithIfds(ifd0, exif);
}

export interface BuildTiffOptions {
  includeExtraChunks?: boolean;
  includeImageDescription?: boolean;
  userCommentEncoding?: 'unicode' | 'ascii';
  includeA1111WorkflowBridge?: boolean;
}

interface A1111LoraSpec {
  name: string;
  modelWeight: number;
  clipWeight: number;
}

function extractA1111Loras(text: string): { cleanText: string; loras: A1111LoraSpec[] } {
  const loras: A1111LoraSpec[] = [];
  const cleanText = text.replace(/<lora:([^:>]+):([^>]+)>/gi, (_m, rawName: string, rawWeights: string) => {
    const parts = rawWeights.split(':');
    const modelWeight = parseFloat(parts[0]);
    const clipWeight = parts.length > 1 ? parseFloat(parts[1]) : modelWeight;
    if (Number.isFinite(modelWeight)) {
      loras.push({
        name: rawName.trim(),
        modelWeight,
        clipWeight: Number.isFinite(clipWeight) ? clipWeight : modelWeight,
      });
    }
    return '';
  });
  return { cleanText, loras };
}

function parseA1111KeyValues(trailer: string): Record<string, string> {
  const opts: Record<string, string> = {};
  let current = '';
  let inQuotes = false;
  let braceDepth = 0;
  let bracketDepth = 0;

  const pushEntry = (segment: string) => {
    const trimmed = segment.trim();
    if (!trimmed) return;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) return;
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    let val = trimmed.slice(colon + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    if (key) opts[key] = val;
  };

  for (let i = 0; i < trailer.length; i++) {
    const ch = trailer[i];
    if (ch === '"' && trailer[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      else if ((ch === ',' || ch === '\n' || ch === '\r') && braceDepth === 0 && bracketDepth === 0) {
        pushEntry(current);
        current = '';
        continue;
      }
    }
    current += ch;
  }
  pushEntry(current);
  return opts;
}

function mapA1111SamplerToComfy(
  samplerRaw?: string,
  scheduleRaw?: string
): { samplerName: string; scheduler: string } {
  const raw = (samplerRaw || 'Euler').trim();
  let lower = raw.toLowerCase();
  let scheduler = 'normal';

  const schedLower = (scheduleRaw || '').trim().toLowerCase();
  if (schedLower && schedLower !== 'automatic' && schedLower !== 'normal') {
    if (schedLower.includes('karras')) scheduler = 'karras';
    else if (schedLower.includes('exponential')) scheduler = 'exponential';
    else if (schedLower.includes('sgm')) scheduler = 'sgm_uniform';
    else if (schedLower.includes('simple')) scheduler = 'simple';
    else if (schedLower.includes('beta')) scheduler = 'beta';
    else if (schedLower.includes('ddim')) scheduler = 'ddim_uniform';
  }

  const suffixSchedulers: Array<[RegExp, string]> = [
    [/\s+karras$/i, 'karras'],
    [/\s+exponential$/i, 'exponential'],
    [/\s+sgm\s+uniform$/i, 'sgm_uniform'],
    [/\s+simple$/i, 'simple'],
    [/\s+beta$/i, 'beta'],
  ];
  for (const [re, sched] of suffixSchedulers) {
    if (re.test(lower)) {
      if (scheduler === 'normal') scheduler = sched;
      lower = lower.replace(re, '').trim();
    }
  }

  const normalizedKey = lower.replace(/\s+/g, ' ');
  const SAMPLER_MAP: Record<string, string> = {
    'euler a': 'euler_ancestral',
    'euler_a': 'euler_ancestral',
    'euler ancestral': 'euler_ancestral',
    'euler': 'euler',
    'lms': 'lms',
    'heun': 'heun',
    'heunpp2': 'heunpp2',
    'dpm2': 'dpm_2',
    'dpm2 a': 'dpm_2_ancestral',
    'dpm2_a': 'dpm_2_ancestral',
    'dpm++ 2s a': 'dpmpp_2s_ancestral',
    'dpm++ 2s_a': 'dpmpp_2s_ancestral',
    'dpm++ 2m': 'dpmpp_2m',
    'dpm++ sde': 'dpmpp_sde',
    'dpm++ 2m sde': 'dpmpp_2m_sde',
    'dpm++ 2m sde heun': 'dpmpp_2m_sde',
    'dpm++ 3m sde': 'dpmpp_3m_sde',
    'dpm fast': 'dpm_fast',
    'dpm adaptive': 'dpm_adaptive',
    'ddim': 'ddim',
    'plms': 'plms',
    'unipc': 'uni_pc',
    'uni_pc': 'uni_pc',
    'uni_pc_bh2': 'uni_pc_bh2',
    'lcm': 'lcm',
  };

  const mapped =
    SAMPLER_MAP[normalizedKey] ??
    normalizedKey.replace(/\+\+/g, 'pp').replace(/\s+/g, '_');
  return { samplerName: mapped || 'euler', scheduler };
}

/**
 * Converts Automatic1111 `parameters` text into a ComfyUI LiteGraph `workflow` JSON
 * and API `prompt` JSON so ComfyUI's AVIF/EXIF importer (which only reads `Workflow:`
 * and `Prompt:` tags and ignores A1111 `parameters`) restores the full node graph.
 */
export function buildComfyGraphFromA1111(
  parameters: string
): { workflowJson: string; promptJson: string } | null {
  const normalized = parameters.replace(/\r\n/g, '\n').replace(/\0+$/, '').trim();
  if (!normalized || normalized.startsWith('{')) return null;

  let stepsIdx = normalized.lastIndexOf('\nSteps:');
  if (stepsIdx === -1 && /^steps:/i.test(normalized)) {
    stepsIdx = 0;
  }

  let positiveRaw = '';
  let negativeRaw = '';
  let opts: Record<string, string> = {};

  if (stepsIdx !== -1) {
    const headerPart = normalized.slice(0, stepsIdx);
    const trailerStart = stepsIdx === 0 && /^steps:/i.test(normalized) ? 0 : stepsIdx + 1;
    const trailerPart = normalized.slice(trailerStart);
    opts = parseA1111KeyValues(trailerPart);

    const negPrefix = '\nNegative prompt:';
    const negIdx = headerPart.lastIndexOf(negPrefix);
    if (negIdx !== -1) {
      positiveRaw = headerPart.slice(0, negIdx).trim();
      negativeRaw = headerPart.slice(negIdx + negPrefix.length).trim();
    } else if (/^negative prompt:/i.test(headerPart)) {
      negativeRaw = headerPart.replace(/^negative prompt:\s*/i, '').trim();
    } else {
      positiveRaw = headerPart.trim();
    }
  } else {
    const negPrefix = '\nNegative prompt:';
    const negIdx = normalized.lastIndexOf(negPrefix);
    if (negIdx !== -1) {
      positiveRaw = normalized.slice(0, negIdx).trim();
      negativeRaw = normalized.slice(negIdx + negPrefix.length).trim();
    } else {
      positiveRaw = normalized;
    }
  }

  const posExtracted = extractA1111Loras(positiveRaw);
  const negExtracted = extractA1111Loras(negativeRaw);
  const loras = [...posExtracted.loras, ...negExtracted.loras];

  const ckptName = opts['model'] || opts['model hash'] || 'model.safetensors';
  const parsedClipSkip = parseInt(opts['clip skip'] || '1', 10);
  const stopAtClipLayer =
    Number.isFinite(parsedClipSkip) && parsedClipSkip > 0 ? -parsedClipSkip : -1;

  const parsedSteps = parseInt(opts['steps'] || '20', 10);
  const steps = Number.isFinite(parsedSteps) && parsedSteps > 0 ? parsedSteps : 20;

  const parsedCfg = parseFloat(opts['cfg scale'] || '7');
  const cfg = Number.isFinite(parsedCfg) && parsedCfg > 0 ? parsedCfg : 7;

  const parsedSeed = parseInt(opts['seed'] || '0', 10);
  const seed = Number.isFinite(parsedSeed) && parsedSeed >= 0 ? parsedSeed : 0;

  const { samplerName, scheduler } = mapA1111SamplerToComfy(
    opts['sampler'],
    opts['schedule type']
  );

  let width = 512;
  let height = 512;
  if (opts['size']) {
    const m = /^(\d+)\s*x\s*(\d+)$/i.exec(opts['size'].trim());
    if (m) {
      const rw = parseInt(m[1], 10);
      const rh = parseInt(m[2], 10);
      if (rw > 0 && rh > 0) {
        width = Math.max(64, Math.round(rw / 8) * 8);
        height = Math.max(64, Math.round(rh / 8) * 8);
      }
    }
  }

  interface WorkflowNode {
    id: number;
    type: string;
    pos: [number, number];
    size: [number, number];
    flags: Record<string, unknown>;
    order: number;
    mode: number;
    inputs: Array<{ name: string; type: string; link: number | null; slot_index?: number }>;
    outputs: Array<{ name: string; type: string; links: number[]; slot_index?: number }>;
    properties: Record<string, unknown>;
    widgets_values: Array<string | number | boolean>;
  }

  type WorkflowLink = [number, number, number, number, number, string];

  const nodes: WorkflowNode[] = [];
  const links: WorkflowLink[] = [];
  const apiPrompt: Record<
    string,
    { class_type: string; inputs: Record<string, unknown>; _meta?: { title: string } }
  > = {};

  let nextNodeId = 1;
  let nextLinkId = 1;
  let orderCounter = 0;

  const addNode = (
    type: string,
    pos: [number, number],
    size: [number, number],
    inputDefs: Array<{ name: string; type: string }>,
    outputDefs: Array<{ name: string; type: string }>,
    widgets_values: Array<string | number | boolean>,
    apiInputs: Record<string, unknown>,
    title?: string
  ): WorkflowNode => {
    const id = nextNodeId++;
    const node: WorkflowNode = {
      id,
      type,
      pos,
      size,
      flags: {},
      order: orderCounter++,
      mode: 0,
      inputs: inputDefs.map((d) => ({ name: d.name, type: d.type, link: null })),
      outputs: outputDefs.map((d, idx) => ({
        name: d.name,
        type: d.type,
        links: [],
        slot_index: idx,
      })),
      properties: { 'Node name for S&R': type },
      widgets_values,
    };
    nodes.push(node);
    apiPrompt[String(id)] = {
      class_type: type,
      inputs: { ...apiInputs },
      ...(title ? { _meta: { title } } : {}),
    };
    return node;
  };

  const connect = (
    srcNode: WorkflowNode,
    srcSlot: number,
    dstNode: WorkflowNode,
    dstSlot: number,
    type: string,
    apiInputKey: string
  ) => {
    const linkId = nextLinkId++;
    links.push([linkId, srcNode.id, srcSlot, dstNode.id, dstSlot, type]);
    srcNode.outputs[srcSlot].links.push(linkId);
    dstNode.inputs[dstSlot].link = linkId;
    apiPrompt[String(dstNode.id)].inputs[apiInputKey] = [String(srcNode.id), srcSlot];
  };

  const ckptNode = addNode(
    'CheckpointLoaderSimple',
    [20, 260],
    [320, 98],
    [],
    [
      { name: 'MODEL', type: 'MODEL' },
      { name: 'CLIP', type: 'CLIP' },
      { name: 'VAE', type: 'VAE' },
    ],
    [ckptName],
    { ckpt_name: ckptName },
    'Load Checkpoint'
  );

  const clipSkipNode = addNode(
    'CLIPSetLastLayer',
    [380, 120],
    [260, 62],
    [{ name: 'clip', type: 'CLIP' }],
    [{ name: 'CLIP', type: 'CLIP' }],
    [stopAtClipLayer],
    { stop_at_clip_layer: stopAtClipLayer },
    'CLIP Set Last Layer'
  );
  connect(ckptNode, 1, clipSkipNode, 0, 'CLIP', 'clip');

  let modelSource: { node: WorkflowNode; slot: number } = { node: ckptNode, slot: 0 };
  let clipSource: { node: WorkflowNode; slot: number } = { node: clipSkipNode, slot: 0 };

  loras.forEach((lora, idx) => {
    const loraNode = addNode(
      'LoraLoader',
      [380 + idx * 40, 240 + idx * 140],
      [300, 126],
      [
        { name: 'model', type: 'MODEL' },
        { name: 'clip', type: 'CLIP' },
      ],
      [
        { name: 'MODEL', type: 'MODEL' },
        { name: 'CLIP', type: 'CLIP' },
      ],
      [lora.name, lora.modelWeight, lora.clipWeight],
      {
        lora_name: lora.name,
        strength_model: lora.modelWeight,
        strength_clip: lora.clipWeight,
      },
      `Load LoRA (${lora.name})`
    );
    connect(modelSource.node, modelSource.slot, loraNode, 0, 'MODEL', 'model');
    connect(clipSource.node, clipSource.slot, loraNode, 1, 'CLIP', 'clip');
    modelSource = { node: loraNode, slot: 0 };
    clipSource = { node: loraNode, slot: 1 };
  });

  const posText = posExtracted.cleanText.trim();
  const negText = negExtracted.cleanText.trim();

  const positiveNode = addNode(
    'CLIPTextEncode',
    [700, 120],
    [420, 180],
    [{ name: 'clip', type: 'CLIP' }],
    [{ name: 'CONDITIONING', type: 'CONDITIONING' }],
    [posText],
    { text: posText },
    'CLIP Text Encode (Positive)'
  );
  connect(clipSource.node, clipSource.slot, positiveNode, 0, 'CLIP', 'clip');

  const negativeNode = addNode(
    'CLIPTextEncode',
    [700, 340],
    [420, 180],
    [{ name: 'clip', type: 'CLIP' }],
    [{ name: 'CONDITIONING', type: 'CONDITIONING' }],
    [negText],
    { text: negText },
    'CLIP Text Encode (Negative)'
  );
  connect(clipSource.node, clipSource.slot, negativeNode, 0, 'CLIP', 'clip');

  const latentNode = addNode(
    'EmptyLatentImage',
    [740, 560],
    [320, 106],
    [],
    [{ name: 'LATENT', type: 'LATENT' }],
    [width, height, 1],
    { width, height, batch_size: 1 }
  );

  const samplerNode = addNode(
    'KSampler',
    [1180, 180],
    [320, 262],
    [
      { name: 'model', type: 'MODEL' },
      { name: 'positive', type: 'CONDITIONING' },
      { name: 'negative', type: 'CONDITIONING' },
      { name: 'latent_image', type: 'LATENT' },
    ],
    [{ name: 'LATENT', type: 'LATENT' }],
    [seed, 'fixed', steps, cfg, samplerName, scheduler, 1],
    {
      seed,
      steps,
      cfg,
      sampler_name: samplerName,
      scheduler,
      denoise: 1,
    }
  );
  connect(modelSource.node, modelSource.slot, samplerNode, 0, 'MODEL', 'model');
  connect(positiveNode, 0, samplerNode, 1, 'CONDITIONING', 'positive');
  connect(negativeNode, 0, samplerNode, 2, 'CONDITIONING', 'negative');
  connect(latentNode, 0, samplerNode, 3, 'LATENT', 'latent_image');

  let finalLatent: { node: WorkflowNode; slot: number } = { node: samplerNode, slot: 0 };

  const hrUpscale = opts['hires upscale'];
  const hrResize = opts['hires resize'];
  if (hrUpscale || hrResize) {
    let targetW = width;
    let targetH = height;
    if (hrUpscale && Number.isFinite(parseFloat(hrUpscale))) {
      const factor = parseFloat(hrUpscale);
      targetW = Math.max(64, Math.round((width * factor) / 8) * 8);
      targetH = Math.max(64, Math.round((height * factor) / 8) * 8);
    } else if (hrResize) {
      const m = /^(\d+)\s*x\s*(\d+)$/i.exec(hrResize.trim());
      if (m) {
        targetW = Math.max(64, Math.round(parseInt(m[1], 10) / 8) * 8);
        targetH = Math.max(64, Math.round(parseInt(m[2], 10) / 8) * 8);
      }
    }

    const hrStepsRaw = parseInt(opts['hires steps'] || '', 10);
    const hrSteps = Number.isFinite(hrStepsRaw) && hrStepsRaw > 0 ? hrStepsRaw : steps;
    const hrDenoiseRaw = parseFloat(opts['denoising strength'] || '0.5');
    const hrDenoise = Number.isFinite(hrDenoiseRaw) ? hrDenoiseRaw : 0.5;
    const hrUpscaler = (opts['hires upscaler'] || '').trim();

    let upscaledLatentNode: WorkflowNode;
    if (!hrUpscaler || hrUpscaler.toLowerCase().startsWith('latent')) {
      let method = 'nearest-exact';
      if (hrUpscaler.toLowerCase().includes('bicubic')) method = 'bicubic';
      else if (hrUpscaler.toLowerCase().includes('bilinear')) method = 'bilinear';
      else if (hrUpscaler.toLowerCase().includes('bislerp')) method = 'bislerp';

      upscaledLatentNode = addNode(
        'LatentUpscale',
        [1540, 180],
        [315, 130],
        [{ name: 'samples', type: 'LATENT' }],
        [{ name: 'LATENT', type: 'LATENT' }],
        [method, targetW, targetH, 'disabled'],
        { upscale_method: method, width: targetW, height: targetH, crop: 'disabled' }
      );
      connect(samplerNode, 0, upscaledLatentNode, 0, 'LATENT', 'samples');
    } else {
      const decodeTiled = addNode(
        'VAEDecodeTiled',
        [1540, 180],
        [240, 62],
        [
          { name: 'samples', type: 'LATENT' },
          { name: 'vae', type: 'VAE' },
        ],
        [{ name: 'IMAGE', type: 'IMAGE' }],
        [512, 64, 64, 8],
        { tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }
      );
      connect(samplerNode, 0, decodeTiled, 0, 'LATENT', 'samples');
      connect(ckptNode, 2, decodeTiled, 1, 'VAE', 'vae');

      const upscaleLoader = addNode(
        'UpscaleModelLoader',
        [1540, 300],
        [315, 58],
        [],
        [{ name: 'UPSCALE_MODEL', type: 'UPSCALE_MODEL' }],
        [hrUpscaler],
        { model_name: hrUpscaler }
      );

      const upscaleWithModel = addNode(
        'ImageUpscaleWithModel',
        [1820, 180],
        [240, 46],
        [
          { name: 'upscale_model', type: 'UPSCALE_MODEL' },
          { name: 'image', type: 'IMAGE' },
        ],
        [{ name: 'IMAGE', type: 'IMAGE' }],
        [],
        {}
      );
      connect(upscaleLoader, 0, upscaleWithModel, 0, 'UPSCALE_MODEL', 'upscale_model');
      connect(decodeTiled, 0, upscaleWithModel, 1, 'IMAGE', 'image');

      const imgScale = addNode(
        'ImageScale',
        [2100, 180],
        [315, 130],
        [{ name: 'image', type: 'IMAGE' }],
        [{ name: 'IMAGE', type: 'IMAGE' }],
        ['lanczos', targetW, targetH, 'disabled'],
        { upscale_method: 'lanczos', width: targetW, height: targetH, crop: 'disabled' }
      );
      connect(upscaleWithModel, 0, imgScale, 0, 'IMAGE', 'image');

      upscaledLatentNode = addNode(
        'VAEEncodeTiled',
        [2460, 180],
        [240, 62],
        [
          { name: 'pixels', type: 'IMAGE' },
          { name: 'vae', type: 'VAE' },
        ],
        [{ name: 'LATENT', type: 'LATENT' }],
        [512, 64, 64, 8],
        { tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }
      );
      connect(imgScale, 0, upscaledLatentNode, 0, 'IMAGE', 'pixels');
      connect(ckptNode, 2, upscaledLatentNode, 1, 'VAE', 'vae');
    }

    const hrSamplerNode = addNode(
      'KSampler',
      [2740, 180],
      [320, 262],
      [
        { name: 'model', type: 'MODEL' },
        { name: 'positive', type: 'CONDITIONING' },
        { name: 'negative', type: 'CONDITIONING' },
        { name: 'latent_image', type: 'LATENT' },
      ],
      [{ name: 'LATENT', type: 'LATENT' }],
      [seed, 'fixed', hrSteps, cfg, samplerName, scheduler, hrDenoise],
      {
        seed,
        steps: hrSteps,
        cfg,
        sampler_name: samplerName,
        scheduler,
        denoise: hrDenoise,
      },
      'KSampler (Hires Fix)'
    );
    connect(modelSource.node, modelSource.slot, hrSamplerNode, 0, 'MODEL', 'model');
    connect(positiveNode, 0, hrSamplerNode, 1, 'CONDITIONING', 'positive');
    connect(negativeNode, 0, hrSamplerNode, 2, 'CONDITIONING', 'negative');
    connect(upscaledLatentNode, 0, hrSamplerNode, 3, 'LATENT', 'latent_image');
    finalLatent = { node: hrSamplerNode, slot: 0 };
  }

  const baseOutputX = hrUpscale || hrResize ? 3100 : 1540;
  const vaeDecode = addNode(
    'VAEDecode',
    [baseOutputX, 180],
    [210, 46],
    [
      { name: 'samples', type: 'LATENT' },
      { name: 'vae', type: 'VAE' },
    ],
    [{ name: 'IMAGE', type: 'IMAGE' }],
    [],
    {}
  );
  connect(finalLatent.node, finalLatent.slot, vaeDecode, 0, 'LATENT', 'samples');
  connect(ckptNode, 2, vaeDecode, 1, 'VAE', 'vae');

  const saveNode = addNode(
    'SaveImage',
    [baseOutputX + 250, 180],
    [315, 270],
    [{ name: 'images', type: 'IMAGE' }],
    [],
    ['ComfyUI'],
    { filename_prefix: 'ComfyUI' }
  );
  connect(vaeDecode, 0, saveNode, 0, 'IMAGE', 'images');

  const workflowObj = {
    last_node_id: nextNodeId - 1,
    last_link_id: nextLinkId - 1,
    nodes,
    links,
    groups: [],
    config: {},
    extra: {
      ds: { scale: 1, offset: [0, 0] },
      a1111_parameters: parameters,
    },
    version: 0.4,
  };

  return {
    workflowJson: JSON.stringify(workflowObj),
    promptJson: JSON.stringify(apiPrompt),
  };
}

// Build Big-Endian ("MM") TIFF block encoding ComfyUI + A1111 metadata + EXIF dates + extra chunks
export function buildComfyTiffBytes(
  metadata: ComfyMetadata,
  includeExtraChunksOrOptions: boolean | BuildTiffOptions = true
): Uint8Array {
  const opts: BuildTiffOptions =
    typeof includeExtraChunksOrOptions === 'boolean'
      ? { includeExtraChunks: includeExtraChunksOrOptions }
      : includeExtraChunksOrOptions;
  const includeExtraChunks = opts.includeExtraChunks ?? true;
  const includeImageDescription = opts.includeImageDescription ?? true;
  const userCommentEncoding = opts.userCommentEncoding ?? 'unicode';
  const includeA1111WorkflowBridge = opts.includeA1111WorkflowBridge ?? true;

  const ifd0: TiffEntry[] = [];
  const exif: TiffEntry[] = [];

  if (metadata.parameters) {
    // Standard Automatic1111 / Forge / Civitai / SD Prompt Reader location:
    // ExifIFD.UserComment (0x9286) with "UNICODE\0" + UTF-16BE (matches piexif.helper.UserComment.dump).
    const useAscii =
      userCommentEncoding === 'ascii' && isPureAscii(metadata.parameters);
    const prefix = textEncoderUtf8.encode(useAscii ? 'ASCII\0\0\0' : 'UNICODE\0');
    const body = useAscii
      ? textEncoderUtf8.encode(metadata.parameters)
      : encodeUtf16BE(metadata.parameters);
    const userCommentPayload = new Uint8Array(prefix.length + body.length);
    userCommentPayload.set(prefix, 0);
    userCommentPayload.set(body, prefix.length);
    exif.push({ tag: 0x9286, type: 7, payload: userCommentPayload });

    // Also mirror to IFD0.ImageDescription (0x010e) when allowed for tools that read it there
    if (includeImageDescription) {
      ifd0.push({
        tag: 0x010e,
        type: 2,
        payload: textEncoderUtf8.encode(metadata.parameters + '\0'),
      });
    }
  }

  let effectivePromptJson = metadata.promptJson;
  let effectiveWorkflowJson = metadata.workflowJson;
  if (
    includeA1111WorkflowBridge &&
    !effectivePromptJson &&
    !effectiveWorkflowJson &&
    metadata.parameters
  ) {
    const bridged = buildComfyGraphFromA1111(metadata.parameters);
    if (bridged) {
      effectivePromptJson = bridged.promptJson;
      effectiveWorkflowJson = bridged.workflowJson;
    }
  }

  if (effectivePromptJson) {
    ifd0.push({
      tag: 0x010f,
      type: 2,
      payload: textEncoderUtf8.encode(`Prompt: ${effectivePromptJson}\0`),
    });
  }
  if (effectiveWorkflowJson) {
    ifd0.push({
      tag: 0x0110,
      type: 2,
      payload: textEncoderUtf8.encode(`Workflow: ${effectiveWorkflowJson}\0`),
    });
  }

  const canonical = resolveCanonicalTimestamps(metadata.timestamps);
  if (canonical.exifDateTime) {
    ifd0.push({
      tag: 0x0132,
      type: 2,
      payload: textEncoderUtf8.encode(canonical.exifDateTime + '\0'),
    });
  }
  if (canonical.exifDateTimeOriginal) {
    exif.push({
      tag: 0x9003,
      type: 2,
      payload: textEncoderUtf8.encode(canonical.exifDateTimeOriginal + '\0'),
    });
  }
  if (canonical.exifDateTimeDigitized) {
    exif.push({
      tag: 0x9004,
      type: 2,
      payload: textEncoderUtf8.encode(canonical.exifDateTimeDigitized + '\0'),
    });
  }

  if (includeExtraChunks && Object.keys(metadata.extraTextChunks).length > 0) {
    // Store extra chunks in MakerNote (0x927c) so UserComment (0x9286) stays dedicated to A1111 parameters
    const body = textEncoderUtf8.encode(
      `ComfyExtra:${JSON.stringify(metadata.extraTextChunks)}\0`
    );
    exif.push({ tag: 0x927c, type: 7, payload: body });
  }

  return serializeTiffWithIfds(ifd0, exif);
}

// ------------------- PNG Extraction & Injection -------------------

export function extractPngMetadata(bytes: Uint8Array): ComfyMetadata {
  let workflowJson: string | undefined;
  let promptJson: string | undefined;
  let parameters: string | undefined;
  const extraTextChunks: Record<string, string> = {};
  const timestamps: ImageTimestamps = {};

  if (bytes.length < 8) {
    return finalizeMetadata({ extraTextChunks, rawContainer: 'PNG' });
  }

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const type = readAscii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;

    const data = bytes.subarray(dataStart, dataEnd);

    if (type === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul !== -1) {
        const key = textDecoderLatin1.decode(data.subarray(0, nul));
        const keyLower = key.toLowerCase();
        const valBytes = data.subarray(nul + 1);
        const val = textDecoderUtf8.decode(valBytes).replace(/\0+$/, '');
        if (keyLower === 'workflow') workflowJson = val;
        else if (keyLower === 'prompt') promptJson = val;
        else if (keyLower === 'parameters') parameters = val;
        else {
          extraTextChunks[key] = val;
          if (keyLower === 'creation time') timestamps.creationTimeText = val;
        }
      }
    } else if (type === 'zTXt') {
      const nul = data.indexOf(0);
      if (nul !== -1 && nul + 2 <= data.length) {
        const key = textDecoderLatin1.decode(data.subarray(0, nul));
        const keyLower = key.toLowerCase();
        const compressed = data.subarray(nul + 2);
        try {
          const val = textDecoderUtf8.decode(inflate(compressed)).replace(/\0+$/, '');
          if (keyLower === 'workflow') workflowJson = val;
          else if (keyLower === 'prompt') promptJson = val;
          else if (keyLower === 'parameters') parameters = val;
          else {
            extraTextChunks[key] = val;
            if (keyLower === 'creation time') timestamps.creationTimeText = val;
          }
        } catch {
          // ignore malformed compressed chunk
        }
      }
    } else if (type === 'iTXt') {
      const nul1 = data.indexOf(0);
      if (nul1 !== -1 && nul1 + 3 <= data.length) {
        const key = textDecoderLatin1.decode(data.subarray(0, nul1));
        const keyLower = key.toLowerCase();
        const compFlag = data[nul1 + 1];
        let pos = nul1 + 3; // skip compFlag + compMethod
        const nulLang = data.indexOf(0, pos);
        if (nulLang !== -1) {
          pos = nulLang + 1;
          const nulTrans = data.indexOf(0, pos);
          if (nulTrans !== -1) {
            const rawVal = data.subarray(nulTrans + 1);
            try {
              const valBytes = compFlag === 1 ? inflate(rawVal) : rawVal;
              const val = textDecoderUtf8.decode(valBytes).replace(/\0+$/, '');
              if (keyLower === 'workflow') workflowJson = val;
              else if (keyLower === 'prompt') promptJson = val;
              else if (keyLower === 'parameters') parameters = val;
              else {
                extraTextChunks[key] = val;
                if (keyLower === 'creation time') timestamps.creationTimeText = val;
              }
            } catch {
              // ignore malformed iTXt
            }
          }
        }
      }
    } else if (type === 'tIME' && data.length >= 7) {
      timestamps.pngTime = {
        year: readUint16BE(data, 0),
        month: data[2],
        day: data[3],
        hour: data[4],
        minute: data[5],
        second: data[6],
      };
    } else if (type === 'eXIf') {
      const exif = parseExifBlock(data);
      if (exif.workflowJson && !workflowJson) workflowJson = exif.workflowJson;
      if (exif.promptJson && !promptJson) promptJson = exif.promptJson;
      if (exif.parameters && !parameters) parameters = exif.parameters;
      Object.assign(extraTextChunks, exif.extraTextChunks);
      if (exif.timestamps.exifDateTime && !timestamps.exifDateTime) {
        timestamps.exifDateTime = exif.timestamps.exifDateTime;
      }
      if (exif.timestamps.exifDateTimeOriginal && !timestamps.exifDateTimeOriginal) {
        timestamps.exifDateTimeOriginal = exif.timestamps.exifDateTimeOriginal;
      }
      if (exif.timestamps.exifDateTimeDigitized && !timestamps.exifDateTimeDigitized) {
        timestamps.exifDateTimeDigitized = exif.timestamps.exifDateTimeDigitized;
      }
    }

    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }

  return finalizeMetadata({
    workflowJson,
    promptJson,
    parameters,
    extraTextChunks,
    timestamps: Object.keys(timestamps).length > 0 ? timestamps : undefined,
    rawContainer: 'PNG tEXt/iTXt',
  });
}

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeUint32BE(chunk, 0, data.length);
  writeAscii(chunk, 4, type);
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  writeUint32BE(chunk, 8 + data.length, crc);
  return chunk;
}

function buildPngTextOrITextChunk(keyword: string, value: string): Uint8Array {
  const keyBytes = textEncoderUtf8.encode(keyword);
  if (isPureAscii(value)) {
    const valBytes = textEncoderUtf8.encode(value);
    const data = new Uint8Array(keyBytes.length + 1 + valBytes.length);
    data.set(keyBytes, 0);
    data[keyBytes.length] = 0;
    data.set(valBytes, keyBytes.length + 1);
    return buildPngChunk('tEXt', data);
  }
  // Use iTXt for full UTF-8 preservation
  const valBytes = textEncoderUtf8.encode(value);
  // keyword \0 compFlag(0) compMethod(0) langTag(\0) transKeyword(\0) text
  const data = new Uint8Array(keyBytes.length + 5 + valBytes.length);
  data.set(keyBytes, 0);
  data[keyBytes.length] = 0;
  data[keyBytes.length + 1] = 0; // uncompressed
  data[keyBytes.length + 2] = 0; // method
  data[keyBytes.length + 3] = 0; // empty lang tag
  data[keyBytes.length + 4] = 0; // empty translated keyword
  data.set(valBytes, keyBytes.length + 5);
  return buildPngChunk('iTXt', data);
}

export function injectPngMetadata(
  pngBytes: Uint8Array,
  metadata: ComfyMetadata,
  stripNonComfyChunks = false
): Uint8Array {
  const chunks: Uint8Array[] = [PNG_SIGNATURE];
  const metadataChunks: Uint8Array[] = [];

  if (metadata.promptJson) {
    metadataChunks.push(buildPngTextOrITextChunk('prompt', metadata.promptJson));
  }
  if (metadata.workflowJson) {
    metadataChunks.push(buildPngTextOrITextChunk('workflow', metadata.workflowJson));
  }
  if (metadata.parameters) {
    metadataChunks.push(buildPngTextOrITextChunk('parameters', metadata.parameters));
  }
  for (const [k, v] of Object.entries(metadata.extraTextChunks)) {
    if (k !== 'prompt' && k !== 'workflow' && k !== 'parameters') {
      metadataChunks.push(buildPngTextOrITextChunk(k, v));
    }
  }

  const canonical = resolveCanonicalTimestamps(metadata.timestamps);
  if (canonical.pngTime) {
    const tData = new Uint8Array(7);
    writeUint16BE(tData, 0, canonical.pngTime.year);
    tData[2] = canonical.pngTime.month & 0xff;
    tData[3] = canonical.pngTime.day & 0xff;
    tData[4] = canonical.pngTime.hour & 0xff;
    tData[5] = canonical.pngTime.minute & 0xff;
    tData[6] = canonical.pngTime.second & 0xff;
    metadataChunks.push(buildPngChunk('tIME', tData));
  }
  const dateTiff = buildDatesOnlyTiffBytes(metadata.timestamps);
  if (dateTiff) {
    metadataChunks.push(buildPngChunk('eXIf', dateTiff));
  }

  let offset = 8;
  let insertedMetadata = false;
  const criticalOrAlpha = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS']);

  while (offset + 12 <= pngBytes.length) {
    const length = readUint32BE(pngBytes, offset);
    const type = readAscii(pngBytes, offset + 4, 4);
    const totalLen = 12 + length;
    if (offset + totalLen > pngBytes.length) break;

    const rawChunk = pngBytes.subarray(offset, offset + totalLen);
    const isReplacedMeta =
      type === 'tEXt' ||
      type === 'zTXt' ||
      type === 'iTXt' ||
      type === 'tIME' ||
      type === 'eXIf';

    const shouldKeep =
      !isReplacedMeta && (!stripNonComfyChunks || criticalOrAlpha.has(type));

    if (shouldKeep) {
      chunks.push(rawChunk);
    }

    if (type === 'IHDR' && !insertedMetadata) {
      chunks.push(...metadataChunks);
      insertedMetadata = true;
    }

    offset += totalLen;
    if (type === 'IEND') break;
  }

  const totalSize = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.length;
  }
  return out;
}

// ------------------- JPEG Extraction & Injection -------------------

export function extractJpegMetadata(bytes: Uint8Array): ComfyMetadata {
  const result: { workflowJson?: string; promptJson?: string; parameters?: string } = {};
  const extraTextChunks: Record<string, string> = {};
  const timestamps: ImageTimestamps = {};

  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return finalizeMetadata({ extraTextChunks, rawContainer: 'JPEG' });
  }

  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) break; // SOS or EOI
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const segLen = readUint16BE(bytes, offset + 2);
    if (segLen < 2 || offset + 2 + segLen > bytes.length) break;
    const segData = bytes.subarray(offset + 4, offset + 2 + segLen);

    if (marker === 0xe1) {
      // APP1 EXIF
      const exif = parseExifBlock(segData);
      if (exif.workflowJson && !result.workflowJson) result.workflowJson = exif.workflowJson;
      if (exif.promptJson && !result.promptJson) result.promptJson = exif.promptJson;
      if (exif.parameters && !result.parameters) result.parameters = exif.parameters;
      Object.assign(extraTextChunks, exif.extraTextChunks);
      if (exif.timestamps.exifDateTime && !timestamps.exifDateTime) {
        timestamps.exifDateTime = exif.timestamps.exifDateTime;
      }
      if (exif.timestamps.exifDateTimeOriginal && !timestamps.exifDateTimeOriginal) {
        timestamps.exifDateTimeOriginal = exif.timestamps.exifDateTimeOriginal;
      }
      if (exif.timestamps.exifDateTimeDigitized && !timestamps.exifDateTimeDigitized) {
        timestamps.exifDateTimeDigitized = exif.timestamps.exifDateTimeDigitized;
      }
    } else if (marker === 0xfe) {
      // COM comment
      const txt = textDecoderUtf8.decode(segData);
      classifyTextPayload(txt, result);
    }

    offset += 2 + segLen;
  }

  return finalizeMetadata({
    ...result,
    extraTextChunks,
    timestamps: Object.keys(timestamps).length > 0 ? timestamps : undefined,
    rawContainer: 'JPEG APP1 EXIF',
  });
}

export function injectJpegMetadata(
  jpegBytes: Uint8Array,
  metadata: ComfyMetadata
): { bytes: Uint8Array; exifLimitExceeded: boolean; warningMessage?: string } {
  const hasAnyMeta = Boolean(
    metadata.workflowJson ||
      metadata.promptJson ||
      metadata.parameters ||
      Object.keys(metadata.extraTextChunks).length > 0 ||
      metadata.timestamps?.lastModified ||
      metadata.timestamps?.exifDateTime ||
      metadata.timestamps?.exifDateTimeOriginal
  );
  if (
    jpegBytes.length < 4 ||
    jpegBytes[0] !== 0xff ||
    jpegBytes[1] !== 0xd8 ||
    !hasAnyMeta
  ) {
    return { bytes: jpegBytes, exifLimitExceeded: false };
  }

  let exifLimitExceeded = false;
  let warningMessage: string | undefined;

  let tiffBytes = buildComfyTiffBytes(metadata, true);
  const exifHeader = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // Exif\0\0
  const maxPayload = 65535 - 2 - exifHeader.length;

  if (tiffBytes.length > maxPayload) {
    // 1. Try compacting without duplicate ImageDescription (keeping UserComment 0x9286 + workflow + prompt + extra)
    const compactFullTiff = buildComfyTiffBytes(metadata, {
      includeExtraChunks: true,
      includeImageDescription: false,
      userCommentEncoding: 'unicode',
    });
    const compactFullAsciiTiff =
      compactFullTiff.length > maxPayload && metadata.parameters && isPureAscii(metadata.parameters)
        ? buildComfyTiffBytes(metadata, {
            includeExtraChunks: true,
            includeImageDescription: false,
            userCommentEncoding: 'ascii',
          })
        : null;
    // 1b. If source was A1111-only (no native workflow/prompt) and synthesized ComfyUI bridge pushed over 64KB,
    // fall back to native A1111 EXIF without the synthesized bridge before reporting any 64KB truncation warning.
    const isSynthesizedBridgeOnly =
      Boolean(metadata.parameters) && !metadata.workflowJson && !metadata.promptJson;
    let nativeOnlyTiff: Uint8Array | null = null;
    if (isSynthesizedBridgeOnly && compactFullTiff.length > maxPayload) {
      const nativeFull = buildComfyTiffBytes(metadata, {
        includeExtraChunks: true,
        includeImageDescription: true,
        userCommentEncoding: 'unicode',
        includeA1111WorkflowBridge: false,
      });
      if (nativeFull.length <= maxPayload) {
        nativeOnlyTiff = nativeFull;
      } else {
        const nativeCompact = buildComfyTiffBytes(metadata, {
          includeExtraChunks: true,
          includeImageDescription: false,
          userCommentEncoding: 'unicode',
          includeA1111WorkflowBridge: false,
        });
        if (nativeCompact.length <= maxPayload) {
          nativeOnlyTiff = nativeCompact;
        } else if (metadata.parameters && isPureAscii(metadata.parameters)) {
          const nativeAscii = buildComfyTiffBytes(metadata, {
            includeExtraChunks: true,
            includeImageDescription: false,
            userCommentEncoding: 'ascii',
            includeA1111WorkflowBridge: false,
          });
          if (nativeAscii.length <= maxPayload) {
            nativeOnlyTiff = nativeAscii;
          }
        }
      }
    }

    if (compactFullTiff.length <= maxPayload) {
      tiffBytes = compactFullTiff;
    } else if (compactFullAsciiTiff && compactFullAsciiTiff.length <= maxPayload) {
      tiffBytes = compactFullAsciiTiff;
    } else if (nativeOnlyTiff && nativeOnlyTiff.length <= maxPayload) {
      tiffBytes = nativeOnlyTiff;
    } else {
      exifLimitExceeded = true;
      // 2. Try fitting Prompt + Parameters + Timestamps without Workflow / Extra if pushed over 64KB
      const promptAndParamsFull = buildComfyTiffBytes(
        { ...metadata, workflowJson: undefined },
        { includeExtraChunks: false, includeImageDescription: true, userCommentEncoding: 'unicode' }
      );
      const promptAndParamsCompact =
        promptAndParamsFull.length <= maxPayload
          ? promptAndParamsFull
          : buildComfyTiffBytes(
              { ...metadata, workflowJson: undefined },
              { includeExtraChunks: false, includeImageDescription: false, userCommentEncoding: 'unicode' }
            );
      const promptAndParamsAscii =
        promptAndParamsCompact.length > maxPayload &&
        metadata.parameters &&
        isPureAscii(metadata.parameters)
          ? buildComfyTiffBytes(
              { ...metadata, workflowJson: undefined },
              { includeExtraChunks: false, includeImageDescription: false, userCommentEncoding: 'ascii' }
            )
          : null;

      if (
        promptAndParamsCompact.length <= maxPayload &&
        (metadata.promptJson || metadata.parameters)
      ) {
        tiffBytes = promptAndParamsCompact;
        warningMessage = metadata.workflowJson
          ? 'Workflow JSON exceeded JPEG 64 KB EXIF limit; prompt/parameters kept in EXIF (use AVIF or PNG for full workflow).'
          : 'Extra metadata exceeded JPEG 64 KB EXIF limit; parameters kept in EXIF.';
      } else if (
        promptAndParamsAscii &&
        promptAndParamsAscii.length <= maxPayload &&
        (metadata.promptJson || metadata.parameters)
      ) {
        tiffBytes = promptAndParamsAscii;
        warningMessage = metadata.workflowJson
          ? 'Workflow JSON exceeded JPEG 64 KB EXIF limit; prompt/parameters kept in EXIF (use AVIF or PNG for full workflow).'
          : 'Extra metadata exceeded JPEG 64 KB EXIF limit; parameters kept in EXIF.';
      } else {
        const datesOnly = buildDatesOnlyTiffBytes(metadata.timestamps);
        if (datesOnly && datesOnly.length <= maxPayload) {
          tiffBytes = datesOnly;
          warningMessage =
            'Metadata exceeded JPEG 64 KB EXIF limit; only timestamps preserved (use AVIF or PNG for full metadata).';
        } else {
          warningMessage =
            'Metadata exceeded JPEG 64 KB EXIF limit; use AVIF or PNG to preserve full metadata.';
          return { bytes: jpegBytes, exifLimitExceeded: true, warningMessage };
        }
      }
    }
  }

  const app1Length = 2 + exifHeader.length + tiffBytes.length;
  const app1Segment = new Uint8Array(2 + app1Length);
  app1Segment[0] = 0xff;
  app1Segment[1] = 0xe1;
  writeUint16BE(app1Segment, 2, app1Length);
  app1Segment.set(exifHeader, 4);
  app1Segment.set(tiffBytes, 4 + exifHeader.length);

  // Preserve SOI (2 bytes) + optional APP0 JFIF, strip existing Exif APP1 segments
  const parts: Uint8Array[] = [jpegBytes.subarray(0, 2)];
  let offset = 2;
  let inserted = false;

  while (offset < jpegBytes.length) {
    if (jpegBytes[offset] !== 0xff) {
      parts.push(jpegBytes.subarray(offset));
      break;
    }
    const marker = jpegBytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) {
      if (!inserted) {
        parts.push(app1Segment);
        inserted = true;
      }
      parts.push(jpegBytes.subarray(offset));
      break;
    }

    if (offset + 4 > jpegBytes.length) {
      parts.push(jpegBytes.subarray(offset));
      break;
    }
    const segLen = readUint16BE(jpegBytes, offset + 2);
    const totalSeg = 2 + segLen;
    if (segLen < 2 || offset + totalSeg > jpegBytes.length) {
      parts.push(jpegBytes.subarray(offset));
      break;
    }

    // Keep APP0 first, insert APP1 immediately after APP0 (or before any other marker)
    if (marker === 0xe0) {
      parts.push(jpegBytes.subarray(offset, offset + totalSeg));
      if (!inserted) {
        parts.push(app1Segment);
        inserted = true;
      }
    } else if (
      marker === 0xe1 &&
      segLen >= 8 &&
      readAscii(jpegBytes, offset + 4, 4) === 'Exif'
    ) {
      // Skip old Exif APP1
    } else {
      if (!inserted) {
        parts.push(app1Segment);
        inserted = true;
      }
      parts.push(jpegBytes.subarray(offset, offset + totalSeg));
    }

    offset += totalSeg;
  }

  if (!inserted) parts.push(app1Segment);

  const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const p of parts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  return { bytes: out, exifLimitExceeded, warningMessage };
}

// ------------------- WebP Extraction -------------------

export function extractWebpMetadata(bytes: Uint8Array): ComfyMetadata {
  const result: { workflowJson?: string; promptJson?: string; parameters?: string } = {};
  const extraTextChunks: Record<string, string> = {};
  const timestamps: ImageTimestamps = {};

  if (
    bytes.length < 12 ||
    readAscii(bytes, 0, 4) !== 'RIFF' ||
    readAscii(bytes, 8, 4) !== 'WEBP'
  ) {
    return finalizeMetadata({ extraTextChunks, rawContainer: 'WebP' });
  }

  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourCC = readAscii(bytes, offset, 4);
    const size =
      (bytes[offset + 4] |
        (bytes[offset + 5] << 8) |
        (bytes[offset + 6] << 16) |
        (bytes[offset + 7] << 24)) >>>
      0;
    const dataStart = offset + 8;
    if (dataStart + size > bytes.length) break;

    if (fourCC === 'EXIF') {
      const exif = parseExifBlock(bytes.subarray(dataStart, dataStart + size));
      if (exif.workflowJson && !result.workflowJson) result.workflowJson = exif.workflowJson;
      if (exif.promptJson && !result.promptJson) result.promptJson = exif.promptJson;
      if (exif.parameters && !result.parameters) result.parameters = exif.parameters;
      Object.assign(extraTextChunks, exif.extraTextChunks);
      if (exif.timestamps.exifDateTime && !timestamps.exifDateTime) {
        timestamps.exifDateTime = exif.timestamps.exifDateTime;
      }
      if (exif.timestamps.exifDateTimeOriginal && !timestamps.exifDateTimeOriginal) {
        timestamps.exifDateTimeOriginal = exif.timestamps.exifDateTimeOriginal;
      }
      if (exif.timestamps.exifDateTimeDigitized && !timestamps.exifDateTimeDigitized) {
        timestamps.exifDateTimeDigitized = exif.timestamps.exifDateTimeDigitized;
      }
    }

    offset = dataStart + size + (size % 2);
  }

  return finalizeMetadata({
    ...result,
    extraTextChunks,
    timestamps: Object.keys(timestamps).length > 0 ? timestamps : undefined,
    rawContainer: 'WebP EXIF',
  });
}

// ------------------- AVIF (ISOBMFF) Extraction & Injection -------------------

interface IsoBox {
  type: string;
  start: number;
  end: number;
  headerSize: number;
  size: number;
}

function parseIsoBoxes(buf: Uint8Array, start: number, end: number): IsoBox[] {
  const boxes: IsoBox[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = readUint32BE(buf, pos);
    const type = readAscii(buf, pos + 4, 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = readUintBE(buf, pos + 8, 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, end: pos + size, headerSize, size });
    pos += size;
  }
  return boxes;
}

export function extractAvifMetadata(bytes: Uint8Array): ComfyMetadata {
  const result: { workflowJson?: string; promptJson?: string; parameters?: string } = {};
  const extraTextChunks: Record<string, string> = {};
  const timestamps: ImageTimestamps = {};

  const topBoxes = parseIsoBoxes(bytes, 0, bytes.length);
  const metaBox = topBoxes.find((b) => b.type === 'meta');
  if (!metaBox) {
    return finalizeMetadata({ extraTextChunks, rawContainer: 'AVIF ISOBMFF' });
  }

  const metaBodyStart = metaBox.start + metaBox.headerSize + 4; // FullBox version+flags
  const subBoxes = parseIsoBoxes(bytes, metaBodyStart, metaBox.end);

  const iinfBox = subBoxes.find((b) => b.type === 'iinf');
  const ilocBox = subBoxes.find((b) => b.type === 'iloc');
  const idatBox = subBoxes.find((b) => b.type === 'idat');

  if (!iinfBox || !ilocBox) {
    return finalizeMetadata({ extraTextChunks, rawContainer: 'AVIF ISOBMFF' });
  }

  // Find item_IDs of type 'Exif'
  const exifItemIds: number[] = [];
  const iinfStart = iinfBox.start + iinfBox.headerSize;
  const iinfVersion = bytes[iinfStart];
  let iinfPos = iinfStart + 4;
  const entryCount =
    iinfVersion === 0 ? readUint16BE(bytes, iinfPos) : readUint32BE(bytes, iinfPos);
  iinfPos += iinfVersion === 0 ? 2 : 4;

  const infeBoxes = parseIsoBoxes(bytes, iinfPos, iinfBox.end);
  for (let i = 0; i < Math.min(entryCount, infeBoxes.length); i++) {
    const infe = infeBoxes[i];
    if (infe.type !== 'infe') continue;
    const p = infe.start + infe.headerSize;
    const ver = bytes[p];
    if (ver >= 2) {
      const idSize = ver === 2 ? 2 : 4;
      const itemId = readUintBE(bytes, p + 4, idSize);
      const itemType = readAscii(bytes, p + 4 + idSize + 2, 4);
      if (itemType === 'Exif') {
        exifItemIds.push(itemId);
      }
    }
  }

  if (exifItemIds.length === 0) {
    return finalizeMetadata({ extraTextChunks, rawContainer: 'AVIF ISOBMFF' });
  }

  // Parse iloc to extract Exif payload
  const ilocStart = ilocBox.start + ilocBox.headerSize;
  const ilocVersion = bytes[ilocStart];
  let p = ilocStart + 4;
  const offSize = (bytes[p] >>> 4) & 0xf;
  const lenSize = bytes[p] & 0xf;
  const baseOffSize = (bytes[p + 1] >>> 4) & 0xf;
  const idxSize = ilocVersion === 1 || ilocVersion === 2 ? bytes[p + 1] & 0xf : 0;
  p += 2;

  const itemIdSize = ilocVersion < 2 ? 2 : 4;
  const itemCount = ilocVersion < 2 ? readUint16BE(bytes, p) : readUint32BE(bytes, p);
  p += ilocVersion < 2 ? 2 : 4;

  for (let i = 0; i < itemCount; i++) {
    const itemId = readUintBE(bytes, p, itemIdSize);
    p += itemIdSize;

    let constructionMethod = 0;
    if (ilocVersion === 1 || ilocVersion === 2) {
      constructionMethod = bytes[p + 1] & 0x0f;
      p += 2;
    }

    p += 2; // data_reference_index
    const baseOffset = baseOffSize > 0 ? readUintBE(bytes, p, baseOffSize) : 0;
    p += baseOffSize;

    const extentCount = readUint16BE(bytes, p);
    p += 2;

    const chunks: Uint8Array[] = [];
    for (let e = 0; e < extentCount; e++) {
      if (idxSize > 0) p += idxSize;
      const extOffset = offSize > 0 ? readUintBE(bytes, p, offSize) : 0;
      p += offSize;
      const extLen = lenSize > 0 ? readUintBE(bytes, p, lenSize) : 0;
      p += lenSize;

      if (exifItemIds.includes(itemId) && extLen > 0) {
        const absOffset =
          constructionMethod === 1 && idatBox
            ? idatBox.start + idatBox.headerSize + baseOffset + extOffset
            : baseOffset + extOffset;
        if (absOffset + extLen <= bytes.length) {
          chunks.push(bytes.subarray(absOffset, absOffset + extLen));
        }
      }
    }

    if (chunks.length > 0) {
      const total = chunks.reduce((s, c) => s + c.length, 0);
      const exifItem = new Uint8Array(total);
      let cPos = 0;
      for (const c of chunks) {
        exifItem.set(c, cPos);
        cPos += c.length;
      }
      if (exifItem.length > 4) {
        const tiffHeaderOffset = readUint32BE(exifItem, 0);
        const startAt = Math.min(4 + tiffHeaderOffset, exifItem.length);
        const parsed = parseExifBlock(exifItem.subarray(startAt));
        if (parsed.workflowJson && !result.workflowJson) result.workflowJson = parsed.workflowJson;
        if (parsed.promptJson && !result.promptJson) result.promptJson = parsed.promptJson;
        if (parsed.parameters && !result.parameters) result.parameters = parsed.parameters;
        Object.assign(extraTextChunks, parsed.extraTextChunks);
        if (parsed.timestamps.exifDateTime && !timestamps.exifDateTime) {
          timestamps.exifDateTime = parsed.timestamps.exifDateTime;
        }
        if (parsed.timestamps.exifDateTimeOriginal && !timestamps.exifDateTimeOriginal) {
          timestamps.exifDateTimeOriginal = parsed.timestamps.exifDateTimeOriginal;
        }
        if (parsed.timestamps.exifDateTimeDigitized && !timestamps.exifDateTimeDigitized) {
          timestamps.exifDateTimeDigitized = parsed.timestamps.exifDateTimeDigitized;
        }
      }
    }
  }

  return finalizeMetadata({
    ...result,
    extraTextChunks,
    timestamps: Object.keys(timestamps).length > 0 ? timestamps : undefined,
    rawContainer: 'AVIF ISOBMFF Exif',
  });
}

function buildIsoFullBox(
  type: string,
  version: number,
  flags: number,
  body: Uint8Array
): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  writeUint32BE(out, 0, out.length);
  writeAscii(out, 4, type);
  out[8] = version & 0xff;
  out[9] = (flags >>> 16) & 0xff;
  out[10] = (flags >>> 8) & 0xff;
  out[11] = flags & 0xff;
  out.set(body, 12);
  return out;
}

function buildIsoBox(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  writeUint32BE(out, 0, out.length);
  writeAscii(out, 4, type);
  out.set(body, 8);
  return out;
}

function concatBytes(arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of arrays) {
    out.set(a, pos);
    pos += a.length;
  }
  return out;
}

/**
 * Injects an ISOBMFF `Exif` metadata item into an encoded AVIF file cleanly:
 * - Parses `meta` -> `pitm`, `iinf`, `iloc`, `iref`
 * - Appends [uint32BE(0) + tiffBytes] to the end of `mdat`
 * - Updates `iinf` (adds `infe` type `'Exif'`), `iref` (`cdsc` -> primaryItemId),
 *   and rewrites `iloc` with shifted file offsets for all existing items + new Exif item.
 */
export function injectAvifMetadata(
  avifBytes: Uint8Array,
  metadata: ComfyMetadata
): Uint8Array {
  const hasAnyMeta = Boolean(
    metadata.workflowJson ||
      metadata.promptJson ||
      metadata.parameters ||
      Object.keys(metadata.extraTextChunks).length > 0 ||
      metadata.timestamps?.lastModified ||
      metadata.timestamps?.exifDateTime ||
      metadata.timestamps?.exifDateTimeOriginal
  );
  if (!hasAnyMeta) {
    return avifBytes;
  }

  const topBoxes = parseIsoBoxes(avifBytes, 0, avifBytes.length);
  const metaBox = topBoxes.find((b) => b.type === 'meta');
  const mdatBox = topBoxes.find((b) => b.type === 'mdat');
  if (!metaBox || !mdatBox) return avifBytes;

  const metaBodyStart = metaBox.start + metaBox.headerSize + 4;
  const subBoxes = parseIsoBoxes(avifBytes, metaBodyStart, metaBox.end);
  const iinfBox = subBoxes.find((b) => b.type === 'iinf');
  const ilocBox = subBoxes.find((b) => b.type === 'iloc');
  const pitmBox = subBoxes.find((b) => b.type === 'pitm');
  if (!iinfBox || !ilocBox) return avifBytes;

  // Determine primary item ID
  let primaryItemId = 1;
  if (pitmBox) {
    const pStart = pitmBox.start + pitmBox.headerSize;
    const pVer = avifBytes[pStart];
    primaryItemId =
      pVer === 0
        ? readUint16BE(avifBytes, pStart + 4)
        : readUint32BE(avifBytes, pStart + 4);
  }

  // Parse existing iinf items to find max itemId
  const iinfStart = iinfBox.start + iinfBox.headerSize;
  const iinfVer = avifBytes[iinfStart];
  let iinfCursor = iinfStart + 4;
  const existingEntryCount =
    iinfVer === 0
      ? readUint16BE(avifBytes, iinfCursor)
      : readUint32BE(avifBytes, iinfCursor);
  iinfCursor += iinfVer === 0 ? 2 : 4;

  const existingInfeSlices: Uint8Array[] = [];
  const oldExifItemIds = new Set<number>();
  let maxItemId = primaryItemId;
  const infeBoxes = parseIsoBoxes(avifBytes, iinfCursor, iinfBox.end);
  for (let i = 0; i < Math.min(existingEntryCount, infeBoxes.length); i++) {
    const infe = infeBoxes[i];
    const p = infe.start + infe.headerSize;
    const ver = avifBytes[p];
    let itemId = -1;
    let itemType = '';
    if (ver >= 2) {
      itemId = ver === 2 ? readUint16BE(avifBytes, p + 4) : readUint32BE(avifBytes, p + 4);
      if (itemId > maxItemId) maxItemId = itemId;
      const typeOffset = ver === 2 ? p + 8 : p + 10;
      if (typeOffset + 4 <= infe.end) {
        itemType = readAscii(avifBytes, typeOffset, 4);
      }
    }
    if (itemType === 'Exif' && itemId >= 0) {
      // Strip pre-existing Exif item so ComfyUI's first-match `find(item_type === 'Exif')`
      // always reads our newly injected metadata item.
      oldExifItemIds.add(itemId);
    } else {
      existingInfeSlices.push(avifBytes.subarray(infe.start, infe.end));
    }
  }

  const exifItemId = maxItemId + 1;

  // Build new `infe` box (version 2 if exifItemId <= 65535 else 3)
  const useV3 = exifItemId > 0xffff;
  const infeBody = new Uint8Array((useV3 ? 4 : 2) + 2 + 4 + 5);
  let ip = 0;
  if (useV3) {
    writeUint32BE(infeBody, ip, exifItemId);
    ip += 4;
  } else {
    writeUint16BE(infeBody, ip, exifItemId);
    ip += 2;
  }
  writeUint16BE(infeBody, ip, 0); // protection_index
  ip += 2;
  writeAscii(infeBody, ip, 'Exif');
  ip += 4;
  writeAscii(infeBody, ip, 'Exif');
  infeBody[ip + 4] = 0;

  const newInfeBox = buildIsoFullBox('infe', useV3 ? 3 : 2, 0, infeBody);
  const newIinfCount = existingInfeSlices.length + 1;
  const newIinfCountBytes = new Uint8Array(iinfVer === 0 ? 2 : 4);
  if (iinfVer === 0) writeUint16BE(newIinfCountBytes, 0, newIinfCount);
  else writeUint32BE(newIinfCountBytes, 0, newIinfCount);

  const newIinfBox = buildIsoFullBox(
    'iinf',
    iinfVer,
    0,
    concatBytes([newIinfCountBytes, ...existingInfeSlices, newInfeBox])
  );

  // Build Exif payload: 4-byte offset=0 + TIFF bytes
  const tiffBytes = buildComfyTiffBytes(metadata);
  const exifPayload = new Uint8Array(4 + tiffBytes.length);
  writeUint32BE(exifPayload, 0, 0);
  exifPayload.set(tiffBytes, 4);

  // Parse existing iloc items
  const ilocStart = ilocBox.start + ilocBox.headerSize;
  const ilocVer = avifBytes[ilocStart];
  let lp = ilocStart + 4;
  const offSize = (avifBytes[lp] >>> 4) & 0xf;
  const lenSize = avifBytes[lp] & 0xf;
  const baseOffSize = (avifBytes[lp + 1] >>> 4) & 0xf;
  const idxSize = ilocVer === 1 || ilocVer === 2 ? avifBytes[lp + 1] & 0xf : 0;
  lp += 2;

  const oldItemIdSize = ilocVer < 2 ? 2 : 4;
  const oldItemCount =
    ilocVer < 2 ? readUint16BE(avifBytes, lp) : readUint32BE(avifBytes, lp);
  lp += ilocVer < 2 ? 2 : 4;

  interface IlocItem {
    itemId: number;
    constructionMethod: number;
    dataRefIndex: number;
    baseOffset: number;
    extents: Array<{ idx: number; offset: number; length: number }>;
  }

  const parsedIlocItems: IlocItem[] = [];
  for (let i = 0; i < oldItemCount; i++) {
    const itemId = readUintBE(avifBytes, lp, oldItemIdSize);
    lp += oldItemIdSize;
    let constructionMethod = 0;
    if (ilocVer === 1 || ilocVer === 2) {
      constructionMethod = avifBytes[lp + 1] & 0x0f;
      lp += 2;
    }
    const dataRefIndex = readUint16BE(avifBytes, lp);
    lp += 2;
    const baseOffset = baseOffSize > 0 ? readUintBE(avifBytes, lp, baseOffSize) : 0;
    lp += baseOffSize;
    const extCount = readUint16BE(avifBytes, lp);
    lp += 2;

    const extents: Array<{ idx: number; offset: number; length: number }> = [];
    for (let e = 0; e < extCount; e++) {
      const idx = idxSize > 0 ? readUintBE(avifBytes, lp, idxSize) : 0;
      lp += idxSize;
      const offset = offSize > 0 ? readUintBE(avifBytes, lp, offSize) : 0;
      lp += offSize;
      const length = lenSize > 0 ? readUintBE(avifBytes, lp, lenSize) : 0;
      lp += lenSize;
      extents.push({ idx, offset, length });
    }
    if (!oldExifItemIds.has(itemId)) {
      parsedIlocItems.push({ itemId, constructionMethod, dataRefIndex, baseOffset, extents });
    }
  }

  // Build or update `iref` with `cdsc` (Exif -> primaryItemId)
  const existingIrefBox = subBoxes.find((b) => b.type === 'iref');
  const irefUseLarge = exifItemId > 0xffff || primaryItemId > 0xffff;
  const irefIdBytes = irefUseLarge ? 4 : 2;
  const cdscBody = new Uint8Array(irefIdBytes + 2 + irefIdBytes);
  writeUintBE(cdscBody, 0, irefIdBytes, exifItemId);
  writeUint16BE(cdscBody, irefIdBytes, 1);
  writeUintBE(cdscBody, irefIdBytes + 2, irefIdBytes, primaryItemId);
  const cdscBox = buildIsoBox('cdsc', cdscBody);

  let newIrefBox: Uint8Array;
  if (existingIrefBox) {
    const irefVer = avifBytes[existingIrefBox.start + existingIrefBox.headerSize];
    const refIdBytes = irefVer === 0 ? 2 : 4;
    const existingRefSubBoxes = parseIsoBoxes(
      avifBytes,
      existingIrefBox.start + existingIrefBox.headerSize + 4,
      existingIrefBox.end
    );
    const keptRefSlices: Uint8Array[] = [];
    for (const refBox of existingRefSubBoxes) {
      const fromIdPos = refBox.start + refBox.headerSize;
      const fromId =
        refBox.type === 'cdsc' && fromIdPos + refIdBytes <= refBox.end
          ? readUintBE(avifBytes, fromIdPos, refIdBytes)
          : -1;
      if (!oldExifItemIds.has(fromId)) {
        keptRefSlices.push(avifBytes.subarray(refBox.start, refBox.end));
      }
    }
    newIrefBox = buildIsoFullBox(
      'iref',
      irefVer,
      0,
      concatBytes([...keptRefSlices, cdscBox])
    );
  } else {
    newIrefBox = buildIsoFullBox('iref', irefUseLarge ? 1 : 0, 0, cdscBox);
  }

  // Fold baseOffset into extent.offset for file-offset items (constructionMethod === 0)
  // and enforce 4-byte offset/length + 0-byte baseOffset so ComfyUI's simplified parseIlocBox
  // (which reads extent_offset/extent_length via getUint32) always parses exact offsets.
  for (const item of parsedIlocItems) {
    if (item.constructionMethod === 0 && item.baseOffset > 0) {
      for (const ext of item.extents) {
        ext.offset += item.baseOffset;
      }
      item.baseOffset = 0;
    }
  }

  // Compute new `iloc` box size before calculating exact byte shift
  const outIlocVer = useV3 ? 2 : ilocVer;
  const outItemIdSize = outIlocVer < 2 ? 2 : 4;
  const outOffSize = 4;
  const outLenSize = 4;
  const outBaseOffSize = parsedIlocItems.some((it) => it.baseOffset > 0) ? 4 : 0;
  const outIdxSize = outIlocVer === 1 || outIlocVer === 2 ? idxSize : 0;

  const newIlocItems: IlocItem[] = [
    ...parsedIlocItems,
    {
      itemId: exifItemId,
      constructionMethod: 0,
      dataRefIndex: 0,
      baseOffset: 0,
      extents: [{ idx: 0, offset: 0, length: exifPayload.length }], // offset patched below
    },
  ];

  const calcIlocBodySize = () => {
    let size = 2 + (outIlocVer < 2 ? 2 : 4);
    for (const item of newIlocItems) {
      size += outItemIdSize;
      if (outIlocVer === 1 || outIlocVer === 2) size += 2;
      size += 2 + outBaseOffSize + 2;
      size += item.extents.length * (outIdxSize + outOffSize + outLenSize);
    }
    return size;
  };

  const newIlocBoxSize = 12 + calcIlocBodySize();

  // Assemble new `meta` box children
  const metaChildren: Uint8Array[] = [];
  let addedIref = false;
  for (const sb of subBoxes) {
    if (sb.type === 'iinf') {
      metaChildren.push(newIinfBox);
    } else if (sb.type === 'iloc') {
      // placeholder length accounted for via newIlocBoxSize
      metaChildren.push(new Uint8Array(newIlocBoxSize));
    } else if (sb.type === 'iref') {
      metaChildren.push(newIrefBox);
      addedIref = true;
    } else {
      metaChildren.push(avifBytes.subarray(sb.start, sb.end));
    }
  }
  if (!addedIref) {
    metaChildren.push(newIrefBox);
  }

  const newMetaSize = 12 + metaChildren.reduce((s, c) => s + c.length, 0);
  const metaDelta = newMetaSize - metaBox.size;

  // Determine offset shift for items pointing at or after mdat (when meta precedes mdat)
  const metaBeforeMdat = metaBox.start < mdatBox.start;
  const shiftIfNeeded = (fileOff: number): number => {
    if (metaBeforeMdat && fileOff >= metaBox.end) {
      return fileOff + metaDelta;
    }
    return fileOff;
  };

  // New mdat box (original mdat contents + exifPayload at the end)
  const mdatBody = avifBytes.subarray(mdatBox.start + mdatBox.headerSize, mdatBox.end);
  const newMdatPayloadStartInFile =
    mdatBox.start + (metaBeforeMdat ? metaDelta : 0) + 8; // standard 8-byte mdat header
  const mdatHeaderDelta = 8 - mdatBox.headerSize;
  const exifOffsetInFile = newMdatPayloadStartInFile + mdatBody.length;

  // Shift all existing iloc items pointing to mdat payload
  for (let i = 0; i < newIlocItems.length - 1; i++) {
    const item = newIlocItems[i];
    if (item.constructionMethod === 0) {
      if (item.baseOffset > 0) {
        item.baseOffset = shiftIfNeeded(item.baseOffset) + (item.baseOffset >= mdatBox.start ? mdatHeaderDelta : 0);
      } else {
        for (const ext of item.extents) {
          if (ext.offset > 0) {
            const isInMdat = ext.offset >= mdatBox.start && ext.offset < mdatBox.end;
            ext.offset = shiftIfNeeded(ext.offset) + (isInMdat ? mdatHeaderDelta : 0);
          }
        }
      }
    }
  }
  // Set exact file offset for our appended Exif item
  newIlocItems[newIlocItems.length - 1].extents[0].offset = exifOffsetInFile;

  // Serialize `iloc`
  const ilocBody = new Uint8Array(calcIlocBodySize());
  let op = 0;
  ilocBody[op++] = ((outOffSize & 0xf) << 4) | (outLenSize & 0xf);
  ilocBody[op++] = ((outBaseOffSize & 0xf) << 4) | (outIdxSize & 0xf);
  if (outIlocVer < 2) {
    writeUint16BE(ilocBody, op, newIlocItems.length);
    op += 2;
  } else {
    writeUint32BE(ilocBody, op, newIlocItems.length);
    op += 4;
  }

  for (const item of newIlocItems) {
    writeUintBE(ilocBody, op, outItemIdSize, item.itemId);
    op += outItemIdSize;
    if (outIlocVer === 1 || outIlocVer === 2) {
      ilocBody[op++] = 0;
      ilocBody[op++] = item.constructionMethod & 0x0f;
    }
    writeUint16BE(ilocBody, op, item.dataRefIndex);
    op += 2;
    if (outBaseOffSize > 0) {
      writeUintBE(ilocBody, op, outBaseOffSize, item.baseOffset);
      op += outBaseOffSize;
    }
    writeUint16BE(ilocBody, op, item.extents.length);
    op += 2;
    for (const ext of item.extents) {
      if (outIdxSize > 0) {
        writeUintBE(ilocBody, op, outIdxSize, ext.idx);
        op += outIdxSize;
      }
      writeUintBE(ilocBody, op, outOffSize, ext.offset);
      op += outOffSize;
      writeUintBE(ilocBody, op, outLenSize, ext.length);
      op += outLenSize;
    }
  }

  const finalIlocBox = buildIsoFullBox('iloc', outIlocVer, 0, ilocBody);

  // Replace placeholder iloc in metaChildren
  const finalMetaChildren = metaChildren.map((child, idx) =>
    subBoxes[idx]?.type === 'iloc' ? finalIlocBox : child
  );
  // Find exact index if iloc wasn't at same index
  let ilocIdx = 0;
  for (const sb of subBoxes) {
    if (sb.type === 'iloc') break;
    ilocIdx++;
  }
  if (ilocIdx < finalMetaChildren.length) {
    finalMetaChildren[ilocIdx] = finalIlocBox;
  }

  const finalMetaBox = buildIsoFullBox('meta', 0, 0, concatBytes(finalMetaChildren));
  const finalMdatBox = buildIsoBox('mdat', concatBytes([mdatBody, exifPayload]));

  const outBoxes: Uint8Array[] = [];
  for (const tb of topBoxes) {
    if (tb.type === 'ftyp') {
      const ftypSlice = avifBytes.slice(tb.start, tb.end);
      // ComfyUI's AVIF metadata parser strictly requires major brand 'avif' (bytes 8..12)
      if (ftypSlice.length >= 12) {
        const major = readAscii(ftypSlice, 8, 4);
        if (major === 'mif1' || major === 'avis') {
          writeAscii(ftypSlice, 8, 'avif');
        }
      }
      outBoxes.push(ftypSlice);
    } else if (tb.type === 'meta') {
      outBoxes.push(finalMetaBox);
    } else if (tb.type === 'mdat') {
      outBoxes.push(finalMdatBox);
    } else {
      outBoxes.push(avifBytes.subarray(tb.start, tb.end));
    }
  }

  return concatBytes(outBoxes);
}

// ------------------- Unified Extractor & 1:1 Verifier -------------------

export function extractComfyMetadata(
  bytes: Uint8Array,
  filename?: string
): { format: SourceFormat; metadata: ComfyMetadata } {
  const format = detectSourceFormat(bytes, filename);
  switch (format) {
    case 'png':
      return { format, metadata: extractPngMetadata(bytes) };
    case 'jpeg':
      return { format, metadata: extractJpegMetadata(bytes) };
    case 'webp':
      return { format, metadata: extractWebpMetadata(bytes) };
    case 'avif':
      return { format, metadata: extractAvifMetadata(bytes) };
    default:
      return {
        format,
        metadata: finalizeMetadata({ extraTextChunks: {}, rawContainer: 'Unknown' }),
      };
  }
}

export function verifyConvertedMetadata1To1(
  source: ComfyMetadata,
  target: ComfyMetadata,
  targetFormat: TargetFormat
): { verified: boolean; warningMessage?: string } {
  const mismatches: string[] = [];

  if (source.hasWorkflow) {
    if (target.workflowJson !== source.workflowJson) {
      mismatches.push('workflow');
    }
  }
  if (source.hasPrompt) {
    if (target.promptJson !== source.promptJson) {
      mismatches.push('prompt');
    }
  }
  if (source.parameters) {
    if (target.parameters !== source.parameters) {
      mismatches.push('parameters');
    }
  }

  for (const [key, val] of Object.entries(source.extraTextChunks)) {
    if (key === 'prompt' || key === 'workflow' || key === 'parameters') continue;
    if (target.extraTextChunks[key] !== val) {
      mismatches.push(`extra:${key}`);
      break;
    }
  }

  const expectedTs = resolveCanonicalTimestamps(source.timestamps);
  if (targetFormat === 'png') {
    if (expectedTs.pngTime) {
      const actual = target.timestamps?.pngTime;
      if (
        !actual ||
        actual.year !== expectedTs.pngTime.year ||
        actual.month !== expectedTs.pngTime.month ||
        actual.day !== expectedTs.pngTime.day ||
        actual.hour !== expectedTs.pngTime.hour ||
        actual.minute !== expectedTs.pngTime.minute ||
        actual.second !== expectedTs.pngTime.second
      ) {
        mismatches.push('png-tIME');
      }
    }
    if (expectedTs.exifDateTime) {
      if (
        target.timestamps?.exifDateTime !== expectedTs.exifDateTime ||
        target.timestamps?.exifDateTimeOriginal !== expectedTs.exifDateTimeOriginal ||
        target.timestamps?.exifDateTimeDigitized !== expectedTs.exifDateTimeDigitized
      ) {
        mismatches.push('exif-dates');
      }
    }
  } else {
    if (expectedTs.exifDateTime) {
      if (
        target.timestamps?.exifDateTime !== expectedTs.exifDateTime ||
        target.timestamps?.exifDateTimeOriginal !== expectedTs.exifDateTimeOriginal ||
        target.timestamps?.exifDateTimeDigitized !== expectedTs.exifDateTimeDigitized
      ) {
        mismatches.push('exif-dates');
      }
    }
  }

  if (mismatches.length === 0) {
    return { verified: true };
  }

  return {
    verified: false,
    warningMessage: `1:1 metadata verification mismatch (${mismatches.join(', ')}); inspect output before removing source.`,
  };
}

function normalizeSidecarText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\0/g, '')
    .trim();
}

export function mergeSidecarMetadata(
  metadata: ComfyMetadata,
  sidecars: { txt?: string; info?: string }
): ComfyMetadata {
  const txt = sidecars.txt ? normalizeSidecarText(sidecars.txt) : '';
  const info = sidecars.info ? normalizeSidecarText(sidecars.info) : '';
  if (!txt && !info) return metadata;

  let changed = false;
  let parameters = metadata.parameters;
  const extraTextChunks: Record<string, string> = {
    ...metadata.extraTextChunks,
  };

  if (txt) {
    if (!parameters) {
      parameters = txt;
      changed = true;
    } else if (parameters !== txt && extraTextChunks.sidecar_txt !== txt) {
      extraTextChunks.sidecar_txt = txt;
      changed = true;
    }
  }

  if (info) {
    if (!parameters) {
      parameters = info;
      changed = true;
    } else if (parameters !== info && extraTextChunks.info_txt !== info) {
      extraTextChunks.info_txt = info;
      changed = true;
    }
  }

  if (!changed) return metadata;

  const rawContainer = metadata.rawContainer.includes('+ TXT')
    ? metadata.rawContainer
    : `${metadata.rawContainer} + TXT`;

  return finalizeMetadata({
    workflowJson: metadata.workflowJson,
    promptJson: metadata.promptJson,
    parameters,
    extraTextChunks,
    timestamps: metadata.timestamps,
    rawContainer,
  });
}
