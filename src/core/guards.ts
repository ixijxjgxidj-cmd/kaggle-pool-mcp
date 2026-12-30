import type { KaggleInstanceRow } from '../types.js';
export class HttpError extends Error {
    constructor(public status: number, message: string, public code = 'INVALID_INPUT', public details?: unknown) { super(message); }
}
export function assertInstanceOwnership(i: KaggleInstanceRow, agent: string, admin = false) { if (!agent?.trim())
    throw new HttpError(400, 'agent is required', 'MISSING_AGENT'); if (!admin && (!i.owner_agent || i.owner_agent !== agent))
    throw new HttpError(403, 'Instance belongs to another agent; admin adoption required', 'OWNERSHIP_MISMATCH'); }
export function requireString(v: unknown, name: string): string { if (typeof v !== 'string' || !v.trim())
    throw new HttpError(400, `${name} is required`); return v.trim(); }
export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
