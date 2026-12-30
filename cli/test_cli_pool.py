# coding=utf-8
import io
import json
import sys
from unittest.mock import MagicMock, patch

import pytest

from kaggle import pool_client


@pytest.fixture
def isolated_pool_config(tmp_path, monkeypatch):
    cfg_path = tmp_path / "pool.json"
    monkeypatch.setenv("KAGGLE_POOL_CONFIG", str(cfg_path))
    monkeypatch.delenv("KAGGLE_POOL_URL", raising=False)
    monkeypatch.delenv("KAGGLE_POOL_API_KEY", raising=False)
    monkeypatch.delenv("KAGGLE_POOL_ADMIN_TOKEN", raising=False)
    monkeypatch.delenv("KAGGLE_POOL_AGENT", raising=False)
    return cfg_path


def _mock_response(payload, status_code=200):
    resp = MagicMock()
    resp.status_code = status_code
    resp.ok = 200 <= status_code < 300
    resp.text = json.dumps(payload)
    resp.json.return_value = payload
    resp.reason = "OK" if resp.ok else "Error"
    return resp


def test_pool_config_set_and_show_redacts_secrets(isolated_pool_config, monkeypatch):
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "kaggle",
            "pool",
            "config",
            "set",
            "--url",
            "https://kaggle-pool.example.workers.dev/",
            "--token",
            "mcp-secret-token-123",
            "--admin-token",
            "admin-secret-token-456",
            "--agent",
            "antigravity",
        ],
    )
    from kaggle.cli import main

    out = io.StringIO()
    monkeypatch.setattr(sys, "stdout", out)
    main()

    rendered = out.getvalue()
    assert "https://kaggle-pool.example.workers.dev" in rendered
    assert "antigravity" in rendered
    assert "mcp-secret-token-123" not in rendered
    assert "admin-secret-token-456" not in rendered
    assert "[SET]" in rendered

    monkeypatch.setattr(sys, "argv", ["kaggle", "p", "config", "show"])
    out2 = io.StringIO()
    monkeypatch.setattr(sys, "stdout", out2)
    main()
    rendered2 = out2.getvalue()
    assert "https://kaggle-pool.example.workers.dev" in rendered2
    assert "mcp-secret-token-123" not in rendered2
    assert "admin-secret-token-456" not in rendered2


def test_pool_status_skips_kaggle_auth_and_renders_summary(isolated_pool_config, monkeypatch):
    import kaggle.cli

    fake_api = MagicMock()
    fake_api._authenticated = False
    monkeypatch.setattr(kaggle.cli, "api", fake_api)

    pool_payload = {
        "provider_mode": "mock",
        "summary": {
            "total_accounts": 2,
            "basic_accounts": 1,
            "verified_accounts": 1,
            "competition_accounts": 0,
            "total_gpu_remaining_hours": 28.5,
            "total_tpu_remaining_hours": 20.0,
            "active_interactive_instances": 1,
            "active_batch_instances": 0,
        },
        "alerts": [],
        "orphans": [],
        "accounts": [
            {
                "account_id": "acc_1",
                "label": "Verified-01",
                "tier": "verified",
                "kaggle_username": "alice_ml",
                "gpu_remaining_hours": 28.5,
                "tpu_remaining_hours": 20.0,
                "active_cpu_count": 0,
                "max_cpu_slots": 4,
                "active_gpu_count": 1,
                "max_gpu_slots": 1,
                "active_tpu_count": 0,
                "max_tpu_slots": 1,
                "token_health": "healthy",
                "cpu_in_cooldown": False,
                "gpu_in_cooldown": False,
                "tpu_in_cooldown": False,
                "instances": [
                    {
                        "instance_id": "inst_1",
                        "state": "active",
                        "mode": "interactive",
                        "hardware_type": "t4x2",
                        "owner_agent": "claude-code",
                        "task_title": "Fine-tune LoRA",
                        "task_progress": "epoch 1/3",
                    }
                ],
            }
        ],
    }

    with patch("requests.Session.request", return_value=_mock_response(pool_payload)) as mock_req:
        monkeypatch.setattr(
            sys,
            "argv",
            ["kaggle", "pool", "status", "--url", "http://127.0.0.1:8788", "--token", "tok123"],
        )
        out = io.StringIO()
        monkeypatch.setattr(sys, "stdout", out)
        kaggle.cli.main()

    fake_api.authenticate.assert_not_called()
    assert "Verified-01" in out.getvalue()
    assert "28.50h" in out.getvalue()
    assert "inst_1" in out.getvalue()
    assert mock_req.call_args.kwargs["url"] == "http://127.0.0.1:8788/api/pool"


