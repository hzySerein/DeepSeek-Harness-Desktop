'use strict';

const { app, BrowserWindow, ipcMain, Menu, nativeImage, shell, session, Tray } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const {
  DEFAULT_HARNESS_URL,
  ensureHarnessWebUi,
  stopHarnessWebUi
} = require('./harness-runtime');

const APP_NAME = 'DeepSeek Harness';
const WINDOW_DEFAULT_WIDTH = 1280;
const WINDOW_DEFAULT_HEIGHT = 800;
const WINDOWS_MAIN_FRAME_COMPENSATION = Object.freeze({ x: -5, y: 1, width: 11, height: 5 });
const SPLASH_MINIMUM_MS = 2500;
const MAIN_WINDOW_FALLBACK_MS = 15000;

let splashWindow = null;
let mainWindow = null;
let splashAnimationDone = false;
let mainContentReady = false;
let splashStartedAt = 0;
let revealTimer = null;
let harnessRuntime = null;
let launchPromise = null;
let tray = null;
let isQuitting = false;

app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId('ai.deepseek.harness');

function getIconPath() {
  return path.join(__dirname, 'assets', 'icon.png');
}

function getTrayIconPath() {
  return path.join(__dirname, 'assets', 'tray-icon.png');
}

async function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    await launchApplicationWindows();
    return;
  }

  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  updateTrayMenu();
}

function toggleMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    mainWindow.hide();
    updateTrayMenu();
    return;
  }

  void showMainWindow();
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;

  const windowIsVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: windowIsVisible ? '隐藏主窗口' : '显示主窗口',
      click: toggleMainWindow
    },
    { type: 'separator' },
    {
      label: '退出 DeepSeek Harness',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]));
}

function createTray() {
  if (tray && !tray.isDestroyed()) return;

  let trayImage = nativeImage.createFromPath(getTrayIconPath());
  if (process.platform === 'win32') {
    trayImage = trayImage.resize({ width: 16, height: 16, quality: 'best' });
  }

  tray = new Tray(trayImage);
  tray.setToolTip(APP_NAME);
  tray.on('click', toggleMainWindow);
  tray.on('double-click', () => void showMainWindow());
  updateTrayMenu();
}

async function getWebUiTarget() {
  const configuredUrl = process.env.DEEPSEEK_HARNESS_URL || process.env.VITE_DEV_SERVER_URL;
  if (configuredUrl) {
    try {
      const url = new URL(configuredUrl);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return { type: 'url', value: url.toString() };
      }
    } catch {
      console.error('DEEPSEEK_HARNESS_URL is not a valid HTTP(S) URL.');
    }
  }

  const candidates = [
    path.join(app.getAppPath(), 'dist', 'index.html'),
    path.join(app.getAppPath(), 'build', 'index.html'),
    path.join(app.getAppPath(), 'out', 'index.html')
  ];

  const indexFile = candidates.find((candidate) => fs.existsSync(candidate));
  if (indexFile) {
    return { type: 'file', value: indexFile };
  }

  try {
    const resolvedRuntime = await ensureHarnessWebUi({
      url: process.env.DEEPSEEK_HARNESS_LOCAL_URL || DEFAULT_HARNESS_URL,
      cwd: process.env.DEEPSEEK_HARNESS_CWD || app.getPath('home'),
      currentRuntime: harnessRuntime,
      onLog: (message) => console.log(`[dsh] ${message.trimEnd()}`)
    });
    harnessRuntime = resolvedRuntime;
    console.log(resolvedRuntime.reused ? 'Reusing the running dsh web service.' : 'Started dsh web for the desktop app.');
    return { type: 'url', value: resolvedRuntime.url };
  } catch (error) {
    console.error('Unable to start the DeepSeek Harness Web UI:', error);
  }

  return { type: 'file', value: path.join(__dirname, 'fallback.html') };
}

function isAllowedNavigation(targetUrl, initialTarget) {
  try {
    const target = new URL(targetUrl);

    if (initialTarget.type === 'url') {
      const initial = new URL(initialTarget.value);
      return target.origin === initial.origin;
    }

    if (target.protocol !== 'file:') return false;
    const targetPath = path.normalize(decodeURIComponent(target.pathname));
    const rootPath = path.normalize(path.dirname(initialTarget.value));
    return targetPath === path.normalize(initialTarget.value) || targetPath.startsWith(`${rootPath}${path.sep}`);
  } catch {
    return false;
  }
}

function hardenWindow(window, initialTarget) {
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url, initialTarget)) {
      event.preventDefault();
      if (url.startsWith('https://') || url.startsWith('http://')) {
        void shell.openExternal(url);
      }
    }
  });
}

