import encodeAvif from '@jsquash/avif/encode';
import UPNG from 'upng-js';
import {
  extractComfyMetadata,
  extractImageDimensionsFromBytes,
  injectAvifMetadata,
  injectPngMetadata,
  verifyConvertedMetadata1To1,
} from './comfyMetadata';
import { getSettingsSignature } from './settingsStorage';
import type {
  ComfyMetadata,
  CompressionSettings,
  ComputeCapabilities,
  GpuAdapterInfo,
  QualityMetrics,
  TargetFormat,
} from '../types/converter';

export interface ConvertExpectedIdentity {
  correlationId?: string;
  expectedName?: string;
  expectedSize?: number;
  expectedWidth?: number;
  expectedHeight?: number;
}

export interface WorkerEncodedPayload {
  buffer: ArrayBuffer;
  mimeType: string;
  width: number;
  height: number;
  format: TargetFormat;
  metadataVerified: boolean;
  qualityMetrics?: QualityMetrics;
  warningMessage?: string;
  correlationId?: string;
}

const SAMPLE_SIZE = 192;
let cachedSampleImageData: ImageData | null = null;
const bppCache = new Map<string, number>();
let cachedCapabilities: ComputeCapabilities | null = null;

export function getEncodeCoreCacheStats(): {
  bppEntries: number;
  sampleBytes: number;
} {
  return {
    bppEntries: bppCache.size,
    sampleBytes: cachedSampleImageData ? cachedSampleImageData.data.byteLength : 0,
  };
}

export function clearEncodeCoreCaches(): void {
  bppCache.clear();
  cachedSampleImageData = null;
}

// Persistent per-worker WebGL2 resources (avoids exhausting browser WebGL contexts)
interface WebGL2Pipeline {
  canvas: OffscreenCanvas;
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  texture: WebGLTexture;
  vao: WebGLVertexArrayObject;
  powerPreference: 'high-performance' | 'low-power';
}

let glPipeline: WebGL2Pipeline | null = null;
let glPipelineFailed = false;
let gpuLockTail: Promise<void> = Promise.resolve();

async function withGpuLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const prev = gpuLockTail;
  let release!: () => void;
  gpuLockTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export function avifCrfToQuality(crf: number): number {
  const clamped = Math.max(0, Math.min(63, crf));
  return Math.max(0, Math.min(100, Math.round(100 - (clamped / 63) * 100)));
}

export function getTargetMimeType(format: TargetFormat): string {
  switch (format) {
    case 'avif':
      return 'image/avif';
    case 'png':
      return 'image/png';
  }
}

export function computeSsimAndPsnr(
  refRgba: Uint8ClampedArray | Uint8Array,
  testRgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): { ssim: number; psnr: number } {
  const pixelCount = Math.max(1, width * height);
  const len = Math.min(refRgba.length, testRgba.length, pixelCount * 4);
  if (len < 4) {
    return { ssim: 1, psnr: 99.9 };
  }

  let sse = 0;
  for (let i = 0; i < len; i += 4) {
    const dr = refRgba[i] - testRgba[i];
    const dg = refRgba[i + 1] - testRgba[i + 1];
    const db = refRgba[i + 2] - testRgba[i + 2];
    sse += dr * dr + dg * dg + db * db;
  }

  if (sse === 0) {
    return { ssim: 1, psnr: 99.9 };
  }

  const mse = sse / (pixelCount * 3);
  const psnr = Math.min(
    99.9,
    Math.max(0, 10 * Math.log10((255 * 255) / mse))
  );

  // Compute BT.601 luma for fast perceptual block SSIM
  const lumaRef = new Float32Array(pixelCount);
  const lumaTest = new Float32Array(pixelCount);
  for (let p = 0, i = 0; p < pixelCount && i < len; p++, i += 4) {
    lumaRef[p] =
      0.299 * refRgba[i] + 0.587 * refRgba[i + 1] + 0.114 * refRgba[i + 2];
    lumaTest[p] =
      0.299 * testRgba[i] + 0.587 * testRgba[i + 1] + 0.114 * testRgba[i + 2];
  }

  const c1 = 6.5025; // (0.01 * 255)^2
  const c2 = 58.5225; // (0.03 * 255)^2

  if (width < 8 || height < 8) {
    let sumX = 0;
    let sumY = 0;
    for (let p = 0; p < pixelCount; p++) {
      sumX += lumaRef[p];
      sumY += lumaTest[p];
    }
    const muX = sumX / pixelCount;
    const muY = sumY / pixelCount;
    let varX = 0;
    let varY = 0;
    let covXY = 0;
    for (let p = 0; p < pixelCount; p++) {
      const dx = lumaRef[p] - muX;
      const dy = lumaTest[p] - muY;
      varX += dx * dx;
      varY += dy * dy;
      covXY += dx * dy;
    }
    varX /= pixelCount;
    varY /= pixelCount;
    covXY /= pixelCount;
    const ssimSingle =
      ((2 * muX * muY + c1) * (2 * covXY + c2)) /
      ((muX * muX + muY * muY + c1) * (varX + varY + c2));
    return {
      ssim: Math.max(0, Math.min(1, ssimSingle)),
      psnr: Number(psnr.toFixed(2)),
    };
  }

  const blockSize = 8;
  const step = pixelCount > 1_500_000 ? 8 : 4;
  let ssimSum = 0;
  let blockCount = 0;

  for (let y = 0; y <= height - blockSize; y += step) {
    for (let x = 0; x <= width - blockSize; x += step) {
      let sumX = 0;
      let sumY = 0;
      let sumX2 = 0;
      let sumY2 = 0;
      let sumXY = 0;

      for (let by = 0; by < blockSize; by++) {
        const rowOffset = (y + by) * width + x;
        for (let bx = 0; bx < blockSize; bx++) {
          const lx = lumaRef[rowOffset + bx];
          const ly = lumaTest[rowOffset + bx];
          sumX += lx;
          sumY += ly;
          sumX2 += lx * lx;
          sumY2 += ly * ly;
          sumXY += lx * ly;
        }
      }

      const n = 64;
      const muX = sumX / n;
      const muY = sumY / n;
      const varX = Math.max(0, sumX2 / n - muX * muX);
      const varY = Math.max(0, sumY2 / n - muY * muY);
      const covXY = sumXY / n - muX * muY;

      const ssimBlock =
        ((2 * muX * muY + c1) * (2 * covXY + c2)) /
        ((muX * muX + muY * muY + c1) * (varX + varY + c2));
      ssimSum += ssimBlock;
      blockCount++;
    }
  }

  const ssim = blockCount > 0 ? ssimSum / blockCount : 1;
  return {
    ssim: Number(Math.max(0, Math.min(1, ssim)).toFixed(5)),
    psnr: Number(psnr.toFixed(2)),
  };
}

