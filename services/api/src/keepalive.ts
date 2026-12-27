/**
 * Daily tick: renew the Lightroom sign-in whether or not anything was sent. The uploader only
 * refreshes when a pick goes out, so after a quiet spell the stored refresh token could expire
 * and the next batch would fail in full (ADR-011).
 */
import type { FetchFn } from './adobe.js';
import { createSecretsConnectionStore, isAuthFailure, renewTokens, type ConnectionStore } from './connection.js';
import { env } from './config.js';

export type KeepaliveOutcome = 'not-connected' | 'renewed' | 'needs-reconnect';

export interface KeepaliveDeps {
  connections: ConnectionStore;
  clientId: string;
  fetchFn?: FetchFn;
}

export function createKeepalive({ connections, clientId, fetchFn = fetch }: KeepaliveDeps) {
  return async function tick(): Promise<KeepaliveOutcome> {
    const conn = await connections.load();
    if (!conn) {
      console.log(JSON.stringify({ outcome: 'not-connected' }));
      return 'not-connected';
    }
    try {
      const { conn: next } = await renewTokens(connections, conn, fetchFn, clientId);
      // `rotated` says whether Adobe handed out a new refresh token, i.e. whether this extends the sign-in.
      console.log(JSON.stringify({ outcome: 'renewed', rotated: next.refreshToken !== conn.refreshToken }));
      return 'renewed';
    } catch (err) {
      if (!isAuthFailure(err)) throw err; // Adobe hiccup: Lambda retries the async invocation
      console.error(JSON.stringify({ outcome: 'needs-reconnect', error: (err as Error).message }));
      return 'needs-reconnect';
    }
  };
}

export const handler = (() => {
  if (process.env.NODE_ENV === 'test') return undefined;
  return createKeepalive({
    connections: createSecretsConnectionStore(env('LIGHTROOM_SECRET_ARN')),
    clientId: env('LIGHTROOM_CLIENT_ID'),
  });
})();
