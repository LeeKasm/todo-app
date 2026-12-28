const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen, globalShortcut, session, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const updater = require('./updater');

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_BOSS_KEY = 'Alt+1';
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
let updating = false;
let pendingUpdateNotice = null;
let saveTimer = null;
let purgeTimer = null;
let fadeTimer = null;
let suppressFrameFix = false;

const defaultState = () => ({
  todos: [],
  recycle: [],
  settings: {
    transparency: 50,
    showTitleBar: true,
    openAtLogin: false,
    alwaysOnTop: true,
    autoUpdate: true,
    updateRepo: updater.DEFAULT_REPO,
    updateToken: '',
    useSystemProxy: true,
    bossKey: DEFAULT_BOSS_KEY,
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
    try {
      if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
    } catch (_) {}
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
  // 0% 完全不透明，50% 为 0.75（与参考样式一致），100% 为 0.5
  return 1 - (t / 100) * 0.5;
}

const DEFAULT_W = 372;
const DEFAULT_H = 620;
// 显示器热插拔或系统启动期间，暂时禁止把窗口位置写回配置，避免临时位置覆盖用户记忆
let boundsGuardUntil = 0;
let boundsRetryTimer = null;

function defaultBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(area.x + area.width - DEFAULT_W - 16),
    y: Math.round(area.y + 60),
    width: DEFAULT_W,
    height: DEFAULT_H,
  };
}

// 记录窗口所在显示器的几何信息，供外接屏晚到或分辨率微调后按相对位置恢复
function withDisplayInfo(b) {
  const display = screen.getDisplayMatching(b);
  if (!display) return { ...b };
  const area = display.workArea;
  return {
    ...b,
    displayId: display.id,
    displayBounds: { x: area.x, y: area.y, width: area.width, height: area.height },
    anchor: {
      right: Math.round(area.x + area.width - (b.x + b.width)),
      top: Math.round(b.y - area.y),
    },
  };
}

// 判断两块显示器是否可能为同一块（位置与尺寸接近，容忍任务栏/缩放导致的细微变化）
function isSameDisplayArea(a, b) {
  return Math.abs(a.x - b.x) <= 120 && Math.abs(a.y - b.y) <= 120 &&
    Math.abs(a.width - b.width) <= 120 && Math.abs(a.height - b.height) <= 120;
}

// 按保存的显示器锚点计算窗口位置（仅在外接屏确实上线后使用）
function boundsFromAnchor(b, displays) {
  if (!b.displayBounds || !b.anchor) return null;
  const saved = b.displayBounds;
  const matched = displays.find((d) =>
    (b.displayId != null && d.id === b.displayId) || isSameDisplayArea(d.workArea, saved)
  );
  if (!matched) return null;
  const area = matched.workArea;
  const width = Math.min(b.width, area.width);
  const height = Math.min(b.height, area.height);
  const x = Math.max(area.x, Math.min(
    Math.round(area.x + area.width - b.anchor.right - width),
    area.x + area.width - width
  ));
  const y = Math.max(area.y, Math.min(
    Math.round(area.y + b.anchor.top),
    area.y + area.height - height
  ));
  return { x, y, width, height };
}

function getWindowBounds() {
  const displays = screen.getAllDisplays();
  const b = state.bounds;
  if (!b || b.width < 300 || b.height < 300) return defaultBounds();
  const exact = displays.some((d) => {
    const area = d.workArea;
    return b.x >= area.x && b.y >= area.y &&
      b.x + b.width <= area.x + area.width &&
      b.y + b.height <= area.y + area.height;
  });
  if (exact) return { x: b.x, y: b.y, width: b.width, height: b.height };
  return boundsFromAnchor(b, displays) || defaultBounds();
}

// 显示器就绪后尝试把窗口放回用户记忆中的位置
function tryRestoreBounds() {
  if (!win || win.isDestroyed()) return;
  // 旧格式数据在当前屏幕上可精确恢复时，补全显示器信息，避免下次开机丢失锚点
  if (state.bounds && !state.bounds.anchor) {
    const b = state.bounds;
    const onKnown = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return b.x >= a.x && b.y >= a.y &&
        b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height;
    });
    if (onKnown) {
      state.bounds = withDisplayInfo(b);
      scheduleSave();
    }
  }
  const target = getWindowBounds();
  const cur = win.getBounds();
  if (cur.x !== target.x || cur.y !== target.y ||
      cur.width !== target.width || cur.height !== target.height) {
    win.setBounds(target, true);
  }
  boundsGuardUntil = Math.max(boundsGuardUntil, Date.now() + 500);
}

