'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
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
  bootstrapPlugin
} = require('./plugin-bootstrap');

function createTempDir(prefix = 'dsh-desktop-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors in tests
  }
}

function createDummyTgz(destinationPath, content = 'dummy-tgz-content') {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  fs.writeFileSync(destinationPath, content, 'utf8');
  return computeSha256(destinationPath);
}

test('resolveDshHome resolves correctly across environments', () => {
  const explicitDir = path.resolve('/custom/explicit/dsh');
  assert.equal(resolveDshHome({ dshHome: explicitDir }), explicitDir);

  const envDir = path.resolve('/env/dsh');
  assert.equal(resolveDshHome({ env: { DSH_HOME: envDir } }), envDir);

  const homeDir = path.resolve('/user/home');
  assert.equal(resolveDshHome({ home: homeDir, env: {} }), path.join(homeDir, '.dsh'));
});
test('resolveBundledPluginDir resolves dev mode and packaged mode', () => {
  const customDir = path.resolve('/custom/bundled');
  assert.equal(resolveBundledPluginDir({ bundledPluginDir: customDir }), customDir);

  const appPath = path.resolve('/app');
  assert.equal(
    resolveBundledPluginDir({ isPackaged: false, appPath, pluginKey: 'session-delete' }),
    path.join(appPath, 'resources', 'bundled-plugins', 'session-delete')
  );

  const resourcesPath = path.resolve('/app/resources');
  assert.equal(
    resolveBundledPluginDir({ isPackaged: true, resourcesPath, pluginKey: 'session-delete' }),
    path.join(resourcesPath, 'bundled-plugins', 'session-delete')
  );
});

test('resolveManagedPluginDir and resolveProfileDir generate correct paths', () => {
  const dshHome = path.resolve('/isolated/dsh');
  assert.equal(
    resolveManagedPluginDir(dshHome, 'session-delete'),
    path.join(dshHome, 'desktop-managed', 'plugins', 'session-delete')
  );
  assert.equal(
    resolveProfileDir(dshHome, 'web'),
    path.join(dshHome, 'profiles', 'web')
  );
});

test('computeSha256 computes correct SHA-256 for strings and files', () => {
  const tempDir = createTempDir();
  try {
    const filePath = path.join(tempDir, 'sample.txt');
    const content = 'DeepSeek Harness Plugin Test Content';
    fs.writeFileSync(filePath, content, 'utf8');

    const expectedHash = crypto.createHash('sha256').update(content).digest('hex');
    assert.equal(computeSha256(filePath), expectedHash);
    assert.equal(computeSha256(Buffer.from(content, 'utf8')), expectedHash);
  } finally {
    removeTempDir(tempDir);
  }
});

test('loadAndValidateManifest validates valid and rejects invalid manifests', () => {
  const tempDir = createTempDir();
  try {
    const tgzPath = path.join(tempDir, 'dsh-plugin-session-delete-0.1.0.tgz');
    const sha256 = createDummyTgz(tgzPath, 'package-tarball-bytes-12345');

    const validManifest = {
      schemaVersion: 1,
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.0',
      file: 'dsh-plugin-session-delete-0.1.0.tgz',
      sha256,
      minimumDshVersion: '0.1.0-rc.6',
      managedBy: 'deepseek-harness-desktop'
    };

    fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify(validManifest, null, 2), 'utf8');

    const result = loadAndValidateManifest(tempDir);
    assert.equal(result.manifest.packageName, 'dsh-plugin-session-delete');
    assert.equal(result.tgzSha256, sha256);

    // Corrupted SHA test
    const corruptedManifest = { ...validManifest, sha256: '0000000000000000000000000000000000000000000000000000000000000000' };
    fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify(corruptedManifest, null, 2), 'utf8');
    assert.throws(() => loadAndValidateManifest(tempDir), /SHA-256 verification failed/);

    // Missing file test
    const missingFileManifest = { ...validManifest, file: 'non-existent.tgz' };
    fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify(missingFileManifest, null, 2), 'utf8');
    assert.throws(() => loadAndValidateManifest(tempDir), /archive not found/);

    // Invalid managedBy test
    const invalidManaged = { ...validManifest, managedBy: 'other-tool' };
    fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify(invalidManaged, null, 2), 'utf8');
    assert.throws(() => loadAndValidateManifest(tempDir), /Invalid manifest managedBy/);
  } finally {
    removeTempDir(tempDir);
  }
});

