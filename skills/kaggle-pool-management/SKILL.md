---
name: kaggle-pool-management
description: Operate the shared multi-account Kaggle compute pool and Rclone Drive Hub via `kaggle-pool-mcp` (MCP endpoint `/mcp`) or the extended `kaggle pool` (`kaggle p`) CLI. Use whenever you need Kaggle CPU/GPU/TPU runtimes (cpu, t4x2, l4, l4x1, a100, h100, rtx_pro_6000, tpu_v5e8, tpu_v6e8) in either Interactive Direct mode (fast ~12s Jupyter WebSocket exec + file ops + Rclone Drive Hub) or Batch Commit mode (12h unattended / offline competition GPUs / dataset+competition+model mounts), inspect weekly GPU/TPU quotas, slots, cooldowns, external quota alerts, or orphans, attach external Jupyter proxy sessions, send heartbeats, reconcile the pool, or release runtimes with read-back verification and automatic weekly quota sync.
---

# Kaggle Pool Management (`kaggle-pool-mcp` & `kaggle pool` 使用规则与 SOP)

`kaggle-pool-mcp` 是面向多账号 Kaggle 的云端控制面与双模执行网关（Cloudflare Workers + D1 + Vault v2 HKDF/AES-256-GCM + Rclone Drive Hub），把多个 Basic / Verified / Competition Kaggle 账号与 Rclone 网盘统一抽象成一个可观测、防冲突、防假释放扣周配额的共享算力池，并同时提供 **Streamable HTTP MCP（19 工具）**、**Web 控制台** 与 **`kaggle pool` (`kaggle p`) CLI** 三种接入入口。

- **MCP 端点**：`<POOL_URL>/mcp`（Streamable HTTP / JSON-RPC 2.0，协议版本 `2025-03-26`）
- **Web 控制台**：`<POOL_URL>/`（双主题零构建 SPA，Token 仅存页面内存）
- **CLI 入口**：`kaggle pool ...`（简写 `kaggle p ...`，无需本地 `kaggle.json`，配置存于 `0600` 权限 `~/.kaggle/pool.json`）
- **鉴权分级**：
  - 普通 Agent：`Bearer <MCP_API_KEY>`（日常查询、Interactive 认领/执行/文件/心跳/释放、Batch 提交/状态/日志/输出、Attach、Rclone 申请与执行、对账）
  - 管理员：`Bearer <ADMIN_TOKEN>`（独占 `kaggle_manage_account`、`kaggle_adopt_instance`、`kaggle_force_terminate`、`kaggle_manage_drive`、OAuth/Token 账号导入与全局设置）

---

## 一、铁律红线（必须严格遵守）

1. **绝不泄露明文凭据与 Jupyter 代理 URL（Zero Plaintext Secrets）**：
   - 所有 Kaggle 凭据（`KGRT_` OAuth Refresh Token、`KGAT_` API Token、Legacy `username:key`）、Interactive `jupyterUrl`（含内嵌 JWE Token）与 Rclone 配置全部以 Vault v2（HKDF-SHA256 按实体隔离 + AES-256-GCM）加密落库。
   - **严禁**在对话、日志、报错或本地脚本中打印、请求或持久化明文 `KGAT_*`、`KGRT_*`、`rclone.conf` 或 `*.jupyter-proxy.kaggle.net/k/<id>/<token>/proxy`。
2. **强制 Ownership Guard（归属校验）**：
   - `kaggle_exec`、`kaggle_files`、`kaggle_drive_exec`、`kaggle_heartbeat`、`kaggle_release`、`kaggle_batch_status`、`kaggle_batch_logs`、`kaggle_batch_outputs` 均严格校验 `agent === owner_agent`，越权操作返回 `403 OWNERSHIP_MISMATCH`。
   - **同一个任务全程必须保持相同的 `agent` 标识**；遇到无主 `orphaned` 实例时，普通 Agent 不可强行释放，须由管理员用 `kaggle_adopt_instance` 接管或 `kaggle_force_terminate` 清理。
