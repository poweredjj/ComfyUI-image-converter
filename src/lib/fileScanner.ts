import type { TargetFormat } from '../types/converter';

const SUPPORTED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif']);

export function isSupportedImageFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  for (const ext of SUPPORTED_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return (
    file.type === 'image/png' ||
    file.type === 'image/jpeg' ||
    file.type === 'image/webp' ||
    file.type === 'image/avif'
  );
}

export function isSidecarTextFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return lower.endsWith('.txt') || file.type === 'text/plain';
}

export interface DiscoveredFile {
  file: File;
  relativePath: string;
}

export interface SidecarTextRecord {
  relativePath: string;
  dir: string;
  targetStem: string;
  kind: 'txt' | 'info';
  content: string;
}

export function normalizeSidecarPathInfo(rawPath: string): {
  dir: string;
  baseLower: string;
  stemLower: string;
} {
  const clean = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lastSlash = clean.lastIndexOf('/');
  const dir = lastSlash >= 0 ? clean.slice(0, lastSlash).toLowerCase() : '';
  const baseLower = (lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean).toLowerCase();
  const dot = baseLower.lastIndexOf('.');
  const stemLower = dot > 0 ? baseLower.slice(0, dot) : baseLower;
  return { dir, baseLower, stemLower };
}

export function parseSidecarRecord(
  relativePath: string,
  content: string
): SidecarTextRecord | null {
  const { dir, baseLower } = normalizeSidecarPathInfo(relativePath);
  if (!baseLower.endsWith('.txt')) return null;

  if (baseLower.endsWith('_info.txt')) {
    const targetStem = baseLower.slice(0, -'_info.txt'.length);
    if (!targetStem) return null;
    return {
      relativePath,
      dir,
      targetStem,
      kind: 'info',
      content,
    };
  }

  const targetStem = baseLower.slice(0, -'.txt'.length);
  if (!targetStem) return null;
  return {
    relativePath,
    dir,
    targetStem,
    kind: 'txt',
    content,
  };
}

export function findSidecarsForImage(
  imageRelativePath: string,
  records: Iterable<SidecarTextRecord>
): { txt?: string; info?: string } {
  const { dir: imgDir, baseLower: imgBase, stemLower: imgStem } =
    normalizeSidecarPathInfo(imageRelativePath);

  let txtSameDir: string | undefined;
  let infoSameDir: string | undefined;
  let txtFallback: string | undefined;
  let infoFallback: string | undefined;

  for (const rec of records) {
    const stemMatch =
      rec.targetStem === imgStem || rec.targetStem === imgBase;
    if (!stemMatch) continue;

    if (rec.dir === imgDir) {
      if (rec.kind === 'info') infoSameDir = rec.content;
      else txtSameDir = rec.content;
    } else if (rec.dir === '' || imgDir === '') {
      if (rec.kind === 'info') infoFallback = rec.content;
      else txtFallback = rec.content;
    }
  }

  return {
    txt: txtSameDir ?? txtFallback,
    info: infoSameDir ?? infoFallback,
  };
}

interface FileSystemFileHandleLike {
  kind: 'file';
  name: string;
  getFile: () => Promise<File>;
}

interface FileSystemDirectoryHandleLike {
  kind: 'directory';
  name: string;
  values?: () => AsyncIterable<FileSystemFileHandleLike | FileSystemDirectoryHandleLike>;
  entries?: () => AsyncIterable<[string, FileSystemFileHandleLike | FileSystemDirectoryHandleLike]>;
}

type FileSystemHandleLike =
  | FileSystemFileHandleLike
  | FileSystemDirectoryHandleLike;

type DataTransferItemWithHandle = DataTransferItem & {
  getAsFileSystemHandle?: () => Promise<FileSystemHandleLike | null>;
};

function readEntriesBatch(
  reader: FileSystemDirectoryReader
): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    reader.readEntries(resolve, reject);
  });
}

async function readAllDirectoryEntries(
  dirEntry: FileSystemDirectoryEntry
): Promise<FileSystemEntry[]> {
  try {
    const reader = dirEntry.createReader();
    const all: FileSystemEntry[] = [];
    while (true) {
      let batch: FileSystemEntry[];
      try {
        batch = await readEntriesBatch(reader);
      } catch {
        break;
      }
      if (!batch || batch.length === 0) break;
      all.push(...batch);
    }
    return all;
  } catch {
    return [];
  }
}

function getFileFromEntry(fileEntry: FileSystemFileEntry): Promise<File | null> {
  return new Promise((resolve) => {
    try {
      fileEntry.file(
        (file) => resolve(file),
        () => resolve(null)
      );
    } catch {
      resolve(null);
    }
  });
}

