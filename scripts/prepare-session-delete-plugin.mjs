import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT_DIR = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT_DIR, 'plugins', 'session-delete');
const OUTPUT_DIR = path.join(ROOT_DIR, 'resources', 'bundled-plugins', 'session-delete');
const PLUGIN_PACKAGE_JSON = path.join(PLUGIN_DIR, 'package.json');

const MINIMUM_DSH_VERSION = '0.1.0-rc.6';
const MANAGED_BY = 'deepseek-harness-desktop';
const SCHEMA_VERSION = 1;

const ALLOWED_EXACT_FILES = new Set([
  'package.json',
  'cordis.patch.yml',
  'README.md'
]);

const ALLOWED_DIR_PREFIXES = [
  'lib/'
];

const FORBIDDEN_SUBSTRINGS = [
  'node_modules',
  'src/',
  'src\\',
  'tests/',
  'tests\\',
  'tsconfig',
  'tsdown',
  'vitest',
  '.turbo',
  '.cache',
  'pnpm-lock',
  'pnpm-workspace',
  '.npmrc',
  '.gitignore'
];

function runShell(command, cwd) {
  execSync(command, {
    cwd,
    stdio: 'inherit',
    windowsHide: true
  });
}

function parseTarEntries(tgzBuffer) {
  const tarBuf = zlib.gunzipSync(tgzBuffer);
  let offset = 0;
  const entries = [];

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // End of archive indicator: all zeros block
    if (header.every((b) => b === 0)) break;

    let name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '').trim();
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '').trim();
    if (prefix) {
      name = `${prefix}/${name}`;
    }

    const sizeStr = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr, 8) || 0;
    const type = String.fromCharCode(header[156]);

    // Strip standard npm 'package/' prefix if present
    const normalizedName = name.startsWith('package/') ? name.slice('package/'.length) : name;

    if (normalizedName) {
      entries.push({
        rawName: name,
        name: normalizedName,
        size,
        type,
        isDirectory: type === '5' || normalizedName.endsWith('/')
      });
    }

    offset += 512 + Math.ceil(size / 512) * 512;
  }

  return entries;
}

function validateTarEntries(entries) {
  const violations = [];
  const fileList = [];

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const filePath = entry.name.replace(/\\/g, '/');
    fileList.push(filePath);

    // Check forbidden substrings
    for (const forbidden of FORBIDDEN_SUBSTRINGS) {
      if (filePath.includes(forbidden)) {
        violations.push(`Forbidden path component "${forbidden}" found in tarball: "${filePath}"`);
      }
    }

    // Check TS source files outside lib/types/
    if (/\.(ts|tsx|mts|cts)$/i.test(filePath) && !filePath.startsWith('lib/types/')) {
      violations.push(`TypeScript source file found outside lib/types/: "${filePath}"`);
    }

    // Check whitelist
    const isAllowedExact = ALLOWED_EXACT_FILES.has(filePath);
    const isAllowedDir = ALLOWED_DIR_PREFIXES.some((prefix) => filePath.startsWith(prefix));

    if (!isAllowedExact && !isAllowedDir) {
      violations.push(`File not in whitelist: "${filePath}"`);
    }
  }

  return {
    valid: violations.length === 0,
    violations,
    fileList: fileList.sort()
  };
}

function cleanOldArtifacts(outputDir) {
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
    return;
  }

  const entries = fs.readdirSync(outputDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile()) {
      if (entry.name === 'manifest.json' || /^dsh-plugin-session-delete-.*\.tgz$/.test(entry.name)) {
        fs.unlinkSync(path.join(outputDir, entry.name));
      }
    }
  }
}

function ensurePluginBuilt() {
  if (!fs.existsSync(PLUGIN_PACKAGE_JSON)) {
    throw new Error(`Plugin package.json not found at ${PLUGIN_PACKAGE_JSON}`);
  }

  const requiredOutputs = [
    path.join(PLUGIN_DIR, 'lib', 'index.js'),
    path.join(PLUGIN_DIR, 'lib', 'client.js'),
    path.join(PLUGIN_DIR, 'lib', 'invariant.js'),
    path.join(PLUGIN_DIR, 'lib', 'types', 'index.d.ts')
  ];

  const missingOutputs = requiredOutputs.filter((p) => !fs.existsSync(p));
  if (missingOutputs.length > 0) {
    throw new Error(
      `Plugin build outputs missing (${missingOutputs.map((p) => path.basename(p)).join(', ')}). ` +
      `Please run "npm run build:plugin" first, or use "npm run prepare:desktop".`
    );
  }
}

