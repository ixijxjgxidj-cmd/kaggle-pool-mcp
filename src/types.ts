export const HARDWARE = ['cpu', 't4x2', 'l4', 'l4x1', 'a100', 'h100', 'rtx_pro_6000', 'tpu_v5e8', 'tpu_v6e8'] as const;
export type HardwareType = typeof HARDWARE[number];
/** Official Kaggle machineShape IDs verified from Kaggle/kaggle-cli docs & kagglesdk 0.1.40. */
export const HARDWARE_TO_MACHINE_SHAPE: Record<HardwareType, string | null> = {
    cpu: null,
    t4x2: 'NvidiaTeslaT4',
    l4: 'NvidiaL4',
    l4x1: 'NvidiaL4X1',
    a100: 'NvidiaTeslaA100',
    h100: 'NvidiaH100',
    rtx_pro_6000: 'NvidiaRtxPro6000',
    tpu_v5e8: 'TpuV5E8',
    tpu_v6e8: 'TpuV6E8',
};
const HARDWARE_ALIASES: Record<string, HardwareType> = {
    cpu: 'cpu',
    t4: 't4x2',
    t4x2: 't4x2',
    gpu: 't4x2',
    nvidiateslat4: 't4x2',
    l4: 'l4',
    nvidial4: 'l4',
    l4x1: 'l4x1',
    nvidial4x1: 'l4x1',
    a100: 'a100',
    nvidiateslaa100: 'a100',
    h100: 'h100',
    nvidiah100: 'h100',
    rtx_pro_6000: 'rtx_pro_6000',
    nvidiartxpro6000: 'rtx_pro_6000',
    tpu: 'tpu_v5e8',
    v5e8: 'tpu_v5e8',
    tpu_v5e8: 'tpu_v5e8',
    tpuv5e8: 'tpu_v5e8',
    v6e8: 'tpu_v6e8',
    tpu_v6e8: 'tpu_v6e8',
    tpuv6e8: 'tpu_v6e8',
};
export function normalizeHardwareType(raw?: string | null): HardwareType | null {
    if (!raw)
        return 'cpu';
    const key = raw.trim().toLowerCase().replace(/-/g, '_');
    return HARDWARE_ALIASES[key] ?? HARDWARE_ALIASES[key.replace(/_/g, '')] ?? null;
}
export type Tier = 'basic' | 'verified' | 'competition';
export type AuthProvider = 'kaggle_oauth' | 'kaggle_api_token' | 'kaggle_legacy_key';
export type InstanceState = 'provisioning' | 'active' | 'idle_warning' | 'orphaned' | 'releasing' | 'terminated';
export type Mode = 'interactive' | 'batch' | 'attached';
export interface StoredCredentials {
    refresh_token?: string;
    api_token?: string;
    username?: string;
    api_key?: string;
    client_id?: string;
    client_secret?: string;
}
export interface Env {
    DB: D1Database;
    MCP_API_KEY: string;
    ADMIN_TOKEN: string;
    VAULT_MASTER_KEY: string;
    KAGGLE_PROVIDER?: string;
    ENABLE_DEMO_SEED?: string;
    DEFAULT_COOLDOWN_MINUTES?: string;
    LRO_POLL_TIMEOUT_MS?: string;
    LRO_POLL_INTERVAL_MS?: string;
    PUBLIC_BASE_URL?: string;
    ALLOWED_JUPYTER_HOST_SUFFIXES?: string;
    KAGGLE_OAUTH_CLIENT_ID?: string;
    KAGGLE_OAUTH_CLIENT_SECRET?: string;
    KAGGLE_OAUTH_AUTHORIZE_URL?: string;
    KAGGLE_OAUTH_TOKEN_URL?: string;
}
export interface KaggleAccountRow {
    account_id: string;
    kaggle_username: string;
    email: string;
    label: string;
    tier: Tier;
    auth_provider: AuthProvider;
    encrypted_credentials: string;
    max_cpu_slots: number;
    max_gpu_slots: number;
    max_tpu_slots: number;
    gpu_used_hours: number;
    gpu_reserved_hours: number;
    gpu_total_hours: number;
    gpu_remaining_hours: number;
    gpu_reserve_floor_hours: number;
    tpu_used_hours: number;
    tpu_reserved_hours: number;
    tpu_total_hours: number;
    tpu_remaining_hours: number;
    tpu_reserve_floor_hours: number;
    quota_refresh_time: string | null;
    external_quota_alert: number;
    cpu_cooldown_until: string | null;
    gpu_cooldown_until: string | null;
    tpu_cooldown_until: string | null;
    token_health: string;
    last_error: string | null;
    priority: number;
    enabled: number;
    created_at: string;
    updated_at: string;
}
export interface KaggleInstanceRow {
    instance_id: string;
    account_id: string;
    mode: Mode;
    endpoint_id: string | null;
    kernel_session_id: string | null;
    operation_name: string | null;
    kernel_ref: string | null;
    kernel_version: string | null;
    session_name: string;
    hardware_type: HardwareType;
    machine_shape: string | null;
    enable_internet: number;
    encrypted_jupyter_url: string | null;
    state: InstanceState;
    remote_status: string | null;
    owner_agent: string | null;
    owner_thread_id: string | null;
    task_title: string | null;
    task_progress: string | null;
    claimed_at: string;
    last_heartbeat_at: string;
    released_at: string | null;
    estimated_hours_used: number;
}
export interface PoolSettings {
    id: number;
    small_task_allow_verified_fallback: number;
    prefer_sooner_quota_refresh: number;
    idle_warning_minutes: number;
    max_runtime_warning_minutes: number;
    default_cooldown_minutes: number;
    updated_at: string;
}
export type DriveAccessMode = 'ro' | 'rw';
export type DriveOperation = 'read' | 'write' | 'mount_ro' | 'mount_rw' | 'backup_archive' | 'transit_download' | 'transit_upload';
export type DrivePurpose = 'archive' | 'transit' | 'dataset' | 'general';
export interface RcloneDriveRow {
    drive_id: string;
    name: string;
    label: string;
    remote_type: string;
    account_id: string | null;
    account_email: string | null;
    access_mode: DriveAccessMode;
    purpose: DrivePurpose;
    base_path: string | null;
    notes: string;
    encrypted_rclone_config: string;
    config_keys: string;
    priority: number;
    enabled: number;
    created_at: string;
    updated_at: string;
}
export interface StoredRcloneConfig {
    remote_type: string;
    config: Record<string, string>;
}
export interface ClaimRequest {
    agent: string;
    thread_id?: string;
    task_title?: string;
    task_size?: 'small' | 'large';
    hardware?: HardwareType;
    hardware_type?: HardwareType;
    account_id?: string;
    session_name?: string;
    kernel_slug?: string;
    notebook_slug?: string;
    kernel_ref?: string;
    machine_shape?: string;
    enable_internet?: boolean;
    estimated_hours?: number;
    allow_verified_fallback?: boolean;
    dataset_data_sources?: string[];
    competition_data_sources?: string[];
    model_data_sources?: string[];
    kernel_data_sources?: string[];
}
export interface BatchRequest extends ClaimRequest {
    code: string;
    language?: 'python' | 'bash';
    kernel_type?: 'script' | 'notebook';
    session_timeout_seconds?: number;
}
export interface AttachRequest extends ClaimRequest {
    jupyter_url: string;
    kernel_session_id?: string;
    cancel_remote?: boolean;
}
export const activeStates = ['provisioning', 'active', 'idle_warning', 'orphaned', 'releasing'];
export const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
export function hardwareBucket(hw: string): 'cpu' | 'gpu' | 'tpu' { return hw === 'cpu' ? 'cpu' : hw.startsWith('tpu') ? 'tpu' : 'gpu'; }
export function publicAccount(a: KaggleAccountRow) { const { encrypted_credentials, ...safe } = a; return safe; }
export function publicInstance(a: KaggleInstanceRow) { const { encrypted_jupyter_url, ...safe } = a; return safe; }
export function publicDrive(a: RcloneDriveRow) { const { encrypted_rclone_config, ...safe } = a; return { ...safe, config_keys: JSON.parse(a.config_keys || '[]') }; }
