import type { DriveOperation, DriveAccessMode, StoredRcloneConfig } from '../types.js';
import { HttpError, shQuote } from './guards.js';
export function sanitizeRemoteName(s: string) { if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(s))
    throw new HttpError(400, 'Invalid Rclone remote name'); return s; }
export function sanitizeSubpath(s?: string | null) { if (!s)
    return ''; if (/[\x00-\x1f\\]/.test(s) || s.split('/').some(p => p === '.' || p === '..'))
    throw new HttpError(400, 'Invalid target path'); return s.replace(/^\/+|\/+$/g, ''); }
export function normalizeDriveOperation(s: string): DriveOperation { if (!['read', 'write', 'mount_ro', 'mount_rw', 'backup_archive', 'transit_download', 'transit_upload'].includes(s))
    throw new HttpError(400, 'Invalid drive operation'); return s as DriveOperation; }
export function requiredModeForOperation(s: DriveOperation): DriveAccessMode { return ['read', 'mount_ro', 'transit_download'].includes(s) ? 'ro' : 'rw'; }
export function resolveRemotePath(name: string, base?: string | null, target?: string | null) { return `${sanitizeRemoteName(name)}:${[sanitizeSubpath(base), sanitizeSubpath(target)].filter(Boolean).join('/')}`; }
export function describeConfigKeys(c: Record<string, string>) { return Object.keys(c).map(k => /token|secret|key|pass/i.test(k) ? k + ' (encrypted)' : k); }
export function parseRcloneIni(raw: string) { let current: {
    name: string;
    remote_type: string;
    config: Record<string, string>;
} | undefined; const result: Array<NonNullable<typeof current>> = []; for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#') || s.startsWith(';'))
        continue;
    const match = s.match(/^\[([^\]]+)\]$/);
    if (match) {
        current = { name: sanitizeRemoteName(match[1]), remote_type: '', config: {} };
        result.push(current);
    }
    else {
        if (!current || !s.includes('='))
            throw new HttpError(400, 'Malformed Rclone INI');
        const index = s.indexOf('=');
        const k = s.slice(0, index).trim();
        if (!/^[a-zA-Z0-9_]+$/.test(k))
            throw new HttpError(400, 'Invalid Rclone config key');
        current.config[k] = s.slice(index + 1).trim();
    }
} if (!result.length || result.some(r => !r.config.type))
    throw new HttpError(400, 'Every Rclone remote must have a type'); for (const r of result)
    r.remote_type = r.config.type; return result; }
export function renderRcloneIniForGrant(name: string, c: StoredRcloneConfig, _mode: DriveAccessMode) { const lines = [`[${sanitizeRemoteName(name)}]`]; for (const [key, v] of Object.entries({ ...c.config, type: c.remote_type })) {
    if (!/^[a-zA-Z0-9_]+$/.test(key) || /[\r\n\0]/.test(v))
        throw new HttpError(400, 'Invalid Rclone configuration');
    lines.push(`${key} = ${v}`);
} return lines.join('\n') + '\n'; }
export function transferCommand(conf: string, remote: string, local: string, operation: DriveOperation) { if (/[\x00-\x1f]/.test(local) || !local.startsWith('/') || local.split('/').some(s => s === '.' || s === '..') || local === '/' || local === '/kaggle')
    throw new HttpError(400, 'local_path must be a safe absolute directory'); const read = requiredModeForOperation(operation) === 'ro'; return `rclone --config ${shQuote(conf)} copy ${shQuote(read ? remote : local)} ${shQuote(read ? local : remote)} --transfers 8 --checkers 16`; }
