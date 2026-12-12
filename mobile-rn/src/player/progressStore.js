// Only progress views subscribe to the native clock. The playback owner does
// not need to rerun its account/library/profile hooks for every time sample.
export function createProgressStore() {
  let live = { position: 0, duration: 0 };
  let visible = live;
  const liveListeners = new Set();
  const visibleListeners = new Set();
  const same = (a, b) => a.position === b.position && a.duration === b.duration;
  const subscribeLive = listener => { liveListeners.add(listener); return () => liveListeners.delete(listener); };
  const subscribeVisible = listener => { visibleListeners.add(listener); return () => visibleListeners.delete(listener); };
  return {
    getSnapshot: () => live,
    getVisibleSnapshot: () => visible,
    subscribe: subscribeLive,
    subscribeLive,
    subscribeVisible,
    publish(next, foreground) {
      const beforeLive = live, beforeVisible = visible;
      if (!same(live, next)) live = next;
      if (foreground) visible = live;
      if (live !== beforeLive) liveListeners.forEach(listener => listener());
      if (visible !== beforeVisible) visibleListeners.forEach(listener => listener());
    },
  };
}
