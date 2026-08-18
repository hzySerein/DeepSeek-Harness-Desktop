'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', Object.freeze({
  isElectron: true,
  platform: process.platform,
  versions: Object.freeze({ electron: process.versions.electron })
}));

if (window.location.pathname.endsWith('/splash.html')) {
  window.addEventListener('DOMContentLoaded', () => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.setTimeout(
      () => ipcRenderer.send('splash:animation-complete'),
      reducedMotion ? 500 : 2400
    );
  }, { once: true });
}
