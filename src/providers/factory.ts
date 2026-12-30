import type { Env } from '../types.js';
import { RealKaggleProvider } from './real.js';
import { MockKaggleProvider } from './mock.js';
export function createProvider(env: Env) { return env.KAGGLE_PROVIDER === 'mock' ? new MockKaggleProvider() : new RealKaggleProvider(undefined, env.ALLOWED_JUPYTER_HOST_SUFFIXES); }
