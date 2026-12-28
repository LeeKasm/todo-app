/**
 * 基于 Git 仓库（GitHub Releases）的自动更新模块
 * 负责检查版本、下载对应平台安装包、解压并替换重启
 */
// Electron 对 fs 打了 asar 只读补丁，写入 app.asar 会报 Invalid package；优先使用未打补丁的 original-fs
let fs;
try { fs = require('original-fs'); } catch (_) { fs = require('fs'); }
const crypto = require('crypto');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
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

// 解析 ZIP 文件名，兼容 UTF-8 标志与 Windows 中文编码
function decodeZipName(buf, utf8Flag) {
  const utf8 = buf.toString('utf8');
  if (utf8Flag || !utf8.includes('\ufffd')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch (_) { return utf8; }
}

// 纯 Node 解压 ZIP，避免 Windows 调用 PowerShell 被安全软件拦截
function unzipZip(archive, dest) {
  const buf = fs.readFileSync(archive);
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP 格式无效：未找到目录结束记录');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const root = path.resolve(dest);
  fs.mkdirSync(root, { recursive: true });

  for (let i = 0; i < count; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('ZIP 中央目录损坏');
    }
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = decodeZipName(buf.subarray(offset + 46, offset + 46 + nameLen), !!(flags & 0x800));
    const isDir = name.endsWith('/') || ((buf.readUInt32LE(offset + 38) >>> 16) & 0x10) !== 0;
    offset += 46 + nameLen + extraLen + commentLen;

    const target = path.resolve(root, name);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`ZIP 包含非法路径：${name}`);
    }
    if (isDir) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏');
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) content = data;
    else if (method === 8) content = zlib.inflateRawSync(data);
    else throw new Error(`不支持的 ZIP 压缩方式：${method}`);
    if (content.length !== uncompSize) throw new Error(`ZIP 文件损坏：${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

// 解压发布包到临时目录
async function extractArchive(archive, dest, platform) {
  fs.mkdirSync(dest, { recursive: true });
  if (platform === 'win32') {
    unzipZip(archive, dest);
  } else if (platform === 'darwin') {
    await runCommand('ditto', ['-x', '-k', archive, dest]);
  } else {
    await runCommand('tar', ['-xzf', archive, '-C', dest]);
  }
}

// 计算文件哈希，用于跳过内容未变化的运行时文件，减少安全软件拦截与被占用风险
function fileHash(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (_) {
    return null;
  }
}

// 原地覆盖文件：不删除、不重命名，规避安全软件对 unlink/rename 的拦截，失败时用内存副本回滚
function replaceFile(src, dst) {
  const data = fs.readFileSync(src);
  let backup = null;
  if (fs.existsSync(dst)) {
    try { backup = fs.readFileSync(dst); } catch (_) {}
  }
  if (!backup) {
    fs.writeFileSync(dst, data);
    return;
  }
  const writeAll = (fd, buf) => {
    for (let off = 0; off < buf.length;) {
      off += fs.writeSync(fd, buf, off, Math.min(1024 * 1024, buf.length - off), off);
    }
    fs.ftruncateSync(fd, buf.length);
  };
  const fd = fs.openSync(dst, 'r+');
  try {
    writeAll(fd, data);
  } catch (err) {
    try { writeAll(fd, backup); } catch (_) {}
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

// 递归列出目录下所有文件的相对路径
function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 在独立进程里等待旧程序退出后替换文件并重启
async function applyUpdate(config) {
  const { waitPid, archive, staging, targetDir, exePath, platform, appName, cleanup, logPath, resultPath } = config;
  const log = (msg) => {
    try {
      if (logPath) fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
    } catch (_) {}
  };
  const writeResult = (payload) => {
    try {
      if (resultPath) fs.writeFileSync(resultPath, JSON.stringify({ ...payload, time: new Date().toISOString() }), 'utf8');
    } catch (_) {}
  };
  const failed = [];
  let blockedReason = '';
  try {
    // 解压放在独立辅助进程执行，避免安全软件拦截主程序写入 dll/exe 等文件
    if (archive) {
      log('开始解压更新包');
      await extractArchive(archive, staging, platform);
      log('解压完成');
    }
    log(`开始替换，等待旧进程 ${waitPid} 退出`);
    let alive = true;
    for (let i = 0; i < 160; i++) {
      alive = true;
      try {
        process.kill(waitPid, 0);
      } catch (err) {
        alive = err.code === 'EPERM';
      }
      if (!alive) break;
      await sleep(250);
    }
    if (alive) log('等待旧进程超时，仍尝试替换');
    await sleep(300);

    if (platform === 'darwin') {
      const bundle = path.resolve(exePath, '../../..');
      const oldBundle = `${bundle}.old`;
      const newBundle = path.join(staging, `${appName}.app`);
      fs.rmSync(oldBundle, { recursive: true, force: true });
      if (fs.existsSync(bundle)) fs.renameSync(bundle, oldBundle);
      fs.renameSync(newBundle, bundle);
      fs.rmSync(oldBundle, { recursive: true, force: true });
      log('已完成 macOS 应用包替换');
    } else {
      // 只覆盖内容不同的文件；Electron 运行时 dll 等未变化时直接跳过，避免触发安全软件
      const coreRel = path.join('resources', 'app.asar');
      const files = listFiles(staging).sort((a, b) => {
        const rank = (p) => p === coreRel ? 0 : (p.toLowerCase().endsWith('.exe') ? 2 : 1);
        return rank(a) - rank(b);
      });
      let coreOk = false;
      for (const rel of files) {
        const src = path.join(staging, rel);
        const dst = path.join(targetDir, rel);
        if (fs.existsSync(dst) && fileHash(src) === fileHash(dst)) continue;
        let done = false;
        let lastErr = null;
        for (let i = 0; i < 3 && !done; i++) {
          try {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            replaceFile(src, dst);
            done = true;
          } catch (err) {
            lastErr = err;
            if (i === 2) log(`替换 ${rel} 失败：${err.message}`);
            await sleep(400);
          }
        }
        if (done) {
          log(`已更新 ${rel}`);
          if (rel === coreRel) coreOk = true;
        } else {
          failed.push(rel);
          blockedReason = `文件写入被拦截：${rel}（${lastErr && lastErr.code || '未知错误'}）`;
        }
      }
      if (!coreOk && files.includes(coreRel)) throw new Error('核心程序 app.asar 替换失败');
      if (failed.length) log('以下文件未能替换：' + failed.join(', '));
      log('已完成文件替换');
    }

    for (const file of cleanup || []) {
      try { fs.rmSync(file, { recursive: true, force: true }); } catch (_) {}
    }

    // 清除辅助进程的 Node 模式开关，否则新程序会以 Node 而非 Electron 图形界面启动
    const launchEnv = { ...process.env };
    delete launchEnv.ELECTRON_RUN_AS_NODE;
    delete launchEnv.NODE_OPTIONS;
    const launch = (attempt) => {
      if (platform === 'darwin') {
        return spawn('open', ['-a', path.resolve(exePath, '../../..')], { detached: true, stdio: 'ignore', env: launchEnv });
      }
      // 直接启动优先；若被安全软件临时拒绝，后几轮改用系统 start 作为备用通道
      if (attempt >= 6 && attempt < 9) {
        return spawn('cmd.exe', ['/c', 'start', '', `"${exePath}"`], {
          cwd: targetDir, stdio: 'ignore', env: launchEnv, windowsHide: true,
        });
      }
      return spawn(exePath, [], { cwd: targetDir, stdio: 'ignore', env: launchEnv });
    };

    log('正在重启新版本');
    let retries = 0;
    let started = false;
    let lastLaunchFailure = '';
    const start = () => {
      if (started || retries >= 6) return;
      const attempt = retries++;
      const child = launch(attempt);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        started = true;
        log('新版本已启动');
      }, 3000);
      const onFailure = (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        lastLaunchFailure = msg;
        log(msg);
        if (!started && retries < 6) setTimeout(start, 2000);
      };
      child.on('error', (err) => onFailure(`启动新版本失败：${err.message}`));
      child.on('exit', (code) => {
        if (code === 0) { settled = true; clearTimeout(timer); started = true; return; }
        onFailure(`新版本进程退出（code=${code}）`);
      });
      child.unref();
    };
    start();
    log('重启命令已发出');
    // 辅助进程驻留，覆盖安全软件短暂拦截后的重试窗口
    await sleep(14000);
    if (started) {
      try { if (resultPath) fs.rmSync(resultPath, { force: true }); } catch (_) {}
    } else {
      const reason = blockedReason || lastLaunchFailure || '新版本未能启动';
      const blocked = /code=5|拒绝访问|EPERM|EACCES|EBADF|EBUSY|被拦截/i.test(reason);
      log(`重启未完成：${reason}${blocked ? '（疑似安全软件拦截）' : ''}`);
      writeResult({ ok: false, blocked, reason, failed });
    }
  } catch (err) {
    log(`替换失败：${err.message || err}`);
    writeResult({ ok: false, blocked: true, reason: err.message || String(err), failed });
    throw err;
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
