import { base64Utf8, sanitizeErrorMessage, validateKaggleJupyterUrl } from '../crypto/vault.js';
import type { BatchRequest, ClaimRequest } from '../types.js';
import { KaggleApiError, type KaggleProvider, type ProviderAccountContext, type RemoteQuota, type OperationResult, type BatchResult, type BatchStatus, type BatchOutputs, type RuntimeExecRequest, type RuntimeExecResult, type RuntimeExecOutput, type RuntimeFileEntry, type RuntimeFileReadResult, type RuntimeFileWriteRequest } from './types.js';
export const KAGGLE_API_BASE = 'https://api.kaggle.com/v1';
export const KAGGLE_USER_AGENT = 'kaggle-pool-mcp/1.0 (+https://github.com/Kaggle/kaggle-cli)';
type Json = Record<string, any>;
export function durationSeconds(v: unknown): number { if (v && typeof v === 'object') {
    const d = v as Json;
    return Number(d.seconds ?? 0) + Number(d.nanos ?? 0) / 1e9;
} const n = typeof v === 'string' ? Number(v.replace(/s$/, '')) : Number(v ?? 0); return Number.isFinite(n) ? Math.max(n, 0) : 0; }
export function wrapBashInPython(code: string): string { return `import base64, subprocess, sys\n_script=base64.b64decode(${JSON.stringify(base64Utf8(code))}).decode('utf-8')\n_p=subprocess.run(['bash','-lc',_script],cwd='/kaggle/working',capture_output=True,text=True)\nsys.stdout.write(_p.stdout)\nsys.stderr.write(_p.stderr)\nif _p.returncode: raise RuntimeError('Bash exited with code %s' % _p.returncode)`; }
export function decodeJupyterWsMessage(data: unknown): Json | null {
    if (typeof data === 'string')
        return JSON.parse(data);
    const b = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!b?.length)
        return null;
    if (b[0] !== 123 && b.length >= 8) {
        const view = new DataView(b.buffer, b.byteOffset, b.byteLength), n = view.getUint32(0, false);
        if (n >= 1 && n < 1024 && 4 * (n + 1) <= b.length) {
            const start = view.getUint32(4, false), end = n > 1 ? view.getUint32(8, false) : b.length;
            if (start >= 4 * (n + 1) && end >= start && end <= b.length)
                return JSON.parse(new TextDecoder().decode(b.subarray(start, end)));
        }
    }
    return JSON.parse(new TextDecoder().decode(b));
}
function mapError(status: number, text: string): KaggleApiError { const safe = sanitizeErrorMessage(text); const code = status === 401 ? 'AUTH_FAILED' : status === 403 && /auth|token|credential/i.test(safe) ? 'AUTH_FAILED' : status === 404 ? 'NOT_FOUND' : status === 503 || status >= 500 ? 'SERVICE_UNAVAILABLE' : /quota|accelerator.*limit/i.test(safe) ? 'QUOTA_EXCEEDED' : status === 429 || status === 400 && /concurr|session|limit/i.test(safe) ? 'CONCURRENCY_LIMIT' : 'API_ERROR'; return new KaggleApiError(`Kaggle API (${status}): ${safe}`, status, code); }
function notebook(code = '', language = 'python') { return JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: { kernelspec: { name: 'python3', display_name: 'Python 3', language } }, cells: code ? [{ cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: code }] : [] }); }
export class RealKaggleProvider implements KaggleProvider {
    readonly mode = 'real' as const;
    private tokenCache = new Map<string, {
        token: string;
        expires: number;
        credential: string;
    }>();
    private xsrf = new Map<string, string>();
    constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init), private readonly allowedSuffixes?: string) { }
    private async doFetch(input: RequestInfo | URL, init: RequestInit = {}) { const headers = new Headers(init.headers); headers.set('User-Agent', KAGGLE_USER_AGENT); return this.fetchImpl(input, { ...init, headers, redirect: 'manual', signal: init.signal ?? AbortSignal.timeout(45000) }); }
    private async auth(a: ProviderAccountContext): Promise<string> {
        const c = a.credentials;
        if (a.auth_provider === 'kaggle_api_token') {
            if (!c.api_token)
                throw new KaggleApiError('Missing Kaggle API token', 401, 'AUTH_FAILED');
            return `Bearer ${c.api_token}`;
        }
        if (a.auth_provider === 'kaggle_legacy_key') {
            if (!c.username || !c.api_key)
                throw new KaggleApiError('Missing legacy credentials', 401, 'AUTH_FAILED');
            return 'Basic ' + base64Utf8(`${c.username}:${c.api_key}`);
        }
        const cached = this.tokenCache.get(a.account_id);
        if (cached && cached.expires > Date.now() + 60000 && cached.credential === c.refresh_token)
            return 'Bearer ' + cached.token;
        if (!c.refresh_token)
            throw new KaggleApiError('Missing Kaggle refresh token', 401, 'AUTH_FAILED');
        const r = await this.doFetch(`${KAGGLE_API_BASE}/users.AccountService/GenerateAccessToken`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: c.refresh_token, apiVersion: 'API_VERSION_V1', expirationDuration: '43200s' }) });
        if (!r.ok)
            throw mapError(r.status, await r.text());
        const p = await r.json() as Json;
        const token = p.token ?? p.response?.token;
        if (!token)
            throw new KaggleApiError('Token refresh response missing token', 401, 'AUTH_FAILED');
        this.tokenCache.set(a.account_id, { token, expires: Date.now() + durationSeconds(p.expiresIn ?? p.response?.expiresIn ?? 43200) * 1000, credential: c.refresh_token });
        return 'Bearer ' + token;
    }
    private async api(a: ProviderAccountContext, service: string, body: Json): Promise<Json> { const r = await this.doFetch(`${KAGGLE_API_BASE}/${service}`, { method: 'POST', headers: { Authorization: await this.auth(a), 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) {
        if (r.status === 401)
            this.tokenCache.delete(a.account_id);
        throw mapError(r.status, await r.text());
    } return await r.json() as Json; }
    introspectToken(a: ProviderAccountContext, token: string) { return this.api(a, 'security.OAuthService/IntrospectToken', { token }); }
    async getQuota(a: ProviderAccountContext): Promise<RemoteQuota> { const raw = await this.api(a, 'kernels.KernelsApiService/GetAcceleratorQuotaStatistics', {}); const p = raw.response ?? raw; const bucket = (q: Json = {}) => { const used = durationSeconds(q.timeUsed) / 3600, reserved = durationSeconds(q.timeReserved) / 3600, total = durationSeconds(q.totalTimeAllowed) / 3600; return { used_hours: used, reserved_hours: reserved, total_hours: total, remaining_hours: Math.max(0, total - used - reserved), minimum_hours: durationSeconds(q.minimumTimeAllowed) / 3600 }; }; return { gpu: bucket(p.gpuQuota), tpu: bucket(p.tpuQuota), quota_refresh_time: p.quotaRefreshTime ?? null }; }
    private slug(a: ProviderAccountContext, r: ClaimRequest) { return (r.kernel_slug ?? r.notebook_slug ?? r.kernel_ref?.split('/').pop() ?? 'kaggle-pool-runtime').replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase(); }
    private fullSlug(a: ProviderAccountContext, r: ClaimRequest) { const s = this.slug(a, r); return s.includes('/') ? s : `${a.kaggle_username}/${s}`; }
    private sources(r: ClaimRequest) { return { datasetDataSources: r.dataset_data_sources ?? [], competitionDataSources: r.competition_data_sources ?? [], modelDataSources: r.model_data_sources ?? [], kernelDataSources: r.kernel_data_sources ?? [] }; }
    async ensurePlaceholderNotebook(a: ProviderAccountContext, r: ClaimRequest, force = false): Promise<void> { const slug = this.slug(a, r), full = this.fullSlug(a, r); let need = force; try {
        const p = await this.api(a, 'kernels.KernelsApiService/GetKernel', { userName: a.kaggle_username, kernelSlug: slug });
        const k = p.kernel ?? p;
        const sources = this.sources(r);
        if (Object.values(sources).some(v => v.length))
            need = true;
        if (!k || !Object.keys(k).length)
            need = true;
    }
    catch (e) {
        if (e instanceof KaggleApiError && [403, 404].includes(e.status))
            need = true;
        else
            throw e;
    } if (!need)
        return; await this.api(a, 'kernels.KernelsApiService/SaveKernel', { slug: full, newTitle: slug, kernelExecutionType: 'QUICK_SAVE', isPrivate: true, enableGpu: false, enableTpu: false, enableInternet: r.enable_internet ?? true, language: 'python', kernelType: 'notebook', text: notebook(), ...this.sources(r) }); }
    private normalizeId(v: unknown): string | undefined { if (v === undefined || v === null || v === '')
        return undefined; const s = String(v).trim(); return /^\d+\.0+$/.test(s) ? String(Math.trunc(Number(s))) : s; }
    private operation(p: Json): OperationResult { const o = p.operation ?? p; const response = o.response ?? {}; const metadata = o.metadata ?? {}; return { name: o.name, done: !!o.done, error: o.error ? sanitizeErrorMessage(o.error.message ?? JSON.stringify(o.error)) : undefined, kernel_session_id: this.normalizeId(response.kernelSessionId ?? response.kernel_session_id ?? metadata.kernelSessionId ?? metadata.kernel_session_id), jupyter_url: response.jupyterUrl ?? response.jupyter_url }; }
    async createInteractiveSession(a: ProviderAccountContext, r: ClaimRequest): Promise<OperationResult> { await this.ensurePlaceholderNotebook(a, r); const body = { slug: this.fullSlug(a, r), language: 'python', kernelType: 'notebook', enableInternet: r.enable_internet ?? true, ...(r.machine_shape ? { machineShape: r.machine_shape } : {}) }; try {
        return this.operation(await this.api(a, 'kernels.KernelsApiService/CreateKernelSession', body));
    }
    catch (e) {
        if (!(e instanceof KaggleApiError) || ![403, 404].includes(e.status))
            throw e;
        await this.ensurePlaceholderNotebook(a, r, true);
        return this.operation(await this.api(a, 'kernels.KernelsApiService/CreateKernelSession', body));
    } }
    async pollOperation(a: ProviderAccountContext, name: string) { return this.operation(await this.api(a, 'common.OperationsService/GetOperation', { name })); }
    async cancelSession(a: ProviderAccountContext, id: string) { const s = String(id).trim(); const numeric = /^\d+(?:\.0+)?$/.test(s) ? Math.trunc(Number(s)) : s; await this.api(a, 'kernels.KernelsApiService/CancelKernelSession', { kernelSessionId: numeric }); }
    private runtimeUrl(base: string, path: string): URL { const valid = validateKaggleJupyterUrl(base, this.allowedSuffixes); const u = new URL(valid); const index = path.indexOf('?'), pathname = index < 0 ? path : path.slice(0, index); u.pathname = u.pathname.replace(/\/+$/, '') + '/' + pathname.replace(/^\/+/, ''); if (index >= 0)
        for (const [key, value] of new URLSearchParams(path.slice(index + 1)))
            u.searchParams.set(key, value); return u; }
    private async runtime(base: string, path: string, init: RequestInit = {}, retry = true): Promise<Response> {
        const u = this.runtimeUrl(base, path);
        const headers = new Headers(init.headers);
        headers.set('Accept', 'application/json');
        if (init.body)
            headers.set('Content-Type', 'application/json');
        const token = u.searchParams.get('token');
        if (token)
            headers.set('Authorization', 'token ' + token);
        const xsrf = this.xsrf.get(base);
        if (xsrf) {
            headers.set('Cookie', `_xsrf=${xsrf}`);
            headers.set('X-XSRFToken', decodeURIComponent(xsrf));
        }
        const r = await this.doFetch(u, { ...init, headers });
        const cookie = r.headers.get('set-cookie')?.match(/(?:^|[,;]\s*)_xsrf=([^;\s,]+)/)?.[1];
        if (cookie)
            this.xsrf.set(base, cookie);
        if (r.status === 403 && retry && ['POST', 'PUT', 'DELETE'].includes(init.method ?? 'GET') && /xsrf/i.test(await r.clone().text())) {
            if (!cookie)
                await this.runtime(base, 'api/status', {}, false);
            return this.runtime(base, path, init, false);
        }
        return r;
    }
    private async runtimeJson(base: string, path: string, init: RequestInit = {}): Promise<Json> { const r = await this.runtime(base, path, init); if (!r.ok)
        throw mapError(r.status, await r.text()); return await r.json() as Json; }
    async probeJupyterStatus(url: string): Promise<'alive' | 'gone' | 'unknown'> { validateKaggleJupyterUrl(url, this.allowedSuffixes); try {
        const r = await this.runtime(url, 'api/status');
        return r.ok ? 'alive' : [400, 401, 403, 404, 410].includes(r.status) ? 'gone' : 'unknown';
    }
    catch {
        return 'unknown';
    } }
    private async kernel(base: string): Promise<string> { let kernels: Json[] = []; try {
        const sessions = await this.runtimeJson(base, 'api/sessions') as unknown as Json[];
        const preferred = sessions.find(s => s.path?.endsWith('__notebook_source__.ipynb') && s.kernel?.id) ?? sessions.find(s => s.kernel?.id);
        if (preferred)
            return preferred.kernel.id;
    }
    catch { /* servers may not expose sessions */ } try {
        kernels = await this.runtimeJson(base, 'api/kernels') as unknown as Json[];
    }
    catch { /* create below */ } const live = kernels.find(k => k.id && k.execution_state !== 'dead'); return live?.id ?? (await this.runtimeJson(base, 'api/kernels', { method: 'POST', body: JSON.stringify({ name: 'python3' }) })).id; }
    async execCode(base: string, r: RuntimeExecRequest): Promise<RuntimeExecResult> {
        const start = Date.now(), kernel = await this.kernel(base), session = crypto.randomUUID(), execId = crypto.randomUUID();
        const u = this.runtimeUrl(base, `api/kernels/${encodeURIComponent(kernel)}/channels`);
        u.searchParams.set('session_id', session);
        const headers = new Headers({ Upgrade: 'websocket' });
        if (u.searchParams.get('token'))
            headers.set('Authorization', 'token ' + u.searchParams.get('token'));
        const xsrf = this.xsrf.get(base);
        if (xsrf) {
            headers.set('Cookie', `_xsrf=${xsrf}`);
            headers.set('X-XSRFToken', decodeURIComponent(xsrf));
        }
        const upgrade = await this.doFetch(u, { headers });
        const ws = (upgrade as unknown as {
            webSocket?: WebSocket;
        }).webSocket;
        if (!ws)
            throw new KaggleApiError(`Jupyter WebSocket upgrade failed (${upgrade.status})`, 502, 'SERVICE_UNAVAILABLE');
        ws.accept();
        const result: RuntimeExecResult = { status: 'ok', stdout: '', stderr: '', outputs: [], kernel_id: kernel, duration_ms: 0 };
        const msg = (type: string, id: string, content: Json) => JSON.stringify({ header: { msg_id: id, username: 'kaggle-pool-mcp', session, date: new Date().toISOString(), msg_type: type, version: '5.3' }, parent_header: {}, metadata: {}, content, buffers: [], channel: 'shell' });
        await new Promise<void>((resolve, reject) => {
            let settled = false, sent = false, reply = false, idle = false;
            const probes = new Set<string>();
            let interval: ReturnType<typeof setInterval> | undefined;
            const finish = (e?: Error) => { if (settled)
                return; settled = true; clearTimeout(timer); if (interval)
                clearInterval(interval); try {
                ws.close(1000, 'done');
            }
            catch { } e ? reject(e) : resolve(); };
            const timeout = Math.min(180000, Math.max(1000, (r.timeout_seconds ?? 60) * 1000));
            const timer = setTimeout(() => finish(new KaggleApiError(`Jupyter execution timed out after ${timeout / 1000}s`, 504, 'SERVICE_UNAVAILABLE')), timeout);
            const execute = () => { if (sent || settled)
                return; sent = true; if (interval)
                clearInterval(interval); ws.send(msg('execute_request', execId, { code: r.language === 'bash' ? wrapBashInPython(r.code) : r.code, silent: false, store_history: true, user_expressions: {}, allow_stdin: false, stop_on_error: true })); };
            const probe = () => { if (sent || settled)
                return; const id = crypto.randomUUID(); probes.add(id); try {
                ws.send(msg('kernel_info_request', id, {}));
            }
            catch (e) {
                finish(new KaggleApiError('Jupyter readiness probe failed', 502, 'SERVICE_UNAVAILABLE'));
            } };
            ws.addEventListener('error', () => finish(new KaggleApiError('Jupyter WebSocket error', 502, 'SERVICE_UNAVAILABLE')));
            ws.addEventListener('close', () => { if (!settled)
                finish(reply && idle ? undefined : new KaggleApiError('Jupyter channel closed before execute_reply and idle', 502, 'SERVICE_UNAVAILABLE')); });
            ws.addEventListener('message', ev => {
                let m: Json | null;
                try {
                    m = decodeJupyterWsMessage(ev.data);
                }
                catch {
                    return;
                }
                if (!m)
                    return;
                const t = m.header?.msg_type ?? m.msg_type, c = m.content ?? {}, parent = m.parent_header?.msg_id;
                if (t === 'status' && ['dead', 'restarting'].includes(c.execution_state)) {
                    finish(new KaggleApiError('Jupyter kernel stopped', 502, 'SERVICE_UNAVAILABLE'));
                    return;
                }
                if (!sent) {
                    if (t === 'kernel_info_reply' && probes.has(parent) || t === 'status' && c.execution_state === 'idle')
                        execute();
                    return;
                }
                if (parent !== execId)
                    return;
                if (t === 'stream') {
                    const name = c.name === 'stderr' ? 'stderr' : 'stdout';
                    const text = String(c.text ?? '');
                    result[name] += text;
                    result.outputs.push({ output_type: 'stream', name, text });
                }
                else if (t === 'execute_result' || t === 'display_data') {
                    const text = String(c.data?.['text/plain'] ?? '');
                    result.stdout += text + '\n';
                    result.outputs.push({ output_type: t, text });
                }
                else if (t === 'error') {
                    result.status = 'error';
                    result.stderr += `${c.ename}: ${c.evalue}\n`;
                    result.outputs.push({ output_type: 'error', ename: c.ename, evalue: c.evalue, traceback: c.traceback });
                }
                else if (t === 'execute_reply') {
                    reply = true;
                    if (c.status === 'error')
                        result.status = 'error';
                }
                else if (t === 'status' && c.execution_state === 'idle')
                    idle = true;
                if (reply && idle)
                    finish();
            });
            interval = setInterval(probe, 1000);
            probe();
        });
        result.duration_ms = Date.now() - start;
        return result;
    }
    private filePath(path: string): {
        contents: string | null;
        absolute: string;
    } { const p = path.startsWith('/') ? path : '/kaggle/working/' + path; if (/[\x00-\x1f\\]/.test(p) || p.split('/').some(x => x === '.' || x === '..'))
        throw new KaggleApiError('Invalid file path', 400); if (p === '/kaggle/working' || p.startsWith('/kaggle/working/'))
        return { contents: p.slice('/kaggle/working'.length).replace(/^\//, ''), absolute: p }; if (p === '/kaggle/input' || p.startsWith('/kaggle/input/') || p === '/tmp' || p.startsWith('/tmp/'))
        return { contents: null, absolute: p }; throw new KaggleApiError('Files must be within /kaggle/working, /kaggle/input or /tmp', 400); }
    private contents(path: string) { return 'api/contents/' + path.split('/').filter(Boolean).map(encodeURIComponent).join('/'); }
    private async pythonFile<T>(base: string, code: string): Promise<T> { const r = await this.execCode(base, { code: `import os, json, base64\n${code}`, language: 'python' }); if (r.status === 'error')
        throw new KaggleApiError(sanitizeErrorMessage(r.stderr), 422); const line = r.stdout.trim().split('\n').reverse().find(l => l.startsWith('__KAGGLE_FILE__')); if (!line)
        throw new KaggleApiError('Kernel file helper returned no result', 502); return JSON.parse(line.slice('__KAGGLE_FILE__'.length)) as T; }
    async listFiles(base: string, path: string): Promise<RuntimeFileEntry[]> { const p = this.filePath(path); if (p.contents !== null) {
        const r = await this.runtimeJson(base, this.contents(p.contents));
        const entries = Array.isArray(r.content) ? r.content : [r];
        return entries.map((e: Json) => ({ name: e.name, path: '/kaggle/working/' + e.path, type: e.type, size: e.size }));
    } return this.pythonFile(base, `_p=${JSON.stringify(p.absolute)}\nprint('__KAGGLE_FILE__'+json.dumps([{'name':e.name,'path':e.path,'type':'directory' if e.is_dir() else 'file','size':e.stat().st_size} for e in os.scandir(_p)]))`); }
    async readFile(base: string, path: string, format: 'text' | 'base64' = 'text'): Promise<RuntimeFileReadResult> { const p = this.filePath(path); if (p.contents !== null) {
        const r = await this.runtimeJson(base, this.contents(p.contents) + `?format=${format}`);
        return { path: p.absolute, content: r.content, format: r.format ?? format };
    } return this.pythonFile(base, `_p=${JSON.stringify(p.absolute)}\nwith open(_p,'rb') as f: _b=f.read()\nprint('__KAGGLE_FILE__'+json.dumps({'path':_p,'content':base64.b64encode(_b).decode() if ${format === 'base64' ? 'True' : 'False'} else _b.decode('utf-8'),'format':${JSON.stringify(format)}}))`); }
    async writeFile(base: string, r: RuntimeFileWriteRequest): Promise<{
        path: string;
        bytes: number;
    }> { const p = this.filePath(r.path); if (p.absolute.startsWith('/kaggle/input'))
        throw new KaggleApiError('/kaggle/input is read-only', 403); if (p.contents !== null) {
        const parts = p.contents.split('/').filter(Boolean);
        if (parts.length > 1) {
            let cur = '';
            for (const dir of parts.slice(0, -1)) {
                cur = cur ? `${cur}/${dir}` : dir;
                const check = await this.runtime(base, this.contents(cur) + '?content=0');
                if (check.status === 404)
                    await this.runtime(base, this.contents(cur), { method: 'PUT', body: JSON.stringify({ type: 'directory' }) });
            }
        }
        await this.runtimeJson(base, this.contents(p.contents), { method: 'PUT', body: JSON.stringify({ type: 'file', format: r.format ?? 'text', content: r.content }) });
        return { path: p.absolute, bytes: r.format === 'base64' ? atob(r.content).length : new TextEncoder().encode(r.content).length };
    } return this.pythonFile(base, `_p=${JSON.stringify(p.absolute)}\n_b=base64.b64decode(${JSON.stringify(r.format === 'base64' ? r.content : base64Utf8(r.content))})\nos.makedirs(os.path.dirname(_p),exist_ok=True)\nwith open(_p,'wb') as f: f.write(_b)\nprint('__KAGGLE_FILE__'+json.dumps({'path':_p,'bytes':len(_b)}))`); }
    async submitBatchKernel(a: ProviderAccountContext, r: BatchRequest): Promise<BatchResult> { const slug = this.slug(a, r), full = this.fullSlug(a, r), isNb = r.kernel_type === 'notebook' || r.code.trim().startsWith('{"nbformat"') || r.code.trim().startsWith('{') && r.code.includes('"cells"'); const code = r.language === 'bash' ? wrapBashInPython(r.code) : r.code; const raw = await this.api(a, 'kernels.KernelsApiService/SaveKernel', { slug: full, newTitle: slug, text: isNb && r.code.includes('"nbformat"') ? r.code : isNb ? notebook(code) : code, kernelExecutionType: 'SAVE_AND_RUN_ALL', language: 'python', kernelType: isNb ? 'notebook' : 'script', ...(r.machine_shape ? { machineShape: r.machine_shape } : {}), enableGpu: (r.hardware ?? r.hardware_type ?? 'cpu') !== 'cpu' && !(r.hardware ?? r.hardware_type)?.startsWith('tpu'), enableTpu: (r.hardware ?? r.hardware_type)?.startsWith('tpu') ?? false, enableInternet: r.enable_internet ?? true, sessionTimeoutSeconds: r.session_timeout_seconds ?? 43200, ...this.sources(r), isPrivate: true }); const p = raw.response ?? raw; return { kernel_ref: full, kernel_version: String(p.versionLabel ?? p.kernelVersion ?? p.versionNumber ?? '1'), kernel_session_id: p.kernelSessionId, status: p.status ?? 'running' }; }
    private ref(a: ProviderAccountContext, ref: string) { const [user, slug] = ref.includes('/') ? ref.split('/') : [a.kaggle_username, ref]; return { userName: user, kernelSlug: slug }; }
    async getKernelSessionStatus(a: ProviderAccountContext, ref: string, version?: string): Promise<BatchStatus> { const raw = await this.api(a, 'kernels.KernelsApiService/GetKernelSessionStatus', { ...this.ref(a, ref), ...(version ? { versionLabel: version } : {}) }); const p = raw.response ?? raw; return { status: String(p.status ?? p.kernelSessionStatus ?? 'unknown').toLowerCase(), failure_message: p.failureMessage ? sanitizeErrorMessage(p.failureMessage) : undefined, kernel_session_id: p.kernelSessionId }; }
    async listBatchOutputs(a: ProviderAccountContext, ref: string, version?: string, pageToken?: string): Promise<BatchOutputs> { const raw = await this.api(a, 'kernels.KernelsApiService/ListKernelSessionOutput', { ...this.ref(a, ref), pageSize: 100, ...(version ? { versionLabel: version } : {}), ...(pageToken ? { pageToken } : {}) }); const p = raw.response ?? raw; return { files: (p.files ?? p.outputFiles ?? []).map((f: Json) => ({ file_name: f.fileName ?? f.file_name ?? f.name, url: f.url ?? f.downloadUrl })), log: sanitizeErrorMessage(p.log ?? '', Infinity), next_page_token: p.nextPageToken }; }
    async getBatchLogs(a: ProviderAccountContext, ref: string, version?: string): Promise<{
        log: string;
    }> {
        const { userName, kernelSlug } = this.ref(a, ref);
        const u = new URL(`${KAGGLE_API_BASE}/kernels/logs/stream/${encodeURIComponent(userName)}/${encodeURIComponent(kernelSlug)}`);
        u.searchParams.set('waitForLogsUrlSeconds', '3');
        if (version)
            u.searchParams.set('versionLabel', version);
        try {
            const r = await this.doFetch(u, { headers: { Authorization: await this.auth(a), Accept: 'text/event-stream, */*' }, signal: AbortSignal.timeout(10000) });
            if (!r.ok)
                throw mapError(r.status, await r.text());
            if (!r.headers.get('Content-Type')?.includes('text/event-stream')) {
                const p = await r.json() as Json | Json[];
                return { log: sanitizeErrorMessage(Array.isArray(p) ? p.map(v => typeof v === 'string' ? v : v.data ?? v.text ?? v.message ?? JSON.stringify(v)).join('\n') : p.log ?? JSON.stringify(p)) };
            }
            const reader = r.body?.getReader();
            if (!reader)
                return { log: '' };
            let buffer = '', log = '', ended = false;
            const decoder = new TextDecoder();
            const deadline = Date.now() + 8000;
            try {
                while (!ended && Date.now() < deadline) {
                    const value = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Log window elapsed')), Math.max(1, deadline - Date.now())))]);
                    if (value.done)
                        break;
                    buffer += decoder.decode(value.value, { stream: true });
                    buffer = buffer.replace(/\r\n/g, '\n');
                    let pos: number;
                    while ((pos = buffer.indexOf('\n\n')) >= 0) {
                        const frame = buffer.slice(0, pos);
                        buffer = buffer.slice(pos + 2);
                        const text = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
                        if (text.includes('END_OF_LOG')) {
                            ended = true;
                            break;
                        }
                        if (text) {
                            try {
                                const p = JSON.parse(text);
                                log += String(p.data ?? p.text ?? p.message ?? p.log ?? text) + '\n';
                            }
                            catch {
                                log += text + '\n';
                            }
                        }
                    }
                }
            }
            catch { /* partial logs are valid on window timeout */ }
            finally {
                await reader.cancel().catch(() => { });
            }
            return { log: sanitizeErrorMessage(log, Infinity) };
        }
        catch {
            return { log: (await this.listBatchOutputs(a, ref, version)).log };
        }
    }
    async listUserKernels(a: ProviderAccountContext) {
        const raw = await this.api(a, 'kernels.KernelsApiService/ListKernels', { user: a.kaggle_username, group: 'PUBLIC_AND_USERS_PRIVATE', sortBy: 'DATE_RUN', pageSize: 20 });
        const list = (raw.kernels ?? raw.response?.kernels ?? []) as Json[];
        const cutoffMs = Date.now() - 13 * 3600 * 1000;
        const out: Array<{ kernel_ref: string; status: string; kernel_session_id?: string }> = [];
        let checked = 0;
        for (const k of list) {
            const ref = String(k.ref ?? `${a.kaggle_username}/${k.slug ?? k.kernelSlug}`);
            if (k.status) {
                out.push({ kernel_ref: ref, status: String(k.status).toLowerCase(), kernel_session_id: k.kernelSessionId });
                continue;
            }
            const lastRun = k.lastRunTime ? Date.parse(String(k.lastRunTime)) : NaN;
            if (!Number.isFinite(lastRun) || lastRun < cutoffMs || checked >= 5) {
                out.push({ kernel_ref: ref, status: 'complete', kernel_session_id: k.kernelSessionId });
                continue;
            }
            checked++;
            try {
                const st = await this.getKernelSessionStatus(a, ref);
                out.push({ kernel_ref: ref, status: st.status, kernel_session_id: st.kernel_session_id ?? k.kernelSessionId });
            }
            catch {
                out.push({ kernel_ref: ref, status: 'unknown', kernel_session_id: k.kernelSessionId });
            }
        }
        return out;
    }
}
