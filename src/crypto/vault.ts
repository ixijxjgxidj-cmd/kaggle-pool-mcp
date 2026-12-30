import type { StoredCredentials } from '../types.js';
export function toBase64(bytes: Uint8Array): string { let s = ''; for (const b of bytes)
    s += String.fromCharCode(b); return btoa(s); }
export const base64Utf8 = (s: string) => toBase64(new TextEncoder().encode(s));
function fromBase64(s: string) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
async function derive(master: string, salt: Uint8Array, context: string) {
    if (!master || master.length < 16)
        throw new Error('VAULT_MASTER_KEY must contain at least 16 characters');
    if (!context)
        throw new Error('Vault isolation context is required');
    const ikm = await crypto.subtle.importKey('raw', new TextEncoder().encode(master), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode(`kaggle-pool-mcp:vault:v2:${context}`) }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function encryptSecretObject<T>(payload: T, master: string, context: string): Promise<string> {
    const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await derive(master, salt, context);
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(context) }, key, new TextEncoder().encode(JSON.stringify(payload))));
    const all = new Uint8Array(28 + data.length);
    all.set(salt);
    all.set(iv, 16);
    all.set(data, 28);
    return 'v2:' + toBase64(all);
}
export async function decryptSecretObject<T>(payload: string, master: string, context: string): Promise<T> {
    if (!payload.startsWith('v2:'))
        throw new Error('Vault v2 ciphertext required');
    const all = fromBase64(payload.slice(3));
    if (all.length < 44)
        throw new Error('Corrupted vault payload');
    const key = await derive(master, all.slice(0, 16), context);
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(16, 28), additionalData: new TextEncoder().encode(context) }, key, all.slice(28));
    return JSON.parse(new TextDecoder().decode(data)) as T;
}
export const encryptCredentials = (c: StoredCredentials, key: string, id: string) => encryptSecretObject(c, key, `account:${id}`);
export const decryptCredentials = (s: string, key: string, id: string) => decryptSecretObject<StoredCredentials>(s, key, `account:${id}`);
export const getVaultKeyVersion = (s: string) => s.startsWith('v2:') ? 'v2-hkdf-isolated' : 'unknown';
export async function generatePkcePair() { const verifier = toBase64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))); return { verifier, challenge: toBase64(hash).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }; }
export function sanitizeErrorMessage(input: unknown, maxLength = 1000): string {
    const raw = input instanceof Error ? input.message : String(input ?? 'Unknown error');
    return raw.replace(/KG(?:AT|RT)_[A-Za-z0-9._-]+/g, '[REDACTED_KAGGLE_TOKEN]')
        .replace(/\/k\/([^/\s?#]+)\/[^/\s?#]+/g, '/k/$1/[REDACTED]')
        .replace(/Authorization\s*[:=]\s*(Bearer|Basic|token)\s+[^\s,;"']+/gi, 'Authorization: $1 [REDACTED]')
        .replace(/ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9._-]+/g, '[REDACTED]')
        .replace(/(["']?(?:refresh_token|access_token|api_token|api_key|key|password|client_secret|token)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s&,;}]+)/gi, '$1[REDACTED]').slice(0, maxLength);
}
export function timingSafeEqual(a: string, b: string): boolean { const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b); let diff = x.length ^ y.length; for (let i = 0; i < Math.max(x.length, y.length); i++)
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0); return diff === 0; }
/** Defense in depth: inspect raw spelling BEFORE URL normalization (which erases dot segments). */
export function validateKaggleJupyterUrl(raw: string, suffixes?: string): string {
    const fail = () => { throw new Error('INVALID_JUPYTER_URL: HTTPS public Kaggle Jupyter proxy URL required'); };
    if (typeof raw !== 'string' || /[\x00-\x20\x7f\\]/.test(raw) || /%(?:2f|5c|00|0a|0d)/i.test(raw))
        return fail();
    let decoded: string;
    try {
        decoded = decodeURIComponent(raw);
    }
    catch {
        return fail();
    }
    if (decoded.split(/[/?#]/).some(p => p === '.' || p === '..') || /%(?:2e|2f|5c|00|0a|0d)/i.test(decoded) || /@/.test(raw.split('/').slice(0, 3).join('/')))
        return fail();
    let u: URL;
    try {
        u = new URL(raw);
    }
    catch {
        return fail();
    }
    const h = u.hostname.toLowerCase();
    if (u.protocol !== 'https:' || (u.port && u.port !== '443') || u.username || u.password || u.hash || !h.includes('.') || h.endsWith('.') || /^[\d.]+$/.test(h) || h.includes(':') || h.includes('[') || h.split('.').some(x => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(x)))
        return fail();
    if (/(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|metadata|localdomain)$/.test(h))
        return fail();
    const allowed = (suffixes || 'jupyter-proxy.kaggle.net').split(',').map(s => s.trim().toLowerCase().replace(/^\*?\./, ''));
    if (!allowed.some(s => s && h.endsWith('.' + s) && h !== s))
        return fail();
    return u.toString().replace(/\/$/, '');
}