test('stageAndCopyPluginTgz copies atomically and rejects mismatched hash', () => {
  const tempDir = createTempDir();
  try {
    const srcTgz = path.join(tempDir, 'src', 'plugin-0.1.0.tgz');
    const sha256 = createDummyTgz(srcTgz, 'tarball-content-abc');
    const targetDir = path.join(tempDir, 'managed-stable');

    const stablePath = stageAndCopyPluginTgz(srcTgz, targetDir, sha256, 'plugin-0.1.0.tgz');
    assert.ok(fs.existsSync(stablePath));
    assert.equal(computeSha256(stablePath), sha256);

    // Ensure no leftover temp files
    const files = fs.readdirSync(targetDir);
    assert.equal(files.length, 1);
    assert.equal(files[0], 'plugin-0.1.0.tgz');

    // Mismatched expected hash throws and cleans temp file
    assert.throws(() => {
      stageAndCopyPluginTgz(srcTgz, targetDir, 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'plugin-fail.tgz');
    }, /SHA-256 mismatch/);

    const filesAfter = fs.readdirSync(targetDir);
    assert.ok(!filesAfter.some((f) => f.includes('plugin-fail')));
  } finally {
    removeTempDir(tempDir);
  }
});

test('readManagedRecord and writeManagedRecord work correctly', () => {
  const tempDir = createTempDir();
  try {
    const managedDir = path.join(tempDir, 'managed');
    assert.equal(readManagedRecord(managedDir), null);

    const manifest = {
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.0',
      sha256: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890'
    };

    writeManagedRecord(managedDir, manifest, 'web');
    const record = readManagedRecord(managedDir);

    assert.ok(record);
    assert.equal(record.packageName, 'dsh-plugin-session-delete');
    assert.equal(record.installedVersion, '0.1.0');
    assert.equal(record.packageSha256, manifest.sha256);
    assert.equal(record.managedBy, 'deepseek-harness-desktop');
    assert.equal(record.profile, 'web');
    assert.ok(record.installedAt);
  } finally {
    removeTempDir(tempDir);
  }
});

test('ownership policy: INSTALL when plugin not present', () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: {
        'other-plugin': '^1.0.0'
      }
    }), 'utf8');

    const state = inspectProfilePluginState(dshHome, 'web', 'dsh-plugin-session-delete');
    assert.equal(state.isInstalled, false);

    const manifest = { packageName: 'dsh-plugin-session-delete', version: '0.1.0', sha256: 'hash-0.1.0' };
    const evaluation = evaluatePluginAction(state, manifest);
    assert.equal(evaluation.action, PluginAction.INSTALL);
  } finally {
    removeTempDir(tempDir);
  }
});

test('ownership policy: SKIP_UP_TO_DATE when desktop-managed and version/hash match', () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const managedDir = path.join(dshHome, 'desktop-managed', 'plugins', 'session-delete');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(managedDir, { recursive: true });

    const tgzPath = path.join(managedDir, 'dsh-plugin-session-delete-0.1.0.tgz');
    const sha = createDummyTgz(tgzPath, 'managed-tgz-bytes');
    const manifest = { packageName: 'dsh-plugin-session-delete', version: '0.1.0', sha256: sha };

    writeManagedRecord(managedDir, manifest, 'web');
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `file:${tgzPath}`
      }
    }), 'utf8');

    const nodeModuleDir = path.join(profileDir, 'node_modules', 'dsh-plugin-session-delete');
    fs.mkdirSync(nodeModuleDir, { recursive: true });
    fs.writeFileSync(path.join(nodeModuleDir, 'package.json'), JSON.stringify({
      name: 'dsh-plugin-session-delete',
      version: '0.1.0'
    }), 'utf8');

    const state = inspectProfilePluginState(dshHome, 'web', 'dsh-plugin-session-delete');
    assert.equal(state.isInstalled, true);
    assert.equal(state.isManaged, true);

    const evaluation = evaluatePluginAction(state, manifest);
    assert.equal(evaluation.action, PluginAction.SKIP_UP_TO_DATE);
  } finally {
    removeTempDir(tempDir);
  }
});

