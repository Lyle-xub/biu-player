/* Biu Player RN · 电台：B 站直播音乐电台（parent_area_id=5），双栏网格 + 触底翻页
 * 播放走 PlayerContext 的 isLive 分支（expo-video HLS），点击进入直播播放页。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, RefreshControl, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { FlashList } from '@shopify/flash-list';
import { SafeAreaView } from 'react-native-safe-area-context';
import { colors, fmtCount } from '../theme';
import * as bili from '../api/bili';
import { initClient } from '../api/client';
import { usePlayer } from '../player/PlayerContext';
import { IconRadio } from '../components/icons';
import RemoteImage from '../components/RemoteImage';
import FollowedLives from '../components/FollowedLives';

const RoomCard = React.memo(function RoomCard({ room, active, onPress }) {
  return (
    <TouchableOpacity style={[styles.card, active && styles.cardActive]} activeOpacity={0.85} onPress={onPress}>
      <View>
        <RemoteImage uri={room.pic} width={720} height={450} style={styles.cover}
          fallback={<View style={[StyleSheet.absoluteFill, styles.coverFallback]}>
            <IconRadio size={26} color={colors.accent} />
          </View>} />
        <View style={styles.livePill}>
          <View style={styles.liveDot} />
          <Text style={styles.liveText}>LIVE</Text>
        </View>
      </View>
      <Text style={styles.title} numberOfLines={2}>{room.title}</Text>
      <View style={styles.metaRow}>
        <Text style={styles.up} numberOfLines={1}>{room.up}</Text>
        {room.online ? <Text style={styles.online}>{fmtCount(room.online)}在看</Text> : null}
      </View>
    </TouchableOpacity>
  );
});

export default function RadioScreen({ navigation }) {
  const { playQueue, current, playing } = usePlayer(['playQueue', 'current', 'playing']);
  const [list, setList] = useState([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const request = useRef(0);
  const busy = useRef(false);
  const [hasMore, setHasMore] = useState(true);
  const watch = (rooms, index) => {
    playQueue(rooms, index);
    navigation.navigate('Player');
  };

  const load = useCallback(async (p = 1) => {
    if (p > 1 && busy.current) return;
    const token = ++request.current;
    busy.current = true;
    if (p === 1) setLoading(true); else setLoadingMore(true);
    setError(null);
    try {
      const rooms = await bili.rooms(p);
      if (token !== request.current) return;
      setList((prev) => {
        if (p === 1) return rooms;
        const seen = new Set(prev.map((x) => x.roomid));
        const added = rooms.filter((r) => !seen.has(r.roomid));
        return added.length ? [...prev, ...added] : prev;
      });
      setPage(p);
      setHasMore(rooms.length > 0);
    } catch (e) {
      if (token !== request.current) return;
      setError(String(e.message || e));
      if (p === 1) setList([]);
    } finally {
      if (token === request.current) {
        busy.current = false;
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    initClient().then(() => { if (!cancelled) load(1); });
    return () => { cancelled = true; request.current++; };
  }, [load]);

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <View style={styles.header}>
        <IconRadio size={18} color={colors.accent} />
        <Text style={styles.headerTitle}>音乐电台</Text>
        <Text style={styles.headerHint}>B 站直播 · 电台分区</Text>
      </View>
      <FlashList
        data={loading && !refreshing ? [] : list}
        ListHeaderComponent={<FollowedLives onSelect={watch} refreshKey={refreshKey} />}
        masonry
        numColumns={2}
        optimizeItemArrangement
        keyExtractor={(r) => String(r.roomid)}
        renderItem={({ item, index }) => (
          <View style={styles.masonryItem}>
            <RoomCard
              room={item}
              active={!!current && current.isLive && current.roomid === item.roomid && playing}
              onPress={() => watch(list, index)}
            />
          </View>
        )}
        contentContainerStyle={styles.listContent}
        refreshControl={(
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => { setRefreshing(true); setRefreshKey((key) => key + 1); load(1); }}
            tintColor={colors.accent}
          />
        )}
        onEndReachedThreshold={0.4}
        onEndReached={() => { if (!loading && !loadingMore && !error && hasMore && list.length) load(page + 1); }}
        ListEmptyComponent={loading ? <ActivityIndicator color={colors.accent} style={{ marginTop: 48 }} />
          : !error ? <View style={styles.center}><Text style={styles.hint}>暂时没有正在直播的电台</Text></View> : null}
        ListFooterComponent={error ? <TouchableOpacity style={styles.center} accessibilityRole="button"
          accessibilityLabel="重试电台列表" onPress={() => load(list.length ? page + 1 : 1)}>
          <Text style={styles.hint}>{error}</Text><Text style={styles.retryText}>点击重试</Text>
        </TouchableOpacity> : loadingMore
          ? <ActivityIndicator color={colors.accent} style={{ marginVertical: 14 }} />
          : null}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: 'transparent' },
  header: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 16, paddingTop: 10, paddingBottom: 12,
  },
  headerTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
  headerHint: { color: colors.text3, fontSize: 11, marginLeft: 'auto' },
  listContent: { paddingHorizontal: 8, paddingBottom: 140 },
  masonryItem: { paddingHorizontal: 6 },
  card: {
    marginBottom: 14,
    backgroundColor: colors.card,
    borderWidth: 1, borderColor: colors.cardBorder,
    borderRadius: 16, overflow: 'hidden',
  },
  cardActive: { borderColor: 'rgba(251,114,153,0.6)' },
  cover: { width: '100%', aspectRatio: 16 / 10, backgroundColor: '#1a1e14' },
  coverFallback: { alignItems: 'center', justifyContent: 'center' },
  livePill: {
    position: 'absolute', left: 8, top: 8,
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: 'rgba(9,11,7,0.72)', borderRadius: 8,
    paddingHorizontal: 7, paddingVertical: 3,
  },
  liveDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent },
  liveText: { color: colors.accent, fontSize: 9, fontWeight: '700', letterSpacing: 1 },
  title: {
    color: colors.text, fontSize: 13, lineHeight: 18, fontWeight: '500',
    marginHorizontal: 10, marginTop: 8,
  },
  metaRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    marginHorizontal: 10, marginTop: 4, marginBottom: 10, gap: 6,
  },
  up: { color: colors.text2, fontSize: 11, flexShrink: 1 },
  online: { color: colors.text3, fontSize: 10 },
  center: { alignItems: 'center', marginTop: 64, gap: 14, paddingHorizontal: 32 },
  hint: { color: colors.text2, fontSize: 13, textAlign: 'center' },
  retryText: { color: colors.accent, fontSize: 13, fontWeight: '600' },
});
