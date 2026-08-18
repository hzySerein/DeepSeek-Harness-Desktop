import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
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
  buildInstallCommand
} = await import('../desktop/plugin-bootstrap.js');

const {
  findHarnessCli,
  findNodeBinary,
  findPnpmBinary,
  checkHarnessReady,
  checkPluginClientAsset
} = await import('../desktop/harness-runtime.js');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpGet(url, timeoutMs = 3000) {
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

async function runMigration() {
  console.log('====================================================');
  console.log('  Real Web Profile Migration (session-delete only)');
  console.log('====================================================\n');

  const dshHome = resolveDshHome();
  const profile = 'web';
  const profileDir = resolveProfileDir(dshHome, profile);
  const cliPath = findHarnessCli();
  const nodePath = findNodeBinary();
  const pnpmPath = findPnpmBinary();

  console.log(`[config] DSH_HOME:    ${dshHome}`);
  console.log(`[config] Profile Dir: ${profileDir}`);
  console.log(`[config] CLI:         ${cliPath}`);
  console.log(`[config] Node:        ${nodePath}`);
  console.log(`[config] pnpm:        ${pnpmPath}\n`);

  if (!cliPath || !nodePath || !pnpmPath) {
    throw new Error('Missing required CLI tools (Node, DSH, or pnpm)');
  }

  // 1. Check if 3080 service is running
  const is3080Running = await checkHarnessReady('http://127.0.0.1:3080/', 1000);
  if (is3080Running) {
    console.error('[ABORT] 检测到 3080 端口已有运行中的外部 DSH 服务。');
    console.error('[ABORT] 为保护外部独立进程，停止迁移，请先停止运行中的 DSH 服务后再执行迁移。');
    process.exit(1);
  }
  console.log('[step 1] ✓ 3080 端口未被占用，无外部冲突进程。');

  // 2. Read existing Profile state before migration
  const pkgJsonPath = path.join(profileDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    throw new Error(`Profile package.json not found at ${pkgJsonPath}`);
  }
  const beforePkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  console.log('\n[step 2] 迁移前 Profile 状态:');
  console.log('  Dependencies:', JSON.stringify(beforePkg.dependencies, null, 2));
  console.log('  Bundles:     ', JSON.stringify(beforePkg.dsh?.profile?.bundles, null, 2));

  // 3. Create timestamped backup directory (only metadata files, NO credentials/sessions)
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(dshHome, 'backups', `profile-web-${timestamp}`);
  fs.mkdirSync(backupDir, { recursive: true });

  const backupFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml'];
  for (const file of backupFiles) {
    const src = path.join(profileDir, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(backupDir, file));
    }
  }
  console.log(`\n[step 3] ✓ 已备份 Profile 配置清单至: ${backupDir}`);

  // Rollback helper
  const rollback = (reason) => {
    console.error(`\n[ROLLBACK] 迁移验证失败: ${reason}`);
    console.error('[ROLLBACK] 正在从备份恢复 Profile 清单...');
    for (const file of backupFiles) {
      const bkp = path.join(backupDir, file);
      const dst = path.join(profileDir, file);
      if (fs.existsSync(bkp)) {
        fs.copyFileSync(bkp, dst);
      }
    }
    // Reinstall dependencies to restore state
    spawnSync(pnpmPath, ['install'], { cwd: profileDir, stdio: 'inherit', shell: true });
    console.error('[ROLLBACK] 恢复完成。');
    process.exit(1);
  };

  // 4. Validate bundled plugin manifest & tgz
  const bundledPluginDir = resolveBundledPluginDir({ appPath: ROOT_DIR });
  const { manifest, tgzPath, tgzSha256 } = loadAndValidateManifest(bundledPluginDir);
  console.log(`\n[step 4] ✓ 验证内置插件包通过: ${manifest.packageName}@${manifest.version} (SHA256: ${tgzSha256})`);

  // 5. Stage & atomic copy tgz to desktop-managed directory
  const managedDir = resolveManagedPluginDir(dshHome, 'session-delete');
  const stableTgzPath = stageAndCopyPluginTgz(tgzPath, managedDir, tgzSha256, manifest.file);
  console.log(`[step 5] ✓ 插件包已安全复制到稳定目录: ${stableTgzPath}`);

  // 6. If an existing junction/link exists in node_modules for session-delete, remove it first
  // to avoid Windows NTFS junction EPERM when pnpm replaces it with the tgz package.
  const oldNodeModulesLink = path.join(profileDir, 'node_modules', 'dsh-plugin-session-delete');
  if (fs.existsSync(oldNodeModulesLink)) {
    console.log(`[step 6] 清理旧的开发软链/Junction: ${oldNodeModulesLink}`);
    fs.rmSync(oldNodeModulesLink, { recursive: true, force: true });
  }

  // 7. Execute official dsh plugin --profile web add
  console.log('\n[step 7] 执行官方插件迁移命令:');
  const installCmd = buildInstallCommand({
    cliPath,
    nodePath,
    profile: 'web',
    stableTgzPath,
    cwd: dshHome,
    env: { DSH_HOME: dshHome }
  });

  console.log(`  > ${installCmd.executable} ${installCmd.args.join(' ')}`);
  const installResult = spawnSync(installCmd.executable, installCmd.args, {
    ...installCmd.spawnOptions,
    stdio: 'pipe',
    encoding: 'utf8'
  });

  if (installResult.status !== 0) {
    console.error('Install command stderr:', installResult.stderr);
    console.error('Install command stdout:', installResult.stdout);
    return rollback(`dsh plugin 命令执行失败（退出码 ${installResult.status}）`);
  }
  console.log('[step 6] ✓ dsh plugin add 执行成功');

  // Record managed.json
  writeManagedRecord(managedDir, manifest, 'web');

  // 7. Verify migrated Profile package.json
  const afterPkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  console.log('\n[step 7] 迁移后 Profile 状态:');
  console.log('  Dependencies:', JSON.stringify(afterPkg.dependencies, null, 2));
  console.log('  Bundles:     ', JSON.stringify(afterPkg.dsh?.profile?.bundles, null, 2));

  const sessionDeleteDep = afterPkg.dependencies?.['dsh-plugin-session-delete'];
  const whaleGirlDep = afterPkg.dependencies?.['whale-girl'];
  const bundles = afterPkg.dsh?.profile?.bundles || [];

  if (!sessionDeleteDep || sessionDeleteDep.startsWith('link:')) {
    return rollback(`dsh-plugin-session-delete 依赖不正确: ${sessionDeleteDep}`);
  }
  if (!whaleGirlDep || !whaleGirlDep.includes('whale-girl')) {
    return rollback(`whale-girl 依赖丢失或被误删: ${whaleGirlDep}`);
  }
  if (!bundles.includes('dsh-plugin-session-delete') || !bundles.includes('whale-girl')) {
    return rollback(`bundles 图层丢失: ${JSON.stringify(bundles)}`);
  }
  const sessionDeleteCount = bundles.filter((b) => b === 'dsh-plugin-session-delete').length;
  const whaleGirlCount = bundles.filter((b) => b === 'whale-girl').length;
  if (sessionDeleteCount !== 1 || whaleGirlCount !== 1) {
    return rollback(`bundles 插件重复或计数不为 1 (session-delete: ${sessionDeleteCount}, whale-girl: ${whaleGirlCount})`);
  }
  console.log('[step 7] ✓ Profile package.json 依赖与 bundles 图层验证通过');

  // 8. Verify dsh --profile web --dump-config
  console.log('\n[step 8] 验证 dsh --profile web --dump-config:');
  const dumpResult = spawnSync(nodePath, [cliPath, '--profile', 'web', '--dump-config'], {
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8'
  });
  if (dumpResult.status !== 0) {
    return rollback(`dsh --dump-config 失败:\n${dumpResult.stderr}`);
  }
  const dumpOutput = dumpResult.stdout || '';
  if (!dumpOutput.includes('dsh-plugin-session-delete') || !dumpOutput.includes('whale-girl')) {
    return rollback(`dsh --dump-config 输出中缺少插件图层配置`);
  }
  console.log('[step 8] ✓ dsh --dump-config 配置合成成功');

  // 9. Launch live DSH Web server and verify HTTP 200 for both plugin clients
  console.log('\n[step 9] 启动 DSH Web 服务验证客户端资源 HTTP 200:');
  const serverProc = spawn(nodePath, [cliPath, 'web', '--port', '3080'], {
    cwd: dshHome,
    env: {
      ...process.env,
      DSH_HOME: dshHome,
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
    if (await checkHarnessReady('http://127.0.0.1:3080/', 800)) {
      serverReady = true;
      break;
    }
    await delay(250);
  }

  if (!serverReady) {
    serverProc.kill('SIGKILL');
    return rollback(`DSH Web 服务拉起超时:\n${serverLogs}`);
  }

  console.log('  ✓ DSH Web 3080 服务就绪');

  // Check session-delete client.js
  const sessionDeleteClientRes = await httpGet('http://127.0.0.1:3080/plugins/dsh-plugin-session-delete/client.js');
  console.log(`  ✓ /plugins/dsh-plugin-session-delete/client.js -> HTTP ${sessionDeleteClientRes.status}`);

  // Check whale-girl client.js
  const whaleGirlClientRes = await httpGet('http://127.0.0.1:3080/plugins/whale-girl/client.js');
  console.log(`  ✓ /plugins/whale-girl/client.js -> HTTP ${whaleGirlClientRes.status}`);

  // Stop server
  serverProc.kill('SIGTERM');
  await delay(600);
  if (!serverProc.killed) {
    serverProc.kill('SIGKILL');
  }

  if (sessionDeleteClientRes.status !== 200 || whaleGirlClientRes.status !== 200) {
    return rollback(`客户端资源探活未全部返回 200 (session-delete: ${sessionDeleteClientRes.status}, whale-girl: ${whaleGirlClientRes.status})`);
  }

  console.log('\n====================================================');
  console.log('  Migration Completed Successfully!');
  console.log('====================================================\n');
}

runMigration().catch((err) => {
  console.error('[FATAL] Migration error:', err);
  process.exit(1);
});
