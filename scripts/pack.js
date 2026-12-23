/**
 * 跨平台打包脚本：node scripts/pack.js <platform> <arch>
 * 支持 win32 / darwin / linux × x64 / arm64，产物统一输出到 dist/todo-task-desk-<系统名>-<arch>
 */
const fs = require('fs');
const path = require('path');
const packager = require('@electron/packager');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

const platform = process.argv[2] || process.platform;
const arch = process.argv[3] || process.arch;

const ICONS = {
  win32: 'assets/icon.ico',
  darwin: 'assets/icon.icns',
  linux: 'assets/icon.png',
};

const OS_NAMES = {
  win32: 'windows',
  darwin: 'macos',
  linux: 'linux',
};

const IGNORE = [
  /^\/dist($|\/)/,
  /^\/\.github($|\/)/,
  /^\/\.git($|\/)/,
  /^\/scripts($|\/)/,
  /^\/assets\/make_icon\.py$/,
  /^\/.*\.miora$/,
  /^\/.*\.log$/,
];

async function main() {
  const icon = ICONS[platform];
  if (!icon) throw new Error(`Unsupported platform: ${platform}`);
  if (!fs.existsSync(path.join(ROOT, icon))) {
    throw new Error(`Missing icon for ${platform}: ${icon}`);
  }

  const out = path.join(ROOT, 'dist');
  const results = await packager({
    dir: ROOT,
    name: pkg.productName,
    platform,
    arch,
    icon,
    out,
    overwrite: true,
    asar: true,
    prune: true,
    ignore: IGNORE,
  });

  const target = path.join(out, `todo-task-desk-${OS_NAMES[platform]}-${arch}`);
  const produced = results[0];
  if (produced && path.resolve(produced) !== path.resolve(target)) {
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(produced, target);
  }
  console.log(`Packed ${platform}-${arch} -> ${target}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
