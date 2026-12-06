# Antigravity ↔ Codex CLI 极简合规 MCP (`codex-worker`)

这是一套面向 **Google Antigravity** 的极简、零外部 npm 依赖 Stdio MCP Server，让 Antigravity 可以直接把开发、调试、代码评审任务交给本机官方 **Codex CLI** 执行，并自动取回回复、查询已有会话与多轮续接，不再需要手工来回复制粘贴。

## 合规与安全设计原则

- **纯官方公开 CLI 接口**：仅调用官方 `codex exec --json` 与 `codex exec resume --json`，不依赖任何私有管道或未公开 Daemon RPC。
- **零凭证接触**：代码不读取 `~/.codex/auth.json` 或任何 OAuth Token，全部由本机原生 `codex.exe` 自行完成认证与限流（同时兼容 `OPENAI_API_KEY`）。
- **单并发护栏**：默认 `CODEX_MCP_MAX_CONCURRENCY=1`，一次只运行一个 Codex 任务，贴合个人人机协同节奏，避免高并发触发速率风控。
- **纯本地 Stdio**：不开启任何 HTTP / WebSocket 监听端口，不作为第三方代理。
- **安全沙箱**：默认仅启用 `read-only`（只读）与 `workspace-write`（工作区可写，支持 `add_dirs` 授权额外可写目录和 `worktree: true` 隔离改动）；当 Windows 上需要调用 WSL / GPU 服务或跨盘符读写时，可通过 `CODEX_MCP_ALLOW_FULL_ACCESS=true` 显式 opt-in 开放 `sandbox="danger-full-access"`（绝不作为默认值）。

## 工具清单

| 工具 | 作用 |
|---|---|
| `codex_sessions` | 按工程目录 `cwd`（只读）查找本地已有 Codex 会话列表（按最近活跃时间倒序，含 `thread_id` 与标题） |
| `codex_run` | 启动新任务（`codex exec --json`），支持 `read-only`（`-s read-only`）/ `workspace-write`（`--approve-for-me`）、`worktree`、`model`、`wait_seconds` |
| `codex_resume` | 按 `thread_id` 或 `use_last: true`（`codex exec resume --last`）续接已有/最新 Codex 会话 |
| `codex_fork` | 按 `thread_id` 分叉已有会话（`codex exec fork`），完整继承原对话上下文并生成新 `thread_id`；适合原会话正被打开的 Codex 窗口持有写锁时使用 |
| `codex_wait` | 分段等待运行中的 `job_id` 完成（单次最多 45s，防止 MCP 客户端超时） |
| `codex_status` | 非阻塞查询单个任务进度事件与最终回复，或列出最近任务 |
| `codex_cancel` | 中止运行中的 Codex 任务 |
| `codex_doctor` | 只读检查原生 `codex.exe` 路径、版本、并发护栏与目录白名单 |

## 接入 Antigravity 客户端

### 方式零：一句话让 Antigravity 自动安装部署

在新电脑上打开 Antigravity（前提：已安装 Node.js 20+ 与 Codex CLI 并已 `codex login`），直接发送下面这段话即可自动完成拉取、安装与验证：

> 帮我从 `https://github.com/Mariko10086/gemini-codex-bridge.git` 拉取代码到本机固定目录（例如 `~/tools/gemini-codex-bridge` 或 `D:/code/gemini-codex-bridge`），按 `docs/ANTIGRAVITY_CODEX_WORKER.md` 运行 `node scripts/install-codex-worker.mjs --allow-full-access` 完成 `codex-worker` MCP 和全局 Skill 的一键安装，再运行 `node --test test/codex-worker-mcp.test.mjs` 验证通过，最后汇报安装路径、本机 Codex CLI 版本以及是否需要刷新/重启 Antigravity。

*(如不需要允许按需调用 WSL / GPU / 跨盘符写目录，去掉 `--allow-full-access` 即可。)*

### 方式一：一键安装 / 更新（推荐，Windows / macOS / Linux 通用）

确保已安装 **Node.js 20+** 与 **Codex CLI**（并完成 `codex login`），无需 `npm install`，拉取仓库后运行一条命令即可自动合并 `~/.gemini/config/mcp_config.json`（保留其他 MCP 与自定义环境变量）并安装全局 Skill：

```bash
git clone https://github.com/Mariko10086/gemini-codex-bridge.git
cd gemini-codex-bridge
node scripts/install-codex-worker.mjs
```

常用可选参数：

```bash
# 如需允许按需传入 sandbox="danger-full-access"（Windows 调 WSL / GPU / 跨盘符写目录）
node scripts/install-codex-worker.mjs --allow-full-access

# 先预览变更而不写文件
node scripts/install-codex-worker.mjs --dry-run

# 卸载（仅移除 codex-worker 配置与全局 Skill，保留其他 MCP）
node scripts/install-codex-worker.mjs --uninstall
```

