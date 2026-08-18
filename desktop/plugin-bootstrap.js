'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const DEFAULT_PLUGIN_NAME = 'dsh-plugin-session-delete';
const DEFAULT_PLUGIN_KEY = 'session-delete';
const DEFAULT_PROFILE = 'web';
const MINIMUM_DSH_VERSION = '0.1.0-rc.6';
const MANAGED_BY = 'deepseek-harness-desktop';
const SCHEMA_VERSION = 1;

/**
 * Resolve the DSH home directory.
 * Priority: options.dshHome -> options.env.DSH_HOME -> process.env.DSH_HOME -> ~/.dsh
 *
 * @param {object} [options]
 * @returns {string}
 */
function resolveDshHome(options = {}) {
  if (options.dshHome) return path.resolve(options.dshHome);
  const envDshHome = options.env?.DSH_HOME || process.env.DSH_HOME;
  if (envDshHome) return path.resolve(envDshHome);

  const home = options.home || os.homedir();
  return path.join(home, '.dsh');
}

/**
 * Resolve the bundled plugin source directory (containing manifest.json and .tgz).
 * Supports both development mode and packaged Electron app (process.resourcesPath).
 *
 * @param {object} [options]
 * @returns {string}
 */
function resolveBundledPluginDir(options = {}) {
  if (options.bundledPluginDir) {
    return path.resolve(options.bundledPluginDir);
  }

  let isPackaged = options.isPackaged;
  if (isPackaged === undefined) {
    try {
      const electron = require('electron');
      if (electron?.app) {
        isPackaged = electron.app.isPackaged;
      }
    } catch {
      // Outside Electron main process context
    }
  }
  if (isPackaged === undefined) {
    isPackaged = Boolean(
      process.resourcesPath &&
      fs.existsSync(path.join(process.resourcesPath, 'bundled-plugins', options.pluginKey || DEFAULT_PLUGIN_KEY))
    );
  }

  if (isPackaged) {
    const resourcesPath = options.resourcesPath || process.resourcesPath || '';
    return path.join(resourcesPath, 'bundled-plugins', options.pluginKey || DEFAULT_PLUGIN_KEY);
  }

  const appPath = options.appPath || path.resolve(__dirname, '..');
  return path.join(appPath, 'resources', 'bundled-plugins', options.pluginKey || DEFAULT_PLUGIN_KEY);
}

/**
 * Resolve the stable directory for desktop-managed plugins.
 * $DSH_HOME/desktop-managed/plugins/<pluginKey>/
 *
 * @param {string} dshHome
 * @param {string} [pluginKey]
 * @returns {string}
 */
function resolveManagedPluginDir(dshHome, pluginKey = DEFAULT_PLUGIN_KEY) {
  return path.join(dshHome, 'desktop-managed', 'plugins', pluginKey);
}

/**
 * Resolve the directory of a DSH profile.
 * $DSH_HOME/profiles/<profile>/
 *
 * @param {string} dshHome
 * @param {string} [profile]
 * @returns {string}
 */
function resolveProfileDir(dshHome, profile = DEFAULT_PROFILE) {
  return path.join(dshHome, 'profiles', profile);
}

/**
 * Compute SHA-256 hash of a file or buffer.
 *
 * @param {string|Buffer} input
 * @returns {string}
 */
function computeSha256(input) {
  const hash = crypto.createHash('sha256');
  if (Buffer.isBuffer(input)) {
    hash.update(input);
  } else {
    hash.update(fs.readFileSync(input));
  }
  return hash.digest('hex');
}

/**
 * Load and validate the bundled plugin manifest and tgz artifact.
 *
 * @param {string} bundledPluginDir
 * @returns {{ manifest: object, tgzPath: string, tgzSha256: string }}
 */
