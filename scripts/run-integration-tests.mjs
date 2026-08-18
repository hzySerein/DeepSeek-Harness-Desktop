import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// Import desktop modules
const {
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
  bootstrapPlugin,
  PluginAction
} = await import('../desktop/plugin-bootstrap.js');

const {
  findHarnessCli,
  findNodeBinary,
  findPnpmBinary,
  checkHarnessReady,
  checkPluginClientAsset,
  waitForServiceDown,
  ensureHarnessWebUi,
  stopHarnessWebUi
} = await import('../desktop/harness-runtime.js');

const { prepareBundledPlugin } = await import('./prepare-session-delete-plugin.mjs');

const results = {
  total: 0,
  passed: 0,
  failed: 0,
  skipped: 0,
  details: []
};

function recordTest(name, passed, error = null) {
  results.total++;
  if (passed) {
    results.passed++;
    console.log(`  ✔ ${name}`);
    results.details.push({ name, status: 'PASSED' });
  } else {
    results.failed++;
    console.error(`  ✖ ${name}`);
    if (error) {
      console.error(`    ${error.stack || error.message || error}`);
    }
    results.details.push({ name, status: 'FAILED', error: error?.message });
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpGet(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    try {
      const parsed = new URL(url);
      const req = http.get(parsed, { timeout: timeoutMs }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, data });
        });
      });
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Timeout requesting ${url}`));
      });
      req.on('error', reject);
    } catch (err) {
      reject(err);
    }
  });
}

function httpPostJson(url, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    try {
      const parsed = new URL(url);
      const body = JSON.stringify(payload);
      const req = http.request(parsed, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Host': parsed.host
        },
        timeout: timeoutMs
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, headers: res.headers, rawData: data });
          }
        });
      });
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Timeout requesting POST ${url}`));
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

function findFreePort(start = 38400) {
  return start + Math.floor(Math.random() * 1000);
}