test('ownership policy: UPGRADE when desktop-managed and version or hash changed', () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const managedDir = path.join(dshHome, 'desktop-managed', 'plugins', 'session-delete');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(managedDir, { recursive: true });

    const oldTgzPath = path.join(managedDir, 'dsh-plugin-session-delete-0.0.9.tgz');
    const oldHash = createDummyTgz(oldTgzPath, 'old-managed-tgz-bytes');
    const oldManifest = { packageName: 'dsh-plugin-session-delete', version: '0.0.9', sha256: oldHash };
    writeManagedRecord(managedDir, oldManifest, 'web');

    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `file:${oldTgzPath}`
      }
    }), 'utf8');

    const nodeModuleDir = path.join(profileDir, 'node_modules', 'dsh-plugin-session-delete');
    fs.mkdirSync(nodeModuleDir, { recursive: true });
    fs.writeFileSync(path.join(nodeModuleDir, 'package.json'), JSON.stringify({
      name: 'dsh-plugin-session-delete',
      version: '0.0.9'
    }), 'utf8');

    const state = inspectProfilePluginState(dshHome, 'web', 'dsh-plugin-session-delete');
    assert.equal(state.isInstalled, true);
    assert.equal(state.isManaged, true);

    const newManifest = { packageName: 'dsh-plugin-session-delete', version: '0.1.0', sha256: 'newhash' };
    const evaluation = evaluatePluginAction(state, newManifest);
    assert.equal(evaluation.action, PluginAction.UPGRADE);
  } finally {
    removeTempDir(tempDir);
  }
});

test('ownership policy: USER_MANAGED_PRESERVE when valid user dependency present', () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const userPluginDir = path.join(tempDir, 'my-custom-plugin');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(userPluginDir, { recursive: true });

    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `link:${userPluginDir}`
      }
    }), 'utf8');

    const state = inspectProfilePluginState(dshHome, 'web', 'dsh-plugin-session-delete');
    assert.equal(state.isInstalled, true);
    assert.equal(state.isManaged, false);
    assert.equal(state.isBrokenLink, false);

    const manifest = { packageName: 'dsh-plugin-session-delete', version: '0.1.0', sha256: 'hash' };
    const evaluation = evaluatePluginAction(state, manifest);
    assert.equal(evaluation.action, PluginAction.USER_MANAGED_PRESERVE);
  } finally {
    removeTempDir(tempDir);
  }
});

test('ownership policy: USER_MANAGED_PRESERVE when stale managed.json exists but user modified dependency', () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const managedDir = path.join(dshHome, 'desktop-managed', 'plugins', 'session-delete');
    const userPluginDir = path.join(tempDir, 'my-custom-dev-plugin');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(managedDir, { recursive: true });
    fs.mkdirSync(userPluginDir, { recursive: true });

    // Stale managed.json from an earlier installation
    const oldManifest = { packageName: 'dsh-plugin-session-delete', version: '0.1.0', sha256: 'stale-hash' };
    writeManagedRecord(managedDir, oldManifest, 'web');

    // Case 1: User manually replaced dependency with custom link:
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `link:${userPluginDir}`
      }
    }), 'utf8');

    const state1 = inspectProfilePluginState(dshHome, 'web', 'dsh-plugin-session-delete');
    assert.equal(state1.isInstalled, true);
    assert.equal(state1.isManaged, false); // Must NOT be hijacked by stale managed.json!
    assert.equal(state1.isBrokenLink, false);

    const newManifest = { packageName: 'dsh-plugin-session-delete', version: '0.1.1', sha256: 'new-hash' };
    const eval1 = evaluatePluginAction(state1, newManifest);
    assert.equal(eval1.action, PluginAction.USER_MANAGED_PRESERVE);

    // Case 2: User manually specified higher registry version
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': '^0.2.0'
      }
    }), 'utf8');

    const state2 = inspectProfilePluginState(dshHome, 'web', 'dsh-plugin-session-delete');
    assert.equal(state2.isInstalled, true);
    assert.equal(state2.isManaged, false);
    const eval2 = evaluatePluginAction(state2, newManifest);
    assert.equal(eval2.action, PluginAction.USER_MANAGED_PRESERVE);
  } finally {
    removeTempDir(tempDir);
  }
});