async function decodeEncodedBytesToRgba(
  bytes: Uint8Array,
  mimeType: string,
  expectedWidth: number,
  expectedHeight: number
): Promise<Uint8ClampedArray | null> {
  if (typeof createImageBitmap !== 'function') return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(new Blob([copy.buffer], { type: mimeType }));
    if (bitmap.width !== expectedWidth || bitmap.height !== expectedHeight) {
      return null;
    }
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(expectedWidth, expectedHeight);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, expectedWidth, expectedHeight);
      return ctx.getImageData(0, 0, expectedWidth, expectedHeight).data;
    }
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = expectedWidth;
      canvas.height = expectedHeight;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, expectedWidth, expectedHeight);
      return ctx.getImageData(0, 0, expectedWidth, expectedHeight).data;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      bitmap?.close();
    } catch {
      // ignore
    }
  }
}

function getWebGL2Pipeline(
  width: number,
  height: number,
  powerPreference: 'high-performance' | 'low-power' = 'high-performance'
): WebGL2Pipeline | null {
  if (glPipelineFailed || typeof OffscreenCanvas === 'undefined') {
    return null;
  }

  if (glPipeline && glPipeline.powerPreference !== powerPreference) {
    try {
      glPipeline.gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // ignore
    }
    glPipeline = null;
  }

  if (!glPipeline) {
    try {
      const canvas = new OffscreenCanvas(width, height);
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference,
      });
      if (!gl) {
        glPipelineFailed = true;
        return null;
      }

      const vsSrc = `#version 300 es
        in vec2 aPos;
        out vec2 vUv;
        void main() {
          gl_Position = vec4(aPos, 0.0, 1.0);
          vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
        }
      `;
      const fsSrc = `#version 300 es
        precision highp float;
        uniform sampler2D uTex;
        in vec2 vUv;
        out vec4 outColor;
        void main() {
          outColor = texture(uTex, vUv);
        }
      `;

      const compileShader = (type: number, source: string) => {
        const shader = gl.createShader(type);
        if (!shader) throw new Error('Shader allocation failed');
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          const info = gl.getShaderInfoLog(shader);
          gl.deleteShader(shader);
          throw new Error(info || 'Shader compile failed');
        }
        return shader;
      };

      const vs = compileShader(gl.VERTEX_SHADER, vsSrc);
      const fs = compileShader(gl.FRAGMENT_SHADER, fsSrc);
      const program = gl.createProgram();
      if (!program) throw new Error('Program allocation failed');
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);

      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) || 'Program link failed');
      }

      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      const texture = gl.createTexture();
      if (!vao || !vbo || !texture) {
        throw new Error('WebGL resource creation failed');
      }

      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW
      );
      const loc = gl.getAttribLocation(program, 'aPos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);

      glPipeline = { canvas, gl, program, texture, vao, powerPreference };
    } catch {
      glPipelineFailed = true;
      return null;
    }
  }

  if (glPipeline.canvas.width !== width) glPipeline.canvas.width = width;
  if (glPipeline.canvas.height !== height) glPipeline.canvas.height = height;
  return glPipeline;
}

function renderBitmapOnGpuCanvas(
  bitmap: ImageBitmap,
  targetWidth: number,
  targetHeight: number,
  powerPreference: 'high-performance' | 'low-power' = 'high-performance'
): OffscreenCanvas | null {
  const pipe = getWebGL2Pipeline(targetWidth, targetHeight, powerPreference);
  if (!pipe) return null;

  const { canvas, gl, program, texture, vao } = pipe;
  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    throw new Error(
      `GPU pipeline canvas dimension mismatch (${canvas.width}x${canvas.height} vs ${targetWidth}x${targetHeight})`
    );
  }
  const isDownscale = targetWidth < bitmap.width || targetHeight < bitmap.height;

  gl.viewport(0, 0, targetWidth, targetHeight);
  gl.disable(gl.BLEND);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);

  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  if (isDownscale) {
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  } else {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }

  gl.useProgram(program);
  gl.bindVertexArray(vao);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.bindVertexArray(null);
  gl.finish();

  // Copy immediately to a fresh task-owned OffscreenCanvas so the shared WebGL2 canvas
  // is never exposed across async encoding boundaries.
  const isolated = new OffscreenCanvas(targetWidth, targetHeight);
  const isoCtx = isolated.getContext('2d');
  if (!isoCtx) {
    return null;
  }
  isoCtx.globalCompositeOperation = 'copy';
  isoCtx.drawImage(canvas, 0, 0, targetWidth, targetHeight);
  return isolated;
}

function renderBitmapOn2DOffscreenCanvas(
  bitmap: ImageBitmap,
  targetWidth: number,
  targetHeight: number
): OffscreenCanvas {
  const canvas = new OffscreenCanvas(targetWidth, targetHeight);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Unable to acquire OffscreenCanvas 2D context');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
  return canvas;
}

function cleanGpuRendererName(raw: string): string {
  // Strip verbose ANGLE wrapper while keeping the GPU device name readable
  const m = /ANGLE\s*\([^,]+,\s*([^,)]+)/i.exec(raw);
  if (m && m[1]) {
    return m[1].trim();
  }
  return raw.trim();
}