function computeSha256(filePath) {
  const content = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function checkBundledPlugin() {
  const manifestPath = path.join(OUTPUT_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`manifest.json not found at ${manifestPath}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  console.log(`[check-plugin] Verifying manifest: ${manifest.packageName}@${manifest.version}`);

  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Invalid schemaVersion: expected ${SCHEMA_VERSION}, got ${manifest.schemaVersion}`);
  }
  if (manifest.packageName !== 'dsh-plugin-session-delete') {
    throw new Error(`Invalid packageName: ${manifest.packageName}`);
  }
  if (manifest.minimumDshVersion !== MINIMUM_DSH_VERSION) {
    throw new Error(`Invalid minimumDshVersion: expected ${MINIMUM_DSH_VERSION}, got ${manifest.minimumDshVersion}`);
  }
  if (manifest.managedBy !== MANAGED_BY) {
    throw new Error(`Invalid managedBy: expected ${MANAGED_BY}, got ${manifest.managedBy}`);
  }
  if (!manifest.sha256 || typeof manifest.sha256 !== 'string' || manifest.sha256.length !== 64) {
    throw new Error('Manifest sha256 must be a 64-character hex string');
  }

  const expectedFileName = `${manifest.packageName}-${manifest.version}-${manifest.sha256.slice(0, 12)}.tgz`;
  if (manifest.file !== expectedFileName) {
    throw new Error(`File name mismatch: expected ${expectedFileName}, got ${manifest.file}`);
  }

  if (!manifest.files || typeof manifest.files !== 'object') {
    throw new Error('Manifest files map missing or invalid');
  }
  for (const requiredFile of ['lib/index.js', 'lib/client.js', 'lib/invariant.js']) {
    if (!manifest.files[requiredFile] || typeof manifest.files[requiredFile] !== 'string' || manifest.files[requiredFile].length !== 64) {
      throw new Error(`Manifest missing valid SHA-256 for critical file: ${requiredFile}`);
    }
  }

  const tgzPath = path.join(OUTPUT_DIR, manifest.file);
  if (!fs.existsSync(tgzPath)) {
    throw new Error(`Bundled tgz not found at ${tgzPath}`);
  }

  const actualSha256 = computeSha256(tgzPath);
  if (actualSha256 !== manifest.sha256) {
    throw new Error(`SHA-256 mismatch!\n  Manifest: ${manifest.sha256}\n  Actual:   ${actualSha256}`);
  }

  const tgzBuffer = fs.readFileSync(tgzPath);
  const entries = parseTarEntries(tgzBuffer);
  const { valid, violations, fileList } = validateTarEntries(entries);

  if (!valid) {
    throw new Error(`Tarball content validation failed:\n  ${violations.join('\n  ')}`);
  }

  console.log(`[check-plugin] ✓ Manifest and tgz valid. SHA-256: ${actualSha256}`);
  console.log(`[check-plugin] ✓ Content-addressed file: ${manifest.file}`);
  console.log(`[check-plugin] ✓ Total files in tarball: ${fileList.length}`);
  return { manifest, fileList, actualSha256, tgzSize: tgzBuffer.length };
}

export function prepareBundledPlugin() {
  console.log('[prepare-plugin] Starting plugin packaging...');
  ensurePluginBuilt();

  cleanOldArtifacts(OUTPUT_DIR);

  const pkgJson = JSON.parse(fs.readFileSync(PLUGIN_PACKAGE_JSON, 'utf8'));
  const packageName = pkgJson.name;
  const version = pkgJson.version;
  const standardTgzName = `${packageName}-${version}.tgz`;

  console.log(`[prepare-plugin] Packaging ${packageName}@${version} via npm pack...`);
  runShell(`npm pack --pack-destination "${OUTPUT_DIR}"`, PLUGIN_DIR);

  const standardTgzPath = path.join(OUTPUT_DIR, standardTgzName);
  if (!fs.existsSync(standardTgzPath)) {
    throw new Error(`Expected packaged file not found: ${standardTgzPath}`);
  }

  const sha256 = computeSha256(standardTgzPath);
  const hashPrefix = sha256.slice(0, 12);
  const contentAddressedName = `${packageName}-${version}-${hashPrefix}.tgz`;
  const contentAddressedPath = path.join(OUTPUT_DIR, contentAddressedName);

  fs.renameSync(standardTgzPath, contentAddressedPath);

  const files = {
    'lib/index.js': computeSha256(path.join(PLUGIN_DIR, 'lib', 'index.js')),
    'lib/client.js': computeSha256(path.join(PLUGIN_DIR, 'lib', 'client.js')),
    'lib/invariant.js': computeSha256(path.join(PLUGIN_DIR, 'lib', 'invariant.js'))
  };

  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    packageName,
    version,
    file: contentAddressedName,
    sha256,
    files,
    minimumDshVersion: MINIMUM_DSH_VERSION,
    managedBy: MANAGED_BY
  };

  const manifestPath = path.join(OUTPUT_DIR, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`[prepare-plugin] Wrote manifest to ${manifestPath}`);

  const checkResult = checkBundledPlugin();
  return {
    ...checkResult,
    tgzPath: contentAddressedPath,
    manifestPath
  };
}

// CLI entrypoint
const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectExecution) {
  const isCheckMode = process.argv.includes('--check') || process.argv.includes('--verify');
  try {
    if (isCheckMode) {
      const result = checkBundledPlugin();
      console.log('\n--- Bundled Plugin Check Passed ---');
      console.log(`Package: ${result.manifest.packageName}@${result.manifest.version}`);
      console.log(`File:    ${result.manifest.file} (${(result.tgzSize / 1024).toFixed(2)} KB)`);
      console.log(`SHA256:  ${result.actualSha256}`);
      console.log('Files in package:');
      for (const f of result.fileList) {
        console.log(`  - ${f}`);
      }
    } else {
      const result = prepareBundledPlugin();
      console.log('\n--- Bundled Plugin Prepared Successfully ---');
      console.log(`Package: ${result.manifest.packageName}@${result.manifest.version}`);
      console.log(`File:    ${result.manifest.file} (${(result.tgzSize / 1024).toFixed(2)} KB)`);
      console.log(`SHA256:  ${result.actualSha256}`);
      console.log('Files in package:');
      for (const f of result.fileList) {
        console.log(`  - ${f}`);
      }
    }
  } catch (error) {
    console.error(`[prepare-plugin] ERROR: ${error.message}`);
    process.exit(1);
  }
}