// 延长位置保护期，并在显示器稳定后重新尝试恢复
function waitForDisplays(ms) {
  boundsGuardUntil = Math.max(boundsGuardUntil, Date.now() + ms);
  if (boundsRetryTimer) clearTimeout(boundsRetryTimer);
  boundsRetryTimer = setTimeout(tryRestoreBounds, ms + 80);
}

function resetPanelPosition() {
  if (!win) return;
  const target = withDisplayInfo(defaultBounds());
  boundsGuardUntil = Date.now() + 600;
  win.setBounds(target, true);
  state.bounds = target;
  saveStateNow();
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.send('window:toast', '面板已归位');
}

function stopFade() {
  if (fadeTimer) {
    clearInterval(fadeTimer);
    fadeTimer = null;
  }
}

// 在窗口完全透明时刷新原生边框样式，避免显示之后重绘产生抖动
function refreshNativeFrame() {
  if (!win || win.isDestroyed()) return;
  const minimizable = win.isMinimizable();
  win.setMinimizable(!minimizable);
  win.setMinimizable(minimizable);
}

function applyWindowSettings() {
  if (!win) return;
  stopFade();
  suppressFrameFix = false;
  win.setOpacity(opacityFromTransparency(state.settings.transparency));
  win.setAlwaysOnTop(!!state.settings.alwaysOnTop, 'floating');
  if (win.isResizable() !== !state.locked) win.setResizable(!state.locked);
}

// 仅打包版写入系统开机启动项，避免开发版把 node_modules 里的 electron.exe 注册成启动项
function setStartupItem(enabled) {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: !!enabled });
}

// 查找可用于升级辅助进程的 node.exe，避免以 Electron 进程写安装目录被安全软件拦截
function findNodeExe() {
  if (process.platform !== 'win32') return null;
  const dirs = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs'),
    ...String(process.env.PATH || '').split(path.delimiter).map((p) => p.replace(/^"|"$/g, '')),
  ];
  for (const dir of dirs) {
    const candidate = path.join(dir, 'node.exe');
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch (_) {}
  }
  return null;
}

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// 提取可安全传给渲染层的更新信息
function publicUpdateInfo(info) {
  return {
    currentVersion: info.currentVersion,
    latestVersion: info.latestVersion,
    tag: info.tag,
    notes: info.notes,
    url: info.url,
    repo: info.repo,
  };
}

// 检查 Git 仓库最新 Release，发现新版本时通知界面
async function checkForUpdates(manual = false) {
  if (updating) return null;
  try {
    const info = await updater.checkUpdate(
      state.settings.updateRepo,
      app.getVersion(),
      state.settings.updateToken,
      { useSystemProxy: state.settings.useSystemProxy !== false }
    );
    if (info.hasUpdate) {
      sendToRenderer('update:available', publicUpdateInfo(info));
    } else if (manual) {
      sendToRenderer('update:toast', info.assetMissing ? '已是最新版本，但暂无当前平台的安装包' : '已是最新版本');
    }
    return info.hasUpdate ? publicUpdateInfo(info) : null;
  } catch (err) {
    if (manual) sendToRenderer('update:toast', `检查更新失败：${err.message || err}`);
    return null;
  }
}