test('ownership policy: BROKEN_LINK_MIGRATABLE when linked target does not exist', () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    fs.mkdirSync(profileDir, { recursive: true });

    const nonExistentPath = path.join(tempDir, 'deleted-folder', 'plugin');
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `link:${nonExistentPath}`
      }
    }), 'utf8');

    const state = inspectProfilePluginState(dshHome, 'web', 'dsh-plugin-session-delete');
    assert.equal(state.isInstalled, true);
    assert.equal(state.isBrokenLink, true);

    const manifest = { packageName: 'dsh-plugin-session-delete', version: '0.1.0', sha256: 'hash' };
    const evaluation = evaluatePluginAction(state, manifest);
    assert.equal(evaluation.action, PluginAction.BROKEN_LINK_MIGRATABLE);
  } finally {
    removeTempDir(tempDir);
  }
});

test('buildInstallCommand constructs arguments array, shell:false, and NO NODE_PATH', () => {
  const cliPath = path.resolve('C:/npm-global/dsh/bin.js');
  const stableTgzPath = path.resolve('C:/dsh/desktop-managed/plugins/session-delete/dsh-plugin-session-delete-0.1.0.tgz');

  const cmd = buildInstallCommand({
    cliPath,
    nodePath: 'C:/nodejs/node.exe',
    profile: 'web',
    stableTgzPath,
    env: {
      NODE_PATH: 'C:/some/invalid/node_path',
      CUSTOM_ENV_VAR: '1'
    }
  });

  assert.equal(cmd.executable, 'C:/nodejs/node.exe');
  assert.deepEqual(cmd.args, [
    cliPath,
    'plugin',
    '--profile',
    'web',
    'add',
    stableTgzPath,
    '--save-exact'
  ]);
  assert.equal(cmd.spawnOptions.shell, false);
  assert.equal(cmd.spawnOptions.env.NODE_PATH, undefined);
  assert.equal(cmd.spawnOptions.env.CUSTOM_ENV_VAR, '1');
  assert.ok(!cmd.args.includes('--patch'));
});