function probeMaxWebGL2Contexts(
  powerPreference: 'high-performance' | 'low-power',
  cap = 8
): number {
  if (typeof OffscreenCanvas === 'undefined') return 1;
  const contexts: WebGL2RenderingContext[] = [];
  try {
    for (let i = 0; i < cap; i++) {
      const c = new OffscreenCanvas(32, 32);
      const gl = c.getContext('webgl2', {
        powerPreference,
        antialias: false,
        depth: false,
        stencil: false,
      });
      if (!gl || gl.isContextLost()) break;
      contexts.push(gl);
    }
    return Math.max(1, contexts.length);
  } catch {
    return Math.max(1, contexts.length);
  } finally {
    for (const gl of contexts) {
      try {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        // ignore
      }
    }
  }
}

async function probeHardwareAv1Sessions(cap = 8): Promise<number> {
  if (typeof VideoEncoder === 'undefined') return 0;
  const encoders: VideoEncoder[] = [];
  try {
    const sup = await VideoEncoder.isConfigSupported({
      codec: 'av01.0.04M.08',
      width: 512,
      height: 512,
      bitrate: 800_000,
      framerate: 1,
      hardwareAcceleration: 'prefer-hardware',
    });
    if (!sup.supported || !sup.config) return 0;

    for (let i = 0; i < cap; i++) {
      try {
        const enc = new VideoEncoder({
          output: () => {},
          error: () => {},
        });
        enc.configure(sup.config);
        encoders.push(enc);
      } catch {
        break;
      }
    }
    return encoders.length;
  } catch {
    return encoders.length;
  } finally {
    for (const enc of encoders) {
      try {
        if (enc.state !== 'closed') enc.close();
      } catch {
        // ignore
      }
    }
  }
}

export async function detectComputeCapabilitiesCore(): Promise<ComputeCapabilities> {
  if (cachedCapabilities) return cachedCapabilities;

  const cpuThreads =
    typeof navigator !== 'undefined' && navigator.hardwareConcurrency
      ? Math.max(1, navigator.hardwareConcurrency)
      : 4;

  let hasWebGL2 = false;
  let hasNativeAvifBlob = false;
  let hasWebCodecsAv1 = false;
  let hasHardwareAv1 = false;
  let gpuRendererName: string | undefined;
  const gpuAdapters: GpuAdapterInfo[] = [];

  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const c = new OffscreenCanvas(16, 16);
      const gl = c.getContext('webgl2', { powerPreference: 'high-performance' });
      if (gl) {
        hasWebGL2 = true;
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        if (dbg) {
          const rawRenderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
          if (typeof rawRenderer === 'string' && rawRenderer.trim()) {
            gpuRendererName = cleanGpuRendererName(rawRenderer);
          }
        }
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    } catch {
      hasWebGL2 = false;
    }

    try {
      const c = new OffscreenCanvas(16, 16);
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#4A9EFF';
        ctx.fillRect(0, 0, 16, 16);
        const blob = await c.convertToBlob({ type: 'image/avif', quality: 0.75 });
        hasNativeAvifBlob = blob.type === 'image/avif';
      }
    } catch {
      hasNativeAvifBlob = false;
    }
  }

  if (typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined') {
    const probes: Array<{
      codec: string;
      hardwareAcceleration: HardwareAcceleration;
    }> = [
      { codec: 'av01.0.08M.08', hardwareAcceleration: 'prefer-hardware' },
      { codec: 'av01.0.04M.08', hardwareAcceleration: 'prefer-hardware' },
    ];
    for (const cfg of probes) {
      try {
        const res = await VideoEncoder.isConfigSupported({
          codec: cfg.codec,
          width: 512,
          height: 512,
          bitrate: 800_000,
          framerate: 1,
          hardwareAcceleration: cfg.hardwareAcceleration,
        });
        if (res.supported) {
          hasHardwareAv1 = true;
          hasWebCodecsAv1 = true;
          break;
        }
      } catch {
        // continue
      }
    }

    if (!hasWebCodecsAv1) {
      try {
        const res = await VideoEncoder.isConfigSupported({
          codec: 'av01.0.08M.08',
          width: 512,
          height: 512,
          bitrate: 800_000,
          framerate: 1,
          hardwareAcceleration: 'no-preference',
        });
        if (res.supported) {
          hasWebCodecsAv1 = true;
        }
      } catch {
        hasWebCodecsAv1 = false;
      }
    }
  }

  const hwAv1Sessions = hasHardwareAv1 ? await probeHardwareAv1Sessions(8) : 0;

  // Probe WebGPU adapters (high-performance & low-power) to detect discrete + integrated multi-GPU setups
  const navWithGpu = navigator as Navigator & {
    gpu?: {
      requestAdapter?: (opts?: {
        powerPreference?: 'high-performance' | 'low-power';
      }) => Promise<{
        info?: {
          vendor?: string;
          architecture?: string;
          device?: string;
          description?: string;
        };
        limits?: {
          maxTextureDimension2D?: number;
        };
      } | null>;
    };
  };

  const seenAdapterKeys = new Set<string>();
  const preferences: Array<'high-performance' | 'low-power'> = [
    'high-performance',
    'low-power',
  ];

  if (navWithGpu?.gpu?.requestAdapter) {
    for (const pref of preferences) {
      try {
        const adapter = await navWithGpu.gpu.requestAdapter({ powerPreference: pref });
        if (!adapter) continue;
        const info = adapter.info;
        const rawName =
          info?.description ||
          [info?.vendor, info?.device || info?.architecture]
            .filter(Boolean)
            .join(' ') ||
          (pref === 'high-performance' && gpuRendererName
            ? gpuRendererName
            : pref === 'high-performance'
              ? 'High-Performance GPU'
              : 'Integrated / Low-Power GPU');
        const dedupKey = `${info?.vendor || ''}|${info?.architecture || ''}|${info?.device || ''}|${rawName}`.toLowerCase();
        if (seenAdapterKeys.has(dedupKey)) continue;
        seenAdapterKeys.add(dedupKey);

        const maxTex = adapter.limits?.maxTextureDimension2D ?? 8192;
        const glCount = probeMaxWebGL2Contexts(pref, 8);
        const tierCap =
          pref === 'low-power'
            ? Math.min(4, glCount)
            : maxTex >= 16384
              ? glCount
              : Math.min(6, glCount);
        const estMax =
          hasHardwareAv1 && hwAv1Sessions > 0
            ? Math.max(1, Math.min(tierCap, hwAv1Sessions))
            : Math.max(2, tierCap);

        gpuAdapters.push({
          id: pref,
          name: cleanGpuRendererName(rawName),
          vendor: info?.vendor,
          powerPreference: pref,
          maxTextureSize: maxTex,
          estimatedMaxConcurrency: estMax,
          hasHardwareAv1: pref === 'high-performance' ? hasHardwareAv1 : false,
        });
      } catch {
        // ignore WebGPU probe error
      }
    }
  }

  // Fallback to WebGL2 adapter probe if WebGPU returned no adapters
  if (gpuAdapters.length === 0 && hasWebGL2 && typeof OffscreenCanvas !== 'undefined') {
    for (const pref of preferences) {
      try {
        const c = new OffscreenCanvas(16, 16);
        const gl = c.getContext('webgl2', { powerPreference: pref });
        if (!gl) continue;
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        const rawRenderer = dbg
          ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '')
          : '';
        const name = cleanGpuRendererName(
          rawRenderer ||
            (pref === 'high-performance'
              ? 'Primary GPU (WebGL2)'
              : 'Secondary GPU (WebGL2)')
        );
        const maxTex = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 8192;
        gl.getExtension('WEBGL_lose_context')?.loseContext();

        const dedupKey = name.toLowerCase();
        if (seenAdapterKeys.has(dedupKey)) continue;
        seenAdapterKeys.add(dedupKey);

        const glCount = probeMaxWebGL2Contexts(pref, 8);
        const estMax =
          hasHardwareAv1 && hwAv1Sessions > 0
            ? Math.max(1, Math.min(glCount, hwAv1Sessions))
            : Math.max(2, pref === 'low-power' ? Math.min(4, glCount) : glCount);

        gpuAdapters.push({
          id: pref,
          name,
          powerPreference: pref,
          maxTextureSize: maxTex,
          estimatedMaxConcurrency: estMax,
          hasHardwareAv1: pref === 'high-performance' ? hasHardwareAv1 : false,
        });
      } catch {
        // ignore
      }
    }
  }

  const defaultGpuMax =
    gpuAdapters.length > 0
      ? gpuAdapters[0].estimatedMaxConcurrency
      : hasWebGL2
        ? Math.max(2, probeMaxWebGL2Contexts('high-performance', 6))
        : 2;

  cachedCapabilities = {
    hasWebGL2,
    hasWebCodecsAv1,
    hasHardwareAv1,
    hasNativeAvifBlob,
    cpuThreads,
    gpuMaxConcurrency: defaultGpuMax,
    gpuAdapters,
    gpuRendererName: gpuAdapters[0]?.name ?? gpuRendererName,
  };
  return cachedCapabilities;
}

