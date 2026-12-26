(function (root) {
  // Snapshots contain plain JSON data. Stop on the first change instead of
  // allocating two serialized copies of every track and listening event.
  function sameSnapshot(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!sameSnapshot(a[i], b[i])) return false;
      return true;
    }
    if (Array.isArray(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) if (!Object.hasOwn(b, key) || !sameSnapshot(a[key], b[key])) return false;
    return true;
  }

  function reconcileSaved(base, incoming, previous) {
    if (sameSnapshot(previous, incoming)) return null;
    const profile = root.BiuRecommendation;
    const next = profile.reconcileNormalized(profile.syncState(base), profile.syncState(incoming), previous);
    return sameSnapshot(previous, next) ? null : next;
  }

  // Only the IPC handoff can wait. The manager keeps applying events and
  // observations in order, so the latest immutable snapshot includes them all.
  function profileWriter(key, active) {
    let pending, queued = false, closed = false, revision = 0;
    async function write(value) {
      const previous = pending, token = ++revision;
      pending = null;
      try {
        if (root.bili?.storeSet) await root.bili.storeSet(key, value);
        else localStorage.setItem(key, JSON.stringify(value));
      } catch (error) {
        if (token === revision && !pending) pending = previous;
        throw error;
      }
    }
    function flush() {
      queued = false;
      if (pending) write(pending).catch(() => console.warn('推荐画像暂未写入，将在下次保存时重试'));
    }
    function writeBackground(value) {
      const motion = root.BiuPlayerSheetMotion;
      if (closed || !active() || !motion?.afterMotion) return write(value);
      pending = value;
      if (queued) return;
      queued = true;
      motion.afterMotion(flush);
    }
    return { write, writeBackground, close() { closed = true; flush(); } };
  }

  root.BiuRecommendationDesktop = function ({ getScope, getLikes, getPlaylists = () => [], getMode = () => 'music', onRefresh, playDaily, saveDaily, navigateDaily, backDaily }) {
    let scope, current, unsubscribe, host, unmount, unmountDaily, listening, writer;
    const finish = () => { listening?.flush(); writer?.close(); };
    root.addEventListener?.('beforeunload', finish);
    function manager() {
      const nextScope = getScope();
      if (current && scope === nextScope) return current;
      unsubscribe?.(); unmountDaily?.(); finish(); current?.dispose(); scope = nextScope;
      const key = scope ? `biu-recommendation-profiles@${scope}` : 'biu-recommendation-profiles';
      const ownScope = scope;
      writer = profileWriter(key, () => ownScope === getScope());
      current = root.BiuRecommendation.createManager({
        write: writer.write, writeBackground: writer.writeBackground, reconcileSaved,
        backgroundDaily: () => root.document?.body?.dataset?.view !== 'daily',
        beginDaily: () => root.BiuAppUpdates?.beginRecommendation?.() || (() => {}),
        get: (url, options) => { if (!root.bili?.get) throw new Error('请在桌面应用中使用画像推荐'); return root.bili.get(url, options); },
        getLikes: () => ownScope === getScope() ? getLikes() : [],
        getPlaylists: () => ownScope === getScope() ? getPlaylists() : [],
        read: async () => {
          const disk = await root.bili?.storeGet?.(key);
          if (disk != null) return disk;
          const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null;
        },
      });
      let revision = 0;
      unsubscribe = current.subscribe(() => {
        const value = current.getSnapshot();
        if (value.revision !== revision && ownScope === getScope()) { revision = value.revision; onRefresh(); }
      });
      if (host) { unmount?.(); unmount = root.BiuRecommendationEditor(host, current); }
      const instance = current;
      listening = root.BiuDaily?.tracker((event) => instance.recordListening(event));
      const dailyHost = root.document?.getElementById('dailyHome');
      if (dailyHost && root.BiuDailyDesktop) unmountDaily = root.BiuDailyDesktop(dailyHost, current, { play: playDaily, save: saveDaily, navigate: navigateDaily, back: backDaily });
      return current;
    }
    root.bili?.onLanSyncLibrary?.(({ scope: incomingScope, library, base }) => {
      if (incomingScope !== getScope() || !library.recommendation) return;
      return manager().applySync(library.recommendation, base?.recommendation)
        .catch(() => console.warn('推荐画像同步保存失败，将自动重试'));
    });
    return {
      manager,
      openDaily() { manager(); unmountDaily?.open(); },
      startListening(track, options) { manager(); listening?.start(track, options); },
      listeningTick(position, playing) { listening?.tick(position, playing); },
      observeFeed(items) { manager().observeFeed(items); },
      async isStrict() {
        const instance = manager();
        await instance.ready();
        return root.BiuRecommendation.isStrict(instance.getSnapshot());
      },
      mount(element) {
        unmount?.(); unmount = null; host = null;
        const instance = manager();
        host = element;
        unmount = root.BiuRecommendationEditor(element, instance);
        instance.ready().catch(() => {});
        return () => { if (host === element) { unmount?.(); unmount = null; host = null; } };
      },
      async recommend(page, exclude = [], onBatch) {
        const instance = manager();
        try { return await instance.recommend({ page: Math.floor(page / 3), exclude, mode: getMode(), onBatch }); }
        catch (error) {
          if (root.BiuRecommendation.isStrict(instance.getSnapshot())) throw error;
          return [];
        }
      },
    };
  };
})(typeof window === 'object' ? window : this);