3. **双模正确选型（Interactive Direct vs Batch Commit）**：
   - **交互调试 / 快速实验 / 迭代开发 / 需联网 Rclone 传数** → 优先 **Interactive Direct**（`kaggle_claim` / `kaggle pool claim` 或 `kaggle pool run`），约 12 秒拿到直连 Jupyter Kernel。
   - **长达 12 小时无人值守训练 / 离线比赛 GPU（`enable_internet: false`） / 需挂载 Kaggle Dataset、Competition、Model 数据源** → 使用 **Batch Commit**（`kaggle_batch_submit` / `kaggle pool batch submit`）。
   - **临时接管网页已开好的 Kaggle Notebook** → 使用 `kaggle_attach` / `kaggle pool attach`（URL 立即加密入 Vault，默认释放仅本地解绑不强杀远端）。
4. **先备份后释放，释放必验 `verified_removed: true`**：
   - `/kaggle/working` 属于临时卷，实例取消或达最大时长回收后数据立即清空；**释放前务必用 Rclone Drive Hub（`backup_archive`）或 `kaggle_files`（小文件）将有效产出持久化**。
   - `kaggle_release` 会执行 `CancelKernelSession` 并回读验证（Interactive 探活 `{jupyterUrl}/api/status` 返回 4xx，Batch 确认进入终态）；若 `verified_removed: false`（实例留在 `releasing`），**必须立即重试 `kaggle_release` 或通知管理员 `kaggle_force_terminate`**，切勿误以为已停止扣减每周 30h GPU / 20h TPU 配额！
5. **异常兜底释放（Always Release on Error）**：
   - 凡调用 `kaggle_claim` 成功获得 `instance_id`，无论后续代码报错、超时还是提前中止，结束前都必须调用 `kaggle_release`（命令行一次性运行可直接用 `kaggle pool run script.py`，内置 `try/finally` 自动释放）。
6. **Kaggle 容器不支持 FUSE（严禁尝试 `mount_ro`/`mount_rw`）**：
   - Kaggle 容器禁用 `/dev/fuse`，对网盘发起 `mount_ro` / `mount_rw` 会被服务端直接拦截返回 `422 FUSE_NOT_SUPPORTED_ON_KAGGLE`。
   - 一律使用免挂载的拷贝模式：`read` / `transit_download`（网盘 → `/kaggle/working`）与 `write` / `backup_archive` / `transit_upload`（`/kaggle/working` → 网盘）；只读盘（`access_mode: "ro"`）写操作会被 `403 DRIVE_READ_ONLY` 硬拒绝。
7. **禁止高频轮询周配额**：
   - 每次 `kaggle_release` 确认释放后会自动调用 `GetAcceleratorQuotaStatistics` 刷新周配额并写入 `quota_snapshots`。
   - 调用 `kaggle_reconcile` 时默认 `refresh_quota: false`，仅在怀疑外部页面占用配额或余额偏差时传 `refresh_quota: true`。

---

## 二、双模标准 SOP

### 模式 A：Interactive Direct 5 步闭环（主力模式）

#### Step 1：查询池状态（`kaggle_get_pool` / `kaggle pool status`）
检查各层级（`basic` / `verified` / `competition`）账号的：
- `gpu_remaining_hours` / `tpu_remaining_hours` 与 `gpu_reserve_floor_hours` / `tpu_reserve_floor_hours`
- `active_cpu_count / max_cpu_slots`、`active_gpu_count / max_gpu_slots`、`active_tpu_count / max_tpu_slots`
- 冷却状态（`cpu_cooldown_until` / `gpu_cooldown_until` / `tpu_cooldown_until`）、`token_health`
- `external_quota_alert`（若账号外部网页开了 GPU 会话，会标警但不隐式接管）与 `orphans`

#### Step 2：智能路由认领实例（`kaggle_claim` / `kaggle pool claim`）

| 硬件规格 (`hardware`) | 映射 Kaggle `machineShape` | 默认路由优先级与约束 |
|---|---|---|
| `cpu`（`task_size: "small"`） | `null` (CPU) | **Basic 池优先**；Basic 耗尽时默认拒溢（`POOL_EXHAUSTED`），需显式 `allow_verified_fallback: true`（或全局开启）才溢出至 Verified |
| `t4x2` / `tpu_v5e8` | `NvidiaTeslaT4` / `TpuV5E8` | **Verified 池优先**（尊重周配额保底底线 `gpu_reserve_floor_hours` / `tpu_reserve_floor_hours`）→ Competition 池 |
| `l4` / `l4x1` / `a100` / `h100` / `rtx_pro_6000` / `tpu_v6e8` | `NvidiaL4` / `NvidiaL4X1` / `NvidiaTeslaA100` / `NvidiaH100` / `NvidiaRtxPro6000` / `TpuV6E8` | **Competition 池优先** → Verified 池（若 Kaggle 权益使用特定 shape，可显式传 `machine_shape` 覆盖） |

