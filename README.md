# 待办任务 · 桌面悬浮待办清单

一款为**日常办公需求**设计的 Windows 桌面悬浮待办清单：把零散的工作事项、临时安排、会议跟进集中放在屏幕一角的常驻小面板里，随时记录、勾选完成、拖动排序，不必切换到浏览器或厚重的项目管理工具。面板默认半透明、可置顶、可锁定，不打断当前工作；误删的任务会进入内置回收站，7 天后才自动清空。

## 快速使用

1. **启动**：从 [Releases](https://github.com/LeeKasm/todo-app/releases) 下载对应系统的安装包，解压后直接运行（便携版，无需安装，整个文件夹可复制到任意位置）：
   - Windows：`todo-task-desk-v<版本>-windows-x64.zip` / `windows-arm64.zip` → 运行 `待办任务.exe`
   - macOS：`todo-task-desk-v<版本>-macos-x64.zip` / `macos-arm64.zip` → 把 `待办任务.app` 拖入「应用程序」（未签名，首次打开需右键 →「打开」）
   - Ubuntu / Linux：`todo-task-desk-v<版本>-linux-x64.tar.gz` / `linux-arm64.tar.gz` → 解压后运行 `./待办任务`（GNOME 桌面若托盘图标不显示，需安装 `libayatana-appindicator3-1` 及 AppIndicator 扩展）
2. **添加待办**：在顶部输入框输入内容，按 `Enter` 或点击蓝色 `+`，新事项排在最前。
3. **标记完成**：点击条目左侧圆圈即可勾选完成（文字置灰加删除线），再点一次取消完成。
4. **修改内容**：双击待办文字进入行内编辑，`Enter` 保存、`Esc` 取消。
5. **调整顺序**：按住任意条目上下拖动，出现蓝色插入线后松开即完成重排。
6. **删除与找回**：点击条目右侧垃圾桶移入回收站（可点「撤销」立即恢复）；右上角回收站图标中可恢复、彻底删除或清空，条目显示剩余保留天数，超过 7 天自动清除。
7. **锁定与外观**：左上角锁图标锁定后禁止拖动和调整大小；齿轮图标打开外观设置，可调节透明度、显示/隐藏标题栏、开机自启、窗口置顶；按 `Esc` 可快速切换标题栏显示/隐藏。隐藏标题栏后，右下角 LOGO 旁会出现小齿轮，可从托盘或此处重新打开设置。
8. **自动更新**：在「外观与更新设置」中可开关「启动时检查更新」，并填写 Git 仓库地址（默认 `https://github.com/LeeKasm/todo-app`）。开启后每次启动会从该仓库的最新 Release 检查版本，发现新版本时弹窗提示并展示更新说明；点击「立即升级」后后台下载对应系统与架构的安装包、解压替换并自动重启。公开仓库无需令牌；若指向私有仓库，可在设置里填写 GitHub 访问令牌。也可通过「检查」按钮或托盘右键「检查更新」手动触发。
9. **老板键**：在「外观与更新设置」中可设置全局显示/隐藏快捷键，默认 `Alt+1`，无论当前焦点在哪个程序都能一键隐藏或呼出面板。点击输入框后直接按下组合键即可录制，也可手动输入（如 `Ctrl+Shift+1`），点「默认」恢复 `Alt+1`，清空输入框可关闭老板键。
10. **托盘操作**：右下角托盘绿色 LOGO 单击可显示/隐藏面板；右键菜单提供「显示/隐藏窗口」「外观设置」「面板归位」「检查更新」「退出程序」。
   - 面板右上角红色 `×` **只是隐藏到托盘**，程序仍在后台运行；
   - 真正关闭程序请右键托盘图标 →「退出程序」。
11. **面板归位**：窗口被拖乱或尺寸异常时，右键托盘 →「面板归位」，一键回到主屏右侧默认位置与大小。

## 数据保存

所有待办、回收站与外观设置保存在本机：

```
%APPDATA%\待办任务\todo-data.json
```

无需联网，不上传任何内容。

## 开发与构建

```bash
npm ci                                  # 安装依赖
npm run start                           # 开发模式运行
npm run pack                            # 打包 Windows x64 便携版到 dist/todo-task-desk-windows-x64
npm run pack:target -- darwin arm64     # 打包指定平台与架构（win32/darwin/linux × x64/arm64）
```

首次安装如网络较慢，可使用国内镜像：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm ci
```

## 自动发布到 Release

推送到 `main` 分支即自动发布：CI 按已有 `v*` 标签递增补丁版本号（无标签时从 `v1.0.0` 开始）、自动打标签并同步 `package.json` 版本，然后并行在 Windows / macOS / Ubuntu 构建机打包 6 个目标并上传到同一个 Release：

| 平台 | 架构 | 产物 |
|---|---|---|
| Windows | x64 / arm64 | `todo-task-desk-v<版本>-windows-<架构>.zip` |
| macOS | x64 (Intel) / arm64 (Apple Silicon) | `todo-task-desk-v<版本>-macos-<架构>.zip` |
| Ubuntu / Linux | x64 / arm64 | `todo-task-desk-v<版本>-linux-<架构>.tar.gz` |

也可以推送指定 `v*` 标签（如 `git tag v1.0.1 && git push origin v1.0.1`），或在 GitHub 仓库 **Actions → Release → Run workflow** 手动指定版本号触发。
