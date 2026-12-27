import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createMemoryConnectionStore } from '../src/connection.js';
import { BadCursor, decodeCursor, encodeCursor } from '../src/store.js';
import { body, connection, deps, ev, fakeFetch, item, lrJson } from './helpers.js';

describe('GET /photos', () => {
  it('defaults to unreviewed and attaches presigned urls', async () => {
    const d = deps();
    const r = await createApp(d)(ev('GET /photos'));
    expect(r.statusCode).toBe(200);
    expect(d.store.listByStatus).toHaveBeenCalledWith('unreviewed', 30, undefined);
    const b = body(r);
    expect(b.items).toHaveLength(2);
    expect(b.items[0].previewUrl).toBe('https://s3/previews/a.jpg?ttl=3600');
    expect(b.items[0].thumbUrl).toBe('https://s3/thumbs/a.jpg?ttl=3600');
    expect(b.cursor).toBeUndefined();
  });

  it('passes status, clamps limit, returns cursor', async () => {
    const d = deps();
    const r = await createApp(d)(ev('GET /photos', { queryStringParameters: { status: 'pick', limit: '1' } }));
    expect(d.store.listByStatus).toHaveBeenCalledWith('pick', 1, undefined);
    expect(body(r).cursor).toBe('next');
    await createApp(d)(ev('GET /photos', { queryStringParameters: { limit: '5000' } }));
    expect(d.store.listByStatus).toHaveBeenLastCalledWith('unreviewed', 100, undefined);
  });

  it('rejects bad status, limit and cursor', async () => {
    const app = createApp(deps());
    expect((await app(ev('GET /photos', { queryStringParameters: { status: 'maybe' } }))).statusCode).toBe(400);
    expect((await app(ev('GET /photos', { queryStringParameters: { limit: '0' } }))).statusCode).toBe(400);
    expect((await app(ev('GET /photos', { queryStringParameters: { cursor: 'bad' } }))).statusCode).toBe(400);
  });
});

describe('POST /photos/{id}/decision', () => {
  it('updates and returns the photo', async () => {
    const d = deps();
    const r = await createApp(d)(ev('POST /photos/{id}/decision', { pathParameters: { id: 'a' }, body: JSON.stringify({ decision: 'pick' }) }));
    expect(r.statusCode).toBe(200);
    expect(d.store.setStatus).toHaveBeenCalledWith('a', 'pick');
    expect(body(r).status).toBe('pick');
  });

  it('404s on unknown photo, 400s on bad body', async () => {
    const app = createApp(deps());
    expect((await app(ev('POST /photos/{id}/decision', { pathParameters: { id: 'zz' }, body: '{"decision":"pick"}' }))).statusCode).toBe(404);
    expect((await app(ev('POST /photos/{id}/decision', { pathParameters: { id: 'a' }, body: '{"decision":"meh"}' }))).statusCode).toBe(400);
    // Only the uploader may mark a photo as sent.
    expect((await app(ev('POST /photos/{id}/decision', { pathParameters: { id: 'a' }, body: '{"decision":"sent"}' }))).statusCode).toBe(400);
    expect((await app(ev('POST /photos/{id}/decision', { pathParameters: { id: 'a' }, body: 'not json' }))).statusCode).toBe(400);
  });
});