> 自动故障转移：遇到 `HTTP 400`（配额耗尽）或 `HTTP 429`（并发上限）会自动给该账号写入资源级冷却期并无缝切到下一个候选账号，全程记录 `attempted_path` 审计日志；遇到瞬态 `503` 会单次退避重试且绝不重复建机。

```yaml
kaggle_claim {
  agent: "claude-code",
  thread_id: "<thread-id>",
  task_title: "Eval LoRA checkpoint on T4x2",
  hardware: "t4x2",
  enable_internet: true,
  estimated_hours: 1.5
}
```
> 若返回 `state: "provisioning"`（Kaggle LRO 尚未在同步窗口内就绪），等待数秒后调用 `kaggle_reconcile` 推进至 `active`。

#### Step 3：执行代码、文件读写与心跳保活（`kaggle_exec` + `kaggle_files` + `kaggle_heartbeat`）
- `kaggle_exec`：
  - `language: "python"`（默认）：在持久化 Jupyter Python Kernel 执行，变量/显存状态跨次保留。
  - `language: "bash"`：通过 Python `subprocess.run(["bash", "-lc", ...], cwd="/kaggle/working")` 封装执行（规避 Kaggle 代理屏蔽 terminado WebSocket 的限制）。
  - 单次超时默认 `60s`、上限 `180s`；超过 2 分钟的训练请用 `bash` 以 `nohup ... > /kaggle/working/train.log 2>&1 & echo $!` 放后台，再分次检查日志并刷心跳。
- `kaggle_files`：
  - `/kaggle/working/...` 走 Jupyter Contents API；`/kaggle/input/...`（只读）与 `/tmp/...` 自动切换 Python helper。
  - 支持 `operation: "list" | "read" | "write"` 与 `format: "text" | "base64"`。
- `kaggle_heartbeat`：
  - 静默超过 `idle_warning_minutes`（默认 30 分钟）会被标为 `idle_warning`，心跳可恢复 `active` 并预热防闲置回收；运行至 `11h20m`（680 分钟）时系统会写入 `RUNTIME_WARNING` 提醒及时归档。

#### Step 4：免 FUSE Rclone 网盘传输（`kaggle_list_drives` → `kaggle_drive_request` → `kaggle_drive_exec`）
```yaml
# 1. 查可用网盘与 ro/rw 权限
kaggle_list_drives {}

# 2. 申请 10 分钟单次隔离授权（禁 mount_ro / mount_rw）
kaggle_drive_request {
  agent: "claude-code",
  instance_id: "<instance_id>",
  drive_name: "archive_main",
  operation: "backup_archive",        # read | transit_download | write | backup_archive | transit_upload
  target_subpath: "exp-01/checkpoints",
  local_path: "/kaggle/working/out",
  purpose_note: "Archive checkpoints before release"
}

# 3. 服务端兑换 grant 并在 Kaggle VM 上以 0600 临时配置执行 rclone copy，退出 trap 立即销毁配置
kaggle_drive_exec {
  agent: "claude-code",
  instance_id: "<instance_id>",
  operation: "backup_archive",
  grant_id: "<grant_id>"
}
```

#### Step 5：验真释放与周配额同步（`kaggle_release`）
```yaml
kaggle_release {
  agent: "claude-code",
  instance_id: "<instance_id>"
}
```
确认 `verified_removed: true` 且 `quota_synced: true`；若为 `attached` 模式实例，默认仅本地解绑，需连带取消远端时才显式传 `cancel_remote: true`。

---

### 模式 B：Batch Commit 无人值守流程（12h 训练 / 离线比赛 GPU）

