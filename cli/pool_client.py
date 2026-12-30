#!/usr/bin/python
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Client and CLI handlers for `kaggle pool` (integrating kaggle-pool-mcp).

Connects Kaggle CLI to a `kaggle-pool-mcp` control plane (Cloudflare Workers + D1)
for multi-account Kaggle GPU/TPU pooling, Interactive Direct Jupyter execution,
Batch Commit runs, Rclone Drive Hub transfers, and Vault-encrypted account onboarding.

Security invariants:
- Never prints plaintext KGAT_/KGRT_ tokens, legacy API keys, Rclone secrets, or Jupyter proxy URLs.
- Local pool config is written atomically with mode 0600 (`~/.kaggle/pool.json`).
"""

from __future__ import annotations

import base64
import json
import os
import re
import sys
import tempfile
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any

import requests

DEFAULT_POOL_URL = "http://127.0.0.1:8788"
DEFAULT_POOL_CONFIG_PATH = Path.home() / ".kaggle" / "pool.json"
USER_AGENT = "kaggle-cli-pool/1.0 (+https://github.com/Kaggle/kaggle-cli)"

_SECRET_REDACT_PATTERNS = [
    (re.compile(r"KGAT_[A-Za-z0-9._-]+"), "[REDACTED_KGAT]"),
    (re.compile(r"KGRT_[A-Za-z0-9._-]+"), "[REDACTED_KGRT]"),
    (re.compile(r"(/k/[^/\s?#]+/)([^/\s?#]+)"), r"\1[REDACTED]"),
    (re.compile(r"([?&](?:token|access_token|key)=)([^&\s#]+)", re.IGNORECASE), r"\1[REDACTED]"),
]


def redact_secrets(text: str) -> str:
    """Scrub Kaggle tokens and Jupyter proxy tokens from CLI output/errors."""
    out = str(text or "")
    for pat, repl in _SECRET_REDACT_PATTERNS:
        out = pat.sub(repl, out)
    return out


class PoolCliError(ValueError):
    """User-facing error raised by `kaggle pool` commands."""


def _pool_config_path() -> Path:
    custom = (os.environ.get("KAGGLE_POOL_CONFIG") or "").strip()
    if custom:
        return Path(custom).expanduser()
    return DEFAULT_POOL_CONFIG_PATH


def load_pool_config() -> dict[str, str]:
    path = _pool_config_path()
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return {str(k): str(v) for k, v in raw.items() if v is not None}
    except Exception:
        return {}
    return {}


def save_pool_config(data: dict[str, str]) -> Path:
    path = _pool_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".pool.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            try:
                os.chmod(tmp_name, 0o600)
            except OSError:
                pass
            json.dump(data, fh, indent=2)
            fh.write("\n")
        os.replace(tmp_name, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except BaseException:
        try:
            os.remove(tmp_name)
        except OSError:
            pass
        raise
    return path


def resolve_pool_url(cli_url: str | None = None) -> str:
    cfg = load_pool_config()
    url = (cli_url or os.environ.get("KAGGLE_POOL_URL") or cfg.get("url") or DEFAULT_POOL_URL).strip()
    return url.rstrip("/")


def resolve_pool_token(cli_token: str | None = None, *, require_admin: bool = False) -> str:
    cfg = load_pool_config()
    if cli_token and cli_token.strip():
        return cli_token.strip()
    if require_admin:
        token = (os.environ.get("KAGGLE_POOL_ADMIN_TOKEN") or cfg.get("admin_token") or "").strip()
        if not token:
            raise PoolCliError(
                "Admin token required. Pass --token, set KAGGLE_POOL_ADMIN_TOKEN, "
                "or run `kaggle pool config set --admin-token <ADMIN_TOKEN>`."
            )
        return token
    token = (
        os.environ.get("KAGGLE_POOL_API_KEY")
        or os.environ.get("KAGGLE_POOL_ADMIN_TOKEN")
        or cfg.get("token")
        or cfg.get("admin_token")
        or ""
    ).strip()
    if not token:
        raise PoolCliError(
            "Pool auth token required. Pass --token, set KAGGLE_POOL_API_KEY / KAGGLE_POOL_ADMIN_TOKEN, "
            "or run `kaggle pool config set --token <MCP_API_KEY>`."
        )
    return token


def resolve_agent_name(cli_agent: str | None = None) -> str:
    cfg = load_pool_config()
    agent = (cli_agent or os.environ.get("KAGGLE_POOL_AGENT") or cfg.get("agent") or "kaggle-cli").strip()
    return agent or "kaggle-cli"


class KagglePoolClient:
    """Thin HTTP client for `kaggle-pool-mcp` REST control plane."""

    def __init__(self, base_url: str, token: str, timeout: float = 190.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self._session = requests.Session()
        if sys.platform == "win32" and not any(
            os.environ.get(k) for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy")
        ):
            # Work around CPython's getproxies() skipping Windows registry proxy when NO_PROXY is set.
            if not requests.utils.should_bypass_proxies(self.base_url, no_proxy=None):
                reg_proxies = {
                    k: v
                    for k, v in urllib.request.getproxies_registry().items()
                    if k in ("http", "https") and v
                }
                if reg_proxies:
                    self._session.proxies.update(reg_proxies)
        self._session.headers.update(
            {
                "Authorization": f"Bearer {token}",
                "Accept": "application/json",
                "User-Agent": USER_AGENT,
            }
        )

    def request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        try:
            resp = self._session.request(
                method=method.upper(),
                url=url,
                params={k: v for k, v in (params or {}).items() if v is not None},
                json=json_body,
                timeout=timeout or self.timeout,
            )
        except requests.RequestException as exc:
            raise PoolCliError(f"Network error contacting kaggle-pool-mcp ({self.base_url}): {redact_secrets(str(exc))}")

        text = resp.text or ""
        parsed: Any = None
        if text.strip():
            try:
                parsed = resp.json()
            except ValueError:
                parsed = None

        if not resp.ok:
            err_msg = ""
            err_code = ""
            if isinstance(parsed, dict):
                err_msg = str(parsed.get("error") or parsed.get("message") or "")
                err_code = str(parsed.get("code") or "")
            if not err_msg:
                err_msg = text[:400] or resp.reason or f"HTTP {resp.status_code}"
            prefix = f"Pool API error ({resp.status_code}" + (f" {err_code}" if err_code else "") + ")"
            raise PoolCliError(f"{prefix}: {redact_secrets(err_msg)}")

        if isinstance(parsed, dict):
            return parsed
        return {"data": parsed}


def _emit_json(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def _make_client(pool_url: str | None, pool_token: str | None, *, require_admin: bool = False) -> KagglePoolClient:
    return KagglePoolClient(
        base_url=resolve_pool_url(pool_url),
        token=resolve_pool_token(pool_token, require_admin=require_admin),
    )


# ---------------------------------------------------------------------------
# Config commands
# ---------------------------------------------------------------------------


def pool_config_set_cli(
    pool_url: str | None = None,
    pool_token: str | None = None,
    admin_token: str | None = None,
    agent: str | None = None,
    json_output: bool = False,
) -> str:
    cfg = load_pool_config()
    if pool_url:
        cfg["url"] = pool_url.strip().rstrip("/")
    if pool_token:
        cfg["token"] = pool_token.strip()
    if admin_token:
        cfg["admin_token"] = admin_token.strip()
    if agent:
        cfg["agent"] = agent.strip()
    if not any([pool_url, pool_token, admin_token, agent]):
        raise PoolCliError("Specify at least one of --url, --token, --admin-token, or --agent.")
    saved_path = save_pool_config(cfg)
    result = {
        "saved": True,
        "config_path": str(saved_path),
        "url": cfg.get("url", DEFAULT_POOL_URL),
        "agent": cfg.get("agent", "kaggle-cli"),
        "token_configured": bool(cfg.get("token")),
        "admin_token_configured": bool(cfg.get("admin_token")),
    }
    if json_output:
        return _emit_json(result)
    return (
        f"Saved kaggle-pool config to {saved_path}\n"
        f"  url         : {result['url']}\n"
        f"  agent       : {result['agent']}\n"
        f"  api_token   : {'[SET]' if result['token_configured'] else '[UNSET]'}\n"
        f"  admin_token : {'[SET]' if result['admin_token_configured'] else '[UNSET]'}\n"
    )


def pool_config_show_cli(json_output: bool = False, **_ignored: Any) -> str:
    cfg = load_pool_config()
    info = {
        "config_path": str(_pool_config_path()),
        "url": resolve_pool_url(),
        "agent": resolve_agent_name(),
        "api_token_configured": bool(os.environ.get("KAGGLE_POOL_API_KEY") or cfg.get("token")),
        "admin_token_configured": bool(os.environ.get("KAGGLE_POOL_ADMIN_TOKEN") or cfg.get("admin_token")),
    }
    if json_output:
        return _emit_json(info)
    return (
        f"Kaggle Pool CLI Config ({info['config_path']})\n"
        f"  url         : {info['url']}\n"
        f"  agent       : {info['agent']}\n"
        f"  api_token   : {'[SET]' if info['api_token_configured'] else '[UNSET]'}\n"
        f"  admin_token : {'[SET]' if info['admin_token_configured'] else '[UNSET]'}\n"
    )


# ---------------------------------------------------------------------------
# Pool overview & reconcile
# ---------------------------------------------------------------------------


def pool_status_cli(
    pool_url: str | None = None,
    pool_token: str | None = None,
    include_events: bool = False,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    params = {"include_dispatch_events": "true"} if include_events else None
    pool = client.request("GET", "/api/pool", params=params)
    if json_output:
        return _emit_json(pool)

    s = pool.get("summary", {})
    accounts = pool.get("accounts", [])
    top_instances = pool.get("instances", [])
    sampled_at = str(pool.get("sampled_at") or "")
    mode = str(pool.get("provider_mode") or pool.get("provider") or "unknown").upper()

    total_accounts = s.get("total_accounts", s.get("accounts", len(accounts)))
    basic_accounts = s.get("basic_accounts", sum(1 for a in accounts if str(a.get("tier")).lower() == "basic"))
    verified_accounts = s.get("verified_accounts", sum(1 for a in accounts if str(a.get("tier")).lower() == "verified"))
    comp_accounts = s.get("competition_accounts", sum(1 for a in accounts if str(a.get("tier")).lower() == "competition"))
    gpu_rem_total = float(s.get("total_gpu_remaining_hours", s.get("gpu_remaining_hours", 0)) or 0)
    tpu_rem_total = float(s.get("total_tpu_remaining_hours", s.get("tpu_remaining_hours", 0)) or 0)
    active_inter = s.get("active_interactive_instances", s.get("interactive_active", 0))
    active_batch = s.get("active_batch_instances", s.get("batch_active", 0))

    lines = [
        f"=== Kaggle Pool Status ({mode}) ===",
        (
            f"Accounts: {total_accounts} "
            f"(Basic={basic_accounts}, Verified={verified_accounts}, "
            f"Competition={comp_accounts}) | "
            f"GPU Rem: {gpu_rem_total:.2f}h | "
            f"TPU Rem: {tpu_rem_total:.2f}h | "
            f"Active: {active_inter} interactive / "
            f"{active_batch} batch"
        ),
    ]

    alerts = list(pool.get("alerts", []))
    for acct in accounts:
        if acct.get("external_quota_alert"):
            alerts.append(
                {
                    "account_label": acct.get("label") or acct.get("account_id"),
                    "message": "External Kaggle GPU/TPU quota reserved outside pool",
                }
            )
    if alerts:
        lines.append(f"\n[ALERT] {len(alerts)} external quota / runtime alert(s):")
        for al in alerts:
            if isinstance(al, dict):
                lines.append(f"  - {al.get('account_label') or al.get('account_id')}: {al.get('message') or al}")
            else:
                lines.append(f"  - {al}")

    orphans = pool.get("orphans", [])
    if orphans:
        lines.append(f"\n[ORPHANS] {len(orphans)} unregistered instance(s):")
        for o in orphans:
            lines.append(
                f"  - {o.get('instance_id')} | {o.get('account_label') or o.get('account_id')} "
                f"| mode={o.get('mode')} hw={o.get('hardware_type')} ref={o.get('kernel_ref') or '-'}"
            )

    instances_by_account: dict[str, list[dict[str, Any]]] = {}
    for inst in top_instances:
        if inst.get("state") == "terminated":
            continue
        aid = str(inst.get("account_id") or "")
        instances_by_account.setdefault(aid, []).append(inst)

    lines.append("")
    header = (
        f"{'LABEL':<14} {'TIER':<11} {'GPU_REM':>9} {'TPU_REM':>9} "
        f"{'CPU':>5} {'GPU':>5} {'TPU':>5} {'HEALTH':<9} {'COOLDOWN':<11} {'USER'}"
    )
    lines.append(header)
    lines.append("-" * len(header))

    def _in_cd(acct_obj: dict[str, Any], flag_key: str, until_key: str) -> bool:
        if acct_obj.get(flag_key):
            return True
        until_val = acct_obj.get(until_key)
        if not until_val:
            return False
        return (not sampled_at) or str(until_val) > sampled_at

    for acct in accounts:
        cds = []
        if _in_cd(acct, "cpu_in_cooldown", "cpu_cooldown_until"):
            cds.append("CPU")
        if _in_cd(acct, "gpu_in_cooldown", "gpu_cooldown_until"):
            cds.append("GPU")
        if _in_cd(acct, "tpu_in_cooldown", "tpu_cooldown_until"):
            cds.append("TPU")
        cd_str = ",".join(cds) if cds else "-"
        lines.append(
            f"{str(acct.get('label', '')):<14} {str(acct.get('tier', '')).upper():<11} "
            f"{float(acct.get('gpu_remaining_hours', 0)):>8.2f}h "
            f"{float(acct.get('tpu_remaining_hours', 0)):>8.2f}h "
            f"{acct.get('active_cpu_count', 0):>2}/{acct.get('max_cpu_slots', 0):<2} "
            f"{acct.get('active_gpu_count', 0):>2}/{acct.get('max_gpu_slots', 0):<2} "
            f"{acct.get('active_tpu_count', 0):>2}/{acct.get('max_tpu_slots', 0):<2} "
            f"{str(acct.get('token_health', 'unknown')):<9} {cd_str:<11} "
            f"{acct.get('kaggle_username', '')}"
        )
        acct_insts = acct.get("instances")
        if acct_insts is None:
            acct_insts = instances_by_account.get(str(acct.get("account_id") or ""), [])
        for inst in acct_insts:
            owner = inst.get("owner_agent") or "ORPHAN"
            lines.append(
                f"    `- [{inst.get('state')}] {inst.get('instance_id')} "
                f"mode={inst.get('mode')} hw={inst.get('hardware_type')} "
                f"agent={owner} task={inst.get('task_title') or '-'} "
                f"({inst.get('task_progress') or ''})"
            )

    if include_events and pool.get("dispatch_events"):
        lines.append("\nRecent Dispatch Events:")
        for ev in pool["dispatch_events"][:10]:
            lines.append(
                f"  - {ev.get('created_at', '')} outcome={ev.get('outcome')} "
                f"hw={ev.get('requested_hardware')} agent={ev.get('owner_agent')} "
                f"account={ev.get('final_account_label') or ev.get('final_account_id') or '-'} "
                f"reason={ev.get('overflow_reason') or ev.get('reason') or '-'}"
            )

    return "\n".join(lines) + "\n"


def pool_reconcile_cli(
    pool_url: str | None = None,
    pool_token: str | None = None,
    account_id: str | None = None,
    refresh_quota: bool = False,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    body: dict[str, Any] = {"refresh_quota": bool(refresh_quota)}
    if account_id:
        body["account_id"] = account_id
    res = client.request("POST", "/api/reconcile", json_body=body)
    if json_output:
        return _emit_json(res)
    advanced = res.get("advanced", 0)
    terminated = res.get("terminated", res.get("total_terminated_missing", 0))
    orphans = res.get("orphans", res.get("total_discovered_orphans", 0))
    warnings = res.get("warnings", res.get("total_flagged_idle_warning", 0))
    errors = res.get("errors", [])
    return (
        f"Reconciled pool at {res.get('reconciled_at', '')}\n"
        f"  advanced   : {advanced}\n"
        f"  terminated : {terminated}\n"
        f"  orphans    : {orphans}\n"
        f"  warnings   : {warnings}\n"
        f"  errors     : {len(errors) if isinstance(errors, list) else errors}\n"
    )


# ---------------------------------------------------------------------------
# Interactive Direct mode commands
# ---------------------------------------------------------------------------


def pool_claim_cli(
    task_title: str,
    hardware_type: str = "t4x2",
    agent: str | None = None,
    thread_id: str | None = None,
    session_name: str | None = None,
    no_internet: bool = False,
    datasets: list[str] | None = None,
    competitions: list[str] | None = None,
    models: list[str] | None = None,
    notebook_slug: str | None = None,
    wait_ready_seconds: int | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    payload: dict[str, Any] = {
        "agent": resolve_agent_name(agent),
        "task_title": task_title,
        "hardware_type": hardware_type,
        "enable_internet": not no_internet,
    }
    if thread_id:
        payload["thread_id"] = thread_id
    if session_name:
        payload["session_name"] = session_name
    if datasets:
        payload["dataset_data_sources"] = datasets
    if competitions:
        payload["competition_data_sources"] = competitions
    if models:
        payload["model_data_sources"] = models
    if notebook_slug:
        payload["notebook_slug"] = notebook_slug
    if wait_ready_seconds is not None:
        payload["wait_ready_seconds"] = wait_ready_seconds

    res = client.request("POST", "/api/instances/claim", json_body=payload)
    if json_output:
        return _emit_json(res)
    inst = res.get("instance", {})
    return (
        f"Claimed Kaggle interactive instance:\n"
        f"  instance_id  : {inst.get('instance_id')}\n"
        f"  state        : {inst.get('state')}\n"
        f"  account      : {res.get('account_label')} ({res.get('kaggle_username') or res.get('account_id')})\n"
        f"  hardware     : {inst.get('hardware_type')} ({inst.get('machine_shape') or 'CPU'})\n"
        f"  kernel_ref   : {inst.get('kernel_ref') or '-'}\n"
        f"  session_id   : {inst.get('kernel_session_id') or '-'}\n"
        f"  owner_agent  : {inst.get('owner_agent')}\n"
    )


def _read_code_source(code: str | None, file_path: str | None, use_stdin: bool) -> str:
    sources = sum(bool(x) for x in (code is not None, file_path is not None, use_stdin))
    if sources == 0:
        if not sys.stdin.isatty():
            return sys.stdin.read()
        raise PoolCliError("Provide code via -c/--code, -f/--file, or --stdin (or pipe via stdin).")
    if sources > 1:
        raise PoolCliError("Specify only one of -c/--code, -f/--file, or --stdin.")
    if code is not None:
        return code
    if use_stdin:
        return sys.stdin.read()
    assert file_path is not None
    p = Path(file_path).expanduser()
    if not p.is_file():
        raise PoolCliError(f"Code file not found: {p}")
    return p.read_text(encoding="utf-8")


def pool_exec_cli(
    instance_id: str,
    code: str | None = None,
    file_path: str | None = None,
    use_stdin: bool = False,
    language: str = "python",
    timeout_seconds: int = 60,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    source = _read_code_source(code, file_path, use_stdin)
    client = _make_client(pool_url, pool_token)
    res = client.request(
        "POST",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/exec",
        json_body={
            "agent": resolve_agent_name(agent),
            "code": source,
            "language": language,
            "timeout_seconds": timeout_seconds,
        },
        timeout=max(timeout_seconds + 20, 60),
    )
    if json_output:
        out = _emit_json(res)
        if res.get("status") == "error":
            sys.stdout.write(out)
            raise PoolCliError("Remote execution failed (status=error).")
        return out

    stdout = res.get("stdout") or ""
    stderr = res.get("stderr") or ""
    if stderr:
        sys.stderr.write(stderr)
        if not stderr.endswith("\n"):
            sys.stderr.write("\n")
    if res.get("status") == "error":
        if stdout:
            sys.stdout.write(stdout)
            if not stdout.endswith("\n"):
                sys.stdout.write("\n")
        raise PoolCliError("Remote execution returned status=error.")
    return stdout + ("" if not stdout or stdout.endswith("\n") else "\n")


def pool_run_cli(
    file_path: str,
    hardware_type: str = "t4x2",
    task_title: str | None = None,
    language: str | None = None,
    timeout_seconds: int = 180,
    keep: bool = False,
    no_internet: bool = False,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    """Ephemeral one-shot interactive run: claim -> exec -> always release (unless --keep)."""
    p = Path(file_path).expanduser()
    if not p.is_file():
        raise PoolCliError(f"Script file not found: {p}")
    source = p.read_text(encoding="utf-8")
    resolved_lang = language or ("bash" if p.suffix.lower() in (".sh", ".bash") else "python")
    resolved_agent = resolve_agent_name(agent)
    client = _make_client(pool_url, pool_token)

    claim_res = client.request(
        "POST",
        "/api/instances/claim",
        json_body={
            "agent": resolved_agent,
            "task_title": task_title or f"One-shot run: {p.name}",
            "hardware_type": hardware_type,
            "enable_internet": not no_internet,
        },
    )
    inst = claim_res.get("instance", {})
    instance_id = inst.get("instance_id")
    if not instance_id:
        raise PoolCliError("Claim succeeded but response did not contain instance_id.")

    print(
        f"[kaggle pool run] Claimed {instance_id} on {claim_res.get('account_label')} ({hardware_type})",
        file=sys.stderr,
    )

    exec_res: dict[str, Any] = {}
    release_res: dict[str, Any] | None = None
    exec_error: Exception | None = None
    try:
        exec_res = client.request(
            "POST",
            f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/exec",
            json_body={
                "agent": resolved_agent,
                "code": source,
                "language": resolved_lang,
                "timeout_seconds": timeout_seconds,
            },
            timeout=max(timeout_seconds + 20, 60),
        )
    except Exception as exc:
        exec_error = exc
    finally:
        if not keep:
            try:
                release_res = client.request(
                    "POST",
                    f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/release",
                    json_body={"agent": resolved_agent, "note": f"Auto-released after kaggle pool run ({p.name})"},
                )
                print(
                    f"[kaggle pool run] Released {instance_id} (verified_removed={release_res.get('verified_removed')})",
                    file=sys.stderr,
                )
            except Exception as rel_exc:
                print(
                    f"[kaggle pool run] WARNING: Failed to auto-release {instance_id}: {redact_secrets(str(rel_exc))}",
                    file=sys.stderr,
                )

    if exec_error is not None:
        raise exec_error

    if json_output:
        combined = {"claim": claim_res, "exec": exec_res, "release": release_res}
        out = _emit_json(combined)
        if exec_res.get("status") == "error":
            sys.stdout.write(out)
            raise PoolCliError("One-shot run failed (status=error).")
        return out

    stderr = exec_res.get("stderr") or ""
    if stderr:
        sys.stderr.write(stderr)
        if not stderr.endswith("\n"):
            sys.stderr.write("\n")
    stdout = exec_res.get("stdout") or ""
    if exec_res.get("status") == "error":
        if stdout:
            sys.stdout.write(stdout)
        raise PoolCliError("One-shot run returned status=error.")
    return stdout + ("" if not stdout or stdout.endswith("\n") else "\n")


def pool_files_cli(
    instance_id: str,
    action: str,
    remote_path: str | None = None,
    local_file: str | None = None,
    content: str | None = None,
    encoding: str = "utf8",
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    payload: dict[str, Any] = {
        "agent": resolve_agent_name(agent),
        "action": action,
    }
    if remote_path:
        payload["path"] = remote_path
    if action == "write":
        if local_file:
            p = Path(local_file).expanduser()
            if not p.is_file():
                raise PoolCliError(f"Local file not found: {p}")
            raw_bytes = p.read_bytes()
            if encoding == "base64":
                payload["content"] = base64.b64encode(raw_bytes).decode("ascii")
                payload["encoding"] = "base64"
            else:
                try:
                    payload["content"] = raw_bytes.decode("utf-8")
                    payload["encoding"] = "utf8"
                except UnicodeDecodeError:
                    payload["content"] = base64.b64encode(raw_bytes).decode("ascii")
                    payload["encoding"] = "base64"
        elif content is not None:
            payload["content"] = content
            payload["encoding"] = encoding
        else:
            raise PoolCliError("Action 'write' requires --local or --content.")

    res = client.request(
        "POST",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/files",
        json_body=payload,
    )
    if action == "read" and local_file:
        out_p = Path(local_file).expanduser()
        out_p.parent.mkdir(parents=True, exist_ok=True)
        file_obj = res.get("file", res)
        fmt = file_obj.get("format", "text")
        raw_content = str(file_obj.get("content", ""))
        if fmt == "base64":
            out_p.write_bytes(base64.b64decode(raw_content))
        else:
            out_p.write_text(raw_content, encoding="utf-8")
        if json_output:
            return _emit_json({"saved_to": str(out_p), "path": file_obj.get("path"), "format": fmt})
        return f"Saved remote file {file_obj.get('path')} to {out_p}\n"

    if json_output:
        return _emit_json(res)

    if action == "list":
        entries = res.get("files") if isinstance(res.get("files"), list) else res.get("entries", [])
        if not entries:
            return "(empty directory)\n"
        lines = [f"{'TYPE':<10} {'SIZE':>10} {'PATH'}"]
        lines.append("-" * 48)
        for e in entries:
            size_str = str(e.get("size")) if e.get("size") is not None else "-"
            lines.append(f"{str(e.get('type', 'file')):<10} {size_str:>10} {e.get('path', e.get('name', ''))}")
        return "\n".join(lines) + "\n"
    if action == "read":
        file_obj = res.get("file", res)
        text = str(file_obj.get("content", ""))
        return text + ("" if not text or text.endswith("\n") else "\n")
    return f"Wrote {res.get('bytes', 0)} byte(s) to {res.get('path', remote_path)}\n"


def pool_heartbeat_cli(
    instance_id: str,
    task_progress: str | None = None,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    body: dict[str, Any] = {"agent": resolve_agent_name(agent)}
    if task_progress is not None:
        body["task_progress"] = task_progress
    res = client.request(
        "POST",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/heartbeat",
        json_body=body,
    )
    if json_output:
        return _emit_json(res)
    inst = res.get("instance", {})
    return (
        f"Heartbeat recorded for {inst.get('instance_id', instance_id)} "
        f"(state={inst.get('state', 'active')}, last_heartbeat_at={inst.get('last_heartbeat_at', '')})\n"
    )


def pool_attach_cli(
    jupyter_url: str,
    task_title: str,
    hardware_type: str = "t4x2",
    kernel_session_id: int | None = None,
    account_id: str | None = None,
    thread_id: str | None = None,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    payload: dict[str, Any] = {
        "agent": resolve_agent_name(agent),
        "task_title": task_title,
        "jupyter_url": jupyter_url,
        "hardware_type": hardware_type,
    }
    if kernel_session_id is not None:
        payload["kernel_session_id"] = kernel_session_id
    if account_id:
        payload["account_id"] = account_id
    if thread_id:
        payload["thread_id"] = thread_id

    res = client.request("POST", "/api/instances/attach", json_body=payload)
    if json_output:
        return _emit_json(res)
    inst = res.get("instance", {})
    return (
        f"Attached external Kaggle Jupyter session (URL encrypted in Vault):\n"
        f"  instance_id : {inst.get('instance_id')}\n"
        f"  mode        : {inst.get('mode')}\n"
        f"  hardware    : {inst.get('hardware_type')}\n"
        f"  owner_agent : {inst.get('owner_agent')}\n"
    )


def pool_release_cli(
    instance_id: str,
    note: str | None = None,
    cancel_remote: bool = False,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    body: dict[str, Any] = {
        "agent": resolve_agent_name(agent),
        "cancel_remote": bool(cancel_remote),
    }
    if note:
        body["note"] = note
    res = client.request(
        "POST",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/release",
        json_body=body,
    )
    if json_output:
        return _emit_json(res)
    inst = res.get("instance", {})
    lines = [
        f"Release result for {inst.get('instance_id', instance_id)}:",
        f"  state            : {inst.get('state')}",
        f"  verified_removed : {res.get('verified_removed')}",
    ]
    if res.get("quota_updated") or res.get("quota_synced"):
        gpu_rem = res.get("gpu_remaining_hours")
        tpu_rem = res.get("tpu_remaining_hours")
        quota_obj = res.get("quota") if isinstance(res.get("quota"), dict) else {}
        if gpu_rem is None:
            gpu_rem = quota_obj.get("gpu_remaining_hours")
        if tpu_rem is None:
            tpu_rem = quota_obj.get("tpu_remaining_hours")
        lines.append(
            f"  quota_synced     : GPU remaining={gpu_rem}h, "
            f"TPU remaining={tpu_rem}h"
        )
    if res.get("warning"):
        lines.append(f"  WARNING          : {res.get('warning')}")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Batch Commit mode commands
# ---------------------------------------------------------------------------


def pool_batch_submit_cli(
    file_path: str,
    task_title: str,
    hardware_type: str = "t4x2",
    kernel_type: str | None = None,
    no_internet: bool = False,
    timeout_seconds: int | None = None,
    datasets: list[str] | None = None,
    competitions: list[str] | None = None,
    models: list[str] | None = None,
    kernels: list[str] | None = None,
    notebook_slug: str | None = None,
    thread_id: str | None = None,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    p = Path(file_path).expanduser()
    if not p.is_file():
        raise PoolCliError(f"Batch source file not found: {p}")
    code_text = p.read_text(encoding="utf-8")
    inferred_type = kernel_type or ("notebook" if p.suffix.lower() == ".ipynb" else "script")

    client = _make_client(pool_url, pool_token)
    payload: dict[str, Any] = {
        "agent": resolve_agent_name(agent),
        "task_title": task_title,
        "code": code_text,
        "hardware_type": hardware_type,
        "language": "python",
        "kernel_type": inferred_type,
        "enable_internet": not no_internet,
    }
    if timeout_seconds is not None:
        payload["session_timeout_seconds"] = timeout_seconds
    if datasets:
        payload["dataset_data_sources"] = datasets
    if competitions:
        payload["competition_data_sources"] = competitions
    if models:
        payload["model_data_sources"] = models
    if kernels:
        payload["kernel_data_sources"] = kernels
    if notebook_slug:
        payload["notebook_slug"] = notebook_slug
    if thread_id:
        payload["thread_id"] = thread_id

    res = client.request("POST", "/api/instances/batch", json_body=payload)
    if json_output:
        return _emit_json(res)
    inst = res.get("instance", {})
    return (
        f"Submitted Kaggle batch commit job:\n"
        f"  instance_id : {inst.get('instance_id')}\n"
        f"  account     : {res.get('account_label')} ({res.get('kaggle_username') or res.get('account_id')})\n"
        f"  kernel_ref  : {inst.get('kernel_ref')}\n"
        f"  version     : {inst.get('kernel_version')}\n"
        f"  hardware    : {inst.get('hardware_type')} ({inst.get('machine_shape') or 'CPU'})\n"
        f"  internet    : {inst.get('enable_internet')}\n"
        f"  state       : {inst.get('state')} (remote={inst.get('remote_status') or '-'})\n"
    )


def pool_batch_status_cli(
    instance_id: str,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    res = client.request(
        "GET",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}",
        params={"refresh": "1", "agent": resolve_agent_name(agent)},
    )
    if json_output:
        return _emit_json(res)
    inst = res.get("instance", res)
    return (
        f"Batch instance {inst.get('instance_id', instance_id)}:\n"
        f"  kernel_ref    : {inst.get('kernel_ref') or '-'}\n"
        f"  state         : {inst.get('state')}\n"
        f"  remote_status : {inst.get('remote_status') or '-'}\n"
        f"  progress      : {inst.get('task_progress') or '-'}\n"
    )


def pool_batch_logs_cli(
    instance_id: str,
    tail: int = 200,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    res = client.request(
        "GET",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/logs",
        params={"agent": resolve_agent_name(agent), "tail": tail},
    )
    if json_output:
        return _emit_json(res)
    logs = res.get("logs") if "logs" in res else res.get("log", "")
    if isinstance(logs, list):
        logs = "\n".join(str(x) for x in logs)
    return str(logs) + ("" if not logs or str(logs).endswith("\n") else "\n")


def pool_batch_outputs_cli(
    instance_id: str,
    download_dir: str | None = None,
    page_size: int = 50,
    page_token: str | None = None,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    res = client.request(
        "GET",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/outputs",
        params={
            "agent": resolve_agent_name(agent),
            "page_size": page_size,
            "page_token": page_token,
        },
    )
    files = res.get("files", [])

    downloaded: list[str] = []
    if download_dir and files:
        out_root = Path(download_dir).expanduser().resolve()
        out_root.mkdir(parents=True, exist_ok=True)
        for item in files:
            fname = str(item.get("file_name") or item.get("name") or "").strip()
            url = str(item.get("url") or "").strip()
            if not fname or not url:
                continue
            target = (out_root / fname).resolve()
            if not str(target).startswith(str(out_root)):
                raise PoolCliError(f"Refusing unsafe output filename outside target dir: {fname}")
            target.parent.mkdir(parents=True, exist_ok=True)
            dl_resp = requests.get(url, stream=True, timeout=120, headers={"User-Agent": USER_AGENT})
            dl_resp.raise_for_status()
            with target.open("wb") as fh:
                for chunk in dl_resp.iter_content(chunk_size=65536):
                    if chunk:
                        fh.write(chunk)
            downloaded.append(str(target))

    if json_output:
        if downloaded:
            res = {**res, "downloaded_files": downloaded}
        return _emit_json(res)

    if not files:
        return "No output files available yet.\n"
    lines = [f"Output files ({len(files)}):"]
    for item in files:
        lines.append(f"  - {item.get('file_name') or item.get('name')}")
    if downloaded:
        lines.append(f"Downloaded {len(downloaded)} file(s) to {download_dir}")
    if res.get("next_page_token"):
        lines.append(f"Next page token: {res['next_page_token']}")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Rclone Drive Hub commands
# ---------------------------------------------------------------------------


def _extract_rclone_section(raw_ini: str, only_section: str | None) -> str:
    if not only_section:
        return raw_ini
    target = only_section.strip().lower()
    out_lines: list[str] = []
    in_target = False
    for line in raw_ini.splitlines():
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_target = stripped[1:-1].strip().lower() == target
            if in_target:
                out_lines.append(line)
        elif in_target:
            out_lines.append(line)
    if not out_lines:
        raise PoolCliError(f"Section [{only_section}] not found in rclone.conf.")
    return "\n".join(out_lines) + "\n"


def pool_drives_list_cli(
    access_mode: str | None = None,
    purpose: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    res = client.request(
        "GET",
        "/api/drives",
        params={"access_mode": access_mode, "purpose": purpose},
    )
    if json_output:
        return _emit_json(res)
    drives = res.get("drives", [])
    if not drives:
        return "No Rclone drives registered.\n"
    header = f"{'NAME':<20} {'TYPE':<8} {'MODE':<5} {'PURPOSE':<9} {'BASE_PATH':<22} {'NOTES'}"
    lines = [header, "-" * len(header)]
    for d in drives:
        lines.append(
            f"{str(d.get('name', '')):<20} {str(d.get('remote_type', '')):<8} "
            f"{str(d.get('access_mode', '')).upper():<5} {str(d.get('purpose', '')):<9} "
            f"{str(d.get('base_path') or '-'):<22} {str(d.get('notes') or '-')}"
        )
    return "\n".join(lines) + "\n"


def pool_drives_transfer_cli(
    instance_id: str,
    operation: str,
    drive_name: str | None = None,
    purpose: str | None = None,
    target_subpath: str | None = None,
    local_path: str | None = None,
    purpose_note: str | None = None,
    agent: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    """Request a single-use grant and immediately execute Rclone transfer server-side on Kaggle VM."""
    resolved_agent = resolve_agent_name(agent)
    client = _make_client(pool_url, pool_token)
    req_body: dict[str, Any] = {
        "agent": resolved_agent,
        "instance_id": instance_id,
        "operation": operation,
    }
    if drive_name:
        req_body["drive_name"] = drive_name
    if purpose:
        req_body["purpose"] = purpose
    if target_subpath:
        req_body["target_subpath"] = target_subpath
    if local_path:
        req_body["local_path"] = local_path
    if purpose_note:
        req_body["purpose_note"] = purpose_note

    grant_res = client.request("POST", "/api/drives/request", json_body=req_body)
    grant_id = grant_res.get("grant_id") or grant_res.get("plan", {}).get("grant_id")
    if not grant_id:
        raise PoolCliError("Drive request did not return a grant_id.")

    exec_body: dict[str, Any] = {
        "agent": resolved_agent,
        "grant_id": grant_id,
    }
    if local_path:
        exec_body["local_path"] = local_path

    exec_res = client.request(
        "POST",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/drive-exec",
        json_body=exec_body,
        timeout=150,
    )
    if json_output:
        return _emit_json({"grant": grant_res, "exec": exec_res})
    inner = exec_res.get("result") if isinstance(exec_res.get("result"), dict) else exec_res
    status = inner.get("status") or exec_res.get("status") or "ok"
    stdout = inner.get("stdout") or exec_res.get("stdout") or ""
    stderr = inner.get("stderr") or exec_res.get("stderr") or ""
    resolved_remote = (
        exec_res.get("resolved_remote_path")
        or grant_res.get("resolved_remote_path")
        or grant_res.get("plan", {}).get("resolved_remote_path")
        or "-"
    )
    resolved_drive = (
        exec_res.get("drive_name")
        or grant_res.get("drive_name")
        or grant_res.get("plan", {}).get("drive_name")
        or drive_name
        or "-"
    )
    lines = [
        f"Rclone {operation} completed on {instance_id} (status={status})",
        f"  drive       : {resolved_drive}",
        f"  remote_path : {resolved_remote}",
    ]
    if stdout:
        lines.append(str(stdout).rstrip())
    if stderr:
        sys.stderr.write(str(stderr) + "\n")
    return "\n".join(lines) + "\n"


def pool_drives_import_cli(
    file_path: str,
    section: str | None = None,
    access_mode: str = "ro",
    purpose: str = "general",
    base_path: str | None = None,
    notes: str = "",
    priority: int = 100,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    p = Path(file_path).expanduser()
    if not p.is_file():
        raise PoolCliError(f"rclone.conf not found: {p}")
    ini_text = _extract_rclone_section(p.read_text(encoding="utf-8"), section)
    client = _make_client(pool_url, pool_token, require_admin=True)
    payload: dict[str, Any] = {
        "rclone_conf_ini": ini_text,
        "access_mode": access_mode,
        "purpose": purpose,
        "notes": notes,
        "priority": priority,
        "enabled": True,
    }
    if base_path:
        payload["base_path"] = base_path
    res = client.request("POST", "/api/drives", json_body=payload)
    if json_output:
        return _emit_json(res)
    drives = res.get("drives", [])
    lines = [f"Encrypted and imported {len(drives)} Rclone drive(s) into Vault:"]
    for d in drives:
        lines.append(f"  - {d.get('drive_id')} | {d.get('name')} ({d.get('remote_type')}) [{d.get('access_mode')}]")
    lines.append("  credentials: [ENCRYPTED IN VAULT - NOT DISPLAYED]")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Account & Admin commands
# ---------------------------------------------------------------------------


def _detect_local_kaggle_credentials(
    file_path: str | None = None,
    token_stdin: bool = False,
) -> tuple[str, dict[str, Any], str | None]:
    """Detect Kaggle credentials from stdin, explicit file, or ~/.kaggle/ without printing secrets."""
    if token_stdin:
        raw = sys.stdin.read().strip()
        if not raw:
            raise PoolCliError("Empty token received on stdin.")
        if raw.startswith("KGRT_"):
            return "kaggle_oauth", {"provider": "kaggle_oauth", "refresh_token": raw}, None
        if raw.startswith("KGAT_"):
            return "kaggle_api_token", {"provider": "kaggle_api_token", "api_token": raw}, None
        raise PoolCliError("Token on stdin must start with KGAT_ (API token) or KGRT_ (OAuth refresh token).")

    candidates: list[Path] = []
    if file_path:
        p = Path(file_path).expanduser()
        if not p.is_file():
            raise PoolCliError(f"Credential file not found: {p}")
        candidates.append(p)
    else:
        kaggle_dir = Path.home() / ".kaggle"
        for name in ("credentials.json", "access_token", "kaggle.json"):
            cand = kaggle_dir / name
            if cand.is_file():
                candidates.append(cand)

    if not candidates:
        raise PoolCliError(
            "No local Kaggle credentials found in ~/.kaggle/ (credentials.json, access_token, kaggle.json). "
            "Pass --file <path> or pipe a KGAT_/KGRT_ token via --token-stdin."
        )

    chosen = candidates[0]
    raw_text = chosen.read_text(encoding="utf-8").strip()
    if not raw_text:
        raise PoolCliError(f"Credential file is empty: {chosen}")

    if raw_text.startswith("KGAT_"):
        return "kaggle_api_token", {"provider": "kaggle_api_token", "api_token": raw_text}, None
    if raw_text.startswith("KGRT_"):
        return "kaggle_oauth", {"provider": "kaggle_oauth", "refresh_token": raw_text}, None

    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise PoolCliError(f"Unrecognized credential file format in {chosen}: {exc}")

    if isinstance(parsed, dict):
        if parsed.get("refresh_token"):
            creds: dict[str, Any] = {
                "provider": "kaggle_oauth",
                "refresh_token": str(parsed["refresh_token"]),
            }
            if parsed.get("scopes"):
                creds["scopes"] = parsed["scopes"]
            return "kaggle_oauth", creds, parsed.get("username")
        if parsed.get("api_token") or (isinstance(parsed.get("token"), str) and parsed["token"].startswith("KGAT_")):
            tok = str(parsed.get("api_token") or parsed.get("token"))
            return "kaggle_api_token", {"provider": "kaggle_api_token", "api_token": tok}, parsed.get("username")
        if parsed.get("username") and parsed.get("key"):
            return (
                "kaggle_legacy_key",
                {
                    "provider": "kaggle_legacy_key",
                    "username": str(parsed["username"]),
                    "api_key": str(parsed["key"]),
                },
                str(parsed["username"]),
            )
    raise PoolCliError(f"Could not extract valid Kaggle credentials from {chosen}.")


def pool_accounts_list_cli(
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token)
    res = client.request("GET", "/api/accounts")
    if json_output:
        return _emit_json(res)
    accounts = res.get("accounts", [])
    if not accounts:
        return "No Kaggle accounts registered.\n"
    header = f"{'ACCOUNT_ID':<16} {'LABEL':<14} {'USER':<18} {'TIER':<11} {'GPU_REM':>8} {'TPU_REM':>8} {'HEALTH'}"
    lines = [header, "-" * len(header)]
    for a in accounts:
        lines.append(
            f"{str(a.get('account_id', '')):<16} {str(a.get('label', '')):<14} "
            f"{str(a.get('kaggle_username', '')):<18} {str(a.get('tier', '')).upper():<11} "
            f"{float(a.get('gpu_remaining_hours', 0)):>7.2f}h {float(a.get('tpu_remaining_hours', 0)):>7.2f}h "
            f"{a.get('token_health', 'unknown')}"
        )
    return "\n".join(lines) + "\n"


def pool_accounts_import_cli(
    file_path: str | None = None,
    token_stdin: bool = False,
    label: str | None = None,
    tier: str = "verified",
    kaggle_username: str | None = None,
    email: str | None = None,
    max_cpu_slots: int = 4,
    max_gpu_slots: int = 1,
    max_tpu_slots: int = 1,
    gpu_reserve_floor_hours: float = 2.0,
    tpu_reserve_floor_hours: float = 1.0,
    priority: int = 100,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    auth_provider, creds, detected_user = _detect_local_kaggle_credentials(file_path, token_stdin)
    resolved_user = kaggle_username or detected_user or ""
    resolved_label = label or resolved_user or f"kaggle-{tier}"
    client = _make_client(pool_url, pool_token, require_admin=True)
    payload: dict[str, Any] = {
        "label": resolved_label,
        "tier": tier,
        "auth_provider": auth_provider,
        "credentials": creds,
        "max_cpu_slots": max_cpu_slots,
        "max_gpu_slots": max_gpu_slots,
        "max_tpu_slots": max_tpu_slots,
        "gpu_reserve_floor_hours": gpu_reserve_floor_hours,
        "tpu_reserve_floor_hours": tpu_reserve_floor_hours,
        "priority": priority,
        "enabled": True,
    }
    if resolved_user:
        payload["kaggle_username"] = resolved_user
    if email:
        payload["email"] = email

    res = client.request("POST", "/api/accounts", json_body=payload)
    if json_output:
        return _emit_json(res)
    acct = res.get("account", {})
    return (
        f"Account encrypted and imported into kaggle-pool-mcp:\n"
        f"  account_id : {acct.get('account_id')}\n"
        f"  label      : {acct.get('label')} [{str(acct.get('tier', '')).upper()}]\n"
        f"  username   : {acct.get('kaggle_username')}\n"
        f"  provider   : {acct.get('auth_provider')}\n"
        f"  gpu_rem    : {acct.get('gpu_remaining_hours')}h (floor={acct.get('gpu_reserve_floor_hours')}h)\n"
        f"  tpu_rem    : {acct.get('tpu_remaining_hours')}h (floor={acct.get('tpu_reserve_floor_hours')}h)\n"
        f"  credentials: [ENCRYPTED IN VAULT - NOT DISPLAYED]\n"
    )


def pool_accounts_oauth_login_cli(
    label: str | None = None,
    tier: str = "verified",
    mode: str = "oauth_code",
    no_browser: bool = False,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token, require_admin=True)
    start_res = client.request(
        "POST",
        "/api/oauth/kaggle/start",
        json_body={
            "flow": mode,
            "mode": mode,
            "tier": tier,
            **({"label": label} if label else {}),
        },
    )
    auth_url = start_res.get("authorize_url") or start_res.get("authorization_url")
    session_id = start_res.get("session_id")
    if not auth_url or not session_id:
        raise PoolCliError("OAuth start response missing authorize_url or session_id.")

    if mode == "web_callback":
        if not no_browser:
            webbrowser.open(auth_url)
        if json_output:
            return _emit_json(start_res)
        return f"Open this URL in your browser to authorize Kaggle account into the pool:\n  {auth_url}\n"

    print("Open this URL in your browser and authorize Kaggle:\n", file=sys.stderr)
    print(f"  {auth_url}\n", file=sys.stderr)
    if not no_browser:
        webbrowser.open(auth_url)
    code = input("Paste the verification code from Kaggle: ").strip()
    if not code:
        raise PoolCliError("Verification code cannot be empty.")

    complete_res = client.request(
        "POST",
        "/api/oauth/kaggle/complete",
        json_body={"session_id": session_id, "code": code},
    )
    if json_output:
        return _emit_json(complete_res)
    acct = complete_res.get("account", {})
    return (
        f"OAuth account authorized and encrypted into Vault:\n"
        f"  account_id : {acct.get('account_id')}\n"
        f"  username   : {acct.get('kaggle_username')}\n"
        f"  label      : {acct.get('label')} [{acct.get('tier')}]\n"
    )


def pool_accounts_clear_cooldown_cli(
    account_id: str,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token, require_admin=True)
    res = client.request("POST", f"/api/accounts/{urllib.parse.quote(account_id, safe='')}/clear-cooldown")
    if json_output:
        return _emit_json(res)
    return f"Cleared cooldowns for account {account_id}.\n"


def pool_adopt_cli(
    instance_id: str,
    owner_agent: str,
    task_title: str | None = None,
    task_progress: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token, require_admin=True)
    body: dict[str, Any] = {"owner_agent": owner_agent}
    if task_title:
        body["task_title"] = task_title
    if task_progress:
        body["task_progress"] = task_progress
    res = client.request("POST", f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/adopt", json_body=body)
    if json_output:
        return _emit_json(res)
    return f"Adopted instance {instance_id} under owner_agent={owner_agent}.\n"


def pool_force_terminate_cli(
    instance_id: str,
    reason: str | None = None,
    pool_url: str | None = None,
    pool_token: str | None = None,
    json_output: bool = False,
) -> str:
    client = _make_client(pool_url, pool_token, require_admin=True)
    body: dict[str, Any] = {}
    if reason:
        body["reason"] = reason
    res = client.request(
        "POST",
        f"/api/instances/{urllib.parse.quote(instance_id, safe='')}/force-terminate",
        json_body=body,
    )
    if json_output:
        return _emit_json(res)
    return (
        f"Force-terminate completed for {instance_id} "
        f"(verified_removed={res.get('verified_removed')}).\n"
    )