完成后重启 Antigravity（或点击右上角 **Additional Options (`...`) > MCP Servers** 刷新）即可生效。后续升级只需在仓库目录 `git pull` 后再跑一次 `node scripts/install-codex-worker.mjs`（会自动保留你已配置好的环境变量）。

### 方式二：手动配置 MCP Server

在 `~/.gemini/config/mcp_config.json`（Windows：`C:\Users\<用户名>\.gemini\config\mcp_config.json`）的 `mcpServers` 中添加：

```json
{
  "mcpServers": {
    "codex-worker": {
      "command": "node",
      "args": ["<仓库路径>/scripts/codex-worker-mcp.mjs"],
      "env": {
        "CODEX_MCP_DEFAULT_SANDBOX": "read-only",
        "CODEX_MCP_MAX_CONCURRENCY": "1"
      }
    }
  }
}
```

然后手动将本仓库的 `skills/codex-worker/SKILL.md` 复制到 `~/.gemini/config/skills/codex-worker/SKILL.md`。

### 可选环境变量

- `CODEX_MCP_DEFAULT_SANDBOX`：`read-only`（默认）或 `workspace-write`（不允许设为 `danger-full-access`）
- `CODEX_MCP_ALLOW_FULL_ACCESS`：`true` / `false`（默认 `false`）；设为 `true` 后才允许单次调用显式传入 `sandbox="danger-full-access"`（用于 Windows 下调用 `wsl.exe`、启动本地 GPU 服务或跨盘符写入）
- `CODEX_MCP_MAX_CONCURRENCY`：最大并发数，范围 `1`–`2`，默认 `1`
- `CODEX_MCP_ALLOWED_ROOTS`：允许派活的工程根目录白名单，多个目录用 `;` 或 `,` 分隔（例如 `D:/code;D:/work`）
- `CODEX_MCP_BIN`：手动指定 `codex` 可执行文件绝对路径（默认自动在 Windows 解析 `codex.exe`，在 macOS/Linux 解析 `PATH` 及常见目录中的 `codex`）
- `OPENAI_API_KEY`：如希望走按量付费 API Key 而非个人订阅，直接在此传入即可

## 常见实战场景

### 1. 接管已在 Codex CLI 运行很久的老会话

无需手抄 UUID，直接在 Antigravity 中说：

- 先查再续接：调用 `codex_sessions({ cwd: "<工程路径>" })` 列出该工程下最近活跃的会话（带 `thread_id`、标题和更新时间），再调用 `codex_resume({ thread_id, cwd, prompt })` 接着原上下文继续执行。
- 单会话快捷续接：直接调用 `codex_resume({ use_last: true, cwd: "<工程路径>", prompt })`（底层走官方 `codex exec resume --last`），自动命中该目录最新的会话并返回解析出的 `thread_id`。

### 2. Codex CLI 更换了新会话 ID（如 `/new`）后如何切换

只需让 Antigravity 重新调用 `codex_sessions({ cwd })` 刷新列表（新会话只要发过消息就会排在第一位），或直接用 `codex_resume({ use_last: true, cwd, prompt })` 自动切换到最新会话。

### 3. 遇到会话写锁冲突（`already has an active writer`）怎么办

如果该 `thread_id` 正在你打开的 Codex CLI / Desktop 窗口里活跃，`codex_resume` 会命中 Codex 的单写者锁保护。你有两种选择：

- **不关原窗口（推荐）**：改用 `codex_fork({ thread_id, cwd, prompt, sandbox: "workspace-write" })`——走官方 `codex exec fork`，直接复制继承原会话完整上下文到一条新 `thread_id` 上继续干活，不与当前开着的窗口争抢写锁。
- **直接写回原会话**：先关闭占用该会话的 Codex 窗口释放写锁，再重试 `codex_resume`。

### 4. 与交互式终端（TUI）协同与防文件冲突建议

- **TUI 终端刷新说明**：`codex exec resume` 会把本轮交互写入对应会话的历史记录，但已打开的交互式 `codex` 终端窗口不会实时刷新画面；如需手动接管，可在工程目录重新执行 `codex resume <thread_id>`（或 `codex resume --last`）读取完整上下文。
- **并发编辑隔离**：当 Antigravity 与 Codex 需要同时改动同一仓库时，建议在 `codex_run` / `codex_resume` 中传入 `worktree: true`，让 Codex 在独立 Git worktree 中修改，完成后再 review 合并。

## 验证测试

```powershell
node --test test/codex-worker-mcp.test.mjs
```