export interface ScanDataTransferOptions {
  onFound?: (count: number, currentName: string) => void;
  onFile?: (discovered: DiscoveredFile) => void;
  onTextFile?: (discovered: DiscoveredFile) => void;
  signal?: AbortSignal;
}

interface EmitContext {
  out: DiscoveredFile[];
  seenImageKeys: Set<string>;
  seenTextKeys: Set<string>;
  textCount: number;
  options?: ScanDataTransferOptions;
}

function emitDiscoveredFile(
  file: File | null | undefined,
  relativePath: string,
  ctx: EmitContext
): void {
  if (!file || ctx.options?.signal?.aborted) return;
  if (file.size === 0 && !file.name.includes('.')) return;

  const cleanRel = relativePath.replace(/^\/+/, '') || file.name;
  const dedupKey = `${cleanRel.toLowerCase()}|${file.size}|${file.lastModified}`;

  if (isSupportedImageFile(file)) {
    if (file.size === 0 || ctx.seenImageKeys.has(dedupKey)) return;
    ctx.seenImageKeys.add(dedupKey);
    const item: DiscoveredFile = { file, relativePath: cleanRel };
    ctx.out.push(item);
    ctx.options?.onFile?.(item);
    ctx.options?.onFound?.(ctx.out.length, file.name);
  } else if (isSidecarTextFile(file)) {
    if (ctx.seenTextKeys.has(dedupKey)) return;
    ctx.seenTextKeys.add(dedupKey);
    ctx.textCount++;
    ctx.options?.onTextFile?.({ file, relativePath: cleanRel });
  }
}

async function walkEntry(
  entry: FileSystemEntry,
  parentPath: string,
  ctx: EmitContext
): Promise<void> {
  if (ctx.options?.signal?.aborted) return;

  if (entry.isFile) {
    const file = await getFileFromEntry(entry as FileSystemFileEntry);
    if (!file || ctx.options?.signal?.aborted) return;
    const rel = parentPath ? `${parentPath}/${file.name}` : file.name;
    emitDiscoveredFile(file, rel, ctx);
    return;
  }

  if (entry.isDirectory) {
    const dirEntry = entry as FileSystemDirectoryEntry;
    const nextPath = parentPath ? `${parentPath}/${dirEntry.name}` : dirEntry.name;
    const children = await readAllDirectoryEntries(dirEntry);
    for (const child of children) {
      if (ctx.options?.signal?.aborted) return;
      try {
        await walkEntry(child, nextPath, ctx);
      } catch {
        // Continue scanning remaining directory entries
      }
    }
  }
}

async function walkFileSystemHandle(
  handle: FileSystemHandleLike,
  parentPath: string,
  ctx: EmitContext
): Promise<void> {
  if (ctx.options?.signal?.aborted) return;

  if (handle.kind === 'file') {
    try {
      const file = await handle.getFile();
      if (!file || ctx.options?.signal?.aborted) return;
      const rel = parentPath ? `${parentPath}/${file.name}` : file.name;
      emitDiscoveredFile(file, rel, ctx);
    } catch {
      // Skip unreadable file handle
    }
    return;
  }

  if (handle.kind === 'directory') {
    const nextPath = parentPath ? `${parentPath}/${handle.name}` : handle.name;
    try {
      const iterable =
        typeof handle.values === 'function'
          ? handle.values()
          : typeof handle.entries === 'function'
            ? (async function* () {
                for await (const [, child] of handle.entries!()) {
                  yield child;
                }
              })()
            : null;
      if (!iterable) return;
      for await (const child of iterable) {
        if (ctx.options?.signal?.aborted) return;
        try {
          await walkFileSystemHandle(child, nextPath, ctx);
        } catch {
          // Continue scanning remaining entries
        }
      }
    } catch {
      // Skip unreadable directory handle
    }
  }
}