def test_pool_run_always_releases_on_exec_error(isolated_pool_config, tmp_path, monkeypatch):
    script = tmp_path / "fail.py"
    script.write_text("raise RuntimeError('boom')\n", encoding="utf-8")

    responses = [
        _mock_response(
            {
                "instance": {"instance_id": "inst_ephemeral", "hardware_type": "t4x2"},
                "account_label": "Verified-01",
            },
            201,
        ),
        _mock_response({"status": "error", "stdout": "", "stderr": "RuntimeError: boom"}),
        _mock_response({"verified_removed": True, "instance": {"instance_id": "inst_ephemeral", "state": "terminated"}}),
    ]

    with patch("requests.Session.request", side_effect=responses) as mock_req:
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "kaggle",
                "pool",
                "run",
                str(script),
                "--hw",
                "t4x2",
                "--url",
                "http://127.0.0.1:8788",
                "--token",
                "tok123",
                "--agent",
                "runner",
            ],
        )
        err = io.StringIO()
        monkeypatch.setattr(sys, "stderr", err)
        with pytest.raises(SystemExit) as excinfo:
            from kaggle.cli import main

            main()

    assert excinfo.value.code == 1
    assert mock_req.call_count == 3
    assert mock_req.call_args_list[0].kwargs["url"].endswith("/api/instances/claim")
    assert mock_req.call_args_list[1].kwargs["url"].endswith("/api/instances/inst_ephemeral/exec")
    assert mock_req.call_args_list[2].kwargs["url"].endswith("/api/instances/inst_ephemeral/release")


def test_pool_batch_submit_sends_datasets_and_no_internet(isolated_pool_config, tmp_path, monkeypatch):
    script = tmp_path / "train.py"
    script.write_text("print('batch ok')\n", encoding="utf-8")

    resp = _mock_response(
        {
            "account_label": "Comp-01",
            "kaggle_username": "comp_user",
            "instance": {
                "instance_id": "inst_b1",
                "kernel_ref": "comp_user/kaggle-pool-batch-1",
                "kernel_version": 1,
                "hardware_type": "l4",
                "machine_shape": "NvidiaL4",
                "enable_internet": False,
                "state": "provisioning",
                "remote_status": "QUEUED",
            },
        },
        201,
    )

    with patch("requests.Session.request", return_value=resp) as mock_req:
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "kaggle",
                "pool",
                "batch",
                "submit",
                "-f",
                str(script),
                "-t",
                "Offline L4 run",
                "--hw",
                "l4",
                "--no-internet",
                "-d",
                "owner/ds1",
                "-c",
                "titanic",
                "--url",
                "http://127.0.0.1:8788",
                "--token",
                "tok123",
            ],
        )
        out = io.StringIO()
        monkeypatch.setattr(sys, "stdout", out)
        from kaggle.cli import main

        main()

    sent = mock_req.call_args.kwargs["json"]
    assert sent["hardware_type"] == "l4"
    assert sent["enable_internet"] is False
    assert sent["dataset_data_sources"] == ["owner/ds1"]
    assert sent["competition_data_sources"] == ["titanic"]
    assert "inst_b1" in out.getvalue()


def test_pool_drives_transfer_chains_request_and_exec(isolated_pool_config, monkeypatch):
    responses = [
        _mock_response({"grant_id": "dgr_once_123"}),
        _mock_response({"status": "ok", "drive_name": "archive_main", "resolved_remote_path": "archive_main:exp1"}),
    ]
    with patch("requests.Session.request", side_effect=responses) as mock_req:
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "kaggle",
                "pool",
                "drives",
                "transfer",
                "inst_1",
                "--op",
                "backup_archive",
                "--drive",
                "archive_main",
                "--subpath",
                "exp1",
                "--local-path",
                "/kaggle/working/out",
                "--url",
                "http://127.0.0.1:8788",
                "--token",
                "tok123",
                "--agent",
                "agent-a",
            ],
        )
        out = io.StringIO()
        monkeypatch.setattr(sys, "stdout", out)
        from kaggle.cli import main

        main()

    assert mock_req.call_count == 2
    assert mock_req.call_args_list[0].kwargs["url"].endswith("/api/drives/request")
    assert mock_req.call_args_list[1].kwargs["url"].endswith("/api/instances/inst_1/drive-exec")
    assert mock_req.call_args_list[1].kwargs["json"]["grant_id"] == "dgr_once_123"
    assert "archive_main:exp1" in out.getvalue()