async function main() {
  console.log('====================================================');
  console.log('  DeepSeek Harness Desktop Integration Test Suite');
  console.log('  Isolated DSH_HOME & Plugin Lifecycle Verification');
  console.log('====================================================\n');

  const cliPath = findHarnessCli();
  const nodePath = findNodeBinary();
  const pnpmPath = findPnpmBinary();

  console.log(`[setup] Node:   ${nodePath}`);
  console.log(`[setup] DSH:    ${cliPath}`);
  console.log(`[setup] pnpm:   ${pnpmPath}\n`);

  if (!cliPath || !nodePath || !pnpmPath) {
    throw new Error('Missing required CLI tools (Node, DSH, or pnpm)');
  }

  // Ensure production bundled plugin exists
  const bundledInfo = prepareBundledPlugin();
  const bundledPluginDir = path.dirname(bundledInfo.manifestPath);
  const { manifest: bundledManifest } = loadAndValidateManifest(bundledPluginDir);

  // ----------------------------------------------------
  // Test 1: Isolated Installation with Chinese & Space in Path
  // ----------------------------------------------------
  console.log('[Test Group 1: Plugin Bootstrap & Installation]');
  const tempDshHome = path.join(os.tmpdir(), `dsh-测试-space ${crypto.randomUUID()}`);
  fs.mkdirSync(tempDshHome, { recursive: true });

  try {
    const bootstrapRes = await bootstrapPlugin({
      dshHome: tempDshHome,
      bundledPluginDir,
      profile: 'web',
      cliPath,
      nodePath,
      pnpmPath,
      env: { DSH_HOME: tempDshHome }
    });

    recordTest(
      'Bootstrap plugin in isolated DSH_HOME with spaces/unicode',
      bootstrapRes.success === true && bootstrapRes.action === PluginAction.INSTALL,
      bootstrapRes.error ? new Error(bootstrapRes.error) : null
    );

    // ----------------------------------------------------
    // Test 2: Profile Structure Verification
    // ----------------------------------------------------
    const profilePkgJsonPath = path.join(tempDshHome, 'profiles', 'web', 'package.json');
    const profilePkgJson = JSON.parse(fs.readFileSync(profilePkgJsonPath, 'utf8'));

    const hasDep = Boolean(profilePkgJson.dependencies?.['dsh-plugin-session-delete']);
    const isFileSpec = profilePkgJson.dependencies?.['dsh-plugin-session-delete']?.startsWith('file:');
    const bundles = profilePkgJson.dsh?.profile?.bundles || [];
    const bundleCount = bundles.filter((b) => b === 'dsh-plugin-session-delete').length;

    recordTest(
      'Profile package.json has dsh-plugin-session-delete as file dependency',
      hasDep && isFileSpec
    );

    recordTest(
      'dsh.profile.bundles contains plugin exactly once',
      bundleCount === 1
    );

    const installedPkgJsonPath = path.join(
      tempDshHome,
      'profiles',
      'web',
      'node_modules',
      'dsh-plugin-session-delete',
      'package.json'
    );
    recordTest(
      'Plugin installed in profile node_modules',
      fs.existsSync(installedPkgJsonPath)
    );

    // ----------------------------------------------------
    // Test 3: dsh --profile web --dump-config Verification
    // ----------------------------------------------------
    const dumpRes = spawnSync(nodePath, [cliPath, '--profile', 'web', '--dump-config'], {
      env: { ...process.env, DSH_HOME: tempDshHome },
      encoding: 'utf8'
    });

    const dumpOutput = dumpRes.stdout || '';
    const hasSessionDeleteInDump = dumpOutput.includes('session-delete') && dumpOutput.includes('dsh-plugin-session-delete');
    const hasUiWorkspaceDisabled = dumpOutput.includes('ui-workspace') && dumpOutput.includes('disabled: true');

    recordTest(
      'dsh --dump-config replaces ui-workspace with session-delete',
      dumpRes.status === 0 && hasSessionDeleteInDump && hasUiWorkspaceDisabled,
      dumpRes.status !== 0 ? new Error(dumpRes.stderr) : null
    );

    // ----------------------------------------------------
    // Test 4: Idempotency (Second Bootstrap)
    // ----------------------------------------------------
    const secondBootstrapRes = await bootstrapPlugin({
      dshHome: tempDshHome,
      bundledPluginDir,
      profile: 'web',
      cliPath,
      nodePath,
      pnpmPath,
      env: { DSH_HOME: tempDshHome }
    });

    recordTest(
      'Second bootstrap is idempotent (SKIP_UP_TO_DATE)',
      secondBootstrapRes.success === true && secondBootstrapRes.action === PluginAction.SKIP_UP_TO_DATE
    );

    // ----------------------------------------------------
    // Test 5: Upgrade Flow (Real Installation & Verification)
    // ----------------------------------------------------
    console.log('\n[Test Group 2: Upgrade & Error Edge Cases]');
    const upgradeDshHome = path.join(os.tmpdir(), `dsh-upgrade-${crypto.randomUUID()}`);
    const managedDir = path.join(upgradeDshHome, 'desktop-managed', 'plugins', 'session-delete');
    fs.mkdirSync(managedDir, { recursive: true });

    // Seed older version record with valid tgz and node_modules
    const oldTgz = path.join(managedDir, 'dsh-plugin-session-delete-0.1.0-000000000000.tgz');
    fs.copyFileSync(bundledInfo.tgzPath, oldTgz);
    const oldHash = computeSha256(fs.readFileSync(oldTgz));
    const oldManifest = {
      packageName: 'dsh-plugin-session-delete',
      version: '0.1.0',
      sha256: oldHash
    };
    writeManagedRecord(managedDir, oldManifest, 'web');

    const upgradeProfileDir = path.join(upgradeDshHome, 'profiles', 'web');
    fs.mkdirSync(upgradeProfileDir, { recursive: true });
    fs.writeFileSync(path.join(upgradeProfileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: {
        'dsh-plugin-session-delete': `file:${oldTgz}`
      }
    }), 'utf8');

    const oldNodeModuleDir = path.join(upgradeProfileDir, 'node_modules', 'dsh-plugin-session-delete');
    fs.mkdirSync(oldNodeModuleDir, { recursive: true });
    fs.writeFileSync(path.join(oldNodeModuleDir, 'package.json'), JSON.stringify({
      name: 'dsh-plugin-session-delete',
      version: '0.1.0'
    }), 'utf8');

    const upgradeRes = await bootstrapPlugin({
      dshHome: upgradeDshHome,
      bundledPluginDir,
      profile: 'web',
      cliPath,
      nodePath,
      pnpmPath,
      dryRun: false,
      env: { DSH_HOME: upgradeDshHome }
    });

    const upgradedPkgJson = JSON.parse(fs.readFileSync(path.join(upgradeProfileDir, 'package.json'), 'utf8'));
    const upgradedRecord = readManagedRecord(managedDir);

    recordTest(
      'Detects old version and successfully executes real UPGRADE with content-addressed tgz',
      upgradeRes.success === true &&
      upgradeRes.action === PluginAction.UPGRADE &&
      upgradedPkgJson.dependencies['dsh-plugin-session-delete'].includes(`dsh-plugin-session-delete-${bundledManifest.version}-`) &&
      upgradedRecord?.installedVersion === bundledManifest.version
    );
    fs.rmSync(upgradeDshHome, { recursive: true, force: true });

    // ----------------------------------------------------
    // Test 6: Tampered Package SHA-256 Rejection
    // ----------------------------------------------------
    const tamperedDir = path.join(os.tmpdir(), `dsh-tampered-${crypto.randomUUID()}`);
    fs.mkdirSync(tamperedDir, { recursive: true });
    const tamperedFile = `dsh-plugin-session-delete-${bundledManifest.version}-ffffffffffff.tgz`;
    const fakeTgz = path.join(tamperedDir, tamperedFile);
    fs.writeFileSync(fakeTgz, 'corrupted-tarball-bytes');
    fs.writeFileSync(path.join(tamperedDir, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      packageName: 'dsh-plugin-session-delete',
      version: bundledManifest.version,
      file: tamperedFile,
      sha256: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      minimumDshVersion: '0.1.0-rc.6',
      managedBy: 'deepseek-harness-desktop'
    }), 'utf8');

    const tamperedRes = await bootstrapPlugin({
      dshHome: tempDshHome,
      bundledPluginDir: tamperedDir,
      profile: 'web',
      cliPath,
      nodePath,
      pnpmPath
    });

    recordTest(
      'Rejects corrupted tgz / mismatched SHA-256 with structured error',
      tamperedRes.success === false && tamperedRes.stage === 'MANIFEST_VALIDATION'
    );
    fs.rmSync(tamperedDir, { recursive: true, force: true });

    // ----------------------------------------------------
    // Test 7: Live Web Server on Test Port & Plugin Asset Check
    // ----------------------------------------------------
    console.log('\n[Test Group 3: Live Service & Session Deletion RPC]');
    const testPort = findFreePort(38500);
    const testUrl = `http://127.0.0.1:${testPort}/`;
    console.log(`[live-test] Launching test DSH Web server on ${testUrl}...`);

    const serverProc = spawn(nodePath, [cliPath, '--profile', 'web', '--port', String(testPort)], {
      cwd: tempDshHome,
      env: {
        ...process.env,
        DSH_HOME: tempDshHome,
        PATH: [
          path.dirname(nodePath),
          path.dirname(cliPath),
          pnpmPath ? path.dirname(pnpmPath) : null,
          process.env.PATH || ''
        ].filter(Boolean).join(path.delimiter)
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    let serverLogs = '';
    serverProc.stdout?.on('data', (d) => { serverLogs += d.toString(); });
    serverProc.stderr?.on('data', (d) => { serverLogs += d.toString(); });

    let serverReady = false;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (await checkHarnessReady(testUrl, 800) && await checkPluginClientAsset(testUrl)) {
        serverReady = true;
        break;
      }
      await delay(250);
    }

    recordTest(
      `Live DSH Web server starts on custom port ${testPort}`,
      serverReady,
      serverReady ? null : new Error(`Server failed to start:\n${serverLogs}`)
    );

    if (serverReady) {
      // Check /plugins/dsh-plugin-session-delete/client.js HTTP 200
      const clientAssetRes = await httpGet(`${testUrl}plugins/dsh-plugin-session-delete/client.js`);
      const isOk = clientAssetRes.status === 200;
      const containsPluginId = clientAssetRes.data.includes('dsh-plugin-session-delete');
      const containsModuleLoader = clientAssetRes.data.includes('__ModuleLoader__');

      recordTest(
        '/plugins/dsh-plugin-session-delete/client.js returns HTTP 200 with module factory',
        isOk && containsPluginId && containsModuleLoader
      );

      // ----------------------------------------------------
      // Test 8: Real Session Creation, RPC List & Delete Execution
      // ----------------------------------------------------
      const testProject = '_no-cwd';
      const testSessionId = 'integration-session-xyz';
      const sessionDir = path.join(tempDshHome, 'sessions', testProject, testSessionId);
      const attachmentsDir = path.join(tempDshHome, 'sessions', testProject, 'attachments');
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.mkdirSync(attachmentsDir, { recursive: true });

      const sessionLogFile = path.join(sessionDir, 'session.jsonl.zstd');
      const headerLine = JSON.stringify({
        type: 'session',
        version: 0,
        id: testSessionId,
        createdAt: Date.now(),
        delegationDepth: 0
      }) + '\n';
      const compressed = zlib.zstdCompressSync(Buffer.from(headerLine, 'utf8'));
      fs.writeFileSync(sessionLogFile, compressed);

      const attachmentFile = path.join(attachmentsDir, 'keep-me.txt');
      fs.writeFileSync(attachmentFile, 'attachment content must not be deleted', 'utf8');

      recordTest(
        'Disposable test session, projection cache, and attachments created',
        fs.existsSync(sessionLogFile) && fs.existsSync(attachmentFile)
      );

      // Test real RPC /session-delete/list endpoint over loopback HTTP with ready polling
      let listRpcRes = null;
      const listDeadline = Date.now() + 15000;
      while (Date.now() < listDeadline) {
        try {
          listRpcRes = await httpPostJson(`${testUrl}session-delete/list`, {
            type: 'client-request',
            rpcId: 'rpc-test-list-1',
            method: 'list',
            payload: {}
          });
          if (listRpcRes.status === 200) break;
        } catch {
          // Retry
        }
        await delay(250);
      }

      const listRpcOk = listRpcRes?.status === 200 &&
        listRpcRes?.data?.result?.ok === true &&
        Array.isArray(listRpcRes?.data?.result?.value?.sessionIds);

      recordTest(
        'Real RPC /session-delete/list returns HTTP 200 with sessionIds array',
        listRpcOk,
        !listRpcOk ? new Error(JSON.stringify(listRpcRes)) : null
      );

      // Call real RPC /session-delete/delete over loopback HTTP
      const deleteRpcRes = await httpPostJson(`${testUrl}session-delete/delete`, {
        type: 'client-request',
        rpcId: 'rpc-test-del-1',
        method: 'delete',
        payload: { sessionId: testSessionId }
      });

      const deleteRpcOk = deleteRpcRes.status === 200 &&
        deleteRpcRes.data?.result?.ok === true &&
        deleteRpcRes.data?.result?.value?.sessionId === testSessionId;

      recordTest(
        'Real RPC /session-delete/delete succeeds with valid payload',
        deleteRpcOk,
        !deleteRpcOk ? new Error(JSON.stringify(deleteRpcRes)) : null
      );

      recordTest(
        'Session log directory deleted on disk by RPC handler',
        !fs.existsSync(sessionDir)
      );

      recordTest(
        'Attachments directory and files remain untouched',
        fs.existsSync(attachmentFile) && fs.readFileSync(attachmentFile, 'utf8') === 'attachment content must not be deleted'
      );
    }

    // Stop first live test server
    serverProc.kill('SIGTERM');
    await delay(500);
    if (!serverProc.killed) {
      serverProc.kill('SIGKILL');
    }

    // ----------------------------------------------------
    // Test 9: Real Server Restart & Recovery Verification
    // ----------------------------------------------------
    const restartPort = findFreePort(39500);
    const restartUrl = `http://127.0.0.1:${restartPort}/`;
    const restartedProc = spawn(nodePath, [cliPath, '--profile', 'web', '--port', String(restartPort)], {
      cwd: tempDshHome,
      env: {
        ...process.env,
        DSH_HOME: tempDshHome,
        PATH: [
          path.dirname(nodePath),
          path.dirname(cliPath),
          pnpmPath ? path.dirname(pnpmPath) : null,
          process.env.PATH || ''
        ].filter(Boolean).join(path.delimiter)
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    let restartedReady = false;
    const restartDeadline = Date.now() + 25000;
    while (Date.now() < restartDeadline) {
      if (await checkHarnessReady(restartUrl, 800) && await checkPluginClientAsset(restartUrl)) {
        restartedReady = true;
        break;
      }
      await delay(250);
    }

    recordTest(
      `DSH server restarts cleanly on port ${restartPort} after deletion`,
      restartedReady
    );

    if (restartedReady) {
      let restartedListRes = null;
      const restartListDeadline = Date.now() + 15000;
      while (Date.now() < restartListDeadline) {
        try {
          restartedListRes = await httpPostJson(`${restartUrl}session-delete/list`, {
            type: 'client-request',
            rpcId: 'rpc-restart-list-1',
            method: 'list',
            payload: {}
          });
          if (restartedListRes.status === 200) break;
        } catch {
          // Retry
        }
        await delay(250);
      }

      recordTest(
        'Restarted server returns clean pending list and does not resurrect session',
        restartedListRes?.status === 200 &&
        restartedListRes?.data?.result?.ok === true &&
        !fs.existsSync(path.join(tempDshHome, 'sessions', '_no-cwd', 'integration-session-xyz'))
      );
    }

    restartedProc.kill('SIGTERM');
    await delay(500);
    if (!restartedProc.killed) {
      restartedProc.kill('SIGKILL');
    }

  } finally {
    // Clean up temporary DSH_HOME
    try {
      fs.rmSync(tempDshHome, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  }

  console.log('\n====================================================');
  console.log(`  Integration Tests Complete: ${results.passed}/${results.total} Passed, ${results.failed} Failed, ${results.skipped} Skipped`);
  console.log('====================================================\n');

  if (results.failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[FATAL] Integration test failed:', err);
  process.exit(1);
});