// ============================================================================
// Minimal Spec-Compliant ISOBMFF AVIF Muxer for WebCodecs AV1 Keyframes
// ============================================================================

function u32be(val: number): Uint8Array {
  return new Uint8Array([
    (val >>> 24) & 0xff,
    (val >>> 16) & 0xff,
    (val >>> 8) & 0xff,
    val & 0xff,
  ]);
}

function u16be(val: number): Uint8Array {
  return new Uint8Array([(val >>> 8) & 0xff, val & 0xff]);
}

function asciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function concatArrays(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concatArrays(parts);
  return concatArrays([u32be(8 + body.length), asciiBytes(type), body]);
}

function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...parts: Uint8Array[]
): Uint8Array {
  const vf = new Uint8Array([
    version & 0xff,
    (flags >>> 16) & 0xff,
    (flags >>> 8) & 0xff,
    flags & 0xff,
  ]);
  return makeBox(type, vf, ...parts);
}

function buildAvifFromAv1Frame(
  av1FrameBytes: Uint8Array,
  width: number,
  height: number,
  av1CConfigBytes?: Uint8Array | null,
  profile = 0,
  levelIdx = 8
): Uint8Array {
  const ftyp = makeBox(
    'ftyp',
    asciiBytes('avif'),
    u32be(0),
    asciiBytes('avif'),
    asciiBytes('mif1'),
    asciiBytes('miaf'),
    asciiBytes('MA1B')
  );

  const hdlr = makeFullBox(
    'hdlr',
    0,
    0,
    u32be(0),
    asciiBytes('pict'),
    new Uint8Array(12),
    new Uint8Array([0])
  );

  const pitm = makeFullBox('pitm', 0, 0, u16be(1));

  const infe = makeFullBox(
    'infe',
    2,
    0,
    u16be(1),
    u16be(0),
    asciiBytes('av01'),
    asciiBytes('Image\0')
  );
  const iinf = makeFullBox('iinf', 0, 0, u16be(1), infe);

  const ispe = makeFullBox('ispe', 0, 0, u32be(width), u32be(height));
  const pixi = makeFullBox('pixi', 0, 0, new Uint8Array([3, 8, 8, 8]));

  const rawAv1C =
    av1CConfigBytes && av1CConfigBytes.length >= 4
      ? av1CConfigBytes
      : new Uint8Array([
          0x81,
          ((profile & 0x07) << 5) | (levelIdx & 0x1f),
          profile === 1 ? 0x00 : 0x0c,
          0x00,
        ]);
  const av1C = makeBox('av1C', rawAv1C);

  const ipco = makeBox('ipco', ispe, pixi, av1C);
  const ipma = makeFullBox(
    'ipma',
    0,
    0,
    u32be(1),
    u16be(1),
    new Uint8Array([3, 0x01, 0x02, 0x83])
  );
  const iprp = makeBox('iprp', ipco, ipma);

  const buildMeta = (mdatDataOffset: number) => {
    const iloc = makeFullBox(
      'iloc',
      0,
      0,
      new Uint8Array([0x44, 0x00]),
      u16be(1),
      u16be(1),
      u16be(0),
      u16be(1),
      u32be(mdatDataOffset),
      u32be(av1FrameBytes.length)
    );
    return makeFullBox('meta', 0, 0, hdlr, pitm, iloc, iinf, iprp);
  };

  // First pass to compute exact byte length of meta box, then populate true mdat data offset
  const probeMeta = buildMeta(0);
  const mdatDataOffset = ftyp.length + probeMeta.length + 8;
  const finalMeta = buildMeta(mdatDataOffset);
  const mdat = makeBox('mdat', av1FrameBytes);

  return concatArrays([ftyp, finalMeta, mdat]);
}

