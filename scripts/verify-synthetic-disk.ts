import fs from 'node:fs';
import path from 'node:path';
import type { SyntheticManifest } from './generate-synthetic-dataset';

function parseArgs(argv: string[]) {
  let out = './synthetic-audit-dataset';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) {
      out = argv[++i];
    }
  }
  return { out };
}

function main() {
  const { out } = parseArgs(process.argv.slice(2));
  const targetDir = path.resolve(out);
  const manifestPath = `${targetDir}.manifest.json`;

  if (!fs.existsSync(manifestPath)) {
    console.error(`Manifest not found: ${manifestPath}`);
    process.exit(1);
  }
  const manifest = JSON.parse(
    fs.readFileSync(manifestPath, 'utf8')
  ) as SyntheticManifest;

  let avifCount = 0;
  let backedUpOriginalCount = 0;
  let leakedTrapAvifCount = 0;
  let trapIntactCount = 0;
  const missingOutputs: string[] = [];

  function walk(dir: string, relBase: string) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = relBase ? path.posix.join(relBase, entry.name) : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      const segments = rel.split('/');
      const insideConverted = segments.some(
        (s) => s.trim().toLowerCase() === '_converted'
      );
      const lower = entry.name.toLowerCase();
      if (insideConverted) {
        if (lower.endsWith('.avif')) {
          leakedTrapAvifCount++;
        } else if (lower.endsWith('.png')) {
          if (manifest.convertedTrapPaths.includes(rel)) {
            trapIntactCount++;
          } else {
            backedUpOriginalCount++;
          }
        }
      } else if (lower.endsWith('.avif')) {
        avifCount++;
        const expectedBackup = path.posix.join(
          path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel),
          '_converted',
          entry.name.replace(/\.avif$/i, '.png')
        );
        if (!fs.existsSync(path.join(targetDir, expectedBackup))) {
          if (missingOutputs.length < 20) missingOutputs.push(expectedBackup);
        }
      } else if (lower.endsWith('.png')) {
        if (missingOutputs.length < 20) missingOutputs.push(`unconverted:${rel}`);
      }
    }
  }

  walk(targetDir, '');

  const pass =
    avifCount === manifest.expectedEligibleImages &&
    backedUpOriginalCount === manifest.expectedEligibleImages &&
    trapIntactCount === manifest.convertedTrapFilesCreated &&
    leakedTrapAvifCount === 0 &&
    missingOutputs.length === 0;

  console.log(
    JSON.stringify(
      {
        pass,
        expectedEligibleImages: manifest.expectedEligibleImages,
        avifCount,
        backedUpOriginalCount,
        expectedTraps: manifest.convertedTrapFilesCreated,
        trapIntactCount,
        leakedTrapAvifCount,
        missingOrUnconvertedSample: missingOutputs,
      },
      null,
      2
    )
  );

  if (!pass) process.exit(1);
}

main();
