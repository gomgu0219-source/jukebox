// 주크박스 동기화 로직 (브라우저와 node 양쪽에서 동작하는 순수 함수 모음)
//
// 방 상태(rooms/{roomId} 문서) 구조
// {
//   hostId:    방장 uid
//   queue:     [{ key, videoId, title }]   key는 같은 영상을 두 번 넣어도 구분하기 위한 고유값
//   index:     지금 재생 중인 곡의 queue 위치 (-1이면 정지)
//   startedAt: 현재 곡의 0초 지점이 서버 시각으로 언제였는지 (ms)
//   paused:    일시정지 여부
//   pausedPos: 일시정지한 위치 (초)
//   repeat:    'off' | 'all' | 'one'
//   playId:    재생 위치가 바뀔 때마다 1씩 증가 (곡 전환 중복 방지용)
//   failed:    재생할 수 없는 곡의 key 목록 (자동으로 건너뜀)
// }

export const REPEAT_MODES = ['off', 'all', 'one'];
export const MAX_QUEUE = 200;

// 모든 사람에게 똑같이 재생 불가능한 유튜브 오류 코드
// 2: 잘못된 ID, 100: 삭제/비공개, 101·150: 퍼가기 금지
export const UNPLAYABLE_ERRORS = [2, 100, 101, 150];

const ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function parseYouTubeId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;
  if (ID_RE.test(s)) return s;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') {
    id = u.pathname.slice(1).split('/')[0];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') {
      id = u.searchParams.get('v');
    } else {
      const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([^/?#]+)/);
      if (m) id = m[2];
    }
  }
  return id && ID_RE.test(id) ? id : null;
}

