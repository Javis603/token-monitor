<p align="right">
   <a href="./headless-agent.md">EN</a> | <strong>简</strong> | <a href="./headless-agent.zh-TW.md">繁</a>
</p>

# Headless Agent

Headless agent 可以独立于桌面小组件运行采集。它扫描本机上的 AI 工具，把用量摘要发送到 hub，让这台机器在所有已连接的 widget 里显示为一台设备。

使用 `npm install -g token-monitor-cli` 安装 CLI。运行 `tm setup` 选择 **Agent**、**Hub** 或 **Agent + Hub**，再运行 `tm` 启动已保存的角色。组合模式会将用量同步到本机 Hub。按 Tab 切换仪表板，按 q 同时停止两者。

用 `tm settings` 修改设置，选择 **Save changes** 后重启。角色、命令及更新方法见 [CLI 指南](cli-npm.md)。请妥善保管 `cli-config.json`，其中会以明文保存 Hub 密钥。

源码版使用 `npm run tm`、`npm run tm -- setup` 或 `npm run tm -- settings`，会读取根目录的 `.env`，Hub 默认使用 `data/devices.sqlite`。npm 安装版不读取工作目录的 `.env`。源码版可用 `npm run hub` 单独启动 Hub（加上 `-- --plain` 可输出纯文本日志）。

### 从 Git 版本切换到 npm 版

先停止旧进程。Agent 请沿用原来的操作系统用户、Hub 地址、设备 ID 和状态目录（含自定义的 `TOKEN_MONITOR_SHARED_DIR`），再将原来的环境设置传给 npm 版，或重新运行 `tm setup`。

#### 沿用 Hub 数据文件

首次启动前请先备份数据库，并沿用原来的 Hub 标题同步设置。关闭标题同步启动 Hub 会清除已保存的标题。使用 **Agent + Hub** 时，请另外保留本机 Agent 的标题分享设置。如果两者不同，请勿设置 `TOKEN_MONITOR_SYNC_SESSION_TITLES`。

在 `tm setup` 选择 **Hub** 或 **Agent + Hub** 后，打开 `tm settings` 并将 **Hub database** 设为原 SQLite 文件的绝对路径后保存。若使用旧版 JSON 数据文件，请在启动环境将 `TOKEN_MONITOR_DATA_FILE` 设为原 `.json` 文件的绝对路径。只启动一次独立 Hub 时，可用 `tm hub --dataFile "/absolute/path/to/devices.sqlite"`。