export async function scanDataTransfer(
  dataTransfer: DataTransfer,
  optionsOrOnFound?: ScanDataTransferOptions | ((count: number, currentName: string) => void)
): Promise<DiscoveredFile[]> {
  const options: ScanDataTransferOptions =
    typeof optionsOrOnFound === 'function'
      ? { onFound: optionsOrOnFound }
      : optionsOrOnFound || {};

  const ctx: EmitContext = {
    out: [],
    seenImageKeys: new Set<string>(),
    seenTextKeys: new Set<string>(),
    textCount: 0,
    options,
  };

  const items = Array.from(dataTransfer.items || []);

  // Capture FileSystemEntry, FileSystemHandle, and File handles synchronously before any await
  const capturedItems: Array<{
    entry: FileSystemEntry | null;
    handlePromise: Promise<FileSystemHandleLike | null> | null;
    directFile: File | null;
  }> = [];

  for (const item of items) {
    if (item.kind !== 'file') continue;
    let entry: FileSystemEntry | null = null;
    try {
      if (typeof item.webkitGetAsEntry === 'function') {
        entry = item.webkitGetAsEntry();
      }
    } catch {
      entry = null;
    }

    let handlePromise: Promise<FileSystemHandleLike | null> | null = null;
    try {
      const withHandle = item as DataTransferItemWithHandle;
      if (typeof withHandle.getAsFileSystemHandle === 'function') {
        handlePromise = withHandle.getAsFileSystemHandle().catch(() => null);
      }
    } catch {
      handlePromise = null;
    }

    let directFile: File | null = null;
    try {
      if (!entry?.isDirectory && typeof item.getAsFile === 'function') {
        directFile = item.getAsFile();
      }
    } catch {
      directFile = null;
    }

    capturedItems.push({ entry, handlePromise, directFile });
  }

  const fallbackFiles = Array.from(dataTransfer.files || []);

  // Walk each dropped item via FileSystemEntry first, falling back to FileSystemHandle / directFile
  for (const cap of capturedItems) {
    if (options.signal?.aborted) break;
    const prevCount = ctx.out.length + ctx.textCount;

    if (cap.entry) {
      try {
        await walkEntry(cap.entry, '', ctx);
      } catch {
        // fallback below
      }
    }

    if (
      !options.signal?.aborted &&
      ctx.out.length + ctx.textCount === prevCount &&
      cap.handlePromise
    ) {
      try {
        const handle = await cap.handlePromise;
        if (handle) {
          await walkFileSystemHandle(handle, '', ctx);
        }
      } catch {
        // fallback below
      }
    }

    if (
      !options.signal?.aborted &&
      ctx.out.length + ctx.textCount === prevCount &&
      cap.directFile
    ) {
      const rel =
        (cap.directFile as File & { webkitRelativePath?: string })
          .webkitRelativePath || cap.directFile.name;
      emitDiscoveredFile(cap.directFile, rel, ctx);
    }
  }

  // Fallback for browsers or drop sources that populate dataTransfer.files only
  if (!options.signal?.aborted && ctx.out.length + ctx.textCount === 0) {
    for (const file of fallbackFiles) {
      if (options.signal?.aborted) break;
      const rel =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
        file.name;
      emitDiscoveredFile(file, rel, ctx);
    }
  }

  return ctx.out;
}

export function scanFileList(fileList: FileList): DiscoveredFile[] {
  const discovered: DiscoveredFile[] = [];
  for (const file of Array.from(fileList)) {
    if (!isSupportedImageFile(file)) continue;
    const rel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    discovered.push({ file, relativePath: rel });
  }
  return discovered;
}

export function scanFileListWithSidecars(fileList: FileList): {
  images: DiscoveredFile[];
  textFiles: DiscoveredFile[];
} {
  const images: DiscoveredFile[] = [];
  const textFiles: DiscoveredFile[] = [];
  for (const file of Array.from(fileList)) {
    const rel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    if (isSupportedImageFile(file)) {
      images.push({ file, relativePath: rel });
    } else if (isSidecarTextFile(file)) {
      textFiles.push({ file, relativePath: rel });
    }
  }
  return { images, textFiles };
}

export async function readImageDimensions(
  file: File
): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      const res = { width: bmp.width, height: bmp.height };
      bmp.close();
      return res;
    } catch {
      // fallback below
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const res = { width: img.naturalWidth, height: img.naturalHeight };
      URL.revokeObjectURL(url);
      resolve(res);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

export function formatBytes(bytes: number): string {
  const abs = Math.abs(bytes);
  const sign = bytes < 0 ? '-' : '';
  if (abs < 1024) return `${sign}${abs} B`;
  const kb = abs / 1024;
  if (kb < 1024) return `${sign}${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${sign}${mb.toFixed(mb >= 100 ? 1 : 2)} MB`;
  const gb = mb / 1024;
  return `${sign}${gb.toFixed(2)} GB`;
}

export function replaceExtension(path: string, format: TargetFormat): string {
  const ext = format === 'jpeg' ? 'jpg' : format;
  const lastSlash = path.lastIndexOf('/');
  const dir = lastSlash >= 0 ? path.slice(0, lastSlash + 1) : '';
  const base = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${dir}${stem}.${ext}`;
}
