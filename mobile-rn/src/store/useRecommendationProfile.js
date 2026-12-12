import { useEffect, useMemo, useSyncExternalStore } from 'react';
import AsyncStorage from './largeStorage';
import * as client from '../api/client';
import { peekPlaylists, subscribePlaylists } from './playlists';
import { accountKey } from './accountStorage';
import { createManager } from '../../../renderer/recommendation-profile';
import { backgroundCompute } from '../performance/backgroundCompute';
import { beginRecommendation } from '../updates/networkGate';

export default function useRecommendationProfile(
  account, likes, libraryReady, storageName = 'biu.recommendation-profiles',
) {
  const scope = account?.isLogin && account.mid ? String(account.mid) : '';
  const source = useMemo(() => ({ current: likes, playlists: peekPlaylists() }), [scope]);
  source.current = likes;
  useEffect(() => {
    source.playlists = peekPlaylists();
    return subscribePlaylists((next) => { source.playlists = next; });
  }, [source]);
  const manager = useMemo(() => {
    const key = accountKey(storageName, scope);
    return createManager({
      get: client.get, getLikes: () => source.current,
      getPlaylists: () => source.playlists,
      compute: backgroundCompute,
      beginDaily: beginRecommendation,
      read: async () => { const raw = await AsyncStorage.getItem(key); return raw ? backgroundCompute('parse', raw) : null; },
      write: async (value) => AsyncStorage.setItem(key, await backgroundCompute('stringify', value)),
    });
  }, [scope, source, storageName]);
  const state = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  useEffect(() => {
    if (libraryReady) manager.setActive(true);
    return () => manager.setActive(false);
  }, [manager, libraryReady]);
  return { recommendationManager: manager, recommendationProfile: state };
}
