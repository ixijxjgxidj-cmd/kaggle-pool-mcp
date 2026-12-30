import { decryptSecretObject, encryptSecretObject, sanitizeErrorMessage, validateKaggleJupyterUrl } from '../crypto/vault.js';
import { PoolStore } from '../db/store.js';
import { HARDWARE, HARDWARE_TO_MACHINE_SHAPE, activeStates, hardwareBucket, newId, normalizeHardwareType, publicInstance, type ClaimRequest, type BatchRequest, type AttachRequest, type KaggleAccountRow, type KaggleInstanceRow, type Env, type HardwareType } from '../types.js';
import { KaggleApiError, isTerminalStatus, type KaggleProvider, type OperationResult, type RuntimeExecRequest } from '../providers/types.js';
import { HttpError, assertInstanceOwnership, requireString } from './guards.js';
import { AccountService } from './accounts.js';
import { RcloneDriveService } from './driveService.js';
export class Scheduler {
    readonly accounts: AccountService;
    readonly drives: RcloneDriveService;
    constructor(readonly store: PoolStore, readonly env: Env, readonly provider: KaggleProvider, readonly nowFn: () => Date = () => new Date()) { this.accounts = new AccountService(store, env, provider, nowFn); this.drives = new RcloneDriveService(store, env, nowFn); }
    private now() { return this.nowFn().toISOString(); }
    async getOwned(id: string, agent: string, admin = false) { const i = await this.store.getInstanceById(id); if (!i)
        throw new HttpError(404, 'Instance not found', 'INSTANCE_NOT_FOUND'); assertInstanceOwnership(i, agent, admin); return i; }
    async jupyter(i: KaggleInstanceRow) { if (!i.encrypted_jupyter_url)
        throw new HttpError(409, 'Runtime is still provisioning or batch mode does not expose Jupyter', 'NO_JUPYTER_RUNTIME'); const url = await decryptSecretObject<string>(i.encrypted_jupyter_url, this.env.VAULT_MASTER_KEY, `instance:${i.instance_id}`); try {
        return validateKaggleJupyterUrl(url, this.env.ALLOWED_JUPYTER_HOST_SUFFIXES);
    }
    catch {
        throw new HttpError(400, 'Invalid Jupyter proxy URL', 'INVALID_JUPYTER_URL');
    } }
    private row(req: ClaimRequest, aid: string, mode: 'interactive' | 'batch' | 'attached'): KaggleInstanceRow { const now = this.now(); const hardware = normalizeHardwareType(req.hardware ?? req.hardware_type) ?? 'cpu'; return { instance_id: newId('inst'), account_id: aid, mode, endpoint_id: null, kernel_session_id: null, operation_name: null, kernel_ref: req.kernel_ref ?? null, kernel_version: null, session_name: req.session_name ?? req.task_title ?? 'Kaggle pool task', hardware_type: hardware, machine_shape: req.machine_shape ?? HARDWARE_TO_MACHINE_SHAPE[hardware], enable_internet: req.enable_internet === false ? 0 : 1, encrypted_jupyter_url: null, state: 'provisioning', remote_status: null, owner_agent: req.agent, owner_thread_id: req.thread_id ?? null, task_title: req.task_title ?? null, task_progress: null, claimed_at: now, last_heartbeat_at: now, released_at: null, estimated_hours_used: req.estimated_hours ?? (hardware === 'cpu' ? 0 : 1) }; }
    private async candidates(req: ClaimRequest) {
        const settings = await this.store.getSettings(), hw = normalizeHardwareType(req.hardware ?? req.hardware_type);
        if (!hw || !HARDWARE.includes(hw))
            throw new HttpError(400, 'Invalid hardware');
        const bucket = hardwareBucket(hw);
        const accounts = await this.store.listAccounts(true);
        const tierOrder = hw === 'cpu' ? ['basic', 'verified', 'competition'] : ['t4x2', 'tpu_v5e8'].includes(hw) ? ['verified', 'competition'] : ['competition', 'verified'];
        const allow = req.allow_verified_fallback ?? !!settings.small_task_allow_verified_fallback;
        return accounts.filter(a => (!req.account_id || a.account_id === req.account_id) && tierOrder.includes(a.tier) && !(hw === 'cpu' && req.task_size === 'small' && !allow && a.tier !== 'basic') && a.token_health !== 'error' && (!a[`${bucket}_cooldown_until`] || a[`${bucket}_cooldown_until`]! <= this.now()) && (bucket === 'cpu' || a[`${bucket}_remaining_hours`] - a[`${bucket}_reserve_floor_hours`] >= (req.estimated_hours ?? 1))).sort((a, b) => tierOrder.indexOf(a.tier) - tierOrder.indexOf(b.tier) || (settings.prefer_sooner_quota_refresh ? (Date.parse(a.quota_refresh_time ?? '9999-01-01') - Date.parse(b.quota_refresh_time ?? '9999-01-01')) : 0) || a.priority - b.priority);
    }
    private async event(req: ClaimRequest, mode: string, attempts: unknown[], i?: KaggleInstanceRow, error?: unknown) { const a = i ? await this.store.getAccountById(i.account_id) : null; await this.store.insert('dispatch_events', { event_id: newId('evt'), request_id: newId('req'), requested_task_size: req.task_size ?? 'large', requested_hardware: req.hardware ?? req.hardware_type ?? 'cpu', requested_mode: mode, owner_agent: req.agent, owner_thread_id: req.thread_id ?? null, task_title: req.task_title ?? null, attempted_path_json: JSON.stringify(attempts), final_account_id: i?.account_id ?? null, final_account_label: a?.label ?? null, final_instance_id: i?.instance_id ?? null, outcome: i ? 'assigned' : 'failed', error_message: error ? sanitizeErrorMessage(error) : null, created_at: this.now() }); }
    async applyOperation(i: KaggleInstanceRow, op: OperationResult) { if (op.error)
        throw new KaggleApiError(sanitizeErrorMessage(op.error), 502, 'API_ERROR'); const patch: Partial<KaggleInstanceRow> = { operation_name: op.name ?? i.operation_name, kernel_session_id: op.kernel_session_id ?? i.kernel_session_id, endpoint_id: op.kernel_session_id ?? i.endpoint_id }; if (op.jupyter_url) {
        let valid: string;
        try {
            valid = validateKaggleJupyterUrl(op.jupyter_url, this.env.ALLOWED_JUPYTER_HOST_SUFFIXES);
        }
        catch {
            throw new HttpError(400, 'Provider returned invalid Jupyter URL', 'INVALID_JUPYTER_URL');
        }
        patch.encrypted_jupyter_url = await encryptSecretObject(valid, this.env.VAULT_MASTER_KEY, `instance:${i.instance_id}`);
        patch.state = 'active';
        patch.remote_status = 'alive';
    } await this.store.update('kaggle_instances', 'instance_id', i.instance_id, patch); return (await this.store.getInstanceById(i.instance_id))!; }
    private async dispatch(req: ClaimRequest | BatchRequest, mode: 'interactive' | 'batch') {
        requireString(req.agent, 'agent');
        const hours = req.estimated_hours ?? 1;
        if (!Number.isFinite(hours) || hours < 0)
            throw new HttpError(400, 'estimated_hours must be nonnegative');
        const candidates = await this.candidates(req), attempts: Array<Record<string, unknown>> = [];
        for (const a of candidates) {
            const i = this.row(req, a.account_id, mode);
            if (!await this.store.reserveInstance(i, i.estimated_hours_used)) {
                attempts.push({ account_id: a.account_id, outcome: 'slot_or_quota_unavailable' });
                continue;
            }
            try {
                const context = await this.accounts.context(a);
                if (mode === 'interactive') {
                    const bucket = hardwareBucket(i.hardware_type);
                    let slug = req.kernel_slug ?? req.notebook_slug;
                    if (!slug) {
                        const usedRefs = new Set((await this.store.listInstances()).filter(x => x.account_id === a.account_id && x.instance_id !== i.instance_id && activeStates.includes(x.state)).map(x => x.kernel_ref));
                        let slot = 1;
                        while (usedRefs.has(`${a.kaggle_username}/kaggle-pool-${bucket}-${slot}`))
                            slot++;
                        slug = `kaggle-pool-${bucket}-${slot}`;
                    }
                    const fullRef = slug.includes('/') ? slug : `${a.kaggle_username}/${slug}`;
                    await this.store.update('kaggle_instances', 'instance_id', i.instance_id, { kernel_ref: fullRef });
                    i.kernel_ref = fullRef;
                    const create = () => this.provider.createInteractiveSession(context, { ...req, machine_shape: i.machine_shape ?? undefined, kernel_slug: slug });
                    let op: OperationResult;
                    try {
                        op = await create();
                    }
                    catch (e) {
                        if (!(e instanceof KaggleApiError) || e.status !== 503)
                            throw e;
                        op = await create();
                    }
                    let current = await this.applyOperation(i, op);
                    const timeout = Number(this.env.LRO_POLL_TIMEOUT_MS ?? 45000), interval = Number(this.env.LRO_POLL_INTERVAL_MS ?? 1500), deadline = Date.now() + timeout;
                    while (!op.done && op.name && Date.now() < deadline) {
                        await new Promise(r => setTimeout(r, interval));
                        op = await this.provider.pollOperation(context, op.name);
                        current = await this.applyOperation(current, op);
                    }
                    attempts.push({ account_id: a.account_id, outcome: 'assigned' });
                    await this.event(req, mode, attempts, current);
                    return { instance: publicInstance(current), account_id: a.account_id, account_label: a.label, kaggle_username: a.kaggle_username, attempted_path: attempts };
                }
                const batchSlug = req.kernel_slug ?? req.notebook_slug ?? 'pool-' + i.instance_id.replace(/_/g, '-');
                const submit = () => this.provider.submitBatchKernel(context, { ...req as BatchRequest, machine_shape: i.machine_shape ?? undefined, kernel_slug: batchSlug });
                let b;
                try {
                    b = await submit();
                }
                catch (e) {
                    if (!(e instanceof KaggleApiError) || e.status !== 503)
                        throw e;
                    b = await submit();
                }
                await this.store.update('kaggle_instances', 'instance_id', i.instance_id, { kernel_ref: b.kernel_ref, kernel_version: b.kernel_version ?? null, kernel_session_id: b.kernel_session_id ?? null, remote_status: b.status ?? 'running', state: 'active' });
                const current = (await this.store.getInstanceById(i.instance_id))!;
                attempts.push({ account_id: a.account_id, outcome: 'assigned' });
                await this.event(req, mode, attempts, current);
                return { instance: publicInstance(current), account_id: a.account_id, account_label: a.label, kaggle_username: a.kaggle_username, attempted_path: attempts };
            }
            catch (e) {
                const current = await this.store.getInstanceById(i.instance_id);
                if (current?.kernel_session_id) {
                    await this.store.update('kaggle_instances', 'instance_id', i.instance_id, { state: 'orphaned', owner_agent: null, task_progress: 'Provisioning failed after remote allocation; admin intervention required' });
                }
                else
                    await this.store.update('kaggle_instances', 'instance_id', i.instance_id, { state: 'terminated', released_at: this.now() });
                const msg = sanitizeErrorMessage(e);
                attempts.push({ account_id: a.account_id, outcome: 'failed', error: msg, status: e instanceof KaggleApiError ? e.status : 500 });
                const bucket = hardwareBucket(i.hardware_type);
                if (e instanceof KaggleApiError) {
                    if ([400, 429].includes(e.status)) {
                        const settings = await this.store.getSettings();
                        await this.store.update('kaggle_accounts', 'account_id', a.account_id, { [`${bucket}_cooldown_until`]: new Date(this.nowFn().getTime() + settings.default_cooldown_minutes * 60000).toISOString(), last_error: msg });
                    }
                    else if (e.code === 'AUTH_FAILED')
                        await this.store.update('kaggle_accounts', 'account_id', a.account_id, { token_health: 'error', last_error: msg });
                }
            }
        }
        await this.event(req, mode, attempts, undefined, 'No eligible account could accept task');
        throw new HttpError(503, 'No eligible account could accept task', 'POOL_EXHAUSTED', { attempted_path: attempts });
    }
    claim(req: ClaimRequest) { return this.dispatch(req, 'interactive'); }
    submitBatch(req: BatchRequest) { requireString(req.code, 'code'); return this.dispatch(req, 'batch'); }
    async attachExternal(req: AttachRequest) { requireString(req.agent, 'agent'); let url: string; try {
        url = validateKaggleJupyterUrl(req.jupyter_url, this.env.ALLOWED_JUPYTER_HOST_SUFFIXES);
    }
    catch {
        throw new HttpError(400, 'Invalid Jupyter proxy URL', 'INVALID_JUPYTER_URL');
    } const account = req.account_id ? await this.store.getAccountById(req.account_id) : (await this.store.listAccounts(true))[0]; if (!account)
        throw new HttpError(404, 'Account required for attachment'); const i = this.row(req, account.account_id, 'attached'); i.state = 'active'; i.kernel_session_id = req.kernel_session_id ?? null; i.encrypted_jupyter_url = await encryptSecretObject(url, this.env.VAULT_MASTER_KEY, `instance:${i.instance_id}`); await this.store.insert('kaggle_instances', i); return { instance: publicInstance(i) }; }
    async execInstance(id: string, req: RuntimeExecRequest & {
        agent: string;
    }, admin = false) { const i = await this.getOwned(id, req.agent, admin); if (!['active', 'idle_warning'].includes(i.state))
        throw new HttpError(409, 'Instance not active'); requireString(req.code, 'code'); if (req.language && !['python', 'bash'].includes(req.language))
        throw new HttpError(400, 'language must be python or bash'); return this.provider.execCode(await this.jupyter(i), req); }
    async filesInstance(id: string, req: Record<string, any>, admin = false) { const i = await this.getOwned(id, req.agent, admin), url = await this.jupyter(i); const path = req.path ?? '/kaggle/working'; const op = req.operation ?? req.action; const fmt: 'text' | 'base64' = req.format === 'base64' || req.encoding === 'base64' ? 'base64' : 'text'; if (op === 'write')
        return this.provider.writeFile(url, { path, content: requireString(req.content, 'content'), format: fmt }); if (op === 'read')
        return this.provider.readFile(url, path, fmt); if (op === 'list' || !op)
        return { files: await this.provider.listFiles(url, path) }; throw new HttpError(400, 'Invalid files operation'); }
    async heartbeat(id: string, agent: string, progress?: string, admin = false) { const i = await this.getOwned(id, agent, admin); if (!activeStates.includes(i.state))
        throw new HttpError(409, 'Instance terminated'); await this.store.update('kaggle_instances', 'instance_id', id, { last_heartbeat_at: this.now(), task_progress: progress ?? i.task_progress, state: i.state === 'idle_warning' ? 'active' : i.state }); if (i.mode !== 'batch' && i.encrypted_jupyter_url)
        await this.provider.probeJupyterStatus(await this.jupyter(i)); return { instance: publicInstance((await this.store.getInstanceById(id))!) }; }
    private async batch(id: string, agent: string, admin: boolean) { const i = await this.getOwned(id, agent, admin); if (i.mode !== 'batch' || !i.kernel_ref)
        throw new HttpError(409, 'Not a batch instance'); const a = await this.store.getAccountById(i.account_id); if (!a)
        throw new HttpError(404, 'Account not found'); return { i, a, context: await this.accounts.context(a) }; }
    async batchStatus(id: string, agent: string, admin = false) { const { i, context } = await this.batch(id, agent, admin); const result = await this.provider.getKernelSessionStatus(context, i.kernel_ref!, i.kernel_version ?? undefined); await this.store.update('kaggle_instances', 'instance_id', id, { remote_status: result.status, kernel_session_id: result.kernel_session_id ?? i.kernel_session_id }); return { instance_id: id, ...result }; }
    async batchLogs(id: string, agent: string, admin = false) { const { i, context } = await this.batch(id, agent, admin); return this.provider.getBatchLogs(context, i.kernel_ref!, i.kernel_version ?? undefined); }
    async batchOutputs(id: string, agent: string, admin = false, pageToken?: string) { const { i, context } = await this.batch(id, agent, admin); return this.provider.listBatchOutputs(context, i.kernel_ref!, i.kernel_version ?? undefined, pageToken); }
    async release(id: string, agent: string, admin = false, cancelRemote = false) {
        const i = await this.getOwned(id, agent, admin);
        if (i.state === 'terminated')
            return { instance: publicInstance(i), verified_removed: true, already_released: true };
        const a = (await this.store.getAccountById(i.account_id))!, context = await this.accounts.context(a);
        await this.store.update('kaggle_instances', 'instance_id', id, { state: 'releasing' });
        let verified = false, error: string | undefined;
        try {
            if (i.mode === 'attached' && !cancelRemote)
                verified = true;
            else if (i.mode === 'batch') {
                if (i.kernel_session_id)
                    await this.provider.cancelSession(context, i.kernel_session_id);
                const status = await this.provider.getKernelSessionStatus(context, i.kernel_ref!, i.kernel_version ?? undefined);
                verified = isTerminalStatus(status.status);
            }
            else {
                if (!i.kernel_session_id)
                    throw new HttpError(409, 'Cannot cancel provisioning runtime without kernel_session_id');
                await this.provider.cancelSession(context, i.kernel_session_id);
                if (i.encrypted_jupyter_url) {
                    const url = await this.jupyter(i);
                    for (let attempt = 0; attempt < 4; attempt++) {
                        if (await this.provider.probeJupyterStatus(url) === 'gone') {
                            verified = true;
                            break;
                        }
                        if (this.provider.mode === 'mock' || attempt === 3)
                            break;
                        await new Promise(r => setTimeout(r, 1500));
                    }
                }
            }
        }
        catch (e) {
            error = sanitizeErrorMessage(e);
        }
        if (verified)
            await this.store.update('kaggle_instances', 'instance_id', id, { state: 'terminated', released_at: this.now(), encrypted_jupyter_url: null, remote_status: i.mode === 'attached' ? 'detached' : 'terminated' });
        let quotaSynced = false;
        let freshAccount = a;
        try {
            freshAccount = await this.accounts.refresh(a);
            quotaSynced = true;
        }
        catch (e) {
            error ??= sanitizeErrorMessage(e);
        }
        return { instance: publicInstance((await this.store.getInstanceById(id))!), verified_removed: verified, quota_synced: quotaSynced, gpu_remaining_hours: freshAccount.gpu_remaining_hours, tpu_remaining_hours: freshAccount.tpu_remaining_hours, ...(error ? { error } : {}) };
    }
    async adoptInstance(id: string, agent: string, threadId?: string, taskTitle?: string, taskProgress?: string) { const i = await this.store.getInstanceById(id); if (!i)
        throw new HttpError(404, 'Instance not found'); if (i.state === 'terminated')
        throw new HttpError(409, 'Cannot adopt terminated instance'); requireString(agent, 'agent'); await this.store.update('kaggle_instances', 'instance_id', id, { owner_agent: agent, owner_thread_id: threadId ?? i.owner_thread_id ?? null, ...(taskTitle ? { task_title: taskTitle } : {}), ...(taskProgress ? { task_progress: taskProgress } : {}), state: i.state === 'orphaned' ? 'active' : i.state, last_heartbeat_at: this.now() }); return { instance: publicInstance((await this.store.getInstanceById(id))!) }; }
    async forceTerminate(id: string) { const i = await this.store.getInstanceById(id); if (!i)
        throw new HttpError(404, 'Instance not found'); return this.release(id, i.owner_agent ?? 'admin', true, true); }
    private async driveAudit(grantId: string, decision: 'executed' | 'failed') { const g = await this.store.first<Record<string, any>>('SELECT * FROM drive_grants WHERE grant_id=?', grantId); if (!g)
        return; await this.store.insert('drive_access_logs', { log_id: newId('log'), drive_id: g.drive_id, drive_name: g.drive_name, instance_id: g.instance_id, agent: g.agent, thread_id: g.thread_id, operation: g.operation, requested_mode: g.effective_mode, target_subpath: g.target_subpath, purpose_note: g.purpose_note, decision, deny_reason: decision === 'failed' ? 'EXECUTION_FAILED' : null, created_at: this.now() }); }
    async driveExecInstance(id: string, req: Record<string, any>, admin = false) { const i = await this.getOwned(id, req.agent, admin); if (req.operation === 'mount_ro' || req.operation === 'mount_rw')
        throw new HttpError(422, 'Kaggle does not support FUSE mounts. Use read/transit_download to copy data to /kaggle/working, or write/backup_archive to copy artifacts to a RW drive.', 'FUSE_NOT_SUPPORTED_ON_KAGGLE'); const code = await this.drives.executionScript({ ...req, instance_id: id }, admin); let result; try {
        result = await this.provider.execCode(await this.jupyter(i), { language: 'bash', code: code.script, timeout_seconds: req.timeout_seconds ?? 180 });
        await this.driveAudit(code.grant_id, result.status === 'ok' ? 'executed' : 'failed');
    }
    catch (e) {
        await this.driveAudit(code.grant_id, 'failed');
        throw e;
    } return { grant_id: code.grant_id, operation: req.operation, result }; }
}
