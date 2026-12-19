<img src="assets/icon.svg" width="64" height="64" alt="">

# Embedded Syncthing for Obsidian

把 [Syncthing](https://syncthing.net) 直接内嵌进 Obsidian：**装好插件 → 添加对端设备 → 自动开始同步**。不需要在本地配置任何路径，也不需要单独打开 Syncthing，体验类似 Obsidian Sync，但数据点对点传输、不经过任何云端。

> English summary at the end.

## 它做了什么

| 你要做的 | 插件自动完成的 |
| --- | --- |
| 安装并启用插件 | 找到本机已安装的 Syncthing（或自动下载官方版本并校验 SHA-256），为**当前仓库**启动一个私有的 Syncthing 实例 |
| — | 把仓库本身注册为 Syncthing 文件夹（文件夹 ID 由仓库名生成，如 `obsidian-my-notes`），设置版本历史、忽略规则 |
| 在另一台设备上输入本机设备 ID | 对端连接后弹窗确认；接受后双方自动共享同一个仓库并开始同步 |
| 编辑笔记 | 修改后约 1 秒内通知 Syncthing 扫描，变更通常几秒内到达其他设备 |

- 每个仓库有独立的 Syncthing 身份、端口和数据库，存放在仓库**之外**：
  - macOS：`~/Library/Application Support/obsidian-embedded-syncthing/`
  - Linux：`~/.local/share/obsidian-embedded-syncthing/`
  - Windows：`%LOCALAPPDATA%\obsidian-embedded-syncthing\`
- 状态栏图标：✓ 已同步 / ⟳ 同步中（带进度）/ 等待设备 / 已暂停 / 出错，点击打开状态面板（含设备 ID 二维码）。
- 默认**不同步**：`.obsidian/workspace*.json`（窗口布局）、`.trash/`、`.DS_Store` 等，以及本插件的 `data.json`（设备本地设置）。其余 `.obsidian` 配置（主题、插件、快捷键）默认同步，可关闭。
- 冲突：两台设备同时修改同一笔记时，Syncthing 会保留 `*.sync-conflict-*` 副本；命令“显示同步冲突”可并排打开、选择保留哪一版。
- 版本历史：默认“阶梯式”版本保留 30 天（`.stversions/`），可改为回收站 / 简易 / 关闭。

## 安装

**从 Release 安装（推荐）**：在 [Releases](https://github.com/chrono-yanweiye/obsidian-syncthing/releases/latest) 下载 `main.js`、`manifest.json`、`styles.css`，放到 `<仓库>/.obsidian/plugins/embedded-syncthing/`。也可以用 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 添加 `chrono-yanweiye/obsidian-syncthing`。无头服务器下载同一 Release 中的 `headless.cjs`（需要 Node.js ≥ 18）。

**从源码构建**：

```bash
npm install
npm run build
npm run install-plugin -- /path/to/your/vault   # 复制 main.js / manifest.json / styles.css
```

然后在 Obsidian → 设置 → 第三方插件 中启用 **Embedded Syncthing**（或 `obsidian plugin:enable id=embedded-syncthing`）。

仅支持桌面端（macOS / Windows / Linux）。移动端无法运行 Syncthing 进程，见下文“手机”。

## 三种同步方式

### 1. Obsidian ↔ Obsidian（插件）

1. 两台电脑都安装并启用插件。
2. 在 A 上：状态面板 / 设置 → **添加设备**，粘贴 B 的设备 ID。
3. B 上弹出“新设备请求同步” → **添加设备**。完成。

两台设备的仓库名相同时，文件夹 ID 自动一致；仓库名不同时，B 会弹出“加入共享仓库？”，确认后即并入同一仓库。

### 2. 官方 Syncthing 客户端（没有 / 无法安装 Obsidian 的机器，如 NAS、服务器、安卓）

1. 在官方 Syncthing 中“添加远程设备”，填入插件设备的 ID（插件状态面板可复制或扫码）。
2. 在插件端接受该设备（或在插件里主动添加该设备）。
3. 官方 Syncthing 会提示“设备 X 想共享文件夹 *仓库名*（ID `obsidian-…`）”，接受并选择存放路径即可。
4. 建议把插件设置里“复制忽略规则”（或 `obsidian embedded-syncthing:ignores`）的内容粘贴到该文件夹的忽略列表，避免同步窗口布局等设备相关文件。

### 3. Obsidian CLI（Obsidian ≥ 1.12，在设置中启用 CLI）

```bash
obsidian embedded-syncthing                       # 同步状态
obsidian embedded-syncthing:id                    # 本机设备 ID
obsidian embedded-syncthing:add id=XXXXXXX-... name=Laptop
obsidian embedded-syncthing:pending               # 待确认的设备 / 文件夹
obsidian embedded-syncthing:accept id=XXXXXXX-...
obsidian embedded-syncthing:join folder=obsidian-notes
obsidian embedded-syncthing:wait timeout=120      # 阻塞直到同步完成（适合脚本）
obsidian embedded-syncthing:devices format=json
obsidian embedded-syncthing:conflicts
obsidian embedded-syncthing:pause | :resume | :rescan | :restart | :log
```

多个仓库时加 `vault=<仓库名>`。所有命令见 `obsidian help`。

### 4. 无头服务器（没有 Obsidian 图形界面的 Linux 等）

`npm run build` 还会生成 `dist/headless.cjs`：与插件完全相同的同步内核（同一套进程管理、仓库文件夹、忽略规则、配对逻辑），并与插件共用仓库里的 `.obsidian/plugins/embedded-syncthing/data.json`。

```bash
node dist/headless.cjs serve  --vault ~/Notes            # 前台运行（可交给 systemd 管理）
node dist/headless.cjs id     --vault ~/Notes
node dist/headless.cjs add    PKVVDFU-... --name nas --vault ~/Notes
node dist/headless.cjs pending / accept <ID> / join <folder> / status / wait / conflicts
```

`serve --accept-devices` 会自动接受新设备（仅在可信网络中使用）；`--data-dir` 可指定 Syncthing 二进制与实例数据的存放位置（也可用环境变量 `EMBEDDED_SYNCTHING_DIR`）。

## 已经在用官方 Syncthing？（外部模式）

设置 → 高级 → **Syncthing 实例** 选“外部”，点“检测”自动读取本机 Syncthing 的地址和 API 密钥。插件会直接接管该 Syncthing 中已同步此仓库的文件夹（按路径识别，不会重复创建），并且不修改任何全局选项。

如果仓库里已有 `.stfolder` 而插件从未管理过它，插件会先询问，避免两个 Syncthing 同时同步同一目录。

## 手机

- **Android**：使用官方 Syncthing（或 Syncthing-Fork），按“官方客户端”方式把文件夹放到 Obsidian 仓库目录即可。
- **iOS**：插件无法在 iOS 上运行 Syncthing；可使用第三方 Syncthing 客户端（如 Möbius Sync）按官方客户端方式同步。

## 安全说明

- 设备间通信由 Syncthing 端到端加密（TLS 1.3），只有你明确添加/接受的设备才能同步。
- 内嵌实例的管理界面只监听 `127.0.0.1` 的随机端口，使用随机 API 密钥（保存在实例目录的 `instance.json`，权限 600）；管理界面本身未设置用户名密码（与官方 Syncthing 默认相同）。
- 内嵌实例会关闭 Syncthing 的使用统计、崩溃上报与自动升级；可执行文件由插件按需更新（设置 → 高级 → 下载/更新）。
- 下载的官方二进制会校验发布页 `sha256sum.txt.asc` 中的 SHA-256（未校验 PGP 签名）。

## 开发

```
src/
  main.ts                 插件入口：生命周期、命令、状态、文件事件
  cli.ts                  Obsidian CLI 处理器
  settings.ts / i18n.ts   设置、中英文界面
  syncthing/
    client.ts             Syncthing REST 客户端（Node http，可中断长轮询）
    process.ts            内嵌进程管理：端口、API 密钥、孤儿进程接管、进程组信号
    binary.ts             二进制查找 / 下载 / 校验
    paths.ts / detect.ts  数据目录、本机官方 Syncthing 检测
  sync/
    controller.ts         仓库文件夹、设备、忽略规则、待处理请求、事件循环（不依赖 Obsidian，可测试）
    status.ts             状态聚合（已同步/同步中/离线…）
    ignores.ts folderId.ts conflicts.ts
  ui/                     状态栏、设置页、弹窗
```

```bash
npm test                                  # 单元测试
npm run test:integration                  # 真实 Syncthing 进程端到端测试（需本机有 Syncthing）
RUN_DOWNLOAD_TEST=1 npm run test:integration   # 额外测试联网下载与校验
```

---

## English summary

Embedded Syncthing runs a private Syncthing instance per vault inside Obsidian (desktop), registers the vault as a Syncthing folder automatically and keeps a live status in the status bar. Users only exchange device IDs — no paths or separate Syncthing setup. Devices without Obsidian can join with the official Syncthing app by accepting the offered folder; everything is also scriptable through the Obsidian CLI (`obsidian embedded-syncthing:*`). An external mode drives an already-running Syncthing instead. Build with `npm run build`; install with `npm run install-plugin -- <vault>`.
