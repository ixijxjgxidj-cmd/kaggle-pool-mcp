# kaggle-pool-mcp

A zero-runtime-dependency Cloudflare Workers + D1 control plane for a **dual-mode Kaggle pool**: Interactive Direct Jupyter sessions, detached Batch Commit jobs, and encrypted external attachments. Includes 19 Streamable HTTP MCP tools, authenticated REST API, a zero-build dual-theme dashboard and a single-use Rclone Drive Hub.

## Local setup

```sh
npm install
cp .dev.vars.example .dev.vars
# Replace the three independent secret values in .dev.vars.
npm run db:migrate:local
npm run dev:demo
```

Open `http://localhost:8788`, enter the MCP key (read/claim/execute) or Admin token (account/drive/settings administration). Demo mode is opt-in and seeds only an empty database. Demo credentials are synthetic. Authentication tokens are held in page memory, not localStorage.

```sh
npm run typecheck
npm test
```

## Deploy

Create the D1 database (`wrangler d1 create kaggle-pool-db`), copy `wrangler.toml` to a gitignored `wrangler.local.toml`, and fill in your real `database_id` and `PUBLIC_BASE_URL`. Store `MCP_API_KEY`, `ADMIN_TOKEN`, and `VAULT_MASTER_KEY` with `wrangler secret put` (independently generated strong random values). Run `npx wrangler d1 migrations apply kaggle-pool-db --remote -c wrangler.local.toml` and `npx wrangler deploy -c wrangler.local.toml`. Keep `KAGGLE_PROVIDER=real` and `ENABLE_DEMO_SEED=false` in production. Cron reconciliation runs every two minutes.

## Interfaces

- Dashboard: `/`, `/index.html`; health: `/api/health`.
- MCP: authenticated `POST /mcp`, protocol `2025-03-26`; stateless JSON responses. `GET /mcp` is a bounded SSE readiness stream. No server session header is required.
- REST: `/api/pool`, `/api/accounts`, `/api/settings`, `/api/dispatch-events`, `/api/quota-snapshots`, `/api/reconcile`, `/api/drives`.
- Allocate: `POST /api/instances/claim`, `/batch`, `/attach`. Response is `{instance, attempted_path?}`; supply a fixed `agent` identity and optional `thread_id`.
- Runtime: `POST /api/instances/:id/exec`, `/files`, `/heartbeat`, `/release`, `/drive-exec`; batch reads: `GET /status`, `/logs`, `/outputs`. GET reads require `?agent=...`. Release returns `verified_removed` and `quota_synced`; **do not assume a failed verification stopped billing**. Failed cancellations remain `releasing` for re-check/retry.
- Admin: accounts CRUD, clear cooldown, settings PATCH, `/adopt`, `/force-terminate`, drives CRUD.
- Drive: `/api/drives/request` issues a ten-minute single-use grant. `/api/drives/grants/:id/redeem` is an explicit authenticated credential-materialization channel for local CLI use (no-store, never an MCP tool). Prefer `/drive-exec`, which injects a 0600 config directly and cleans it with a trap. RO/RW policy is checked both at grant issue and redemption.

## Security and API nuances

All account credentials, Jupyter URLs and Rclone configs use **Vault v2 HKDF-SHA256 + AES-256-GCM**, isolated by `account:<id>`, `instance:<id>` and `drive:<id>` contexts. Public views exclude ciphertext and secrets. Ownership protects every instance operation; only Admin may adopt or force-terminate. Cross-origin browser requests are rejected. Tokens must never be passed in URL query parameters.

Interactive Jupyter URLs accept only public HTTPS `*.jupyter-proxy.kaggle.net` hosts, port 443. Raw dot-segment traversal, encoded separators, IP literals, userinfo, metadata/local names, controls and redirects are rejected. `ALLOWED_JUPYTER_HOST_SUFFIXES` is a comma-separated operator-only override for controlled custom proxies.

Real requests use Kaggle's `api.kaggle.com/v1` RPC endpoints and the explicit `kaggle-pool-mcp/1.0` User-Agent. OAuth account refresh uses `users.AccountService/GenerateAccessToken`; quota duration parsing supports numeric seconds, protobuf `"3600s"` strings and duration objects. Batch logging reads bounded SSE frames (until END_OF_LOG), falls back to output logs, and returns file URLs without downloading artifacts. Jupyter execution waits for kernel readiness and both execute_reply and idle, supports text/UTF-8/Jupyter binary frames, and retries XSRF mutations with the returned cookie. `/kaggle/input` and `/tmp` file operations use a Python helper rather than assuming the Contents API serves those directories.

**Hardware availability is account/competition dependent.** Hardware labels map to official Kaggle `machineShape` names (`t4x2`→`NvidiaTeslaT4`, `l4`→`NvidiaL4`, `l4x1`→`NvidiaL4X1`, `a100`→`NvidiaTeslaA100`, `h100`→`NvidiaH100`, `rtx_pro_6000`→`NvidiaRtxPro6000`, `tpu_v5e8`→`TpuV5E8`, `tpu_v6e8`→`TpuV6E8`), and `machine_shape` may override this when Kaggle expects a custom entitlement shape. GPU and TPU routing uses configured quotas and tier preferences; the remote API remains authoritative. High-end accelerators are not guaranteed for ordinary Verified accounts.

**OAuth PKCE & Credential Onboarding.** By default, PKCE uses Kaggle's `kagglesdk` OAuth endpoints (`https://www.kaggle.com/api/v1/oauth2/authorize` with `scope=resources.admin:*` and `POST https://api.kaggle.com/v1/security.OAuthService/ExchangeOAuthToken`). The manual `oauth_code` flow defaults to `client_id=kagglesdk` and redirect `https://www.kaggle.com/account/api/oauth/token`; `web_callback` requires a registered `KAGGLE_OAUTH_CLIENT_ID` (and optional `KAGGLE_OAUTH_CLIENT_SECRET`, `KAGGLE_OAUTH_AUTHORIZE_URL`, `KAGGLE_OAUTH_TOKEN_URL`). `KGAT_` API token and legacy key onboarding do not depend on OAuth. PKCE sessions are 15-minute, encrypted, and single-use.

## Companion CLI & Agent Skill

- **CLI (`cli/`)**: Bundled `kaggle pool` (alias `kaggle p`) extension for official `Kaggle/kaggle-cli` (`cli/pool_client.py`, `cli/pool.md`, `cli/test_cli_pool.py`, and `cli/kaggle-cli-pool.patch`) supporting `config`, `status`, `reconcile`, `claim`, `exec`, `run`, `files`, `heartbeat`, `attach`, `release`, `batch`, `drives`, `accounts`, `adopt`, and `force-terminate`.
- **Agent Skill**: See `skills/kaggle-pool-management/SKILL.md` for full dual-mode SOP and error handling.

**Kaggle does not support FUSE.** mount_ro/mount_rw return 422 FUSE_NOT_SUPPORTED_ON_KAGGLE. Use read/transit_download copies, or write/backup_archive to a RW drive. Long work should run detached (`nohup` within the runtime); exec is bounded at 180 seconds. `/kaggle/working` is temporary: archive valuable outputs before release. Attached release detaches locally unless `cancel_remote=true` and a valid kernel_session_id exists.

Atomic D1 admission checks active slots and local quota reservations in one SQL insert. External quota reservations are flagged rather than silently adopted. Reconciliation can discover recent external batches; orphan hardware is conservatively unknown/CPU until admin metadata reconciliation. Remote API coverage is verified with mocked-fetch tests, **not a live paid Kaggle allocation**.