async function encodeCanvasWithWebCodecsAv1(
  source: OffscreenCanvas | ImageBitmap,
  width: number,
  height: number,
  crf: number,
  subsample: '420' | '444',
  speed: number
): Promise<Uint8Array | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }

  const pixels = width * height;
  const levelIdx = pixels <= 921_600 ? 4 : pixels <= 2_228_224 ? 8 : 12;
  const levelHex = levelIdx === 4 ? '04' : levelIdx === 8 ? '08' : '12';
  const profile = subsample === '444' ? 1 : 0;
  const codecCandidates =
    profile === 1
      ? [`av01.1.${levelHex}M.08`, `av01.0.${levelHex}M.08`]
      : [`av01.0.${levelHex}M.08`, 'av01.0.13M.08'];

  const accelOrder: HardwareAcceleration[] = ['prefer-hardware', 'no-preference'];
  const clampedCrf = Math.max(0, Math.min(63, crf));
  const qIndex = Math.max(1, Math.min(255, Math.round((clampedCrf / 63) * 255)));
  const qualityEquiv = avifCrfToQuality(clampedCrf);
  const fallbackBitrate = Math.max(
    250_000,
    Math.round(pixels * (qualityEquiv / 100) * 1.8)
  );
  const preferQualityLatency = speed <= 3;

  let chosenConfig: VideoEncoderConfig | null = null;
  let usesQuantizer = false;

  for (const accel of accelOrder) {
    for (const codec of codecCandidates) {
      try {
        const qCfg: VideoEncoderConfig = {
          codec,
          width,
          height,
          bitrateMode: 'quantizer',
          framerate: 1,
          hardwareAcceleration: accel,
          ...(preferQualityLatency ? { latencyMode: 'quality' as LatencyMode } : {}),
        };
        const supQ = await VideoEncoder.isConfigSupported(qCfg);
        if (supQ.supported && supQ.config) {
          chosenConfig = supQ.config;
          usesQuantizer = true;
          break;
        }
      } catch {
        // ignore unsupported config
      }

      try {
        const bCfg: VideoEncoderConfig = {
          codec,
          width,
          height,
          bitrate: fallbackBitrate,
          framerate: 1,
          hardwareAcceleration: accel,
          ...(preferQualityLatency ? { latencyMode: 'quality' as LatencyMode } : {}),
        };
        const supB = await VideoEncoder.isConfigSupported(bCfg);
        if (supB.supported && supB.config) {
          chosenConfig = supB.config;
          usesQuantizer = false;
          break;
        }
      } catch {
        // ignore
      }
    }
    if (chosenConfig) break;
  }

  if (!chosenConfig) return null;

  let frame: VideoFrame | null = null;
  let encoder: VideoEncoder | null = null;

  try {
    let encodedBytes: Uint8Array | null = null;
    let av1CDesc: Uint8Array | null = null;
    let encodeError: Error | null = null;

    encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        const out = new Uint8Array(chunk.byteLength);
        chunk.copyTo(out);
        encodedBytes = out;
        const desc = metadata?.decoderConfig?.description;
        if (desc) {
          if (ArrayBuffer.isView(desc)) {
            const viewCopy = new Uint8Array(desc.byteLength);
            viewCopy.set(new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength));
            av1CDesc = viewCopy;
          } else {
            const bufCopy = new Uint8Array(desc.byteLength);
            bufCopy.set(new Uint8Array(desc));
            av1CDesc = bufCopy;
          }
        }
      },
      error: (err) => {
        encodeError = err instanceof Error ? err : new Error(String(err));
      },
    });

    encoder.configure(chosenConfig);
    frame = new VideoFrame(source, { timestamp: 0 });
    const encodeOptions: VideoEncoderEncodeOptions & { av1?: { quantizer: number } } =
      usesQuantizer
        ? { keyFrame: true, av1: { quantizer: qIndex } }
        : { keyFrame: true };

    encoder.encode(frame, encodeOptions);
    await encoder.flush();

    if (encodeError || !encodedBytes) {
      return null;
    }

    const usedProfile = chosenConfig.codec.startsWith('av01.1') ? 1 : 0;
    const avifBytes = buildAvifFromAv1Frame(
      encodedBytes,
      width,
      height,
      av1CDesc,
      usedProfile,
      levelIdx
    );

    // Round-trip sanity check with browser decoder to guarantee valid AVIF output
    const checkBuffer = new ArrayBuffer(avifBytes.byteLength);
    new Uint8Array(checkBuffer).set(avifBytes);
    const checkBmp = await createImageBitmap(
      new Blob([checkBuffer], { type: 'image/avif' })
    );
    const ok = checkBmp.width === width && checkBmp.height === height;
    checkBmp.close();

    return ok ? avifBytes : null;
  } catch {
    return null;
  } finally {
    try {
      frame?.close();
    } catch {
      // ignore
    }
    try {
      if (encoder && encoder.state !== 'closed') {
        encoder.close();
      }
    } catch {
      // ignore
    }
  }
}

// ============================================================================
// Standard Canvas / CPU ImageData Decoding & Encoding Paths
// ============================================================================

export async function decodeFileToImageDataWorkerSafe(
  file: File,
  resizeScale: number,
  expected?: ConvertExpectedIdentity
): Promise<{ imageData: ImageData; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  if (
    expected?.expectedWidth &&
    expected?.expectedHeight &&
    (bitmap.width !== expected.expectedWidth || bitmap.height !== expected.expectedHeight)
  ) {
    const actual = `${bitmap.width}x${bitmap.height}`;
    bitmap.close();
    throw new Error(
      `Source dimension mismatch for ${file.name}: expected ${expected.expectedWidth}x${expected.expectedHeight}, got ${actual}`
    );
  }
  const targetWidth = Math.max(1, Math.round(bitmap.width * resizeScale));
  const targetHeight = Math.max(1, Math.round(bitmap.height * resizeScale));

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      bitmap.close();
      throw new Error('Unable to acquire OffscreenCanvas 2D context');
    }
    if (resizeScale !== 1) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
    }
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    bitmap.close();
    const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);
    return { imageData, width: targetWidth, height: targetHeight };
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bitmap.close();
    throw new Error('Unable to acquire 2D canvas context');
  }
  if (resizeScale !== 1) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
  }
  ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
  bitmap.close();
  const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);
  return { imageData, width: targetWidth, height: targetHeight };
}

