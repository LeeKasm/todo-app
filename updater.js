/**
 * 基于 Git 仓库（GitHub Releases）的自动更新模块
 * 负责检查版本、下载对应平台安装包、解压并替换重启
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

const DEFAULT_REPO = 'https://github.com/LeeKasm/todo-app';
const OS_LABEL = { win32: 'windows', darwin: 'macos', linux: 'linux' };

// 把 Git 地址解析为 GitHub 的 owner/repo
function parseRepo(input) {
  const raw = String(input || '').trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!raw) return null;
  let match = raw.match(/^(?:https?:\/\/|git@)github\.com[:/]([^/]+)\/([^/]+)$/i);
  if (match) return `${match[1]}/${match[2]}`;
  match = raw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (match) return `${match[1]}/${match[2]}`;
  return null;
}

// 比较版本号，返回 1 表示 latest 比 current 新
function compareVersions(current, latest) {
  const a = String(current || '0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const b = String(latest || '0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (y > x) return 1;
    if (y < x) return -1;
  }
  return 0;
}

// 获取 Electron 网络模块；独立辅助进程以纯 Node 运行时返回 null
function getElectronNet() {
  try {
    const electron = require('electron');
    return electron && electron.net ? electron.net : null;
  } catch (_) {
    return null;
  }
}

// 单次 GET 请求：Electron 网络栈自动走系统代理，独立进程回退 Node 原生 https
function requestOnce(url, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = {
      'User-Agent': 'todo-task-desk-updater',
      Accept: options.accept || 'application/vnd.github+json',
      ...(options.extraHeaders || {}),
    };
    if (options.token && /^https:\/\/api\.github\.com\//i.test(url)) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    const timeout = options.timeout || 20000;
    const net = options.useSystemProxy === false ? null : getElectronNet();

    if (!net) {
      const req = https.get(url, { headers, timeout }, (res) => resolve(res));
      req.on('timeout', () => req.destroy(new Error('网络请求超时')));
      req.on('error', reject);
      return;
    }

    let req;
    try {
      req = net.request({ method: 'GET', url, headers });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { req.abort(); } catch (_) {}
      reject(new Error('网络请求超时'));
    }, timeout);
    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

// 发起 HTTPS 请求，自动跟随重定向；系统代理连不上时自动回退直连，仅对 GitHub API 附带令牌
async function httpsRequest(url, options = {}) {
  const redirects = options.redirects || 0;
  if (redirects > 5) throw new Error('重定向次数过多');
  const useSystemProxy = options.useSystemProxy !== false;
  let res;
  try {
    res = await requestOnce(url, { ...options, useSystemProxy });
  } catch (err) {
    // 仅在系统代理模式且尚未开始接收数据时回退直连，避免代理软件未开导致完全不可用
    if (!useSystemProxy || options.noFallback || !getElectronNet()) throw err;
    res = await requestOnce(url, { ...options, useSystemProxy: false, noFallback: true });
  }
  const status = res.statusCode || 0;
  if (status >= 300 && status < 400 && res.headers.location) {
    res.resume();
    return httpsRequest(res.headers.location, { ...options, redirects: redirects + 1, useSystemProxy });
  }
  return res;
}

// 读取响应流文本
function readText(res) {
  return new Promise((resolve, reject) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { text += chunk; });
    res.on('end', () => resolve(text));
    res.on('error', reject);
  });
}

// 请求 GitHub JSON 接口并解析错误提示
async function fetchJson(url, token, options) {
  const res = await httpsRequest(url, { token, ...options });
  const text = await readText(res);
  if (res.statusCode < 200 || res.statusCode >= 300) {
    let message = `请求失败（HTTP ${res.statusCode}）`;
    try {
      const body = JSON.parse(text);
      if (body && body.message) message = body.message;
    } catch (_) {}
    if (res.statusCode === 404) message = '仓库或 Release 不存在，若为私有仓库请填写访问令牌';
    throw new Error(message);
  }
  return JSON.parse(text);
}

// 按当前系统与架构挑选发布包
function pickAsset(assets, platform, arch) {
  const label = OS_LABEL[platform];
  const ext = platform === 'linux' ? '.tar.gz' : '.zip';
  const suffix = `-${label}-${arch}${ext}`;
  return (assets || []).find((a) => a.name && a.name.endsWith(suffix)) || null;
}

// 检查指定 Git 仓库的最新 Release
async function checkUpdate(repoInput, currentVersion, token, options = {}) {
  const repo = parseRepo(repoInput);
  if (!repo) throw new Error('Git 地址格式不正确，示例：https://github.com/owner/repo');
  const release = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`, (token || '').trim(), options);
  const tag = release.tag_name || '';
  const latestVersion = tag.replace(/^v/i, '');
  const newer = compareVersions(currentVersion, latestVersion) > 0;
  const asset = pickAsset(release.assets, process.platform, process.arch);
  return {
    repo,
    tag,
    latestVersion,
    currentVersion: String(currentVersion || ''),
    hasUpdate: newer && !!asset,
    assetMissing: newer && !asset,
    notes: String(release.body || '').trim().slice(0, 600),
    url: release.html_url || `https://github.com/${repo}/releases/latest`,
    asset,
  };
}

// 单次下载（支持从已有字节位置续传）
async function downloadOnce(url, dest, options) {
  let existing = 0;
  try { existing = fs.statSync(dest).size; } catch (_) {}
  const extraHeaders = existing > 0 ? { Range: `bytes=${existing}-` } : {};
  const res = await httpsRequest(url, { ...options, extraHeaders, timeout: 60000 });
  if (res.statusCode === 416) {
    res.resume();
    fs.rmSync(dest, { force: true });
    return 0;
  }
  if (res.statusCode !== 200 && res.statusCode !== 206) {
    res.resume();
    throw new Error(`下载失败（HTTP ${res.statusCode}）`);
  }
  const append = res.statusCode === 206 && existing > 0;
  const start = append ? existing : 0;
  const total = Number((res.headers['content-range'] || '').split('/').pop()) ||
    Number(res.headers['content-length']) + start || Number(options.assetSize) || 0;
  const out = fs.createWriteStream(dest, { flags: append ? 'a' : 'w' });
  await new Promise((resolve, reject) => {
    let received = start;
    res.on('data', (chunk) => {
      received += chunk.length;
      if (total && options.onProgress) {
        options.onProgress(Math.min(99, Math.round((received / total) * 100)));
      }
    });
    const fail = (err) => {
      out.destroy();
      reject(err);
    };
    res.on('aborted', () => fail(new Error('下载连接中断')));
    res.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => {
      if (total && received < total) reject(new Error('下载内容不完整'));
      else resolve(received);
    });
    res.pipe(out);
  });
  return total;
}

// 下载发布包，网络中断时自动断点续传
async function downloadAsset(asset, dest, token, onProgress, options = {}) {
  const useApi = !!(token || '').trim();
  const url = useApi ? asset.url : (asset.browser_download_url || asset.url);
  const accept = useApi ? 'application/octet-stream' : 'application/vnd.github+json';
  const expected = Number(asset.size) || 0;
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const size = await downloadOnce(url, dest, { token, accept, assetSize: expected, onProgress, ...options });
      if (expected && size && size !== expected) throw new Error('文件大小与预期不符');
      if (onProgress) onProgress(100);
      return dest;
    } catch (err) {
      if (attempt === 8) throw new Error(`下载失败：${err.message || err}`);
      await sleep(1000);
    }
  }
}

// 执行外部解压命令
function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let errText = '';
    child.stderr.on('data', (chunk) => { errText += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} 退出码 ${code}：${errText.slice(-300)}`));
    });
  });
}

// 解压发布包到临时目录
async function extractArchive(archive, dest, platform) {
  fs.mkdirSync(dest, { recursive: true });
  if (platform === 'win32') {
    const escape = (s) => s.replace(/'/g, "''");
    const command = `Expand-Archive -LiteralPath '${escape(archive)}' -DestinationPath '${escape(dest)}' -Force`;
    await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
  } else if (platform === 'darwin') {
    await runCommand('ditto', ['-x', '-k', archive, dest]);
  } else {
    await runCommand('tar', ['-xzf', archive, '-C', dest]);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 在独立进程里等待旧程序退出后替换文件并重启
async function applyUpdate(config) {
  const { waitPid, staging, targetDir, exePath, platform, appName, cleanup } = config;
  let alive = true;
  for (let i = 0; i < 80; i++) {
    alive = true;
    try {
      process.kill(waitPid, 0);
    } catch (err) {
      alive = err.code === 'EPERM';
    }
    if (!alive) break;
    await sleep(250);
  }
  if (alive) throw new Error('旧进程未能及时退出');
  await sleep(300);

  if (platform === 'darwin') {
    const bundle = path.resolve(exePath, '../../..');
    const oldBundle = `${bundle}.old`;
    const newBundle = path.join(staging, `${appName}.app`);
    fs.rmSync(oldBundle, { recursive: true, force: true });
    if (fs.existsSync(bundle)) fs.renameSync(bundle, oldBundle);
    fs.renameSync(newBundle, bundle);
    fs.rmSync(oldBundle, { recursive: true, force: true });
  } else {
    // 文件可能短暂被占用，逐个复制并重试
    for (const name of fs.readdirSync(staging)) {
      const src = path.join(staging, name);
      const dst = path.join(targetDir, name);
      let done = false;
      for (let i = 0; i < 20 && !done; i++) {
        try {
          fs.rmSync(dst, { recursive: true, force: true });
          fs.cpSync(src, dst, { recursive: true, force: true });
          done = true;
        } catch (_) {
          await sleep(500);
        }
      }
      if (!done) throw new Error(`替换文件失败：${name}`);
    }
  }

  for (const file of cleanup || []) {
    try { fs.rmSync(file, { recursive: true, force: true }); } catch (_) {}
  }

  if (platform === 'darwin') {
    const bundle = path.resolve(exePath, '../../..');
    spawn('open', ['-a', bundle], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn(exePath, [], { cwd: targetDir, detached: true, stdio: 'ignore' }).unref();
  }
}

// 以独立 Node 模式运行时执行文件替换
if (process.argv[2] === '--apply-update') {
  const configPath = process.argv[3];
  try {
    applyUpdate(JSON.parse(fs.readFileSync(configPath, 'utf8')))
      .catch((err) => {
        console.error('自动更新替换失败：', err);
        process.exit(1);
      });
  } catch (err) {
    console.error('读取更新配置失败：', err);
    process.exit(1);
  }
}

module.exports = {
  DEFAULT_REPO,
  parseRepo,
  compareVersions,
  checkUpdate,
  downloadAsset,
  extractArchive,
};
