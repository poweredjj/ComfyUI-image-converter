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
  queryPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
}

interface FileSystemDirectoryHandleLike {
  kind: 'directory';
  name: string;
  values?: () => AsyncIterable<FileSystemFileHandleLike | FileSystemDirectoryHandleLike>;
  entries?: () => AsyncIterable<[string, FileSystemFileHandleLike | FileSystemDirectoryHandleLike]>;
  queryPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
}

type FileSystemHandleLike =
  | FileSystemFileHandleLike
  | FileSystemDirectoryHandleLike;

type DataTransferItemWithHandle = DataTransferItem & {
  getAsFileSystemHandle?: () => Promise<FileSystemHandleLike | null>;
};

export interface ScanDiagnostics {
  types: string[];
  itemCount: number;
  fileItemCount: number;
  filesLength: number;
  directoryNames: string[];
  entryDirectoryCount: number;
  entryFilesFound: number;
  entryReadErrors: string[];
  handleDirectoryCount: number;
  handleFilesFound: number;
  handleErrors: string[];
  directFilesCount: number;
  fallbackFilesCount: number;
  discoveredImages: number;
  discoveredTextFiles: number;
  unsupportedFiles: number;
  zeroByteFiles: number;
  fileReadErrors: string[];
}

export interface CapturedDataTransferItem {
  kind: string;
  type: string;
  entry: FileSystemEntry | null;
  entryError: string | null;
  handlePromise: Promise<{ handle: FileSystemHandleLike | null; error: string | null }> | null;
  directFile: File | null;
  directFileError: string | null;
}

export interface CapturedDataTransferSnapshot {
  types: string[];
  items: CapturedDataTransferItem[];
  files: File[];
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.name && err.message
      ? `${err.name}: ${err.message}`
      : err.message || err.name;
  }
  return String(err);
}

function pushUniqueBounded(target: string[], value: string, limit = 12): void {
  if (!value || target.length >= limit || target.includes(value)) return;
  target.push(value);
}

export function captureDataTransferSnapshot(
  dataTransfer: DataTransfer
): CapturedDataTransferSnapshot {
  const types = Array.from(dataTransfer.types || []);
  const rawItems = Array.from(dataTransfer.items || []);
  const capturedItems: CapturedDataTransferItem[] = [];

  for (const item of rawItems) {
    if (item.kind !== 'file') continue;

    let entry: FileSystemEntry | null = null;
    let entryError: string | null = null;
    try {
      if (typeof item.webkitGetAsEntry === 'function') {
        entry = item.webkitGetAsEntry();
      }
    } catch (err) {
      entry = null;
      entryError = formatError(err);
    }

    let handlePromise: Promise<{
      handle: FileSystemHandleLike | null;
      error: string | null;
    }> | null = null;
    try {
      const withHandle = item as DataTransferItemWithHandle;
      if (typeof withHandle.getAsFileSystemHandle === 'function') {
        handlePromise = withHandle
          .getAsFileSystemHandle()
          .then((handle) => ({ handle, error: null }))
          .catch((err) => ({ handle: null, error: formatError(err) }));
      }
    } catch (err) {
      handlePromise = Promise.resolve({
        handle: null,
        error: formatError(err),
      });
    }

    let directFile: File | null = null;
    let directFileError: string | null = null;
    try {
      if (!entry?.isDirectory && typeof item.getAsFile === 'function') {
        directFile = item.getAsFile();
      }
    } catch (err) {
      directFile = null;
      directFileError = formatError(err);
    }

    capturedItems.push({
      kind: item.kind,
      type: item.type,
      entry,
      entryError,
      handlePromise,
      directFile,
      directFileError,
    });
  }

  const files = Array.from(dataTransfer.files || []);
  return { types, items: capturedItems, files };
}

function readEntriesBatch(
  reader: FileSystemDirectoryReader
): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    reader.readEntries(resolve, reject);
  });
}

async function readAllDirectoryEntries(
  dirEntry: FileSystemDirectoryEntry,
  diagnostics: ScanDiagnostics
): Promise<FileSystemEntry[]> {
  try {
    const reader = dirEntry.createReader();
    const all: FileSystemEntry[] = [];
    while (true) {
      let batch: FileSystemEntry[];
      try {
        batch = await readEntriesBatch(reader);
      } catch (err) {
        pushUniqueBounded(
          diagnostics.entryReadErrors,
          `${dirEntry.name || 'folder'}: ${formatError(err)}`
        );
        break;
      }
      if (!batch || batch.length === 0) break;
      all.push(...batch);
    }
    return all;
  } catch (err) {
    pushUniqueBounded(
      diagnostics.entryReadErrors,
      `${dirEntry.name || 'folder'}: ${formatError(err)}`
    );
    return [];
  }
}

