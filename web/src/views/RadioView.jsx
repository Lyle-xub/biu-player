import React, { memo, useCallback, useMemo } from 'react';
import { peek, useSlice } from '../store.js';
import { fmtNum } from '../legacy/html.js';
import { GCard } from './LibraryGrids.jsx';

const liveBadge = <span className="badge"><span className="live-dot" />LIVE</span>;
const avatarSrc = (face) => (
  face && typeof window !== 'undefined' && typeof window.optimizedCoverUrl === 'function'
    ? window.optimizedCoverUrl(face, 128, 128) : face
);

const RadioCard = memo(function RadioCard({ room, index }) {
  const extraAttrs = useMemo(() => ({ 'data-station': index }), [index]);
  const cover = useMemo(() => (room.pic
    ? { type: 'img', src: room.pic, lazy: true }
    : { type: 'svg', html: window.coverSVG(room.seed || 1, 400) }), [room.pic, room.seed]);
  const handleClick = useCallback(() => {
    const rooms = peek('radio')?.rooms;
    if (rooms?.[index]) window.biuActions.setQueue(rooms, 'B 站直播电台', index);
  }, [index]);
  return (
    <GCard title={room.title}
      meta={`${fmtNum(room.online)} 人在听`}
      extraAttrs={extraAttrs}
      badge={liveBadge}
      cover={cover}
      onClick={handleClick} />
  );
});

/* 电台网格：DOM 与事件由组件拥有，controller 只 publish('radio', ...) 数据。 */
export function GridRadio() {
  const view = useSlice('view');
  const active = !view || view === 'radio';
  const data = useSlice('radio', active);
  return (
    <div className="grid" id="grid-radio">
      {data && (data.hint
        ? <div className="list-hint">{data.hint}</div>
        : data.rooms.map((room, i) => (
          <RadioCard key={`radio-${room.roomid}`} room={room} index={i} />
        )))}
    </div>
  );
}

/* 关注的主播 · 正在直播：整个 section（含 hidden 开关）由组件管理。 */
export function LiveFollows() {
  const view = useSlice('view');
  const active = !view || view === 'radio';
  const data = useSlice('radio.follows', active);
  const hidden = data ? data.hidden : true;
  return (
    <section className="sec" style={{ marginTop: 0 }} id="liveFollowsSec" hidden={hidden}>
      <h2>关注的主播<small>正在直播</small></h2>
      <div className="live-follows" id="liveFollows">
        {data && !data.hidden && data.rooms.map((room, i) => (
          <div className="lf-item" key={`lf-${room.roomid ?? i}`} data-lfi={i} title={room.title}
            onClick={() => window.biuActions.setQueue(data.rooms, '关注的主播 · 直播中', i)}>
            <span className="lf-ava">
              {room.face
                ? <img src={avatarSrc(room.face)} alt="" loading="lazy" decoding="async" />
                : <span style={{ display: 'contents' }} dangerouslySetInnerHTML={{ __html: window.coverSVG(30 + i * 2) }} />}
              <i></i>
            </span>
            <span className="lf-name">{room.up}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
