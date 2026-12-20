<p align="right">
   <a href="./headless-agent.md">EN</a> | <strong>简</strong> | <a href="./headless-agent.zh-TW.md">繁</a>
</p>

# Headless Agent

Headless agent 可以独立于桌面小组件运行采集。它扫描本机上的 AI 工具，把用量摘要发送到 hub，让这台机器在所有已连接的 widget 里显示为一台设备。

在源码目录执行 `npm run tm` 可选择或启动角色。用 `npm run tm -- setup` 切换角色，`npm run tm -- settings` 修改当前角色的设置。源码版会读取项目的 `.env`，Hub 默认使用 `data/devices.sqlite`。直接执行 `npm run hub` 会直接启动 Hub 并沿用已保存的 Hub 设置，在交互式终端打开仪表板。可用 `npm run hub -- --plain` 查看纯文本日志，重定向输出时也会自动使用纯文本。

使用 `npm install -g token-monitor-cli` 安装 CLI。未保存角色时，`tm` 和 `npm run tm` 根据 Agent 设置或 Hub 网址识别 Agent，根据 Hub 监听地址、端口、数据文件路径或非空的默认数据库识别 Hub。两者都有或都没有时，会在终端提示选择。仅有密钥不足以判断角色。下方源码示例中的 `npm run agent --` 或 `npm run --silent agent --` 可换成 `tm`。安装版不读取工作目录的 `.env`。

用 `tm setup` 选择 Agent、Hub 或 Agent + Hub，之后运行 `tm` 会启动已保存的角色。组合模式会将用量同步到本机 Hub，按 Tab 切换仪表板，按 q 同时停止两者。

运行 `tm settings` 可逐项修改当前角色的设置，选择 **Save changes** 后重新启动即可生效。高级选项包括文件监听、额度、用量历史、项目统计、会话归档、Windows 上的 WSL 扫描及 Hub 数据库路径。同步会话标题需要 Hub 允许和设备同意，两者默认都关闭。组合模式下，`TOKEN_MONITOR_SYNC_SESSION_TITLES` 会同时覆盖两个开关。

通过 npm 全局安装后，可用 `tm update --check` 查询版本。先停止 Agent 和 Hub，再运行 `tm update` 一并更新，完成后重新启动。设置 `TOKEN_MONITOR_UPDATE_CHECK=0` 可停用终端仪表板的自动更新检查。

### 从 Git 版本切换到 npm 版

更新原来的 Git 目录后，可以照常启动并沿用该目录的 `.env`。切换到 npm 版时，请先停止旧 Agent，并将原有环境变量传给新进程，包括自定义的 `TOKEN_MONITOR_SHARED_DIR`。同一用户、相同数据目录会共享 Agent 状态。沿用原来的 Hub 地址和设备 ID，就能接续同一条设备记录。

