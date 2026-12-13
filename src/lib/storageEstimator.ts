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

  const containerOverhead =
    settings.format === 'avif' ? 650 : settings.format === 'jpeg' ? 750 : 250;

  const imageItems = items.filter((it) => it.itemKind !== 'passthrough');

  for (const item of imageItems) {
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
      Math.max(1, Math.round(item.width * settings.resizeScale)) *
      Math.max(1, Math.round(item.height * settings.resizeScale));
    const metaBytes = item.metadata.totalMetadataBytes;
    const predictedBytes = Math.round(
      scaledPixels * estimatedBpp + metaBytes + containerOverhead
    );
    estimatedTotalOutputBytes += predictedBytes;
  }

  if (imageItems.length === 0) {
    const genericSourceBytes = 1_850_000;
    const genericMetaBytes = 18_000;
    const scaledPixels =
      Math.round(1024 * settings.resizeScale) *
      Math.round(1024 * settings.resizeScale);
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
    sampleFormat: settings.format,
  };
}