test('bootstrapPlugin in dryRun mode executes end-to-end evaluation and stage copy', async () => {
  const tempDir = createTempDir('dsh space test ');
  try {
    const dshHome = path.join(tempDir, 'dsh with spaces');
    const bundledPluginDir = path.join(tempDir, 'bundled plugins space');
    const tgzPath = path.join(bundledPluginDir, 'dsh-plugin-session-delete-0.1.0.tgz');
    const sha256 = createDummyTgz(tgzPath, 'production-ready-tarball');

    const manifest = {
      schemaVersion: 1,
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.0',
      file: 'dsh-plugin-session-delete-0.1.0.tgz',
      sha256,
      minimumDshVersion: '0.1.0-rc.6',
      managedBy: 'deepseek-harness-desktop'
    };
    fs.writeFileSync(path.join(bundledPluginDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    const result = await bootstrapPlugin({
      dshHome,
      bundledPluginDir,
      profile: 'web',
      dryRun: true
    });

    assert.equal(result.success, true);
    assert.equal(result.stage, 'DRY_RUN');
    assert.equal(result.action, PluginAction.INSTALL);
    assert.ok(fs.existsSync(result.stableTgzPath));
    assert.equal(computeSha256(result.stableTgzPath), sha256);
  } finally {
    removeTempDir(tempDir);
  }
});

test('bootstrapPlugin returns structured error when manifest is missing or invalid', async () => {
  const tempDir = createTempDir();
  try {
    const dshHome = path.join(tempDir, 'dsh');
    const bundledPluginDir = path.join(tempDir, 'empty-bundled');
    fs.mkdirSync(bundledPluginDir, { recursive: true });

    const result = await bootstrapPlugin({
      dshHome,
      bundledPluginDir,
      profile: 'web'
    });

    assert.equal(result.success, false);
    assert.equal(result.stage, 'MANIFEST_VALIDATION');
    assert.match(result.error, /manifest not found/i);
  } finally {
    removeTempDir(tempDir);
  }
});

test('bootstrapPlugin returns structured error when CLI path is missing and not dryRun', async () => {
  const tempDir = createTempDir();
  try {
    const dshHome = path.join(tempDir, 'dsh');
    const bundledPluginDir = path.join(tempDir, 'bundled');
    const tgzPath = path.join(bundledPluginDir, 'dsh-plugin-session-delete-0.1.0.tgz');
    const sha256 = createDummyTgz(tgzPath, 'dummy-content');

    const manifest = {
      schemaVersion: 1,
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.0',
      file: 'dsh-plugin-session-delete-0.1.0.tgz',
      sha256,
      minimumDshVersion: '0.1.0-rc.6',
      managedBy: 'deepseek-harness-desktop'
    };
    fs.writeFileSync(path.join(bundledPluginDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    const result = await bootstrapPlugin({
      dshHome,
      bundledPluginDir,
      profile: 'web'
    });

    assert.equal(result.success, false);
    assert.equal(result.stage, 'PREPARATION');
    assert.match(result.error, /cliPath was not provided/i);
  } finally {
    removeTempDir(tempDir);
  }
});

test('isVersionGte and parseSemver compare versions accurately', () => {
  const { parseSemver, isVersionGte } = require('./plugin-bootstrap');
  assert.deepEqual(parseSemver('0.1.0-rc.6'), { major: 0, minor: 1, patch: 0, prerelease: 'rc.6' });
  assert.deepEqual(parseSemver('v1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: null });
  assert.equal(isVersionGte('0.1.0-rc.6', '0.1.0-rc.6'), true);
  assert.equal(isVersionGte('0.1.0-rc.7', '0.1.0-rc.6'), true);
  assert.equal(isVersionGte('0.1.0', '0.1.0-rc.6'), true);
  assert.equal(isVersionGte('0.1.1', '0.1.0'), true);
  assert.equal(isVersionGte('0.0.9', '0.1.0-rc.6'), false);
  assert.equal(isVersionGte('0.1.0-rc.5', '0.1.0-rc.6'), false);
});

test('bootstrapPlugin rejects installation when DSH CLI version is lower than minimumDshVersion', async () => {
  const tempDir = createTempDir();
  try {
    const dshHome = path.join(tempDir, 'dsh');
    const bundledPluginDir = path.join(tempDir, 'bundled');
    const tgzPath = path.join(bundledPluginDir, 'dsh-plugin-session-delete-0.1.0.tgz');
    const sha256 = createDummyTgz(tgzPath, 'dummy-content');

    const manifest = {
      schemaVersion: 1,
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.0',
      file: 'dsh-plugin-session-delete-0.1.0.tgz',
      sha256,
      minimumDshVersion: '0.1.0-rc.6',
      managedBy: 'deepseek-harness-desktop'
    };
    fs.writeFileSync(path.join(bundledPluginDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    // Create a mock CLI package with version 0.0.5 (< 0.1.0-rc.6)
    const mockCliDir = path.join(tempDir, 'mock-dsh', 'lib');
    fs.mkdirSync(mockCliDir, { recursive: true });
    const mockCliPath = path.join(mockCliDir, 'bin.js');
    fs.writeFileSync(mockCliPath, '', 'utf8');
    fs.writeFileSync(path.join(tempDir, 'mock-dsh', 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.0.5'
    }), 'utf8');

    const result = await bootstrapPlugin({
      dshHome,
      bundledPluginDir,
      profile: 'web',
      cliPath: mockCliPath
    });

    assert.equal(result.success, false);
    assert.equal(result.stage, 'VERSION_CHECK');
    assert.match(result.error, /does not meet minimum required version/i);
  } finally {
    removeTempDir(tempDir);
  }
});

test('verifyPostInstall validates valid install and catches all discrepancy modes', () => {
  const { verifyPostInstall } = require('./plugin-bootstrap');
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const nodeModulesDir = path.join(profileDir, 'node_modules', 'dsh-plugin-session-delete');
    const libDir = path.join(nodeModulesDir, 'lib');
    fs.mkdirSync(libDir, { recursive: true });

    const stableTgz = path.join(dshHome, 'desktop-managed', 'plugins', 'session-delete', 'dsh-plugin-session-delete-0.1.1-123456789abc.tgz');
    fs.mkdirSync(path.dirname(stableTgz), { recursive: true });
    fs.writeFileSync(stableTgz, 'tgz-bytes', 'utf8');

    // Create installed files
    fs.writeFileSync(path.join(libDir, 'index.js'), 'export default "index";', 'utf8');
    fs.writeFileSync(path.join(libDir, 'client.js'), 'window.factory = true;', 'utf8');
    fs.writeFileSync(path.join(libDir, 'invariant.js'), 'export function invariant() {}', 'utf8');
    fs.writeFileSync(path.join(nodeModulesDir, 'package.json'), JSON.stringify({
      name: 'dsh-plugin-session-delete',
      version: '0.1.1'
    }), 'utf8');

    const manifest = {
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.1',
      file: 'dsh-plugin-session-delete-0.1.1-123456789abc.tgz',
      sha256: computeSha256(stableTgz),
      files: {
        'lib/index.js': computeSha256(path.join(libDir, 'index.js')),
        'lib/client.js': computeSha256(path.join(libDir, 'client.js')),
        'lib/invariant.js': computeSha256(path.join(libDir, 'invariant.js'))
      }
    };

    // Valid profile package.json
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `file:${stableTgz}`
      },
      dsh: {
        profile: {
          bundles: ['dsh-plugin-session-delete']
        }
      }
    }), 'utf8');

    // Case 1: Valid install passes verification
    const res1 = verifyPostInstall(dshHome, 'web', manifest, stableTgz);
    assert.equal(res1.verified, true);

    // Case 2: Stale client.js hash fails verification
    fs.writeFileSync(path.join(libDir, 'client.js'), 'stale old client code', 'utf8');
    const res2 = verifyPostInstall(dshHome, 'web', manifest, stableTgz);
    assert.equal(res2.verified, false);
    assert.match(res2.error, /Hash mismatch for installed file "lib\/client\.js"/);

    // Restore client.js
    fs.writeFileSync(path.join(libDir, 'client.js'), 'window.factory = true;', 'utf8');

    // Case 3: Duplicate bundle entry fails verification
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `file:${stableTgz}`
      },
      dsh: {
        profile: {
          bundles: ['dsh-plugin-session-delete', 'dsh-plugin-session-delete']
        }
      }
    }), 'utf8');
    const res3 = verifyPostInstall(dshHome, 'web', manifest, stableTgz);
    assert.equal(res3.verified, false);
    assert.match(res3.error, /appears 2 times in dsh\.profile\.bundles/);
  } finally {
    removeTempDir(tempDir);
  }
});

