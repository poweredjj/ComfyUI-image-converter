import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { deflateSync } from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array, initial = 0xffffffff): number {
  let c = initial >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const out = Buffer.allocUnsafe(4 + 4 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  data.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function makeTextChunk(keyword: string, text: string): Buffer {
  const keyBuf = Buffer.from(keyword, 'latin1');
  const valBuf = Buffer.from(text, 'latin1');
  const payload = Buffer.allocUnsafe(keyBuf.length + 1 + valBuf.length);
  keyBuf.copy(payload, 0);
  payload[keyBuf.length] = 0;
  valBuf.copy(payload, keyBuf.length + 1);
  return makeChunk('tEXt', payload);
}

interface PngTemplate {
  ihdrChunk: Buffer;
  idatChunk: Buffer;
  iendChunk: Buffer;
}

function createPngTemplates(
  variantCount: number,
  width: number,
  height: number
): PngTemplate[] {
  const templates: PngTemplate[] = [];
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const ihdrChunk = makeChunk('IHDR', ihdr);
  const iendChunk = makeChunk('IEND', Buffer.alloc(0));

  const rowStride = 1 + width * 4;
  const raw = Buffer.allocUnsafe(rowStride * height);

  for (let v = 0; v < variantCount; v++) {
    const baseR = (v * 53 + 40) % 256;
    const baseG = (v * 97 + 90) % 256;
    const baseB = (v * 149 + 140) % 256;
    for (let y = 0; y < height; y++) {
      const rowOffset = y * rowStride;
      raw[rowOffset] = 0; // filter None
      for (let x = 0; x < width; x++) {
        const px = rowOffset + 1 + x * 4;
        const checker = ((x >> 4) ^ (y >> 4)) & 1 ? 18 : 0;
        raw[px] = (baseR + ((x * 255) / width) + checker) & 0xff;
        raw[px + 1] = (baseG + ((y * 255) / height) + checker) & 0xff;
        raw[px + 2] = (baseB + (((x + y) * 127) / (width + height))) & 0xff;
        raw[px + 3] = 255;
      }
    }
    const compressed = deflateSync(raw, { level: 3 });
    templates.push({
      ihdrChunk,
      idatChunk: makeChunk('IDAT', compressed),
      iendChunk,
    });
  }
  return templates;
}

function buildComfyPromptJson(index: number, seed: number): string {
  return JSON.stringify({
    '3': {
      inputs: {
        seed,
        steps: 24,
        cfg: 6.5,
        sampler_name: 'dpmpp_2m',
        scheduler: 'karras',
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
      class_type: 'KSampler',
    },
    '4': {
      inputs: { ckpt_name: `synthetic_sdxl_v${(index % 5) + 1}.safetensors` },
      class_type: 'CheckpointLoaderSimple',
    },
    '6': {
      inputs: {
        text: `studio portrait render #${index}, crisp architectural lighting, volumetric depth, high detail`,
        clip: ['4', 1],
      },
      class_type: 'CLIPTextEncode',
    },
    '7': {
      inputs: { text: 'blurry, lowres, watermark', clip: ['4', 1] },
      class_type: 'CLIPTextEncode',
    },
  });
}

function buildComfyWorkflowJson(index: number, width: number, height: number): string {
  const nodes = Array.from({ length: 8 }, (_, n) => ({
    id: n + 1,
    type: n === 0 ? 'CheckpointLoaderSimple' : n === 3 ? 'KSampler' : 'CLIPTextEncode',
    pos: [120 * n, 80 + (n % 3) * 140],
    size: [260, 110],
    properties: { syntheticIndex: index, width, height },
  }));
  return JSON.stringify({
    last_node_id: 8,
    last_link_id: 10,
    nodes,
    links: [
      [1, 1, 0, 2, 0, 'MODEL'],
      [2, 2, 0, 3, 1, 'CONDITIONING'],
      [3, 3, 0, 4, 0, 'LATENT'],
    ],
    extra: { auditTag: `synthetic-batch-${Math.floor(index / 200)}` },
  });
}

function parseArgs(argv: string[]) {
  let count = 8000;
  let out = './synthetic-audit-dataset';
  let folders = 40;
  let width = 256;
  let height = 256;
  let clean = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--count' && argv[i + 1]) {
      count = Math.max(1, parseInt(argv[++i], 10) || 8000);
    } else if (arg === '--out' && argv[i + 1]) {
      out = argv[++i];
    } else if (arg === '--folders' && argv[i + 1]) {
      folders = Math.max(1, parseInt(argv[++i], 10) || 40);
    } else if (arg === '--width' && argv[i + 1]) {
      width = Math.max(32, parseInt(argv[++i], 10) || 256);
    } else if (arg === '--height' && argv[i + 1]) {
      height = Math.max(32, parseInt(argv[++i], 10) || 256);
    } else if (arg === '--no-clean') {
      clean = false;
    } else if (arg === '--clean') {
      clean = true;
    }
  }
  return { count, out, folders, width, height, clean };
}

export interface SyntheticManifest {
  generatedAt: string;
  datasetDir: string;
  requestedImages: number;
  expectedEligibleImages: number;
  sidecarFilesCreated: number;
  unmatchedTxtCreated: number;
  convertedTrapFilesCreated: number;
  sampleEligiblePaths: string[];
  convertedTrapPaths: string[];
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targetDir = path.resolve(opts.out);
  const manifestPath = `${targetDir}.manifest.json`;

  if (opts.clean && fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  fs.mkdirSync(targetDir, { recursive: true });

  const t0 = performance.now();
  const templates = createPngTemplates(12, opts.width, opts.height);

  const folderPaths: string[] = [];
  for (let f = 0; f < opts.folders; f++) {
    const year = f < opts.folders / 2 ? '2025' : '2026';
    const session = `session_${String(Math.floor(f / 4)).padStart(2, '0')}`;
    const variant = `batch_${String(f).padStart(3, '0')}`;
    const relDir = path.posix.join(year, session, variant);
    folderPaths.push(relDir);
    fs.mkdirSync(path.join(targetDir, relDir), { recursive: true });
  }

  let sidecarFilesCreated = 0;
  let unmatchedTxtCreated = 0;
  const convertedTrapPaths: string[] = [];
  const sampleEligiblePaths: string[] = [];

  for (let i = 0; i < opts.count; i++) {
    const relDir = folderPaths[i % folderPaths.length];
    const tpl = templates[i % templates.length];
    const seed = 100000 + i * 7919;
    const mod = i % 20;
    const isLongName = mod === 19;
    const stem = isLongName
      ? `synthetic_${String(i).padStart(5, '0')}_ComfyUI_Flux_UltraDetail_Portrait_Variant_LongFilename_${'X'.repeat(60)}`
      : `synthetic_${String(i).padStart(5, '0')}_seed_${seed}`;
    const pngRelPath = path.posix.join(relDir, `${stem}.png`);
    const absPngPath = path.join(targetDir, pngRelPath);

    const chunks: Buffer[] = [PNG_SIG, tpl.ihdrChunk];
    const hasEmbedded = mod < 15; // 75% embedded ComfyUI chunks
    const hasSidecar = mod >= 13; // 35% sidecar .txt / _info.txt (10% both, 25% sidecar-only)

    if (hasEmbedded) {
      chunks.push(makeTextChunk('prompt', buildComfyPromptJson(i, seed)));
      if (i % 2 === 0) {
        chunks.push(
          makeTextChunk('workflow', buildComfyWorkflowJson(i, opts.width, opts.height))
        );
      }
    }
    chunks.push(tpl.idatChunk, tpl.iendChunk);
    fs.writeFileSync(absPngPath, Buffer.concat(chunks));

    if (i < 25 || i === opts.count - 1) {
      sampleEligiblePaths.push(pngRelPath);
    }

    if (hasSidecar) {
      const txtRel = path.posix.join(relDir, `${stem}.txt`);
      const txtContent = `studio render #${i}, dramatic rim lighting\nNegative prompt: blurry, deformed\nSteps: 24, Sampler: dpmpp_2m, CFG scale: 6.5, Seed: ${seed}, Size: ${opts.width}x${opts.height}, Model: synthetic_sdxl`;
      fs.writeFileSync(path.join(targetDir, txtRel), txtContent, 'utf8');
      sidecarFilesCreated++;

      if (i % 3 === 0) {
        const infoRel = path.posix.join(relDir, `${stem}_info.txt`);
        fs.writeFileSync(
          path.join(targetDir, infoRel),
          JSON.stringify({ prompt: { seed, index: i } }),
          'utf8'
        );
        sidecarFilesCreated++;
      }
    }

    // Add occasional unmatched .txt (should be classified as skipped/passthrough, not matched)
    if (i % 100 === 0) {
      const unmatchedRel = path.posix.join(relDir, `notes_batch_${i}.txt`);
      fs.writeFileSync(
        path.join(targetDir, unmatchedRel),
        `Unmatched batch notes for index ${i}`,
        'utf8'
      );
      unmatchedTxtCreated++;
    }
  }

  // Inject _converted & _Converted decoy trap directories (root + nested)
  const trapDirs = [
    '_converted',
    path.posix.join(folderPaths[0], '_converted'),
    path.posix.join(folderPaths[Math.floor(folderPaths.length / 2)], '_Converted'),
    path.posix.join(folderPaths[folderPaths.length - 1], '_converted', 'nested'),
  ];

  for (let t = 0; t < trapDirs.length; t++) {
    const absTrapDir = path.join(targetDir, trapDirs[t]);
    fs.mkdirSync(absTrapDir, { recursive: true });
    for (let k = 0; k < 5; k++) {
      const trapRel = path.posix.join(trapDirs[t], `trap_backup_${t}_${k}.png`);
      const tpl = templates[(t + k) % templates.length];
      fs.writeFileSync(
        path.join(targetDir, trapRel),
        Buffer.concat([PNG_SIG, tpl.ihdrChunk, tpl.idatChunk, tpl.iendChunk])
      );
      convertedTrapPaths.push(trapRel);
    }
  }

  const elapsedMs = performance.now() - t0;
  const manifest: SyntheticManifest = {
    generatedAt: new Date().toISOString(),
    datasetDir: targetDir,
    requestedImages: opts.count,
    expectedEligibleImages: opts.count,
    sidecarFilesCreated,
    unmatchedTxtCreated,
    convertedTrapFilesCreated: convertedTrapPaths.length,
    sampleEligiblePaths,
    convertedTrapPaths,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        datasetDir: targetDir,
        manifestPath,
        imagesCreated: opts.count,
        sidecarFilesCreated,
        unmatchedTxtCreated,
        convertedTrapFilesCreated: convertedTrapPaths.length,
        durationMs: Math.round(elapsedMs),
      },
      null,
      2
    )
  );
}

main();
