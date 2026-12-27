import { describe, expect, it } from 'vitest';
import { createMemoryConnectionStore, ensureAccessToken } from '../src/connection.js';
import { createKeepalive } from '../src/keepalive.js';
import { connection, fakeFetch } from './helpers.js';

describe('ensureAccessToken', () => {
  it('uses the cached token when it has more than 5 minutes left', async () => {
    const store = createMemoryConnectionStore(connection());
    const { fn, calls } = fakeFetch({});
    const r = await ensureAccessToken(store, (await store.load())!, fn, 'cid');
    expect(r.accessToken).toBe('at');
    expect(calls).toHaveLength(0);
  });

  it('refreshes and persists a rotated refresh token when near expiry', async () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const store = createMemoryConnectionStore(connection({ expiresAt: soon }));
    const { fn } = fakeFetch({
      'POST /ims/token/v3': () => new Response(JSON.stringify({ access_token: 'at2', refresh_token: 'rt2', expires_in: 86399 })),
    });
    const r = await ensureAccessToken(store, (await store.load())!, fn, 'cid');
    expect(r.accessToken).toBe('at2');
    expect(await store.load()).toMatchObject({ accessToken: 'at2', refreshToken: 'rt2', catalogId: 'cat1' });
  });

  const refused = () => new Response('{"error":"invalid_grant"}', { status: 400 });

  it('records a refused refresh token, and the next good refresh clears it', async () => {
    const store = createMemoryConnectionStore(connection({ expiresAt: undefined }));
    await expect(ensureAccessToken(store, (await store.load())!, fakeFetch({ 'POST /ims/token/v3': refused }).fn, 'cid')).rejects.toThrow(/400.*invalid_grant/);
    expect((await store.load())!.authError!.message).toContain('invalid_grant');
    await ensureAccessToken(store, (await store.load())!, fakeFetch({ 'POST /ims/token/v3': granted }).fn, 'cid');
    expect((await store.load())!.authError).toBeUndefined();
  });

  it('does not blame the sign-in for an Adobe outage', async () => {
    const store = createMemoryConnectionStore(connection({ expiresAt: undefined }));
    const { fn } = fakeFetch({ 'POST /ims/token/v3': () => new Response('', { status: 503 }) });
    await expect(ensureAccessToken(store, (await store.load())!, fn, 'cid')).rejects.toThrow('503');
    expect((await store.load())!.authError).toBeUndefined();
  });

  it('uses the tokens a concurrent upload just stored when its own refresh token was already spent', async () => {
    const stale = connection({ expiresAt: undefined });
    const store = createMemoryConnectionStore(connection({ refreshToken: 'rt2', accessToken: 'at2' }));
    const r = await ensureAccessToken(store, stale, fakeFetch({ 'POST /ims/token/v3': refused }).fn, 'cid');
    expect(r.accessToken).toBe('at2');
    expect((await store.load())!.authError).toBeUndefined();
  });
});

const granted = () => new Response(JSON.stringify({ access_token: 'at2', refresh_token: 'rt2', expires_in: 86399 }));

describe('keepalive', () => {
  it('renews even while the cached access token is still good', async () => {
    const connections = createMemoryConnectionStore(connection());
    expect(await createKeepalive({ connections, clientId: 'cid', fetchFn: fakeFetch({ 'POST /ims/token/v3': granted }).fn })()).toBe('renewed');
    expect(await connections.load()).toMatchObject({ refreshToken: 'rt2', accessToken: 'at2', catalogId: 'cat1' });
  });

  it('flags a refused sign-in, throws on an outage so Lambda retries, and ignores no connection', async () => {
    const connections = createMemoryConnectionStore(connection());
    const tick = (status: number) => createKeepalive({ connections, clientId: 'cid', fetchFn: fakeFetch({ 'POST /ims/token/v3': () => new Response('', { status }) }).fn })();
    await expect(tick(500)).rejects.toThrow('500');
    expect((await connections.load())!.authError).toBeUndefined();
    expect(await tick(400)).toBe('needs-reconnect');
    expect((await connections.load())!.authError).toBeDefined();
    await connections.clear();
    expect(await tick(400)).toBe('not-connected');
  });
});
