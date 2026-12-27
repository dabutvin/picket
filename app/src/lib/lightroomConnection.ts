import { useCallback, useEffect, useState } from 'react';
import { Alert, AppState } from 'react-native';
import type { Api } from './api';
import { loginToAdobe } from './adobeAuth';
import type { LightroomStatusView } from './types';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The server's Lightroom connection, and the Adobe login that makes (or replaces) it. Settings and
 * Picks both use it. `recheck` is anything whose change means the state may have moved on.
 */
export function useLightroomConnection(api: Api | null, recheck?: unknown) {
  const [view, setView] = useState<LightroomStatusView | null>(null);
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    if (!api) return;
    let alive = true;
    const load = () => api.lightroom().then((v) => alive && setView(v), () => undefined);
    void load();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void load();
    });
    return () => {
      alive = false;
      sub.remove();
    };
  }, [api, recheck]);

  const connect = useCallback(async () => {
    if (!api || !view) return;
    setConnecting(true);
    try {
      // Sample photos have no Adobe account to log in to.
      const r = api.cacheId === 'demo' ? ({ type: 'success', tokens: { refreshToken: 'demo' } } as const) : await loginToAdobe(view.oauth);
      if (r.type === 'cancel') return;
      if (r.type === 'error') {
        Alert.alert('Adobe login failed', r.message);
        return;
      }
      setView(await api.connectLightroom(r.tokens));
    } catch (e) {
      Alert.alert('Could not connect Lightroom', message(e));
    } finally {
      setConnecting(false);
    }
  }, [api, view]);

  return { view, setView, connecting, connect };
}
