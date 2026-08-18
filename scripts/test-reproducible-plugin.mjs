import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT_DIR, 'plugins', 'session-delete');
const OUTPUT_DIR = path.join(ROOT_DIR, 'resources', 'bundled-plugins', 'session-delete');

function computeFileHash(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File does not exist for hashing: ${filePath}`);
  }
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function runBuildAndPack(iteration) {
  console.log(`[reproducible-test] Running build & packaging iteration ${iteration}...`);
  execSync('npm --prefix plugins/session-delete run build', {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    windowsHide: true
  });
  execSync('node scripts/prepare-session-delete-plugin.mjs', {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    windowsHide: true
  });

  const manifestPath = path.join(OUTPUT_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const tgzPath = path.join(OUTPUT_DIR, manifest.file);

  return {
    indexHash: computeFileHash(path.join(PLUGIN_DIR, 'lib', 'index.js')),
    clientHash: computeFileHash(path.join(PLUGIN_DIR, 'lib', 'client.js')),
    invariantHash: computeFileHash(path.join(PLUGIN_DIR, 'lib', 'invariant.js')),
    tgzFile: manifest.file,
    tgzHash: computeFileHash(tgzPath),
    manifestSha256: manifest.sha256
  };
}

async function main() {
  console.log('====================================================');
  console.log('  Testing Reproducible Build for Session Delete Plugin');
  console.log('====================================================\n');

  const run1 = runBuildAndPack(1);
  const run2 = runBuildAndPack(2);

  console.log('\n--- Build Hash Comparison ---');
  console.log(`Run 1 index.js:     ${run1.indexHash}`);
  console.log(`Run 2 index.js:     ${run2.indexHash}`);
  console.log(`Run 1 client.js:    ${run1.clientHash}`);
  console.log(`Run 2 client.js:    ${run2.clientHash}`);
  console.log(`Run 1 invariant.js: ${run1.invariantHash}`);
  console.log(`Run 2 invariant.js: ${run2.invariantHash}`);
  console.log(`Run 1 tgz (${run1.tgzFile}): ${run1.tgzHash}`);
  console.log(`Run 2 tgz (${run2.tgzFile}): ${run2.tgzHash}`);

  const checks = [
    { name: 'lib/index.js SHA-256', pass: run1.indexHash === run2.indexHash },
    { name: 'lib/client.js SHA-256', pass: run1.clientHash === run2.clientHash },
    { name: 'lib/invariant.js SHA-256', pass: run1.invariantHash === run2.invariantHash },
    { name: 'tgz file name', pass: run1.tgzFile === run2.tgzFile },
    { name: 'tgz artifact SHA-256', pass: run1.tgzHash === run2.tgzHash },
    { name: 'manifest.sha256 match', pass: run1.manifestSha256 === run1.tgzHash && run2.manifestSha256 === run2.tgzHash }
  ];

  let failed = false;
  for (const check of checks) {
    if (check.pass) {
      console.log(`  ✔ ${check.name} identical across builds`);
    } else {
      console.error(`  ✖ ${check.name} MISMATCH!`);
      failed = true;
    }
  }

  if (failed) {
    console.error('\n[FAIL] Plugin build is not reproducible across consecutive runs.');
    process.exit(1);
  }

  console.log('\n[PASS] Plugin build is 100% reproducible and byte-identical.');
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