// 后台下载安装包、解压、替换文件并重启
async function startUpdate() {
  if (updating) return false;
  updating = true;
  try {
    const info = await updater.checkUpdate(
      state.settings.updateRepo,
      app.getVersion(),
      state.settings.updateToken,
      { useSystemProxy: state.settings.useSystemProxy !== false }
    );
    if (!info.hasUpdate) throw new Error('没有可用的新版本');

    const downloadDir = path.join(app.getPath('userData'), 'update-downloads');
    fs.mkdirSync(downloadDir, { recursive: true });
    const archive = path.join(downloadDir, info.asset.name);
    sendToRenderer('update:progress', { phase: '正在下载更新包', percent: 0 });
    await updater.downloadAsset(info.asset, archive, state.settings.updateToken, (percent) => {
      sendToRenderer('update:progress', { phase: '正在下载更新包', percent });
    }, { useSystemProxy: state.settings.useSystemProxy !== false });

    if (!app.isPackaged) {
      fs.rmSync(archive, { force: true });
      throw new Error('开发模式不支持自动替换，请使用正式版升级');
    }

    // 解压与替换统一交给独立辅助进程，暂存目录放在系统 Temp，避免安全软件拦截 AppData 下写 dll/exe
    const staging = path.join(app.getPath('temp'), `todo-task-update-${Date.now()}`);
    sendToRenderer('update:progress', { phase: '正在解压并替换', percent: 100 });
    const helperPath = path.join(downloadDir, 'apply-update.js');
    const configPath = path.join(downloadDir, 'apply-update.json');
    const logPath = path.join(downloadDir, 'apply-update.log');
    const resultPath = path.join(downloadDir, 'apply-update-result.json');
    fs.writeFileSync(logPath, '');
    try { fs.rmSync(resultPath, { force: true }); } catch (_) {}
    fs.copyFileSync(path.join(__dirname, 'updater.js'), helperPath);
    const targetDir = process.platform === 'darwin'
      ? path.dirname(path.resolve(process.execPath, '../../..'))
      : path.dirname(process.execPath);
    const config = {
      waitPid: process.pid,
      archive,
      staging,
      targetDir,
      exePath: process.execPath,
      platform: process.platform,
      appName: '待办任务',
      logPath,
      resultPath,
      cleanup: [archive, configPath, helperPath, staging],
    };
    fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');
    const nodeExe = findNodeExe();
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    delete cleanEnv.NODE_OPTIONS;
    const child = nodeExe
      ? spawn(nodeExe, [helperPath, '--apply-update', configPath], { env: cleanEnv, cwd: targetDir, detached: true, stdio: 'ignore' })
      : spawn(process.execPath, [helperPath, '--apply-update', configPath], {
        env: { ...cleanEnv, ELECTRON_RUN_AS_NODE: '1' },
        cwd: targetDir,
        detached: true,
        stdio: 'ignore',
      });
    child.unref();
    isQuitting = true;
    app.quit();
    return true;
  } catch (err) {
    updating = false;
    sendToRenderer('update:error', err.message || String(err));
    return false;
  }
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

  // 页面就绪后再发送上次升级的拦截提示，避免 IPC 消息过早丢失
  win.webContents.once('did-finish-load', () => {
    if (pendingUpdateNotice) {
      sendToRenderer('update:toast', pendingUpdateNotice);
      pendingUpdateNotice = null;
    }
  });
  // 阻止页面标题更新，避免刷新后原生窗口标题再次出现
  win.on('page-title-updated', event => event.preventDefault());
  if (process.platform === 'win32') {
    // WM_NCACTIVATE 可能在透明圆角后面绘制原生标题栏
    // 等 Windows 绘制完成后刷新窗口样式
    const panel = win;
    let pending = false;
    panel.hookWindowMessage(0x0086, () => {
      if (suppressFrameFix || pending) return;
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
    showWindow();
  });

  const saveBounds = () => {
    if (!win || win.isDestroyed()) return;
    // 启动恢复期或显示器热插拔期间，不把系统临时挪动的位置写回配置
    if (Date.now() < boundsGuardUntil) return;
    state.bounds = withDisplayInfo(win.getBounds());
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
    {
      label: '检查更新',
      click: () => {
        showWindow();
        checkForUpdates(true);
      },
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
  stopFade();
  const target = opacityFromTransparency(state.settings.transparency);
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) {
    // 先以完全透明显示，在透明状态下完成边框修复，再平滑淡入，避免第一帧全亮再抖动
    suppressFrameFix = true;
    win.setOpacity(0);
    win.show();
    refreshNativeFrame();
    const duration = 160;
    const started = Date.now();
    fadeTimer = setInterval(() => {
      if (!win || win.isDestroyed() || !win.isVisible()) {
        stopFade();
        suppressFrameFix = false;
        return;
      }
      const progress = Math.min(1, (Date.now() - started) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      win.setOpacity(target * eased);
      if (progress >= 1) {
        stopFade();
        win.setOpacity(target);
        suppressFrameFix = false;
      }
    }, 16);
  } else {
    win.setOpacity(target);
  }
  win.focus();
  updateTrayMenu();
}

function hideWindow() {
  stopFade();
  suppressFrameFix = false;
  if (!win) return;
  win.setOpacity(opacityFromTransparency(state.settings.transparency));
  win.hide();
  sendToRenderer('window:hide');
  updateTrayMenu();
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible()) hideWindow();
  else showWindow();
}

// 规范化老板键字符串，并注册全局快捷键；留空表示关闭老板键
function normalizeBossKey(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, '');
}

function registerBossKey(accelerator) {
  globalShortcut.unregisterAll();
  const key = normalizeBossKey(accelerator);
  if (!key) return true;
  try {
    return !!globalShortcut.register(key, () => toggleWindow());
  } catch (_) {
    return false;
  }
}

function setLocked(locked) {
  state.locked = !!locked;
  applyWindowSettings();
  if (win && !win.isDestroyed()) win.webContents.send('window:locked-changed', state.locked);
  saveStateNow();
  updateTrayMenu();
}

// 单实例锁
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  app.whenReady().then(() => {
    // 网络请求默认遵循系统代理设置（含 PAC 与绕过列表）
    session.defaultSession.setProxy({ mode: 'system' });
    // 外接显示器可能晚于系统启动上线，先保护记忆位置并等待显示拓扑稳定
    waitForDisplays(4000);
    const onDisplayChange = () => waitForDisplays(2500);
    screen.on('display-added', onDisplayChange);
    screen.on('display-removed', onDisplayChange);
    screen.on('display-metrics-changed', onDisplayChange);
    purgeExpired(false);
    // 若上次自动升级被安全软件拦截，先记录提示，等页面加载完成后显示
    const resultFile = path.join(app.getPath('userData'), 'update-downloads', 'apply-update-result.json');
    try {
      const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      if (result && result.ok === false) {
        const installDir = path.dirname(process.execPath);
        const reason = result.reason || '文件被拒绝访问';
        pendingUpdateNotice = `升级被拦截：请在 360 中放行 ${installDir}，再重新点击「立即升级」`;
        setTimeout(() => {
          dialog.showMessageBox({
            type: 'warning',
            title: '自动升级被拦截',
            message: '检测到 360 等安全软件阻止了升级',
            detail: `原因：${reason}\n\n请在 360 中将 ${installDir} 加入信任/白名单，然后重新点击「设置 → 检查更新 → 立即升级」。\n\n详细日志：${path.join(app.getPath('userData'), 'update-downloads', 'apply-update.log')}`,
            buttons: ['知道了'],
          }).catch(() => {});
        }, 800);
      }
      fs.rmSync(resultFile, { force: true });
    } catch (_) {}
    createWindow();
    createTray();
    registerBossKey(state.settings.bossKey);

    // 窗口隐藏时仍保持每 10 分钟的 7 天过期清理
    purgeTimer = setInterval(() => purgeExpired(true), 10 * 60 * 1000);
    setStartupItem(state.settings.openAtLogin);
    // 开启自动更新时，启动后检查一次 Git 仓库的最新 Release
    if (state.settings.autoUpdate !== false) {
      setTimeout(() => checkForUpdates(false), 1500);
    }
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  if (purgeTimer) clearInterval(purgeTimer);
  saveStateNow();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  // 程序常驻托盘，只有显式退出时才结束
});

// --- IPC 通信 ---
ipcMain.handle('app:get-version', () => app.getVersion());

ipcMain.handle('data:load', () => {
  purgeExpired(false);
  return state;
});

ipcMain.handle('data:save', (_event, partial) => {
  if (!partial || typeof partial !== 'object') return false;
  if (Array.isArray(partial.todos)) state.todos = partial.todos;
  if (Array.isArray(partial.recycle)) state.recycle = partial.recycle;
  if (partial.settings && typeof partial.settings === 'object') {
    const prevBossKey = state.settings.bossKey;
    state.settings = { ...state.settings, ...partial.settings };
    applyWindowSettings();
    if (typeof partial.settings.openAtLogin === 'boolean') {
      setStartupItem(partial.settings.openAtLogin);
    }
    if (Object.prototype.hasOwnProperty.call(partial.settings, 'bossKey') &&
        normalizeBossKey(partial.settings.bossKey) !== prevBossKey) {
      registerBossKey(state.settings.bossKey);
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
  setStartupItem(val);
  state.settings.openAtLogin = val;
  saveStateNow();
  return val;
});

// 设置老板键；temporary 为 true 时仅临时注销/注册，不写入设置（用于录制时避免快捷键抢先触发）
ipcMain.handle('window:set-boss-key', (_event, key, temporary = false) => {
  const value = normalizeBossKey(key);
  if (!registerBossKey(value)) {
    return { ok: false, key: state.settings.bossKey };
  }
  if (!temporary) {
    state.settings.bossKey = value;
    saveStateNow();
  }
  return { ok: true, key: value };
});

ipcMain.handle('update:check', () => checkForUpdates(true));

ipcMain.handle('update:start', () => startUpdate());
