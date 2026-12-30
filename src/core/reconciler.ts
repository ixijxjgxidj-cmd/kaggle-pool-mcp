import { sanitizeErrorMessage } from '../crypto/vault.js';
import { activeStates, hardwareBucket, newId, type KaggleInstanceRow } from '../types.js';
import { KaggleApiError, isRunningStatus, isTerminalStatus } from '../providers/types.js';
import { Scheduler } from './scheduler.js';
export class Reconciler {
    constructor(readonly scheduler: Scheduler) { }
    async run(options: {
        refresh_quota?: boolean;
        discover_orphans?: boolean;
    } = {}) {
        const s = this.scheduler, store = s.store, now = s.nowFn(), stamp = now.toISOString(), settings = await store.getSettings();
        const errors: Array<{
            instance_id?: string;
            account_id?: string;
            error: string;
        }> = [];
        let advanced = 0, terminated = 0, warnings = 0, orphans = 0;
        for (const a of await store.listAccounts()) {
            const patch: Record<string, null> = {};
            for (const key of ['cpu_cooldown_until', 'gpu_cooldown_until', 'tpu_cooldown_until'] as const)
                if (a[key] && a[key]! <= stamp)
                    patch[key] = null;
            await store.update('kaggle_accounts', 'account_id', a.account_id, patch);
        }
        for (let i of (await store.listInstances()).filter(i => activeStates.includes(i.state))) {
            try {
                const a = (await store.getAccountById(i.account_id))!, context = await s.accounts.context(a);
                let gone = false;
                if (i.mode === 'interactive' && i.state === 'provisioning' && i.operation_name) {
                    const op = await s.provider.pollOperation(context, i.operation_name);
                    i = await s.applyOperation(i, op);
                    if (i.state === 'active')
                        advanced++;
                }
                if (i.mode === 'batch' && i.kernel_ref) {
                    try {
                        const status = await s.provider.getKernelSessionStatus(context, i.kernel_ref, i.kernel_version ?? undefined);
                        await store.update('kaggle_instances', 'instance_id', i.instance_id, { remote_status: status.status, kernel_session_id: status.kernel_session_id ?? i.kernel_session_id });
                        gone = isTerminalStatus(status.status);
                    }
                    catch (e) {
                        if (e instanceof KaggleApiError && e.status === 404)
                            gone = true;
                        else
                            throw e;
                    }
                }
                else if (i.encrypted_jupyter_url)
                    gone = await s.provider.probeJupyterStatus(await s.jupyter(i)) === 'gone';
                if (gone) {
                    await store.update('kaggle_instances', 'instance_id', i.instance_id, { state: 'terminated', released_at: stamp, encrypted_jupyter_url: null });
                    terminated++;
                    try {
                        await s.accounts.refresh(a);
                    }
                    catch (e) {
                        errors.push({ account_id: a.account_id, error: sanitizeErrorMessage(e) });
                    }
                    continue;
                }
                const silent = (now.getTime() - Date.parse(i.last_heartbeat_at)) / 60000, runtime = (now.getTime() - Date.parse(i.claimed_at)) / 60000;
                if (!i.owner_agent && i.state !== 'releasing' && i.state !== 'provisioning')
                    await store.update('kaggle_instances', 'instance_id', i.instance_id, { state: 'orphaned' });
                else if (silent >= settings.idle_warning_minutes && i.state === 'active') {
                    await store.update('kaggle_instances', 'instance_id', i.instance_id, { state: 'idle_warning' });
                    warnings++;
                }
                if (runtime >= settings.max_runtime_warning_minutes) {
                    await store.update('kaggle_instances', 'instance_id', i.instance_id, { task_progress: 'RUNTIME_WARNING: approaching Kaggle maximum runtime; archive artifacts now' });
                    warnings++;
                }
            }
            catch (e) {
                errors.push({ instance_id: i.instance_id, error: sanitizeErrorMessage(e) });
            }
        }
        for (let a of await store.listAccounts(true)) {
            try {
                if (options.refresh_quota)
                    a = await s.accounts.refresh(a);
                const local = (await store.listInstances()).filter(i => i.account_id === a.account_id && activeStates.includes(i.state));
                const gpu = local.filter(i => hardwareBucket(i.hardware_type) === 'gpu').length, tpu = local.filter(i => hardwareBucket(i.hardware_type) === 'tpu').length;
                await store.update('kaggle_accounts', 'account_id', a.account_id, { external_quota_alert: Number(a.gpu_reserved_hours > 0 && gpu === 0 || a.tpu_reserved_hours > 0 && tpu === 0) });
                if (options.discover_orphans) {
                    for (const kernel of await s.provider.listUserKernels(await s.accounts.context(a))) {
                        if (!isRunningStatus(kernel.status) || local.some(i => i.kernel_ref === kernel.kernel_ref || kernel.kernel_session_id && i.kernel_session_id === kernel.kernel_session_id))
                            continue;
                        const row: KaggleInstanceRow = { instance_id: newId('orphan'), account_id: a.account_id, mode: 'batch', endpoint_id: null, kernel_session_id: kernel.kernel_session_id ?? null, operation_name: null, kernel_ref: kernel.kernel_ref, kernel_version: null, session_name: 'Discovered external batch', hardware_type: 'cpu', machine_shape: null, enable_internet: 1, encrypted_jupyter_url: null, state: 'orphaned', remote_status: kernel.status, owner_agent: null, owner_thread_id: null, task_title: 'External kernel discovered by reconciliation', task_progress: null, claimed_at: stamp, last_heartbeat_at: stamp, released_at: null, estimated_hours_used: 0 };
                        await store.insert('kaggle_instances', row);
                        orphans++;
                    }
                }
            }
            catch (e) {
                errors.push({ account_id: a.account_id, error: sanitizeErrorMessage(e) });
            }
        }
        await store.run('DELETE FROM oauth_sessions WHERE expires_at < ?', stamp);
        await store.run('DELETE FROM drive_grants WHERE expires_at < ?', stamp);
        return { advanced, terminated, warnings, orphans, errors, reconciled_at: stamp };
    }
}
