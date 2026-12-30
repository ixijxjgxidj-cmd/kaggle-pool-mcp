import { encryptSecretObject, decryptSecretObject, generatePkcePair, timingSafeEqual, sanitizeErrorMessage } from '../crypto/vault.js';
import { newId } from '../types.js';
import { HttpError, requireString } from '../core/guards.js';
import { AccountService } from '../core/accounts.js';
import { KAGGLE_USER_AGENT } from '../providers/real.js';
interface Session {
    session_id: string;
    state: string;
    encrypted_verifier: string;
    encrypted_code: string | null;
    account_details_json: string;
    flow: string;
    redirect_uri: string;
    expires_at: string;
    consumed_at: string | null;
    created_at: string;
}
export const KAGGLE_OAUTH_AUTHORIZE_URL_DEFAULT = 'https://www.kaggle.com/api/v1/oauth2/authorize';
export const KAGGLE_OAUTH_CODE_REDIRECT_DEFAULT = 'https://www.kaggle.com/account/api/oauth/token';
export const KAGGLE_OAUTH_EXCHANGE_RPC_URL = 'https://api.kaggle.com/v1/security.OAuthService/ExchangeOAuthToken';
export const KAGGLE_OAUTH_DEFAULT_CLIENT_ID = 'kagglesdk';
export const KAGGLE_OAUTH_DEFAULT_SCOPE = 'resources.admin:*';
export class KaggleOAuthService {
    constructor(readonly accounts: AccountService, readonly oauthFetch: typeof fetch = (input, init) => fetch(input, init)) { }
    async start(input: Record<string, any>) {
        const env = this.accounts.env;
        const flow = input.flow ?? input.mode ?? 'web_callback';
        if (!['web_callback', 'oauth_code'].includes(flow))
            throw new HttpError(400, 'Invalid OAuth flow');
        const clientId = env.KAGGLE_OAUTH_CLIENT_ID || (flow === 'oauth_code' ? KAGGLE_OAUTH_DEFAULT_CLIENT_ID : '');
        if (!clientId)
            throw new HttpError(503, 'Configure registered KAGGLE_OAUTH_CLIENT_ID before web_callback OAuth (or use oauth_code flow)', 'OAUTH_NOT_CONFIGURED');
        const pkce = await generatePkcePair(), id = newId('oauth'), state = newId('state'), base = env.PUBLIC_BASE_URL ?? 'http://localhost:8788';
        const redirect = flow === 'web_callback' ? `${base.replace(/\/$/, '')}/api/oauth/kaggle/callback` : input.redirect_uri ?? KAGGLE_OAUTH_CODE_REDIRECT_DEFAULT;
        const now = this.accounts.nowFn(), expiresAt = new Date(now.getTime() + 900000).toISOString();
        const details = { kaggle_username: typeof input.kaggle_username === 'string' ? input.kaggle_username.trim() : '', email: input.email ?? '', label: input.label ?? input.kaggle_username ?? '', tier: input.tier ?? 'verified', client_id: clientId };
        await this.accounts.store.insert('oauth_sessions', { session_id: id, state, encrypted_verifier: await encryptSecretObject(pkce.verifier, env.VAULT_MASTER_KEY, `oauth:${id}`), encrypted_code: null, account_details_json: JSON.stringify(details), flow, redirect_uri: redirect, expires_at: expiresAt, consumed_at: null, created_at: now.toISOString() });
        const u = new URL(env.KAGGLE_OAUTH_AUTHORIZE_URL ?? KAGGLE_OAUTH_AUTHORIZE_URL_DEFAULT);
        u.search = new URLSearchParams({ response_type: 'code', response_mode: 'query', scope: KAGGLE_OAUTH_DEFAULT_SCOPE, client_id: clientId, redirect_uri: redirect, state, code_challenge: pkce.challenge, code_challenge_method: 'S256' }).toString();
        return { session_id: id, state, authorization_url: u.toString(), authorize_url: u.toString(), expires_at: expiresAt, flow };
    }
    private async session(id: string) { const s = await this.accounts.store.first<Session>('SELECT * FROM oauth_sessions WHERE session_id=?', id); if (!s)
        throw new HttpError(404, 'OAuth session not found'); if (s.consumed_at)
        throw new HttpError(409, 'OAuth session already used'); if (s.expires_at <= this.accounts.nowFn().toISOString())
        throw new HttpError(410, 'OAuth session expired'); return s; }
    async callback(state: string, code: string) { const record = await this.accounts.store.first<Session>('SELECT * FROM oauth_sessions WHERE state=?', state); if (!record || !timingSafeEqual(record.state, state))
        throw new HttpError(400, 'Invalid OAuth state'); const s = await this.session(record.session_id); if (s.flow !== 'web_callback')
        throw new HttpError(400, 'OAuth flow requires manual completion'); requireString(code, 'code'); const encrypted = await encryptSecretObject(code, this.accounts.env.VAULT_MASTER_KEY, `oauth-code:${s.session_id}`); const result = await this.accounts.store.run('UPDATE oauth_sessions SET encrypted_code=? WHERE session_id=? AND encrypted_code IS NULL AND consumed_at IS NULL AND expires_at>?', encrypted, s.session_id, this.accounts.nowFn().toISOString()); if (!result.meta.changes)
        throw new HttpError(409, 'OAuth callback already received'); return { session_id: s.session_id, ready: true }; }
    async complete(input: Record<string, any>) {
        const s = await this.session(requireString(input.session_id, 'session_id'));
        if (input.state && !timingSafeEqual(input.state, s.state))
            throw new HttpError(400, 'OAuth state mismatch');
        const code = s.flow === 'web_callback' ? s.encrypted_code ? await decryptSecretObject<string>(s.encrypted_code, this.accounts.env.VAULT_MASTER_KEY, `oauth-code:${s.session_id}`) : undefined : input.code ?? input.oauth_code;
        if (!code)
            throw new HttpError(409, 'OAuth code not yet received');
        const now = this.accounts.nowFn().toISOString();
        const marked = await this.accounts.store.run('UPDATE oauth_sessions SET consumed_at=? WHERE session_id=? AND consumed_at IS NULL AND expires_at>?', now, s.session_id, now);
        if (!marked.meta.changes)
            throw new HttpError(409, 'OAuth session already used');
        const env = this.accounts.env, verifier = await decryptSecretObject<string>(s.encrypted_verifier, env.VAULT_MASTER_KEY, `oauth:${s.session_id}`);
        const details = JSON.parse(s.account_details_json) as Record<string, string>;
        const clientId = details.client_id || env.KAGGLE_OAUTH_CLIENT_ID || KAGGLE_OAUTH_DEFAULT_CLIENT_ID;
        let response: Response;
        if (env.KAGGLE_OAUTH_TOKEN_URL) {
            const body = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: s.redirect_uri, code_verifier: verifier });
            if (env.KAGGLE_OAUTH_CLIENT_SECRET)
                body.set('client_secret', env.KAGGLE_OAUTH_CLIENT_SECRET);
            response = await this.oauthFetch(env.KAGGLE_OAUTH_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': KAGGLE_USER_AGENT }, body: body.toString(), redirect: 'manual', signal: AbortSignal.timeout(30000) });
        }
        else {
            const rpcPayload: Record<string, string> = { grantType: 'authorization_code', code, codeVerifier: verifier, clientId, redirectUri: s.redirect_uri };
            if (env.KAGGLE_OAUTH_CLIENT_SECRET)
                rpcPayload.clientSecret = env.KAGGLE_OAUTH_CLIENT_SECRET;
            response = await this.oauthFetch(KAGGLE_OAUTH_EXCHANGE_RPC_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': KAGGLE_USER_AGENT }, body: JSON.stringify(rpcPayload), redirect: 'manual', signal: AbortSignal.timeout(30000) });
        }
        if (!response.ok)
            throw new HttpError(400, 'OAuth exchange failed: ' + sanitizeErrorMessage(await response.text()), 'OAUTH_EXCHANGE_FAILED');
        const p = await response.json() as Record<string, string>;
        const refresh = p.refresh_token ?? p.refreshToken;
        if (!refresh?.startsWith('KGRT_'))
            throw new HttpError(400, 'OAuth response missing Kaggle refresh token');
        const username = details.kaggle_username || p.username || '';
        const label = details.label || username || 'kaggle-oauth';
        return { account: await this.accounts.upsert({ kaggle_username: username, email: details.email, label, tier: details.tier, auth_provider: 'kaggle_oauth', credentials: { refresh_token: refresh } }) };
    }
}
