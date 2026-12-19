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
  return norm
    .split('/')
    .some((seg) => seg.trim().toLowerCase() === '_converted');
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

export interface SidecarBucket {
  txt?: SidecarTextRecord;
  info?: SidecarTextRecord;
}

export interface SidecarIndex {
  byDirAndStem: Map<string, SidecarBucket>;
  rootByStem: Map<string, SidecarBucket>;
}

export function createSidecarIndex(): SidecarIndex {
  return {
    byDirAndStem: new Map(),
    rootByStem: new Map(),
  };
}

export function addSidecarRecordToIndex(
  index: SidecarIndex,
  record: SidecarTextRecord
): void {
  const key = `${record.dir}\0${record.targetStem}`;
  let bucket = index.byDirAndStem.get(key);
  if (!bucket) {
    bucket = {};
    index.byDirAndStem.set(key, bucket);
  }
  if (record.kind === 'info') {
    bucket.info = record;
  } else {
    bucket.txt = record;
  }

  if (record.dir === '') {
    let rootBucket = index.rootByStem.get(record.targetStem);
    if (!rootBucket) {
      rootBucket = {};
      index.rootByStem.set(record.targetStem, rootBucket);
    }
    if (record.kind === 'info') {
      rootBucket.info = record;
    } else {
      rootBucket.txt = record;
    }
  }
}

