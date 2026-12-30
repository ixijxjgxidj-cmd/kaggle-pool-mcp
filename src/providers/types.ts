import type { AuthProvider, BatchRequest, ClaimRequest, StoredCredentials } from '../types.js';
export type KaggleErrorCode = 'QUOTA_EXCEEDED' | 'CONCURRENCY_LIMIT' | 'SERVICE_UNAVAILABLE' | 'AUTH_FAILED' | 'NOT_FOUND' | 'API_ERROR';
export class KaggleApiError extends Error {
    constructor(message: string, public status: number, public code: KaggleErrorCode = 'API_ERROR') { super(message); }
}
export interface ProviderAccountContext {
    account_id: string;
    kaggle_username: string;
    auth_provider: AuthProvider;
    credentials: StoredCredentials;
}
export interface QuotaBucket {
    used_hours: number;
    reserved_hours: number;
    total_hours: number;
    remaining_hours: number;
    minimum_hours: number;
}
export interface RemoteQuota {
    gpu: QuotaBucket;
    tpu: QuotaBucket;
    quota_refresh_time: string | null;
}
export interface OperationResult {
    name?: string;
    done: boolean;
    error?: string;
    kernel_session_id?: string;
    jupyter_url?: string;
}
export interface BatchResult {
    kernel_ref: string;
    kernel_version?: string;
    kernel_session_id?: string;
    status?: string;
}
export interface RuntimeExecRequest {
    code: string;
    language?: 'python' | 'bash';
    timeout_seconds?: number;
}
export interface RuntimeExecOutput {
    output_type: string;
    name?: string;
    text?: string;
    ename?: string;
    evalue?: string;
    traceback?: string[];
}
export interface RuntimeExecResult {
    status: 'ok' | 'error';
    stdout: string;
    stderr: string;
    outputs: RuntimeExecOutput[];
    kernel_id: string;
    duration_ms: number;
}
export interface RuntimeFileEntry {
    name: string;
    path: string;
    type: string;
    size?: number;
}
export interface RuntimeFileWriteRequest {
    path: string;
    content: string;
    format?: 'text' | 'base64';
}
export interface RuntimeFileReadResult {
    path: string;
    content: string;
    format: string;
}
export interface BatchStatus {
    status: string;
    failure_message?: string;
    kernel_session_id?: string;
}
export interface BatchOutputs {
    files: Array<{
        file_name: string;
        url: string;
    }>;
    log: string;
    next_page_token?: string;
}
export interface KaggleProvider {
    readonly mode: 'real' | 'mock';
    getQuota(a: ProviderAccountContext): Promise<RemoteQuota>;
    createInteractiveSession(a: ProviderAccountContext, r: ClaimRequest): Promise<OperationResult>;
    pollOperation(a: ProviderAccountContext, name: string): Promise<OperationResult>;
    cancelSession(a: ProviderAccountContext, id: string): Promise<void>;
    probeJupyterStatus(url: string): Promise<'alive' | 'gone' | 'unknown'>;
    execCode(url: string, r: RuntimeExecRequest): Promise<RuntimeExecResult>;
    listFiles(url: string, path: string): Promise<RuntimeFileEntry[]>;
    readFile(url: string, path: string, format?: 'text' | 'base64'): Promise<RuntimeFileReadResult>;
    writeFile(url: string, r: RuntimeFileWriteRequest): Promise<{
        path: string;
        bytes: number;
    }>;
    submitBatchKernel(a: ProviderAccountContext, r: BatchRequest): Promise<BatchResult>;
    getKernelSessionStatus(a: ProviderAccountContext, ref: string, version?: string): Promise<BatchStatus>;
    getBatchLogs(a: ProviderAccountContext, ref: string, version?: string): Promise<{
        log: string;
    }>;
    listBatchOutputs(a: ProviderAccountContext, ref: string, version?: string, pageToken?: string): Promise<BatchOutputs>;
    listUserKernels(a: ProviderAccountContext): Promise<Array<{
        kernel_ref: string;
        status: string;
        kernel_session_id?: string;
    }>>;
}
export function isTerminalStatus(s: string) { return ['complete', 'completed', 'success', 'succeeded', 'error', 'failed', 'cancelled', 'canceled', 'cancel_acknowledged', 'stopped', 'terminated', 'new'].includes(s.toLowerCase().replace(/^kernel_session_status_/, '')); }
export function isRunningStatus(s: string) { return ['queued', 'running', 'starting', 'cancel_requested', 'cancelling'].includes(s.toLowerCase().replace(/^kernel_session_status_/, '')); }
