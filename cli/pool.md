# Kaggle Pool CLI (`kaggle pool` / `kaggle p`)

Connects the official Kaggle CLI to a **`kaggle-pool-mcp`** control plane (Cloudflare Workers + D1 + Vault v2 + Rclone Drive Hub) for multi-account Kaggle GPU/TPU scheduling, **Interactive Direct** Jupyter execution, and **Batch Commit** 12h runs — without requiring local plaintext `kaggle.json` credentials.

## Quick Setup

```bash
# Save pool endpoint, tokens, and default agent identity into ~/.kaggle/pool.json (mode 0600)
kaggle pool config set \
  --url http://127.0.0.1:8788 \
  --token <MCP_API_KEY> \
  --admin-token <ADMIN_TOKEN> \
  --agent claude-code

# Verify config (all tokens redacted)
kaggle pool config show

# Inspect multi-account weekly GPU/TPU hours, slots, and running instances
kaggle pool status --events
```

Environment variables are also supported: `KAGGLE_POOL_URL`, `KAGGLE_POOL_API_KEY`, `KAGGLE_POOL_ADMIN_TOKEN`, `KAGGLE_POOL_AGENT`.

## Dual Execution Modes

### 1. Interactive Direct Mode (~12s boot, persistent Python Kernel + Bash + Files + Rclone)

```bash
# Claim a 2x T4 GPU instance (auto-routes across verified accounts, respects weekly reserve floor)
kaggle pool claim -t "LoRA experiment" --hw t4x2

# Execute Python in the persistent Jupyter Kernel
kaggle pool exec <instance_id> -c "import torch; print(torch.cuda.device_count())"

# Execute Bash inside /kaggle/working
kaggle pool exec <instance_id> --lang bash -c "nvidia-smi && df -h /kaggle/working"

# Manage files
kaggle pool files <instance_id> write /kaggle/working/train.py --local ./train.py
kaggle pool files <instance_id> list /kaggle/working
kaggle pool files <instance_id> read /kaggle/working/metrics.json --local ./metrics.json

# Keep warm & update progress (recommended every 15-25 min to avoid Kaggle ~40-60m idle timeout)
kaggle pool heartbeat <instance_id> --progress "Epoch 3/10 val_loss=0.19"

# Archive outputs to an RW Rclone drive (zero plaintext credentials; FUSE mount is disabled on Kaggle)
kaggle pool drives transfer <instance_id> --op backup_archive --purpose archive --subpath exp01 --local-path /kaggle/working/out

# Release with read-back verification + automatic weekly quota settlement
kaggle pool release <instance_id> --note "Archived to Rclone"

# Ephemeral one-shot job (auto-claims, executes, and releases in finally)
kaggle pool run ./train.py --hw t4x2
```

### 2. Batch Commit Mode (12h unattended, offline competition GPUs, SSE live logs)

```bash
# Submit an air-gapped competition run with dataset/competition mounts
kaggle pool batch submit -f ./train.py -t "Offline L4 training" \
  --hw l4 --no-internet -c titanic -d owner/preprocessed-data --timeout 43200

# Poll status, inspect logs, and download output files
kaggle pool batch status <instance_id>
kaggle pool batch logs <instance_id> --tail 100
kaggle pool batch outputs <instance_id> -o ./batch_outputs
```

### 3. External Notebook Attach

```bash
kaggle pool attach "https://kkb-production.jupyter-proxy.kaggle.net/k/<id>/<token>/proxy" \
  -t "Browser T4 session" --hw t4x2
```

## Account & Drive Onboarding (Admin)

```bash
# Import local ~/.kaggle/credentials.json, ~/.kaggle/access_token, or ~/.kaggle/kaggle.json into Vault
kaggle pool accounts import --label Verified-01 --tier verified --max-gpu 1 --gpu-floor 2.0

# Or pipe a KGAT_ / KGRT_ token via stdin (zero shell history / zero echo)
echo "KGAT_..." | kaggle pool accounts import --token-stdin --label Verified-02 --tier verified

# Or run OAuth2 PKCE login directly into the Vault
kaggle pool accounts oauth-login --label Verified-03 --tier verified

# Import Rclone remotes (ro for datasets, rw for archives/transit)
kaggle pool drives import -f ~/.config/rclone/rclone.conf --mode rw --purpose archive --base-path Kaggle-Backups
```