test('same version different hash triggers UPGRADE action and changes content-addressed tgz name', () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const managedDir = path.join(dshHome, 'desktop-managed', 'plugins', 'session-delete');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(managedDir, { recursive: true });

    const oldTgz = path.join(managedDir, 'dsh-plugin-session-delete-0.1.1-111111111111.tgz');
    const oldHash = createDummyTgz(oldTgz, 'old-build-content');
    const oldManifest = { packageName: 'dsh-plugin-session-delete', version: '0.1.1', sha256: oldHash };
    writeManagedRecord(managedDir, oldManifest, 'web');

    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `file:${oldTgz}`
      }
    }), 'utf8');

    const nodeModuleDir = path.join(profileDir, 'node_modules', 'dsh-plugin-session-delete');
    fs.mkdirSync(nodeModuleDir, { recursive: true });
    fs.writeFileSync(path.join(nodeModuleDir, 'package.json'), JSON.stringify({
      name: 'dsh-plugin-session-delete',
      version: '0.1.1'
    }), 'utf8');

    const state = inspectProfilePluginState(dshHome, 'web', 'dsh-plugin-session-delete');
    assert.equal(state.isInstalled, true);
    assert.equal(state.isManaged, true);

    // New build with same version (0.1.1) but different hash
    const newManifest = {
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.1',
      file: 'dsh-plugin-session-delete-0.1.1-222222222222.tgz',
      sha256: '2222222222222222222222222222222222222222222222222222222222222222'
    };

    const evaluation = evaluatePluginAction(state, newManifest);
    assert.equal(evaluation.action, PluginAction.UPGRADE);
    assert.match(evaluation.reason, /version or hash changed/i);
  } finally {
    removeTempDir(tempDir);
  }
});

