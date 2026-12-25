# WorkBuddy fnOS FPK Builder

把腾讯官方 WorkBuddy **Linux x64 deb** 自动重新打包成飞牛 fnOS 可安装的 `.fpk`。

这个仓库只包含「飞牛适配层」——真正的 Electron 运行时不入库，而是在构建时从官方更新接口下载、校验、解包后与适配层组装。这样既避免把几百 MB 的二进制提交到 GitHub，也能在官方发新版后自动跟版出包。

仓库内**全部是文本文件**：PNG 图标以 base64 存在 `tools/binaries/icons.json`，`fnpack` 打包工具由 `scripts/restore-binaries.sh` 从飞牛官方 CDN 下载并按 sha256 校验（GitHub 文件内容接口只接受文本，无法直接提交二进制）。

## 为什么需要它

飞牛应用中心里的 WorkBuddy 是第三方手动安装的 FPK（`versionID=0`、`upgrade=false`），系统不会推送更新。官方 Linux 版已经更新到 5.11.x，而 fnOS 适配版停留在 5.6.2。本项目把「官方运行时」与「fnOS 适配层」解耦，让升级变成一次自动构建。

## 目录结构

```
.
├── app/
│   ├── adapter/               # 实际打包进 FPK 的适配层（由 build.sh 使用）
│   │   ├── daemon-entry.cjs   # Node 版 daemon 启动器
│   │   ├── server.mjs         # fnOS 侧 Web/JSON-RPC 适配服务端
│   │   ├── shim.js            # 注入 index.html 的浏览器端 shim
│   │   ├── wss-proxy.cjs      # WebSocket(S) 代理
│   │   └── sandbox-guard.sh   # 沙箱守护
│   ├── ui/                    # 飞牛桌面 iframe 入口配置
│   │   ├── config             # 含 ${wizard_path} 桌面入口 URL
│   │   └── images/            # icon_64.png / icon_256.png（还原脚本生成，不入库）
│   └── config/                # 随运行时一起安装的应用内配置（privilege / resource）
├── cmd/                       # fnOS 生命周期脚本
│   ├── main                   # start / stop / status
│   ├── install_init / install_callback
│   ├── upgrade_init / upgrade_callback
│   ├── uninstall_init / uninstall_callback
│   ├── config_callback
│   ├── watchdog               # 进程守护
│   ├── sandbox-guard.sh / sandbox-doctor.sh
│   └── wb-sandbox-keepalive.sh
├── config/                    # fnOS 应用权限与资源共享声明
├── wizard/                    # 安装向导（config / install / uninstall）——必须保留
├── scripts/
│   ├── extract_asar.py        # 无 Electron 环境下解包 app.asar
│   ├── unpack_deb.py          # 纯 Python 解包 deb（Windows / 缺 ar+xz 时）
│   ├── fix_fpk.py             # 修正 fnpack 在 Windows 下丢失的权限位与反斜杠 symlink
│   └── restore-binaries.sh    # 下载校验 fnpack + 从 base64 还原 PNG 图标
├── tools/
│   └── binaries/
│       └── icons.json         # PNG 图标的 base64 文本（供 CI 还原）
├── manifest                   # fnOS 应用清单
├── ICON.PNG / ICON_256.PNG    # 还原脚本生成，不入库（见 .gitignore）
├── build.sh                   # 一键构建入口
└── .github/workflows/
    ├── build-fpk.yml          # 每日检查官方版本并自动出包、发 Release
    └── verify-release.yml     # 校验已发布 FPK 的结构与离线启动冒烟
```

## 构建方式

### GitHub Actions（推荐）

推送到 `main` 分支后自动构建；工作流还会每天 02:00 UTC 检查官方更新接口，发现新版本即重新出包并发布到 Releases。也可以在 Actions 页面手动触发。

产物为未签名的 `.fpk`，位于对应 Release 的附件中。

### 本地构建

需要 `curl`、`python3`、`binutils`（`ar`）、`xz-utils`（`tar -xJf`）、`tar`。二进制资产由还原脚本准备：

```bash
./scripts/restore-binaries.sh   # 下载校验 fnpack + 还原 PNG 图标
./build.sh
```

`fnpack` 从 `https://static2.fnnas.com/fnpack/fnpack-1.3.3-linux-amd64` 下载，sha256 与飞牛系统内置版本一致；可用 `FNPACK_URL` / `FNPACK_SHA256` 覆盖。GitHub Actions 会自动先跑还原脚本，无需手动操作。

脚本会：

