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

export function useSlice(key, active = true) {
  const cached = useRef();
  const value = useSyncExternalStore(
    useCallback((listener) => {
      if (!active) return () => {};
      let group = listeners.get(key);
      if (!group) listeners.set(key, group = new Set());
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size) listeners.delete(key);
      };
    }, [key, active]),
    useCallback(() => active ? peek(key) : cached.current?.key === key ? cached.current.value : undefined, [key, active]),
  );
  useIsoLayoutEffect(() => {
    if (active) cached.current = { key, value };
  }, [active, key, value]);
  return value;
}