test('failure protection: command execution failure preserves old dependency, node_modules, and managed.json', async () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const managedDir = path.join(dshHome, 'desktop-managed', 'plugins', 'session-delete');
    const bundledDir = path.join(tempDir, 'bundled');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(managedDir, { recursive: true });
    fs.mkdirSync(bundledDir, { recursive: true });

    // Initial installed version 0.1.0
    const oldTgz = path.join(managedDir, 'dsh-plugin-session-delete-0.1.0-aaaaaaaaaaaa.tgz');
    const oldHash = createDummyTgz(oldTgz, 'v0.1.0-content');
    const oldRecord = {
      schemaVersion: 1,
      managedBy: 'deepseek-harness-desktop',
      packageName: 'dsh-plugin-session-delete',
      installedVersion: '0.1.0',
      packageSha256: oldHash,
      profile: 'web'
    };
    writeManagedRecord(managedDir, { packageName: 'dsh-plugin-session-delete', version: '0.1.0', sha256: oldHash }, 'web');

    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `file:${oldTgz}`
      }
    }), 'utf8');

    const nodeModuleDir = path.join(profileDir, 'node_modules', 'dsh-plugin-session-delete', 'lib');
    fs.mkdirSync(nodeModuleDir, { recursive: true });
    fs.writeFileSync(path.join(nodeModuleDir, '..', 'package.json'), JSON.stringify({
      name: 'dsh-plugin-session-delete',
      version: '0.1.0'
    }), 'utf8');
    fs.writeFileSync(path.join(nodeModuleDir, 'client.js'), 'old-client-js-content', 'utf8');

    // Bundled new version 0.1.1
    const newTgz = path.join(bundledDir, 'dsh-plugin-session-delete-0.1.1-bbbbbbbbbbbb.tgz');
    const newHash = createDummyTgz(newTgz, 'v0.1.1-content');
    const newManifest = {
      schemaVersion: 1,
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.1',
      file: 'dsh-plugin-session-delete-0.1.1-bbbbbbbbbbbb.tgz',
      sha256: newHash,
      minimumDshVersion: '0.1.0-rc.6',
      managedBy: 'deepseek-harness-desktop'
    };
    fs.writeFileSync(path.join(bundledDir, 'manifest.json'), JSON.stringify(newManifest, null, 2), 'utf8');

    // Create a mock CLI that fails with exit code 1
    const mockCliDir = path.join(tempDir, 'mock-cli');
    fs.mkdirSync(mockCliDir, { recursive: true });
    const mockCliPath = path.join(mockCliDir, 'bin.js');
    fs.writeFileSync(mockCliPath, 'process.exit(1);', 'utf8');
    fs.writeFileSync(path.join(mockCliDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.1.0-rc.6'
    }), 'utf8');

    const result = await bootstrapPlugin({
      dshHome,
      bundledPluginDir: bundledDir,
      profile: 'web',
      cliPath: mockCliPath
    });

    assert.equal(result.success, false);
    assert.equal(result.stage, 'EXECUTION');
    assert.equal(result.exitCode, 1);

    // Verify old state is completely intact
    const currentPkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
    assert.equal(currentPkg.dependencies['dsh-plugin-session-delete'], `file:${oldTgz}`);
    assert.equal(fs.readFileSync(path.join(nodeModuleDir, 'client.js'), 'utf8'), 'old-client-js-content');
    const currentRecord = readManagedRecord(managedDir);
    assert.equal(currentRecord.installedVersion, '0.1.0');
    assert.equal(currentRecord.packageSha256, oldHash);
  } finally {
    removeTempDir(tempDir);
  }
});

