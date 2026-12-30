PRAGMA foreign_keys = ON;
CREATE TABLE kaggle_accounts (
 account_id TEXT PRIMARY KEY, kaggle_username TEXT NOT NULL UNIQUE, email TEXT NOT NULL, label TEXT NOT NULL,
 tier TEXT NOT NULL CHECK(tier IN ('basic','verified','competition')),
 auth_provider TEXT NOT NULL CHECK(auth_provider IN ('kaggle_oauth','kaggle_api_token','kaggle_legacy_key')),
 encrypted_credentials TEXT NOT NULL,
 max_cpu_slots INTEGER NOT NULL DEFAULT 1 CHECK(max_cpu_slots>=0), max_gpu_slots INTEGER NOT NULL DEFAULT 1 CHECK(max_gpu_slots>=0), max_tpu_slots INTEGER NOT NULL DEFAULT 1 CHECK(max_tpu_slots>=0),
 gpu_used_hours REAL NOT NULL DEFAULT 0, gpu_reserved_hours REAL NOT NULL DEFAULT 0, gpu_total_hours REAL NOT NULL DEFAULT 0, gpu_remaining_hours REAL NOT NULL DEFAULT 0, gpu_reserve_floor_hours REAL NOT NULL DEFAULT 0 CHECK(gpu_reserve_floor_hours>=0),
 tpu_used_hours REAL NOT NULL DEFAULT 0, tpu_reserved_hours REAL NOT NULL DEFAULT 0, tpu_total_hours REAL NOT NULL DEFAULT 0, tpu_remaining_hours REAL NOT NULL DEFAULT 0, tpu_reserve_floor_hours REAL NOT NULL DEFAULT 0 CHECK(tpu_reserve_floor_hours>=0),
 quota_refresh_time TEXT, external_quota_alert INTEGER NOT NULL DEFAULT 0, cpu_cooldown_until TEXT, gpu_cooldown_until TEXT, tpu_cooldown_until TEXT,
 token_health TEXT NOT NULL DEFAULT 'healthy' CHECK(token_health IN ('healthy','expiring','error')), last_error TEXT, priority INTEGER NOT NULL DEFAULT 100, enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_accounts_tier ON kaggle_accounts(tier,enabled,priority);
CREATE TABLE kaggle_instances (
 instance_id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES kaggle_accounts(account_id) ON DELETE RESTRICT,
 mode TEXT NOT NULL CHECK(mode IN ('interactive','batch','attached')), endpoint_id TEXT, kernel_session_id TEXT, operation_name TEXT, kernel_ref TEXT, kernel_version TEXT,
 session_name TEXT NOT NULL, hardware_type TEXT NOT NULL CHECK(hardware_type IN ('cpu','t4x2','l4','a100','h100','rtx_pro_6000','tpu_v5e8','tpu_v6e8')), machine_shape TEXT, enable_internet INTEGER NOT NULL DEFAULT 1 CHECK(enable_internet IN (0,1)), encrypted_jupyter_url TEXT,
 state TEXT NOT NULL CHECK(state IN ('provisioning','active','idle_warning','orphaned','releasing','terminated')), remote_status TEXT,
 owner_agent TEXT, owner_thread_id TEXT, task_title TEXT, task_progress TEXT, claimed_at TEXT NOT NULL, last_heartbeat_at TEXT NOT NULL, released_at TEXT, estimated_hours_used REAL NOT NULL DEFAULT 0
);
CREATE INDEX idx_instances_account_state ON kaggle_instances(account_id,state);
CREATE INDEX idx_instances_remote ON kaggle_instances(account_id,kernel_session_id);
CREATE TABLE pool_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), small_task_allow_verified_fallback INTEGER NOT NULL DEFAULT 0 CHECK(small_task_allow_verified_fallback IN (0,1)), prefer_sooner_quota_refresh INTEGER NOT NULL DEFAULT 0 CHECK(prefer_sooner_quota_refresh IN (0,1)), idle_warning_minutes INTEGER NOT NULL DEFAULT 35 CHECK(idle_warning_minutes>0), max_runtime_warning_minutes INTEGER NOT NULL DEFAULT 680 CHECK(max_runtime_warning_minutes>0), default_cooldown_minutes INTEGER NOT NULL DEFAULT 10 CHECK(default_cooldown_minutes>0), updated_at TEXT NOT NULL
);
INSERT INTO pool_settings(id,updated_at) VALUES(1,'2026-01-01T00:00:00.000Z');
CREATE TABLE dispatch_events (
 event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, requested_task_size TEXT NOT NULL, requested_hardware TEXT NOT NULL, requested_mode TEXT NOT NULL, owner_agent TEXT NOT NULL, owner_thread_id TEXT, task_title TEXT, attempted_path_json TEXT NOT NULL, final_account_id TEXT, final_account_label TEXT, final_instance_id TEXT, outcome TEXT NOT NULL CHECK(outcome IN ('assigned','failed')), error_message TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_dispatch_time ON dispatch_events(created_at DESC);
CREATE TABLE quota_snapshots (
 snapshot_id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES kaggle_accounts(account_id) ON DELETE CASCADE, account_label TEXT NOT NULL, tier TEXT NOT NULL, gpu_remaining_hours REAL NOT NULL, gpu_reserved_hours REAL NOT NULL, tpu_remaining_hours REAL NOT NULL, tpu_reserved_hours REAL NOT NULL, active_cpu_count INTEGER NOT NULL DEFAULT 0, active_gpu_count INTEGER NOT NULL DEFAULT 0, active_tpu_count INTEGER NOT NULL DEFAULT 0, orphaned_count INTEGER NOT NULL DEFAULT 0, sampled_at TEXT NOT NULL
);
CREATE INDEX idx_quota_time ON quota_snapshots(account_id,sampled_at DESC);
CREATE TABLE oauth_sessions (
 session_id TEXT PRIMARY KEY, state TEXT NOT NULL UNIQUE, encrypted_verifier TEXT NOT NULL, encrypted_code TEXT, account_details_json TEXT NOT NULL, flow TEXT NOT NULL CHECK(flow IN ('web_callback','oauth_code')), redirect_uri TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE rclone_drives (
 drive_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, label TEXT NOT NULL, remote_type TEXT NOT NULL, account_id TEXT REFERENCES kaggle_accounts(account_id) ON DELETE SET NULL, account_email TEXT, access_mode TEXT NOT NULL CHECK(access_mode IN ('ro','rw')), purpose TEXT NOT NULL CHECK(purpose IN ('archive','transit','dataset','general')), base_path TEXT, notes TEXT NOT NULL DEFAULT '', encrypted_rclone_config TEXT NOT NULL, config_keys TEXT NOT NULL DEFAULT '[]', priority INTEGER NOT NULL DEFAULT 100, enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE drive_grants (
 grant_id TEXT PRIMARY KEY, drive_id TEXT NOT NULL REFERENCES rclone_drives(drive_id) ON DELETE CASCADE, drive_name TEXT NOT NULL, instance_id TEXT REFERENCES kaggle_instances(instance_id) ON DELETE CASCADE, agent TEXT NOT NULL, thread_id TEXT, operation TEXT NOT NULL, effective_mode TEXT NOT NULL CHECK(effective_mode IN ('ro','rw')), target_subpath TEXT, local_path TEXT, purpose_note TEXT, expires_at TEXT NOT NULL, redeemed_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_grant_expiry ON drive_grants(expires_at);
CREATE TABLE drive_access_logs (
 log_id TEXT PRIMARY KEY, drive_id TEXT, drive_name TEXT, instance_id TEXT, agent TEXT NOT NULL, thread_id TEXT, operation TEXT NOT NULL, requested_mode TEXT NOT NULL, target_subpath TEXT, purpose_note TEXT, decision TEXT NOT NULL CHECK(decision IN ('allowed','denied','executed','failed')), deny_reason TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_drive_logs_time ON drive_access_logs(created_at DESC);
