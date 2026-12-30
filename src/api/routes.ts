import { resolveAuthRole } from './auth.js';
import { KaggleOAuthService } from './oauth.js';
import { HttpError } from '../core/guards.js';
import { Scheduler } from '../core/scheduler.js';
import { Reconciler } from '../core/reconciler.js';
import { getPoolView } from '../core/poolView.js';
import { handleMcp } from '../mcp/server.js';
import { sanitizeErrorMessage } from '../crypto/vault.js';
import { publicAccount, publicInstance } from '../types.js';
import { dashboardHtml } from '../ui/dashboard.js';
/** Redact defense-in-depth on public response surfaces, including user code output. Grant materialization is a separate authenticated no-store credential channel. */
export function redactPublic(value: unknown): unknown { if (typeof value === 'string')
    return sanitizeErrorMessage(value.replace(/https:\/\/[^\s"']*\.jupyter-proxy\.kaggle\.net[^\s"']*/gi, '[REDACTED_JUPYTER_URL]').replace(/https:\/\/[^\s"']+\/k\/[^/\s"']+\/[^\s"']+/gi, '[REDACTED_JUPYTER_URL]'), Infinity); if (Array.isArray(value))
    return value.map(redactPublic); if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).filter(([k, v]) => !['encrypted_credentials', 'encrypted_jupyter_url', 'encrypted_rclone_config'].includes(k) && (!['refresh_token', 'access_token', 'api_token', 'api_key', 'client_secret'].includes(k) || typeof v === 'object' && v !== null && 'type' in v)).map(([k, v]) => [k, redactPublic(v)])); return value; }
export function json(value: unknown, status = 200, credentials = false) { return new Response(JSON.stringify(credentials ? value : redactPublic(value)), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } }); }
export class ApiRouter {
    readonly oauth: KaggleOAuthService;
    constructor(readonly scheduler: Scheduler, oauthFetch?: typeof fetch) { this.oauth = new KaggleOAuthService(scheduler.accounts, oauthFetch); }
    async fetch(request: Request): Promise<Response> {
        const s = this.scheduler, url = new URL(request.url), path = url.pathname.replace(/\/$/, '') || '/', method = request.method;
        try {
            const origin = request.headers.get('Origin');
            const allowed = new Set([url.origin]);
            if (s.env.PUBLIC_BASE_URL)
                try {
                    allowed.add(new URL(s.env.PUBLIC_BASE_URL).origin);
                }
                catch { }
            if (origin && !allowed.has(origin))
                throw new HttpError(403, 'Origin not allowed', 'INVALID_ORIGIN');
            if ((path === '/' || path === '/index.html') && method === 'GET')
                return new Response(dashboardHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" } });
            if (path === '/api/health' && method === 'GET')
                return json({ ok: true, service: 'kaggle-pool-mcp', provider: s.provider.mode });
            if (path === '/api/oauth/kaggle/callback' && method === 'GET') {
                if (url.searchParams.has('error'))
                    throw new HttpError(400, 'Kaggle OAuth was not completed');
                await this.oauth.callback(url.searchParams.get('state') ?? '', url.searchParams.get('code') ?? '');
                return new Response('<!doctype html><meta name="referrer" content="no-referrer"><title>Kaggle OAuth</title><h1>Authorization received</h1><p>Return to the pool dashboard and choose Complete OAuth. You may close this tab.</p>', { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Referrer-Policy': 'no-referrer' } });
            }
            const role = resolveAuthRole(request, s.env), admin = role === 'admin';
            if (role === 'none')
                throw new HttpError(401, 'Valid MCP_API_KEY or ADMIN_TOKEN required', 'UNAUTHORIZED');
            const requireAdmin = () => { if (!admin)
                throw new HttpError(403, 'ADMIN_TOKEN required', 'ADMIN_REQUIRED'); };
            let body: Record<string, any> = {};
            if (['POST', 'PATCH'].includes(method)) {
                if (request.headers.get('Content-Length') && Number(request.headers.get('Content-Length')) > 2 * 1024 * 1024)
                    throw new HttpError(413, 'Request too large');
                const text = await request.text();
                if (text.length > 2 * 1024 * 1024)
                    throw new HttpError(413, 'Request too large');
                try {
                    body = JSON.parse(text || '{}');
                }
                catch {
                    if (path === '/mcp')
                        return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
                    throw new HttpError(400, 'Invalid JSON');
                }
                if (!body || typeof body !== 'object' || Array.isArray(body))
                    throw new HttpError(400, 'JSON object required');
            }
            if (path === '/mcp') {
                const version = request.headers.get('MCP-Protocol-Version');
                if (version && version !== '2025-03-26')
                    throw new HttpError(400, 'Unsupported MCP protocol version');
                if (method === 'GET')
                    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
                if (method === 'POST') {
                    const result = await handleMcp(body, s, admin);
                    return result === null ? new Response(null, { status: 202 }) : json(result);
                }
                return new Response(null, { status: 405, headers: { Allow: 'POST' } });
            }
            if (path === '/api/pool' && method === 'GET') {
                const view = await getPoolView(s);
                if (url.searchParams.get('include_dispatch_events') === 'true') {
                    const rows = await s.store.all<Record<string, any>>('SELECT * FROM dispatch_events ORDER BY created_at DESC LIMIT 10');
                    return json({ ...view, dispatch_events: rows.map(r => ({ ...r, attempted_path: JSON.parse(r.attempted_path_json) })) });
                }
                return json(view);
            }
            if (path === '/api/dispatch-events' && method === 'GET') {
                const rows = await s.store.all<Record<string, any>>('SELECT * FROM dispatch_events ORDER BY created_at DESC LIMIT ?', Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 100))));
                return json({ events: rows.map(r => ({ ...r, attempted_path: JSON.parse(r.attempted_path_json) })) });
            }
            if (path === '/api/quota-snapshots' && method === 'GET')
                return json({ snapshots: await s.store.all('SELECT * FROM quota_snapshots ORDER BY sampled_at DESC LIMIT 500') });
            if (path === '/api/settings') {
                if (method === 'GET')
                    return json({ settings: await s.store.getSettings() });
                if (method === 'PATCH') {
                    requireAdmin();
                    const allowed = ['small_task_allow_verified_fallback', 'prefer_sooner_quota_refresh', 'idle_warning_minutes', 'max_runtime_warning_minutes', 'default_cooldown_minutes'];
                    const patch: Record<string, number | string> = { updated_at: s.nowFn().toISOString() };
                    for (const [key, value] of Object.entries(body)) {
                        if (!allowed.includes(key))
                            throw new HttpError(400, 'Unknown setting');
                        const n = Number(value);
                        if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n) || key.endsWith('_minutes') && n === 0 || !key.endsWith('_minutes') && ![0, 1].includes(n))
                            throw new HttpError(400, 'Invalid setting value');
                        patch[key] = n;
                    }
                    await s.store.update('pool_settings', 'id', 1, patch);
                    return json({ settings: await s.store.getSettings() });
                }
            }
            if (path === '/api/reconcile' && method === 'POST')
                return json(await new Reconciler(s).run(body));
            if (path === '/api/accounts') {
                if (method === 'GET')
                    return json({ accounts: (await s.store.listAccounts()).map(publicAccount) });
                if (method === 'POST') {
                    requireAdmin();
                    return json({ account: await s.accounts.upsert(body) }, 201);
                }
            }
            const account = path.match(/^\/api\/accounts\/([^/]+)(?:\/(clear-cooldown))?$/);
            if (account) {
                requireAdmin();
                const id = decodeURIComponent(account[1]);
                if (method === 'PATCH' && !account[2])
                    return json({ account: await s.accounts.upsert(body, id) });
                if (method === 'DELETE' && !account[2])
                    return json(await s.accounts.remove(id));
                if (method === 'POST' && account[2]) {
                    await s.store.update('kaggle_accounts', 'account_id', id, { cpu_cooldown_until: null, gpu_cooldown_until: null, tpu_cooldown_until: null });
                    return json({ cleared: true });
                }
            }
            if (path === '/api/oauth/kaggle/start' && method === 'POST') {
                requireAdmin();
                return json(await this.oauth.start(body));
            }
            if (path === '/api/oauth/kaggle/complete' && method === 'POST') {
                requireAdmin();
                return json(await this.oauth.complete(body));
            }
            if (path === '/api/instances/claim' && method === 'POST')
                return json(await s.claim(body as any), 201);
            if (path === '/api/instances/batch' && method === 'POST')
                return json(await s.submitBatch(body as any), 201);
            if (path === '/api/instances/attach' && method === 'POST')
                return json(await s.attachExternal(body as any), 201);
            const instance = path.match(/^\/api\/instances\/([^/]+)(?:\/([a-z-]+))?$/);
            if (instance) {
                const id = decodeURIComponent(instance[1]), action = instance[2], agent = body.agent ?? url.searchParams.get('agent') ?? '';
                if (method === 'GET' && !action) {
                    const owned = await s.getOwned(id, agent, admin);
                    if (url.searchParams.get('refresh') === '1' && owned.mode === 'batch') {
                        await s.batchStatus(id, agent, admin);
                        return json({ instance: publicInstance((await s.store.getInstanceById(id))!) });
                    }
                    return json({ instance: publicInstance(owned) });
                }
                if (method === 'GET' && action === 'logs') {
                    const logRes = await s.batchLogs(id, agent, admin);
                    const tail = Number(url.searchParams.get('tail') ?? 0);
                    if (Number.isFinite(tail) && tail > 0 && logRes.log) {
                        const lines = logRes.log.split(/\r?\n/);
                        return json({ log: lines.slice(-tail).join('\n') });
                    }
                    return json(logRes);
                }
                if (method === 'GET' && action === 'outputs')
                    return json(await s.batchOutputs(id, agent, admin, url.searchParams.get('page_token') ?? undefined));
                if (method === 'GET' && action === 'status')
                    return json(await s.batchStatus(id, agent, admin));
                if (method === 'POST') {
                    if (action === 'heartbeat')
                        return json(await s.heartbeat(id, agent, body.progress ?? body.task_progress, admin));
                    if (action === 'exec')
                        return json(await s.execInstance(id, body as any, admin));
                    if (action === 'files')
                        return json(await s.filesInstance(id, body, admin));
                    if (action === 'release')
                        return json(await s.release(id, agent, admin, body.cancel_remote));
                    if (action === 'drive-exec')
                        return json(await s.driveExecInstance(id, body, admin));
                    if (action === 'adopt') {
                        requireAdmin();
                        return json(await s.adoptInstance(id, body.owner_agent ?? body.agent, body.owner_thread_id ?? body.thread_id, body.task_title, body.task_progress));
                    }
                    if (action === 'force-terminate') {
                        requireAdmin();
                        return json(await s.forceTerminate(id));
                    }
                }
            }
            if (path === '/api/drives') {
                if (method === 'GET') {
                    let drives = await s.drives.listPublicDrives();
                    const modeFilter = url.searchParams.get('access_mode');
                    const purposeFilter = url.searchParams.get('purpose');
                    if (modeFilter)
                        drives = drives.filter(d => d.access_mode === modeFilter);
                    if (purposeFilter)
                        drives = drives.filter(d => d.purpose === purposeFilter);
                    return json({ drives });
                }
                if (method === 'POST') {
                    requireAdmin();
                    const created = await s.drives.upsertDrive(body);
                    return json(Array.isArray(created) ? { drive: created[0], drives: created } : { drive: created, drives: [created] }, 201);
                }
            }
            if (path === '/api/drives/request' && method === 'POST')
                return json(await s.drives.requestDriveAccess(body, admin), 201);
            if (path === '/api/drives/logs' && method === 'GET')
                return json({ logs: await s.store.all('SELECT * FROM drive_access_logs ORDER BY created_at DESC LIMIT 200') });
            const grant = path.match(/^\/api\/drives\/grants\/([^/]+)\/redeem$/);
            if (grant && method === 'POST')
                return json(await s.drives.redeemGrant({ grant_id: decodeURIComponent(grant[1]), agent: body.agent }, admin), 200, true);
            const drive = path.match(/^\/api\/drives\/([^/]+)$/);
            if (drive) {
                requireAdmin();
                const id = decodeURIComponent(drive[1]);
                if (method === 'PATCH')
                    return json({ drive: await s.drives.upsertDrive(body, id) });
                if (method === 'DELETE') {
                    await s.store.run('DELETE FROM rclone_drives WHERE drive_id=?', id);
                    return json({ deleted: true });
                }
            }
            throw new HttpError(404, 'Route not found', 'NOT_FOUND');
        }
        catch (e) {
            return json({ error: sanitizeErrorMessage(e), code: e instanceof HttpError ? e.code : 'INTERNAL_ERROR', ...(e instanceof HttpError && e.details ? { details: e.details } : {}) }, e instanceof HttpError ? e.status : 500);
        }
    }
}