function loadAndValidateManifest(bundledPluginDir) {
  const manifestPath = path.join(bundledPluginDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Plugin manifest not found at ${manifestPath}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse plugin manifest at ${manifestPath}: ${error.message}`);
  }

  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Invalid manifest schemaVersion: expected ${SCHEMA_VERSION}, got ${manifest.schemaVersion}`);
  }
  if (!manifest.packageName || typeof manifest.packageName !== 'string') {
    throw new Error('Manifest packageName must be a non-empty string');
  }
  if (!manifest.version || typeof manifest.version !== 'string') {
    throw new Error('Manifest version must be a non-empty string');
  }
  if (!manifest.file || typeof manifest.file !== 'string' || !manifest.file.endsWith('.tgz')) {
    throw new Error('Manifest file must be a valid .tgz filename');
  }
  if (!manifest.sha256 || typeof manifest.sha256 !== 'string' || manifest.sha256.length !== 64) {
    throw new Error('Manifest sha256 must be a 64-character hex string');
  }
  if (manifest.managedBy !== MANAGED_BY) {
    throw new Error(`Invalid manifest managedBy: expected ${MANAGED_BY}, got ${manifest.managedBy}`);
  }

  if (manifest.files) {
    if (typeof manifest.files !== 'object' || manifest.files === null) {
      throw new Error('Manifest files field must be an object map');
    }
    for (const [relPath, fileHash] of Object.entries(manifest.files)) {
      if (typeof fileHash !== 'string' || fileHash.length !== 64) {
        throw new Error(`Manifest file hash for ${relPath} must be a 64-character hex string`);
      }
    }
  }

  const tgzPath = path.join(bundledPluginDir, manifest.file);
  if (!fs.existsSync(tgzPath)) {
    throw new Error(`Bundled plugin archive not found at ${tgzPath}`);
  }

  const actualSha256 = computeSha256(tgzPath);
  if (actualSha256.toLowerCase() !== manifest.sha256.toLowerCase()) {
    throw new Error(
      `Plugin archive SHA-256 verification failed!\n  Expected: ${manifest.sha256}\n  Actual:   ${actualSha256}`
    );
  }

  return {
    manifest,
    tgzPath,
    tgzSha256: actualSha256
  };
}

/**
 * Copy a tgz archive to the stable directory using staged copy:
 * 1. Write to a unique temporary file in the target directory
 * 2. Verify SHA-256 of the temporary file
 * 3. Atomically rename to the destination filename
 *
 * @param {string} sourceTgzPath
 * @param {string} targetDir
 * @param {string} expectedSha256
 * @param {string} targetFileName
 * @returns {string} Absolute path to the stable tgz file
 */
function stageAndCopyPluginTgz(sourceTgzPath, targetDir, expectedSha256, targetFileName) {
  fs.mkdirSync(targetDir, { recursive: true });

  const randomSuffix = crypto.randomBytes(6).toString('hex');
  const tempFilePath = path.join(targetDir, `${targetFileName}.tmp.${randomSuffix}`);
  const finalFilePath = path.join(targetDir, targetFileName);

  try {
    fs.copyFileSync(sourceTgzPath, tempFilePath);

    const stagedSha256 = computeSha256(tempFilePath);
    if (stagedSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(
        `Staged plugin SHA-256 mismatch!\n  Expected: ${expectedSha256}\n  Got:      ${stagedSha256}`
      );
    }

    fs.renameSync(tempFilePath, finalFilePath);
    return finalFilePath;
  } catch (error) {
    try {
      if (fs.existsSync(tempFilePath)) {
        fs.unlinkSync(tempFilePath);
      }
    } catch {
      // Ignore temporary file cleanup errors
    }
    throw error;
  }
}

/**
 * Read the managed.json record in the stable directory if it exists.
 *
 * @param {string} managedDir
 * @returns {object|null}
 */
function readManagedRecord(managedDir) {
  const recordPath = path.join(managedDir, 'managed.json');
  if (!fs.existsSync(recordPath)) return null;

  try {
    const data = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    if (data && data.managedBy === MANAGED_BY) {
      return data;
    }
  } catch {
    // Malformed record treated as null
  }
  return null;
}