function getFileFromEntry(
  fileEntry: FileSystemFileEntry,
  diagnostics: ScanDiagnostics
): Promise<File | null> {
  return new Promise((resolve) => {
    try {
      fileEntry.file(
        (file) => resolve(file),
        (err) => {
          pushUniqueBounded(
            diagnostics.fileReadErrors,
            `${fileEntry.name}: ${formatError(err)}`
          );
          resolve(null);
        }
      );
    } catch (err) {
      pushUniqueBounded(
        diagnostics.fileReadErrors,
        `${fileEntry.name}: ${formatError(err)}`
      );
      resolve(null);
    }
  });
}

export interface ScanDataTransferOptions {
  onFound?: (count: number, currentName: string) => void;
  onFile?: (discovered: DiscoveredFile) => void;
  onTextFile?: (discovered: DiscoveredFile) => void;
  onDiagnostics?: (diagnostics: ScanDiagnostics) => void;
  signal?: AbortSignal;
}

interface EmitContext {
  out: DiscoveredFile[];
  seenImageKeys: Set<string>;
  seenTextKeys: Set<string>;
  textCount: number;
  diagnostics: ScanDiagnostics;
  options?: ScanDataTransferOptions;
}

function emitDiscoveredFile(
  file: File | null | undefined,
  relativePath: string,
  ctx: EmitContext
): void {
  if (!file || ctx.options?.signal?.aborted) return;
  if (file.size === 0) {
    ctx.diagnostics.zeroByteFiles++;
    if (!file.name.includes('.') && file.type === '') {
      pushUniqueBounded(ctx.diagnostics.directoryNames, file.name);
    }
    return;
  }

  const cleanRel = relativePath.replace(/^\/+/, '') || file.name;
  const dedupKey = `${cleanRel.toLowerCase()}|${file.size}|${file.lastModified}`;

  if (isSupportedImageFile(file)) {
    if (ctx.seenImageKeys.has(dedupKey)) return;
    ctx.seenImageKeys.add(dedupKey);
    ctx.diagnostics.discoveredImages++;
    const item: DiscoveredFile = { file, relativePath: cleanRel };
    ctx.out.push(item);
    ctx.options?.onFile?.(item);
    ctx.options?.onFound?.(ctx.out.length, file.name);
  } else if (isSidecarTextFile(file)) {
    if (ctx.seenTextKeys.has(dedupKey)) return;
    ctx.seenTextKeys.add(dedupKey);
    ctx.textCount++;
    ctx.diagnostics.discoveredTextFiles++;
    ctx.options?.onTextFile?.({ file, relativePath: cleanRel });
  } else {
    ctx.diagnostics.unsupportedFiles++;
  }
}

async function walkEntry(
  entry: FileSystemEntry,
  parentPath: string,
  ctx: EmitContext
): Promise<void> {
  if (ctx.options?.signal?.aborted) return;

  if (entry.isFile) {
    const file = await getFileFromEntry(
      entry as FileSystemFileEntry,
      ctx.diagnostics
    );
    if (!file || ctx.options?.signal?.aborted) return;
    ctx.diagnostics.entryFilesFound++;
    const rel = parentPath ? `${parentPath}/${file.name}` : file.name;
    emitDiscoveredFile(file, rel, ctx);
    return;
  }

  if (entry.isDirectory) {
    const dirEntry = entry as FileSystemDirectoryEntry;
    ctx.diagnostics.entryDirectoryCount++;
    if (!parentPath && dirEntry.name) {
      pushUniqueBounded(ctx.diagnostics.directoryNames, dirEntry.name);
    }
    const nextPath = parentPath ? `${parentPath}/${dirEntry.name}` : dirEntry.name;
    const children = await readAllDirectoryEntries(dirEntry, ctx.diagnostics);
    for (const child of children) {
      if (ctx.options?.signal?.aborted) return;
      try {
        await walkEntry(child, nextPath, ctx);
      } catch (err) {
        pushUniqueBounded(
          ctx.diagnostics.entryReadErrors,
          `${child.name || nextPath}: ${formatError(err)}`
        );
      }
    }
  }
}

