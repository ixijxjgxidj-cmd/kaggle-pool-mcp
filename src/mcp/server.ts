import { HARDWARE } from '../types.js';
import { Scheduler } from '../core/scheduler.js';
import { Reconciler } from '../core/reconciler.js';
import { getPoolView } from '../core/poolView.js';
import { HttpError } from '../core/guards.js';
import { sanitizeErrorMessage } from '../crypto/vault.js';
const str = { type: 'string' }, num = { type: 'number' }, bool = { type: 'boolean' };
const owner = { agent: str, thread_id: str, instance_id: str };
const claim = { agent: str, thread_id: str, task_title: str, task_size: { type: 'string', enum: ['small', 'large'] }, hardware: { type: 'string', enum: HARDWARE }, account_id: str, session_name: str, kernel_slug: str, notebook_slug: str, machine_shape: str, enable_internet: bool, estimated_hours: num, allow_verified_fallback: bool, dataset_data_sources: { type: 'array', items: str }, competition_data_sources: { type: 'array', items: str }, model_data_sources: { type: 'array', items: str }, kernel_data_sources: { type: 'array', items: str } };
const drive = { ...owner, drive_id: str, drive_name: str, operation: { type: 'string', enum: ['read', 'write', 'mount_ro', 'mount_rw', 'backup_archive', 'transit_download', 'transit_upload'] }, purpose: str, target_subpath: str, local_path: str, grant_id: str, purpose_note: str };
function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = [], admin = false) { return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, annotations: { readOnlyHint: ['kaggle_get_pool', 'kaggle_batch_status', 'kaggle_batch_logs', 'kaggle_batch_outputs', 'kaggle_list_drives'].includes(name), destructiveHint: admin || name === 'kaggle_release', idempotentHint: name === 'kaggle_get_pool' } }; }
export const TOOLS = [
    tool('kaggle_get_pool', 'Inspect account quota, runtime slots, cooldowns, external alerts and drives. No credentials exposed.', {}),
    tool('kaggle_reconcile', 'Advance provisioning, check runtime liveness and discover orphan batches.', { refresh_quota: bool, discover_orphans: bool }),
    tool('kaggle_claim', 'Claim Interactive Direct runtime. CPU routes to Basic first; GPU/TPU respect weekly reserve floors.', claim, ['agent']),
    tool('kaggle_batch_submit', 'Commit a private notebook/script and run all cells as a detached batch.', { ...claim, code: str, language: { type: 'string', enum: ['python', 'bash'] }, kernel_type: { type: 'string', enum: ['script', 'notebook'] }, session_timeout_seconds: num }, ['agent', 'code']),
    tool('kaggle_batch_status', 'Get batch status; requires the owning agent.', owner, ['instance_id', 'agent']),
    tool('kaggle_batch_logs', 'Read batch log stream with bounded window and output-log fallback.', owner, ['instance_id', 'agent']),
    tool('kaggle_batch_outputs', 'List batch output files and authenticated download URLs.', { ...owner, page_token: str }, ['instance_id', 'agent']),
    tool('kaggle_attach', 'Attach an existing HTTPS Kaggle Jupyter proxy. URL is stored only in Vault v2.', { ...claim, jupyter_url: str, kernel_session_id: str }, ['agent', 'jupyter_url']),
    tool('kaggle_heartbeat', 'Keep ownership alive, update progress and warm Jupyter.', { ...owner, progress: str }, ['instance_id', 'agent']),
    tool('kaggle_exec', 'Execute Python/Bash in interactive/attached runtime; timeout 60s default, max 180s.', { ...owner, code: str, language: { type: 'string', enum: ['python', 'bash'] }, timeout_seconds: num }, ['instance_id', 'agent', 'code']),
    tool('kaggle_files', 'List/read/write runtime files. /kaggle/input is read-only.', { ...owner, operation: { type: 'string', enum: ['list', 'read', 'write'] }, path: str, content: str, format: { type: 'string', enum: ['text', 'base64'] } }, ['instance_id', 'agent']),
    tool('kaggle_release', 'Cancel and verify runtime removal, refresh weekly quotas. Attached defaults to local detach.', { ...owner, cancel_remote: bool }, ['instance_id', 'agent']),
    tool('kaggle_list_drives', 'List Drive Hub permissions and purposes, never rclone credentials.', {}),
    tool('kaggle_drive_request', 'Issue single-use ten-minute drive grant. RO rejects write; FUSE mounts unsupported.', drive, ['agent', 'operation']),
    tool('kaggle_drive_exec', 'Execute Rclone copy inside owned runtime with 0600 temporary config and trap cleanup.', { ...drive, timeout_seconds: num }, ['instance_id', 'agent', 'operation']),
    tool('kaggle_manage_account', 'ADMIN ONLY: add/update/delete account or clear cooldown. Credentials stay encrypted.', { action: { type: 'string', enum: ['add', 'update', 'delete', 'clear_cooldown'] }, account_id: str, kaggle_username: str, email: str, label: str, tier: { type: 'string', enum: ['basic', 'verified', 'competition'] }, auth_provider: { type: 'string', enum: ['kaggle_oauth', 'kaggle_api_token', 'kaggle_legacy_key'] }, api_token: str, refresh_token: str, username: str, api_key: str, max_cpu_slots: num, max_gpu_slots: num, max_tpu_slots: num, gpu_reserve_floor_hours: num, tpu_reserve_floor_hours: num, priority: num, enabled: bool }, ['action'], true),
    tool('kaggle_adopt_instance', 'ADMIN ONLY: assign orphan or live instance to a new owning agent.', owner, ['instance_id', 'agent'], true),
    tool('kaggle_force_terminate', 'ADMIN ONLY: cancel remote allocation and verify termination; never merely mark removed.', { instance_id: str }, ['instance_id'], true),
    tool('kaggle_manage_drive', 'ADMIN ONLY: import/update/delete encrypted Rclone drive configs and RO/RW policy.', { action: { type: 'string', enum: ['add', 'update', 'delete'] }, drive_id: str, name: str, label: str, remote_type: str, rclone_conf_ini: str, rclone_config: { type: 'object', additionalProperties: str }, access_mode: { type: 'string', enum: ['ro', 'rw'] }, purpose: { type: 'string', enum: ['dataset', 'archive', 'transit', 'general'] }, account_id: str, account_email: str, base_path: str, notes: str, priority: num, enabled: bool }, ['action'], true)
];
const ADMIN_TOOLS = new Set(['kaggle_manage_account', 'kaggle_adopt_instance', 'kaggle_force_terminate', 'kaggle_manage_drive']);
export async function callTool(name: string, args: Record<string, any>, s: Scheduler, admin = false): Promise<unknown> {
    const t = TOOLS.find(t => t.name === name);
    if (!t)
        throw new HttpError(404, 'Unknown MCP tool');
    if (ADMIN_TOOLS.has(name) && !admin)
        throw new HttpError(403, 'ADMIN_TOKEN required', 'ADMIN_REQUIRED');
    for (const field of t.inputSchema.required)
        if (args[field] === undefined)
            throw new HttpError(400, `${field} is required`);
    for (const [key, value] of Object.entries(args)) {
        const rule = t.inputSchema.properties[key] as {
            type: string;
            enum?: unknown[];
        } | undefined;
        if (!rule)
            throw new HttpError(400, `Unknown argument ${key}`);
        if (rule.type === 'array' ? !Array.isArray(value) : rule.type === 'object' ? typeof value !== 'object' || value === null : typeof value !== rule.type)
            throw new HttpError(400, `Invalid argument ${key}`);
        if (rule.enum && !rule.enum.includes(value))
            throw new HttpError(400, `Invalid ${key}`);
    }
    const id = args.instance_id;
    switch (name) {
        case 'kaggle_get_pool': return getPoolView(s);
        case 'kaggle_reconcile': return new Reconciler(s).run(args);
        case 'kaggle_claim': return s.claim(args as any);
        case 'kaggle_batch_submit': return s.submitBatch(args as any);
        case 'kaggle_batch_status': return s.batchStatus(id, args.agent, admin);
        case 'kaggle_batch_logs': return s.batchLogs(id, args.agent, admin);
        case 'kaggle_batch_outputs': return s.batchOutputs(id, args.agent, admin, args.page_token);
        case 'kaggle_attach': return s.attachExternal(args as any);
        case 'kaggle_heartbeat': return s.heartbeat(id, args.agent, args.progress, admin);
        case 'kaggle_exec': return s.execInstance(id, args as any, admin);
        case 'kaggle_files': return s.filesInstance(id, args, admin);
        case 'kaggle_release': return s.release(id, args.agent, admin, args.cancel_remote);
        case 'kaggle_list_drives': return { drives: await s.drives.listPublicDrives() };
        case 'kaggle_drive_request': return s.drives.requestDriveAccess(args, admin);
        case 'kaggle_drive_exec': return s.driveExecInstance(id, args, admin);
        case 'kaggle_adopt_instance': return s.adoptInstance(id, args.agent, args.thread_id);
        case 'kaggle_force_terminate': return s.forceTerminate(id);
        case 'kaggle_manage_account':
            if (args.action === 'delete')
                return s.accounts.remove(args.account_id);
            if (args.action === 'clear_cooldown') {
                await s.store.update('kaggle_accounts', 'account_id', args.account_id, { cpu_cooldown_until: null, gpu_cooldown_until: null, tpu_cooldown_until: null });
                return { cleared: true };
            }
            return { account: await s.accounts.upsert(args, args.action === 'update' ? args.account_id : undefined) };
        case 'kaggle_manage_drive':
            if (args.action === 'delete') {
                await s.store.run('DELETE FROM rclone_drives WHERE drive_id=?', args.drive_id);
                return { deleted: true };
            }
            return { drive: await s.drives.upsertDrive(args, args.action === 'update' ? args.drive_id : undefined) };
        default: throw new HttpError(404, 'Unknown tool');
    }
}
export async function handleMcp(body: unknown, s: Scheduler, admin: boolean) { const req = body as {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, any>;
}; const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: req?.id ?? null, error: { code, message } }); if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string' || Array.isArray(body))
    return error(-32600, 'Invalid Request'); if (req.id === undefined) {
    if (req.method.startsWith('notifications/'))
        return null;
    return error(-32600, 'Request id required');
} if (req.method === 'initialize')
    return { jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'kaggle-pool-mcp', version: '1.0.0' }, instructions: 'Use a fixed agent identity; archive artifacts before release; never request plaintext Jupyter credentials.' } }; if (req.method === 'ping')
    return { jsonrpc: '2.0', id: req.id, result: {} }; if (req.method === 'tools/list')
    return { jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } }; if (req.method === 'tools/call') {
    if (typeof req.params?.name !== 'string' || req.params?.arguments !== undefined && (!req.params.arguments || typeof req.params.arguments !== 'object' || Array.isArray(req.params.arguments)))
        return error(-32602, 'Invalid tool arguments');
    try {
        const result = await callTool(req.params.name, req.params.arguments ?? {}, s, admin);
        return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false } };
    }
    catch (e) {
        return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: sanitizeErrorMessage(e) }], isError: true, ...(e instanceof HttpError ? { error: { status: e.status, code: e.code } } : {}) } };
    }
} return error(-32601, 'Method not found'); }