describe('no RAW download route', () => {
  it('never presigns anything under raw/', async () => {
    const d = deps();
    const app = createApp(d);
    expect((await app(ev('GET /photos/{id}/raw-url', { pathParameters: { id: 'a' } }))).statusCode).toBe(404);
    await app(ev('GET /photos'));
    for (const call of (d.store.signGet as ReturnType<typeof vi.fn>).mock.calls) expect(String(call[0])).not.toMatch(/^raw\//);
  });
});

describe('GET /photos?status=pick moves legacy delivered picks to sent', () => {
  it('flips picks that Lightroom already has and leaves them out of the page', async () => {
    const d = deps();
    (d.store.listByStatus as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      items: [
        item('fresh', 'pick'),
        item('old', 'pick', { lightroomStatus: 'done', lightroom: { status: 'done', updatedAt: 'x' } }),
        item('dup', 'pick', { lightroomStatus: 'duplicate', lightroom: { status: 'duplicate', updatedAt: 'x' } }),
        item('failed', 'pick', { lightroomStatus: 'failed', lightroom: { status: 'failed', updatedAt: 'x' } }),
      ],
    });
    const r = await createApp(d)(ev('GET /photos', { queryStringParameters: { status: 'pick' } }));
    expect(body(r).items.map((p: { photoId: string }) => p.photoId)).toEqual(['fresh', 'failed']);
    expect(d.store.setStatus).toHaveBeenCalledWith('old', 'sent');
    expect(d.store.setStatus).toHaveBeenCalledWith('dup', 'sent');
    expect(d.store.setStatus).toHaveBeenCalledTimes(2);
  });

  it('lists sent photos like any other status', async () => {
    const d = deps();
    const r = await createApp(d)(ev('GET /photos', { queryStringParameters: { status: 'sent' } }));
    expect(r.statusCode).toBe(200);
    expect(d.store.listByStatus).toHaveBeenCalledWith('sent', 30, undefined);
    expect(d.store.setStatus).not.toHaveBeenCalled();
  });
});

describe('POST /photos/{id}/lightroom (send one / retry)', () => {
  it('queues a pick and 409s otherwise', async () => {
    const d = deps();
    const app = createApp(d);
    const r = await app(ev('POST /photos/{id}/lightroom', { pathParameters: { id: 'a' } }));
    expect(r.statusCode).toBe(200);
    expect(d.store.queueLightroom).toHaveBeenCalledWith('a');
    expect(body(r).lightroomStatus).toBe('queued');
    expect((await app(ev('POST /photos/{id}/lightroom', { pathParameters: { id: 'zz' } }))).statusCode).toBe(409);
  });
});

