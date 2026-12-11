import { encodeRawImageData } from './imageEncoder';
import { getSettingsSignature } from './settingsStorage';
import type {
  CompressionSettings,
  ImageQueueItem,
  StorageSummary,
} from '../types/converter';

const SAMPLE_SIZE = 192;
let cachedSampleImageData: ImageData | null = null;
const bppCache = new Map<string, number>();

/**
 * Generates an internal deterministic procedural sample (192x192) containing
 * studio-grade smooth gradients, crisp geometric edges, and fine organic noise
 * so codec size projections reflect real AI render entropy rather than static constants.
 */
function getInternalCalibrationSample(): ImageData {
  if (cachedSampleImageData) return cachedSampleImageData;

  const data = new Uint8ClampedArray(SAMPLE_SIZE * SAMPLE_SIZE * 4);
  for (let y = 0; y < SAMPLE_SIZE; y++) {
    for (let x = 0; x < SAMPLE_SIZE; x++) {
      const idx = (y * SAMPLE_SIZE + x) * 4;
      const nx = x / SAMPLE_SIZE;
      const ny = y / SAMPLE_SIZE;

      // Smooth studio backdrop gradient + radial highlight
      const dx = nx - 0.45;
      const dy = ny - 0.4;
      const radial = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) * 1.8);

      // Fine organic texture + crisp edges (mirroring ComfyUI detail + flat areas)
      const wave =
        Math.sin(nx * 24) * Math.cos(ny * 20) * 18 +
        Math.sin((nx + ny) * 42) * 10;
      const edgeMask = nx > 0.28 && nx < 0.72 && ny > 0.25 && ny < 0.78 ? 1 : 0;

      // Deterministic pseudo-noise for realistic film/diffusion grain
      const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const grain = ((hash - Math.floor(hash)) - 0.5) * 14;

      const r = Math.min(
        255,
        Math.max(0, 42 + radial * 150 + edgeMask * 38 + wave + grain)
      );
      const g = Math.min(
        255,
        Math.max(0, 48 + ny * 95 + radial * 85 + edgeMask * 18 + wave * 0.6 + grain)
      );
      const b = Math.min(
        255,
        Math.max(0, 65 + (1 - nx) * 110 + radial * 70 - edgeMask * 12 + grain)
      );

      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }

  cachedSampleImageData = new ImageData(data, SAMPLE_SIZE, SAMPLE_SIZE);
  return cachedSampleImageData;
}

export async function measureSampleBytesPerPixel(
  settings: CompressionSettings
): Promise<number> {
  const sig = getSettingsSignature(settings);
  const cached = bppCache.get(sig);
  if (cached !== undefined) return cached;

  const sample = getInternalCalibrationSample();
  // Encode sample at 1x to measure pure codec bpp, then resizeScale scales pixel count
  const sampleBytes = await encodeRawImageData(sample, {
    ...settings,
    resizeScale: 1,
  });

  // Subtract small container header overhead (~350 bytes) to isolate pixel payload bpp
  const payloadBytes = Math.max(256, sampleBytes.length - 350);
  const bpp = payloadBytes / (SAMPLE_SIZE * SAMPLE_SIZE);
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

  // Container header + EXIF/chunk framing overhead per file
  const containerOverhead =
    settings.format === 'avif' ? 650 : settings.format === 'jpeg' ? 750 : 250;

  for (const item of items) {
    estimatedTotalSourceBytes += item.sourceSize;

    if (
      (item.status === 'converted' || item.status === 'warning') &&
      item.convertedSize !== undefined
    ) {
      convertedCount++;
      convertedSourceBytes += item.sourceSize;
      convertedOutputBytes += item.convertedSize;

      // If already converted under the exact active settings, use exact size in total batch forecast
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

  // If queue is empty, model a generic 1024x1024 ComfyUI PNG (~1.8 MB + 18 KB workflow) benchmark
  if (items.length === 0) {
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
