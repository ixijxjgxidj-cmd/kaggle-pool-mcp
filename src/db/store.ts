import { activeStates, hardwareBucket, newId, type KaggleAccountRow, type KaggleInstanceRow, type PoolSettings, type RcloneDriveRow } from '../types.js';
const TABLES = new Set(['kaggle_accounts', 'kaggle_instances', 'pool_settings', 'dispatch_events', 'quota_snapshots', 'oauth_sessions', 'rclone_drives', 'drive_grants', 'drive_access_logs']);
function identifier(s: string) { if (!/^[a-z_]+$/.test(s))
    throw new Error('Invalid SQL identifier'); return s; }
export class PoolStore {
    constructor(readonly db: D1Database) { }
    async all<T>(sql: string, ...args: unknown[]): Promise<T[]> { return (await this.db.prepare(sql).bind(...args).all<T>()).results; }
    async first<T>(sql: string, ...args: unknown[]): Promise<T | null> { return this.db.prepare(sql).bind(...args).first<T>(); }
    async run(sql: string, ...args: unknown[]) { return this.db.prepare(sql).bind(...args).run(); }
    async insert(table: string, row: object) { if (!TABLES.has(table))
        throw new Error('Invalid table'); const entries = Object.entries(row).filter(([, v]) => v !== undefined); return this.run(`INSERT INTO ${table} (${entries.map(([k]) => identifier(k)).join(',')}) VALUES (${entries.map(() => '?').join(',')})`, ...entries.map(([, v]) => typeof v === 'boolean' ? Number(v) : v)); }
    async update(table: string, key: string, id: string | number, patch: object) { if (!TABLES.has(table))
        throw new Error('Invalid table'); const entries = Object.entries(patch).filter(([, v]) => v !== undefined); if (!entries.length)
        return; return this.run(`UPDATE ${table} SET ${entries.map(([k]) => `${identifier(k)}=?`).join(',')} WHERE ${identifier(key)}=?`, ...entries.map(([, v]) => typeof v === 'boolean' ? Number(v) : v), id); }
    listAccounts(enabled = false) { return this.all<KaggleAccountRow>(`SELECT * FROM kaggle_accounts ${enabled ? 'WHERE enabled=1' : ''} ORDER BY priority,created_at,account_id`); }
    getAccountById(id: string) { return this.first<KaggleAccountRow>('SELECT * FROM kaggle_accounts WHERE account_id=?', id); }
    getAccountByEmail(email: string) { return this.first<KaggleAccountRow>('SELECT * FROM kaggle_accounts WHERE email=?', email); }
    listInstances() { return this.all<KaggleInstanceRow>('SELECT * FROM kaggle_instances ORDER BY claimed_at DESC'); }
    getInstanceById(id: string) { return this.first<KaggleInstanceRow>('SELECT * FROM kaggle_instances WHERE instance_id=?', id); }
    getSettings() { return this.first<PoolSettings>('SELECT * FROM pool_settings WHERE id=1').then(x => { if (!x)
        throw new Error('Run D1 migrations first'); return x; }); }
    listDrives() { return this.all<RcloneDriveRow>('SELECT * FROM rclone_drives ORDER BY priority,name'); }
    getDriveById(id: string) { return this.first<RcloneDriveRow>('SELECT * FROM rclone_drives WHERE drive_id=?', id); }
    getDriveByName(name: string) { return this.first<RcloneDriveRow>('SELECT * FROM rclone_drives WHERE name=?', name); }
    async snapshot(a: KaggleAccountRow, now: string) { const instances = (await this.listInstances()).filter(i => i.account_id === a.account_id && activeStates.includes(i.state)); await this.insert('quota_snapshots', { snapshot_id: newId('quota'), account_id: a.account_id, account_label: a.label, tier: a.tier, gpu_remaining_hours: a.gpu_remaining_hours, gpu_reserved_hours: a.gpu_reserved_hours, tpu_remaining_hours: a.tpu_remaining_hours, tpu_reserved_hours: a.tpu_reserved_hours, active_cpu_count: instances.filter(i => hardwareBucket(i.hardware_type) === 'cpu').length, active_gpu_count: instances.filter(i => hardwareBucket(i.hardware_type) === 'gpu').length, active_tpu_count: instances.filter(i => hardwareBucket(i.hardware_type) === 'tpu').length, orphaned_count: instances.filter(i => i.state === 'orphaned').length, sampled_at: now }); }
    /** Atomic admission eliminates cross-isolate TOCTOU races: slot count and quota reservation checked in one SQL statement. */
    async reserveInstance(i: KaggleInstanceRow, requiredHours: number): Promise<boolean> {
        const bucket = hardwareBucket(i.hardware_type);
        const entries = Object.entries(i);
        const quota = bucket === 'cpu' ? '' : ` AND ${bucket}_remaining_hours - ${bucket}_reserve_floor_hours >= ? + COALESCE((SELECT SUM(estimated_hours_used) FROM kaggle_instances WHERE account_id=a.account_id AND state IN ('provisioning','active','idle_warning','orphaned','releasing') AND ${bucket === 'tpu' ? "hardware_type LIKE 'tpu%'" : "hardware_type!='cpu' AND hardware_type NOT LIKE 'tpu%'"}),0)`;
        const condition = bucket === 'cpu' ? "i.hardware_type='cpu'" : bucket === 'tpu' ? "i.hardware_type LIKE 'tpu%'" : "i.hardware_type!='cpu' AND i.hardware_type NOT LIKE 'tpu%'";
        const result = await this.run(`INSERT INTO kaggle_instances (${entries.map(([k]) => k).join(',')}) SELECT ${entries.map(() => '?').join(',')} FROM kaggle_accounts a WHERE a.account_id=? AND a.enabled=1 AND a.token_health!='error' AND (a.${bucket}_cooldown_until IS NULL OR a.${bucket}_cooldown_until <= ?) AND (SELECT COUNT(*) FROM kaggle_instances i WHERE i.account_id=a.account_id AND i.state IN ('provisioning','active','idle_warning','orphaned','releasing') AND ${condition}) < a.max_${bucket}_slots ${quota}`, ...entries.map(([, v]) => v), i.account_id, i.claimed_at, ...(bucket === 'cpu' ? [] : [requiredHours]));
        return (result.meta.changes ?? 0) > 0;
    }
}
