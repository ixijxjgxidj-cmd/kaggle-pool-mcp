import { decryptCredentials, encryptCredentials, sanitizeErrorMessage } from '../crypto/vault.js';
import { PoolStore } from '../db/store.js';
import { publicAccount, newId, type Env, type KaggleAccountRow, type StoredCredentials } from '../types.js';
import type { KaggleProvider, ProviderAccountContext } from '../providers/types.js';
import { HttpError, requireString } from './guards.js';
export class AccountService {
    constructor(readonly store: PoolStore, readonly env: Env, readonly provider: KaggleProvider, readonly nowFn: () => Date = () => new Date()) { }
    async context(a: KaggleAccountRow): Promise<ProviderAccountContext> { return { account_id: a.account_id, kaggle_username: a.kaggle_username, auth_provider: a.auth_provider, credentials: await decryptCredentials(a.encrypted_credentials, this.env.VAULT_MASTER_KEY, a.account_id) }; }
    async refresh(a: KaggleAccountRow) { const q = await this.provider.getQuota(await this.context(a)); const patch: Record<string, unknown> = { quota_refresh_time: q.quota_refresh_time, token_health: 'healthy', last_error: null, updated_at: this.nowFn().toISOString() }; for (const key of ['gpu', 'tpu'] as const) {
        const b = q[key];
        for (const k of ['used_hours', 'reserved_hours', 'total_hours', 'remaining_hours'] as const)
            patch[`${key}_${k}`] = b[k];
    } await this.store.update('kaggle_accounts', 'account_id', a.account_id, patch); const updated = (await this.store.getAccountById(a.account_id))!; await this.store.snapshot(updated, this.nowFn().toISOString()); return updated; }
    async upsert(input: Record<string, any>, id?: string) {
        const old = id ? await this.store.getAccountById(id) : null;
        if (id && !old)
            throw new HttpError(404, 'Account not found');
        const aid = old?.account_id ?? input.account_id ?? newId('acct');
        const tier = input.tier ?? old?.tier ?? 'basic', auth = input.auth_provider ?? old?.auth_provider ?? 'kaggle_api_token';
        if (!['basic', 'verified', 'competition'].includes(tier) || !['kaggle_oauth', 'kaggle_api_token', 'kaggle_legacy_key'].includes(auth))
            throw new HttpError(400, 'Invalid tier or auth_provider');
        const creds: StoredCredentials = input.credentials ?? { api_token: input.api_token, refresh_token: input.refresh_token, username: input.username ?? input.kaggle_username, api_key: input.api_key };
        const hasCred = Object.values(creds).some(Boolean);
        if (hasCred) {
            if (auth === 'kaggle_oauth' && !creds.refresh_token?.startsWith('KGRT_') || auth === 'kaggle_api_token' && !creds.api_token?.startsWith('KGAT_') || auth === 'kaggle_legacy_key' && (!creds.username || !creds.api_key))
                throw new HttpError(400, 'Credential format does not match auth_provider');
        }
        else if (!old || auth !== old.auth_provider)
            throw new HttpError(400, 'Credentials required');
        const now = this.nowFn().toISOString();
        let resolvedUsername = input.kaggle_username ?? old?.kaggle_username ?? '';
        if (!resolvedUsername && auth === 'kaggle_api_token' && creds.api_token && typeof (this.provider as any).introspectToken === 'function') {
            try {
                const intro = await (this.provider as any).introspectToken({ account_id: aid, kaggle_username: '', auth_provider: auth, credentials: creds }, creds.api_token);
                if (intro?.active && intro?.username)
                    resolvedUsername = String(intro.username);
            } catch { /* fall through to requireString below */ }
        }
        const row: KaggleAccountRow = { account_id: aid, kaggle_username: requireString(resolvedUsername, 'kaggle_username'), email: input.email ?? old?.email ?? '', label: input.label ?? old?.label ?? resolvedUsername, tier, auth_provider: auth, encrypted_credentials: hasCred ? await encryptCredentials(creds, this.env.VAULT_MASTER_KEY, aid) : old!.encrypted_credentials, max_cpu_slots: 1, max_gpu_slots: tier === 'basic' ? 0 : 1, max_tpu_slots: tier === 'basic' ? 0 : 1, gpu_used_hours: 0, gpu_reserved_hours: 0, gpu_total_hours: 0, gpu_remaining_hours: 0, gpu_reserve_floor_hours: 0, tpu_used_hours: 0, tpu_reserved_hours: 0, tpu_total_hours: 0, tpu_remaining_hours: 0, tpu_reserve_floor_hours: 0, quota_refresh_time: null, external_quota_alert: 0, cpu_cooldown_until: null, gpu_cooldown_until: null, tpu_cooldown_until: null, token_health: 'healthy', last_error: null, priority: 100, enabled: 1, created_at: old?.created_at ?? now, updated_at: now, ...old };
        row.kaggle_username = input.kaggle_username ?? row.kaggle_username;
        row.label = input.label ?? row.label;
        row.email = input.email ?? row.email;
        row.tier = tier;
        row.auth_provider = auth;
        row.encrypted_credentials = hasCred ? await encryptCredentials(creds, this.env.VAULT_MASTER_KEY, aid) : row.encrypted_credentials;
        row.updated_at = now;
        for (const key of ['max_cpu_slots', 'max_gpu_slots', 'max_tpu_slots', 'gpu_reserve_floor_hours', 'tpu_reserve_floor_hours', 'priority', 'enabled'] as const)
            if (input[key] !== undefined) {
                const value = Number(input[key]);
                if (!Number.isFinite(value) || value < 0 || key.startsWith('max_') && !Number.isInteger(value) || key === 'enabled' && ![0, 1].includes(value))
                    throw new HttpError(400, `Invalid ${key}`);
                row[key] = value;
            }
        if (old)
            await this.store.update('kaggle_accounts', 'account_id', aid, row);
        else
            await this.store.insert('kaggle_accounts', row);
        try {
            return publicAccount(await this.refresh(row));
        }
        catch (e) {
            await this.store.update('kaggle_accounts', 'account_id', aid, { token_health: 'error', last_error: sanitizeErrorMessage(e) });
            return publicAccount((await this.store.getAccountById(aid))!);
        }
    }
    async remove(id: string) { const live = (await this.store.listInstances()).some(i => i.account_id === id && i.state !== 'terminated'); if (live)
        throw new HttpError(409, 'Release or adopt active instances before deleting account'); await this.store.run('DELETE FROM kaggle_instances WHERE account_id=?', id); await this.store.run('DELETE FROM kaggle_accounts WHERE account_id=?', id); return { deleted: true }; }
}
