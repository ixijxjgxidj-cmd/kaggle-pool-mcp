import { base64Utf8 } from '../crypto/vault.js';
import type { BatchRequest, ClaimRequest } from '../types.js';
import { KaggleApiError, type KaggleProvider, type ProviderAccountContext, type RemoteQuota, type OperationResult, type BatchResult, type BatchStatus, type RuntimeExecRequest, type RuntimeExecResult, type RuntimeFileEntry, type RuntimeFileReadResult, type RuntimeFileWriteRequest } from './types.js';
export type MockFault = 'http_400' | 'http_429' | 'http_503' | 'auth_401' | 'lro_pending' | 'cancel_fails';
interface Session {
    id: string;
    account_id: string;
    url: string;
    alive: boolean;
    pending: boolean;
    files: Map<string, {
        content: string;
        format: 'text' | 'base64';
    }>;
}
interface Batch {
    account_id: string;
    ref: string;
    id: string;
    version: string;
    status: string;
    polls: number;
    log: string;
}
export class MockKaggleProvider implements KaggleProvider {
    readonly mode = 'mock' as const;
    readonly faults = new Map<string, MockFault[]>();
    readonly quotas = new Map<string, RemoteQuota>();
    readonly sessions = new Map<string, Session>();
    readonly batches = new Map<string, Batch>();
    private count = 0;
    injectFault(id: string, ...faults: MockFault[]) { this.faults.set(id, [...(this.faults.get(id) ?? []), ...faults]); }
    private fault(id: string, action = 'create'): MockFault | undefined { const list = this.faults.get(id); if (!list?.length)
        return; const f = list[0]; if (f === 'cancel_fails' && action !== 'cancel' || f === 'lro_pending' && action !== 'create')
        return; list.shift(); if (f === 'http_400')
        throw new KaggleApiError('Concurrent kernel sessions limit', 400, 'CONCURRENCY_LIMIT'); if (f === 'http_429')
        throw new KaggleApiError('Accelerator quota exceeded', 429, 'QUOTA_EXCEEDED'); if (f === 'http_503')
        throw new KaggleApiError('Temporarily unavailable', 503, 'SERVICE_UNAVAILABLE'); if (f === 'auth_401')
        throw new KaggleApiError('Invalid KGAT_mock-secret', 401, 'AUTH_FAILED'); if (f === 'cancel_fails')
        throw new KaggleApiError('Cancellation unavailable', 503, 'SERVICE_UNAVAILABLE'); return f; }
    async getQuota(a: ProviderAccountContext): Promise<RemoteQuota> { this.fault(a.account_id, 'quota'); let q = this.quotas.get(a.account_id); if (!q) {
        const total = a.kaggle_username.includes('basic') ? 0 : 30;
        const bucket = (hours: number) => ({ used_hours: 0, reserved_hours: 0, total_hours: hours, remaining_hours: hours, minimum_hours: 0 });
        q = { gpu: bucket(total), tpu: bucket(total ? 20 : 0), quota_refresh_time: '2027-01-01T00:00:00.000Z' };
        this.quotas.set(a.account_id, q);
    } return structuredClone(q); }
    async createInteractiveSession(a: ProviderAccountContext, r: ClaimRequest): Promise<OperationResult> { const f = this.fault(a.account_id); const id = `mock_session_${++this.count}`, url = `https://mock.jupyter-proxy.kaggle.net/k/${id}/mock-private-${this.count}`; this.sessions.set(id, { id, account_id: a.account_id, url, alive: true, pending: f === 'lro_pending', files: new Map([['/kaggle/input/demo/data.csv', { content: 'x,y\n1,2\n', format: 'text' }]]) }); return { name: `operations/${id}`, done: f !== 'lro_pending', kernel_session_id: id, ...(f === 'lro_pending' ? {} : { jupyter_url: url }) }; }
    async pollOperation(_a: ProviderAccountContext, name: string) { const s = this.sessions.get(name.split('/').pop()!); if (!s)
        throw new KaggleApiError('Operation not found', 404, 'NOT_FOUND'); s.pending = false; return { name, done: true, kernel_session_id: s.id, jupyter_url: s.url }; }
    async cancelSession(a: ProviderAccountContext, id: string) { this.fault(a.account_id, 'cancel'); const s = this.sessions.get(id); if (s)
        s.alive = false; for (const b of this.batches.values())
        if (b.id === id)
            b.status = 'cancelled'; }
    async probeJupyterStatus(url: string): Promise<'alive' | 'gone' | 'unknown'> { const s = [...this.sessions.values()].find(s => s.url === url); return s ? (s.alive ? 'alive' : 'gone') : 'alive'; }
    private session(url: string): Session { let s = [...this.sessions.values()].find(s => s.url === url); if (!s) {
        s = { id: `attached_${++this.count}`, account_id: 'external', url, alive: true, pending: false, files: new Map() };
        this.sessions.set(s.id, s);
    } if (!s.alive)
        throw new KaggleApiError('Runtime gone', 410, 'NOT_FOUND'); return s; }
    async execCode(url: string, r: RuntimeExecRequest): Promise<RuntimeExecResult> { const s = this.session(url); let stdout = '', stderr = '', status: 'ok' | 'error' = 'ok'; if (r.code.includes('raise ') || r.code.includes('exit 1')) {
        status = 'error';
        stderr = 'RuntimeError: mock execution failed\n';
    }
    else if (r.code.includes('kaggle_pool_rclone_'))
        stdout = 'Rclone copy completed\n';
    else if (r.language === 'bash') {
        stdout = [...r.code.matchAll(/(?:echo|printf)\s+['"]?([^\n'";&]+)/g)].map(m => m[1] + '\n').join('');
    }
    else {
        stdout = [...r.code.matchAll(/print\((['"])(.*?)\1\)/g)].map(m => m[2] + '\n').join('');
        if (!stdout) {
            const match = r.code.match(/print\((\d+)\s*\+\s*(\d+)\)/);
            if (match)
                stdout = String(Number(match[1]) + Number(match[2])) + '\n';
        }
    } return { status, stdout, stderr, outputs: stdout ? [{ output_type: 'stream', name: 'stdout', text: stdout }] : [], kernel_id: s.id, duration_ms: 1 }; }
    private path(p: string) { return p.startsWith('/') ? p : '/kaggle/working/' + p; }
    async listFiles(url: string, path: string): Promise<RuntimeFileEntry[]> { const s = this.session(url), p = this.path(path).replace(/\/$/, ''); return [...s.files.entries()].filter(([k]) => k.startsWith(p + '/')).map(([k, v]) => ({ name: k.split('/').pop()!, path: k, type: 'file', size: v.content.length })); }
    async readFile(url: string, path: string, format: 'text' | 'base64' = 'text'): Promise<RuntimeFileReadResult> { const p = this.path(path), f = this.session(url).files.get(p); if (!f)
        throw new KaggleApiError('File not found', 404, 'NOT_FOUND'); return { path: p, content: f.format === format ? f.content : format === 'base64' ? base64Utf8(f.content) : new TextDecoder().decode(Uint8Array.from(atob(f.content), c => c.charCodeAt(0))), format }; }
    async writeFile(url: string, r: RuntimeFileWriteRequest) { const path = this.path(r.path); if (path.startsWith('/kaggle/input'))
        throw new KaggleApiError('Input is read-only', 403); this.session(url).files.set(path, { content: r.content, format: r.format ?? 'text' }); return { path, bytes: r.format === 'base64' ? atob(r.content).length : new TextEncoder().encode(r.content).length }; }
    async submitBatchKernel(a: ProviderAccountContext, r: BatchRequest): Promise<BatchResult> { this.fault(a.account_id); const ref = `${a.kaggle_username}/${r.kernel_slug ?? 'batch-' + ++this.count}`, id = 'batch_session_' + ++this.count, version = String(this.count); this.batches.set(`${ref}:${version}`, { account_id: a.account_id, ref, id, version, status: 'running', polls: 0, log: 'Starting batch\n' + r.code + '\nCompleted\n' }); return { kernel_ref: ref, kernel_version: version, kernel_session_id: id, status: 'running' }; }
    private batch(ref: string, v?: string) { const b = v ? this.batches.get(`${ref}:${v}`) : [...this.batches.values()].find(b => b.ref === ref); if (!b)
        throw new KaggleApiError('Batch not found', 404, 'NOT_FOUND'); return b; }
    async getKernelSessionStatus(_a: ProviderAccountContext, ref: string, v?: string): Promise<BatchStatus> { const b = this.batch(ref, v); if (b.status === 'running' && ++b.polls >= 3)
        b.status = 'complete'; return { status: b.status, kernel_session_id: b.id }; }
    async getBatchLogs(_a: ProviderAccountContext, ref: string, v?: string) { return { log: this.batch(ref, v).log }; }
    async listBatchOutputs(_a: ProviderAccountContext, ref: string, v?: string) { const b = this.batch(ref, v); return { files: [{ file_name: 'result.json', url: `https://api.kaggle.com/mock-output/${b.id}/result.json` }], log: b.log }; }
    async listUserKernels(a: ProviderAccountContext) { return [...this.batches.values()].filter(b => b.account_id === a.account_id).map(b => ({ kernel_ref: b.ref, status: b.status, kernel_session_id: b.id })); }
}
