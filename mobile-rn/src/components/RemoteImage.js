import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import { imageHeaders } from '../api/client';
import { mediaUrl } from '../api/mediaUrl';

const RETRY_DELAYS = [250, 750];

export function optimizedImageUri(value, width, height, attempt = 0) {
  if (!value) return null;
  const normalized = mediaUrl(value);
  try {
    const url = new URL(normalized);
    const match = url.hostname.match(/^i([0-2])\.hdslb\.com$/i);
    if (!match) return normalized;
    if (attempt > 0) url.hostname = `i${(Number(match[1]) + attempt) % 3}.hdslb.com`;
    url.pathname = url.pathname.replace(/@[^/]+$/, '');
    const w = Math.max(1, Math.round(width || 640));
    const h = Math.max(1, Math.round(height || w));
    url.pathname += `@${w}w_${h}h_1c.webp`;
    return url.toString();
  } catch (e) {
    return normalized;
  }
}

const RemoteImage = React.memo(function RemoteImage({ uri, width, height, style, fallback = null, cachePolicy = 'disk', ...props }) {
  const [state, setState] = useState({ uri, attempt: 0, failed: false });
  const timer = useRef(null);
  const attempt = state.uri === uri ? state.attempt : 0;
  const failed = state.uri === uri ? state.failed : false;

  useEffect(() => {
    clearTimeout(timer.current);
    setState((prev) => (prev.uri === uri && prev.attempt === 0 && !prev.failed ? prev : { uri, attempt: 0, failed: false }));
    return () => clearTimeout(timer.current);
  }, [uri]);

  const retry = useCallback(() => {
    if (attempt >= RETRY_DELAYS.length) {
      setState({ uri, attempt, failed: true });
      return;
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setState((prev) => (prev.uri === uri ? { uri, attempt: prev.attempt + 1, failed: false } : prev));
    }, RETRY_DELAYS[attempt]);
  }, [attempt, uri]);

  const source = useMemo(() => (
    uri ? { uri: optimizedImageUri(uri, width, height, attempt), headers: imageHeaders() } : null
  ), [uri, width, height, attempt]);

  return (
    <View style={[styles.frame, style]}>
      {fallback}
      {source && !failed ? (
        <Image
          {...props}
          key={attempt ? String(attempt) : 'img'}
          source={source}
          style={StyleSheet.absoluteFill}
          contentFit={props.contentFit || 'cover'}
          cachePolicy={cachePolicy}
          recyclingKey={uri}
          transition={attempt ? 0 : (props.transition ?? 120)}
          onError={retry}
        />
      ) : null}
    </View>
  );
});

export default RemoteImage;

const styles = StyleSheet.create({
  frame: { overflow: 'hidden' },
});
