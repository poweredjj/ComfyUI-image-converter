import {
  clearLegacySettingsKeys,
  LEGACY_SETTINGS_KEYS,
  SETTINGS_STORAGE_KEY,
} from './settingsStorage';
import { getEncodeCoreCacheStats } from './encodeCore';
import {
  clearEstimatorCache,
  getEstimatorCacheStats,
} from './storageEstimator';
import {
  clearIdleWorkerCaches,
  getWorkerPoolStats,
  type WorkerPoolStats,
} from './workerPool';
import type { ImageQueueItem } from '../types/converter';

export const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 1 day (24 hours)
export const CACHE_META_KEY = 'comfyui_cache_meta_v1';

export interface CacheMetadata {
  createdAt: number;
  lastClearedAt: number | null;
  lastAutoPurgeAt: number | null;
  ttlMs: number;
}

export interface BrowserCacheAudit {
  workingCacheBytes: number;
  convertedBlobsCount: number;
  convertedBlobsBytes: number;
  thumbnailsCount: number;
  thumbnailsBytes: number;
  previewsCount: number;
  previewsBytes: number;
  sidecarRecordsCount: number;
  sidecarRecordsBytes: number;
  encoderCacheEntries: number;
  encoderCacheBytes: number;
  workerPool: WorkerPoolStats;
  sourceQueueCount: number;
  sourceQueueReferenceBytes: number;
  localStorageTotalBytes: number;
  localStorageSettingsBytes: number;
  localStorageLegacyCount: number;
  localStorageLegacyBytes: number;
  localStorageOtherCount: number;
  localStorageOtherBytes: number;
  sessionStorageCount: number;
  sessionStorageBytes: number;
  cacheStorageNames: string[];
  cacheStorageBytes: number;
  indexedDbNames: string[];
  opfsFilesCount: number;
  opfsBytes: number;
  serviceWorkerCount: number;
  originUsageBytes: number | null;
  originQuotaBytes: number | null;
  meta: CacheMetadata;
  expiresInMs: number;
  auditedAt: number;
}

const UI_SETTINGS_KEYS = new Set([
  'comfy-panel-left-collapsed',
  'comfy-panel-right-collapsed',
  'comfy-navigator-open',
]);

function measureStorageStringBytes(key: string, val: string): number {
  // Browsers store DOMStorage strings as UTF-16 code units (2 bytes/char)
  return (key.length + val.length) * 2;
}

export function loadCacheMetadata(now = Date.now()): CacheMetadata {
  try {
    const raw =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(CACHE_META_KEY)
        : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CacheMetadata>;
      if (
        typeof parsed.createdAt === 'number' &&
        Number.isFinite(parsed.createdAt)
      ) {
        return {
          createdAt: parsed.createdAt,
          lastClearedAt:
            typeof parsed.lastClearedAt === 'number'
              ? parsed.lastClearedAt
              : null,
          lastAutoPurgeAt:
            typeof parsed.lastAutoPurgeAt === 'number'
              ? parsed.lastAutoPurgeAt
              : null,
          ttlMs: CACHE_TTL_MS,
        };
      }
    }
  } catch {
    // ignore corrupted metadata
  }

  const fresh: CacheMetadata = {
    createdAt: now,
    lastClearedAt: null,
    lastAutoPurgeAt: null,
    ttlMs: CACHE_TTL_MS,
  };
  saveCacheMetadata(fresh);
  return fresh;
}

export function saveCacheMetadata(meta: CacheMetadata): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CACHE_META_KEY, JSON.stringify(meta));
    }
  } catch {
    // ignore storage quota errors
  }
}

export function isCacheExpired(meta: CacheMetadata, now = Date.now()): boolean {
  return now - meta.createdAt >= meta.ttlMs;
}

