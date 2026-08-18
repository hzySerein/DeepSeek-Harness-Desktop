'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DEFAULT_PLUGIN_NAME, bootstrapPlugin } = require('./plugin-bootstrap');

const DEFAULT_HARNESS_URL = 'http://127.0.0.1:3080/';
const READY_MARKERS = ['window.__DSH_BOOT__', '<title>DeepSeek Harness</title>'];

function firstExisting(candidates) {
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

function findOnPath(filename, env = process.env) {
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
  if (!pathValue) return null;

  return firstExisting(pathValue
    .split(path.delimiter)
    .filter(Boolean)
    .map((directory) => path.join(directory, filename)));
}

function findHarnessCli(env = process.env, home = os.homedir()) {
  return firstExisting([
    env.DEEPSEEK_HARNESS_CLI,
    path.join(home, '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    path.join(home, '.npm-global', 'bin', 'dsh'),
    path.join(home, '.local', 'bin', 'dsh'),
    env.APPDATA && path.join(env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '/usr/local/bin/dsh',
    '/opt/homebrew/bin/dsh'
  ]);
}

function findNodeBinary(env = process.env, home = os.homedir()) {
  return firstExisting([
    env.DEEPSEEK_NODE_PATH,
    env.NODE_BINARY,
    findOnPath(process.platform === 'win32' ? 'node.exe' : 'node', env),
    '/usr/local/bin/node',
    '/opt/homebrew/bin/node',
    path.join(home, '.nvm', 'current', 'bin', 'node'),
    process.platform === 'win32' && path.join(process.env.ProgramFiles || '', 'nodejs', 'node.exe')
  ]);
}

function findPnpmBinary(env = process.env, home = os.homedir()) {
  const isWin = process.platform === 'win32';
  return firstExisting([
    env.DEEPSEEK_PNPM_PATH,
    env.PNPM_BINARY,
    findOnPath(isWin ? 'pnpm.cmd' : 'pnpm', env),
    isWin && findOnPath('pnpm.exe', env),
    isWin && findOnPath('pnpm', env),
    env.APPDATA && path.join(env.APPDATA, 'npm', 'pnpm.cmd'),
    path.join(home, 'AppData', 'Local', 'pnpm', 'pnpm.cmd'),
    path.join(home, 'AppData', 'Local', 'pnpm', 'pnpm.exe'),
    path.join(home, '.local', 'share', 'pnpm', 'pnpm'),
    path.join(home, '.npm-global', 'bin', 'pnpm.cmd'),
    path.join(home, '.npm-global', 'bin', 'pnpm'),
    '/usr/local/bin/pnpm',
    '/opt/homebrew/bin/pnpm'
  ]);
}

function checkHarnessReady(url = DEFAULT_HARNESS_URL, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      resolve(ready);
    };

    try {
      const parsed = new URL(url);
      const transport = parsed.protocol === 'https:' ? https : http;
      const request = transport.get(parsed, { timeout: timeoutMs }, (response) => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 400) {
          response.resume();
          finish(false);
          return;
        }

        response.setEncoding('utf8');
        let body = '';
        response.on('data', (chunk) => {
          if (body.length < 64 * 1024) body += chunk;
        });
        response.on('end', () => finish(READY_MARKERS.some((marker) => body.includes(marker))));
      });

      request.on('timeout', () => {
        request.destroy();
        finish(false);
      });
      request.on('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

function checkPluginClientAsset(url = DEFAULT_HARNESS_URL, pluginName = DEFAULT_PLUGIN_NAME, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (available) => {
      if (settled) return;
      settled = true;
      resolve(available);
    };

    try {
      const assetUrl = new URL(`/plugins/${pluginName}/client.js`, url);
      const transport = assetUrl.protocol === 'https:' ? https : http;
      const request = transport.get(assetUrl, { timeout: timeoutMs }, (response) => {
        const isOk = Boolean(response.statusCode && response.statusCode >= 200 && response.statusCode < 300);
        response.resume();
        finish(isOk);
      });

      request.on('timeout', () => {
        request.destroy();
        finish(false);
      });
      request.on('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServiceDown(url = DEFAULT_HARNESS_URL, checkReady = checkHarnessReady, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const isReady = await checkReady(url, 400);
    if (!isReady) return true;
    await delay(150);
  }
  return false;
}

async function ensureHarnessWebUi(options = {}) {
  const url = options.url || DEFAULT_HARNESS_URL;
  const checkReady = options.checkHarnessReady || checkHarnessReady;
  const checkAsset = options.checkPluginClientAsset || checkPluginClientAsset;
  const waitDown = options.waitForServiceDown || waitForServiceDown;
  const log = options.onLog || ((msg) => console.log(msg));

  const isServiceRunning = await checkReady(url);

  if (isServiceRunning) {
    const isPluginActive = await checkAsset(url);
    if (isPluginActive) {
      log('[plugin-bootstrap] 3080 服务正在运行，且会话删除插件客户端资源已就绪，直接复用。');
      return {
        url,
        child: options.currentRuntime?.child || null,
        reused: true,
        pluginActive: true,
        cliPath: null,
        nodePath: null
      };
    }

    // 3080 is running, but plugin client asset is NOT active
    const isOwnedChild = Boolean(
      options.currentRuntime?.child &&
      !options.currentRuntime.child.killed &&
      options.currentRuntime.child.exitCode === null
    );

    if (isOwnedChild) {
      log('[plugin-bootstrap] 检测到 Desktop 自有子进程需要更新/装载插件，正在停止子进程...');
      stopHarnessWebUi(options.currentRuntime);
      const isDown = await waitDown(url, checkReady);
      if (!isDown) {
        log('[plugin-bootstrap] 等待子进程端口释放超时，继续尝试启动流程。');
      }
      // Proceed to the bootstrap and spawn flow below
    } else {
      // Unknown or user-started external service
      log('[plugin-bootstrap] 检测到外部正在运行的 DSH 服务（非 Desktop 管理子进程），但会话删除插件未就绪。');
      log('[plugin-bootstrap] 为保护外部独立进程，Desktop 严禁强制终止外部服务或修改其 Profile。如需启用会话删除功能，请在终端中重启外部 DSH 服务。');
      return {
        url,
        child: null,
        reused: true,
        pluginActive: false,
        notice: 'RESTART_EXTERNAL_SERVICE_FOR_PLUGIN',
        cliPath: null,
        nodePath: null
      };
    }
  }

  // Cold Start flow (No service running, or owned child successfully stopped)
  const findCli = options.findHarnessCli || findHarnessCli;
  const findNode = options.findNodeBinary || findNodeBinary;
  const findPnpm = options.findPnpmBinary || findPnpmBinary;
  const doBootstrap = options.bootstrapPlugin || bootstrapPlugin;
  const spawnProcess = options.spawn || spawn;

  const cliPath = findCli(options.env);
  const nodePath = findNode(options.env);
  if (!cliPath) {
    throw new Error('未找到 dsh。请先运行：npm install -g @deepseek-ai/dsh');
  }
  if (!nodePath) {
    throw new Error('未找到 Node.js。请安装 Node.js，或设置 DEEPSEEK_NODE_PATH。');
  }

  const resolvedCliPath = fs.realpathSync(cliPath);

  // Check pnpm and execute plugin bootstrap before launching dsh web
  const pnpmPath = findPnpm(options.env);
  if (!pnpmPath) {
    log('[plugin-bootstrap] 未检测到 pnpm。会话删除插件引导跳过，会话删除功能暂不可用。如需启用请安装 pnpm：npm install -g pnpm');
  } else {
    try {
      log('[plugin-bootstrap] 正在检查/准备会话删除插件...');
      const bootstrapEnv = {
        ...process.env,
        ...options.env,
        PATH: [
          path.dirname(nodePath),
          path.dirname(cliPath),
          path.dirname(pnpmPath),
          options.env?.PATH || process.env.PATH || ''
        ].filter(Boolean).join(path.delimiter)
      };
      delete bootstrapEnv.NODE_PATH;

      const bootstrapResult = await doBootstrap({
        dshHome: options.dshHome,
        bundledPluginDir: options.bundledPluginDir,
        profile: options.profile || 'web',
        cliPath: resolvedCliPath,
        nodePath,
        pnpmPath,
        cwd: options.cwd || os.homedir(),
        env: bootstrapEnv,
        onLog: (msg) => log(`[plugin-bootstrap] ${msg.trimEnd()}`)
      });

      if (!bootstrapResult.success) {
        log(`[plugin-bootstrap] 插件引导未完成（${bootstrapResult.stage}）: ${bootstrapResult.error || '未知原因'}。保持原 Profile 继续启动。`);
      } else {
        if (bootstrapResult.action === 'SKIP_UP_TO_DATE') {
          log(`[plugin-bootstrap] 插件 ${bootstrapResult.packageName || 'session-delete'} 已是最新状态。`);
        } else if (bootstrapResult.action === 'USER_MANAGED_PRESERVE') {
          log(`[plugin-bootstrap] 检测到用户自定义插件依赖，已保留现有配置。`);
        } else if (bootstrapResult.action === 'INSTALL' || bootstrapResult.action === 'UPGRADE') {
          log(`[plugin-bootstrap] 插件 ${bootstrapResult.packageName || 'session-delete'}@${bootstrapResult.version || ''} 引导完成。`);
        } else if (bootstrapResult.action === 'BROKEN_LINK_MIGRATABLE') {
          log(`[plugin-bootstrap] 检测到外部失效软链，保留现状不强行修改。`);
        }
      }
    } catch (err) {
      log(`[plugin-bootstrap] 插件引导出现异常: ${err.message}。保持原 Profile 继续启动。`);
    }
  }

  // Construct environment: include pnpm, Node and CLI directories in PATH, never set NODE_PATH
  const spawnEnv = {
    ...process.env,
    ...options.env,
    PATH: [
      path.dirname(nodePath),
      path.dirname(cliPath),
      pnpmPath ? path.dirname(pnpmPath) : null,
      process.env.PATH || ''
    ].filter(Boolean).join(path.delimiter)
  };
  delete spawnEnv.NODE_PATH;

  // Start dsh web only (no --patch, no direct plugin imports)
  const child = spawnProcess(nodePath, [resolvedCliPath, 'web'], {
    cwd: options.cwd || os.homedir(),
    env: spawnEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let output = '';
  let exitCode = null;
  let exitedAt = 0;
  let spawnError = null;
  const collect = (chunk) => {
    const message = chunk.toString();
    output = `${output}${message}`.slice(-8000);
    options.onLog?.(message);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  child.once('exit', (code) => {
    exitCode = code;
    exitedAt = Date.now();
  });
  child.once('error', (error) => {
    spawnError = error;
    exitedAt = Date.now();
  });

  const deadline = Date.now() + (options.timeoutMs || 30000);
  while (Date.now() < deadline) {
    if (await checkReady(url)) {
      const pluginActive = await checkAsset(url);
      return { url, child, reused: false, pluginActive, cliPath, nodePath };
    }
    if (spawnError && Date.now() - exitedAt > 250) {
      throw new Error(`无法启动 dsh web：${spawnError.message}`);
    }
    if (exitCode !== null && Date.now() - exitedAt > 1000) {
      throw new Error(`dsh web 启动失败（退出码 ${exitCode}）。\n${output.trim()}`);
    }
    await delay(250);
  }

  child.kill?.('SIGTERM');
  throw new Error(`等待 DeepSeek Harness Web UI 超时。\n${output.trim()}`);
}

function stopHarnessWebUi(runtime) {
  const child = runtime?.child;
  if (!child || child.killed || child.exitCode !== null) return;

  child.kill('SIGTERM');
  const forceKillTimer = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, 4000);
  forceKillTimer.unref();
}

module.exports = {
  DEFAULT_HARNESS_URL,
  checkHarnessReady,
  checkPluginClientAsset,
  waitForServiceDown,
  ensureHarnessWebUi,
  findHarnessCli,
  findNodeBinary,
  findPnpmBinary,
  stopHarnessWebUi
};
