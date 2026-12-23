const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen } = require('electron');
const fs = require('fs');
const path = require('path');

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
let DATA_FILE = null;
const ICON_PATH = path.join(__dirname, 'assets', 'icon.ico');
const TRAY_PATH = path.join(__dirname, 'assets', 'tray.png');

function getDataFile() {
  if (!DATA_FILE) DATA_FILE = path.join(app.getPath('userData'), 'todo-data.json');
  return DATA_FILE;
}

let win = null;
let tray = null;
let isQuitting = false;
let saveTimer = null;
let purgeTimer = null;

const defaultState = () => ({
  todos: [],
  recycle: [],
  settings: {
    transparency: 50,
    showTitleBar: true,
    openAtLogin: false,
    alwaysOnTop: true,
  },
  locked: false,
  bounds: null,
});

function loadState() {
  try {
    const raw = fs.readFileSync(getDataFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...defaultState(),
      ...parsed,
      settings: { ...defaultState().settings, ...(parsed.settings || {}) },
      todos: Array.isArray(parsed.todos) ? parsed.todos : [],
      recycle: Array.isArray(parsed.recycle) ? parsed.recycle : [],
    };
  } catch (_) {
    return defaultState();
  }
}

let state = loadState();

function purgeExpired(shouldSave = true) {
  const now = Date.now();
  const before = state.recycle.length;
  state.recycle = state.recycle.filter((item) => now - Number(item.deletedAt || 0) < SEVEN_DAYS);
  if (state.recycle.length !== before && shouldSave) saveStateNow();
  return before - state.recycle.length;
}

function saveStateNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    const file = getDataFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save data:', err);
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveStateNow, 200);
}

function opacityFromTransparency(value) {
  const t = Math.min(100, Math.max(0, Number(value)));
  // 0% => fully opaque, 50% => 0.75 (matches the reference look), 100% => 0.5
  return 1 - (t / 100) * 0.5;
}

const DEFAULT_W = 372;
const DEFAULT_H = 620;

function defaultBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(area.x + area.width - DEFAULT_W - 16),
    y: Math.round(area.y + 60),
    width: DEFAULT_W,
    height: DEFAULT_H,
  };
}

function getWindowBounds() {
  const displays = screen.getAllDisplays();
  const b = state.bounds;
  const fits = b &&
    b.width >= 300 && b.height >= 300 &&
    displays.some((d) => {
      const area = d.workArea;
      return b.x >= area.x && b.y >= area.y &&
        b.x + b.width <= area.x + area.width &&
        b.y + b.height <= area.y + area.height;
    });
  return fits ? b : defaultBounds();
}

function resetPanelPosition() {
  if (!win) return;
  const target = defaultBounds();
  win.setBounds(target, true);
  state.bounds = target;
  saveStateNow();
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.send('window:toast', '面板已归位');
}

function applyWindowSettings() {
  if (!win) return;
  win.setOpacity(opacityFromTransparency(state.settings.transparency));
  win.setAlwaysOnTop(!!state.settings.alwaysOnTop, 'floating');
  if (win.isResizable() !== !state.locked) win.setResizable(!state.locked);
}

function createWindow() {
  const bounds = getWindowBounds();
  win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 316,
    minHeight: 300,
    frame: false,
    thickFrame: false,
    hasShadow: false,
    title: ' ',
    transparent: true,
    resizable: !state.locked,
    alwaysOnTop: !!state.settings.alwaysOnTop,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    show: false,
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Keep the document title out of the native window, including on reload.
  win.on('page-title-updated', event => event.preventDefault());
  if (process.platform === 'win32') {
    // WM_NCACTIVATE can paint a native caption behind transparent corners.
    // Refresh the window style after Windows finishes drawing it.
    const panel = win;
    let pending = false;
    panel.hookWindowMessage(0x0086, () => {
      if (pending) return;
      pending = true;
      setImmediate(() => {
        if (!panel.isDestroyed() && panel.isVisible()) {
          const minimizable = panel.isMinimizable();
          panel.setMinimizable(!minimizable);
          panel.setMinimizable(minimizable);
        }
        pending = false;
      });
    });
  }
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    applyWindowSettings();
    win.show();
    updateTrayMenu();
  });

  const saveBounds = () => {
    if (!win || win.isDestroyed()) return;
    state.bounds = { ...win.getBounds() };
    scheduleSave();
  };
  win.on('move', saveBounds);
  win.on('resize', saveBounds);
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

function updateTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: win && win.isVisible() ? '隐藏窗口' : '显示窗口',
      click: () => toggleWindow(),
    },
    {
      label: '外观设置',
      click: () => {
        showWindow();
        if (win) win.webContents.send('window:open-settings');
      },
    },
    {
      label: '面板归位',
      click: () => resetPanelPosition(),
    },
    { type: 'separator' },
    {
      label: '退出程序',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const image = nativeImage.createFromPath(TRAY_PATH);
  tray = new Tray(image);
  tray.setToolTip('待办任务');
  tray.on('click', () => toggleWindow());
  tray.on('double-click', () => showWindow());
  updateTrayMenu();
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  updateTrayMenu();
}

function hideWindow() {
  if (!win) return;
  win.hide();
  updateTrayMenu();
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible()) hideWindow();
  else showWindow();
}

function setLocked(locked) {
  state.locked = !!locked;
  applyWindowSettings();
  if (win && !win.isDestroyed()) win.webContents.send('window:locked-changed', state.locked);
  saveStateNow();
  updateTrayMenu();
}

// Single instance lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  app.whenReady().then(() => {
    purgeExpired(false);
    createWindow();
    createTray();

    // Keep 7-day cleanup running even while the window is hidden
    purgeTimer = setInterval(() => purgeExpired(true), 10 * 60 * 1000);
    if (state.settings.openAtLogin !== undefined) {
      app.setLoginItemSettings({ openAtLogin: !!state.settings.openAtLogin });
    }
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  if (purgeTimer) clearInterval(purgeTimer);
  saveStateNow();
});

app.on('window-all-closed', () => {
  // The app lives in the tray; only explicit quit exits.
});

// --- IPC ---
ipcMain.handle('data:load', () => {
  purgeExpired(false);
  return state;
});

ipcMain.handle('data:save', (_event, partial) => {
  if (!partial || typeof partial !== 'object') return false;
  if (Array.isArray(partial.todos)) state.todos = partial.todos;
  if (Array.isArray(partial.recycle)) state.recycle = partial.recycle;
  if (partial.settings && typeof partial.settings === 'object') {
    state.settings = { ...state.settings, ...partial.settings };
    applyWindowSettings();
    if (typeof partial.settings.openAtLogin === 'boolean') {
      app.setLoginItemSettings({ openAtLogin: partial.settings.openAtLogin });
    }
  }
  saveStateNow();
  updateTrayMenu();
  return true;
});

ipcMain.handle('recycle:purge', () => {
  const removed = purgeExpired(true);
  updateTrayMenu();
  return removed;
});

ipcMain.handle('window:hide', () => {
  hideWindow();
  return true;
});

ipcMain.handle('window:quit', () => {
  isQuitting = true;
  app.quit();
  return true;
});

ipcMain.handle('window:set-locked', (_event, locked) => {
  setLocked(locked);
  return state.locked;
});

ipcMain.handle('window:set-opacity', (_event, transparency) => {
  state.settings.transparency = Number(transparency);
  applyWindowSettings();
  saveStateNow();
  return state.settings.transparency;
});

ipcMain.handle('window:get-startup', () => {
  return !!app.getLoginItemSettings().openAtLogin;
});

ipcMain.handle('window:set-startup', (_event, enabled) => {
  const val = !!enabled;
  app.setLoginItemSettings({ openAtLogin: val });
  state.settings.openAtLogin = val;
  saveStateNow();
  return val;
});