async function encodeViaOffscreenBlobStrict(
  canvas: OffscreenCanvas,
  mime: string,
  quality01?: number
): Promise<Uint8Array | null> {
  try {
    const blob = await canvas.convertToBlob({ type: mime, quality: quality01 });
    if (blob.type !== mime) {
      return null;
    }
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}

async function encodeViaCanvasFallback(
  imageData: ImageData,
  mime: string,
  quality01?: number
): Promise<Uint8Array> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(imageData.width, imageData.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas unavailable');
    ctx.putImageData(imageData, 0, 0);
    const blob = await canvas.convertToBlob({ type: mime, quality: quality01 });
    return new Uint8Array(await blob.arrayBuffer());
  }

  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.putImageData(imageData, 0, 0);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error(`Browser could not encode ${mime}`))),
      mime,
      quality01
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

export async function encodeRawImageDataCore(
  imageData: ImageData,
  settings: CompressionSettings
): Promise<Uint8Array> {
  if (settings.format === 'avif') {
    const mappedQuality = avifCrfToQuality(settings.avif.crf);
    try {
      const buffer = await encodeAvif(imageData, {
        quality: settings.avif.lossless ? 100 : mappedQuality,
        speed: settings.avif.speed,
        subsample: settings.avif.subsample === '444' || settings.avif.lossless ? 3 : 1,
        lossless: settings.avif.lossless,
        bitDepth: 8,
      });
      return new Uint8Array(buffer);
    } catch {
      return encodeViaCanvasFallback(
        imageData,
        'image/avif',
        mappedQuality / 100
      );
    }
  }

  const cnum = settings.png.mode === 'quantized' ? settings.png.maxColors : 0;
  const rgbaCopy = new Uint8Array(imageData.data.length);
  rgbaCopy.set(imageData.data);
  const pngArrayBuffer = UPNG.encode(
    [rgbaCopy.buffer],
    imageData.width,
    imageData.height,
    cnum
  );
  return new Uint8Array(pngArrayBuffer);
}

async function prepareFastGpuIsolatedCanvas(
  sourceFile: File,
  settings: CompressionSettings,
  expected?: ConvertExpectedIdentity
): Promise<{ canvas: OffscreenCanvas; width: number; height: number } | null> {
  if (typeof OffscreenCanvas === 'undefined') {
    return null;
  }

  // Quantized PNG & lossless AVIF require exact palette/lossless CPU encoders
  if (
    (settings.format === 'png' && settings.png.mode === 'quantized') ||
    (settings.format === 'avif' && settings.avif.lossless)
  ) {
    return null;
  }

  const bitmap = await createImageBitmap(sourceFile);
  if (
    expected?.expectedWidth &&
    expected?.expectedHeight &&
    (bitmap.width !== expected.expectedWidth || bitmap.height !== expected.expectedHeight)
  ) {
    const actual = `${bitmap.width}x${bitmap.height}`;
    bitmap.close();
    throw new Error(
      `Source dimension mismatch for ${sourceFile.name}: expected ${expected.expectedWidth}x${expected.expectedHeight}, got ${actual}`
    );
  }
  const width = Math.max(1, Math.round(bitmap.width * settings.resizeScale));
  const height = Math.max(1, Math.round(bitmap.height * settings.resizeScale));
  const powerPref: 'high-performance' | 'low-power' =
    settings.gpuId === 'low-power' ? 'low-power' : 'high-performance';

  try {
    const isolatedCanvas = await withGpuLock(() => {
      const gpuCopied = renderBitmapOnGpuCanvas(bitmap, width, height, powerPref);
      return gpuCopied ?? renderBitmapOn2DOffscreenCanvas(bitmap, width, height);
    });

    if (isolatedCanvas.width !== width || isolatedCanvas.height !== height) {
      throw new Error(
        `Isolated GPU canvas size mismatch for ${sourceFile.name}: ${isolatedCanvas.width}x${isolatedCanvas.height} vs ${width}x${height}`
      );
    }

    return { canvas: isolatedCanvas, width, height };
  } finally {
    bitmap.close();
  }
}

async function encodeIsolatedCanvas(
  isolatedCanvas: OffscreenCanvas,
  width: number,
  height: number,
  settings: CompressionSettings
): Promise<Uint8Array | null> {
  if (settings.format === 'png') {
    return encodeViaOffscreenBlobStrict(isolatedCanvas, 'image/png');
  }

  if (settings.format === 'avif') {
    const mappedQuality = avifCrfToQuality(settings.avif.crf);
    const nativeAvif = await encodeViaOffscreenBlobStrict(
      isolatedCanvas,
      'image/avif',
      mappedQuality / 100
    );
    if (nativeAvif) return nativeAvif;

    const webCodecsAvif = await encodeCanvasWithWebCodecsAv1(
      isolatedCanvas,
      width,
      height,
      settings.avif.crf,
      settings.avif.subsample,
      settings.avif.speed
    );
    if (webCodecsAvif) return webCodecsAvif;
    return null;
  }

  return null;
}

