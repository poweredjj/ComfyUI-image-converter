import { getSettingsSignature } from './settingsStorage';
import { estimateBppInWorker } from './workerPool';
import type {
  CompressionSettings,
  ImageQueueItem,
  StorageSummary,
} from '../types/converter';

const bppCache = new Map<string, number>();

export function getEstimatorCacheStats(): { bppEntries: number } {
  return { bppEntries: bppCache.size };
}

export function clearEstimatorCache(): void {
  bppCache.clear();
}

export async function measureSampleBytesPerPixel(
  settings: CompressionSettings
): Promise<number> {
  const sig = getSettingsSignature(settings);
  const cached = bppCache.get(sig);
  if (cached !== undefined) return cached;

  const bpp = await estimateBppInWorker(settings);
  bppCache.set(sig, bpp);
  return bpp;
}

export function computeStorageSummary(
  items: ImageQueueItem[],
  settings: CompressionSettings,
  estimatedBpp: number,
  isEstimating: boolean
): StorageSummary {
  const currentSig = getSettingsSignature(settings);
  let convertedSourceBytes = 0;
  let convertedOutputBytes = 0;
  let convertedCount = 0;

  let estimatedTotalSourceBytes = 0;
  let estimatedTotalOutputBytes = 0;

  const containerOverhead = 650;
  let imageItemCount = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.itemKind === 'passthrough') continue;
    imageItemCount++;
    estimatedTotalSourceBytes += item.sourceSize;

    if (
      (item.status === 'converted' || item.status === 'warning') &&
      item.convertedSize !== undefined
    ) {
      convertedCount++;
      convertedSourceBytes += item.sourceSize;
      convertedOutputBytes += item.convertedSize;

      if (item.settingsSignature === currentSig) {
        estimatedTotalOutputBytes += item.convertedSize;
        continue;
      }
    }

    const scaledPixels =
      Math.max(1, item.width) * Math.max(1, item.height);
    const metaBytes = item.metadata.totalMetadataBytes;
    const predictedBytes = Math.round(
      scaledPixels * estimatedBpp + metaBytes + containerOverhead
    );
    estimatedTotalOutputBytes += predictedBytes;
  }

  if (imageItemCount === 0) {
    const genericSourceBytes = 1_850_000;
    const genericMetaBytes = 18_000;
    const scaledPixels = 1024 * 1024;
    estimatedTotalSourceBytes = genericSourceBytes;
    estimatedTotalOutputBytes = Math.round(
      scaledPixels * estimatedBpp + genericMetaBytes + containerOverhead
    );
  }

  const actualNetDeltaBytes = convertedSourceBytes - convertedOutputBytes;
  const actualDeltaPercent =
    convertedSourceBytes > 0
      ? (actualNetDeltaBytes / convertedSourceBytes) * 100
      : 0;

  const estimatedNetDeltaBytes =
    estimatedTotalSourceBytes - estimatedTotalOutputBytes;
  const estimatedDeltaPercent =
    estimatedTotalSourceBytes > 0
      ? (estimatedNetDeltaBytes / estimatedTotalSourceBytes) * 100
      : 0;

  return {
    convertedSourceBytes,
    convertedOutputBytes,
    actualNetDeltaBytes,
    actualDeltaPercent,
    convertedCount,
    estimatedTotalSourceBytes,
    estimatedTotalOutputBytes,
    estimatedNetDeltaBytes,
    estimatedDeltaPercent,
    estimatedBpp,
    isEstimating,
    sampleFormat: 'avif',
  };
}