```yaml
# 1. 提交私有脚本/Notebook 全量运行（isPrivate 强制 true）
kaggle_batch_submit {
  agent: "claude-code",
  task_title: "Offline L4 competition inference",
  hardware: "l4",
  enable_internet: false,
  kernel_type: "script",              # script | notebook
  code: "import torch; print(torch.cuda.get_device_name(0))",
  dataset_data_sources: ["owner/my-dataset"],
  competition_data_sources: ["titanic"],
  model_data_sources: ["google/gemma/pyTorch/2b"],
  session_timeout_seconds: 36000
}

# 2. 查状态 / 读日志（SSE 有界流 + ListKernelSessionOutput.log 降级）/ 列输出下载链接
kaggle_batch_status  { agent: "claude-code", instance_id: "<id>" }
kaggle_batch_logs    { agent: "claude-code", instance_id: "<id>" }
kaggle_batch_outputs { agent: "claude-code", instance_id: "<id>" }

# 3. 提前中止或终态回收 + 自动刷新周配额
kaggle_release       { agent: "claude-code", instance_id: "<id>" }
```

---

## 三、全量 19 个 MCP 工具速查表

| 分类 | 工具名 | 权限 | 核心用途 |
|---|---|---|---|
| **池观测与对账** | `kaggle_get_pool` | `MCP_API_KEY` | 查看全池账号周配额、槽位、冷却、外部占用告警、实例与网盘 |
| **池观测与对账** | `kaggle_reconcile` | `MCP_API_KEY` | 推进 `provisioning` LRO、探活清理、超时/11h20m 告警、可选 `refresh_quota` / `discover_orphans` |
| **Interactive 模式** | `kaggle_claim` | `MCP_API_KEY` | 智能分级申请 Interactive Direct Jupyter 实例 |
| **Interactive 模式** | `kaggle_attach` | `MCP_API_KEY` | 纳管外部 `*.jupyter-proxy.kaggle.net` 会话（URL 加密入 Vault） |
| **Interactive 模式** | `kaggle_exec` | Owner Agent (`403`) | 直连 Jupyter WebSocket 执行 Python（持久 Kernel）或 Bash（上限 180s） |
| **Interactive 模式** | `kaggle_files` | Owner Agent (`403`) | `list`/`read`/`write` 文件（`/kaggle/working` 走 Contents API，`/kaggle/input` 与 `/tmp` 走 Python helper） |
| **Interactive 模式** | `kaggle_heartbeat` | Owner Agent (`403`) | 保活并更新 `progress`，清除 `idle_warning` |
| **双模释放** | `kaggle_release` | Owner Agent (`403`) | 取消并回读验证消失 + 自动同步周配额（Attached 默认仅解绑） |
| **Batch 模式** | `kaggle_batch_submit` | `MCP_API_KEY` | 提交私有 `SAVE_AND_RUN_ALL` 批处理任务（支持数据集/比赛/模型挂载与断网模式） |
| **Batch 模式** | `kaggle_batch_status` | Owner Agent (`403`) | 查询远端 Batch 会话状态并更新本地记录 |
| **Batch 模式** | `kaggle_batch_logs` | Owner Agent (`403`) | 读取有界 SSE 日志流（自动降级 `ListKernelSessionOutput.log`） |
| **Batch 模式** | `kaggle_batch_outputs` | Owner Agent (`403`) | 列出输出文件清单与签名下载 URL（不经 Worker 代理大文件） |
| **Rclone 网盘中心** | `kaggle_list_drives` | `MCP_API_KEY` | 列出网盘与 `ro/rw`、`purpose`、`base_path`、`notes`（零密钥） |
| **Rclone 网盘中心** | `kaggle_drive_request` | `MCP_API_KEY` + Owner | 校验 `ro/rw`、拦截 FUSE、写审计日志并签发 10 分钟单次 `grant_id` |
| **Rclone 网盘中心** | `kaggle_drive_exec` | Owner + Grant 归属 | 服务端兑换 `grant_id` 并在 Kaggle VM 上安全执行 `rclone copy` 并销毁临时配置 |
| **管理员独占** | `kaggle_manage_account` | **`ADMIN_TOKEN`** | `add` / `update` / `delete` / `clear_cooldown`（支持 OAuth / `KGAT_` / Legacy Key） |
| **管理员独占** | `kaggle_adopt_instance` | **`ADMIN_TOKEN`** | 接管无主 `orphaned` 实例或变更归属 Agent |
| **管理员独占** | `kaggle_force_terminate` | **`ADMIN_TOKEN`** | 强杀孤儿或卡在 `releasing` 的僵尸实例并执行回读验证 |
| **管理员独占** | `kaggle_manage_drive` | **`ADMIN_TOKEN`** | `add` / `update` / `delete` 加密 Rclone 网盘及 `ro/rw` 策略 |