def test_detect_local_credentials_and_redaction(tmp_path):
    tok_file = tmp_path / "access_token"
    tok_file.write_text("KGAT_0123456789abcdef0123456789abcdef\n", encoding="utf-8")
    provider, creds, user = pool_client._detect_local_kaggle_credentials(str(tok_file))
    assert provider == "kaggle_api_token"
    assert creds["api_token"].startswith("KGAT_")
    assert user is None

    redacted = pool_client.redact_secrets(
        "err KGAT_abc12345 KGRT_xyz98765 https://kkb-production.jupyter-proxy.kaggle.net/k/999/secretJWE/proxy"
    )
    assert "KGAT_abc12345" not in redacted
    assert "KGRT_xyz98765" not in redacted
    assert "secretJWE" not in redacted
    assert "/k/999/[REDACTED]/proxy" in redacted


def test_pool_status_and_reconcile_real_worker_contract(isolated_pool_config, monkeypatch):
    import kaggle.cli

    worker_pool_payload = {
        "provider": "mock",
        "sampled_at": "2026-12-28T12:00:00.000Z",
        "summary": {
            "accounts": 2,
            "gpu_remaining_hours": 30.0,
            "tpu_remaining_hours": 20.0,
            "interactive_active": 1,
            "batch_active": 0,
            "external_quota_alerts": 1,
        },
        "orphans": [],
        "accounts": [
            {
                "account_id": "acc_v1",
                "label": "Verified-01",
                "tier": "verified",
                "kaggle_username": "demo_verified",
                "gpu_remaining_hours": 30.0,
                "tpu_remaining_hours": 20.0,
                "active_cpu_count": 0,
                "max_cpu_slots": 4,
                "active_gpu_count": 1,
                "max_gpu_slots": 1,
                "active_tpu_count": 0,
                "max_tpu_slots": 1,
                "token_health": "healthy",
                "cpu_cooldown_until": None,
                "gpu_cooldown_until": "2026-12-28T12:10:00.000Z",
                "tpu_cooldown_until": None,
                "external_quota_alert": 1,
            }
        ],
        "instances": [
            {
                "instance_id": "inst_live",
                "account_id": "acc_v1",
                "state": "active",
                "mode": "interactive",
                "hardware_type": "t4x2",
                "owner_agent": "antigravity",
                "task_title": "Eval",
                "task_progress": "running",
            }
        ],
    }

    with patch("requests.Session.request", return_value=_mock_response(worker_pool_payload)):
        monkeypatch.setattr(
            sys,
            "argv",
            ["kaggle", "pool", "status", "--url", "http://127.0.0.1:8788", "--token", "tok123"],
        )
        out = io.StringIO()
        monkeypatch.setattr(sys, "stdout", out)
        kaggle.cli.main()

    rendered = out.getvalue()
    assert "=== Kaggle Pool Status (MOCK) ===" in rendered
    assert "30.00h" in rendered
    assert "GPU" in rendered
    assert "[ALERT]" in rendered
    assert "inst_live" in rendered

    reconcile_payload = {
        "advanced": 1,
        "terminated": 2,
        "warnings": 0,
        "orphans": 1,
        "errors": [],
        "reconciled_at": "2026-12-28T12:05:00.000Z",
    }
    with patch("requests.Session.request", return_value=_mock_response(reconcile_payload)):
        monkeypatch.setattr(
            sys,
            "argv",
            ["kaggle", "pool", "reconcile", "--url", "http://127.0.0.1:8788", "--token", "tok123"],
        )
        out2 = io.StringIO()
        monkeypatch.setattr(sys, "stdout", out2)
        kaggle.cli.main()
    assert "advanced   : 1" in out2.getvalue()
    assert "terminated : 2" in out2.getvalue()
    assert "orphans    : 1" in out2.getvalue()