export async function convertComfyImageCore(
  sourceFile: File,
  metadata: ComfyMetadata,
  settings: CompressionSettings,
  expected?: ConvertExpectedIdentity
): Promise<WorkerEncodedPayload> {
  if (
    expected?.expectedName !== undefined &&
    sourceFile.name !== expected.expectedName
  ) {
    throw new Error(
      `Source file identity mismatch: expected "${expected.expectedName}", received "${sourceFile.name}"`
    );
  }
  if (
    expected?.expectedSize !== undefined &&
    sourceFile.size !== expected.expectedSize
  ) {
    throw new Error(
      `Source file size mismatch for "${sourceFile.name}": expected ${expected.expectedSize} B, got ${sourceFile.size} B`
    );
  }

  // Ensure source file modification timestamp is attached so output EXIF/PNG-tIME preserve dates 1:1
  const effectiveMetadata: ComfyMetadata = {
    ...metadata,
    timestamps: {
      ...(metadata.timestamps || {}),
      lastModified: metadata.timestamps?.lastModified ?? sourceFile.lastModified,
    },
  };

  let rawEncoded: Uint8Array | null = null;
  let width = 0;
  let height = 0;
  let refImageData: ImageData | null = null;
  let chosenCrf: number | undefined;
  let precomputedMetrics: { ssim: number; psnr: number } | null = null;

  let gpuPrep: { canvas: OffscreenCanvas; width: number; height: number } | null = null;
  if (settings.engine === 'gpu') {
    gpuPrep = await prepareFastGpuIsolatedCanvas(sourceFile, settings, expected);
    if (gpuPrep) {
      width = gpuPrep.width;
      height = gpuPrep.height;
      const ctx = gpuPrep.canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        refImageData = ctx.getImageData(0, 0, width, height);
      }
    }
  }

  const ensureRefImageData = async (): Promise<ImageData> => {
    if (refImageData) return refImageData;
    const decoded = await decodeFileToImageDataWorkerSafe(
      sourceFile,
      settings.resizeScale,
      expected
    );
    width = decoded.width;
    height = decoded.height;
    refImageData = decoded.imageData;
    return refImageData;
  };

  const isAutoCrf =
    settings.format === 'avif' &&
    !settings.avif.lossless &&
    settings.avif.qualityMode === 'targetSsim';

  if (isAutoCrf) {
    const refData = await ensureRefImageData();
    const targetSsim = Math.max(0.9, Math.min(0.999, settings.avif.targetSsim));
    const probeSpeed = Math.max(settings.avif.speed, 6);
    const probeCache = new Map<
      number,
      { bytes: Uint8Array; ssim: number; psnr: number; usedExactSpeed: boolean }
    >();

    const runProbe = async (crf: number, useExactSpeed: boolean) => {
      const probeSettings: CompressionSettings = {
        ...settings,
        avif: {
          ...settings.avif,
          crf,
          speed: useExactSpeed ? settings.avif.speed : probeSpeed,
        },
      };
      let bytes: Uint8Array | null = null;
      if (gpuPrep) {
        bytes = await encodeIsolatedCanvas(gpuPrep.canvas, width, height, probeSettings);
      }
      if (!bytes) {
        bytes = await encodeRawImageDataCore(refData, probeSettings);
      }
      const decodedProbe = await decodeEncodedBytesToRgba(
        bytes,
        'image/avif',
        width,
        height
      );
      const metrics = decodedProbe
        ? computeSsimAndPsnr(refData.data, decodedProbe, width, height)
        : { ssim: 1, psnr: 99.9 };
      return {
        bytes,
        ssim: metrics.ssim,
        psnr: metrics.psnr,
        usedExactSpeed: useExactSpeed || settings.avif.speed >= 6,
      };
    };

    // Bounded binary search over CRF [6..44] (max 6 probes) to find largest CRF meeting targetSsim
    let low = 6;
    let high = 44;
    let bestPassingCrf: number | null = null;
    let probes = 0;

    while (low <= high && probes < 6) {
      const mid = Math.floor((low + high) / 2);
      const res = await runProbe(mid, false);
      probeCache.set(mid, res);
      probes++;
      if (res.ssim >= targetSsim) {
        bestPassingCrf = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    chosenCrf = bestPassingCrf ?? 6;
    const cached = probeCache.get(chosenCrf);
    if (cached && cached.usedExactSpeed) {
      rawEncoded = cached.bytes;
      precomputedMetrics = { ssim: cached.ssim, psnr: cached.psnr };
    } else {
      const finalRes = await runProbe(chosenCrf, true);
      rawEncoded = finalRes.bytes;
      precomputedMetrics = { ssim: finalRes.ssim, psnr: finalRes.psnr };
    }
  } else {
    if (gpuPrep) {
      rawEncoded = await encodeIsolatedCanvas(gpuPrep.canvas, width, height, settings);
    }
    if (!rawEncoded) {
      const refData = await ensureRefImageData();
      rawEncoded = await encodeRawImageDataCore(refData, settings);
    }
  }

  let finalBytes: Uint8Array = rawEncoded;
  let warningMessage: string | undefined;

  if (settings.format === 'png') {
    finalBytes = injectPngMetadata(
      rawEncoded,
      effectiveMetadata,
      settings.png.stripNonComfyChunks
    );
  } else if (settings.format === 'avif') {
    finalBytes = injectAvifMetadata(rawEncoded, effectiveMetadata);
  }

  if (finalBytes.length === 0) {
    throw new Error(`Encoder produced empty output for ${sourceFile.name}`);
  }

  // Verify encoded output dimensions strictly match the source image's target dimensions
  const encodedDims = extractImageDimensionsFromBytes(finalBytes, settings.format);
  if (!encodedDims || encodedDims.width !== width || encodedDims.height !== height) {
    const gotLabel = encodedDims ? `${encodedDims.width}x${encodedDims.height}` : 'unknown';
    throw new Error(
      `Encoded output dimension integrity check failed for ${sourceFile.name}: expected ${width}x${height}, got ${gotLabel}`
    );
  }

  // Verify 1:1 ComfyUI metadata & creation/modification timestamps in the generated output file
  const verify = extractComfyMetadata(finalBytes, `out.${settings.format}`);
  const check = verifyConvertedMetadata1To1(
    effectiveMetadata,
    verify.metadata,
    settings.format
  );
  const metadataVerified = check.verified;
  if (!check.verified && !warningMessage) {
    warningMessage = check.warningMessage;
  }

  // Compute final perceptual quality metrics (SSIM & PSNR)
  let qualityMetrics: QualityMetrics | undefined;
  if (precomputedMetrics) {
    qualityMetrics = {
      ssim: precomputedMetrics.ssim,
      psnr: precomputedMetrics.psnr,
      ...(chosenCrf !== undefined ? { chosenCrf } : {}),
    };
  } else {
    try {
      const refData = await ensureRefImageData();
      const decodedOut = await decodeEncodedBytesToRgba(
        finalBytes,
        getTargetMimeType(settings.format),
        width,
        height
      );
      if (decodedOut) {
        const computed = computeSsimAndPsnr(
          refData.data,
          decodedOut,
          width,
          height
        );
        qualityMetrics = {
          ssim: computed.ssim,
          psnr: computed.psnr,
          ...(chosenCrf !== undefined ? { chosenCrf } : {}),
        };
      }
    } catch {
      // Leave qualityMetrics undefined if decoder unavailable
    }
  }

  const copied = new Uint8Array(finalBytes.length);
  copied.set(finalBytes);

  return {
    buffer: copied.buffer,
    mimeType: getTargetMimeType(settings.format),
    width,
    height,
    format: settings.format,
    metadataVerified,
    qualityMetrics,
    warningMessage,
    correlationId: expected?.correlationId,
  };
}

function getInternalCalibrationSample(): ImageData {
  if (cachedSampleImageData) return cachedSampleImageData;

  const data = new Uint8ClampedArray(SAMPLE_SIZE * SAMPLE_SIZE * 4);
  for (let y = 0; y < SAMPLE_SIZE; y++) {
    for (let x = 0; x < SAMPLE_SIZE; x++) {
      const idx = (y * SAMPLE_SIZE + x) * 4;
      const nx = x / SAMPLE_SIZE;
      const ny = y / SAMPLE_SIZE;

      const dx = nx - 0.45;
      const dy = ny - 0.4;
      const radial = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) * 1.8);
      const wave =
        Math.sin(nx * 24) * Math.cos(ny * 20) * 18 +
        Math.sin((nx + ny) * 42) * 10;
      const edgeMask = nx > 0.28 && nx < 0.72 && ny > 0.25 && ny < 0.78 ? 1 : 0;
      const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const grain = ((hash - Math.floor(hash)) - 0.5) * 14;

      data[idx] = Math.min(
        255,
        Math.max(0, 42 + radial * 150 + edgeMask * 38 + wave + grain)
      );
      data[idx + 1] = Math.min(
        255,
        Math.max(0, 48 + ny * 95 + radial * 85 + edgeMask * 18 + wave * 0.6 + grain)
      );
      data[idx + 2] = Math.min(
        255,
        Math.max(0, 65 + (1 - nx) * 110 + radial * 70 - edgeMask * 12 + grain)
      );
      data[idx + 3] = 255;
    }
  }

  cachedSampleImageData = new ImageData(data, SAMPLE_SIZE, SAMPLE_SIZE);
  return cachedSampleImageData;
}