npm 版不会自动复制 Hub 数据库。首次启动前，请先备份数据文件并保留原来的标题同步设置。关闭标题同步启动 Hub 会清除已保存的标题。请先阅读[完整迁移步骤](headless-agent.md#switching-from-a-git-checkout)。

请先停止旧 Hub，沿用原来的连接和验证设置，再运行 `tm hub --dataFile "/原来的项目目录/data/devices.sqlite"`。请换成实际的绝对路径。如果每次都要使用这个文件，请在服务或终端环境设置 `TOKEN_MONITOR_DATA_FILE`。

## 什么时候需要

- 服务器、SSH 主机等会用 AI 工具、但不运行桌面 widget 的机器。
- 在 WSL 内采集 Windows widget 无法可靠读取的 SQLite 工具。请按照 [WSL SQLite 用量配置指南](wsl-sqlite-setup.zh-CN.md)操作，它在本指南之上补充了 WSL 专属步骤。

已经运行 widget 的机器不需要 agent：开启多设备同步后，widget 会自动上报本机用量。iCloud Drive 同步仅供 widget 使用，不接受 agent。

**同一用户环境一次只能运行一个采集器。** 启动 Agent 前请完全退出桌面小工具。要改用小工具，请先停止 Agent 服务和定时任务。`once`、`preview` 和 `--dry-run` 都会启动扫描，也受此限制。`setup`、`doctor` 和独立 Hub 可以同时运行。使用相同的数据目录即可保留历史数据。旧版无法保证互斥，请先停止旧版并更新两端。

### 通过 SSH 连接桌面应用

在远程服务器上，可以运行仅监听本机的 Hub，再通过手动 SSH 隧道连接桌面应用（请在可信的电脑与服务器之间使用；桌面应用也会上传本机用量）。

1. 在服务器上停止现有采集器，以运行 AI 工具的用户身份执行 `tm setup`，选择 **Agent + Hub** → **This machine only**，保留端口 `17321` 并设置共享密钥。
2. 取消可能冲突的 `TOKEN_MONITOR_HOST`、`TOKEN_MONITOR_PORT`、`TOKEN_MONITOR_SECRET` 或 `TOKEN_MONITOR_SYNC_SESSION_TITLES` 环境变量覆盖（源码运行同时检查根目录 `.env`），然后运行 `tm`，确认 Hub 只监听 `127.0.0.1:17321`。
3. 在电脑上建立端口转发（将 `dev-host` 换成你的 SSH 目标）：

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17322:127.0.0.1:17321 dev-host
   ```

4. 在桌面应用打开 **设置 → 多设备同步 → 连接到 Hub**（若已配置其他 Hub，从 Hub 菜单选 **添加 Hub…**）。在 **Hub URL** 填入 `http://127.0.0.1:17322`，在 **密钥** 填入共享密钥，再点 **保存**。

停止 Hub 或关闭 SSH 前，请先完全退出桌面应用（**退出 Token Monitor**）并停止所有经隧道连接的客户端，先关闭 SSH 转发再停止 Hub。

## 前置条件

- Node.js 22.22.0 或更高版本及 npm。只有从源码安装才需要 Git。
- 一个 agent 能访问到的 hub：widget 内置 hub、Node hub 或 Cloudflare Worker（见 [多设备同步](../README.zh-CN.md#多设备同步)），并准备好它的 URL 与共享密钥。

## 从源码安装

```bash
node --version   # 必须是 v22.22.0 或更高
git clone https://github.com/Javis603/token-monitor.git
cd token-monitor
npm ci
```

`npm ci` 会安装上游 tokscale 包。第一次采集（包括 `preview` 或 `--dry-run`）时，会把其中的二进制替换为本平台固定版本的 tokscale 并校验 checksum；之后的运行会跳过下载。没有固定版本的平台会保留 npm 安装的二进制。

## 配置

运行 `npm run agent -- setup`，输入 Hub 地址、共享密钥和唯一的设备 ID，再选择默认工具或自行勾选。向导会先验证 Hub 访问权限再保存。首次在交互式终端运行 `npm run agent` 时，如果尚未配置 Hub，会打开向导。保存后再次运行即可同步。

向导会将密钥以**明文**连同配置保存在 agent 数据目录的 `agent-config.json` 中（Unix 权限 `0600`），请妥善保管。可重新运行 setup 修改配置。更换 Hub 地址不会沿用原有密钥。

设置后，在终端运行 `npm run agent` 即可开始采集和同步，并在原处显示主要工具和最近活动。空间足够时也会显示 Token 构成、用量前三名的工具和模型，以及有时间记录的最近会话，不显示标题或路径。消息数和活跃时间取自历史记录，无数据时显示“—”。按 `1` / `2` / `3` 或 ← / → 切换今天、本月及总计。最近活动始终显示最新采集和上传状态。费用按 API 价格估算，标有 `+ ?` 表示未计入缺少定价的 Token。按 `q` 或 Ctrl+C 会停止 Agent。若只需要文本日志，请用 `npm run agent -- run`。重定向输出及 CI 环境也会使用文本日志。

- `npm run agent -- doctor` 检查本地数据源、已安装的扫描器和 Hub 访问权限，不会上传用量或下载指定版本的扫描器。
- `npm run --silent agent -- preview` 输出单次 JSON 摘要，不会上传。
- `npm run agent -- run` 持续运行且不显示交互提示。`npm run agent -- once` 上传一次。`npm run agent -- --help` 列出所有命令。

自动部署可跳过向导，直接设置环境变量，或在项目根目录将 `.env.example` 复制为 `.env`。这些值会覆盖向导保存的配置。

```env
TOKEN_MONITOR_HUB_URL=https://token-monitor-hub.<your-subdomain>.workers.dev   # 或 http://<hub-ip>:17321
TOKEN_MONITOR_SECRET=你的共享密钥
TOKEN_MONITOR_DEVICE_ID=build-server
```

- `TOKEN_MONITOR_DEVICE_ID` 默认是主机名，必须在所有设备之间唯一：hub 会把相同 ID 当作同一台设备，后发送的记录会覆盖另一台。
- `TOKEN_MONITOR_CLIENTS` 列出要采集的工具（逗号分隔）。`.env.example` 已列出默认的工具，删掉不需要的即可。
- 额度所需的服务商凭据、代理设置以及其他所有选项，见 [`.env.example`](../.env.example) 与 [configuration.md](configuration.md#headless-agent--hub-env)。优先级为 CLI 参数 → 环境变量 → 向导配置 → 内置默认值。

无论从哪个目录启动，agent 都会读取 checkout 根目录下的 `.env`。

### 标题同步状态与迁移

标题同步默认关闭，需分别在 Hub 和 agent 上开启。agent 使用 `TOKEN_MONITOR_SYNC_SESSION_TITLES=1` 或 `--sync-session-titles`，与 widget 的标题显示设置独立。协议及旧版 agent 的清理说明见[标题同步 API](API.md#put-apisynctitlesdeviceid)。

**Agent + Hub** · 停止组合进程，打开 `tm settings`（源码版使用 `npm run tm -- settings`），关闭本机 Agent 的 **Share session titles**。要保留其他设备的标题，请确认 Hub 的 **Allow title sync** 已开启，即使之前已通过环境变量启用。先选择 **Save changes**，再移除环境变量。

从启动环境中移除 `TOKEN_MONITOR_SYNC_SESSION_TITLES`，同时检查服务配置或源码目录的 `.env`。保留原来的设备 ID、Hub 连接设置和状态目录，用 `tm`（源码版使用 `npm run tm`）重新启动组合模式。Hub 确认撤销前请保留状态。如果仍有待清理请求或状态警告，请保持进程运行以便重试，并排查连接或存储问题。

**仅适用于独立 Agent。** 删除或迁移 agent 的状态目录（若设置了 `TOKEN_MONITOR_SHARED_DIR`，则为该目录）前，先停止 agent 或其服务，再使用原来的 Hub URL、凭据、设备 ID 和状态目录运行 `tm once --sync-session-titles=false`（Git 源码：`npm run agent:once -- --sync-session-titles=false`）。确认撤销成功前不要删除状态；仍有清理待处理或状态警告时，应保留它。这个命令在清理后仍会正常采集并上传不含标题的用量。

若不想再次上传用量，可改为在旧 Hub 上删除旧设备，并保持原 agent 停止，避免它重新创建设备。撤销无法删除已导出的副本或备份。删除设备也会删除该设备的用量记录。

## 验证

**Agent + Hub** · 运行 `tm`（源码版使用 `npm run tm`）启动已保存的组合模式。在 Hub 仪表盘确认本机已出现，跳过下方独立 Agent 的验证步骤。

**独立 Agent** · `tm preview`、`tm once` 和 `tm run` 使用独立 Agent 的设置，不会启动本地 Hub，也不会采用组合模式的端口和密钥。上传前请用 `tm doctor` 确认目标地址。

打印 agent 将要发送的摘要，但不发送到 hub：

```bash
tm preview
# Git 源码
# npm run agent:once -- --dry-run
```

然后发送一次真实快照，确认已连接的 widget 中出现这台设备：

```bash
tm once
# Git 源码
# npm run agent:once
```

## 持续运行

使用 **Agent + Hub** 时，终端和服务管理器都应运行 `tm`（源码版使用 `npm run tm`）。以下命令仅用于**独立 Agent**。

```bash
tm run
# Git 源码
# npm run agent -- run
```

常驻的 agent 会监听工具数据，几秒内上报更新，并定期重扫作为兜底。按 Ctrl-C 停止。

如需无人值守运行，请交给所在平台的服务管理器启动，例如 systemd 用户服务、launchd agent 或任务计划程序。无论用哪一种：

- 以拥有工具数据的用户身份运行服务。使用 Git 源码时，将工作目录设为项目根目录。
- 将 `node` 和 `tm`（全局安装）或 `npm`（Git 源码）所在的目录加入服务的 `PATH`。在 macOS 和 Linux 上，可用 `command -v node && command -v tm` 查询全局安装后的路径。通过 nvm 等版本管理器升级 Node 后，请重新确认路径。
- 无论以何种方式退出都要重启。agent 收到 SIGTERM 和 SIGHUP 时以状态 0 退出，所以只在失败时重启的策略（例如 systemd 的 `Restart=on-failure`）会让它停下；请使用 `Restart=always` 或服务管理器中的等效设置。

在 Windows 桌面上，通常直接用 widget 更合适。

如果独立 Agent 无法常驻运行，可以改为用 cron 等调度器定时运行 `tm once`（Git 源码：`npm run agent:once`）。每次都会完整扫描，因此更新频率取决于定时间隔。

## 更新 Git 源码

先停止 agent 或其服务：`npm ci` 会替换 `node_modules`，包括 agent 正在使用的 tokscale 二进制。

```bash
cd ~/token-monitor
git pull
npm ci
```

然后重新启动。如果固定的 tokscale 版本有变化，下次启动时会自动获取。

## 卸载

如果这个 agent 曾经同步过标题，删除状态目录前必须完成[标题同步清理](#标题同步状态与迁移)。仅删除本地状态文件，不会撤销旧 Hub 上的标题。

停止并移除服务。删除项目或状态目录前，请先备份 Hub 数据库和其他所需数据。全局安装的 CLI 可用 `npm uninstall -g token-monitor-cli` 卸载，源码版可删除项目目录。如果 widget 或 Hub 仍在使用状态目录，请保留它。npm 版 Hub 的默认数据库位于该目录下的 `hub/devices.sqlite`。状态目录位置：Linux 为 `$XDG_CONFIG_HOME/Token Monitor/`（默认 `~/.config/Token Monitor/`），macOS 为 `~/Library/Application Support/Token Monitor/`，Windows 为 `%APPDATA%\Token Monitor\`（若设置了 `TOKEN_MONITOR_SHARED_DIR` 则为该目录）。请保留 Tokscale 目录，widget 和 Tokscale CLI 可能仍需使用其中的自定义价格和设置。要把设备从面板中移除，请在已连接 widget 的设备列表中删除它。

## 排查

- **设备一直没有出现**：检查 `TOKEN_MONITOR_HUB_URL` 与 `TOKEN_MONITOR_SECRET`，以及本机能否访问 hub 端口（防火墙、局域网或 VPN）。启动时出现 `TOKEN_MONITOR_SECRET` 警告，表示 agent 正在不带密钥发送。
- **`No such built-in module: node:sqlite`**：Node 版本低于要求。升级后重新打开终端，确认 `node --version` 显示新版本。
- **请求经过代理**：把 hub 主机加入 `NO_PROXY` 与 `no_proxy`，或为 agent 取消代理环境变量。
- **两台设备互相覆盖**：为每台机器设置不同的 `TOKEN_MONITOR_DEVICE_ID`。
- **总量翻倍**：有两个采集器读取了同一份工具数据，例如 Windows widget 的 WSL 扫描与 WSL 内的 agent。请在其中一边缩小 `TOKEN_MONITOR_CLIENTS`；hub 只会相加设备总量，不会跨设备去重 session。
- **某个工具没有用量**：运行 `tm preview`（Git 源码：`npm run agent:once -- --dry-run`），看摘要中是否有该工具；如果没有，确认它在 `TOKEN_MONITOR_CLIENTS` 中（或该变量未设置），并且其数据位于当前用户的主目录下。
