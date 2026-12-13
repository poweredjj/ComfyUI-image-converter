const textEncoder = new TextEncoder();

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

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(ms: number): { dosTime: number; dosDate: number } {
  const d = new Date(ms || Date.now());
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function writeU16LE(buf: Uint8Array, pos: number, val: number): void {
  buf[pos] = val & 0xff;
  buf[pos + 1] = (val >>> 8) & 0xff;
}

function writeU32LE(buf: Uint8Array, pos: number, val: number): void {
  buf[pos] = val & 0xff;
  buf[pos + 1] = (val >>> 8) & 0xff;
  buf[pos + 2] = (val >>> 16) & 0xff;
  buf[pos + 3] = (val >>> 24) & 0xff;
}

interface CdRecord {
  nameBytes: Uint8Array;
  crc: number;
  size: number;
  dosTime: number;
  dosDate: number;
  localHeaderOffset: number;
}

export type ZipWorkerRequest =
  | { id: number; type: 'init' }
  | {
      id: number;
      type: 'add';
      path: string;
      buffer: ArrayBuffer;
      lastModified: number;
    }
  | { id: number; type: 'finalize' }
  | { id: number; type: 'abort' };

export type ZipWorkerResponse =
  | { id: number; type: 'init'; ok: true }
  | { id: number; type: 'add'; ok: true; entriesCount: number; writtenPath: string }
  | {
      id: number;
      type: 'finalize';
      ok: true;
      blob: Blob;
      entriesCount: number;
      writtenPaths: string[];
    }
  | { id: number; type: 'abort'; ok: true }
  | { id: number; type: ZipWorkerRequest['type']; ok: false; error: string };

let chunks: Uint8Array[] = [];
let cdRecords: CdRecord[] = [];
let usedPaths = new Set<string>();
let writtenPaths: string[] = [];
let currentOffset = 0;

function resetState(): void {
  chunks = [];
  cdRecords = [];
  usedPaths = new Set<string>();
  writtenPaths = [];
  currentOffset = 0;
}

function normalizeZipPath(rawPath: string): string {
  const replaced = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts: string[] = [];
  for (const seg of replaced.split('/')) {
    if (!seg || seg === '.' || seg === '..') continue;
    parts.push(seg);
  }
  return parts.join('/') || 'image.bin';
}

function deduplicatePath(rawPath: string): string {
  const clean = normalizeZipPath(rawPath);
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
  while (usedPaths.has(`${dir}${stem} (${counter})${ext}`)) {
    counter++;
  }
  const unique = `${dir}${stem} (${counter})${ext}`;
  usedPaths.add(unique);
  return unique;
}

self.onmessage = (event: MessageEvent<ZipWorkerRequest>) => {
  const msg = event.data;

  try {
    if (msg.type === 'init') {
      resetState();
      const res: ZipWorkerResponse = { id: msg.id, type: 'init', ok: true };
      (self as unknown as Worker).postMessage(res);
      return;
    }

    if (msg.type === 'abort') {
      resetState();
      const res: ZipWorkerResponse = { id: msg.id, type: 'abort', ok: true };
      (self as unknown as Worker).postMessage(res);
      return;
    }

    if (msg.type === 'add') {
      const data = new Uint8Array(msg.buffer);
      const uniquePath = deduplicatePath(msg.path);
      const nameBytes = textEncoder.encode(uniquePath);
      const crc = crc32(data);
      const { dosTime, dosDate } = toDosTimeDate(msg.lastModified);

      // Local File Header (30 bytes + filename), compression method = 0 (STORE, no deflate overhead)
      const lfh = new Uint8Array(30 + nameBytes.length);
      writeU32LE(lfh, 0, 0x04034b50);
      writeU16LE(lfh, 4, 20); // version needed 2.0
      writeU16LE(lfh, 6, 0x0800); // UTF-8 filename flag
      writeU16LE(lfh, 8, 0); // method 0 = STORE (fastest possible, zero re-compression)
      writeU16LE(lfh, 10, dosTime);
      writeU16LE(lfh, 12, dosDate);
      writeU32LE(lfh, 14, crc);
      writeU32LE(lfh, 18, data.length);
      writeU32LE(lfh, 22, data.length);
      writeU16LE(lfh, 26, nameBytes.length);
      writeU16LE(lfh, 28, 0);
      lfh.set(nameBytes, 30);

      cdRecords.push({
        nameBytes,
        crc,
        size: data.length,
        dosTime,
        dosDate,
        localHeaderOffset: currentOffset,
      });
      writtenPaths.push(uniquePath);

      chunks.push(lfh, data);
      currentOffset += lfh.length + data.length;

      const res: ZipWorkerResponse = {
        id: msg.id,
        type: 'add',
        ok: true,
        entriesCount: cdRecords.length,
        writtenPath: uniquePath,
      };
      (self as unknown as Worker).postMessage(res);
      return;
    }

    if (msg.type === 'finalize') {
      const cdOffset = currentOffset;
      let cdSize = 0;
      for (const rec of cdRecords) {
        cdSize += 46 + rec.nameBytes.length;
      }

      const cdBuf = new Uint8Array(cdSize + 22);
      let p = 0;

      for (const rec of cdRecords) {
        writeU32LE(cdBuf, p, 0x02014b50);
        writeU16LE(cdBuf, p + 4, 20); // version made by
        writeU16LE(cdBuf, p + 6, 20); // version needed
        writeU16LE(cdBuf, p + 8, 0x0800); // UTF-8 filename
        writeU16LE(cdBuf, p + 10, 0); // STORE
        writeU16LE(cdBuf, p + 12, rec.dosTime);
        writeU16LE(cdBuf, p + 14, rec.dosDate);
        writeU32LE(cdBuf, p + 16, rec.crc);
        writeU32LE(cdBuf, p + 20, rec.size);
        writeU32LE(cdBuf, p + 24, rec.size);
        writeU16LE(cdBuf, p + 28, rec.nameBytes.length);
        writeU16LE(cdBuf, p + 30, 0);
        writeU16LE(cdBuf, p + 32, 0);
        writeU16LE(cdBuf, p + 34, 0);
        writeU16LE(cdBuf, p + 36, 0);
        writeU32LE(cdBuf, p + 38, 0);
        writeU32LE(cdBuf, p + 42, rec.localHeaderOffset);
        cdBuf.set(rec.nameBytes, p + 46);
        p += 46 + rec.nameBytes.length;
      }

      // End of Central Directory (22 bytes)
      writeU32LE(cdBuf, p, 0x06054b50);
      writeU16LE(cdBuf, p + 4, 0);
      writeU16LE(cdBuf, p + 6, 0);
      writeU16LE(cdBuf, p + 8, cdRecords.length & 0xffff);
      writeU16LE(cdBuf, p + 10, cdRecords.length & 0xffff);
      writeU32LE(cdBuf, p + 12, cdSize);
      writeU32LE(cdBuf, p + 16, cdOffset);
      writeU16LE(cdBuf, p + 20, 0);

      chunks.push(cdBuf);
      const blob = new Blob(
        chunks.map((chunk) => chunk.buffer as ArrayBuffer),
        { type: 'application/zip' }
      );
      const entriesCount = cdRecords.length;
      const finalWrittenPaths = [...writtenPaths];
      resetState();

      const res: ZipWorkerResponse = {
        id: msg.id,
        type: 'finalize',
        ok: true,
        blob,
        entriesCount,
        writtenPaths: finalWrittenPaths,
      };
      (self as unknown as Worker).postMessage(res);
    }
  } catch (err) {
    const res: ZipWorkerResponse = {
      id: msg.id,
      type: msg.type,
      ok: false,
      error: err instanceof Error ? err.message : 'ZIP worker error',
    };
    (self as unknown as Worker).postMessage(res);
  }
};
