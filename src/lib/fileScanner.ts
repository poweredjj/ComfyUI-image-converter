import type {
  DiskCollisionPolicy,
  DiskDirHandleRW,
  DiskHandleRW,
  DiskItemHandles,
  TargetFormat,
} from '../types/converter';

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

export function isAvifFile(file: File): boolean {
  return file.name.toLowerCase().endsWith('.avif') || file.type === 'image/avif';
}

export function isUnderConvertedDirectory(relativePath: string): boolean {
  const norm = normalizeRelativePath(relativePath);
  if (!norm) return false;
  return norm.split('/').some((seg) => seg.toLowerCase() === '_converted');
}

export function isSidecarTextFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return lower.endsWith('.txt') || file.type === 'text/plain';
}

export function normalizeRelativePath(rawPath: string): string {
  const replaced = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts: string[] = [];
  for (const seg of replaced.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') continue;
    parts.push(seg);
  }
  return parts.join('/');
}

export function getParentDirectory(path: string): string {
  const norm = normalizeRelativePath(path);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

export function getFileNameFromPath(path: string): string {
  const norm = normalizeRelativePath(path);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export interface DiscoveredFile {
  file: File;
  relativePath: string;
  diskHandles?: DiskItemHandles;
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
  const clean = normalizeRelativePath(rawPath);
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
  const cleanRel = normalizeRelativePath(relativePath);
  const { dir, baseLower } = normalizeSidecarPathInfo(cleanRel);
  if (!baseLower.endsWith('.txt')) return null;

  if (baseLower.endsWith('_info.txt')) {
    const targetStem = baseLower.slice(0, -'_info.txt'.length);
    if (!targetStem) return null;
    return {
      relativePath: cleanRel,
      dir,
      targetStem,
      kind: 'info',
      content,
    };
  }

  const targetStem = baseLower.slice(0, -'.txt'.length);
  if (!targetStem) return null;
  return {
    relativePath: cleanRel,
    dir,
    targetStem,
    kind: 'txt',
    content,
  };
}

export function findSidecarsWithPathsForImage(
  imageRelativePath: string,
  records: Iterable<SidecarTextRecord>
): { txt?: string; info?: string; matchedPaths: string[] } {
  const { dir: imgDir, baseLower: imgBase, stemLower: imgStem } =
    normalizeSidecarPathInfo(imageRelativePath);

  let txtSameDir: SidecarTextRecord | undefined;
  let infoSameDir: SidecarTextRecord | undefined;
  let txtFallback: SidecarTextRecord | undefined;
  let infoFallback: SidecarTextRecord | undefined;

  for (const rec of records) {
    const stemMatch =
      rec.targetStem === imgStem || rec.targetStem === imgBase;
    if (!stemMatch) continue;

    if (rec.dir === imgDir) {
      if (rec.kind === 'info') infoSameDir = rec;
      else txtSameDir = rec;
    } else if (rec.dir === '' || imgDir === '') {
      if (rec.kind === 'info') infoFallback = rec;
      else txtFallback = rec;
    }
  }

  const chosenTxt = txtSameDir ?? txtFallback;
  const chosenInfo = infoSameDir ?? infoFallback;
  const matchedPaths: string[] = [];
  if (chosenTxt) matchedPaths.push(chosenTxt.relativePath);
  if (chosenInfo) matchedPaths.push(chosenInfo.relativePath);

  return {
    txt: chosenTxt?.content,
    info: chosenInfo?.content,
    matchedPaths,
  };
}

export function findSidecarsForImage(
  imageRelativePath: string,
  records: Iterable<SidecarTextRecord>
): { txt?: string; info?: string } {
  const { txt, info } = findSidecarsWithPathsForImage(imageRelativePath, records);
  return { txt, info };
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
  recompressAvif?: boolean;
  skipConvertedDirs?: boolean;
  onFound?: (count: number, currentName: string) => void;
  onFile?: (discovered: DiscoveredFile) => void;
  onTextFile?: (discovered: DiscoveredFile) => void;
  onUnsupportedFile?: (discovered: DiscoveredFile) => void;
  onDiagnostics?: (diagnostics: ScanDiagnostics) => void;
  signal?: AbortSignal;
}

interface EmitContext {
  out: DiscoveredFile[];
  seenImageKeys: Set<string>;
  seenTextKeys: Set<string>;
  seenUnsupportedKeys: Set<string>;
  textCount: number;
  unsupportedCount: number;
  diagnostics: ScanDiagnostics;
  options?: ScanDataTransferOptions;
}

function emitDiscoveredFile(
  file: File | null | undefined,
  relativePath: string,
  ctx: EmitContext,
  fromDirectoryTraversal = false
): void {
  if (!file || ctx.options?.signal?.aborted) return;

  const isFolderStub = file.size === 0 && !fromDirectoryTraversal && !file.name.includes('.') && file.type === '';
  if (isFolderStub || (file.size === 0 && isSupportedImageFile(file))) {
    ctx.diagnostics.zeroByteFiles++;
    if (!file.name.includes('.') && file.type === '') {
      pushUniqueBounded(ctx.diagnostics.directoryNames, file.name);
    }
    return;
  }

  const cleanRel = normalizeRelativePath(relativePath) || normalizeRelativePath(file.name) || file.name;
  if (ctx.options?.skipConvertedDirs !== false && isUnderConvertedDirectory(cleanRel)) {
    return;
  }
  const dedupKey = `${cleanRel.toLowerCase()}|${file.size}|${file.lastModified}`;
  const treatAvifAsUnsupported =
    ctx.options?.recompressAvif === false && isAvifFile(file);

  if (isSupportedImageFile(file) && !treatAvifAsUnsupported) {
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
    if (ctx.seenUnsupportedKeys.has(dedupKey)) return;
    ctx.seenUnsupportedKeys.add(dedupKey);
    ctx.unsupportedCount++;
    ctx.diagnostics.unsupportedFiles++;
    ctx.options?.onUnsupportedFile?.({ file, relativePath: cleanRel });
  }
}

function entrySortWeight(entry: FileSystemEntry): number {
  if (entry.isFile && entry.name.toLowerCase().endsWith('.txt')) return 0;
  if (entry.isFile) return 1;
  return 2;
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
    emitDiscoveredFile(file, rel, ctx, Boolean(parentPath));
    return;
  }

  if (entry.isDirectory) {
    const dirEntry = entry as FileSystemDirectoryEntry;
    if (
      ctx.options?.skipConvertedDirs !== false &&
      dirEntry.name.toLowerCase() === '_converted'
    ) {
      return;
    }
    ctx.diagnostics.entryDirectoryCount++;
    if (!parentPath && dirEntry.name) {
      pushUniqueBounded(ctx.diagnostics.directoryNames, dirEntry.name);
    }
    const nextPath = parentPath ? `${parentPath}/${dirEntry.name}` : dirEntry.name;
    const children = await readAllDirectoryEntries(dirEntry, ctx.diagnostics);
    // Process .txt metadata sidecars in this directory before images so sidecars load deterministically first
    children.sort((a, b) => entrySortWeight(a) - entrySortWeight(b));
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
      emitDiscoveredFile(file, rel, ctx, Boolean(parentPath));
    } catch (err) {
      pushUniqueBounded(
        ctx.diagnostics.fileReadErrors,
        `${handle.name}: ${formatError(err)}`
      );
    }
    return;
  }

  if (handle.kind === 'directory') {
    if (
      ctx.options?.skipConvertedDirs !== false &&
      handle.name.toLowerCase() === '_converted'
    ) {
      return;
    }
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
      const children: FileSystemHandleLike[] = [];
      for await (const child of iterable) {
        if (ctx.options?.signal?.aborted) return;
        children.push(child);
      }
      children.sort((a, b) => {
        const wa = a.kind === 'file' && a.name.toLowerCase().endsWith('.txt') ? 0 : a.kind === 'file' ? 1 : 2;
        const wb = b.kind === 'file' && b.name.toLowerCase().endsWith('.txt') ? 0 : b.kind === 'file' ? 1 : 2;
        return wa - wb;
      });
      for (const child of children) {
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
    seenUnsupportedKeys: new Set<string>(),
    textCount: 0,
    unsupportedCount: 0,
    diagnostics,
    options,
  };

  // Process top-level .txt files before top-level images/folders so sibling sidecars are registered early
  const orderedItems = [...snapshot.items].sort((a, b) => {
    const aTxt = a.entry?.isFile && a.entry.name.toLowerCase().endsWith('.txt') ? 0 : 1;
    const bTxt = b.entry?.isFile && b.entry.name.toLowerCase().endsWith('.txt') ? 0 : 1;
    return aTxt - bTxt;
  });

  for (const cap of orderedItems) {
    if (options.signal?.aborted) break;
    if (cap.entryError) {
      pushUniqueBounded(diagnostics.entryReadErrors, cap.entryError);
    }
    if (cap.directFileError) {
      pushUniqueBounded(diagnostics.fileReadErrors, cap.directFileError);
    }

    const prevCount = ctx.out.length + ctx.textCount + ctx.unsupportedCount;

    if (cap.entry) {
      try {
        await walkEntry(cap.entry, '', ctx);
      } catch (err) {
        pushUniqueBounded(diagnostics.entryReadErrors, formatError(err));
      }
    }

    if (
      !options.signal?.aborted &&
      ctx.out.length + ctx.textCount + ctx.unsupportedCount === prevCount &&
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
      ctx.out.length + ctx.textCount + ctx.unsupportedCount === prevCount &&
      cap.directFile
    ) {
      diagnostics.directFilesCount++;
      const rel =
        (cap.directFile as File & { webkitRelativePath?: string })
          .webkitRelativePath || cap.directFile.name;
      emitDiscoveredFile(cap.directFile, rel, ctx, false);
    }
  }

  // Fallback for browsers or drop sources that populate dataTransfer.files only
  if (
    !options.signal?.aborted &&
    ctx.out.length + ctx.textCount + ctx.unsupportedCount === 0
  ) {
    const orderedFiles = [...snapshot.files].sort((a, b) => {
      const aTxt = a.name.toLowerCase().endsWith('.txt') ? 0 : 1;
      const bTxt = b.name.toLowerCase().endsWith('.txt') ? 0 : 1;
      return aTxt - bTxt;
    });
    for (const file of orderedFiles) {
      if (options.signal?.aborted) break;
      diagnostics.fallbackFilesCount++;
      const rel =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
        file.name;
      emitDiscoveredFile(file, rel, ctx, false);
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
    const rawRel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    discovered.push({
      file,
      relativePath: normalizeRelativePath(rawRel) || file.name,
    });
  }
  return discovered;
}

export function scanFileListWithSidecars(
  fileList: FileList,
  options?: { recompressAvif?: boolean; skipConvertedDirs?: boolean }
): {
  images: DiscoveredFile[];
  textFiles: DiscoveredFile[];
  unsupportedFiles: DiscoveredFile[];
} {
  const images: DiscoveredFile[] = [];
  const textFiles: DiscoveredFile[] = [];
  const unsupportedFiles: DiscoveredFile[] = [];
  const recompressAvif = options?.recompressAvif ?? true;
  const skipConvertedDirs = options?.skipConvertedDirs ?? true;

  for (const file of Array.from(fileList)) {
    const rawRel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const rel = normalizeRelativePath(rawRel) || file.name;
    if (skipConvertedDirs && isUnderConvertedDirectory(rel)) {
      continue;
    }
    const treatAvifAsUnsupported = !recompressAvif && isAvifFile(file);
    if (isSupportedImageFile(file) && !treatAvifAsUnsupported) {
      images.push({ file, relativePath: rel });
    } else if (isSidecarTextFile(file)) {
      textFiles.push({ file, relativePath: rel });
    } else {
      unsupportedFiles.push({ file, relativePath: rel });
    }
  }
  return { images, textFiles, unsupportedFiles };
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
  const normalized = normalizeRelativePath(path) || path;
  const ext = format;
  const lastSlash = normalized.lastIndexOf('/');
  const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash + 1) : '';
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${dir}${stem}.${ext}`;
}

// ============================================================================
// File System Access API (Direct Folder Export & In-Place _converted Backup)
// ============================================================================

export function isFileSystemAccessAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown })
      .showDirectoryPicker === 'function'
  );
}

export async function ensureDirectoryPermission(
  handle: DiskDirHandleRW,
  mode: 'read' | 'readwrite'
): Promise<boolean> {
  try {
    if (typeof handle.queryPermission === 'function') {
      const current = await handle.queryPermission({ mode });
      if (current === 'granted') return true;
      if (typeof handle.requestPermission === 'function') {
        const next = await handle.requestPermission({ mode });
        return next === 'granted';
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function pickDirectoryHandle(
  mode: 'read' | 'readwrite'
): Promise<DiskDirHandleRW> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: {
        mode?: 'read' | 'readwrite';
      }) => Promise<DiskDirHandleRW>;
    }
  ).showDirectoryPicker;
  if (typeof picker !== 'function') {
    throw new Error('File System Access API (showDirectoryPicker) is unavailable in this browser');
  }
  const dir = await picker({ mode });
  const granted = await ensureDirectoryPermission(dir, mode);
  if (!granted) {
    throw new Error(
      `Permission "${mode}" was not granted for folder "${dir.name}".`
    );
  }
  return dir;
}

export interface DiskScanOptions {
  recompressAvif: boolean;
  onFile: (discovered: DiscoveredFile) => void;
  onTextFile: (discovered: DiscoveredFile) => void;
  onSkippedAvif?: (relativePath: string) => void;
  signal?: AbortSignal;
}

export async function scanDiskDirectoryRW(
  rootDirHandle: DiskDirHandleRW,
  options: DiskScanOptions
): Promise<{ skippedAvifCount: number }> {
  let skippedAvifCount = 0;

  const walk = async (
    dirHandle: DiskDirHandleRW,
    parentRel: string
  ): Promise<void> => {
    if (options.signal?.aborted) return;

    const iterable =
      typeof dirHandle.values === 'function'
        ? dirHandle.values()
        : typeof dirHandle.entries === 'function'
          ? (async function* () {
              for await (const [, child] of dirHandle.entries!()) {
                yield child;
              }
            })()
          : null;
    if (!iterable) return;

    const children: FileSystemHandle[] = [];
    for await (const child of iterable) {
      if (options.signal?.aborted) return;
      children.push(child);
    }

    // Read .txt sidecars before images, and directories after files
    children.sort((a, b) => {
      const wa =
        a.kind === 'file' && a.name.toLowerCase().endsWith('.txt')
          ? 0
          : a.kind === 'file'
            ? 1
            : 2;
      const wb =
        b.kind === 'file' && b.name.toLowerCase().endsWith('.txt')
          ? 0
          : b.kind === 'file'
            ? 1
            : 2;
      return wa - wb;
    });

    for (const child of children) {
      if (options.signal?.aborted) return;
      if (child.kind === 'directory') {
        if (child.name.toLowerCase() === '_converted') {
          continue;
        }
        const nextRel = parentRel ? `${parentRel}/${child.name}` : child.name;
        await walk(child as DiskDirHandleRW, nextRel);
        continue;
      }

      if (child.kind === 'file') {
        const fileHandle = child as DiskHandleRW;
        let file: File;
        try {
          file = await fileHandle.getFile();
        } catch {
          continue;
        }
        if (options.signal?.aborted) return;
        const rel = parentRel ? `${parentRel}/${file.name}` : file.name;

        if (isSidecarTextFile(file)) {
          options.onTextFile({ file, relativePath: rel });
        } else if (isSupportedImageFile(file)) {
          if (isAvifFile(file) && !options.recompressAvif) {
            skippedAvifCount++;
            options.onSkippedAvif?.(rel);
            continue;
          }
          options.onFile({
            file,
            relativePath: rel,
            diskHandles: {
              rootDirHandle,
              parentDirHandle: dirHandle,
              fileHandle,
            },
          });
        }
      }
    }
  };

  await walk(rootDirHandle, '');
  return { skippedAvifCount };
}

async function entryExistsInDir(
  dir: DiskDirHandleRW,
  name: string
): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    // check if a directory with same name exists
    try {
      await dir.getDirectoryHandle(name);
      return true;
    } catch {
      return false;
    }
  }
}

async function resolveUniqueNameInDir(
  dir: DiskDirHandleRW,
  fileName: string
): Promise<string> {
  if (!(await entryExistsInDir(dir, fileName))) {
    return fileName;
  }
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  let counter = 2;
  while (await entryExistsInDir(dir, `${stem} (${counter})${ext}`)) {
    counter++;
  }
  return `${stem} (${counter})${ext}`;
}

async function writeBlobToFileHandle(
  handle: DiskHandleRW,
  blob: Blob
): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(blob);
    await writable.close();
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      // ignore abort error
    }
    throw err;
  }
  const verified = await handle.getFile();
  if (verified.size !== blob.size) {
    throw new Error(
      `Disk write verification failed for "${handle.name}": expected ${blob.size} B, wrote ${verified.size} B`
    );
  }
}

export async function writeConvertedItemInPlace(params: {
  parentDirHandle: DiskDirHandleRW;
  fileHandle: DiskHandleRW;
  sourceFile: File;
  relativePath: string;
  outputBlob: Blob;
  targetFormat: TargetFormat;
  collisionPolicy: DiskCollisionPolicy;
}): Promise<{ backupPath: string; outputPath: string }> {
  const {
    parentDirHandle,
    fileHandle,
    sourceFile,
    relativePath,
    outputBlob,
    targetFormat,
    collisionPolicy,
  } = params;

  if (outputBlob.size === 0) {
    throw new Error(`Refusing to write empty output for "${relativePath}"`);
  }

  const rwGranted = await ensureDirectoryPermission(
    parentDirHandle,
    'readwrite'
  );
  if (!rwGranted) {
    throw new Error(
      `Read/write permission denied for directory containing "${relativePath}"`
    );
  }

  // 1. Create or open <dir>/_converted/
  const convertedDir = (await parentDirHandle.getDirectoryHandle('_converted', {
    create: true,
  })) as DiskDirHandleRW;

  // 2. Determine backup filename in _converted/
  const backupFileName =
    collisionPolicy === 'rename'
      ? await resolveUniqueNameInDir(convertedDir, sourceFile.name)
      : sourceFile.name;

  // 3. Move original into _converted/ (prefer native FileSystemFileHandle.move(), fallback to verified copy + delete)
  let moved = false;
  if (typeof fileHandle.move === 'function') {
    try {
      await fileHandle.move(convertedDir, backupFileName);
      const checkHandle = (await convertedDir.getFileHandle(
        backupFileName
      )) as DiskHandleRW;
      const checkFile = await checkHandle.getFile();
      if (checkFile.size !== sourceFile.size) {
        throw new Error(
          `Moved backup size mismatch for "${sourceFile.name}": expected ${sourceFile.size} B, got ${checkFile.size} B`
        );
      }
      moved = true;
    } catch {
      moved = false;
    }
  }

  if (!moved) {
    const freshSrc = await fileHandle.getFile().catch(() => sourceFile);
    const backupHandle = (await convertedDir.getFileHandle(backupFileName, {
      create: true,
    })) as DiskHandleRW;
    await writeBlobToFileHandle(backupHandle, freshSrc);
    // Only delete original entry after verified backup copy succeeded
    await parentDirHandle.removeEntry(fileHandle.name);
  }

  // 4. Write converted output directly into parentDirHandle
  const outFileName = replaceExtension(sourceFile.name, targetFormat);
  const outHandle = (await parentDirHandle.getFileHandle(outFileName, {
    create: true,
  })) as DiskHandleRW;
  await writeBlobToFileHandle(outHandle, outputBlob);

  const parentRel = getParentDirectory(relativePath);
  const backupPath = parentRel
    ? `${parentRel}/_converted/${backupFileName}`
    : `_converted/${backupFileName}`;
  const outputPath = parentRel ? `${parentRel}/${outFileName}` : outFileName;
  return { backupPath, outputPath };
}

export async function exportBlobToFolderTree(
  rootDirHandle: DiskDirHandleRW,
  relativePath: string,
  blob: Blob
): Promise<string> {
  const clean = normalizeRelativePath(relativePath) || 'image.avif';
  const parts = clean.split('/').filter(Boolean);
  const fileName = parts.pop() || 'image.avif';

  let currentDir = rootDirHandle;
  for (const seg of parts) {
    currentDir = (await currentDir.getDirectoryHandle(seg, {
      create: true,
    })) as DiskDirHandleRW;
  }

  const outHandle = (await currentDir.getFileHandle(fileName, {
    create: true,
  })) as DiskHandleRW;
  await writeBlobToFileHandle(outHandle, blob);
  return clean;
}