1. 查询 `https://www.workbuddy.cn/v2/update?platform=workbuddy-linux-x64-deb` 获取最新版本、下载地址和 SHA-256；
2. 下载并校验官方 deb；
3. 解包 deb 中的 `app.asar` 到 `runtime/`（系统 Node 无法直接 `require` asar 内文件）；
4. 合并 `app.asar.unpacked` 里的原生模块；
5. 组装完整 FPK 工程并调用 `fnpack build --nosign`；
6. 输出 `_build/WorkBuddy-fnOS-<version>.fpk`。

> 版本说明：官方构建号是 4 段（如 `5.11.8.45417984`），而实测 fnpack **只接受纯 `x.y.z`**（连帮助里写的 `-r` 后缀也会报 Invalid version）。构建脚本会取前三段作为 FPK 版本（`5.11.8`），并把完整构建号写入 `changelog`，不会丢失版本信息。

## 安装

在飞牛应用中心选择「手动安装」并上传生成的 `.fpk`。

- 未签名包会显示安全提示，属正常现象；不能提交到官方应用商店。
- 升级前请备份 `/vol3/@appdata/workbuddy`（登录态、工作区、token 都在里面）。
- 首次安装需要 Node.js v22 应用（`manifest` 里已声明依赖 `nodejs_v22`）。
- **安装向导会要求填写「访问令牌」**（8–64 位字母/数字/下划线/中划线）。这个值决定桌面入口 URL（`ui/config` 里的 `/${wizard_path}` 由 fnOS 替换），也写入 `etc/token` 作为服务端鉴权令牌。覆盖升级请填**原来的令牌**，否则桌面图标会指向新地址、旧链接失效；可在 `/vol3/@appdata/workbuddy/etc/token` 查看当前值。
- **`wizard/` 三个文件（config / install / uninstall）必须保留**。若 wizard 为空，安装时没有令牌输入项，`${wizard_path}` 不会被替换，桌面入口 URL 生成失败 —— 表现就是「安装后打不开」。

## 已知适配点

从 5.6.2 升级到 5.11.x 时，适配层与构建脚本做了以下几处兼容处理：

1. **daemon 入口位置**：新版把 `main/daemon-app-server-entry.js` 打进了 `app.asar`，构建时通过 `extract_asar.py` 解包回磁盘，保持适配层 `daemon-entry.cjs` 的加载路径不变。
2. **SQLite 依赖**：新版移除了 `better-sqlite3` 原生模块，改用 Node 内置 `node:sqlite`（`main/sqlite.js`）。`cmd/install_callback` 已放宽校验，两种布局都能安装。
3. **安装向导（wizard）**：`fnpack create` 生成的 `wizard/` 是空目录，而 `ui/config` 的 URL 依赖 `wizard_path` 变量。构建时必须从已安装应用复制 `wizard/config`、`install`、`uninstall`，否则桌面入口打不开。
4. **首屏 seed**：5.11.x 的 `index.html` 会用 `wb-seed://seed/...` 自定义协议注入首屏快照（Electron scheme）。官方对 web 构建有「token 缺失静默降级骨架屏」处理，不阻塞主流程；适配层 `server.mjs` 只注入 `/_wb/shim.js`，无需额外改动。
5. **内置浏览器显示空白**：桌面版把「内置浏览器」的网页交给 Electron 主进程的 BrowserView 渲染，渲染层只通过 `window.__wbBrowserTabs.invoke(req)` / `layout(req)` 与主进程通信。fnOS 里不存在 Electron BrowserView：早期适配层只回一个空 snapshot（为了避免 `SessionBrowserViewProvider` 读 `snapshot().revision` 把整棵 React 树崩掉），结果是点「打开浏览器」没有反应、面板一片空白。现在 `app/adapter/shim.js` 完整实现这套协议（`snapshot` / `new` / `open` / `import-preview` / `select` / `navigate` / `update-url` / `reload` / `back` / `forward` / `close` / `close-session` / `bind-group` / `adopt`），并按 `layout()` 传来的 bounds 挂一个 fixed 的 `iframe` 承载网页内容，容器尺寸由 MutationObserver 监听 `[data-native-browser-container]` 实测（渲染层未推 bounds 时也能自适应）；没有网址时填「在上方地址栏输入网址开始浏览」占位提示，而不是留纯白。
   - 注意：目标站点若声明 `X-Frame-Options` 或 CSP `frame-ancestors`，浏览器会拒绝在 iframe 里加载它 —— 这属于对方站点的策略，适配层无法绕过，表现为该站点空白；这类页面请改用「在系统浏览器中打开」。

## 风险提示

- 官方 RunTime 与 fnOS 适配层并非同一发布体系，跨大版本升级后需在真机上验证模型页、登录态、工作区读写等核心功能。
- 本项目为社区适配，非腾讯官方发布；使用官方运行时须遵守其软件许可。
