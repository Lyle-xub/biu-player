import { useLayoutEffect, useState } from 'react';

// Both rows have fixed cover sizes and vertical padding in renderer/styles.css.
export const TRACK_ROW_HEIGHT = 62;
export const QUEUE_ROW_HEIGHT = 56;
const MIN_WINDOWED_SIZE = 80;
const OVERSCAN = 10;

export function getRowWindow(count, rowHeight, scrollTop, viewportHeight, offset = 0) {
  const top = Math.max(0, scrollTop - offset);
  const first = Math.max(0, Math.min(count, Math.floor(top / rowHeight)) - OVERSCAN);
  const last = Math.min(count, Math.ceil((top + viewportHeight) / rowHeight) + OVERSCAN);
  return { first, last };
}

export function useRowWindow(listRef, count, rowHeight, { allow = true, active = true, outerScroller = false, resetKey = null } = {}) {
  const [windowed, setWindowed] = useState(() => getRowWindow(
    count,
    rowHeight,
    0,
    typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720,
  ));
  const enabled = allow && count > MIN_WINDOWED_SIZE && !!window.bili;
  useLayoutEffect(() => {
    if (!enabled || !active) return;
    const list = listRef.current;
    const scroller = outerScroller ? list?.closest('.view') : list;
    if (!scroller) return;
    let frame = 0;
    let cachedOffset = 0;
    let cachedHeight = 0;
    const measureLayout = () => {
      cachedHeight = scroller.clientHeight;
      cachedOffset = outerScroller
        ? list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
        : 0;
    };
    const update = () => {
      frame = 0;
      if (!cachedHeight) measureLayout();
      if (!cachedHeight) return;
      const next = getRowWindow(count, rowHeight, scroller.scrollTop, cachedHeight, cachedOffset);
      setWindowed(previous => previous.first === next.first && previous.last === next.last ? previous : next);
    };
    const sync = () => { if (!frame) frame = requestAnimationFrame(update); };
    const onResize = () => { cachedHeight = 0; sync(); };
    // Defer initial geometry read off the navigation click frame to avoid forced sync layout.
    sync();
    scroller.addEventListener('scroll', sync, { passive: true });
    const observer = new ResizeObserver(onResize);
    observer.observe(scroller);
    if (outerScroller) {
      observer.observe(list);
      const header = scroller.querySelector('.pl-head');
      if (header) observer.observe(header);
    }
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      scroller.removeEventListener('scroll', sync);
    };
  }, [count, enabled, active, listRef, outerScroller, rowHeight, resetKey]);
  if (!enabled) return { first: 0, last: count };
  // The first render can precede the data (list count zero) or preserve the
  // old range of a longer playlist; always mount a useful initial window.
  return windowed.first < Math.min(windowed.last, count)
    ? { first: windowed.first, last: Math.min(windowed.last, count) }
    : getRowWindow(count, rowHeight, 0, typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720);
}