async function ensureHandleReadPermission(
  handle: FileSystemHandleLike,
  diagnostics: ScanDiagnostics
): Promise<boolean> {
  try {
    if (typeof handle.queryPermission === 'function') {
      const current = await handle.queryPermission({ mode: 'read' });
      if (current === 'granted') return true;
      if (typeof handle.requestPermission === 'function') {
        const next = await handle.requestPermission({ mode: 'read' });
        if (next === 'granted') return true;
        pushUniqueBounded(
          diagnostics.handleErrors,
          `${handle.name || 'folder'}: permission ${next}`
        );
        return false;
      }
      pushUniqueBounded(
        diagnostics.handleErrors,
        `${handle.name || 'folder'}: permission ${current}`
      );
      return false;
    }
    return true;
  } catch (err) {
    pushUniqueBounded(
      diagnostics.handleErrors,
      `${handle.name || 'folder'}: ${formatError(err)}`
    );
    return false;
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
      ctx.diagnostics.handleFilesFound++;
      const rel = parentPath ? `${parentPath}/${file.name}` : file.name;
      emitDiscoveredFile(file, rel, ctx);
    } catch (err) {
      pushUniqueBounded(
        ctx.diagnostics.fileReadErrors,
        `${handle.name}: ${formatError(err)}`
      );
    }
    return;
  }

  if (handle.kind === 'directory') {
    ctx.diagnostics.handleDirectoryCount++;
    if (!parentPath && handle.name) {
      pushUniqueBounded(ctx.diagnostics.directoryNames, handle.name);
    }
    const allowed = await ensureHandleReadPermission(handle, ctx.diagnostics);
    if (!allowed) return;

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
        } catch (err) {
          pushUniqueBounded(
            ctx.diagnostics.handleErrors,
            `${child.name || nextPath}: ${formatError(err)}`
          );
        }
      }
    } catch (err) {
      pushUniqueBounded(
        diagnosticsErrorTarget(ctx.diagnostics),
        `${handle.name || 'folder'}: ${formatError(err)}`
      );
    }
  }
}

function diagnosticsErrorTarget(diagnostics: ScanDiagnostics): string[] {
  return diagnostics.handleErrors;
}

export async function scanCapturedDataTransfer(
  snapshot: CapturedDataTransferSnapshot,
  optionsOrOnFound?: ScanDataTransferOptions | ((count: number, currentName: string) => void)
): Promise<DiscoveredFile[]> {
  const options: ScanDataTransferOptions =
    typeof optionsOrOnFound === 'function'
      ? { onFound: optionsOrOnFound }
      : optionsOrOnFound || {};

  const diagnostics: ScanDiagnostics = {
    types: snapshot.types,
    itemCount: snapshot.items.length,
    fileItemCount: snapshot.items.length,
    filesLength: snapshot.files.length,
    directoryNames: [],
    entryDirectoryCount: 0,
    entryFilesFound: 0,
    entryReadErrors: [],
    handleDirectoryCount: 0,
    handleFilesFound: 0,
    handleErrors: [],
    directFilesCount: 0,
    fallbackFilesCount: 0,
    discoveredImages: 0,
    discoveredTextFiles: 0,
    unsupportedFiles: 0,
    zeroByteFiles: 0,
    fileReadErrors: [],
  };

  const ctx: EmitContext = {
    out: [],
    seenImageKeys: new Set<string>(),
    seenTextKeys: new Set<string>(),
    textCount: 0,
    diagnostics,
    options,
  };

  for (const cap of snapshot.items) {
    if (options.signal?.aborted) break;
    if (cap.entryError) {
      pushUniqueBounded(diagnostics.entryReadErrors, cap.entryError);
    }
    if (cap.directFileError) {
      pushUniqueBounded(diagnostics.fileReadErrors, cap.directFileError);
    }

    const prevCount = ctx.out.length + ctx.textCount;

    if (cap.entry) {
      try {
        await walkEntry(cap.entry, '', ctx);
      } catch (err) {
        pushUniqueBounded(diagnostics.entryReadErrors, formatError(err));
      }
    }

    if (
      !options.signal?.aborted &&
      ctx.out.length + ctx.textCount === prevCount &&
      cap.handlePromise
    ) {
      try {
        const { handle, error } = await cap.handlePromise;
        if (error) {
          pushUniqueBounded(diagnostics.handleErrors, error);
        }
        if (handle) {
          await walkFileSystemHandle(handle, '', ctx);
        }
      } catch (err) {
        pushUniqueBounded(diagnostics.handleErrors, formatError(err));
      }
    }

    if (
      !options.signal?.aborted &&
      ctx.out.length + ctx.textCount === prevCount &&
      cap.directFile
    ) {
      diagnostics.directFilesCount++;
      const rel =
        (cap.directFile as File & { webkitRelativePath?: string })
          .webkitRelativePath || cap.directFile.name;
      emitDiscoveredFile(cap.directFile, rel, ctx);
    }
  }

  // Fallback for browsers or drop sources that populate dataTransfer.files only
  if (!options.signal?.aborted && ctx.out.length + ctx.textCount === 0) {
    for (const file of snapshot.files) {
      if (options.signal?.aborted) break;
      diagnostics.fallbackFilesCount++;
      const rel =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
        file.name;
      emitDiscoveredFile(file, rel, ctx);
    }
  }

  options.onDiagnostics?.(diagnostics);
  return ctx.out;
}

export async function scanDataTransfer(
  dataTransfer: DataTransfer,
  optionsOrOnFound?: ScanDataTransferOptions | ((count: number, currentName: string) => void)
): Promise<DiscoveredFile[]> {
  const snapshot = captureDataTransferSnapshot(dataTransfer);
  return scanCapturedDataTransfer(snapshot, optionsOrOnFound);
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