export async function purgeTransientBrowserOriginStores(): Promise<{
  legacyKeysRemoved: number;
  sessionEntriesCleared: number;
  cacheStoragesDeleted: number;
  indexedDbsDeleted: number;
  opfsEntriesDeleted: number;
}> {
  const legacyKeysRemoved = clearLegacySettingsKeys();

  let sessionEntriesCleared = 0;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionEntriesCleared = sessionStorage.length;
      if (sessionEntriesCleared > 0) {
        sessionStorage.clear();
      }
    }
  } catch {
    // ignore
  }

  let cacheStoragesDeleted = 0;
  try {
    if (typeof caches !== 'undefined') {
      const names = await caches.keys();
      for (const name of names) {
        const deleted = await caches.delete(name);
        if (deleted) cacheStoragesDeleted++;
      }
    }
  } catch {
    // ignore
  }

  let indexedDbsDeleted = 0;
  try {
    if (
      typeof indexedDB !== 'undefined' &&
      typeof indexedDB.databases === 'function'
    ) {
      const dbs = await indexedDB.databases();
      for (const db of dbs) {
        if (!db.name) continue;
        await new Promise<void>((resolve) => {
          const req = indexedDB.deleteDatabase(db.name!);
          req.onsuccess = () => {
            indexedDbsDeleted++;
            resolve();
          };
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        });
      }
    }
  } catch {
    // ignore
  }

  let opfsEntriesDeleted = 0;
  try {
    const storageApi = navigator?.storage as
      | (StorageManager & {
          getDirectory?: () => Promise<FileSystemDirectoryHandle>;
        })
      | undefined;
    if (storageApi && typeof storageApi.getDirectory === 'function') {
      const root = await storageApi.getDirectory();
      const entriesIter = (
        root as FileSystemDirectoryHandle & {
          keys?: () => AsyncIterable<string>;
        }
      ).keys?.();
      if (entriesIter) {
        const names: string[] = [];
        for await (const name of entriesIter) {
          names.push(name);
        }
        for (const name of names) {
          await root.removeEntry(name, { recursive: true });
          opfsEntriesDeleted++;
        }
      }
    }
  } catch {
    // ignore
  }

  return {
    legacyKeysRemoved,
    sessionEntriesCleared,
    cacheStoragesDeleted,
    indexedDbsDeleted,
    opfsEntriesDeleted,
  };
}

export async function purgeExpiredCacheIfNeeded(
  now = Date.now()
): Promise<{ purged: boolean; meta: CacheMetadata }> {
  const meta = loadCacheMetadata(now);
  if (!isCacheExpired(meta, now)) {
    return { purged: false, meta };
  }

  await purgeTransientBrowserOriginStores();
  clearEstimatorCache();
  clearIdleWorkerCaches();

  const updated: CacheMetadata = {
    createdAt: now,
    lastClearedAt: now,
    lastAutoPurgeAt: now,
    ttlMs: CACHE_TTL_MS,
  };
  saveCacheMetadata(updated);
  return { purged: true, meta: updated };
}

export function clearQueueWorkingBuffers(
  items: ImageQueueItem[]
): ImageQueueItem[] {
  return items.map((it) => {
    if (it.thumbnailUrl) URL.revokeObjectURL(it.thumbnailUrl);
    if (it.convertedUrl) URL.revokeObjectURL(it.convertedUrl);
    if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);

    if (it.itemKind === 'passthrough') {
      return {
        ...it,
        thumbnailUrl: undefined,
        thumbnailSize: undefined,
        status: 'idle' as const,
        statusMessage: undefined,
        convertedBlob: undefined,
        convertedSize: undefined,
      };
    }

    return {
      ...it,
      thumbnailUrl: undefined,
      thumbnailSize: undefined,
      status: 'idle' as const,
      statusMessage: undefined,
      convertedBlob: undefined,
      convertedUrl: undefined,
      convertedFormat: undefined,
      convertedSize: undefined,
      convertedWidth: undefined,
      convertedHeight: undefined,
      qualityMetrics: undefined,
      metadataVerified: false,
      settingsSignature: undefined,
      isPreviewing: false,
      previewUrl: undefined,
      previewFormat: undefined,
      previewSize: undefined,
      previewWidth: undefined,
      previewHeight: undefined,
      previewVerified: undefined,
      previewSettingsSignature: undefined,
      previewError: undefined,
    };
  });
}