// 링크에 재생목록(list=)이 있으면 그 ID. 믹스(RD...)도 포함
export function parseYouTubeList(input) {
  if (typeof input !== 'string') return null;
  let u;
  try {
    const s = input.trim();
    u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  if (host !== 'youtube.com' && host !== 'youtu.be') return null;
  const list = u.searchParams.get('list');
  return list && /^[A-Za-z0-9_-]{10,}$/.test(list) ? list : null;
}

const ALPHABET ='abcdefghijkmnpqrstuvwxyz23456789';

export function randomId(length = 10) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

// 방 꾸미기 기본값 (테마별 기본 배경색)
export const THEME_BG = { dark: '#24484f', light: '#fbe8da' };
export const DEFAULT_THEME = { mode: 'light', accent: '#64a2ad', bg: THEME_BG.light, bgImage: '' };
// 예전 기본색으로 저장된 방은 새 기본 디자인으로 보여 줌
const OLD_DEFAULTS = { accent: ['#4ea1ff', '#55a9a8'], bg: ['#16161a', '#f4f4f6', '#1a2e33', '#fbfbfa'] };

const COLOR_RE = /^#[0-9a-f]{6}$/i;
const IMAGE_RE = /^https:\/\/[^\s"'()\\<>]+$/;
const UPLOAD_RE = /^upload:[a-z0-9]{4,16}$/;   // 방에 직접 올린 배경 이미지 (backgrounds 문서)

// 참가자가 다음 곡으로 넘길 수 있게 되기까지 기본 대기 시간 (곡 길이를 모를 때)
export const DEFAULT_ADVANCE_MS = 60000;

// 방장(만든 사람) 또는 공동 방장인지
export function isHostOf(room, uid) {
  if (!room || !uid) return false;
  return room.hostId === uid || (Array.isArray(room.coHosts) && room.coHosts.includes(uid));
}

// 무작위 순서 (지금 곡은 맨 앞에 둠). rand는 0~1 난수 함수
export function shuffledOrder(queue, currentKey, rand) {
  const rest = queue.map((t) => t.key).filter((k) => k !== currentKey);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return currentKey && queue.some((t) => t.key === currentKey) ? [currentKey, ...rest] : rest;
}

// 방장이 넣은 꾸미기 값을 안전한 값으로 정리
export function sanitizeTheme(t) {
  let x = t || {};
  const isOldColor = (v, list) => !v || list.includes(String(v).toLowerCase());
  // 예전 기본 디자인(어두운 모드 + 기본색) 그대로인 방은 새 기본 디자인 사용. 배경 이미지는 유지
  if (x.mode === 'dark' && isOldColor(x.accent, OLD_DEFAULTS.accent) && isOldColor(x.bg, ['#16161a', '#1a2e33'])) x = { ...DEFAULT_THEME, bgImage: x.bgImage };
  const mode = x.mode === 'dark' ? 'dark' : 'light';
  return {
    mode,
    accent: COLOR_RE.test(x.accent || '') && !OLD_DEFAULTS.accent.includes(x.accent.toLowerCase()) ? x.accent.toLowerCase() : DEFAULT_THEME.accent,
    bg: COLOR_RE.test(x.bg || '') && !OLD_DEFAULTS.bg.includes(x.bg.toLowerCase()) ? x.bg.toLowerCase() : THEME_BG[mode],
    bgImage: typeof x.bgImage === 'string' && x.bgImage.length <= 500 && (IMAGE_RE.test(x.bgImage.trim()) || UPLOAD_RE.test(x.bgImage.trim())) ? x.bgImage.trim() : '',
  };
}

export function sanitizeMemo(memo) {
  return String(memo || '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

export function sanitizeRoomName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 30);
}

export function initialRoom(hostId) {
  return {
    hostId,
    name: '',
    saved: false,
    coHosts: [],
    advanceAfter: DEFAULT_ADVANCE_MS,
    theme: { ...DEFAULT_THEME },
    queue: [],
    index: -1,
    startedAt: 0,
    paused: true,
    pausedPos: 0,
    repeat: 'all',
    playId: 0,
    failed: [],
  };
}

// 지금 재생되어야 할 위치(초)
export function expectedPosition(state, now) {
  if (!state || state.index < 0) return 0;
  if (state.paused) return state.pausedPos || 0;
  return Math.max(0, (now - state.startedAt) / 1000);
}

// start부터 dir 방향으로 재생 가능한 곡을 찾는다. 없으면 -1
export function findPlayable(queue, failed, start, dir, wrap) {
  const n = queue.length;
  if (!n) return -1;
  let i = start;
  for (let step = 0; step < n; step++) {
    if (i >= n) {
      if (!wrap) return -1;
      i = 0;
    } else if (i < 0) {
      if (!wrap) return -1;
      i = n - 1;
    }
    if (!failed.includes(queue[i].key)) return i;
    i += dir;
  }
  return -1;
}

function startAt(state, index, now) {
  if (index < 0) {
    return { ...state, index: -1, startedAt: 0, paused: true, pausedPos: 0, playId: state.playId + 1, advanceAfter: DEFAULT_ADVANCE_MS };
  }
  return { ...state, index, startedAt: now, paused: false, pausedPos: 0, playId: state.playId + 1, advanceAfter: now + DEFAULT_ADVANCE_MS };
}

// 상태 변경. 항상 새 객체를 돌려준다.
export function reduce(state, action, now) {
  const s = { ...state, queue: state.queue || [], failed: state.failed || [] };
  const wrap = s.repeat !== 'off';

  switch (action.type) {
    case 'ended': {
      const cur = s.queue[s.index];
      if (s.repeat === 'one' && cur && !s.failed.includes(cur.key)) return startAt(s, s.index, now);
      return startAt(s, findPlayable(s.queue, s.failed, s.index + 1, 1, wrap), now);
    }

    case 'error': {
      const cur = s.queue[s.index];
      if (!cur || cur.key !== action.key) return s;
      const failed = s.failed.includes(cur.key) ? s.failed : [...s.failed, cur.key];
      const next = { ...s, failed };
      return startAt(next, findPlayable(s.queue, failed, s.index + 1, 1, wrap), now);
    }

    case 'next':
      return startAt(s, findPlayable(s.queue, s.failed, s.index + 1, 1, wrap), now);

    case 'prev': {
      if (s.index >= 0 && expectedPosition(s, now) > 3) return startAt(s, s.index, now);
      const i = findPlayable(s.queue, s.failed, s.index - 1, -1, wrap);
      return startAt(s, i >= 0 ? i : s.index, now);
    }

    case 'play': {
      const i = action.index;
      if (i < 0 || i >= s.queue.length) return s;
      const key = s.queue[i].key;
      return startAt({ ...s, failed: s.failed.filter((k) => k !== key) }, i, now);
    }

    case 'togglePause': {
      if (s.index < 0) {
        const i = findPlayable(s.queue, [], 0, 1, false);
        return startAt({ ...s, failed: [] }, i, now);
      }
      if (s.paused) {
        const startedAt = now - (s.pausedPos || 0) * 1000;
        return { ...s, paused: false, startedAt, playId: s.playId + 1, advanceAfter: startedAt + DEFAULT_ADVANCE_MS };
      }
      return { ...s, paused: true, pausedPos: expectedPosition(s, now), playId: s.playId + 1 };
    }

    case 'add': {
      if (s.queue.length >= MAX_QUEUE) return s;
      const queue = [...s.queue, action.item];
      const next = { ...s, queue };
      if (s.index < 0) return startAt(next, queue.length - 1, now);
      return next;
    }

    case 'addMany': {
      const room = MAX_QUEUE - s.queue.length;
      const items = action.items.slice(0, Math.max(0, room));
      if (!items.length) return s;
      const queue = [...s.queue, ...items];
      const next = { ...s, queue };
      if (s.index < 0) return startAt(next, s.queue.length, now);
      return next;
    }

    case 'remove': {
      const idx = s.queue.findIndex((t) => t.key === action.key);
      if (idx < 0) return s;
      const queue = s.queue.filter((_, i) => i !== idx);
      const failed = s.failed.filter((k) => k !== action.key);
      const next = { ...s, queue, failed };
      if (idx < s.index) return { ...next, index: s.index - 1 };
      if (idx > s.index) return next;
      // 지금 재생 중인 곡을 지운 경우: 그 자리의 다음 곡으로 넘어감
      if (s.paused) {
        const i = findPlayable(queue, failed, idx, 1, wrap);
        return i < 0 ? startAt(next, -1, now) : { ...next, index: i, pausedPos: 0, playId: s.playId + 1 };
      }
      return startAt(next, findPlayable(queue, failed, idx, 1, wrap), now);
    }

    case 'move': {
      const idx = s.queue.findIndex((t) => t.key === action.key);
      const to = idx + action.dir;
      if (idx < 0 || to < 0 || to >= s.queue.length) return s;
      const queue = [...s.queue];
      [queue[idx], queue[to]] = [queue[to], queue[idx]];
      let index = s.index;
      if (s.index === idx) index = to;
      else if (s.index === to) index = idx;
      return { ...s, queue, index };
    }

    case 'repeat': {
      const i = REPEAT_MODES.indexOf(s.repeat);
      return { ...s, repeat: REPEAT_MODES[(i + 1) % REPEAT_MODES.length] };
    }

    case 'seek': {
      if (s.index < 0) return s;
      const pos = Math.max(0, Number(action.pos) || 0);
      if (s.paused) return { ...s, pausedPos: pos, playId: s.playId + 1 };
      const startedAt = now - pos * 1000;
      return { ...s, startedAt, playId: s.playId + 1, advanceAfter: startedAt + DEFAULT_ADVANCE_MS };
    }

    // 곡 길이를 알게 되면 참가자가 넘길 수 있는 시점을 '곡이 끝나기 5초 전'으로 정함
    case 'setAdvance':
      if (s.playId !== action.playId || s.paused) return s;
      return { ...s, advanceAfter: action.at };

    case 'moveTo': {
      const from = s.queue.findIndex((t) => t.key === action.key);
      const to = Math.max(0, Math.min(s.queue.length - 1, Number(action.to)));
      if (from < 0 || from === to || !Number.isInteger(to)) return s;
      const curKey = s.index >= 0 && s.queue[s.index] ? s.queue[s.index].key : null;
      const queue = [...s.queue];
      const [item] = queue.splice(from, 1);
      queue.splice(to, 0, item);
      return { ...s, queue, index: curKey ? queue.findIndex((t) => t.key === curKey) : s.index };
    }

    case 'shuffle': {
      const order = action.order || [];
      const byKey = new Map(s.queue.map((t) => [t.key, t]));
      if (order.length !== s.queue.length || !order.every((k) => byKey.has(k)) || new Set(order).size !== order.length) return s;
      const curKey = s.index >= 0 && s.queue[s.index] ? s.queue[s.index].key : null;
      const queue = order.map((k) => byKey.get(k));
      return { ...s, queue, index: curKey ? queue.findIndex((t) => t.key === curKey) : s.index };
    }

    // 같은 영상이 여러 번 있으면 하나만 남김 (지금 곡은 지우지 않음)
    case 'dedupe': {
      const cur = s.index >= 0 ? s.queue[s.index] : null;
      const seen = new Set(cur ? [cur.videoId] : []);
      const queue = s.queue.filter((t) => {
        if (cur && t.key === cur.key) return true;
        if (seen.has(t.videoId)) return false;
        seen.add(t.videoId);
        return true;
      });
      if (queue.length === s.queue.length) return s;
      const keep = new Set(queue.map((t) => t.key));
      return { ...s, queue, failed: s.failed.filter((k) => keep.has(k)), index: cur ? queue.findIndex((t) => t.key === cur.key) : s.index };
    }

    case 'removeCoHost':
      return { ...s, coHosts: (s.coHosts || []).filter((u) => u !== action.uid) };

    // 방장 넘기기: 공동 방장 중 한 명에게. 원래 방장은 공동 방장이 됨
    case 'transferHost': {
      const co = s.coHosts || [];
      if (!co.includes(action.uid)) return s;
      return { ...s, hostId: action.uid, coHosts: [...co.filter((u) => u !== action.uid), s.hostId] };
    }

    case 'clear':
      return startAt({ ...s, queue: [], failed: [] }, -1, now);

    // 삭제 취소: 삭제 전 대기열로 되돌림. 지금 재생 중인 곡은 끊지 않고,
    // 멈춰 있으면(전체 삭제 뒤) 삭제 전에 듣던 곡을 처음부터 재생
    case 'restoreQueue': {
      const queue = (action.queue || []).slice(0, MAX_QUEUE);
      if (!queue.length) return s;
      const keys = new Set(queue.map((t) => t.key));
      const next = { ...s, queue, failed: s.failed.filter((k) => keys.has(k)) };
      const cur = s.index >= 0 ? s.queue[s.index] : null;
      if (cur) {
        const i = queue.findIndex((t) => t.key === cur.key);
        if (i >= 0) return { ...next, index: i };
        return startAt(next, Math.min(s.index, queue.length - 1), now);
      }
      const want = action.index;
      return Number.isInteger(want) && want >= 0 && want < queue.length ? startAt(next, want, now) : { ...next, index: -1 };
    }

    case 'setTheme':
      return { ...s, theme: sanitizeTheme(action.theme) };

    case 'save': {
      const name = sanitizeRoomName(action.name);
      if (!name) return s;
      return { ...s, name, saved: true };
    }

    case 'setMemo': {
      const memo = sanitizeMemo(action.memo);
      const queue = s.queue.map((t) => (t.key === action.key ? { ...t, memo } : t));
      return { ...s, queue };
    }

    case 'setTitle': {
      const queue = s.queue.map((t) => (t.key === action.key ? { ...t, title: action.title } : t));
      return { ...s, queue };
    }

    default:
      return s;
  }
}

// 바뀐 필드만 뽑는다 (Firestore update용)
export function diffPatch(before, after) {
  const patch = {};
  for (const k of Object.keys(after)) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) patch[k] = after[k];
  }
  return patch;
}

// 재생 위치를 강제로 옮길지 (옮길 때마다 소리가 잠깐 끊기므로 꼭 필요할 때만)
// drift: 내 위치 - 맞춰야 할 위치(초), sincePlayMs: 재생이 (다시) 시작된 뒤 지난 시간, sinceSeekMs: 마지막으로 옮긴 뒤 지난 시간
export const RESYNC_SMALL = 3;     // 이보다 적게 어긋나면 그대로 둠
export const RESYNC_BIG = 8;       // 이보다 많이 어긋나면 바로 맞춤
export const RESYNC_SETTLE_MS = 5000;  // 재생 시작·버퍼링 직후, 옮긴 직후에는 이만큼 기다림
export function shouldResync({ drift, sincePlayMs, sinceSeekMs }) {
  const d = Math.abs(drift);
  if (d > RESYNC_BIG) return true;
  if (d <= RESYNC_SMALL) return false;
  return sincePlayMs >= RESYNC_SETTLE_MS && sinceSeekMs >= RESYNC_SETTLE_MS;
}
