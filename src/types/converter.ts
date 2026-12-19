export type TargetFormat = 'avif';
export type SourceFormat = 'png' | 'jpeg' | 'webp' | 'avif' | 'unknown';
export type ThumbnailSize = 's' | 'm' | 'l';
export type SplitDirection = 'vertical' | 'horizontal' | 'wipe' | 'single';
export type ComputeEngine = 'gpu' | 'cpu';
export type QualityMode = 'manual' | 'targetSsim';
export type DiskCollisionPolicy = 'rename' | 'overwrite';
export type DiffAmplification = 'off' | 1 | 4 | 12;

export interface QualityMetrics {
  ssim: number; // 0..1 perceptual structural similarity
  psnr: number; // dB (capped at 99.9 in UI)
  chosenCrf?: number; // present when Auto-CRF picked a CRF
}

export interface DiskHandleRW extends FileSystemFileHandle {
  move?: (
    destinationDirectory: FileSystemDirectoryHandle,
    newName?: string
  ) => Promise<void>;
  queryPermission?: (descriptor?: {
    mode?: 'read' | 'readwrite';
  }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: {
    mode?: 'read' | 'readwrite';
  }) => Promise<PermissionState>;
}

export interface DiskDirHandleRW extends FileSystemDirectoryHandle {
  queryPermission?: (descriptor?: {
    mode?: 'read' | 'readwrite';
  }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: {
    mode?: 'read' | 'readwrite';
  }) => Promise<PermissionState>;
}

export interface DiskItemHandles {
  rootDirHandle: DiskDirHandleRW;
  parentDirHandle: DiskDirHandleRW;
  fileHandle: DiskHandleRW;
}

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
  effort: number; // 0..10 (higher = slower/more compression, mapped to libaom speed 10..0, default 4)
  retryAtEffortZeroOnTimeout: boolean; // abort slow single-image encode after timeout and retry once with effort = 0
  effortTimeoutSeconds: number; // timeout threshold in seconds (default 30)
  subsample: '420' | '444';
  qualityMode: QualityMode;
  targetSsim: number; // e.g. 0.985
}

export interface CompressionSettings {
  avif: AvifSettings;
  recompressAvif: boolean;
  diskAccessOnDrop: boolean;
  diskCollisionPolicy: DiskCollisionPolicy;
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
  renameFrom?: string;
  renameTo?: string;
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
  qualityMetrics?: QualityMetrics;
  settingsSignature?: string;
  diskHandles?: DiskItemHandles;
  diskExportState?: 'pending' | 'moved_and_written' | 'error';
  diskConvertedBackupPath?: string;
  diskOutputPath?: string;
  isPreviewing?: boolean;
  previewUrl?: string;
  previewFormat?: TargetFormat;
  previewSize?: number;
  previewWidth?: number;
  previewHeight?: number;
  previewVerified?: boolean;
  previewQualityMetrics?: QualityMetrics;
  previewSettingsSignature?: string;
  previewError?: string;
  previewEngineFallback?: boolean;
}

export interface OperationState {
  active: boolean;
  kind: 'idle' | 'scanning' | 'converting' | 'zipping' | 'writing-disk';
  label: string;
  completed: number;
  total: number;
  currentFileName: string;
  startedAt?: number;
  elapsedSeconds?: number;
  etaSeconds?: number | null;
  processedSourceBytes?: number;
  processedOutputBytes?: number;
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