describe('POST /lightroom/send (batch)', () => {
  it('queues the given picks and reports the ones it could not', async () => {
    const d = deps();
    const r = await createApp(d)(ev('POST /lightroom/send', { body: JSON.stringify({ photoIds: ['a', 'zz', 'a'] }) }));
    expect(r.statusCode).toBe(200);
    const b = body(r);
    expect(b.photos.map((p: { photoId: string }) => p.photoId)).toEqual(['a']);
    expect(b.photos[0].lightroomStatus).toBe('queued');
    expect(b.photos[0].previewUrl).toContain('https://s3/');
    expect(b.skipped).toEqual(['zz']);
    expect(d.store.queueLightroom).toHaveBeenCalledTimes(2); // duplicates collapsed
  });

  it('all: true pages through every pick and skips the ones already on their way', async () => {
    const d = deps();
    const list = d.store.listByStatus as ReturnType<typeof vi.fn>;
    list.mockResolvedValueOnce({ items: [item('a', 'pick'), item('q', 'pick', { lightroomStatus: 'queued' })], cursor: 'more' });
    list.mockResolvedValueOnce({ items: [item('u', 'pick', { lightroomStatus: 'uploading' }), item('f', 'pick', { lightroomStatus: 'failed' })] });
    const r = await createApp(d)(ev('POST /lightroom/send', { body: '{"all":true}' }));
    expect(r.statusCode).toBe(200);
    expect(list).toHaveBeenNthCalledWith(1, 'pick', 100, undefined);
    expect(list).toHaveBeenNthCalledWith(2, 'pick', 100, 'more');
    expect((d.store.queueLightroom as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toEqual(['a', 'f']);
    expect(body(r).skipped).toEqual(['f']); // the fake store only knows 'a'
  });

  it('400s on a bad body or too many ids', async () => {
    const app = createApp(deps());
    expect((await app(ev('POST /lightroom/send', { body: 'nope' }))).statusCode).toBe(400);
    expect((await app(ev('POST /lightroom/send', { body: '{}' }))).statusCode).toBe(400);
    expect((await app(ev('POST /lightroom/send', { body: '{"photoIds":[1]}' }))).statusCode).toBe(400);
    expect((await app(ev('POST /lightroom/send', { body: JSON.stringify({ photoIds: Array.from({ length: 101 }, (_, i) => `p${i}`) }) }))).statusCode).toBe(400);
  });
});

describe('GET /photos/changes', () => {
  it('without since, only returns the server time to start from', async () => {
    const d = deps();
    const before = Date.now();
    const r = await createApp(d)(ev('GET /photos/changes'));
    expect(r.statusCode).toBe(200);
    const b = body(r);
    expect(b.items).toEqual([]);
    expect(Date.parse(b.until)).toBeGreaterThanOrEqual(before - 5);
    expect(d.store.listChanges).not.toHaveBeenCalled();
  });

  it('returns changed rows with fresh URLs, normalizing since to the stored format', async () => {
    const d = deps();
    const r = await createApp(d)(ev('GET /photos/changes', { queryStringParameters: { since: '2026-11-01T09:00:00Z', limit: '1' } }));
    expect(r.statusCode).toBe(200);
    expect(d.store.listChanges).toHaveBeenCalledWith('2026-11-01T09:00:00.000Z', 1, undefined);
    const b = body(r);
    expect(b.items.map((p: { photoId: string }) => p.photoId)).toEqual(['a']);
    expect(b.items[0].thumbUrl).toBe('https://s3/thumbs/a.jpg?ttl=3600');
    expect(b.cursor).toBe('next');
    expect(typeof b.until).toBe('string');
  });

  it('caps limit at 100 and rejects a bad since, limit or cursor', async () => {
    const d = deps();
    const app = createApp(d);
    await app(ev('GET /photos/changes', { queryStringParameters: { since: '2026-11-01T09:00:00Z', limit: '5000' } }));
    expect(d.store.listChanges).toHaveBeenLastCalledWith('2026-11-01T09:00:00.000Z', 100, undefined);
    expect((await app(ev('GET /photos/changes', { queryStringParameters: { since: 'yesterday' } }))).statusCode).toBe(400);
    expect((await app(ev('GET /photos/changes', { queryStringParameters: { since: '2026-11-01T09:00:00Z', limit: '0' } }))).statusCode).toBe(400);
    expect((await app(ev('GET /photos/changes', { queryStringParameters: { since: '2026-11-01T09:00:00Z', cursor: 'bad' } }))).statusCode).toBe(400);
  });
});

describe('POST /photos/urls', () => {
  it('signs thumb and preview URLs for the photos that exist', async () => {
    const d = deps();
    const r = await createApp(d)(ev('POST /photos/urls', { body: JSON.stringify({ photoIds: ['a', 'zz', 'b'] }) }));
    expect(r.statusCode).toBe(200);
    expect(body(r).photos).toEqual({
      a: { thumbUrl: 'https://s3/thumbs/a.jpg?ttl=3600', previewUrl: 'https://s3/previews/a.jpg?ttl=3600' },
      b: { thumbUrl: 'https://s3/thumbs/b.jpg?ttl=3600', previewUrl: 'https://s3/previews/b.jpg?ttl=3600' },
    });
  });

  it('400s on a bad body or too many ids, and never signs a RAW', async () => {
    const d = deps();
    const app = createApp(d);
    expect((await app(ev('POST /photos/urls', { body: 'nope' }))).statusCode).toBe(400);
    expect((await app(ev('POST /photos/urls', { body: '{"photoIds":[1]}' }))).statusCode).toBe(400);
    expect((await app(ev('POST /photos/urls', { body: JSON.stringify({ photoIds: Array.from({ length: 101 }, (_, i) => `p${i}`) }) }))).statusCode).toBe(400);
    await app(ev('POST /photos/urls', { body: '{"photoIds":["a"]}' }));
    for (const call of (d.store.signGet as ReturnType<typeof vi.fn>).mock.calls) expect(String(call[0])).not.toMatch(/^raw\//);
  });
});

describe('GET /stats', () => {
  it('counts every status', async () => {
    const r = await createApp(deps())(ev('GET /stats'));
    expect(body(r)).toEqual({
      photos: { unreviewed: 5, pick: 2, reject: 7, sent: 3 },
      lightroom: { queued: 1, uploading: 0, done: 1, duplicate: 0, failed: 0 },
    });
  });
});

describe('Lightroom connection', () => {
  it('GET /lightroom reports disconnected with oauth config', async () => {
    const r = await createApp(deps())(ev('GET /lightroom'));
    const b = body(r);
    expect(b.connected).toBe(false);
    expect(b.oauth.clientId).toBe('cid');
    expect(b.oauth.redirectUri).toBe('adobe+x://adobeid/cid');
    expect(b.oauth.authorizeUrl).toContain('ims-na1.adobelogin.com');
    expect(b.albumName).toBe('Picket');
  });

  it('POST /lightroom verifies entitlement + catalog and stores the connection', async () => {
    const { fn, calls } = fakeFetch({
      'GET /v2/account': () => lrJson({ id: 'acct1', email: 'dan@example.com', entitlement: { status: 'subscriber', storage: { used: 10, limit: 100 } } }),
      'GET /v2/catalog': () => lrJson({ id: 'cat1' }),
    });
    const connections = createMemoryConnectionStore(null);
    const app = createApp(deps({ connections, fetchFn: fn }));
    const r = await app(ev('POST /lightroom', { body: JSON.stringify({ refreshToken: 'rt', accessToken: 'at', expiresIn: 3600 }) }));
    expect(r.statusCode).toBe(200);
    const b = body(r);
    expect(b).toMatchObject({ connected: true, email: 'dan@example.com', catalogId: 'cat1', storage: { used: 10, limit: 100 } });
    expect(JSON.stringify(b)).not.toContain('rt'); // tokens never leave the server
    const saved = await connections.load();
    expect(saved).toMatchObject({ refreshToken: 'rt', accessToken: 'at', catalogId: 'cat1', accountId: 'acct1' });
    const headers = calls[0]!.init!.headers as Record<string, string>;
    expect(headers['X-API-Key']).toBe('cid');
    expect(headers.Authorization).toBe('Bearer at');
  });

  it('POST /lightroom refreshes when only a refresh token is given', async () => {
    const { fn } = fakeFetch({
      'POST /ims/token/v3': () => new Response(JSON.stringify({ access_token: 'new-at', refresh_token: 'new-rt', expires_in: 86399 })),
      'GET /v2/account': () => lrJson({ id: 'acct1', email: 'd@e.com', entitlement: { status: 'trial' } }),
      'GET /v2/catalog': () => lrJson({ id: 'cat1' }),
    });
    const connections = createMemoryConnectionStore(null);
    const r = await createApp(deps({ connections, fetchFn: fn }))(ev('POST /lightroom', { body: JSON.stringify({ refreshToken: 'rt' }) }));
    expect(r.statusCode).toBe(200);
    expect(await connections.load()).toMatchObject({ refreshToken: 'new-rt', accessToken: 'new-at' });
  });

  it('POST /lightroom rejects unentitled accounts and Adobe failures without storing', async () => {
    const connections = createMemoryConnectionStore(null);
    const unentitled = fakeFetch({ 'GET /v2/account': () => lrJson({ id: 'x', email: 'x', entitlement: { status: 'free' } }) });
    let r = await createApp(deps({ connections, fetchFn: unentitled.fn }))(ev('POST /lightroom', { body: '{"refreshToken":"rt","accessToken":"at"}' }));
    expect(r.statusCode).toBe(403);
    const broken = fakeFetch({ 'GET /v2/account': () => new Response('{"error_code":"403003"}', { status: 403 }) });
    r = await createApp(deps({ connections, fetchFn: broken.fn }))(ev('POST /lightroom', { body: '{"refreshToken":"rt","accessToken":"at"}' }));
    expect(r.statusCode).toBe(502);
    expect(await connections.load()).toBeNull();
    expect((await createApp(deps())(ev('POST /lightroom', { body: '{}' }))).statusCode).toBe(400);
  });

  it('keeps the album id across reconnects to the same catalog', async () => {
    const { fn } = fakeFetch({
      'GET /v2/account': () => lrJson({ id: 'acct1', email: 'd@e.com', entitlement: { status: 'subscriber' } }),
      'GET /v2/catalog': () => lrJson({ id: 'cat1' }),
    });
    const connections = createMemoryConnectionStore(connection({ albumId: 'alb1' }));
    const r = await createApp(deps({ connections, fetchFn: fn }))(ev('POST /lightroom', { body: '{"refreshToken":"rt2","accessToken":"at2"}' }));
    expect(body(r).albumId).toBe('alb1');
  });

  it('GET /lightroom says when a reconnect is needed, and reconnecting clears it', async () => {
    const connections = createMemoryConnectionStore(connection({ authError: { message: 'x', at: 'y' } }));
    const { fn } = fakeFetch({
      'GET /v2/account': () => lrJson({ id: 'acct1', email: 'dan@example.com', entitlement: { status: 'subscriber' } }),
      'GET /v2/catalog': () => lrJson({ id: 'cat1' }),
    });
    const app = createApp(deps({ connections, fetchFn: fn }));
    expect(body(await app(ev('GET /lightroom')))).toMatchObject({ connected: true, needsReconnect: true });
    await app(ev('POST /lightroom', { body: '{"refreshToken":"rt2","accessToken":"at2"}' }));
    expect(body(await app(ev('GET /lightroom')))).toMatchObject({ connected: true, needsReconnect: false });
  });

  it('DELETE /lightroom clears; POST /lightroom/refresh updates storage', async () => {
    const connections = createMemoryConnectionStore(connection());
    const { fn } = fakeFetch({
      'GET /v2/account': () => lrJson({ id: 'acct1', email: 'd@e.com', entitlement: { status: 'subscriber', storage: { used: 50, limit: 100 } } }),
    });
    const app = createApp(deps({ connections, fetchFn: fn }));
    expect(body(await app(ev('POST /lightroom/refresh'))).storage).toEqual({ used: 50, limit: 100 });
    expect(body(await app(ev('DELETE /lightroom'))).connected).toBe(false);
    expect(await connections.load()).toBeNull();
    expect((await app(ev('POST /lightroom/refresh'))).statusCode).toBe(404);
  });
});

describe('routing', () => {
  it('404s unknown routes and 500s on store failure', async () => {
    const d = deps();
    (d.store.countByStatus as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
    const app = createApp(d);
    expect((await app(ev('DELETE /photos'))).statusCode).toBe(404);
    expect((await app(ev('GET /stats'))).statusCode).toBe(500);
  });
});

describe('cursor', () => {
  it('round-trips and rejects garbage', () => {
    const key = { photoId: 'a', status: 'unreviewed', capturedAt: '2026' };
    expect(decodeCursor(encodeCursor(key))).toEqual(key);
    expect(encodeCursor(undefined)).toBeUndefined();
    expect(decodeCursor(undefined)).toBeUndefined();
    expect(() => decodeCursor('!!!')).toThrow(BadCursor);
    expect(() => decodeCursor(Buffer.from('[1]').toString('base64url'))).toThrow(BadCursor);
  });
});