/**
 * Write managed.json in the stable directory.
 *
 * @param {string} managedDir
 * @param {object} manifest
 * @param {string} [profile]
 * @returns {string}
 */
function writeManagedRecord(managedDir, manifest, profile = DEFAULT_PROFILE) {
  fs.mkdirSync(managedDir, { recursive: true });
  const recordPath = path.join(managedDir, 'managed.json');

  const record = {
    schemaVersion: SCHEMA_VERSION,
    managedBy: MANAGED_BY,
    packageName: manifest.packageName,
    installedVersion: manifest.version,
    packageSha256: manifest.sha256,
    profile,
    installedAt: new Date().toISOString()
  };

  const tempPath = `${recordPath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tempPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
  fs.renameSync(tempPath, recordPath);

  return recordPath;
}

/**
 * Inspect the current state of a plugin in a profile without modifying it.
 *
 * @param {string} dshHome
 * @param {string} [profile]
 * @param {string} [packageName]
 * @returns {object}
 */
function inspectProfilePluginState(dshHome, profile = DEFAULT_PROFILE, packageName = DEFAULT_PLUGIN_NAME) {
  const profileDir = resolveProfileDir(dshHome, profile);
  const pkgJsonPath = path.join(profileDir, 'package.json');
  const managedDir = resolveManagedPluginDir(dshHome, DEFAULT_PLUGIN_KEY);
  const managedRecord = readManagedRecord(managedDir);

  if (!fs.existsSync(pkgJsonPath)) {
    return {
      profileExists: false,
      isInstalled: false,
      dependencySpec: null,
      isManaged: false,
      isBrokenLink: false,
      linkTarget: null,
      managedRecord
    };
  }

  let pkgJson = {};
  try {
    pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    return {
      profileExists: true,
      isInstalled: false,
      dependencySpec: null,
      isManaged: false,
      isBrokenLink: false,
      linkTarget: null,
      parseError: true,
      managedRecord
    };
  }

  const dependencies = pkgJson.dependencies || {};
  const dependencySpec = dependencies[packageName] || null;
  const isInstalled = Boolean(dependencySpec);

  let isBrokenLink = false;
  let linkTarget = null;
  let isManaged = false;

  if (dependencySpec) {
    let rawTarget = null;
    let isLinkPrefix = false;

    if (dependencySpec.startsWith('link:')) {
      isLinkPrefix = true;
      rawTarget = dependencySpec.slice(5);
    } else if (dependencySpec.startsWith('file:')) {
      rawTarget = dependencySpec.slice(5);
    } else if (dependencySpec.startsWith('/') || dependencySpec.startsWith('.') || dependencySpec.includes('/') || dependencySpec.includes('\\')) {
      rawTarget = dependencySpec;
    }

    if (rawTarget) {
      linkTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(profileDir, rawTarget);
      isBrokenLink = !fs.existsSync(linkTarget);
    }

    // Strict 4-point verification to prevent stale managed.json from hijacking user-installed dependencies:
    // 1. Dependency target must resolve to a file inside managedDir (and not be a link: spec)
    const normalizedManagedDir = path.resolve(managedDir).toLowerCase();
    const normalizedTarget = linkTarget ? path.resolve(linkTarget).toLowerCase() : '';
    const isInsideManagedDir = !isLinkPrefix && Boolean(linkTarget) && (
      normalizedTarget.startsWith(normalizedManagedDir + path.sep.toLowerCase()) ||
      normalizedTarget === normalizedManagedDir
    );

    // 2. Managed record packageName and profile must match
    const isRecordMatch = Boolean(
      managedRecord &&
      managedRecord.packageName === packageName &&
      managedRecord.profile === profile
    );

    // 3. Managed tgz on disk must exist and its SHA-256 must match managedRecord.packageSha256
    let isTgzHashMatch = false;
    if (isInsideManagedDir && linkTarget && fs.existsSync(linkTarget) && managedRecord?.packageSha256) {
      try {
        const fileBytes = fs.readFileSync(linkTarget);
        const actualHash = computeSha256(fileBytes);
        isTgzHashMatch = (actualHash.toLowerCase() === managedRecord.packageSha256.toLowerCase());
      } catch {
        isTgzHashMatch = false;
      }
    }

    // 4. Actual package in profile node_modules must exist and version must match managedRecord.installedVersion
    let nodeModuleVersionMatches = false;
    const nodeModulePkgPath = path.join(profileDir, 'node_modules', packageName, 'package.json');
    if (fs.existsSync(nodeModulePkgPath) && managedRecord?.installedVersion) {
      try {
        const nodeModulePkg = JSON.parse(fs.readFileSync(nodeModulePkgPath, 'utf8'));
        nodeModuleVersionMatches = (nodeModulePkg.version === managedRecord.installedVersion);
      } catch {
        nodeModuleVersionMatches = false;
      }
    }

    // All 4 criteria must be satisfied to be identified as Desktop-managed
    if (isInsideManagedDir && isRecordMatch && isTgzHashMatch && nodeModuleVersionMatches) {
      isManaged = true;
    }
  }

  return {
    profileExists: true,
    isInstalled,
    dependencySpec,
    isManaged,
    isBrokenLink: !isManaged && isBrokenLink,
    linkTarget,
    managedRecord
  };
}

/**
 * Action evaluation enum.
 */
const PluginAction = Object.freeze({
  INSTALL: 'INSTALL',
  UPGRADE: 'UPGRADE',
  SKIP_UP_TO_DATE: 'SKIP_UP_TO_DATE',
  USER_MANAGED_PRESERVE: 'USER_MANAGED_PRESERVE',
  BROKEN_LINK_MIGRATABLE: 'BROKEN_LINK_MIGRATABLE'
});

/**
 * Evaluate the appropriate action according to ownership policy.
 *
 * Rules:
 * 1. Not installed -> INSTALL
 * 2. Desktop managed:
 *    - Version and SHA-256 match -> SKIP_UP_TO_DATE
 *    - Version or SHA-256 changed -> UPGRADE
 * 3. External/User installed:
 *    - Broken external link -> BROKEN_LINK_MIGRATABLE
 *    - Valid external installation -> USER_MANAGED_PRESERVE
 *
 * @param {object} profileState
 * @param {object} manifest
 * @returns {{ action: string, reason: string }}
 */
function evaluatePluginAction(profileState, manifest) {
  if (!profileState.isInstalled) {
    return {
      action: PluginAction.INSTALL,
      reason: 'Plugin is not installed in the target profile.'
    };
  }

  if (profileState.isManaged) {
    const record = profileState.managedRecord;
    const versionMatches = record?.installedVersion === manifest.version;
    const hashMatches = record?.packageSha256?.toLowerCase() === manifest.sha256?.toLowerCase();

    if (versionMatches && hashMatches) {
      return {
        action: PluginAction.SKIP_UP_TO_DATE,
        reason: `Desktop-managed plugin is already up to date (${manifest.version}).`
      };
    }

    return {
      action: PluginAction.UPGRADE,
      reason: `Desktop-managed plugin version or hash changed (current: ${record?.installedVersion || 'unknown'} -> target: ${manifest.version}).`
    };
  }

  if (profileState.isBrokenLink) {
    return {
      action: PluginAction.BROKEN_LINK_MIGRATABLE,
      reason: `External plugin link target "${profileState.linkTarget}" does not exist.`
    };
  }

  return {
    action: PluginAction.USER_MANAGED_PRESERVE,
    reason: 'Plugin is managed by user or external dependency; preserving existing configuration.'
  };
}

/**
 * Build official DSH plugin installation command parameters.
 * node <dsh-cli> plugin --profile web add <stable-tgz> --save-exact
 *
 * Requirements:
 * - shell: false
 * - arguments array
 * - NO NODE_PATH
 * - NO --patch
 *
 * @param {object} options
 * @param {string} options.cliPath - Path to DSH CLI binary
 * @param {string} [options.nodePath] - Path to Node.js executable
 * @param {string} [options.profile] - Profile name ('web')
 * @param {string} options.stableTgzPath - Stable path to tgz
 * @param {string} [options.cwd] - Working directory
 * @param {object} [options.env] - Additional environment variables
 * @returns {{ executable: string, args: string[], spawnOptions: object }}
 */
function buildInstallCommand(options) {
  if (!options.cliPath) {
    throw new Error('cliPath is required to build install command');
  }
  if (!options.stableTgzPath) {
    throw new Error('stableTgzPath is required to build install command');
  }

  const executable = options.nodePath || process.execPath;
  const profile = options.profile || DEFAULT_PROFILE;
  const resolvedTgz = path.resolve(options.stableTgzPath);

  // When DSH CLI executes `dsh plugin`, it forwards arguments via spawnSync('pnpm', ..., { shell: process.platform === 'win32' }).
  // On Windows, paths containing spaces must be double-quoted so cmd.exe does not split them into separate tokens.
  const tgzArg = process.platform === 'win32' && resolvedTgz.includes(' ') && !resolvedTgz.startsWith('"')
    ? `"${resolvedTgz}"`
    : resolvedTgz;

  const args = [
    options.cliPath,
    'plugin',
    '--profile',
    profile,
    'add',
    tgzArg,
    '--save-exact'
  ];

  const pathDirs = [
    options.nodePath ? path.dirname(options.nodePath) : null,
    options.cliPath ? path.dirname(options.cliPath) : null,
    options.pnpmPath ? path.dirname(options.pnpmPath) : null,
    options.env?.PATH || process.env.PATH || ''
  ].filter(Boolean);

  const sanitizedEnv = {
    ...process.env,
    ...options.env,
    PATH: pathDirs.join(path.delimiter)
  };
  // Explicitly ensure NODE_PATH is never set or passed
  delete sanitizedEnv.NODE_PATH;

  const spawnOptions = {
    cwd: options.cwd || os.homedir(),
    env: sanitizedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true
  };

  return {
    executable,
    args,
    spawnOptions
  };
}
function parseSemver(v) {
  if (!v || typeof v !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v.trim());
  if (!match) return null;
  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10),
    prerelease: match[4] || null
  };
}

function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1; // 0.1.0 > 0.1.0-rc.6
  if (!b) return -1;
  return a.localeCompare(b, undefined, { numeric: true });
}

function isVersionGte(actual, minimum) {
  const vA = parseSemver(actual);
  const vB = parseSemver(minimum);
  if (!vA || !vB) return true;
  if (vA.major !== vB.major) return vA.major > vB.major;
  if (vA.minor !== vB.minor) return vA.minor > vB.minor;
  if (vA.patch !== vB.patch) return vA.patch > vB.patch;
  return comparePrerelease(vA.prerelease, vB.prerelease) >= 0;
}

function getDshCliVersion(cliPath, nodePath) {
  if (!cliPath) return null;

  try {
    const pkgPath = path.resolve(path.dirname(cliPath), '..', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.version) return pkg.version;
    }
  } catch {
    // fallback
  }

  try {
    const nodeExecutable = nodePath || process.execPath;
    const res = spawnSync(nodeExecutable, [cliPath, '--version'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true
    });
    if (res.status === 0 && res.stdout) {
      const ver = res.stdout.trim();
      if (ver) return ver;
    }
  } catch {
    // fallback
  }

  return null;
}

/**
 * Verify the authenticity and correctness of an installed plugin in a profile.
 *
 * @param {string} dshHome
 * @param {string} profile
 * @param {object} manifest
 * @param {string} stableTgzPath
 * @returns {{ verified: boolean, error?: string }}
 */
function verifyPostInstall(dshHome, profile, manifest, stableTgzPath) {
  const profileDir = resolveProfileDir(dshHome, profile);
  const pkgJsonPath = path.join(profileDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    return { verified: false, error: `Profile package.json does not exist at ${pkgJsonPath}` };
  }

  let pkgJson;
  try {
    pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch (err) {
    return { verified: false, error: `Failed to parse profile package.json: ${err.message}` };
  }

  // 1. Verify dependencies entry points to the new stable tgz
  const dependencies = pkgJson.dependencies || {};
  const currentSpec = dependencies[manifest.packageName];
  if (!currentSpec) {
    return { verified: false, error: `Dependency "${manifest.packageName}" not found in profile package.json` };
  }

  const normalizedStable = path.resolve(stableTgzPath).replace(/\\/g, '/');
  const rawSpecPath = currentSpec.startsWith('file:') ? currentSpec.slice(5) : currentSpec;
  const normalizedSpecPath = path.isAbsolute(rawSpecPath)
    ? path.resolve(rawSpecPath).replace(/\\/g, '/')
    : path.resolve(profileDir, rawSpecPath).replace(/\\/g, '/');

  if (normalizedSpecPath.toLowerCase() !== normalizedStable.toLowerCase()) {
    return {
      verified: false,
      error: `Profile dependency target (${normalizedSpecPath}) does not match new stable tgz (${normalizedStable})`
    };
  }

  // 2. Verify dsh.profile.bundles contains the plugin exactly once
  const bundles = pkgJson.dsh?.profile?.bundles || [];
  const occurrences = bundles.filter((b) => b === manifest.packageName).length;
  if (occurrences !== 1) {
    return {
      verified: false,
      error: `Plugin "${manifest.packageName}" appears ${occurrences} times in dsh.profile.bundles (expected exactly 1)`
    };
  }

  // 3. Verify node_modules package.json exists and version matches
  const installedPkgJsonPath = path.join(profileDir, 'node_modules', manifest.packageName, 'package.json');
  if (!fs.existsSync(installedPkgJsonPath)) {
    return {
      verified: false,
      error: `Installed package.json not found in profile node_modules at ${installedPkgJsonPath}`
    };
  }

  let installedPkg;
  try {
    installedPkg = JSON.parse(fs.readFileSync(installedPkgJsonPath, 'utf8'));
  } catch (err) {
    return { verified: false, error: `Failed to parse installed package.json: ${err.message}` };
  }

  if (installedPkg.version !== manifest.version) {
    return {
      verified: false,
      error: `Installed package version (${installedPkg.version}) does not match manifest version (${manifest.version})`
    };
  }

  // 4. Verify critical file SHA-256 hashes if manifest.files is present
  if (manifest.files && typeof manifest.files === 'object') {
    const installedDir = path.join(profileDir, 'node_modules', manifest.packageName);
    for (const [relPath, expectedHash] of Object.entries(manifest.files)) {
      const filePath = path.join(installedDir, relPath);
      if (!fs.existsSync(filePath)) {
        return {
          verified: false,
          error: `Required installed file missing at ${filePath}`
        };
      }
      const actualHash = computeSha256(filePath);
      if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
        return {
          verified: false,
          error: `Hash mismatch for installed file "${relPath}": expected ${expectedHash}, got ${actualHash}`
        };
      }
    }
  }

  return { verified: true };
}

/**
 * Execute DSH plugin bootstrap logic.
 *
 * @param {object} options
 * @param {string} [options.dshHome]
 * @param {string} [options.bundledPluginDir]
 * @param {string} [options.profile]
 * @param {string} [options.cliPath]
 * @param {string} [options.nodePath]
 * @param {string} [options.pnpmPath]
 * @param {boolean} [options.dryRun]
 * @param {string} [options.cwd]
 * @param {object} [options.env]
 * @param {function} [options.onLog]
 * @returns {Promise<object>} Structured result
 */
async function bootstrapPlugin(options = {}) {
  const dshHome = resolveDshHome(options);
  const bundledPluginDir = resolveBundledPluginDir(options);
  const profile = options.profile || DEFAULT_PROFILE;
  const managedDir = resolveManagedPluginDir(dshHome, DEFAULT_PLUGIN_KEY);
  const profileDir = resolveProfileDir(dshHome, profile);

  let manifestData;
  try {
    manifestData = loadAndValidateManifest(bundledPluginDir);
  } catch (error) {
    return {
      success: false,
      stage: 'MANIFEST_VALIDATION',
      action: null,
      error: error.message
    };
  }

  const { manifest, tgzPath, tgzSha256 } = manifestData;

  // Verify minimum DSH version if required by manifest and cliPath is provided
  if (manifest.minimumDshVersion && options.cliPath) {
    const dshVersion = getDshCliVersion(options.cliPath, options.nodePath);
    if (dshVersion && !isVersionGte(dshVersion, manifest.minimumDshVersion)) {
      return {
        success: false,
        stage: 'VERSION_CHECK',
        action: null,
        error: `DSH CLI version (${dshVersion}) does not meet minimum required version (${manifest.minimumDshVersion})`
      };
    }
  }

  const profileState = inspectProfilePluginState(dshHome, profile, manifest.packageName);
  const { action, reason } = evaluatePluginAction(profileState, manifest);

  if (action === PluginAction.SKIP_UP_TO_DATE) {
    return {
      success: true,
      stage: 'EVALUATION',
      action,
      reason,
      packageName: manifest.packageName,
      version: manifest.version,
      sha256: tgzSha256
    };
  }

  if (action === PluginAction.USER_MANAGED_PRESERVE) {
    return {
      success: true,
      stage: 'EVALUATION',
      action,
      reason,
      packageName: manifest.packageName,
      version: manifest.version,
      preservedSpec: profileState.dependencySpec
    };
  }

  if (action === PluginAction.BROKEN_LINK_MIGRATABLE) {
    return {
      success: false,
      stage: 'EVALUATION',
      action,
      reason,
      migratable: true,
      error: `Broken link detected for ${manifest.packageName} at ${profileState.linkTarget}`
    };
  }

  // Save previous state for safe failure recovery / rollback
  const previousDependencySpec = profileState.dependencySpec;
  const previousManagedRecord = profileState.managedRecord;
  const previousDependencyPath = profileState.linkTarget;
  const previousInstalledVersion = profileState.managedRecord?.installedVersion;

  // INSTALL or UPGRADE: Stage and copy tgz to stable storage
  let stableTgzPath;
  try {
    stableTgzPath = stageAndCopyPluginTgz(tgzPath, managedDir, tgzSha256, manifest.file);
  } catch (error) {
    return {
      success: false,
      stage: 'STAGE_AND_COPY',
      action,
      error: error.message
    };
  }

  if (options.dryRun) {
    return {
      success: true,
      stage: 'DRY_RUN',
      action,
      reason,
      stableTgzPath,
      manifest
    };
  }

  if (!options.cliPath) {
    return {
      success: false,
      stage: 'PREPARATION',
      action,
      error: 'Cannot run plugin installation: cliPath was not provided'
    };
  }

  const command = buildInstallCommand({
    cliPath: options.cliPath,
    nodePath: options.nodePath,
    pnpmPath: options.pnpmPath,
    profile,
    stableTgzPath,
    cwd: options.cwd || dshHome,
    env: {
      ...options.env,
      DSH_HOME: dshHome
    }
  });

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';

    const child = spawn(command.executable, command.args, command.spawnOptions);

    child.stdout?.on('data', (chunk) => {
      const msg = chunk.toString();
      stdout += msg;
      options.onLog?.(msg);
    });

    child.stderr?.on('data', (chunk) => {
      const msg = chunk.toString();
      stderr += msg;
      options.onLog?.(msg);
    });

    child.on('error', (err) => {
      resolve({
        success: false,
        stage: 'EXECUTION',
        action,
        error: `Failed to spawn dsh plugin command: ${err.message}`,
        stdout,
        stderr
      });
    });

    child.on('close', (code) => {
      if (code !== 0) {
        resolve({
          success: false,
          stage: 'EXECUTION',
          action,
          error: `dsh plugin command exited with status ${code}`,
          exitCode: code,
          stdout,
          stderr
        });
        return;
      }

      // Step 1: Post-install authenticity verification
      const verification = verifyPostInstall(dshHome, profile, manifest, stableTgzPath);
      if (!verification.verified) {
        // Attempt rollback to previous version if available
        let rolledBack = false;
        let rollbackError = null;

        if (previousDependencyPath && fs.existsSync(previousDependencyPath)) {
          try {
            const rollbackCommand = buildInstallCommand({
              cliPath: options.cliPath,
              nodePath: options.nodePath,
              pnpmPath: options.pnpmPath,
              profile,
              stableTgzPath: previousDependencyPath,
              cwd: options.cwd || dshHome,
              env: {
                ...options.env,
                DSH_HOME: dshHome
              }
            });
            const rollbackChild = spawnSync(rollbackCommand.executable, rollbackCommand.args, rollbackCommand.spawnOptions);
            if (rollbackChild.status === 0) {
              // Restore previous managed record if existed
              if (previousManagedRecord) {
                const recordPath = path.join(managedDir, 'managed.json');
                fs.writeFileSync(recordPath, JSON.stringify(previousManagedRecord, null, 2) + '\n', 'utf8');
              }
              rolledBack = true;
            } else {
              rollbackError = rollbackChild.stderr?.toString() || `Exit code ${rollbackChild.status}`;
            }
          } catch (rErr) {
            rollbackError = rErr.message;
          }
        }

        if (rolledBack) {
          resolve({
            success: false,
            stage: 'POST_INSTALL_VERIFICATION',
            action,
            error: `Post-install authenticity verification failed: ${verification.error}. Successfully rolled back to previous version (${previousInstalledVersion || 'previous'}).`,
            rolledBack: true,
            stdout,
            stderr
          });
        } else {
          resolve({
            success: false,
            stage: previousDependencyPath ? 'ROLLBACK_FAILED' : 'POST_INSTALL_VERIFICATION',
            action,
            error: `Post-install authenticity verification failed: ${verification.error}${rollbackError ? `. Rollback also failed: ${rollbackError}` : ''}`,
            rolledBack: false,
            stdout,
            stderr
          });
        }
        return;
      }

      // Step 2: Post-install verification passed! Write managed record.
      try {
        writeManagedRecord(managedDir, manifest, profile);

        // Step 3: Clean up old unreferenced managed tgz files
        try {
          const currentFileName = path.basename(stableTgzPath);
          const managedFiles = fs.readdirSync(managedDir);
          for (const file of managedFiles) {
            if (/^dsh-plugin-session-delete-.*\.tgz$/.test(file) && file !== currentFileName) {
              const oldTgz = path.join(managedDir, file);
              fs.unlinkSync(oldTgz);
            }
          }
        } catch {
          // Non-critical cleanup
        }

        resolve({
          success: true,
          stage: 'COMPLETED',
          action,
          reason,
          packageName: manifest.packageName,
          version: manifest.version,
          sha256: tgzSha256,
          stableTgzPath
        });
      } catch (writeErr) {
        resolve({
          success: false,
          stage: 'RECORD_MANAGED',
          action,
          error: `Plugin installed successfully but failed to write managed record: ${writeErr.message}`,
          stdout,
          stderr
        });
      }
    });
  });
}

module.exports = {
  DEFAULT_PLUGIN_NAME,
  DEFAULT_PLUGIN_KEY,
  DEFAULT_PROFILE,
  MINIMUM_DSH_VERSION,
  MANAGED_BY,
  SCHEMA_VERSION,
  PluginAction,
  resolveDshHome,
  resolveBundledPluginDir,
  resolveManagedPluginDir,
  resolveProfileDir,
  computeSha256,
  loadAndValidateManifest,
  stageAndCopyPluginTgz,
  readManagedRecord,
  writeManagedRecord,
  inspectProfilePluginState,
  evaluatePluginAction,
  buildInstallCommand,
  verifyPostInstall,
  bootstrapPlugin,
  parseSemver,
  isVersionGte,
  getDshCliVersion
};
