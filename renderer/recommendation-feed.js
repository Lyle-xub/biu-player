/* 首页的两个渲染入口共用同一个分页状态机，热榜歌单与推荐流各自加载。 */
(function (root) {
  const isChartItem = track => /^音乐(?:区)?(?:热榜|排行榜)(?:\s*第?\d+名?)?$/
    .test(String(track.recommendationReason || '').trim());
  function bindScroll(view, loader, loadMore) {
    let frame = 0, idleTimer = 0;
    const finishScroll = () => {
      clearTimeout(idleTimer);
      view.classList.remove('is-scrolling');
    };
    const check = () => {
      frame = 0;
      if (document.body.dataset.view !== 'library' || !view.clientHeight) return;
      const remaining = view.scrollHeight - view.scrollTop - view.clientHeight;
      if (remaining < Math.max(900, view.clientHeight * 1.5)) loadMore(false);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    view.addEventListener('scroll', () => {
      if (document.body.dataset.view !== 'library') return;
      if (!view.classList.contains('is-scrolling')) view.classList.add('is-scrolling');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(finishScroll, 160);
      schedule();
    }, { passive: true });
    view.addEventListener('scrollend', finishScroll, { passive: true });
    view.addEventListener('wheel', (event) => {
      if (event.deltaY > 0) schedule();
    }, { passive: true });
    loader.addEventListener('click', () => loadMore(true));
    return schedule;
  }

  function create({ $, api, state, profiles, getMode, getSeeds, isGuest, onRanking, renderCards, renderHint }) {
    let current, recheck;

    function reset() {
      current?.controller.abort();
      current = null;
      state.recommendations = [];
      state.ranking = [];
      state.recommendFreshIdx = 0;
      const loader = $('recLoader');
      loader.classList.remove('loading', 'retry');
      loader.disabled = true;
      loader.textContent = '正在准备推荐流…';
      $('recSource').textContent = getMode() === 'all' ? 'B 站个性化推荐 · 全部分区' : 'B 站个性化推荐 · 音乐分区';
      renderHint('正在获取你的推荐…');
    }

    function append(feed, items) {
      if (current !== feed || !items?.length) return;
      const start = state.recommendations.length;
      for (const track of items) {
        // The platform may itself label a chart item in a normal feed batch.
        // Keep those labels confined to the separate guest chart as well.
        if (!feed.chart && isChartItem(track)) continue;
        const key = track.bvid || `${track.title}:${track.up}`;
        if (feed.keys.has(key)) continue;
        feed.keys.add(key);
        state.recommendations.push(track);
      }
      if (state.recommendations.length === start || feed.renderPending) return;
      // Continue receiving pages during a gesture. Paint the accumulated
      // suffix once, then measure the actual new height before prefetching.
      feed.renderPending = true;
      const render = () => {
        if (feed !== current) return;
        feed.renderPending = false;
        renderCards(start);
        if (feed.recheck) { feed.recheck = false; recheck?.(); }
      };
      if (root.BiuPlayerSheetMotion?.afterMotion) root.BiuPlayerSheetMotion.afterMotion(render);
      else render();
    }

    // 画像搜索有独立的分页游标。慢搜索既不能占用平台分页锁，也不能覆盖已出现的卡片。
    async function addProfileMatches(feed, base) {
      if (feed.matching || base.length < 4) return;
      feed.matching = true;
      try {
        const suggestions = await profiles.recommend(feed.profilePage, [...feed.keys]);
        feed.profilePage += 3;
        if (feed === current && suggestions?.length) append(feed, root.BiuRecommendation.blend(base, suggestions));
      } catch (error) {
        if (feed === current) console.error('画像补充推荐加载失败', error);
      } finally {
        feed.matching = false;
      }
    }

    function loadRanking(feed) {
      return api.ranking({ signal: feed.controller.signal }).then((tracks) => {
        if (feed === current) {
          state.ranking = tracks;
          onRanking(tracks);
        }
        return tracks;
      }).catch((error) => {
        if (feed === current) console.error('音乐区排行加载失败', error);
        return [];
      });
    }

    async function fetchPage(feed, initial) {
      if (initial) {
        feed.strict = await profiles.isStrict();
        if (feed !== current) return;
        if (feed.strict) $('recSource').textContent = '自定义画像 · 严格匹配';
        else feed.ranking = loadRanking(feed);
      }
      const exclude = [...feed.keys];
      const onBatch = (tracks) => append(feed, tracks);
      if (feed.strict) {
        const tracks = await profiles.recommend(feed.profilePage, exclude, onBatch);
        feed.profilePage += 3;
        onBatch(tracks);
        return;
      }
      const seedBvids = [...state.recommendations.slice(-6), ...getSeeds()]
        .filter((track) => track?.bvid && !track.isLive).map((track) => track.bvid);
      const page = state.recommendFreshIdx;
      const start = state.recommendations.length;
      let error;
      try {
        const tracks = await api.recommendMusic(page, initial ? 15 : 30, getMode(), {
          signal: feed.controller.signal, exclude, seedBvids, onBatch, isChartItem,
          onPageAdvance(next) {
            if (feed === current) state.recommendFreshIdx = Math.max(state.recommendFreshIdx, next);
          },
        });
        onBatch(tracks);
      } catch (cause) { error = cause; }
      if (feed !== current) return;
      state.recommendFreshIdx = Math.max(state.recommendFreshIdx, page + 1);
      const base = state.recommendations.slice(start);
      if (base.length) {
        profiles.observeFeed(base);
        addProfileMatches(feed, base);
        return;
      }
      // 仅确认是游客且首屏无推荐时才显示整张热榜。绝不以热榜作为种子，也不拼接到推荐页。
      if (initial && await isGuest() && feed === current) {
        const ranking = await feed.ranking;
        if (feed !== current) return;
        if (ranking.length && await isGuest() && feed === current) {
          feed.chart = true;
          onBatch(ranking);
          $('recSource').textContent = '音乐区热榜';
          return;
        }
      }
      if (error) throw error;
    }

    function request(feed, initial) {
      if (feed.pending) return feed.pending;
      const endUpdatePause = root.BiuAppUpdates?.beginRecommendation?.();
      const loader = $('recLoader');
      loader.classList.remove('retry');
      loader.classList.add('loading');
      loader.disabled = true;
      if (!initial) loader.textContent = '正在加载更多推荐…';
      const start = state.recommendations.length;
      let failure;
      feed.pending = fetchPage(feed, initial).catch((error) => {
        if (feed !== current) return;
        failure = error;
        console.error('加载推荐失败', error);
      }).finally(() => {
        endUpdatePause?.();
        if (feed !== current) return;
        feed.pending = null;
        loader.classList.remove('loading');
        if (state.recommendations.length === start) {
          // 空页、整页重复和网络异常都保留可操作的入口。抑制惯性滚动在失败后连续发请求。
          feed.retryAt = Date.now() + 1500;
          loader.disabled = false;
          loader.classList.add('retry');
          loader.textContent = feed.strict && !failure ? '继续查找匹配视频' : '点击重试';
          if (!start) {
            const hint = feed.strict && !failure ? '当前推荐范围暂无匹配此画像的视频，可继续加载或调整标签'
              : (failure?.message || '暂未获取到推荐，请稍后重试');
            renderHint(hint);
          }
          return;
        }
        feed.retryAt = 0;
        if (feed.chart) {
          loader.textContent = '当前显示音乐区热榜';
          return;
        }
        if (!feed.strict) $('recSource').textContent = `个性化推荐 · ${getMode() === 'all' ? '全部分区' : '音乐分区'} · 兴趣画像`;
        loader.textContent = '向下滚动加载更多';
        // 请求期间用户可能已经滑到底。提交新卡片后再量一次，仅有实际新增时继续预取。
        if (api.hasBridge) {
          if (feed.renderPending) feed.recheck = true;
          else recheck?.();
        }
      });
      return feed.pending;
    }

    function load(force = false) {
      if (!force && current) {
        if (current.pending) return current.pending;
        if (state.recommendations.length || current.strict) return;
      }
      const cursor = force ? 0 : state.recommendFreshIdx;
      reset();
      state.recommendFreshIdx = cursor;
      current = { controller: new AbortController(), keys: new Set(), profilePage: 0 };
      return request(current, true);
    }

    function more(manual = true) {
      if (!api.hasBridge || !current || current.chart || (!manual && Date.now() < current.retryAt)) return;
      if (current.pending) return current.pending;
      if (current.renderPending) { current.recheck = true; return; }
      if (!state.recommendations.length && !current.strict) return load();
      return request(current, false);
    }

    async function reconnect() {
      const feed = current;
      if (!feed || feed.chart || document.body.dataset.view !== 'library') return;
      // 断网时发出的请求可能在网络恢复后才报错。仅重试仍在首页展示的失败页。
      if (feed.pending) await feed.pending;
      if (current === feed && feed.retryAt && document.visibilityState !== 'hidden'
          && document.body.dataset.view === 'library') return more();
    }

    return {
      load, more, reset, reconnect,
      bind(view) { recheck = bindScroll(view, $('recLoader'), more); },
    };
  }
  root.BiuRecommendationFeed = { create, bindScroll };
})(window);