function syncMainWindowToSplash() {
  if (!splashWindow || splashWindow.isDestroyed() || !mainWindow || mainWindow.isDestroyed()) return;
  const splashBounds = splashWindow.getBounds();
  if (process.platform !== 'win32') {
    mainWindow.setBounds(splashBounds, false);
    return;
  }

  mainWindow.setBounds({
    x: splashBounds.x + WINDOWS_MAIN_FRAME_COMPENSATION.x,
    y: splashBounds.y + WINDOWS_MAIN_FRAME_COMPENSATION.y,
    width: splashBounds.width + WINDOWS_MAIN_FRAME_COMPENSATION.width,
    height: splashBounds.height + WINDOWS_MAIN_FRAME_COMPENSATION.height
  }, false);
}

function createSplashWindow() {
  const target = { type: 'file', value: path.join(__dirname, 'splash.html') };
  splashWindow = new BrowserWindow({
    width: WINDOW_DEFAULT_WIDTH,
    height: WINDOW_DEFAULT_HEIGHT,
    useContentSize: false,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    center: true,
    hasShadow: true,
    backgroundColor: '#00000000',
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: !app.isPackaged
    }
  });

  hardenWindow(splashWindow, target);
  splashWindow.once('ready-to-show', () => {
    splashStartedAt = Date.now();
    splashWindow?.show();
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
  void splashWindow.loadFile(target.value);
}

function createMainWindow(target) {
  mainWindow = new BrowserWindow({
    title: APP_NAME,
    width: WINDOW_DEFAULT_WIDTH,
    height: WINDOW_DEFAULT_HEIGHT,
    useContentSize: false,
    minWidth: 960,
    minHeight: 640,
    show: false,
    center: true,
    backgroundColor: '#080d18',
    autoHideMenuBar: true,
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: !app.isPackaged
    }
  });

  syncMainWindowToSplash();
  hardenWindow(mainWindow, target);
  mainWindow.webContents.once('did-finish-load', () => {
    mainContentReady = true;
    tryRevealMainWindow();
  });
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error(`Failed to load the Web UI (${errorCode}): ${errorDescription}`);
  });
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow?.hide();
    updateTrayMenu();
  });
  mainWindow.on('show', updateTrayMenu);
  mainWindow.on('hide', updateTrayMenu);
  mainWindow.on('closed', () => {
    mainWindow = null;
    updateTrayMenu();
  });

  if (target.type === 'url') {
    void mainWindow.loadURL(target.value);
  } else {
    void mainWindow.loadFile(target.value);
  }

  revealTimer = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainContentReady = true;
      tryRevealMainWindow();
    }
  }, MAIN_WINDOW_FALLBACK_MS);
}

async function launchApplicationWindows() {
  if (launchPromise) return launchPromise;

  launchPromise = (async () => {
    splashAnimationDone = false;
    mainContentReady = false;
    createSplashWindow();
    const target = await getWebUiTarget();
    createMainWindow(target);
  })().finally(() => {
    launchPromise = null;
  });

  return launchPromise;
}

function fadeToMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isVisible()) return;

  syncMainWindowToSplash();
  mainWindow.setOpacity(0);
  mainWindow.show();
  mainWindow.focus();

  const duration = 360;
  const startedAt = Date.now();
  const interval = setInterval(() => {
    const progress = Math.min((Date.now() - startedAt) / duration, 1);
    const eased = 1 - Math.pow(1 - progress, 3);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setOpacity(eased);
    }
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.setOpacity(1 - eased);
    }

    if (progress >= 1) {
      clearInterval(interval);
      splashWindow?.close();
      splashWindow = null;
      mainWindow?.setOpacity(1);
    }
  }, 16);
}

function tryRevealMainWindow() {
  if (!splashAnimationDone || !mainContentReady || !mainWindow) return;

  clearTimeout(revealTimer);
  const elapsed = Date.now() - splashStartedAt;
  const remaining = Math.max(SPLASH_MINIMUM_MS - elapsed, 0);
  setTimeout(fadeToMainWindow, remaining);
}

ipcMain.on('splash:animation-complete', (event) => {
  if (splashWindow && event.sender === splashWindow.webContents) {
    splashAnimationDone = true;
    tryRevealMainWindow();
  }
});

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });

  createTray();
  await launchApplicationWindows();

  app.on('activate', () => void showMainWindow());
});

app.on('window-all-closed', () => {
  // Keep the background Harness service available from the tray.
});

app.on('before-quit', () => {
  isQuitting = true;
  clearTimeout(revealTimer);
  tray?.destroy();
  tray = null;
  stopHarnessWebUi(harnessRuntime);
});
