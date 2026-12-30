import type { Env } from './types.js';
import { PoolStore } from './db/store.js';
import { Scheduler } from './core/scheduler.js';
import { ApiRouter, json } from './api/routes.js';
import { Reconciler } from './core/reconciler.js';
import { createProvider } from './providers/factory.js';
import { MockKaggleProvider } from './providers/mock.js';
import type { KaggleProvider } from './providers/types.js';
import { sanitizeErrorMessage } from './crypto/vault.js';
export function createApp(env: Env, options: {
    provider?: KaggleProvider;
    nowFn?: () => Date;
    oauthFetch?: typeof fetch;
} = {}) { const store = new PoolStore(env.DB), provider = options.provider ?? createProvider(env); const scheduler = new Scheduler(store, env, provider, options.nowFn); const router = new ApiRouter(scheduler, options.oauthFetch); return { scheduler, router, fetch: (request: Request) => router.fetch(request), reconcile: () => new Reconciler(scheduler).run({ refresh_quota: true, discover_orphans: true }) }; }
export async function seedDemo(s: Scheduler) { if (s.provider.mode !== 'mock' || s.env.ENABLE_DEMO_SEED !== 'true')
    return; const accounts = await s.store.listAccounts(); if (accounts.length)
    return; const add = (name: string, tier: string) => s.accounts.upsert({ kaggle_username: name, label: name === 'demo-basic' ? 'Basic · CPU pool' : name === 'demo-verified-1' ? 'Verified · Research' : 'Verified · Batch', tier, auth_provider: 'kaggle_api_token', credentials: { api_token: 'KGAT_DEMO_ONLY_NOT_A_REAL_TOKEN' } }); const basic = await add('demo-basic', 'basic'), one = await add('demo-verified-1', 'verified'), two = await add('demo-verified-2', 'verified'); await s.claim({ agent: 'demo-research', task_title: 'Interactive GPU exploration', hardware: 't4x2', account_id: one.account_id }); await s.submitBatch({ agent: 'demo-batch', task_title: 'Weekly model evaluation', hardware: 'cpu', account_id: two.account_id, code: 'print("Batch evaluation complete")' }); await s.store.update('kaggle_accounts', 'account_id', two.account_id, { external_quota_alert: 1, gpu_reserved_hours: 2, gpu_remaining_hours: 28 }); const mock = s.provider as MockKaggleProvider; const a = (await s.store.getAccountById(two.account_id))!; const q = await mock.getQuota(await s.accounts.context(a)); q.gpu.reserved_hours = 2; q.gpu.remaining_hours = 28; mock.quotas.set(two.account_id, q); await s.drives.upsertDrive({ name: 'datasets', label: 'Shared datasets', remote_type: 'drive', rclone_config: { type: 'drive', token: '{"access_token":"DEMO_ONLY"}' }, access_mode: 'ro', purpose: 'dataset', account_id: basic.account_id, notes: 'Read-only dataset library' }); await s.drives.upsertDrive({ name: 'archive', label: 'Experiment archive', remote_type: 'drive', rclone_config: { type: 'drive', token: '{"access_token":"DEMO_ONLY"}' }, access_mode: 'rw', purpose: 'archive', account_id: one.account_id, notes: 'Write experiment artifacts here before release' }); }
const apps = new WeakMap<object, ReturnType<typeof createApp>>();
const seeds = new WeakMap<object, Promise<void>>();
function appFor(env: Env) { let app = apps.get(env.DB); if (!app) {
    app = createApp(env);
    apps.set(env.DB, app);
} return app; }
export default { async fetch(request: Request, env: Env): Promise<Response> { try {
        const app = appFor(env);
        if (env.ENABLE_DEMO_SEED === 'true' && app.scheduler.provider.mode === 'mock') {
            let seed = seeds.get(env.DB);
            if (!seed) {
                seed = seedDemo(app.scheduler);
                seeds.set(env.DB, seed);
            }
            await seed;
        }
        return app.fetch(request);
    }
    catch (e) {
        return json({ error: sanitizeErrorMessage(e) }, 500);
    } }, async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) { const app = appFor(env); ctx.waitUntil(app.reconcile()); } } satisfies ExportedHandler<Env>;