async function inspectOpfsUsage(): Promise<{ count: number; bytes: number }> {
  try {
    const storageApi = navigator?.storage as
      | (StorageManager & {
          getDirectory?: () => Promise<FileSystemDirectoryHandle>;
        })
      | undefined;
    if (!storageApi || typeof storageApi.getDirectory !== 'function') {
      return { count: 0, bytes: 0 };
    }
    const root = await storageApi.getDirectory();
    let count = 0;
    let bytes = 0;

    const walk = async (dir: FileSystemDirectoryHandle): Promise<void> => {
      const values = (
        dir as FileSystemDirectoryHandle & {
          values?: () => AsyncIterable<FileSystemHandle>;
        }
      ).values?.();
      if (!values) return;
      for await (const handle of values) {
        if (handle.kind === 'file') {
          count++;
          try {
            const f = await (handle as FileSystemFileHandle).getFile();
            bytes += f.size;
          } catch {
            // ignore
          }
        } else if (handle.kind === 'directory') {
          await walk(handle as FileSystemDirectoryHandle);
        }
      }
    };

    await walk(root);
    return { count, bytes };
  } catch {
    return { count: 0, bytes: 0 };
  }
}

export async function collectBrowserCacheAudit(
  items: ImageQueueItem[],
  sidecarEntries: Iterable<{ content: string }>,
  now = Date.now()
): Promise<BrowserCacheAudit> {
  let convertedBlobsCount = 0;
  let convertedBlobsBytes = 0;
  let thumbnailsCount = 0;
  let thumbnailsBytes = 0;
  let previewsCount = 0;
  let previewsBytes = 0;
  let sourceQueueCount = items.length;
  let sourceQueueReferenceBytes = 0;

  for (const it of items) {
    sourceQueueReferenceBytes += it.sourceSize;
    if (
      it.itemKind !== 'passthrough' &&
      it.convertedBlob &&
      it.convertedBlob.size > 0
    ) {
      convertedBlobsCount++;
      convertedBlobsBytes += it.convertedBlob.size;
    }
    if (it.thumbnailUrl) {
      thumbnailsCount++;
      thumbnailsBytes += it.thumbnailSize ?? 0;
    }
    if (it.previewUrl && it.previewSize) {
      previewsCount++;
      previewsBytes += it.previewSize;
    }
  }

  const textEnc = new TextEncoder();
  let sidecarRecordsCount = 0;
  let sidecarRecordsBytes = 0;
  for (const rec of sidecarEntries) {
    sidecarRecordsCount++;
    sidecarRecordsBytes += textEnc.encode(rec.content).byteLength;
  }

  const encodeCoreStats = getEncodeCoreCacheStats();
  const estStats = getEstimatorCacheStats();
  const workerPool = getWorkerPoolStats();
  const encoderCacheEntries = Math.max(
    encodeCoreStats.bppEntries,
    estStats.bppEntries
  );
  const encoderCacheBytes =
    encodeCoreStats.sampleBytes + encoderCacheEntries * 64;

  let localStorageTotalBytes = 0;
  let localStorageSettingsBytes = 0;
  let localStorageLegacyCount = 0;
  let localStorageLegacyBytes = 0;
  let localStorageOtherCount = 0;
  let localStorageOtherBytes = 0;
  const legacySet = new Set(LEGACY_SETTINGS_KEYS);

  try {
    if (typeof localStorage !== 'undefined') {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k) continue;
        const v = localStorage.getItem(k) ?? '';
        const bytes = measureStorageStringBytes(k, v);
        localStorageTotalBytes += bytes;
        if (k === SETTINGS_STORAGE_KEY || UI_SETTINGS_KEYS.has(k)) {
          localStorageSettingsBytes += bytes;
        } else if (legacySet.has(k)) {
          localStorageLegacyCount++;
          localStorageLegacyBytes += bytes;
        } else {
          localStorageOtherCount++;
          localStorageOtherBytes += bytes;
        }
      }
    }
  } catch {
    // ignore
  }

  let sessionStorageCount = 0;
  let sessionStorageBytes = 0;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorageCount = sessionStorage.length;
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (!k) continue;
        const v = sessionStorage.getItem(k) ?? '';
        sessionStorageBytes += measureStorageStringBytes(k, v);
      }
    }
  } catch {
    // ignore
  }

  const cacheStorageNames: string[] = [];
  let cacheStorageBytes = 0;
  try {
    if (typeof caches !== 'undefined') {
      const names = await caches.keys();
      for (const name of names) {
        cacheStorageNames.push(name);
        try {
          const cache = await caches.open(name);
          const reqs = await cache.keys();
          for (const req of reqs) {
            const resp = await cache.match(req);
            if (!resp) continue;
            const lenHeader = resp.headers.get('content-length');
            if (lenHeader && Number.isFinite(Number(lenHeader))) {
              cacheStorageBytes += Number(lenHeader);
            } else {
              const buf = await resp.clone().arrayBuffer();
              cacheStorageBytes += buf.byteLength;
            }
          }
        } catch {
          // ignore unreadable opaque cache entries
        }
      }
    }
  } catch {
    // ignore
  }

  const indexedDbNames: string[] = [];
  try {
    if (
      typeof indexedDB !== 'undefined' &&
      typeof indexedDB.databases === 'function'
    ) {
      const dbs = await indexedDB.databases();
      for (const db of dbs) {
        if (db.name) indexedDbNames.push(db.name);
      }
    }
  } catch {
    // ignore
  }

  const opfs = await inspectOpfsUsage();

  let serviceWorkerCount = 0;
  try {
    if (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      navigator.serviceWorker?.getRegistrations
    ) {
      const regs = await navigator.serviceWorker.getRegistrations();
      serviceWorkerCount = regs.length;
    }
  } catch {
    // ignore
  }

  let originUsageBytes: number | null = null;
  let originQuotaBytes: number | null = null;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      originUsageBytes =
        typeof est.usage === 'number' ? est.usage : null;
      originQuotaBytes =
        typeof est.quota === 'number' ? est.quota : null;
    }
  } catch {
    // ignore
  }

  const meta = loadCacheMetadata(now);
  const expiresInMs = Math.max(0, meta.ttlMs - (now - meta.createdAt));

  const workingCacheBytes =
    convertedBlobsBytes +
    thumbnailsBytes +
    previewsBytes +
    sidecarRecordsBytes +
    encoderCacheBytes +
    localStorageLegacyBytes +
    sessionStorageBytes +
    cacheStorageBytes +
    opfs.bytes;

  return {
    workingCacheBytes,
    convertedBlobsCount,
    convertedBlobsBytes,
    thumbnailsCount,
    thumbnailsBytes,
    previewsCount,
    previewsBytes,
    sidecarRecordsCount,
    sidecarRecordsBytes,
    encoderCacheEntries,
    encoderCacheBytes,
    workerPool,
    sourceQueueCount,
    sourceQueueReferenceBytes,
    localStorageTotalBytes,
    localStorageSettingsBytes,
    localStorageLegacyCount,
    localStorageLegacyBytes,
    localStorageOtherCount,
    localStorageOtherBytes,
    sessionStorageCount,
    sessionStorageBytes,
    cacheStorageNames,
    cacheStorageBytes,
    indexedDbNames,
    opfsFilesCount: opfs.count,
    opfsBytes: opfs.bytes,
    serviceWorkerCount,
    originUsageBytes,
    originQuotaBytes,
    meta,
    expiresInMs,
    auditedAt: now,
  };
}