export function findSidecarsFromIndex(
  imageRelativePath: string,
  index: SidecarIndex
): { txt?: string; info?: string; matchedPaths: string[] } {
  if (index.byDirAndStem.size === 0) {
    return { matchedPaths: [] };
  }
  const { dir: imgDir, baseLower: imgBase, stemLower: imgStem } =
    normalizeSidecarPathInfo(imageRelativePath);

  const sameDirStem = index.byDirAndStem.get(`${imgDir}\0${imgStem}`);
  const sameDirBase = index.byDirAndStem.get(`${imgDir}\0${imgBase}`);
  const rootFallbackStem =
    imgDir !== '' ? index.rootByStem.get(imgStem) : undefined;
  const rootFallbackBase =
    imgDir !== '' ? index.rootByStem.get(imgBase) : undefined;

  const chosenTxt =
    sameDirStem?.txt ??
    sameDirBase?.txt ??
    rootFallbackStem?.txt ??
    rootFallbackBase?.txt;
  const chosenInfo =
    sameDirStem?.info ??
    sameDirBase?.info ??
    rootFallbackStem?.info ??
    rootFallbackBase?.info;

  const matchedPaths: string[] = [];
  if (chosenTxt) matchedPaths.push(chosenTxt.relativePath);
  if (chosenInfo) matchedPaths.push(chosenInfo.relativePath);

  return {
    txt: chosenTxt?.content,
    info: chosenInfo?.content,
    matchedPaths,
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
      dirEntry.name.trim().toLowerCase() === '_converted'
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
      handle.name.trim().toLowerCase() === '_converted'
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
  if (typeof window === 'undefined') return false;
  const hasPicker =
    typeof (window as unknown as { showDirectoryPicker?: unknown })
      .showDirectoryPicker === 'function';
  const hasDropHandle =
    typeof DataTransferItem !== 'undefined' &&
    typeof (
      DataTransferItem.prototype as unknown as {
        getAsFileSystemHandle?: unknown;
      }
    ).getAsFileSystemHandle === 'function';
  return hasPicker || hasDropHandle;
}

export async function queryDirectoryPermissionState(
  handle: DiskDirHandleRW,
  mode: 'read' | 'readwrite'
): Promise<PermissionState> {
  try {
    if (typeof handle.queryPermission === 'function') {
      return await handle.queryPermission({ mode });
    }
    return 'granted';
  } catch {
    return 'prompt';
  }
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

export async function extractDropDirectoryHandles(
  snapshot: CapturedDataTransferSnapshot
): Promise<{
  dirHandles: DiskDirHandleRW[];
  nonDirectorySnapshot: CapturedDataTransferSnapshot;
}> {
  const handleResults = await Promise.all(
    snapshot.items.map(async (item) => {
      if (!item.handlePromise) return { item, handle: null as FileSystemHandleLike | null };
      try {
        const res = await item.handlePromise;
        return { item, handle: res.handle };
      } catch {
        return { item, handle: null as FileSystemHandleLike | null };
      }
    })
  );

  const dirHandles: DiskDirHandleRW[] = [];
  const remainingItems: CapturedDataTransferItem[] = [];

  for (const { item, handle } of handleResults) {
    if (handle && handle.kind === 'directory') {
      dirHandles.push(handle as unknown as DiskDirHandleRW);
    } else {
      remainingItems.push(item);
    }
  }

  return {
    dirHandles,
    nonDirectorySnapshot: {
      types: snapshot.types,
      items: remainingItems,
      files: dirHandles.length === 0 ? snapshot.files : [],
    },
  };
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

export interface DiskScanError {
  path: string;
  detail: string;
}

export function isPathLengthError(err: unknown): boolean {
  const errName =
    err instanceof Error
      ? err.name
      : typeof err === 'object' && err !== null && 'name' in err
        ? String((err as { name: unknown }).name)
        : '';
  const errMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'message' in err
        ? String((err as { message: unknown }).message)
        : String(err);
  const lower = `${errName} ${errMsg}`.toLowerCase();
  return (
    errName === 'NotFoundError' ||
    lower.includes('[notfounderror:') ||
    lower.includes('max_path') ||
    lower.includes('enametoolong') ||
    lower.includes('path too long')
  );
}

const WINDOWS_MAX_USABLE_PATH = 259; // MAX_PATH (260) minus null terminator
const CHROME_CRSWAP_SUFFIX_LEN = 7; // ".crswap"
const CONVERTED_DIR_OVERHEAD = '/_converted'.length; // 11 chars
const BACKUP_MANIFEST_NAME = '_backup_names.txt';

function fnv1aHex32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function buildShortBackupFileName(
  originalFileName: string,
  options?: {
    maxStemLen?: number;
    collisionIndex?: number;
  }
): string | null {
  const dot = originalFileName.lastIndexOf('.');
  const stem = dot > 0 ? originalFileName.slice(0, dot) : originalFileName;
  const ext = dot > 0 ? originalFileName.slice(dot) : '';
  const hash = fnv1aHex32(originalFileName);
  const collisionSuffix =
    options?.collisionIndex && options.collisionIndex >= 2
      ? `_${options.collisionIndex}`
      : '';
  const targetMaxStem = options?.maxStemLen ?? 48;
  // Minimum savings: ensure backup inside _converted/ (+11) + .crswap (+7) is much shorter than original
  const desiredMaxStem = Math.max(
    0,
    Math.min(
      targetMaxStem,
      stem.length - (CONVERTED_DIR_OVERHEAD + CHROME_CRSWAP_SUFFIX_LEN + 10)
    )
  );

  let candidate: string;
  if (desiredMaxStem >= 8) {
    const prefix = stem
      .slice(0, desiredMaxStem)
      .replace(/[\s._-]+$/g, '');
    candidate = prefix
      ? `${prefix}__${hash}${collisionSuffix}${ext}`
      : `${hash}${collisionSuffix}${ext}`;
  } else {
    candidate = `${hash}${collisionSuffix}${ext}`;
  }

  return candidate.length < originalFileName.length ? candidate : null;
}

export const MIN_WINDOWS_DRIVE_PREFIX_LEN = 3; // e.g. "V:\"
export const TIGHT_PARENT_BUDGET_THRESHOLD = 24; // warn if <24 chars left for parent folders (e.g. "V:\_do konwersji\" is 17 chars)

export interface PathLengthExample {
  relativePath: string;
  originalFileName: string;
  shortenedBackupFileName: string | null;
  shortenedBackupPath: string | null;
  origLen: number;
  backupLen: number;
  backupWithSwapLen: number;
  shortenedBackupLen: number | null;
  outLen: number;
  outWithSwapLen: number;
  maxParentCharsForOutput: number;
  maxParentCharsForBackup: number;
  exceedsBackupEvenAtRoot: boolean;
  exceedsOutputEvenAtRoot: boolean;
  unreadableDuringScan?: boolean;
  size?: number;
}

export interface PathLengthSummary {
  totalChecked: number;
  flaggedCount: number;
  exceedsBackupEvenAtRootCount: number;
  exceedsOutputEvenAtRootCount: number;
  unreadableCount: number;
  maxRelativeLength: number;
  minParentBudgetForOutput: number;
  minParentBudgetForBackup: number;
  examples: PathLengthExample[];
}

export interface PathLengthCollector {
  totalChecked: number;
  flaggedCount: number;
  exceedsBackupEvenAtRootCount: number;
  exceedsOutputEvenAtRootCount: number;
  unreadableCount: number;
  maxRelativeLength: number;
  minParentBudgetForOutput: number;
  minParentBudgetForBackup: number;
  examples: PathLengthExample[];
  seenExamplePaths: Set<string>;
  maxExamples: number;
  targetFormat: TargetFormat;
}

export function createPathLengthCollector(options?: {
  targetFormat?: TargetFormat;
  maxExamples?: number;
}): PathLengthCollector {
  return {
    totalChecked: 0,
    flaggedCount: 0,
    exceedsBackupEvenAtRootCount: 0,
    exceedsOutputEvenAtRootCount: 0,
    unreadableCount: 0,
    maxRelativeLength: 0,
    minParentBudgetForOutput: Infinity,
    minParentBudgetForBackup: Infinity,
    examples: [],
    seenExamplePaths: new Set<string>(),
    maxExamples: options?.maxExamples ?? 5,
    targetFormat: options?.targetFormat ?? 'avif',
  };
}

export function recordPathForLimitCheck(
  collector: PathLengthCollector,
  rawRelativePath: string,
  options?: {
    fileName?: string;
    size?: number;
    unreadableDuringScan?: boolean;
    diskAccessMode?: boolean;
  }
): void {
  const cleanRel = normalizeRelativePath(rawRelativePath);
  if (!cleanRel) return;

  const dedupKey = cleanRel.toLowerCase();
  const fileName = options?.fileName || getFileNameFromPath(cleanRel);
  const parentDir = getParentDirectory(cleanRel);
  const origLen = cleanRel.length;
  const outPath = replaceExtension(cleanRel, collector.targetFormat);
  const outLen = outPath.length;
  const outWithSwapLen = outLen + CHROME_CRSWAP_SUFFIX_LEN;
  const backupLen = origLen + CONVERTED_DIR_OVERHEAD;
  const backupWithSwapLen = backupLen + CHROME_CRSWAP_SUFFIX_LEN;

  const maxParentCharsForOutput = WINDOWS_MAX_USABLE_PATH - outWithSwapLen;
  const maxParentCharsForBackup = WINDOWS_MAX_USABLE_PATH - backupWithSwapLen;
  const exceedsOutputEvenAtRoot =
    MIN_WINDOWS_DRIVE_PREFIX_LEN + outWithSwapLen > WINDOWS_MAX_USABLE_PATH;
  const exceedsBackupEvenAtRoot =
    MIN_WINDOWS_DRIVE_PREFIX_LEN + backupWithSwapLen > WINDOWS_MAX_USABLE_PATH;
  const diskMode = options?.diskAccessMode ?? true;
  const tightParentBudget = diskMode
    ? maxParentCharsForBackup < TIGHT_PARENT_BUDGET_THRESHOLD
    : maxParentCharsForOutput < TIGHT_PARENT_BUDGET_THRESHOLD;
  const flagged =
    Boolean(options?.unreadableDuringScan) ||
    exceedsOutputEvenAtRoot ||
    exceedsBackupEvenAtRoot ||
    tightParentBudget;

  collector.totalChecked++;
  if (origLen > collector.maxRelativeLength) {
    collector.maxRelativeLength = origLen;
  }
  if (!flagged) return;

  collector.flaggedCount++;
  if (options?.unreadableDuringScan) {
    collector.unreadableCount++;
  }
  if (exceedsBackupEvenAtRoot) {
    collector.exceedsBackupEvenAtRootCount++;
  }
  if (exceedsOutputEvenAtRoot) {
    collector.exceedsOutputEvenAtRootCount++;
  }
  if (maxParentCharsForOutput < collector.minParentBudgetForOutput) {
    collector.minParentBudgetForOutput = maxParentCharsForOutput;
  }
  if (maxParentCharsForBackup < collector.minParentBudgetForBackup) {
    collector.minParentBudgetForBackup = maxParentCharsForBackup;
  }

  if (
    collector.examples.length < collector.maxExamples &&
    !collector.seenExamplePaths.has(dedupKey)
  ) {
    collector.seenExamplePaths.add(dedupKey);
    const shortenedBackupFileName = buildShortBackupFileName(fileName);
    const shortenedBackupPath = shortenedBackupFileName
      ? parentDir
        ? `${parentDir}/_converted/${shortenedBackupFileName}`
        : `_converted/${shortenedBackupFileName}`
      : null;
    collector.examples.push({
      relativePath: cleanRel,
      originalFileName: fileName,
      shortenedBackupFileName,
      shortenedBackupPath,
      origLen,
      backupLen,
      backupWithSwapLen,
      shortenedBackupLen: shortenedBackupPath
        ? shortenedBackupPath.length
        : null,
      outLen,
      outWithSwapLen,
      maxParentCharsForOutput,
      maxParentCharsForBackup,
      exceedsBackupEvenAtRoot,
      exceedsOutputEvenAtRoot,
      unreadableDuringScan: options?.unreadableDuringScan,
      size: options?.size,
    });
  }
}

export function finalizePathLengthCheck(
  collector: PathLengthCollector
): PathLengthSummary {
  return {
    totalChecked: collector.totalChecked,
    flaggedCount: collector.flaggedCount,
    exceedsBackupEvenAtRootCount: collector.exceedsBackupEvenAtRootCount,
    exceedsOutputEvenAtRootCount: collector.exceedsOutputEvenAtRootCount,
    unreadableCount: collector.unreadableCount,
    maxRelativeLength: collector.maxRelativeLength,
    minParentBudgetForOutput: Number.isFinite(collector.minParentBudgetForOutput)
      ? collector.minParentBudgetForOutput
      : WINDOWS_MAX_USABLE_PATH,
    minParentBudgetForBackup: Number.isFinite(collector.minParentBudgetForBackup)
      ? collector.minParentBudgetForBackup
      : WINDOWS_MAX_USABLE_PATH,
    examples: collector.examples,
  };
}

const manifestWriteLocks = new Map<string, Promise<void>>();

function runSerializedForDirKey(
  dirKey: string,
  task: () => Promise<void>
): Promise<void> {
  const key = dirKey.toLowerCase();
  const prev = manifestWriteLocks.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const stored = next.catch(() => {});
  manifestWriteLocks.set(key, stored);
  void stored.finally(() => {
    if (manifestWriteLocks.get(key) === stored) {
      manifestWriteLocks.delete(key);
    }
  });
  return next;
}

async function appendBackupNameManifest(
  convertedDir: DiskDirHandleRW,
  convertedDirRel: string,
  shortName: string,
  originalName: string
): Promise<void> {
  await runSerializedForDirKey(convertedDirRel, async () => {
    try {
      const handle = (await convertedDir.getFileHandle(BACKUP_MANIFEST_NAME, {
        create: true,
      })) as DiskHandleRW;
      const existingFile = await handle.getFile();
      const existingText = existingFile.size > 0 ? await existingFile.text() : '';
      const entryLine = `${shortName}\t${originalName}`;
      const lines = existingText ? existingText.split(/\r?\n/) : [];
      if (lines.includes(entryLine)) return;
      const updated =
        lines.filter(Boolean).length > 0
          ? `${lines.filter(Boolean).join('\n')}\n${entryLine}\n`
          : `# Shortened backup filenames mapped to original names (tab-separated)\n${entryLine}\n`;
      const writable = await handle.createWritable();
      await writable.write(updated);
      await writable.close();
    } catch {
      // Best-effort manifest: never fail a verified image backup because the log file could not be written
    }
  });
}

function actionUsesSwapFile(action: string): boolean {
  const lower = action.toLowerCase();
  return (
    lower.includes('open file for writing') ||
    lower.includes('write file to disk') ||
    lower.includes('write converted file') ||
    lower.includes('create backup file') ||
    lower.includes('create output file')
  );
}

export function formatDiskAccessError(
  err: unknown,
  targetPath: string,
  action: string
): string {
  const errName =
    err instanceof Error
      ? err.name
      : typeof err === 'object' && err !== null && 'name' in err
        ? String((err as { name: unknown }).name)
        : 'Error';
  const errMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'message' in err
        ? String((err as { message: unknown }).message)
        : String(err);
  const lower = `${errName} ${errMsg}`.toLowerCase();
  const relLen = targetPath.length;

  if (isPathLengthError(err)) {
    const hasConverted = targetPath.includes('_converted');
    const usesSwap = actionUsesSwapFile(action);
    const effectiveRelLen = usesSwap
      ? relLen + CHROME_CRSWAP_SUFFIX_LEN
      : relLen;
    const maxParentPrefix = WINDOWS_MAX_USABLE_PATH - effectiveRelLen;

    let extraHint: string;
    if (relLen >= 110 || hasConverted) {
      const convertedNote = hasConverted ? ' incl. _converted/' : '';
      const swapNote = usesSwap
        ? ` + ${CHROME_CRSWAP_SUFFIX_LEN} chars for .crswap temp file = ${effectiveRelLen} chars`
        : '';
      const budgetNote =
        maxParentPrefix < 0
          ? 'exceeds Windows 259-char MAX_PATH even at drive root — shorten filenames/subfolders or enable LongPathsEnabled'
          : maxParentPrefix <= 3
            ? `leaves at most ${maxParentPrefix} char(s) for parent folders — move straight to drive root or shorten filenames / enable LongPathsEnabled`
            : `leaves at most ${maxParentPrefix} chars for parent folders before this root folder — move folder directly to drive root (e.g. D:\\<folder>), shorten filenames, or enable LongPathsEnabled`;
      extraHint = ` (relative path ${relLen} chars${convertedNote}${swapNote}; Windows MAX_PATH is ${WINDOWS_MAX_USABLE_PATH} chars, ${budgetNote})`;
    } else {
      extraHint =
        ' (possible Windows 259-char MAX_PATH limit if parent folders are deep, or file was moved/deleted)';
    }
    return `Failed to ${action}${extraHint}. [${errName}: ${errMsg}]`;
  }

  if (
    errName === 'NoModificationAllowedError' ||
    errName === 'NotReadableError' ||
    errName === 'InvalidStateError' ||
    errName === 'InvalidModificationError' ||
    lower.includes('lock') ||
    lower.includes('in use') ||
    lower.includes('sharing violation') ||
    lower.includes('busy') ||
    lower.includes('read-only')
  ) {
    return `Failed to ${action}: file or folder is locked by another application (image viewer, Explorer preview, ComfyUI, antivirus) or marked read-only. [${errName}: ${errMsg}]`;
  }

  if (errName === 'NotAllowedError' || errName === 'SecurityError') {
    return `Failed to ${action}: browser or OS permission denied. [${errName}: ${errMsg}]`;
  }

  if (errName === 'QuotaExceededError') {
    return `Failed to ${action}: insufficient disk space available. [${errName}: ${errMsg}]`;
  }

  return `Failed to ${action} [${errName}: ${errMsg}]`;
}

export interface DiskScanOptions {
  recompressAvif: boolean;
  initialRelativePath?: string;
  onFile: (discovered: DiscoveredFile) => void;
  onTextFile: (discovered: DiscoveredFile) => void;
  onSkippedAvif?: (relativePath: string) => void;
  onError?: (error: DiskScanError) => void;
  signal?: AbortSignal;
}

export async function scanDiskDirectoryRW(
  rootDirHandle: DiskDirHandleRW,
  options: DiskScanOptions
): Promise<{ skippedAvifCount: number; scanErrors: DiskScanError[] }> {
  let skippedAvifCount = 0;
  const scanErrors: DiskScanError[] = [];

  const recordError = (path: string, detail: string) => {
    const entry: DiskScanError = { path, detail };
    scanErrors.push(entry);
    options.onError?.(entry);
  };

  const walk = async (
    dirHandle: DiskDirHandleRW,
    parentRel: string
  ): Promise<void> => {
    if (options.signal?.aborted) return;
    if (
      dirHandle.name.trim().toLowerCase() === '_converted' ||
      isUnderConvertedDirectory(parentRel)
    ) {
      return;
    }

    const dirLabel = parentRel || dirHandle.name || '(root)';
    const children: FileSystemHandle[] = [];

    try {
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

      for await (const child of iterable) {
        if (options.signal?.aborted) return;
        children.push(child);
      }
    } catch (err) {
      recordError(
        dirLabel,
        formatDiskAccessError(err, dirLabel, 'open/list folder')
      );
      return;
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
        if (child.name.trim().toLowerCase() === '_converted') {
          continue;
        }
        const nextRel = parentRel ? `${parentRel}/${child.name}` : child.name;
        if (isUnderConvertedDirectory(nextRel)) {
          continue;
        }
        await walk(child as DiskDirHandleRW, nextRel);
        continue;
      }

      if (child.kind === 'file') {
        const fileHandle = child as DiskHandleRW;
        const fallbackRel = parentRel
          ? `${parentRel}/${child.name}`
          : child.name;
        if (isUnderConvertedDirectory(fallbackRel)) {
          continue;
        }
        let file: File;
        try {
          file = await fileHandle.getFile();
        } catch (err) {
          recordError(
            fallbackRel,
            formatDiskAccessError(err, fallbackRel, 'read file from disk')
          );
          continue;
        }
        if (options.signal?.aborted) return;
        const rel = parentRel ? `${parentRel}/${file.name}` : file.name;
        if (isUnderConvertedDirectory(rel)) {
          continue;
        }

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

  await walk(rootDirHandle, options.initialRelativePath ?? '');
  return { skippedAvifCount, scanErrors };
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
  blob: Blob,
  displayPath: string
): Promise<void> {
  let writable: FileSystemWritableFileStream;
  try {
    writable = await handle.createWritable();
  } catch (err) {
    throw new Error(formatDiskAccessError(err, displayPath, 'open file for writing'));
  }

  try {
    await writable.write(blob);
    await writable.close();
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      // ignore abort error
    }
    throw new Error(formatDiskAccessError(err, displayPath, 'write file to disk'));
  }

  try {
    const verified = await handle.getFile();
    if (verified.size !== blob.size) {
      throw new Error(
        `Disk write verification failed for "${displayPath}": expected ${blob.size} B, wrote ${verified.size} B`
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Disk write verification failed')) {
      throw err;
    }
    throw new Error(formatDiskAccessError(err, displayPath, 'verify written file on disk'));
  }
}

async function resolveUniqueShortBackupName(
  dir: DiskDirHandleRW,
  originalFileName: string,
  collisionPolicy: DiskCollisionPolicy
): Promise<string | null> {
  const baseShort = buildShortBackupFileName(originalFileName);
  if (!baseShort) return null;
  if (collisionPolicy !== 'rename') {
    return baseShort;
  }
  if (!(await entryExistsInDir(dir, baseShort))) {
    return baseShort;
  }
  for (let i = 2; i < 1000; i++) {
    const candidate = buildShortBackupFileName(originalFileName, {
      collisionIndex: i,
    });
    if (!candidate) return null;
    if (!(await entryExistsInDir(dir, candidate))) {
      return candidate;
    }
  }
  return null;
}

export async function writeConvertedItemInPlace(params: {
  parentDirHandle: DiskDirHandleRW;
  fileHandle: DiskHandleRW;
  sourceFile: File;
  relativePath: string;
  outputBlob: Blob;
  targetFormat: TargetFormat;
  collisionPolicy: DiskCollisionPolicy;
}): Promise<{ backupPath: string; outputPath: string; backupShortened?: boolean }> {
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
      `Read/write permission denied for directory containing "${relativePath}". Original file was NOT modified.`
    );
  }

  const parentRel = getParentDirectory(relativePath);
  const convertedDirRel = parentRel ? `${parentRel}/_converted` : '_converted';

  // 1. Create or open <dir>/_converted/
  let convertedDir: DiskDirHandleRW;
  try {
    convertedDir = (await parentDirHandle.getDirectoryHandle('_converted', {
      create: true,
    })) as DiskDirHandleRW;
  } catch (err) {
    throw new Error(
      `${formatDiskAccessError(err, convertedDirRel, 'create _converted backup folder')} Original file was NOT modified.`
    );
  }

  // 2. Determine backup filename in _converted/
  let backupFileName =
    collisionPolicy === 'rename'
      ? await resolveUniqueNameInDir(convertedDir, sourceFile.name)
      : sourceFile.name;
  let backupPath = parentRel
    ? `${parentRel}/_converted/${backupFileName}`
    : `_converted/${backupFileName}`;
  let backupShortened = false;
  const outFileName = replaceExtension(sourceFile.name, targetFormat);
  const outputPath = parentRel ? `${parentRel}/${outFileName}` : outFileName;

  // 3. Move original into _converted/ (prefer native FileSystemFileHandle.move(),
  //    retrying with a shortened backup name if MAX_PATH blocks the full name,
  //    and falling back to verified copy + delete with shortened-name retry).
  let moved = false;
  let movedBackupHandle: DiskHandleRW | null = null;
  let moveError: unknown = null;

  const tryNativeMove = async (targetName: string): Promise<DiskHandleRW | null> => {
    if (typeof fileHandle.move !== 'function') return null;
    await fileHandle.move(convertedDir, targetName);
    const checkHandle = (await convertedDir.getFileHandle(
      targetName
    )) as DiskHandleRW;
    const checkFile = await checkHandle.getFile();
    if (checkFile.size !== sourceFile.size) {
      throw new Error(
        `Moved backup size mismatch for "${sourceFile.name}": expected ${sourceFile.size} B, got ${checkFile.size} B`
      );
    }
    return checkHandle;
  };

  if (typeof fileHandle.move === 'function') {
    try {
      const checkHandle = await tryNativeMove(backupFileName);
      if (checkHandle) {
        moved = true;
        movedBackupHandle = checkHandle;
      }
    } catch (err) {
      moveError = err;
      if (isPathLengthError(err)) {
        const shortName = await resolveUniqueShortBackupName(
          convertedDir,
          sourceFile.name,
          collisionPolicy
        );
        if (shortName) {
          try {
            const checkHandle = await tryNativeMove(shortName);
            if (checkHandle) {
              backupFileName = shortName;
              backupPath = parentRel
                ? `${parentRel}/_converted/${shortName}`
                : `_converted/${shortName}`;
              backupShortened = true;
              moved = true;
              movedBackupHandle = checkHandle;
            }
          } catch (shortErr) {
            moveError = shortErr;
          }
        }
      }
    }
  }

  if (!moved) {
    // Re-read live file from disk handle without falling back to stale memory reference,
    // so missing/locked/MAX_PATH source files are detected before writing anything.
    let freshSrc: File;
    try {
      freshSrc = await fileHandle.getFile();
    } catch (err) {
      throw new Error(
        `${formatDiskAccessError(err, relativePath, 'access original file before backup')} Original file was NOT modified.`
      );
    }

    const writeBackupCopy = async (
      targetName: string,
      targetPath: string
    ): Promise<DiskHandleRW> => {
      let handle: DiskHandleRW;
      try {
        handle = (await convertedDir.getFileHandle(targetName, {
          create: true,
        })) as DiskHandleRW;
      } catch (err) {
        const wrapped = new Error(
          formatDiskAccessError(err, targetPath, 'create backup file in _converted')
        ) as Error & { cause?: unknown };
        wrapped.cause = err;
        throw wrapped;
      }

      try {
        await writeBlobToFileHandle(handle, freshSrc, targetPath);
        return handle;
      } catch (err) {
        await convertedDir.removeEntry(targetName).catch(() => {});
        throw err;
      }
    };

    let backupHandle: DiskHandleRW;
    try {
      backupHandle = await writeBackupCopy(backupFileName, backupPath);
    } catch (err) {
      const cause =
        err instanceof Error && 'cause' in err
          ? (err as Error & { cause?: unknown }).cause
          : err;
      const shouldRetryShort =
        isPathLengthError(cause) || isPathLengthError(err);
      const shortName = shouldRetryShort
        ? await resolveUniqueShortBackupName(
            convertedDir,
            sourceFile.name,
            collisionPolicy
          )
        : null;

      if (!shortName) {
        const reason = err instanceof Error ? err.message : String(err);
        const moveNote =
          moveError && !isPathLengthError(moveError)
            ? ` (native move also failed: ${formatError(moveError)})`
            : '';
        throw new Error(`${reason}${moveNote} Original file was NOT modified.`);
      }

      const shortPath = parentRel
        ? `${parentRel}/_converted/${shortName}`
        : `_converted/${shortName}`;
      try {
        backupHandle = await writeBackupCopy(shortName, shortPath);
        backupFileName = shortName;
        backupPath = shortPath;
        backupShortened = true;
      } catch (shortErr) {
        const reason =
          shortErr instanceof Error ? shortErr.message : String(shortErr);
        throw new Error(`${reason} Original file was NOT modified.`);
      }
    }

    // Only delete original entry after verified backup copy succeeded.
    // If removing the original fails (e.g. file locked by another process), roll back the backup copy.
    try {
      await parentDirHandle.removeEntry(fileHandle.name);
      movedBackupHandle = backupHandle;
    } catch (err) {
      await convertedDir.removeEntry(backupFileName).catch(() => {});
      throw new Error(
        `${formatDiskAccessError(err, relativePath, 'move original file (could not remove source)')} Backup copy was rolled back; original file was left untouched.`
      );
    }
  }

  // 4. Write converted output directly into parentDirHandle
  try {
    const outHandle = (await parentDirHandle.getFileHandle(outFileName, {
      create: true,
    })) as DiskHandleRW;
    await writeBlobToFileHandle(outHandle, outputBlob, outputPath);
  } catch (err) {
    // Best-effort restore original from _converted/ back to its original slot if writing converted output failed
    let restored = false;
    if (movedBackupHandle && typeof movedBackupHandle.move === 'function') {
      try {
        await movedBackupHandle.move(parentDirHandle, sourceFile.name);
        restored = true;
      } catch {
        restored = false;
      }
    }
    if (!restored && movedBackupHandle) {
      try {
        const backupFile = await movedBackupHandle.getFile();
        const restoreHandle = (await parentDirHandle.getFileHandle(
          sourceFile.name,
          { create: true }
        )) as DiskHandleRW;
        await writeBlobToFileHandle(restoreHandle, backupFile, relativePath);
        await convertedDir.removeEntry(backupFileName).catch(() => {});
        restored = true;
      } catch {
        restored = false;
      }
    }
    if (!restored && backupShortened) {
      await appendBackupNameManifest(
        convertedDir,
        convertedDirRel,
        backupFileName,
        sourceFile.name
      );
    }
    const reason =
      err instanceof Error
        ? err.message.startsWith('Failed to ') ||
          err.message.startsWith('Disk write verification failed')
          ? err.message
          : formatDiskAccessError(err, outputPath, 'write converted file')
        : formatDiskAccessError(err, outputPath, 'write converted file');
    throw new Error(
      restored
        ? `${reason} Original file was restored to its source folder.`
        : `${reason} Note: original file remains safely backed up at "${backupPath}".`
    );
  }

  if (backupShortened) {
    await appendBackupNameManifest(
      convertedDir,
      convertedDirRel,
      backupFileName,
      sourceFile.name
    );
  }

  return { backupPath, outputPath, backupShortened };
}

export async function readDiskBackupAndOutputFiles(params: {
  parentDirHandle: DiskDirHandleRW;
  backupPath?: string;
  outputPath?: string;
  readBackup?: boolean;
  readOutput?: boolean;
}): Promise<{ backupFile?: File; outputFile?: File }> {
  const {
    parentDirHandle,
    backupPath,
    outputPath,
    readBackup = true,
    readOutput = true,
  } = params;
  let backupFile: File | undefined;
  let outputFile: File | undefined;

  if (readBackup && backupPath) {
    try {
      const backupName = backupPath.split('/').filter(Boolean).pop();
      if (backupName) {
        const convertedDir = (await parentDirHandle.getDirectoryHandle(
          '_converted',
          { create: false }
        )) as DiskDirHandleRW;
        const backupHandle = await convertedDir.getFileHandle(backupName, {
          create: false,
        });
        backupFile = await backupHandle.getFile();
      }
    } catch {
      backupFile = undefined;
    }
  }

  if (readOutput && outputPath) {
    try {
      const outputName = outputPath.split('/').filter(Boolean).pop();
      if (outputName) {
        const outputHandle = await parentDirHandle.getFileHandle(outputName, {
          create: false,
        });
        outputFile = await outputHandle.getFile();
      }
    } catch {
      outputFile = undefined;
    }
  }

  return { backupFile, outputFile };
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
  let walkedPath = '';
  for (const seg of parts) {
    walkedPath = walkedPath ? `${walkedPath}/${seg}` : seg;
    try {
      currentDir = (await currentDir.getDirectoryHandle(seg, {
        create: true,
      })) as DiskDirHandleRW;
    } catch (err) {
      throw new Error(
        formatDiskAccessError(err, walkedPath, 'create output subfolder')
      );
    }
  }

  let outHandle: DiskHandleRW;
  try {
    outHandle = (await currentDir.getFileHandle(fileName, {
      create: true,
    })) as DiskHandleRW;
  } catch (err) {
    throw new Error(
      formatDiskAccessError(err, clean, 'create output file')
    );
  }

  await writeBlobToFileHandle(outHandle, blob, clean);
  return clean;
}
