import fs from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { Miniflare } from 'miniflare';
import { createApp } from '../../src/index.js';
import { MockKaggleProvider } from '../../src/providers/mock.js';
import type { Env, Tier } from '../../src/types.js';
export async function createHarness(opts: {
    oauthFetch?: typeof fetch;
    env?: Partial<Env>;
} = {}) {
    // Fixed safe localhost port avoids Windows assigning a Fetch-blocked ephemeral port (e.g. 10080).
    const mf = new Miniflare({ modules: true, host: '127.0.0.1', port: 18789, script: 'export default {fetch(){return new Response("ok")}}', d1Databases: { DB: 'kaggle-test' } });
    const db = await mf.getD1Database('DB') as unknown as D1Database;
    const sql = fs.readFileSync(new NodeURL('../../migrations/0001_initial_schema.sql', import.meta.url), 'utf8');
    for (const stmt of sql.split(';').map(s => s.trim()).filter(Boolean))
        await db.prepare(stmt).run();
    const env: Env = { DB: db, MCP_API_KEY: 'test-mcp-key', ADMIN_TOKEN: 'test-admin-token', VAULT_MASTER_KEY: 'test-vault-master-key-32-characters', KAGGLE_PROVIDER: 'mock', LRO_POLL_TIMEOUT_MS: '0', LRO_POLL_INTERVAL_MS: '1', KAGGLE_OAUTH_CLIENT_ID: 'test-client', PUBLIC_BASE_URL: 'https://pool.example.com', ...opts.env };
    const clock = { now: new Date('2026-12-28T12:00:00.000Z'), advance(min: number) { this.now = new Date(this.now.getTime() + min * 60000); } };
    const mock = new MockKaggleProvider();
    const app = createApp(env, { provider: mock, nowFn: () => clock.now, oauthFetch: opts.oauthFetch });
    const s = app.scheduler;
    async function add(id: string, tier: Tier = 'verified', patch: Record<string, unknown> = {}) { const account = await s.accounts.upsert({ account_id: id, kaggle_username: id, tier, label: id, auth_provider: 'kaggle_api_token', credentials: { api_token: 'KGAT_secret-' + id }, ...patch }); return account; }
    async function api(path: string, body?: unknown, role: 'admin' | 'mcp' | 'none' = 'mcp', method?: string) { const key = role === 'admin' ? env.ADMIN_TOKEN : role === 'mcp' ? env.MCP_API_KEY : ''; return app.fetch(new Request('https://pool.example.com' + path, { method: method ?? (body === undefined ? 'GET' : 'POST'), headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })); }
    async function request(path: string, body?: unknown, role: 'admin' | 'mcp' | 'none' = 'mcp', method?: string) { const response = await api(path, body, role, method); return { status: response.status, body: await response.json() as any }; }
    return { mf, db, env, mock, app, s, clock, add, api, request, dispose: () => mf.dispose() };
}
export type Harness = Awaited<ReturnType<typeof createHarness>>;
