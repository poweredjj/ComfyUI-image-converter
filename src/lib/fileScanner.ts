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

export interface DiscoveredFile {
  file: File;
  relativePath: string;
}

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
  const reader = dirEntry.createReader();
  const all: FileSystemEntry[] = [];
  while (true) {
    const batch = await readEntriesBatch(reader);
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

function getFileFromEntry(fileEntry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    fileEntry.file(resolve, reject);
  });
}

async function walkEntry(
  entry: FileSystemEntry,
  parentPath: string,
  out: DiscoveredFile[],
  onFound?: (count: number, currentName: string) => void
): Promise<void> {
  if (entry.isFile) {
    const file = await getFileFromEntry(entry as FileSystemFileEntry);
    if (isSupportedImageFile(file)) {
      const rel = parentPath ? `${parentPath}/${file.name}` : file.name;
      out.push({ file, relativePath: rel });
      onFound?.(out.length, file.name);
    }
    return;
  }

  if (entry.isDirectory) {
    const dirEntry = entry as FileSystemDirectoryEntry;
    const nextPath = parentPath ? `${parentPath}/${dirEntry.name}` : dirEntry.name;
    const children = await readAllDirectoryEntries(dirEntry);
    for (const child of children) {
      await walkEntry(child, nextPath, out, onFound);
    }
  }
}

export async function scanDataTransfer(
  dataTransfer: DataTransfer,
  onFound?: (count: number, currentName: string) => void
): Promise<DiscoveredFile[]> {
  const discovered: DiscoveredFile[] = [];
  const items = Array.from(dataTransfer.items || []);

  const entries: FileSystemEntry[] = [];
  for (const item of items) {
    if (item.kind === 'file' && typeof item.webkitGetAsEntry === 'function') {
      const entry = item.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
  }

  if (entries.length > 0) {
    for (const entry of entries) {
      await walkEntry(entry, '', discovered, onFound);
    }
    return discovered;
  }

  // Fallback for browsers without webkitGetAsEntry
  const files = Array.from(dataTransfer.files || []);
  for (const file of files) {
    if (isSupportedImageFile(file)) {
      const rel =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      discovered.push({ file, relativePath: rel });
      onFound?.(discovered.length, file.name);
    }
  }
  return discovered;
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
