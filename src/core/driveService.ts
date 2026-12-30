import { decryptSecretObject, encryptSecretObject, base64Utf8 } from '../crypto/vault.js';
import { PoolStore } from '../db/store.js';
import { newId, publicDrive, type Env, type RcloneDriveRow, type StoredRcloneConfig } from '../types.js';
import { HttpError, requireString, assertInstanceOwnership, shQuote } from './guards.js';
import { sanitizeRemoteName, sanitizeSubpath, normalizeDriveOperation, requiredModeForOperation, resolveRemotePath, renderRcloneIniForGrant, parseRcloneIni, describeConfigKeys, transferCommand } from './rclone.js';
interface Grant {
    grant_id: string;
    drive_id: string;
    drive_name: string;
    instance_id: string | null;
    agent: string;
    thread_id: string | null;
    operation: string;
    effective_mode: 'ro' | 'rw';
    target_subpath: string | null;
    local_path: string | null;
    purpose_note: string | null;
    expires_at: string;
    redeemed_at: string | null;
    created_at: string;
}
export class RcloneDriveService {
    constructor(readonly store: PoolStore, readonly env: Env, readonly nowFn: () => Date = () => new Date()) { }
    async listPublicDrives() { return (await this.store.listDrives()).map(publicDrive); }
    async upsertDrive(input: Record<string, any>, id?: string): Promise<unknown> {
        if (input.rclone_conf_ini) {
            const parsed = parseRcloneIni(input.rclone_conf_ini);
            if (id && parsed.length !== 1)
                throw new HttpError(400, 'Drive update accepts one INI section');
            return Promise.all(parsed.map(sec => this.upsertDrive({ ...input, rclone_conf_ini: undefined, name: sec.name, remote_type: sec.remote_type, rclone_config: sec.config }, id)));
        }
        const old = id ? await this.store.getDriveById(id) : input.name ? await this.store.getDriveByName(input.name) : null;
        if (id && !old)
            throw new HttpError(404, 'Drive not found');
        const driveId = old?.drive_id ?? newId('drv'), mode = input.access_mode ?? old?.access_mode ?? 'ro', purpose = input.purpose ?? old?.purpose ?? 'general';
        if (!['ro', 'rw'].includes(mode) || !['dataset', 'archive', 'transit', 'general'].includes(purpose))
            throw new HttpError(400, 'Invalid access mode or purpose');
        const now = this.nowFn().toISOString();
        let encrypted = old?.encrypted_rclone_config, keys = old?.config_keys ?? '[]', type = input.remote_type ?? old?.remote_type;
        if (input.rclone_config) {
            const config: Record<string, string> = {};
            for (const [k, v] of Object.entries(input.rclone_config)) {
                if (!/^[a-zA-Z0-9_]+$/.test(k) || typeof v !== 'string' || /[\r\n\0]/.test(v))
                    throw new HttpError(400, 'Invalid Rclone config value');
                config[k] = v;
            }
            type = type ?? config.type;
            requireString(type, 'remote_type');
            config.type = type;
            encrypted = await encryptSecretObject<StoredRcloneConfig>({ remote_type: type, config }, this.env.VAULT_MASTER_KEY, `drive:${driveId}`);
            keys = JSON.stringify(describeConfigKeys(config));
        }
        if (!encrypted)
            throw new HttpError(400, 'rclone_config or rclone_conf_ini required');
        const accountId = input.account_id === undefined ? old?.account_id ?? null : input.account_id;
        if (accountId && !await this.store.getAccountById(accountId))
            throw new HttpError(404, 'Linked account not found');
        const row: RcloneDriveRow = { drive_id: driveId, name: sanitizeRemoteName(input.name ?? old?.name), label: input.label ?? old?.label ?? input.name, remote_type: type, account_id: accountId, account_email: input.account_email ?? old?.account_email ?? null, access_mode: mode, purpose, base_path: sanitizeSubpath(input.base_path ?? old?.base_path) || null, notes: input.notes ?? old?.notes ?? '', encrypted_rclone_config: encrypted, config_keys: keys, priority: Number(input.priority ?? old?.priority ?? 100), enabled: input.enabled === undefined ? old?.enabled ?? 1 : Number(input.enabled), created_at: old?.created_at ?? now, updated_at: now };
        if (old)
            await this.store.update('rclone_drives', 'drive_id', driveId, row);
        else
            await this.store.insert('rclone_drives', row);
        return publicDrive(row);
    }
    private async audit(req: Record<string, any>, drive: RcloneDriveRow, decision: string, reason?: string) { await this.store.insert('drive_access_logs', { log_id: newId('log'), drive_id: drive.drive_id, drive_name: drive.name, instance_id: req.instance_id ?? null, agent: req.agent, thread_id: req.thread_id ?? null, operation: req.operation, requested_mode: requiredModeForOperation(normalizeDriveOperation(req.operation)), target_subpath: req.target_subpath ?? null, purpose_note: req.purpose_note ?? null, decision, deny_reason: reason ?? null, created_at: this.nowFn().toISOString() }); }
    async requestDriveAccess(req: Record<string, any>, admin = false) {
        requireString(req.agent, 'agent');
        const operation = normalizeDriveOperation(req.operation ?? 'read');
        if (operation.startsWith('mount_'))
            throw new HttpError(422, 'Kaggle FUSE unsupported; use read/write copy operations', 'FUSE_NOT_SUPPORTED_ON_KAGGLE');
        req = { ...req, operation, target_subpath: sanitizeSubpath(req.target_subpath) };
        if (req.instance_id) {
            const i = await this.store.getInstanceById(req.instance_id);
            if (!i)
                throw new HttpError(404, 'Instance not found');
            assertInstanceOwnership(i, req.agent, admin);
            if (i.mode === 'batch')
                throw new HttpError(409, 'Drive execution requires an interactive or attached runtime');
        }
        const needed = requiredModeForOperation(operation);
        let drive = req.drive_id ? await this.store.getDriveById(req.drive_id) : req.drive_name ? await this.store.getDriveByName(req.drive_name) : (await this.store.listDrives()).find(d => d.enabled && (!req.purpose || d.purpose === req.purpose) && (!req.account_id || d.account_id === req.account_id) && (needed === 'ro' || d.access_mode === 'rw'));
        if (!drive)
            throw new HttpError(404, 'No matching drive', 'DRIVE_NOT_FOUND');
        if (!drive.enabled) {
            await this.audit(req, drive, 'denied', 'DRIVE_DISABLED');
            throw new HttpError(403, 'Drive disabled', 'DRIVE_DISABLED');
        }
        if (drive.access_mode === 'ro' && needed === 'rw') {
            await this.audit(req, drive, 'denied', 'DRIVE_READ_ONLY');
            throw new HttpError(403, 'Drive is read-only; write and backup require rw', 'DRIVE_READ_ONLY');
        }
        const grant: Grant = { grant_id: newId('grant'), drive_id: drive.drive_id, drive_name: drive.name, instance_id: req.instance_id ?? null, agent: req.agent, thread_id: req.thread_id ?? null, operation, effective_mode: needed, target_subpath: req.target_subpath || null, local_path: req.local_path ?? '/kaggle/working/artifacts', purpose_note: req.purpose_note ?? null, expires_at: new Date(this.nowFn().getTime() + 600000).toISOString(), redeemed_at: null, created_at: this.nowFn().toISOString() };
        await this.store.insert('drive_grants', grant);
        await this.audit(req, drive, 'allowed');
        return { grant_id: grant.grant_id, expires_at: grant.expires_at, drive_id: drive.drive_id, drive_name: drive.name, operation, effective_mode: needed, resolved_remote_path: resolveRemotePath(drive.name, drive.base_path, grant.target_subpath), security_notice: 'Single-use 10-minute grant. Credentials remain encrypted; use kaggle_drive_exec for server-side injection and cleanup.' };
    }
    async redeemGrant(req: {
        grant_id: string;
        agent: string;
    }, admin = false) {
        const grant = await this.store.first<Grant>('SELECT * FROM drive_grants WHERE grant_id=?', req.grant_id);
        if (!grant)
            throw new HttpError(404, 'Grant not found');
        if (!admin && grant.agent !== req.agent)
            throw new HttpError(403, 'Grant belongs to another agent', 'GRANT_OWNERSHIP_MISMATCH');
        if (grant.redeemed_at)
            throw new HttpError(409, 'Grant already redeemed', 'GRANT_ALREADY_REDEEMED');
        const now = this.nowFn().toISOString();
        if (grant.expires_at <= now)
            throw new HttpError(410, 'Grant expired', 'GRANT_EXPIRED');
        const drive = await this.store.getDriveById(grant.drive_id);
        if (!drive?.enabled)
            throw new HttpError(403, 'Drive unavailable');
        if (drive.access_mode === 'ro' && grant.effective_mode === 'rw')
            throw new HttpError(403, 'Drive was downgraded to read-only', 'DRIVE_READ_ONLY');
        if (grant.instance_id) {
            const i = await this.store.getInstanceById(grant.instance_id);
            if (!i)
                throw new HttpError(404, 'Instance not found');
            assertInstanceOwnership(i, req.agent, admin);
            if (i.state === 'terminated')
                throw new HttpError(409, 'Instance terminated');
        }
        const marked = await this.store.run('UPDATE drive_grants SET redeemed_at=? WHERE grant_id=? AND redeemed_at IS NULL AND expires_at>?', now, grant.grant_id, now);
        if (!marked.meta.changes)
            throw new HttpError(409, 'Grant already redeemed', 'GRANT_ALREADY_REDEEMED');
        const config = await decryptSecretObject<StoredRcloneConfig>(drive.encrypted_rclone_config, this.env.VAULT_MASTER_KEY, `drive:${drive.drive_id}`);
        return { ...grant, resolved_remote_path: resolveRemotePath(drive.name, drive.base_path, grant.target_subpath), rclone_conf_ini: renderRcloneIniForGrant(drive.name, config, grant.effective_mode) };
    }
    async executionScript(req: Record<string, any>, admin = false) {
        if (req.operation === 'mount_ro' || req.operation === 'mount_rw')
            throw new HttpError(422, 'FUSE unsupported; use read/write copies', 'FUSE_NOT_SUPPORTED_ON_KAGGLE');
        let grantId = req.grant_id;
        if (!grantId)
            grantId = (await this.requestDriveAccess(req, admin)).grant_id;
        const existing = await this.store.first<Grant>('SELECT * FROM drive_grants WHERE grant_id=?', grantId);
        if (!existing || existing.instance_id !== req.instance_id)
            throw new HttpError(403, 'Grant must target this instance', 'GRANT_INSTANCE_MISMATCH');
        if (req.operation && existing.operation !== req.operation)
            throw new HttpError(403, 'Grant operation mismatch');
        const grant = await this.redeemGrant({ grant_id: grantId, agent: req.agent }, admin), conf = `/tmp/kaggle_pool_rclone_${grantId}.conf`, local = grant.local_path ?? '/kaggle/working/artifacts';
        const command = transferCommand(conf, grant.resolved_remote_path, local, normalizeDriveOperation(grant.operation));
        const script = `set -eu\numask 077\ntrap 'rm -f ${shQuote(conf)}' EXIT\ncommand -v rclone >/dev/null 2>&1 || (curl -fsSL https://rclone.org/install.sh | bash)\nprintf %s ${shQuote(base64Utf8(grant.rclone_conf_ini))} | base64 -d > ${shQuote(conf)}\nchmod 600 ${shQuote(conf)}\nmkdir -p ${shQuote(local)}\n${command}\n`;
        return { grant_id: grantId, script };
    }
}
