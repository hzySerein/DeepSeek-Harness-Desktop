'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  DEFAULT_HARNESS_URL,
  checkHarnessReady,
  checkPluginClientAsset,
  waitForServiceDown,
  ensureHarnessWebUi,
  findHarnessCli,
  findNodeBinary,
  findPnpmBinary,
  stopHarnessWebUi
} = require('./harness-runtime');

function createMockProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = (signal) => {
    proc.killed = true;
    proc.exitCode = signal === 'SIGKILL' ? 137 : 0;
    proc.emit('exit', proc.exitCode);
  };
  return proc;
}

test('findPnpmBinary resolves explicit env and paths', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pnpm-test-'));
  try {
    const customPath = path.join(tempDir, 'pnpm');
    fs.writeFileSync(customPath, '', 'utf8');

    assert.equal(findPnpmBinary({ DEEPSEEK_PNPM_PATH: customPath }), customPath);
    assert.equal(findPnpmBinary({ PNPM_BINARY: customPath }), customPath);
    assert.equal(findPnpmBinary({ PATH: '' }, '/non-existent-home'), null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Scenario 1: No service running -> cold starts dsh web with plugin bootstrap', async () => {
  const callSequence = [];
  const logs = [];
  const mockProc = createMockProcess();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rt-test-'));
  const fakeCli = path.join(tempDir, 'dsh.js');
  const fakeNode = path.join(tempDir, 'node.exe');
  const fakePnpm = path.join(tempDir, 'pnpm.cmd');
  fs.writeFileSync(fakeCli, '', 'utf8');
  fs.writeFileSync(fakeNode, '', 'utf8');
  fs.writeFileSync(fakePnpm, '', 'utf8');

  let checks = 0;
  const result = await ensureHarnessWebUi({
    findHarnessCli: () => fakeCli,
    findNodeBinary: () => fakeNode,
    findPnpmBinary: () => fakePnpm,
    checkHarnessReady: async () => {
      callSequence.push('checkHarnessReady');
      checks++;
      return checks >= 2;
    },
    bootstrapPlugin: async () => {
      callSequence.push('bootstrapPlugin');
      return {
        success: true,
        action: 'INSTALL',
        packageName: 'dsh-plugin-session-delete',
        version: '0.1.0'
      };
    },
    spawn: (nodeBin, args, opts) => {
      callSequence.push('spawnDshWeb');
      return mockProc;
    },
    onLog: (msg) => logs.push(msg)
  });

  try {
    assert.equal(result.reused, false);
    assert.deepEqual(callSequence, ['checkHarnessReady', 'bootstrapPlugin', 'spawnDshWeb', 'checkHarnessReady']);
    assert.ok(logs.some((l) => l.includes('[plugin-bootstrap]') && l.includes('引导完成')));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Scenario 2: Service running AND plugin client asset active -> reuses directly', async () => {
  let bootstrapCalled = false;
  let spawnCalled = false;
  const logs = [];

  const result = await ensureHarnessWebUi({
    url: 'http://127.0.0.1:3080/',
    checkHarnessReady: async () => true,
    checkPluginClientAsset: async () => true,
    bootstrapPlugin: async () => {
      bootstrapCalled = true;
      return { success: true };
    },
    spawn: () => {
      spawnCalled = true;
      return createMockProcess();
    },
    onLog: (msg) => logs.push(msg)
  });

  assert.equal(result.reused, true);
  assert.equal(result.pluginActive, true);
  assert.equal(result.child, null);
  assert.equal(bootstrapCalled, false);
  assert.equal(spawnCalled, false);
  assert.ok(logs.some((l) => l.includes('[plugin-bootstrap]') && l.includes('直接复用')));
});

test('Scenario 3: Service running but plugin client asset missing + UNKNOWN external process -> preserve without killing', async () => {
  let bootstrapCalled = false;
  let spawnCalled = false;
  const logs = [];

  const result = await ensureHarnessWebUi({
    url: 'http://127.0.0.1:3080/',
    currentRuntime: null, // No owned child process
    checkHarnessReady: async () => true,
    checkPluginClientAsset: async () => false, // Plugin not loaded in running service
    bootstrapPlugin: async () => {
      bootstrapCalled = true;
      return { success: true };
    },
    spawn: () => {
      spawnCalled = true;
      return createMockProcess();
    },
    onLog: (msg) => logs.push(msg)
  });

  assert.equal(result.reused, true);
  assert.equal(result.pluginActive, false);
  assert.equal(result.notice, 'RESTART_EXTERNAL_SERVICE_FOR_PLUGIN');
  assert.equal(bootstrapCalled, false);
  assert.equal(spawnCalled, false);
  assert.ok(logs.some((l) => l.includes('[plugin-bootstrap]') && l.includes('非 Desktop 管理子进程')));
  assert.ok(logs.some((l) => l.includes('[plugin-bootstrap]') && l.includes('严禁强制终止外部服务')));
});

test('Scenario 4: Service running but plugin client asset missing + DESKTOP OWNED child -> stops child, bootstraps plugin, restarts DSH', async () => {
  const callSequence = [];
  const logs = [];
  const ownedChild = createMockProcess();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rt-test-'));
  const fakeCli = path.join(tempDir, 'dsh.js');
  const fakeNode = path.join(tempDir, 'node.exe');
  const fakePnpm = path.join(tempDir, 'pnpm.cmd');
  fs.writeFileSync(fakeCli, '', 'utf8');
  fs.writeFileSync(fakeNode, '', 'utf8');
  fs.writeFileSync(fakePnpm, '', 'utf8');

  let checks = 0;
  const result = await ensureHarnessWebUi({
    currentRuntime: { child: ownedChild },
    findHarnessCli: () => fakeCli,
    findNodeBinary: () => fakeNode,
    findPnpmBinary: () => fakePnpm,
    checkHarnessReady: async () => {
      callSequence.push('checkHarnessReady');
      checks++;
      // 1st: initial check (true)
      // 2nd: post-spawn check (true)
      return true;
    },
    checkPluginClientAsset: async () => {
      callSequence.push('checkPluginClientAsset');
      return false; // Plugin missing
    },
    waitForServiceDown: async () => {
      callSequence.push('waitForServiceDown');
      return true;
    },
    bootstrapPlugin: async () => {
      callSequence.push('bootstrapPlugin');
      return {
        success: true,
        action: 'UPGRADE',
        packageName: 'dsh-plugin-session-delete',
        version: '0.1.0'
      };
    },
    spawn: (nodeBin, args, opts) => {
      callSequence.push('spawnDshWeb');
      return createMockProcess();
    },
    onLog: (msg) => logs.push(msg)
  });

  try {
    assert.equal(ownedChild.killed, true);
    assert.equal(result.reused, false);
    assert.deepEqual(callSequence, [
      'checkHarnessReady',
      'checkPluginClientAsset',
      'waitForServiceDown',
      'bootstrapPlugin',
      'spawnDshWeb',
      'checkHarnessReady',
      'checkPluginClientAsset'
    ]);
    assert.ok(logs.some((l) => l.includes('[plugin-bootstrap]') && l.includes('停止子进程')));
    assert.ok(logs.some((l) => l.includes('[plugin-bootstrap]') && l.includes('引导完成')));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('ensureHarnessWebUi handles missing pnpm as non-fatal and launches dsh web', async () => {
  const logs = [];
  let bootstrapCalled = false;
  let spawnArgs = null;
  let spawnEnv = null;
  const mockProc = createMockProcess();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rt-test-'));
  const fakeCli = path.join(tempDir, 'dsh.js');
  const fakeNode = path.join(tempDir, 'node.exe');
  fs.writeFileSync(fakeCli, '', 'utf8');
  fs.writeFileSync(fakeNode, '', 'utf8');

  let checks = 0;
  const result = await ensureHarnessWebUi({
    findHarnessCli: () => fakeCli,
    findNodeBinary: () => fakeNode,
    findPnpmBinary: () => null, // pnpm not found
    checkHarnessReady: async () => {
      checks++;
      return checks >= 2;
    },
    bootstrapPlugin: async () => {
      bootstrapCalled = true;
      return { success: true };
    },
    spawn: (nodeBin, args, opts) => {
      spawnArgs = { nodeBin, args };
      spawnEnv = opts.env;
      return mockProc;
    },
    onLog: (msg) => logs.push(msg)
  });

  try {
    assert.equal(result.reused, false);
    assert.equal(bootstrapCalled, false);
    assert.ok(logs.some((l) => l.includes('[plugin-bootstrap]') && l.includes('未检测到 pnpm')));
    assert.deepEqual(spawnArgs.args, [fakeCli, 'web']);
    assert.equal(spawnEnv.NODE_PATH, undefined);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('ensureHarnessWebUi continues launching DSH when plugin bootstrap fails', async () => {
  const logs = [];
  const mockProc = createMockProcess();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rt-test-'));
  const fakeCli = path.join(tempDir, 'dsh.js');
  const fakeNode = path.join(tempDir, 'node.exe');
  const fakePnpm = path.join(tempDir, 'pnpm.cmd');
  fs.writeFileSync(fakeCli, '', 'utf8');
  fs.writeFileSync(fakeNode, '', 'utf8');
  fs.writeFileSync(fakePnpm, '', 'utf8');

  let checks = 0;
  let spawned = false;
  const result = await ensureHarnessWebUi({
    findHarnessCli: () => fakeCli,
    findNodeBinary: () => fakeNode,
    findPnpmBinary: () => fakePnpm,
    checkHarnessReady: async () => {
      checks++;
      return checks >= 2;
    },
    bootstrapPlugin: async () => {
      return {
        success: false,
        stage: 'EXECUTION',
        error: 'pnpm add failed due to network timeout'
      };
    },
    spawn: () => {
      spawned = true;
      return mockProc;
    },
    onLog: (msg) => logs.push(msg)
  });

  try {
    assert.equal(result.reused, false);
    assert.equal(spawned, true);
    assert.ok(logs.some((l) => l.includes('[plugin-bootstrap]') && l.includes('保持原 Profile 继续启动')));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('ensureHarnessWebUi passes pnpm directory in PATH to bootstrapPlugin when pnpm is located outside default PATH', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rt-pnpm-test-'));
  const fakeCli = path.join(tempDir, 'dsh.js');
  const fakeNode = path.join(tempDir, 'node.exe');
  const customPnpmDir = path.join(tempDir, 'custom-bin');
  fs.mkdirSync(customPnpmDir, { recursive: true });
  const fakePnpm = path.join(customPnpmDir, 'pnpm.cmd');

  fs.writeFileSync(fakeCli, '', 'utf8');
  fs.writeFileSync(fakeNode, '', 'utf8');
  fs.writeFileSync(fakePnpm, '', 'utf8');

  let bootstrapReceivedEnv = null;
  let bootstrapReceivedPnpmPath = null;
  const mockProc = createMockProcess();

  let checks = 0;
  const result = await ensureHarnessWebUi({
    findHarnessCli: () => fakeCli,
    findNodeBinary: () => fakeNode,
    findPnpmBinary: () => fakePnpm,
    checkHarnessReady: async () => {
      checks++;
      return checks >= 2;
    },
    bootstrapPlugin: async (options) => {
      bootstrapReceivedEnv = options.env;
      bootstrapReceivedPnpmPath = options.pnpmPath;
      return { success: true, action: 'INSTALL' };
    },
    spawn: () => mockProc
  });

  try {
    assert.equal(result.reused, false);
    assert.equal(bootstrapReceivedPnpmPath, fakePnpm);
    assert.ok(bootstrapReceivedEnv);
    assert.ok(bootstrapReceivedEnv.PATH.includes(customPnpmDir));
    assert.equal(bootstrapReceivedEnv.NODE_PATH, undefined);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('stopHarnessWebUi terminates child process cleanly', () => {
  const mockProc = createMockProcess();
  assert.equal(mockProc.killed, false);

  stopHarnessWebUi({ child: mockProc });
  assert.equal(mockProc.killed, true);
});
