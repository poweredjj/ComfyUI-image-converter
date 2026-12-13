export type TargetFormat = 'avif' | 'jpeg' | 'png';
export type SourceFormat = 'png' | 'jpeg' | 'webp' | 'avif' | 'unknown';
export type ThumbnailSize = 's' | 'm' | 'l';
export type SplitDirection = 'vertical' | 'horizontal' | 'single';
export type ComputeEngine = 'gpu' | 'cpu';

export interface GpuAdapterInfo {
  id: string;
  name: string;
  vendor?: string;
  powerPreference: 'high-performance' | 'low-power';
  maxTextureSize: number;
  estimatedMaxConcurrency: number;
  hasHardwareAv1: boolean;
}

export interface ComputeCapabilities {
  hasWebGL2: boolean;
  hasWebCodecsAv1: boolean;
  hasHardwareAv1: boolean;
  hasNativeAvifBlob: boolean;
  cpuThreads: number;
  gpuMaxConcurrency: number;
  gpuAdapters: GpuAdapterInfo[];
  gpuRendererName?: string;
}

export interface PngTimeStamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface ImageTimestamps {
  lastModified?: number;
  creationTimeText?: string;
  pngTime?: PngTimeStamp;
  exifDateTime?: string;
  exifDateTimeOriginal?: string;
  exifDateTimeDigitized?: string;
}

export interface ComfyMetadata {
  workflowJson?: string;
  promptJson?: string;
  parameters?: string;
  extraTextChunks: Record<string, string>;
  timestamps?: ImageTimestamps;
  hasWorkflow: boolean;
  hasPrompt: boolean;
  rawContainer: string;
  nodeCount?: number;
  detectedModel?: string;
  totalMetadataBytes: number;
}

export interface AvifSettings {
  crf: number; // 0..63 (lower = higher quality, default 18)
  speed: number; // 0..9 internal libaom speed (0 = effort 10 max compression, 9 = effort 1 fastest)
  subsample: '420' | '444';
  lossless: boolean;
}

export interface JpegSettings {
  quality: number; // 1..100
  progressive: boolean;
  subsample: '420' | '444';
}

export interface PngSettings {
  mode: 'lossless' | 'quantized';
  maxColors: number; // 16..256 when quantized
  stripNonComfyChunks: boolean;
}

export interface CompressionSettings {
  format: TargetFormat;
  avif: AvifSettings;
  jpeg: JpegSettings;
  png: PngSettings;
  resizeScale: 1 | 0.75 | 0.5;
  concurrency: number;
  useMaxConcurrency: boolean;
  engine: ComputeEngine;
  gpuId?: string;
  thumbnailSize: ThumbnailSize;
  splitDirection: SplitDirection;
  copyUnsupportedFiles: boolean;
}

export type ConversionStatus =
  | 'idle'
  | 'queued'
  | 'converting'
  | 'converted'
  | 'warning'
  | 'error';

export type QueueItemKind = 'image' | 'passthrough';

export interface ReportListItem {
  path: string;
  detail: string;
  size?: number;
}

export interface ImageQueueItem {
  id: string;
  itemKind?: QueueItemKind;
  name: string;
  relativePath: string;
  sourceFile: File;
  sourceUrl: string;
  thumbnailUrl?: string;
  thumbnailSize?: number;
  sourceFormat: SourceFormat;
  sourceSize: number;
  width: number;
  height: number;
  metadata: ComfyMetadata;
  status: ConversionStatus;
  statusMessage?: string;
  convertedBlob?: Blob;
  convertedUrl?: string;
  convertedFormat?: TargetFormat;
  convertedSize?: number;
  convertedWidth?: number;
  convertedHeight?: number;
  metadataVerified: boolean;
  settingsSignature?: string;
  isPreviewing?: boolean;
  previewUrl?: string;
  previewFormat?: TargetFormat;
  previewSize?: number;
  previewWidth?: number;
  previewHeight?: number;
  previewVerified?: boolean;
  previewSettingsSignature?: string;
  previewError?: string;
}

export interface OperationState {
  active: boolean;
  kind: 'idle' | 'scanning' | 'converting' | 'zipping';
  label: string;
  completed: number;
  total: number;
  currentFileName: string;
  startedAt?: number;
  elapsedSeconds?: number;
  etaSeconds?: number | null;
}

export interface StorageSummary {
  convertedSourceBytes: number;
  convertedOutputBytes: number;
  actualNetDeltaBytes: number; // positive = saved, negative = added
  actualDeltaPercent: number;
  convertedCount: number;
  estimatedTotalSourceBytes: number;
  estimatedTotalOutputBytes: number;
  estimatedNetDeltaBytes: number; // positive = saved, negative = added
  estimatedDeltaPercent: number;
  estimatedBpp: number;
  isEstimating: boolean;
  sampleFormat: TargetFormat;
}