---

## 四、`kaggle pool` CLI 常用命令速查

```bash
# 配置连接（零本地 kaggle.json 依赖，写入 0600 ~/.kaggle/pool.json）
kaggle pool config set --url https://<your-worker>.workers.dev --token <MCP_API_KEY> --agent claude-code

# 查看全池状态 / 对账
kaggle pool status --events
kaggle pool reconcile --refresh-quota

# Interactive 模式：认领 / 执行 / 一次性自动释放运行 / 文件 / 心跳 / 释放
kaggle pool claim -t "LoRA eval" --hw t4x2
kaggle pool exec <id> -c "import torch; print(torch.cuda.device_count())"
kaggle pool exec <id> --lang bash -c "nvidia-smi"
kaggle pool run ./experiment.py --hw t4x2
kaggle pool files <id> write /kaggle/working/cfg.json --local ./cfg.json
kaggle pool heartbeat <id> --progress "epoch 3/5"
kaggle pool release <id>

# Batch 模式：提交离线/挂载任务 / 状态 / 日志 / 下载输出
kaggle pool batch submit -f ./train.py -t "Offline L4" --hw l4 --no-internet -c titanic -d owner/ds1
kaggle pool batch status <id>
kaggle pool batch logs <id> --tail 100
kaggle pool batch outputs <id> -p ./outputs

# Rclone Drive Hub
kaggle pool drives list
kaggle pool drives transfer <id> --op backup_archive --drive archive_main --subpath exp01 --local-path /kaggle/working/out

# 管理员：导入本地 Kaggle 账号（自动探测 ~/.kaggle/{credentials.json,access_token,kaggle.json}）或 OAuth PKCE 登录
kaggle pool accounts import --label Verified-01 --tier verified
kaggle pool accounts oauth-login --label Verified-02 --tier verified --mode oauth_code
kaggle pool drives import ~/.config/rclone/rclone.conf --mode rw --purpose archive
```

---

## 五、常见错误码与处置矩阵

| 错误码 / 状态 | 含义 | 正确应对 |
|---|---|---|
| `401 UNAUTHORIZED` | 缺少或无效的 `MCP_API_KEY` / `ADMIN_TOKEN` | 核对 Bearer Token 配置，切勿猜测或输出密钥 |
| `403 ADMIN_REQUIRED` | 普通 Key 调用了管理员接口/工具 | 停止重试，由管理员通过 Web 面板或 `ADMIN_TOKEN` 执行 |
| `403 OWNERSHIP_MISMATCH` | `agent` 与实例 `owner_agent` 不一致 | 核对 `agent` 名称；禁止越权操作他人实例 |
| `403 DRIVE_READ_ONLY` | 对 `ro` 网盘申请了写/归档/上传操作 | 改选 `access_mode: "rw"` 网盘，或改用只读操作 |
| `422 FUSE_NOT_SUPPORTED_ON_KAGGLE` | 在 Kaggle 上尝试 `mount_ro` / `mount_rw` | 改用免 FUSE 的 `read` / `write` / `backup_archive` / `transit_*` |
| `409 POOL_EXHAUSTED` | 目标层级所有账号满载、冷却、低于周配额底线或认证异常 | 检查 `attempted_path`：CPU 小任务可加 `allow_verified_fallback: true`；GPU 可降级规格或等待冷却结束 |
| `409 GRANT_ALREADY_REDEEMED` / `410 GRANT_EXPIRED` | `grant_id` 已使用或超过 10 分钟过期 | 重新调用 `kaggle_drive_request` 获取新 `grant_id` |
| `verified_removed: false` | 远端取消失败或回读探活仍存活 | 立即重试 `kaggle_release`；持续失败则上报管理员 `kaggle_force_terminate` |