沿用原来的端口、监听地址和密钥，包括所有[启动覆盖设置](configuration.md#headless-agent--hub-env)。**This machine only** 监听 `127.0.0.1`，密钥选填。修改端口时默认会保留已保存的密钥。**Other devices** 监听所有 IPv4 接口，密钥必填。若独立 Hub 绑定到特定接口，请保留原来的 `TOKEN_MONITOR_HOST` 设置。

## 什么时候需要

- 服务器、SSH 主机等会用 AI 工具、但不运行桌面 widget 的机器。
- 在 WSL 内采集 Windows widget 无法可靠读取的 SQLite 工具。请按照 [WSL SQLite 用量配置指南](wsl-sqlite-setup.zh-CN.md)操作，它在本指南之上补充了 WSL 专属步骤。

已经运行 widget 的机器不需要 agent：开启多设备同步后，widget 会自动上报本机用量。iCloud Drive 同步仅供 widget 使用，不接受 agent。

**同一用户环境一次只能运行一个采集器。** 启动 Agent 前请完全退出桌面小工具。要改用小工具，请先停止 Agent 服务和定时任务。`once`、`preview` 和 `--dry-run` 都会启动扫描，也受此限制。`setup`、`doctor` 和独立 Hub 可以同时运行。使用相同的数据目录即可保留历史数据。旧版无法保证互斥，请先停止旧版并更新两端。

### 通过 SSH 连接桌面小组件

若在远程服务器上使用 AI 工具，可在该处采集用量，再通过手动建立的 SSH 隧道连接桌面小组件。请使用可信的桌面电脑和服务器。小组件也会上传桌面端的用量。

1. 在服务器上停止现有采集器，以运行 AI 工具的用户身份运行 `tm setup`。选择 **Agent + Hub** → **This machine only**，使用端口 `17321` 并设置共享密钥。分别选择是否允许 Hub 接收标题及是否由本机 Agent 分享标题，两者默认关闭。确认保存。
2. 若要采用已保存的设置，请从启动环境和源码目录的 `.env` 移除 `TOKEN_MONITOR_HOST`、`TOKEN_MONITOR_PORT`、`TOKEN_MONITOR_SECRET` 和 `TOKEN_MONITOR_SYNC_SESSION_TITLES`。覆盖监听地址可能让 Hub 对网络开放，空密钥会禁用验证，标题覆盖会同时控制两个开关。启动 `tm`，确认 Hub 只监听 `127.0.0.1:17321`，并在服务器上[确认 Hub 验证](#确认-hub-验证)。
3. 在桌面电脑上把 `dev-host` 换成你的 SSH 目标，运行并保持以下命令运行：

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17322:127.0.0.1:17321 dev-host
   ```

4. 确认 SSH 正在监听桌面端口后，在小组件打开 **设置 → 多设备同步 → 连接到 Hub**。如果已设置其他 Hub，从 Hub 菜单选择 **添加 Hub…**。在 **Hub URL** 输入 `http://127.0.0.1:17322`，在 **密钥** 输入共享密钥，再选择 **保存**。

#### 暂停与恢复 SSH 隧道

关闭 SSH 或停止 Hub 前，请选择 **退出 Token Monitor** 并停止其他通过隧道连接的客户端。在 macOS 上只关闭窗口仍会继续同步。如果 SSH 或 Hub 意外停止，请立即停止客户端并关闭仍在运行的转发。两端一旦有端口空出，其他进程可能接手并收到密钥和用量数据。若可能泄露，请[更换密钥](#更换-hub-密钥)。恢复同步前，先确认 Hub，再重新建立转发。

#### 确认 Hub 验证

在服务器上（Worker 则用已部署的 HTTPS 地址）确认连到正确的 Hub。向 `GET /api/sync/content` 发送请求，不带凭证应返回 `401`，通过[验证请求头](API.md#authentication)提供当前密钥应返回 `200`。更换后若仍有旧密钥，也应确认用它会得到 `401`。若验证失败，请保持客户端断开连接，并先停止或修正 Hub 再重试。[`ExitOnForwardFailure`](https://man.openbsd.org/ssh_config#ExitOnForwardFailure) 只检查 SSH 转发能否建立。Hub 停止后 SSH 仍可能保持连接。

## 前置条件

- Node.js 22.22.0 或更高版本及 npm。只有从源码安装才需要 Git。
- 一个 agent 能访问到的 Hub，可用小组件内置 Hub、Node Hub 或 Cloudflare Worker（见[多设备同步](../README.zh-CN.md#多设备同步)）。准备好 Hub URL，若设置了共享密钥，也请一并准备。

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

### 更换 Hub 密钥

怀疑密钥泄露时，请[停止通过 SSH 隧道连接的客户端](#暂停与恢复-ssh-隧道)，并立即更换密钥。若是计划性更换，请趁旧密钥仍有效，在各已连接小组件的 **额外同步** 关闭 **会话标题** 并等候移除，[完成 Agent 标题清理](#标题同步状态与迁移)，再[暂停通过 SSH 隧道连接的客户端](#暂停与恢复-ssh-隧道)，然后才停止 Hub。

- **CLI Hub** · 停止 Hub，在 `tm settings` 编辑 **Hub connection** 并选择 **Save changes**。若 **This machine only** 已有密钥，选择 **Replace saved secret**。更新或取消设置 `--secret`、`TOKEN_MONITOR_SECRET` 等启动覆盖。若只用环境变量设置密钥，请在启动环境设置新的非空密钥。使用更新后的配置重新启动 Hub。
- **小组件 Hub** · 在主机的 **设置 → 多设备同步** 下，选择 **共享密钥** 旁的 **重新生成**。
- **Cloudflare Worker** · 参照 [Worker 部署指南](../worker/README.md#deploy)更新已部署的 Worker 密钥。使用原来的账户和环境，并[确认流量已切换到新版本](https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers)。

重新连接前先在 Hub 端[确认 Hub 验证](#确认-hub-验证)，如有使用 SSH，再重新建立转发后更新客户端。先停止独立 Agent 并确认实际 Hub 地址（包括启动覆盖）。若设置了 `--secret` 或 `TOKEN_MONITOR_SECRET`，请更新或取消该覆盖。若 Hub 地址覆盖与已保存地址不同，请在启动环境更新密钥，而不是在 `tm settings` 中修改。否则，输入新密钥前请先确认 **Hub connection** 中显示的 URL 与目标 Hub 一致，再选择 **Save changes**。用同一启动设置运行 `tm doctor`。在小组件选取受影响的 Hub，选择 **更改连接**，确认 **Hub URL**，输入新 **密钥** 后选择 **保存**。更换小组件的密钥会清除 **额外同步** 的选项。重新连接后请确认这些选项，并等候待处理的标题移除完成，再重新开启标题同步。

### 标题同步状态与迁移

标题同步默认关闭，需要 Hub 允许及 Agent 同意。小组件的标题显示设置独立。撤销及旧版 Agent 的清理方法见[标题同步 API](API.md#put-apisynctitlesdeviceid)。

- **Agent + Hub** · [暂停通过 SSH 隧道连接的客户端](#暂停与恢复-ssh-隧道)。停止 `tm`，在 `tm settings` 关闭本机 Agent 的 **Share session titles**。若要保留其他设备的标题，请保持 **Allow title sync** 开启。选择 **Save changes**，移除 `TOKEN_MONITOR_SYNC_SESSION_TITLES` 的覆盖设置，再重新启动已保存的角色。
- **独立 Agent** · 停止 Agent 或其服务，沿用原来的 Hub 地址、密钥、设备 ID 和状态目录，运行 `tm once --sync-session-titles=false`（源码版：`npm run agent:once -- --sync-session-titles=false`）。这会一并上传不含标题的用量。若要跳过上传，可删除 Hub 上的旧设备并保持原 Agent 停止。删除设备也会清除该设备的用量记录。

请保留原来的状态目录，直到 Hub 确认移除。待处理的请求可能仍需要旧密钥，并会阻止相同 Hub 地址及设备 ID 分享标题。若更换密钥后仍待清理，请保持该设备的标题分享关闭。撤销无法移除导出的副本或备份。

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

- **找不到设备** · 使用 Agent 的启动设置运行 `tm doctor`（源码版：`npm run agent -- doctor`）。确认实际 Hub 地址、凭证、网络连接和[代理设置](configuration.md#headless-agent--hub-env)。
- **找不到 SQLite 模块** · 确认终端或服务使用 Node.js 22.22.0 或更高版本。
- **总量不符** · 每台机器使用不同的设备 ID，避免重复采集，包括 Windows 和 WSL。Hub 会累加各设备的用量。
- **工具缺少用量** · 检查 `tm preview` 的输出、已选择的工具和拥有该工具数据的用户。