export async function measureSampleBytesPerPixelCore(
  settings: CompressionSettings
): Promise<number> {
  const sig = getSettingsSignature(settings);
  const cached = bppCache.get(sig);
  if (cached !== undefined) return cached;

  const sample = getInternalCalibrationSample();
  let sampleBytes: Uint8Array | null = null;

  if (
    settings.engine === 'gpu' &&
    typeof OffscreenCanvas !== 'undefined' &&
    !(settings.format === 'png' && settings.png.mode === 'quantized') &&
    !(settings.format === 'avif' && settings.avif.lossless)
  ) {
    const canvas = new OffscreenCanvas(SAMPLE_SIZE, SAMPLE_SIZE);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.putImageData(sample, 0, 0);
      if (settings.format === 'png') {
        sampleBytes = await encodeViaOffscreenBlobStrict(canvas, 'image/png');
      } else if (settings.format === 'avif') {
        const mappedQuality = avifCrfToQuality(settings.avif.crf);
        sampleBytes =
          (await encodeViaOffscreenBlobStrict(
            canvas,
            'image/avif',
            mappedQuality / 100
          )) ??
          (await encodeCanvasWithWebCodecsAv1(
            canvas,
            SAMPLE_SIZE,
            SAMPLE_SIZE,
            settings.avif.crf,
            settings.avif.subsample,
            Math.max(settings.avif.speed, 6)
          ));
      }
    }
  }

  if (!sampleBytes) {
    // Keep estimation sample snappy even when user sets max AVIF effort (speed 0)
    const fastSampleSettings: CompressionSettings = {
      ...settings,
      resizeScale: 1,
      avif: { ...settings.avif, speed: Math.max(settings.avif.speed, 6) },
    };
    sampleBytes = await encodeRawImageDataCore(sample, fastSampleSettings);
  }

  const payloadBytes = Math.max(256, sampleBytes.length - 350);
  const bpp = payloadBytes / (SAMPLE_SIZE * SAMPLE_SIZE);
  bppCache.set(sig, bpp);
  return bpp;
}

export async function generateThumbnailFromBitmapCore(
  bitmap: ImageBitmap,
  maxDim = 224
): Promise<{ buffer: ArrayBuffer; mimeType: string }> {
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('OffscreenCanvas unavailable for thumbnail');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(bitmap, 0, 0, width, height);

    try {
      const blob = await canvas.convertToBlob({
        type: 'image/webp',
        quality: 0.78,
      });
      return { buffer: await blob.arrayBuffer(), mimeType: blob.type || 'image/webp' };
    } catch {
      const blob = await canvas.convertToBlob({
        type: 'image/png',
      });
      return { buffer: await blob.arrayBuffer(), mimeType: blob.type || 'image/png' };
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas unavailable for thumbnail');
  }
  ctx.drawImage(bitmap, 0, 0, width, height);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Thumbnail encode failed'))),
      'image/png'
    );
  });
  return { buffer: await blob.arrayBuffer(), mimeType: blob.type || 'image/png' };
}

export async function generateThumbnailCore(
  file: File,
  maxDim = 224
): Promise<{ buffer: ArrayBuffer; mimeType: string }> {
  const bitmap = await createImageBitmap(file);
  try {
    return await generateThumbnailFromBitmapCore(bitmap, maxDim);
  } finally {
    bitmap.close();
  }
}
