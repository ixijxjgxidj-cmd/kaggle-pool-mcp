import { timingSafeEqual } from '../crypto/vault.js';
import type { Env } from '../types.js';
export type AuthRole = 'admin' | 'mcp' | 'none';
export function resolveAuthRole(r: Request, e: Env): AuthRole { const token = (r.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') || r.headers.get('X-API-Key') || r.headers.get('X-Admin-Token') || '').trim(); if (!token)
    return 'none'; if (e.ADMIN_TOKEN && timingSafeEqual(token, e.ADMIN_TOKEN))
    return 'admin'; if (e.MCP_API_KEY && timingSafeEqual(token, e.MCP_API_KEY))
    return 'mcp'; return 'none'; }