test('post-install verification failure: detects stale client.js, triggers rollback, and does not update managed record', async () => {
  const tempDir = createTempDir();
  try {
    const dshHome = tempDir;
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const managedDir = path.join(dshHome, 'desktop-managed', 'plugins', 'session-delete');
    const bundledDir = path.join(tempDir, 'bundled');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(managedDir, { recursive: true });
    fs.mkdirSync(bundledDir, { recursive: true });

    // Initial installed version 0.1.0
    const oldTgz = path.join(managedDir, 'dsh-plugin-session-delete-0.1.0-111111111111.tgz');
    const oldHash = createDummyTgz(oldTgz, 'v0.1.0-content');
    writeManagedRecord(managedDir, { packageName: 'dsh-plugin-session-delete', version: '0.1.0', sha256: oldHash }, 'web');

    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-session-delete': `file:${oldTgz}`
      },
      dsh: {
        profile: {
          bundles: ['dsh-plugin-session-delete']
        }
      }
    }), 'utf8');

    const nodeModuleDir = path.join(profileDir, 'node_modules', 'dsh-plugin-session-delete', 'lib');
    fs.mkdirSync(nodeModuleDir, { recursive: true });
    fs.writeFileSync(path.join(nodeModuleDir, '..', 'package.json'), JSON.stringify({
      name: 'dsh-plugin-session-delete',
      version: '0.1.0'
    }), 'utf8');
    fs.writeFileSync(path.join(nodeModuleDir, 'index.js'), 'old-index', 'utf8');
    fs.writeFileSync(path.join(nodeModuleDir, 'client.js'), 'old-client', 'utf8');
    fs.writeFileSync(path.join(nodeModuleDir, 'invariant.js'), 'old-invariant', 'utf8');

    // Bundled new version 0.1.1 with specific files requirement
    const newTgz = path.join(bundledDir, 'dsh-plugin-session-delete-0.1.1-222222222222.tgz');
    const newHash = createDummyTgz(newTgz, 'v0.1.1-content');
    const newManifest = {
      schemaVersion: 1,
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.1',
      file: 'dsh-plugin-session-delete-0.1.1-222222222222.tgz',
      sha256: newHash,
      files: {
        'lib/index.js': crypto.createHash('sha256').update('new-index').digest('hex'),
        'lib/client.js': crypto.createHash('sha256').update('new-client').digest('hex'),
        'lib/invariant.js': crypto.createHash('sha256').update('new-invariant').digest('hex')
      },
      minimumDshVersion: '0.1.0-rc.6',
      managedBy: 'deepseek-harness-desktop'
    };
    fs.writeFileSync(path.join(bundledDir, 'manifest.json'), JSON.stringify(newManifest, null, 2), 'utf8');

    // Create a mock CLI that updates package.json dependencies, but writes stale client.js into node_modules (simulating false success)
    const mockCliDir = path.join(tempDir, 'mock-cli');
    fs.mkdirSync(mockCliDir, { recursive: true });
    const mockCliPath = path.join(mockCliDir, 'bin.js');

    // Mock CLI script that simulates installation/rollback commands
    fs.writeFileSync(mockCliPath, `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(2);
      const profile = args[args.indexOf('--profile') + 1] || 'web';
      const targetTgz = args[args.indexOf('add') + 1];
      const profileDir = path.join(process.env.DSH_HOME, 'profiles', profile);
      const pkgPath = path.join(profileDir, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      pkg.dependencies['dsh-plugin-session-delete'] = 'file:' + targetTgz;
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');

      const nodeModules = path.join(profileDir, 'node_modules', 'dsh-plugin-session-delete', 'lib');
      fs.mkdirSync(nodeModules, { recursive: true });
      if (targetTgz.includes('0.1.1')) {
        // Stale client.js simulating pnpm cache bug
        fs.writeFileSync(path.join(nodeModules, '..', 'package.json'), JSON.stringify({ name: 'dsh-plugin-session-delete', version: '0.1.1' }), 'utf8');
        fs.writeFileSync(path.join(nodeModules, 'index.js'), 'new-index', 'utf8');
        fs.writeFileSync(path.join(nodeModules, 'client.js'), 'STALE_OLD_CLIENT_CODE', 'utf8');
        fs.writeFileSync(path.join(nodeModules, 'invariant.js'), 'new-invariant', 'utf8');
      } else {
        // Rollback to 0.1.0
        fs.writeFileSync(path.join(nodeModules, '..', 'package.json'), JSON.stringify({ name: 'dsh-plugin-session-delete', version: '0.1.0' }), 'utf8');
        fs.writeFileSync(path.join(nodeModules, 'index.js'), 'old-index', 'utf8');
        fs.writeFileSync(path.join(nodeModules, 'client.js'), 'old-client', 'utf8');
        fs.writeFileSync(path.join(nodeModules, 'invariant.js'), 'old-invariant', 'utf8');
      }
      process.exit(0);
    `, 'utf8');

    fs.writeFileSync(path.join(mockCliDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.1.0-rc.6'
    }), 'utf8');

    const result = await bootstrapPlugin({
      dshHome,
      bundledPluginDir: bundledDir,
      profile: 'web',
      cliPath: mockCliPath
    });

    assert.equal(result.success, false);
    assert.equal(result.stage, 'POST_INSTALL_VERIFICATION');
    assert.equal(result.rolledBack, true);
    assert.match(result.error, /Post-install authenticity verification failed/);

    // Verify managed.json was NOT overwritten with 0.1.1
    const recordAfter = readManagedRecord(managedDir);
    assert.equal(recordAfter.installedVersion, '0.1.0');
    assert.equal(recordAfter.packageSha256, oldHash);

    // Verify rollback restored dependency to oldTgz
    const finalPkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
    assert.equal(finalPkg.dependencies['dsh-plugin-session-delete'], `file:${oldTgz}`);
  } finally {
    removeTempDir(tempDir);
  }
});
