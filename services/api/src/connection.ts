import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { AdobeError, SignInRejected, refreshTokens, type FetchFn } from './adobe.js';
import type { LightroomConnection } from './types.js';

/** Where the one user's Lightroom tokens live. Backed by Secrets Manager in production. */
export interface ConnectionStore {
  load(): Promise<LightroomConnection | null>;
  save(conn: LightroomConnection): Promise<void>;
  clear(): Promise<void>;
}

export function createSecretsConnectionStore(secretId: string, client = new SecretsManagerClient({})): ConnectionStore {
  return {
    async load() {
      const res = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      if (!res.SecretString) return null;
      const parsed = JSON.parse(res.SecretString) as Partial<LightroomConnection>;
      return parsed.refreshToken ? (parsed as LightroomConnection) : null;
    },
    async save(conn) {
      await client.send(new PutSecretValueCommand({ SecretId: secretId, SecretString: JSON.stringify(conn) }));
    },
    async clear() {
      await client.send(new PutSecretValueCommand({ SecretId: secretId, SecretString: '{}' }));
    },
  };
}

export function createMemoryConnectionStore(initial: LightroomConnection | null = null): ConnectionStore {
  let value = initial;
  return {
    load: async () => value,
    save: async (c) => {
      value = c;
    },
    clear: async () => {
      value = null;
    },
  };
}

const REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** Adobe refused the sign-in itself; only signing in again fixes it. (A 400 counts only from the token endpoint.) */
export const isAuthFailure = (err: unknown): boolean =>
  err instanceof SignInRejected || (err instanceof AdobeError && (err.status === 401 || err.status === 403));

/** Remember that Adobe refused this sign-in, unless it was replaced (reconnected or refreshed) meanwhile. */
export async function flagAuthFailure(store: ConnectionStore, conn: LightroomConnection, message: string): Promise<void> {
  const latest = await store.load();
  if (!latest || latest.refreshToken !== conn.refreshToken || latest.authError) return;
  await store.save({ ...latest, authError: { message, at: new Date().toISOString() } });
}

const usable = (conn: LightroomConnection, now: number): conn is LightroomConnection & { accessToken: string } =>
  !conn.authError && !!conn.accessToken && !!conn.expiresAt && Date.parse(conn.expiresAt) - now > REFRESH_MARGIN_MS;

type Access = { accessToken: string; conn: LightroomConnection };

/** Exchange the refresh token now and persist the (possibly rotated) result; a refusal is recorded on the connection. */
export async function renewTokens(
  store: ConnectionStore,
  conn: LightroomConnection,
  fetchFn: FetchFn,
  clientId: string,
  now: () => number = Date.now,
): Promise<Access> {
  try {
    const t = await refreshTokens(fetchFn, clientId, conn.refreshToken);
    const next: LightroomConnection = { ...conn, accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
    delete next.authError;
    await store.save(next);
    return { accessToken: t.accessToken, conn: next };
  } catch (err) {
    if (!isAuthFailure(err)) throw err;
    // Two uploads run at once: the other one may have just used up this refresh token and stored its successor.
    const latest = await store.load();
    if (latest && latest.refreshToken !== conn.refreshToken && usable(latest, now())) return { accessToken: latest.accessToken, conn: latest };
    await flagAuthFailure(store, conn, (err as Error).message);
    throw err;
  }
}

/**
 * Return a usable access token, refreshing (and persisting the rotated refresh
 * token) when the cached one is missing, refused, or within 5 minutes of expiry.
 */
export async function ensureAccessToken(
  store: ConnectionStore,
  conn: LightroomConnection,
  fetchFn: FetchFn,
  clientId: string,
  now: () => number = Date.now,
): Promise<Access> {
  if (usable(conn, now())) return { accessToken: conn.accessToken, conn };
  return renewTokens(store, conn, fetchFn, clientId, now);
}
