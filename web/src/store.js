import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

const slices = new Map();
const listeners = new Map();
const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function publish(key, value) {
  if (Object.is(slices.get(key), value)) return;
  slices.set(key, value);
  listeners.get(key)?.forEach((listener) => listener());
}

export function peek(key) {
  return slices.get(key);
}

function subscribe(key, listener) {
  let group = listeners.get(key);
  if (!group) listeners.set(key, group = new Set());
  group.add(listener);
  return () => {
    group.delete(listener);
    if (!group.size) listeners.delete(key);
  };
}

const subscribeView = (listener) => subscribe('view', listener);
const isCurrentView = (view) => (peek('view') || 'library') === view;

// Only components that actually attach/detach observers need to render on
// entering or leaving a page. Other views can keep their last DOM unchanged.
export function useViewActive(view) {
  return useSyncExternalStore(subscribeView, () => isCurrentView(view));
}

// Navigation rechecks the snapshot without invalidating the entire grid.
// Hidden updates become visible together when this page is shown again.
export function useViewSlice(view, key) {
  const cached = useRef();
  const value = useSyncExternalStore(
    useCallback((listener) => {
      const onChange = () => { if (isCurrentView(view)) listener(); };
      const stopData = subscribe(key, onChange);
      const stopView = subscribeView(onChange);
      return () => { stopData(); stopView(); };
    }, [key, view]),
    () => isCurrentView(view) ? peek(key)
      : cached.current?.view === view && cached.current?.key === key ? cached.current.value : undefined,
  );
  useIsoLayoutEffect(() => {
    cached.current = { view, key, value };
  }, [view, key, value]);
  return value;
}

export function useSlice(key, active = true) {
  const cached = useRef();
  const value = useSyncExternalStore(
    useCallback((listener) => {
      if (!active) return () => {};
      return subscribe(key, listener);
    }, [key, active]),
    useCallback(() => active ? peek(key) : cached.current?.key === key ? cached.current.value : undefined, [key, active]),
  );
  useIsoLayoutEffect(() => {
    if (active) cached.current = { key, value };
  }, [active, key, value]);
  return value;
}
