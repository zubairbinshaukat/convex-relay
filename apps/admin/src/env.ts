import type { Deps } from "./cloudflare.js";

export interface Env {
  DB: D1Database;
  RELAY_ROUTES: KVNamespace;
  /** var */
  CF_ACCOUNT_ID: string;
  /** var */
  RELAY_WORKER_NAME: string;
  /** var: hostname the admin is served on, no scheme. */
  ADMIN_HOST: string;
  /** secret */
  CF_API_TOKEN: string;
  /** secret, 32+ chars */
  SETUP_TOKEN: string;
  /** secret, 32+ chars */
  SESSION_SECRET: string;
}

export interface SessionInfo {
  idHash: string;
  adminId: string;
  username: string;
  expiresAt: string;
}

export type AppEnv = { Bindings: Env; Variables: { session: SessionInfo; deps: Deps } };
