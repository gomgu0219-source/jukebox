import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, signInAnonymously, onAuthStateChanged, GoogleAuthProvider, linkWithPopup, signInWithPopup,
  signInWithCredential, signOut,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, doc, setDoc, getDoc, getDocFromServer, onSnapshot, runTransaction, serverTimestamp,
  collection, query, where, getDocs, deleteDoc, updateDoc, writeBatch, arrayUnion, deleteField, Timestamp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import {
  getDatabase, ref as dbRef, set as dbSet, onValue, onDisconnect, serverTimestamp as dbNow,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';
import { firebaseConfig } from './config.js';
import {
  parseYouTubeId, parseYouTubeList, randomId, initialRoom, expectedPosition, reduce, diffPatch, UNPLAYABLE_ERRORS,
  sanitizeTheme, sanitizeMemo, sanitizeRoomName, THEME_BG, DEFAULT_THEME, isHostOf, shuffledOrder, shouldResync,
} from './logic.js';

// ───────── 설정값 ─────────
const SYNC_TOLERANCE = 1.5;   // 이 초 이상 어긋나면 위치를 맞춤
const SYNC_INTERVAL = 2000;   // 위치 확인 주기(ms)
const CLOCK_INTERVAL = 10 * 60 * 1000;
const ONE_TIME_ROOM_MS = 12 * 3600 * 1000; // 저장 안 한 방은 마지막 사용 후 12시간 뒤 자동 삭제
// 유튜브 공식 '개인정보 보호 강화 모드' 플레이어 (광고가 나오더라도 맞춤 광고가 아님)
const YT_HOST = 'https://www.youtube-nocookie.com';
const REPEAT_LABEL = { off: '반복: 끔', all: '반복: 전체', one: '반복: 한 곡' };

const $ = (id) => document.getElementById(id);
const el = {};
for (const id of [
  'status', 'lobby', 'room', 'roomInfo', 'roomCode', 'hostBadge', 'copyLink', 'createRoom', 'startListening',
  'nowPlaying', 'hostControls', 'prevBtn', 'pauseBtn', 'nextBtn', 'repeatBtn', 'muteBtn', 'volume', 'addForm',
  'urlInput', 'addBtn', 'listLoader', 'guestNote', 'queue', 'queueCount', 'toast', 'roomName', 'saveToggle',
  'themeToggle', 'savedRooms', 'saveForm', 'saveName', 'saveCancel', 'themePanel', 'themeMode', 'themeAccent',
  'themeBg', 'themeImage', 'themeFile', 'themeReset', 'themeClose', 'clearQueue', 'queueTools', 'shuffleBtn',
  'dragHint', 'undoBtn', 'dupRoom', 'timeCur', 'timeDur', 'seekBar', 'accountName', 'loginBtn', 'logoutBtn',
  'cohostToggle', 'cohostPanel', 'inviteBtn', 'cohostClose', 'cohostList', 'restartBtn', 'presence',
  'nickBtn', 'queueSection', 'lockBtn', 'lockForm', 'lockInput', 'lockSubmit',
]) el[id] = $(id);

// 입장 암호: 한글·영어·숫자 등 30자까지, 앞뒤 공백 제거
const normCode = (v) => String(v || '').normalize('NFC').trim().slice(0, 30);
// 새로고침 뒤에 보여 줄 안내
function flashLater(text) { try { sessionStorage.setItem('gomgu.flash', text); } catch {} }

// ───────── 상태 ─────────
let auth, db, rdb, uid, roomId, roomRef, userRef;
let room = null;          // 서버에서 받은 최신 상태
let local = null;         // 서버 응답 전에 미리 적용한 다음 곡 상태
let clockOffset = 0;      // 서버 시각 - 내 시각 (ms)
let player = null;
let playerReady = false;
let started = true;       // 들어오면 바로 재생 시도
let autoMuted = false;    // 브라우저가 소리 있는 자동재생을 막아 음소거로 재생 중인지
let soundUnlocked = false; // 화면을 한 번이라도 눌렀는지 (누른 뒤에는 소리 재생 가능)
let autoplayCheck = null;
let loadedKey = null;     // 플레이어에 올라가 있는 곡의 key
let endedFor = -1;        // 같은 곡 종료를 두 번 처리하지 않기 위함
let errorFor = '';
let localRetries = 0;
let playStartedAt = 0;    // 재생이 (다시) 시작된 시각 (버퍼링 직후 바로 위치를 옮기지 않기 위함)
let lastSeekAt = 0;       // 마지막으로 위치를 옮긴 시각
let userData = {};        // users/{uid} 문서 (저장·참가한 방 목록)
let queueDirty = false;
let memos = {};           // 곡 key → 메모 (방장·공동 방장만 읽고 쓸 수 있는 별도 문서)
let memoRef = null;
// 대기열 보기 방식 (목록·앨범·메모만) — 이 브라우저에만 기억
let queueView = 'list';
// 삭제 취소용: 지우기 전 대기열 (이 브라우저에서만, 최근 20번)
const undoStack = [];
try { queueView = localStorage.getItem('gomgu.queueView') || 'list'; } catch {}
let seeking = false;
const durations = {};     // 곡 key → 실제 곡 길이(초). 광고 길이와 헷갈리지 않도록 본 영상 재생 중에만 기록

const serverNow = () => Date.now() + clockOffset;
const isHost = () => isHostOf(room, uid);
const isOwner = () => !!room && room.hostId === uid;
const current = () => (local && (!room || local.playId > room.playId) ? local : room);

function setStatus(text) { el.status.textContent = text; }

let toastTimer;
function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3500);
}

const fmt = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

// ───────── 시작 ─────────
async function main() {
  const app = initializeApp(firebaseConfig);
  db = getFirestore(app);
  auth = getAuth(app);
  try { rdb = getDatabase(app); } catch (e) { console.warn('접속자 표시 사용 불가', e); }

  // 저장된 로그인(구글 등)을 먼저 확인하고, 없을 때만 익명 로그인
  // (바로 익명 로그인하면 저장된 구글 로그인을 새 익명 사용자가 덮어씀)
  const user = await new Promise((resolve) => {
    const stop = onAuthStateChanged(auth, (u) => {
      stop();
      if (u) { resolve(u); return; }
      signInAnonymously(auth).then((c) => resolve(c.user)).catch((e) => { console.error(e); resolve(null); });
    });
  });
  if (!user) {
    setStatus('로그인에 실패했습니다. 잠시 뒤 새로고침해 주세요.');
    return;
  }
  uid = user.uid;
  userRef = doc(db, 'users', uid);
  showAccount(user);
  setupAccount();

  syncClock();
  setInterval(syncClock, CLOCK_INTERVAL);
  await loadUser();

  const params = new URLSearchParams(location.hash.slice(1));
  roomId = params.get('room');
  if (roomId) openRoom(roomId, params.get('cohost'));
  else showLobby();
  try {
    const f = sessionStorage.getItem('gomgu.flash');
    if (f) { sessionStorage.removeItem('gomgu.flash'); toast(f); }
  } catch {}

  window.addEventListener('hashchange', () => location.reload());
}

// 서버 시각과 내 컴퓨터 시각 차이를 잼 (모두가 같은 위치를 재생하기 위함)
async function syncClock() {
  try {
    const ref = doc(db, 'clock', uid);
    const t0 = Date.now();
    await setDoc(ref, { t: serverTimestamp() });
    const t1 = Date.now();
    const snap = await getDocFromServer(ref);
    clockOffset = snap.data().t.toMillis() - (t0 + t1) / 2;
  } catch (e) {
    console.warn('시각 동기화 실패', e);
  }
}

// ───────── 계정 (구글 로그인) ─────────
function showAccount(user) {
  const google = user.providerData.some((p) => p.providerId === 'google.com');
  el.accountName.textContent = google ? (user.displayName || user.email || '로그인됨') : '';
  el.loginBtn.hidden = google;
  el.logoutBtn.hidden = !google;
}

function setupAccount() {
  el.loginBtn.onclick = async () => {
    const provider = new GoogleAuthProvider();
    try {
      // 지금 쓰던 익명 계정에 구글을 연결 → 방장 권한·저장 목록이 그대로 유지됨
      await linkWithPopup(auth.currentUser, provider);
      toast('구글 계정에 연결했습니다. 이제 다른 기기에서도 같은 계정으로 쓸 수 있습니다.');
      showAccount(auth.currentUser);
    } catch (e) {
      if (e.code === 'auth/credential-already-in-use') {
        // 이미 다른 기기에서 연결한 구글 계정 → 그 계정으로 전환
        const cred = GoogleAuthProvider.credentialFromError(e);
        try {
          if (cred) await signInWithCredential(auth, cred);
          else await signInWithPopup(auth, provider);
          location.reload();
        } catch (e2) {
          console.error(e2);
          toast('로그인하지 못했습니다.');
        }
      } else if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') {
        console.error(e);
        toast('로그인하지 못했습니다. (' + (e.code || '오류') + ')');
      }
    }
  };
  el.logoutBtn.onclick = async () => {
    if (!confirm('로그아웃할까요? 이 브라우저는 새 익명 사용자로 바뀝니다.')) return;
    await signOut(auth);
    location.reload();
  };
}

// ───────── 내 목록 (users/{uid}) ─────────
async function loadUser() {
  try {
    const snap = await getDoc(userRef);
    userData = snap.exists() ? snap.data() : {};
  } catch (e) {
    console.warn('내 정보 불러오기 실패', e);
    userData = {};
  }
  // 예전 버전에서 이 브라우저에만 저장해 둔 목록을 계정으로 옮김
  try {
    const old = JSON.parse(localStorage.getItem('jukebox-bookmarks') || '[]');
    if (Array.isArray(old) && old.length) {
      const merged = mergeBookmarks(userData.bookmarks || [], old);
      await setDoc(userRef, { bookmarks: merged }, { merge: true });
      userData.bookmarks = merged;
      localStorage.removeItem('jukebox-bookmarks');
    }
  } catch { /* 무시 */ }
}

function mergeBookmarks(a, b) {
  const out = [...a];
  for (const x of b) if (x && x.id && !out.some((y) => y.id === x.id)) out.push({ id: String(x.id), name: sanitizeRoomName(x.name) });
  return out.slice(0, 100);
}
const bookmarks = () => (Array.isArray(userData.bookmarks) ? userData.bookmarks : []);
const bookmarkOf = (id) => bookmarks().find((b) => b.id === id);
async function setBookmarks(list) {
  userData.bookmarks = list.slice(0, 100);
  await setDoc(userRef, { bookmarks: userData.bookmarks }, { merge: true });
}

// ───────── 로비 ─────────
function showLobby() {
  setStatus('');
  el.lobby.hidden = false;
  el.createRoom.onclick = async () => {
    el.createRoom.disabled = true;
    const id = randomId();
    try {
      // 방 만들기는 계정당 30초에 한 번 (보안 규칙에서 확인)
      const batch = writeBatch(db);
      batch.set(userRef, { lastRoomAt: serverTimestamp() }, { merge: true });
      batch.set(doc(db, 'rooms', id), {
        ...initialRoom(uid),
        createdAt: serverTimestamp(),
        expiresAt: Timestamp.fromMillis(Date.now() + ONE_TIME_ROOM_MS),
      });
      await batch.commit();
      location.hash = 'room=' + id;
    } catch (e) {
      console.error(e);
      toast(e.code === 'permission-denied' ? '방은 30초에 한 번만 만들 수 있습니다. 잠시 뒤 다시 눌러 주세요.' : '방을 만들지 못했습니다.');
      el.createRoom.disabled = false;
    }
  };
  loadSavedRooms();
  cleanupOneTimeRooms();
}

async function loadSavedRooms() {
  el.savedRooms.replaceChildren();
  const rows = []; // { id, name, mine }
  try {
    const snap = await getDocs(query(collection(db, 'rooms'), where('hostId', '==', uid), where('saved', '==', true)));
    snap.forEach((d) => rows.push({ id: d.id, name: d.data().name || d.id, mine: true }));
  } catch (e) {
    console.warn('저장한 방 불러오기 실패', e);
  }
  for (const b of bookmarks()) {
    if (!rows.some((r) => r.id === b.id)) rows.push({ id: b.id, name: b.name || b.id, mine: false });
  }
  if (!rows.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '저장한 방이 없습니다.';
    el.savedRooms.append(li);
    return;
  }
  for (const r of rows) {
    const li = document.createElement('li');
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = r.name;
    const tag = document.createElement('span');
    tag.className = 'note';
    tag.textContent = r.mine ? '내 방' : '참가';
    const actions = document.createElement('span');
    actions.className = 'actions';
    actions.append(
      smallBtn('입장', '이 방으로 들어가기', () => { location.hash = 'room=' + r.id; }),
      r.mine
        ? smallBtn('삭제', '이 방 삭제', async () => {
          if (!confirm(`'${r.name}' 방을 삭제할까요? 참가자 모두에게서 사라지며 되돌릴 수 없습니다.`)) return;
          try {
            await deleteRoomData(r.id);
            li.remove();
          } catch { toast('삭제하지 못했습니다.'); }
        })
        : smallBtn('목록에서 빼기', '내 목록에서만 제거', async () => {
          await setBookmarks(bookmarks().filter((b) => b.id !== r.id)).catch(() => {});
          li.remove();
        }),
    );
    li.append(title, tag, actions);
    el.savedRooms.append(li);
  }
}

async function deleteRoomData(id) {
  for (const col of ['memos', 'backgrounds', 'invites', 'roomLocks']) await deleteDoc(doc(db, col, id)).catch(() => {});
  await deleteDoc(doc(db, 'rooms', id));
}

// 저장하지 않은 1회용 방 정리 (자동 삭제가 늦을 때를 대비해 내가 만든 방만 직접 확인)
async function cleanupOneTimeRooms() {
  try {
    const snap = await getDocs(query(collection(db, 'rooms'), where('hostId', '==', uid), where('saved', '==', false)));
    const now = Date.now();
    snap.forEach((d) => {
      const data = d.data();
      const exp = data.expiresAt ? data.expiresAt.toMillis() : (data.createdAt ? data.createdAt.toMillis() + ONE_TIME_ROOM_MS : now);
      if (exp < now) deleteRoomData(d.id).catch(() => {});
    });
  } catch (e) {
    console.warn('1회용 방 정리 실패', e);
  }
}

// ───────── 방 ─────────
// 입장 암호가 걸린 방이면 먼저 암호를 확인
async function openRoom(id, cohostCode) {
  setStatus('방에 연결하는 중…');
  const ref = doc(db, 'rooms', id);
  const canRead = async () => {
    try { await getDocFromServer(ref); return true; }
    catch (e) { if (e.code === 'permission-denied') return false; throw e; }
  };
  try {
    if (!(await canRead())) {
      // 공동 방장 초대 링크로 왔으면 암호 없이 공동 방장 등록부터 시도
      if (cohostCode) {
        roomRef = ref;
        await claimCoHost(cohostCode);
        cohostCode = null;
      }
      if (!(await canRead())) { showLockForm(id); return; }
    }
  } catch (e) {
    console.error(e);
    setStatus('방에 연결하지 못했습니다. 잠시 뒤 새로고침해 주세요.');
    return;
  }
  enterRoom(id, cohostCode);
}

function showLockForm(id) {
  setStatus('');
  el.lockForm.hidden = false;
  el.lockInput.focus();
  el.lockForm.onsubmit = async (e) => {
    e.preventDefault();
    const code = normCode(el.lockInput.value);
    if (!code) { toast('암호를 입력해 주세요.'); return; }
    el.lockSubmit.disabled = true;
    try {
      // 암호가 맞을 때만 저장됨 (보안 규칙에서 확인)
      await setDoc(doc(db, 'members', id + '_' + uid), { code });
      location.reload();
    } catch (err) {
      console.warn(err);
      toast(err.code === 'permission-denied' ? '암호가 맞지 않습니다.' : '확인하지 못했습니다. 다시 시도해 주세요.');
      el.lockSubmit.disabled = false;
      el.lockInput.select();
    }
  };
}

function enterRoom(id, cohostCode) {
  roomRef = doc(db, 'rooms', id);
  memoRef = doc(db, 'memos', id);
  el.roomCode.textContent = id;
  el.roomInfo.hidden = false;
  setStatus('방에 연결하는 중…');

  let claimTried = false;
  let enteredLockVer = null;
  let presenceStarted = false;
  onSnapshot(roomRef, (snap) => {
    if (!snap.exists()) {
      setStatus('방을 찾을 수 없습니다. 링크를 다시 확인해 주세요. (저장하지 않은 방은 12시간 뒤 사라집니다)');
      el.room.hidden = true;
      return;
    }
    room = snap.data();
    // 입장 암호가 바뀌거나 생기거나 없어지면 새로고침 (암호 확인·접속자 목록을 다시 맞춤)
    const lv = room.lockVer || '';
    if (enteredLockVer === null) enteredLockVer = lv;
    else if (lv !== enteredLockVer) { location.reload(); return; }
    if (local && room.playId >= local.playId) local = null;
    setStatus('');
    el.room.hidden = false;
    applyState();
    if (!presenceStarted) { presenceStarted = true; startPresence(); }
    if (cohostCode && !claimTried) { claimTried = true; claimCoHost(cohostCode); }
  }, (e) => {
    console.error(e);
    if (e.code === 'permission-denied') {
      // 암호가 바뀌어 더 이상 볼 수 없음 → 다시 암호 입력 화면으로
      setStatus('입장 암호가 바뀌었습니다. 다시 확인하는 중…');
      setTimeout(() => location.reload(), 800);
      return;
    }
    setStatus('연결이 끊겼습니다. 다시 연결하는 중…');
  });

  // 방장·공동 방장이 되면 메모 구독
  let memoSub = null;
  setInterval(() => {
    if (memoSub || !isHost()) return;
    memoSub = onSnapshot(memoRef, (snap) => {
      memos = (snap.exists() && snap.data().items) || {};
      const s = current();
      if (s) render(s);
    }, (e) => { console.warn('메모 불러오기 실패', e); memoSub = null; });
  }, 1000);

  // 저장 안 한 방: 방장이 들어와 있는 동안 자동 삭제 시각을 계속 뒤로 미룸
  const keepAlive = () => {
    if (!room || !isOwner() || room.saved) return;
    const exp = room.expiresAt ? room.expiresAt.toMillis() : 0;
    if (exp - Date.now() < ONE_TIME_ROOM_MS - 3600 * 1000) {
      updateDoc(roomRef, { expiresAt: Timestamp.fromMillis(Date.now() + ONE_TIME_ROOM_MS) }).catch(() => {});
    }
  };
  setInterval(keepAlive, 10 * 60 * 1000);
  setTimeout(keepAlive, 5000);

  setupControls();
  createPlayer();
  setInterval(syncLoop, SYNC_INTERVAL);
  setInterval(updateProgress, 500);
  setInterval(updateFade, 150);
}

// ───────── 접속자 (닉네임) ─────────
function myNick() {
  const user = auth.currentUser;
  return sanitizeRoomName(userData.nickname || (user && user.displayName) || '').slice(0, 20) || '손님 ' + uid.slice(0, 4);
}
let presenceRef = null;
// 접속자 목록 위치: 암호가 걸린 방은 암호를 아는 사람만 찾을 수 있는 주소를 씀
async function presenceKey() {
  if (!room || room.locked !== true) return roomId;
  let code = '';
  try {
    const snap = isHost() ? await getDoc(doc(db, 'roomLocks', roomId)) : await getDoc(doc(db, 'members', roomId + '_' + uid));
    code = (snap.exists() && snap.data().code) || '';
  } catch (e) { console.warn('암호 확인 실패', e); }
  if (!code) return null;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(roomId + '\n' + code));
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return roomId + '_' + hex.slice(0, 24);
}
async function startPresence() {
  el.nickBtn.textContent = '닉네임: ' + myNick();
  el.nickBtn.onclick = async () => {
    const v = prompt('곰구박스에서 쓸 닉네임 (20자까지)', myNick());
    if (v === null) return;
    const nick = sanitizeRoomName(v).slice(0, 20);
    if (!nick) return;
    userData.nickname = nick;
    setDoc(userRef, { nickname: nick }, { merge: true }).catch(() => {});
    el.nickBtn.textContent = '닉네임: ' + nick;
    if (presenceRef) dbSet(presenceRef, { name: nick, at: dbNow() }).catch(() => {});
  };
  if (!rdb) { el.presence.textContent = ''; return; }
  const key = await presenceKey();
  if (!key) { el.presence.textContent = ''; return; }
  presenceRef = dbRef(rdb, `presence/${key}/${uid}`);
  // 연결될 때마다 내 이름을 올리고, 창을 닫거나 연결이 끊기면 서버가 자동으로 지움
  onValue(dbRef(rdb, '.info/connected'), (snap) => {
    if (snap.val() !== true) return;
    onDisconnect(presenceRef).remove().then(() => dbSet(presenceRef, { name: myNick(), at: dbNow() })).catch((e) => console.warn('접속 표시 실패', e));
  });
  onValue(dbRef(rdb, `presence/${key}`), (snap) => {
    const list = Object.values(snap.val() || {}).map((p) => (p && typeof p.name === 'string' ? p.name : '?'));
    el.presence.textContent = list.length ? `접속 ${list.length}명 · ${list.join(', ')}` : '';
  }, (e) => console.warn('접속자 불러오기 실패', e));
}

// ───────── 곡 전환 페이드 (곡 끝 3초 서서히 작게, 곡 시작 2초 서서히 크게) ─────────
const FADE_OUT = 3;
const FADE_IN = 2;
let fadeFactor = 1;
let lastSentVolume = -1;
function updateFade() {
  const s = current();
  let f = 1;
  if (s && s.index >= 0 && !s.paused) {
    const pos = expectedPosition(s, serverNow());
    const dur = trackDuration(s);
    if (pos < FADE_IN) f = Math.min(f, pos / FADE_IN);
    if (dur && dur - pos < FADE_OUT) f = Math.min(f, Math.max(0, (dur - pos) / FADE_OUT));
  }
  fadeFactor = Math.max(0, Math.min(1, f));
  setPlayerVolume();
}
function setPlayerVolume() {
  if (!playerReady) return;
  const v = Math.round(+el.volume.value * fadeFactor);
  if (v !== lastSentVolume) { lastSentVolume = v; player.setVolume(v); }
}

// 초대 링크로 들어온 사람을 공동 방장으로 등록
async function claimCoHost(code) {
  const clean = () => { history.replaceState(null, '', location.pathname + location.search + '#room=' + roomId); };
  if (isHost()) { clean(); return; }
  try {
    const user = auth.currentUser;
    const name = sanitizeRoomName((user && (user.displayName || user.email)) || '참가자 ' + uid.slice(0, 4));
    const batch = writeBatch(db);
    batch.set(doc(db, 'claims', roomId + '_' + uid), { code: String(code).slice(0, 40) });
    batch.update(roomRef, { coHosts: arrayUnion(uid), ['coHostNames.' + uid]: name });
    await batch.commit();
    await setBookmarks([{ id: roomId, name: sanitizeRoomName(room && room.name) || roomId }, ...bookmarks().filter((b) => b.id !== roomId)]).catch(() => {});
    toast('공동 방장이 되었습니다.');
  } catch (e) {
    console.warn('공동 방장 등록 실패', e);
    toast('초대 링크가 만료되었거나 잘못되었습니다. 방장에게 새 링크를 받아 주세요.');
  }
  clean();
}

function setupControls() {
  el.copyLink.onclick = async () => {
    const link = location.origin + location.pathname + '#room=' + roomId;
    try { await navigator.clipboard.writeText(link); toast('링크를 복사했습니다.'); }
    catch { toast(link); }
  };

  // 화면 아무 곳이나 처음 누르면 소리 켜기 (자동재생이 막혔을 때)
  const unlock = () => {
    soundUnlocked = true;
    if (!autoMuted) return;
    autoMuted = false;
    el.startListening.hidden = true;
    applyVolume();
    applyState();
  };
  document.addEventListener('pointerdown', unlock, true);
  document.addEventListener('keydown', unlock, true);
  el.startListening.onclick = unlock;

  el.prevBtn.onclick = () => dispatch({ type: 'prev' });
  el.nextBtn.onclick = () => dispatch({ type: 'next' });
  el.pauseBtn.onclick = () => dispatch({ type: 'togglePause' });
  el.repeatBtn.onclick = () => dispatch({ type: 'repeat' });
  el.restartBtn.onclick = () => dispatch({ type: 'seek', pos: 0 });

  // 재생 위치 바 (방장만 움직일 수 있음)
  el.seekBar.addEventListener('input', () => { seeking = true; showProgress(+el.seekBar.value / 1000 * trackDuration(current()), trackDuration(current())); });
  el.seekBar.addEventListener('change', () => {
    const dur = trackDuration(current());
    seeking = false;
    if (dur) dispatch({ type: 'seek', pos: (+el.seekBar.value / 1000) * dur });
  });

  for (const b of document.querySelectorAll('#viewToggle [data-view]')) {
    b.onclick = () => {
      queueView = b.dataset.view;
      try { localStorage.setItem('gomgu.queueView', queueView); } catch {}
      render(current());
    };
  }

  el.addForm.onsubmit = async (e) => {
    e.preventDefault();
    const raw = el.urlInput.value;
    const videoId = parseYouTubeId(raw);
    const listId = parseYouTubeList(raw);
    if (!videoId && !listId) { toast('유튜브 링크를 인식하지 못했습니다.'); return; }
    el.urlInput.value = '';

    // 재생목록·믹스 링크면 곡을 하나씩 꺼내서 대기열에 넣음
    if (listId) {
      el.addBtn.disabled = true;
      setStatus('재생목록을 불러오는 중…');
      const ids = await expandPlaylist(listId);
      setStatus(ids.length ? `제목 불러오는 중… (${ids.length}곡)` : '');
      if (ids.length) {
        const titles = await fetchTitles(ids);
        setStatus('');
        el.addBtn.disabled = false;
        dispatch({ type: 'addMany', items: ids.map((id, i) => ({ key: randomId(8), videoId: id, title: titles[i] })) });
        toast(`재생목록에서 ${ids.length}곡을 추가했습니다.`);
        return;
      }
      el.addBtn.disabled = false;
      if (!videoId) { toast('재생목록을 불러오지 못했습니다.'); return; }
      toast('재생목록을 불러오지 못해 이 곡만 추가합니다.');
    }
    const title = await fetchTitle(videoId);
    dispatch({ type: 'add', item: { key: randomId(8), videoId, title } });
  };

  // 방 저장
  el.saveToggle.onclick = () => {
    el.themePanel.hidden = true;
    el.cohostPanel.hidden = true;
    el.saveForm.hidden = !el.saveForm.hidden;
    if (!el.saveForm.hidden) { el.saveName.value = (room && room.name) || (bookmarkOf(roomId) || {}).name || ''; el.saveName.focus(); }
  };
  el.saveCancel.onclick = () => { el.saveForm.hidden = true; };
  el.saveForm.onsubmit = async (e) => {
    e.preventDefault();
    const name = sanitizeRoomName(el.saveName.value);
    if (!name) { toast('방 이름을 입력해 주세요.'); return; }
    try {
      if (isOwner()) {
        await dispatch({ type: 'save', name });
        await updateDoc(roomRef, { expiresAt: deleteField() }); // 저장한 방은 자동 삭제 안 함
      } else {
        await setBookmarks([{ id: roomId, name }, ...bookmarks().filter((b) => b.id !== roomId)]);
        render(current());
      }
      el.saveForm.hidden = true;
      toast('방을 저장했습니다. 첫 화면의 저장한 방 목록에서 다시 들어올 수 있습니다.');
    } catch (err) {
      console.warn(err);
      toast('저장하지 못했습니다.');
    }
  };

  // 꾸미기
  el.themeToggle.onclick = () => {
    el.saveForm.hidden = true;
    el.cohostPanel.hidden = true;
    el.themePanel.hidden = !el.themePanel.hidden;
    if (!el.themePanel.hidden) fillThemeForm(sanitizeTheme(room && room.theme));
  };
  el.themeClose.onclick = () => { el.themePanel.hidden = true; applyTheme(sanitizeTheme(room && room.theme)); };
  el.themeMode.onchange = () => { el.themeBg.value = THEME_BG[el.themeMode.value]; previewTheme(); };
  el.themeAccent.oninput = previewTheme;
  el.themeBg.oninput = previewTheme;
  el.themeImage.onchange = previewTheme;
  el.themeReset.onclick = () => { fillThemeForm(DEFAULT_THEME); previewTheme(); };
  el.themeFile.onchange = uploadBackground;
  el.themePanel.onsubmit = async (e) => {
    e.preventDefault();
    const theme = readThemeForm();
    if (el.themeImage.value.trim() && !theme.bgImage) toast('이미지 주소는 https로 시작하는 링크만 쓸 수 있습니다.');
    await dispatch({ type: 'setTheme', theme });
    el.themePanel.hidden = true;
  };

  // 공동 방장
  el.cohostToggle.onclick = () => {
    el.saveForm.hidden = true;
    el.themePanel.hidden = true;
    el.cohostPanel.hidden = !el.cohostPanel.hidden;
  };
  el.cohostClose.onclick = () => { el.cohostPanel.hidden = true; };
  el.inviteBtn.onclick = async () => {
    const code = randomId(16);
    try {
      await setDoc(doc(db, 'invites', roomId), { code });
      const link = location.origin + location.pathname + '#room=' + roomId + '&cohost=' + code;
      try { await navigator.clipboard.writeText(link); toast('초대 링크를 복사했습니다. 공동 방장에게만 보내 주세요.'); }
      catch { toast(link); }
    } catch (e) {
      console.warn(e);
      toast('초대 링크를 만들지 못했습니다.');
    }
  };

  // 볼륨 (각자 개별, 이 브라우저에만 저장)
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('jukebox-volume')); } catch { /* 저장소 사용 불가 */ }
  if (saved) { el.volume.value = saved.volume; muted = !!saved.muted; }
  el.volume.oninput = () => { muted = false; applyVolume(); };
  el.muteBtn.onclick = () => { muted = !muted; applyVolume(); };
  applyVolume();

  // 입장 암호 (방장만)
  el.lockBtn.onclick = async () => {
    if (!isOwner()) return;
    const lockRef = doc(db, 'roomLocks', roomId);
    let cur = '';
    try { if (room.locked === true) { const snap = await getDoc(lockRef); cur = (snap.exists() && snap.data().code) || ''; } }
    catch (e) { console.warn(e); }
    const v = prompt('입장 암호 (한글·영어·숫자, 30자까지)\n처음 들어오는 사람은 이 암호를 입력해야 들어올 수 있습니다.\n암호를 바꾸면 이미 들어와 있던 참가자도 새 암호를 다시 입력해야 합니다.\n비우고 확인하면 암호를 없앱니다.', cur);
    if (v === null) return;
    const code = normCode(v);
    if (code === cur) return;
    try {
      const batch = writeBatch(db);
      if (code) {
        batch.set(lockRef, { code });
        batch.update(roomRef, { locked: true, lockVer: randomId(8) });
      } else {
        batch.update(roomRef, { locked: false, lockVer: randomId(8) });
        batch.delete(lockRef);
      }
      flashLater(code ? '입장 암호를 설정했습니다.' : '입장 암호를 없앴습니다.');
      await batch.commit();
    } catch (e) {
      console.warn(e);
      flashLater('');
      toast('입장 암호를 바꾸지 못했습니다.');
    }
  };

  // 방 복제: 곡·메모·꾸미기·반복 설정·입장 암호만 새 방으로. 공동 방장·초대 링크·참가자는 복사하지 않음
  el.dupRoom.onclick = async () => {
    const s = current();
    if (!s || !isHost()) return;
    if (!confirm('이 방을 복제할까요?\n곡·메모·꾸미기·입장 암호만 새 방으로 복사되고, 공동 방장과 초대 링크는 복사되지 않습니다.')) return;
    el.dupRoom.disabled = true;
    const id = randomId();
    try {
      const batch = writeBatch(db);
      batch.set(userRef, { lastRoomAt: serverTimestamp() }, { merge: true });
      batch.set(doc(db, 'rooms', id), {
        ...initialRoom(uid),
        createdAt: serverTimestamp(),
        expiresAt: Timestamp.fromMillis(Date.now() + ONE_TIME_ROOM_MS),
      });
      await batch.commit();
      const newRef = doc(db, 'rooms', id);
      const theme = sanitizeTheme(s.theme);
      // 올린 배경 이미지는 새 방 쪽에도 복사
      if (theme.bgImage.startsWith('upload:')) {
        const data = await backgroundUrl(theme.bgImage);
        if (data) await setDoc(doc(db, 'backgrounds', id), { data });
        else theme.bgImage = '';
      }
      const name = s.saved && s.name ? sanitizeRoomName(s.name + ' 복사본') : '';
      // 입장 암호도 그대로 복사
      let lock = '';
      if (room && room.locked === true) {
        const ls = await getDoc(doc(db, 'roomLocks', roomId));
        lock = (ls.exists() && ls.data().code) || '';
        if (lock) await setDoc(doc(db, 'roomLocks', id), { code: lock });
      }
      await updateDoc(newRef, {
        ...(lock ? { locked: true, lockVer: randomId(8) } : {}),
        queue: s.queue.map((t) => ({ ...t })),
        theme,
        repeat: s.repeat,
        ...(name ? { name, saved: true, expiresAt: deleteField() } : {}),
      });
      const items = {};
      for (const t of s.queue) if (memos[t.key]) items[t.key] = memos[t.key];
      if (Object.keys(items).length) await setDoc(doc(db, 'memos', id), { items });
      toast('방을 복제했습니다. 새 방으로 이동합니다.');
      setTimeout(() => { location.hash = 'room=' + id; }, 800);
    } catch (e) {
      console.error(e);
      toast(e.code === 'permission-denied' ? '방은 30초에 한 번만 만들 수 있습니다. 잠시 뒤 다시 눌러 주세요.' : '방을 복제하지 못했습니다.');
      el.dupRoom.disabled = false;
    }
  };
  el.undoBtn.onclick = () => {
    const snap = undoStack.pop();
    if (!snap) return;
    // 지운 뒤에 새로 넣은 곡은 그대로 뒤에 남김
    const s = current();
    const keys = new Set(snap.queue.map((t) => t.key));
    const added = s ? s.queue.filter((t) => !keys.has(t.key)) : [];
    dispatch({ type: 'restoreQueue', queue: [...snap.queue, ...added], index: snap.index });
    toast('지운 곡을 되돌렸습니다.');
    render(current());
  };
  el.clearQueue.onclick = () => {
    if (!confirm('대기열의 곡을 모두 지울까요?')) return;
    rememberForUndo();
    dispatch({ type: 'clear' });
  };
  el.shuffleBtn.onclick = () => {
    const s = current();
    if (!s || s.queue.length < 2) return;
    const curKey = s.index >= 0 && s.queue[s.index] ? s.queue[s.index].key : null;
    dispatch({ type: 'shuffle', order: shuffledOrder(s.queue, curKey, Math.random) });
  };
}

let muted = false;
function applyVolume() {
  el.muteBtn.textContent = muted ? '🔇' : '🔊';
  try { localStorage.setItem('jukebox-volume', JSON.stringify({ volume: +el.volume.value, muted })); } catch { /* 무시 */ }
  if (!playerReady) return;
  lastSentVolume = -1;
  setPlayerVolume();
  if (muted || autoMuted) player.mute(); else player.unMute();
}

// 소리 있는 자동재생이 막혔는지 확인: 잠시 뒤에도 재생이 안 되면 음소거로 재생하고 '소리 켜기' 안내
function checkAutoplay() {
  if (soundUnlocked || autoMuted || autoplayCheck) return;
  autoplayCheck = setTimeout(() => {
    autoplayCheck = null;
    const s = current();
    if (soundUnlocked || !playerReady || !s || s.index < 0 || s.paused) return;
    if (player.getPlayerState() === YT.PlayerState.PLAYING) return;
    autoMuted = true;
    el.startListening.hidden = false;
    applyVolume();
    player.playVideo();
  }, 2500);
}

async function fetchTitle(videoId) {
  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 4000);
    const url = 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + videoId);
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return '';
    return (await res.json()).title || '';
  } catch {
    return ''; // 제목은 재생될 때 플레이어에서 다시 가져옴
  }
}

// 여러 곡 제목을 동시에 6개씩 가져옴
async function fetchTitles(ids) {
  const out = new Array(ids.length).fill('');
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const i = next++;
      out[i] = await fetchTitle(ids[i]);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

// ───────── 꾸미기 ─────────
function fillThemeForm(t) {
  el.themeMode.value = t.mode;
  el.themeAccent.value = t.accent;
  el.themeBg.value = t.bg;
  el.themeImage.value = t.bgImage.startsWith('upload:') ? '' : t.bgImage;
  el.themeImage.dataset.upload = t.bgImage.startsWith('upload:') ? t.bgImage : '';
  el.themeImage.placeholder = el.themeImage.dataset.upload ? '(올린 이미지 사용 중 — 주소를 넣으면 바뀝니다)' : 'https://… (비워 두면 없음)';
}
function readThemeForm() {
  const typed = el.themeImage.value.trim();
  const bgImage = typed || el.themeImage.dataset.upload || '';
  return sanitizeTheme({ mode: el.themeMode.value, accent: el.themeAccent.value, bg: el.themeBg.value, bgImage });
}
function previewTheme() { applyTheme(readThemeForm()); }

// 이미지 파일을 줄여서(최대 1600px, JPEG) 방에 저장
async function uploadBackground() {
  const file = el.themeFile.files && el.themeFile.files[0];
  el.themeFile.value = '';
  if (!file) return;
  if (!/^image\//.test(file.type)) { toast('이미지 파일만 올릴 수 있습니다.'); return; }
  try {
    const img = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    let data = '';
    for (const q of [0.82, 0.7, 0.55, 0.4]) {
      data = canvas.toDataURL('image/jpeg', q);
      if (data.length < 900000) break;
    }
    if (data.length >= 900000) { toast('이미지가 너무 큽니다. 더 작은 이미지를 골라 주세요.'); return; }
    await setDoc(doc(db, 'backgrounds', roomId), { data });
    const marker = 'upload:' + randomId(8);
    bgCache.set(marker, data);
    el.themeImage.value = '';
    el.themeImage.dataset.upload = marker;
    el.themeImage.placeholder = '(올린 이미지 사용 중 — 주소를 넣으면 바뀝니다)';
    previewTheme();
    toast('이미지를 올렸습니다. 적용을 누르면 모두에게 보입니다.');
  } catch (e) {
    console.warn(e);
    toast('이미지를 올리지 못했습니다.');
  }
}

const bgCache = new Map();
let appliedTheme = '';
async function backgroundUrl(marker) {
  if (bgCache.has(marker)) return bgCache.get(marker);
  try {
    const snap = await getDoc(doc(db, 'backgrounds', roomId));
    const data = snap.exists() && typeof snap.data().data === 'string' && snap.data().data.startsWith('data:image/') ? snap.data().data : '';
    bgCache.set(marker, data);
    return data;
  } catch {
    return '';
  }
}
// 강조색 위 글자색: 밝은 강조색이면 어두운 글자, 어두우면 흰 글자
function onAccent(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18 ? '#234449' : '#fbe8da';
}
async function applyTheme(t) {
  const key = JSON.stringify(t);
  if (key === appliedTheme) return;
  appliedTheme = key;
  const root = document.documentElement;
  root.dataset.mode = t.mode;
  root.style.setProperty('--accent', t.accent);
  root.style.setProperty('--on-accent', onAccent(t.accent));
  root.style.setProperty('--bg', t.bg);
  let url = t.bgImage;
  if (url.startsWith('upload:')) url = await backgroundUrl(url);
  if (key !== appliedTheme) return; // 그 사이 다른 테마로 바뀜
  // sanitizeTheme에서 따옴표·괄호·공백이 없는 https 주소만 통과시킴. 올린 이미지는 data:image/jpeg;base64
  // 배경 이미지는 흐림 효과를 위해 body::before 에 그림 (CSS 변수로 전달)
  root.style.setProperty('--bg-image', url ? `url("${url}")` : 'none');
  document.body.classList.toggle('has-image', !!url);
}

// 재생목록의 영상 ID 목록을 유튜브 플레이어로 읽어 옴 (재생은 하지 않음)
// 유튜브 규정상 플레이어는 보이는 크기(200x200)로 잠깐 표시됨
function expandPlaylist(listId) {
  return new Promise((resolve) => {
    if (!(window.YT && YT.Player)) { resolve([]); return; }
    const box = el.listLoader;
    const holder = document.createElement('div');
    box.replaceChildren(holder);
    box.hidden = false;
    let done = false;
    let poll;
    let helper;
    const finish = (ids) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      try { helper.destroy(); } catch { /* 무시 */ }
      box.replaceChildren();
      box.hidden = true;
      resolve(ids || []);
    };
    helper = new YT.Player(holder, {
      host: YT_HOST,
      width: 200,
      height: 200,
      playerVars: { listType: 'playlist', list: listId, autoplay: 0, controls: 0, origin: location.origin },
      events: {
        onReady: () => {
          let tries = 0;
          poll = setInterval(() => {
            const ids = helper.getPlaylist && helper.getPlaylist();
            if (ids && ids.length) finish(ids.filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id)));
            else if (++tries > 30) finish([]);
          }, 300);
        },
        onError: () => finish([]),
      },
    });
    setTimeout(() => finish([]), 15000);
  });
}

// 방 상태 변경. guard가 있으면 그 사이 다른 사람이 이미 바꿨을 때 아무것도 하지 않음
async function dispatch(action, guard) {
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) return;
      const s = snap.data();
      if (guard && s.playId !== guard.playId) return;
      const patch = diffPatch(s, reduce(s, action, serverNow()));
      if (Object.keys(patch).length) tx.update(roomRef, patch);
    });
    return true;
  } catch (e) {
    console.warn('상태 변경 실패', action, e);
    if (!guard) toast('조작이 반영되지 않았습니다. 다시 시도해 주세요.');
    return false;
  }
}

// ───────── 유튜브 플레이어 ─────────
function createPlayer() {
  const make = () => {
    player = new YT.Player('player', {
      host: YT_HOST,
      width: '100%',
      height: '100%',
      playerVars: { controls: 0, disablekb: 1, playsinline: 1, rel: 0, origin: location.origin },
      events: {
        onReady: () => { playerReady = true; applyVolume(); applyState(); },
        onStateChange: onPlayerState,
        onError: onPlayerError,
      },
    });
  };
  if (window.YT && window.YT.Player) make();
  else window.onYouTubeIframeAPIReady = make;
}

function onPlayerState(e) {
  const s = current();
  if (e.data === YT.PlayerState.ENDED) handleEnded();
  if (e.data === YT.PlayerState.PLAYING) {
    localRetries = 0;
    playStartedAt = performance.now();
    const track = s && s.queue[s.index];
    const data = player.getVideoData() || {};
    const dur = player.getDuration() || 0;
    if (track && data.video_id === track.videoId && dur > 0) {
      durations[track.key] = dur;
      // 방장 화면: 참가자가 곡을 넘길 수 있는 시점을 '곡이 끝나기 5초 전'으로 기록
      if (isHost() && room && room.playId === s.playId && !s.paused) {
        const at = Math.round(s.startedAt + Math.max(10, dur - 5) * 1000);
        if (Math.abs((room.advanceAfter || 0) - at) > 2000) dispatch({ type: 'setAdvance', playId: s.playId, at }, { playId: s.playId });
      }
    }
    // 제목을 못 가져온 곡은 방장 화면에서 재생될 때 채워 넣음
    if (isHost() && track && !track.title && data.title) dispatch({ type: 'setTitle', key: track.key, title: data.title });
  }
}

function handleEnded() {
  const s = current();
  if (!s || s.index < 0 || s.paused) return;
  const track = s.queue[s.index];
  const data = player.getVideoData() || {};
  // 이전 곡의 '끝남' 신호가 다음 곡을 불러온 뒤에 늦게 들어오는 경우 무시
  // (곡이 중간에 하나씩 건너뛰어지던 원인)
  if (!track || (data.video_id && data.video_id !== track.videoId)) return;
  const dur = trackDuration(s) || (data.video_id === track.videoId ? player.getDuration() || 0 : 0);
  const exp = expectedPosition(s, serverNow());
  if (!dur && exp < 20) { // 길이를 아직 모르는데 막 시작한 곡 → 잘못된 신호
    player.seekTo(exp, true);
    player.playVideo();
    return;
  }
  // 내 화면만 일찍 끝난 경우: 다른 사람 위치에 맞춰 다시 재생
  if (dur && exp < dur - 5) {
    player.seekTo(exp, true);
    player.playVideo();
    return;
  }
  if (endedFor === s.playId) return;
  endedFor = s.playId;
  advance(s, { type: 'ended' });
}

function onPlayerError(e) {
  const s = current();
  const track = s && s.queue[s.index];
  if (!track) return;
  const code = e.data;
  console.warn('유튜브 재생 오류', code, track.videoId);
  const tag = track.key + ':' + s.playId;

  // 일시적인 오류일 수 있으므로 같은 곡은 먼저 두 번까지 다시 시도
  if (errorFor !== tag) { errorFor = tag; localRetries = 0; }
  if (localRetries < 2) {
    localRetries++;
    setTimeout(() => { loadedKey = null; applyState(); }, 1500);
    return;
  }

  // 방 전체에서 건너뛰는 건 방장 화면에서도 재생이 안 될 때만
  // (참가자 한 명의 브라우저 문제로 모두의 곡이 지워지지 않게)
  if (UNPLAYABLE_ERRORS.includes(code) && isHost()) {
    toast(`재생할 수 없는 영상이라 건너뜁니다. (오류 ${code})`);
    advance(s, { type: 'error', key: track.key });
  } else {
    toast(`이 기기에서 이 곡을 재생하지 못했습니다. (오류 ${code})`);
  }
}

// 다음 곡으로: 내 화면에는 바로 적용하고, 서버에는 한 사람만 반영되도록 보냄
// 참가자는 곡이 끝날 시점이 지나야 넘길 수 있으므로(보안 규칙) 반영될 때까지 잠시 간격을 두고 다시 시도
function advance(s, action) {
  local = reduce(s, action, serverNow());
  applyState();
  let tries = 0;
  const send = async () => {
    if (!room || room.playId !== s.playId) return;
    await dispatch(action, { playId: s.playId });
    if (room && room.playId === s.playId && ++tries < 30) setTimeout(send, 5000);
  };
  // 방장은 바로, 나머지는 조금 늦게 보내서 동시에 몰리지 않게 함
  setTimeout(send, isHost() ? 0 : 400 + Math.random() * 1200);
}

// 현재 상태를 화면과 플레이어에 반영
function applyState() {
  const s = current();
  if (!s) return;
  render(s);
  if (!playerReady || !started) return;

  const track = s.index >= 0 ? s.queue[s.index] : null;
  if (!track) {
    if (loadedKey) { player.stopVideo(); loadedKey = null; }
    return;
  }
  const exp = expectedPosition(s, serverNow());
  if (loadedKey !== track.key) {
    loadedKey = track.key;
    if (s.paused) player.cueVideoById({ videoId: track.videoId, startSeconds: exp });
    else { player.loadVideoById({ videoId: track.videoId, startSeconds: exp }); checkAutoplay(); }
    return;
  }
  keepInSync(s);
}

function trackDuration(s) {
  const track = s && s.queue[s.index];
  return (track && durations[track.key]) || 0;
}

function keepInSync(s) {
  const st = player.getPlayerState();
  const exp = expectedPosition(s, serverNow());
  const dur = trackDuration(s);
  if (s.paused) {
    if (st === YT.PlayerState.PLAYING || st === YT.PlayerState.BUFFERING) player.pauseVideo();
    // 대기 상태(CUED)에서 seekTo를 부르면 재생이 시작되므로 건너뜀
    if (st !== YT.PlayerState.CUED && Math.abs((player.getCurrentTime() || 0) - exp) > SYNC_TOLERANCE) player.seekTo(exp, true);
    return;
  }
  if (st === YT.PlayerState.BUFFERING) return;
  if (!dur || exp < dur - 1) {
    // 조금 어긋난 정도로는 옮기지 않음 (옮길 때마다 다시 불러오느라 소리가 끊김)
    const now = performance.now();
    const drift = (player.getCurrentTime() || 0) - exp;
    if (st === YT.PlayerState.PLAYING
      ? shouldResync({ drift, sincePlayMs: now - playStartedAt, sinceSeekMs: now - lastSeekAt })
      : Math.abs(drift) > SYNC_TOLERANCE) {
      lastSeekAt = now;
      player.seekTo(exp, true);
    }
  }
  const finished = st === YT.PlayerState.ENDED && dur && exp >= dur - 1;
  if (st !== YT.PlayerState.PLAYING && !finished) { player.playVideo(); checkAutoplay(); }
}

// 주기적으로 위치 확인 (탭이 백그라운드여도 동작)
function syncLoop() {
  const s = current();
  if (!s || !playerReady || !started || s.index < 0) return;
  if (loadedKey !== (s.queue[s.index] || {}).key) { applyState(); return; }
  const st = player.getPlayerState();
  const dur = trackDuration(s);
  // 곡 길이를 넘겼는데 종료 신호가 없었던 경우 (멈춰 있던 탭 등)
  if (!s.paused && dur && expectedPosition(s, serverNow()) > dur + 3 && st !== YT.PlayerState.ENDED) {
    handleEnded();
    return;
  }
  keepInSync(s);
}

// ───────── 재생 위치 표시 ─────────
function showProgress(pos, dur) {
  // 곡 길이를 아직 모를 때(듣기 시작 전 등)는 오래 비어 있던 방의 엉뚱한 시간이 보이지 않게 표시하지 않음
  el.timeCur.textContent = dur ? fmt(Math.min(pos, dur)) : '-:--';
  el.timeDur.textContent = dur ? fmt(dur) : '-:--';
}
function updateProgress() {
  const s = current();
  el.seekBar.disabled = !isHost() || !s || s.index < 0 || !trackDuration(s);
  if (seeking) return;
  if (!s || s.index < 0) { el.seekBar.value = 0; showProgress(0, 0); return; }
  const dur = trackDuration(s);
  const pos = expectedPosition(s, serverNow());
  el.seekBar.value = dur ? Math.min(1000, Math.round((pos / dur) * 1000)) : 0;
  showProgress(pos, dur);
}

// ───────── 화면 ─────────
function render(s) {
  const host = isHost();
  const owner = isOwner();
  el.hostBadge.hidden = !host;
  el.hostBadge.textContent = owner ? '방장' : '공동 방장';
  el.hostControls.hidden = !host;
  el.addForm.hidden = !host;
  el.guestNote.hidden = host;
  el.themeToggle.hidden = !host;
  el.cohostToggle.hidden = !owner;
  el.dupRoom.hidden = !host;
  el.lockBtn.hidden = !owner;
  el.lockBtn.textContent = room && room.locked === true ? '🔒 입장 암호' : '입장 암호';
  if (!owner) el.cohostPanel.hidden = true;
  if (!host) el.themePanel.hidden = true;
  el.queueTools.hidden = !host || !s.queue.length;
  el.queueSection.hidden = !host; // 대기열은 방장·공동 방장만 봄
  el.dragHint.hidden = !host || s.queue.length < 2;
  el.saveToggle.hidden = false;
  const bm = owner ? null : bookmarkOf(roomId);
  const savedName = owner ? (s.saved ? s.name : '') : (bm ? bm.name : (s.saved ? s.name : ''));
  el.saveToggle.textContent = (owner ? s.saved : !!bm) ? '이름 변경' : '방 저장';
  el.roomName.textContent = savedName;
  if (el.themePanel.hidden) applyTheme(sanitizeTheme(s.theme));
  el.repeatBtn.textContent = REPEAT_LABEL[s.repeat] || REPEAT_LABEL.all;
  el.pauseBtn.textContent = s.index >= 0 && !s.paused ? '⏸' : '▶';
  if (owner) renderCoHosts(s);

  const track = s.index >= 0 ? s.queue[s.index] : null;
  el.nowPlaying.textContent = track ? '♪ ' + (track.title || track.videoId) : '재생 중인 곡 없음';
  el.queueCount.textContent = s.queue.length ? `(${s.queue.length}곡)` : '';

  // 메모를 입력하는 중에는 목록을 다시 그리지 않음 (입력이 끊기지 않게)
  if (document.activeElement && document.activeElement.classList.contains('memo') && el.queue.contains(document.activeElement)) {
    queueDirty = true;
    return;
  }
  queueDirty = false;
  el.queue.dataset.view = queueView;
  el.undoBtn.hidden = !host || !undoStack.length;
  for (const b of document.querySelectorAll('#viewToggle [data-view]')) b.classList.toggle('active', b.dataset.view === queueView);
  el.queue.replaceChildren();
  if (!s.queue.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = host ? '위 입력칸에 유튜브 링크를 붙여 넣어 곡을 추가하세요.' : '대기열이 비어 있습니다.';
    el.queue.append(li);
    return;
  }
  s.queue.forEach((t, i) => {
    const li = document.createElement('li');
    const failed = s.failed.includes(t.key);
    if (i === s.index) li.classList.add('current');
    if (failed) li.classList.add('failed');

    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = i === s.index ? '▶' : String(i + 1);
    li.append(num);

    // 앨범 보기용 썸네일
    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.loading = 'lazy';
    thumb.alt = '';
    thumb.src = 'https://i.ytimg.com/vi/' + t.videoId + '/mqdefault.jpg';
    li.append(thumb);

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = t.title || t.videoId;

    if (host) {
      // 곡 앞 메모 (방장·공동 방장만 보임)
      // 긴 메모도 다 보이게 줄바꿈되며 높이가 늘어나는 칸
      const memo = document.createElement('textarea');
      memo.className = 'memo';
      memo.rows = 1;
      memo.maxLength = 40;
      memo.placeholder = '메모';
      memo.value = memos[t.key] || '';
      memo.title = '방장만 보이는 메모';
      const commit = () => {
        const v = sanitizeMemo(memo.value);
        if ((memos[t.key] || '') === v) return;
        memos[t.key] = v;
        li.classList.toggle('no-memo', !v);
        setDoc(memoRef, { items: { [t.key]: v } }, { merge: true }).catch((e) => {
          console.warn('메모 저장 실패', e);
          toast('메모를 저장하지 못했습니다.');
        });
      };
      const fit = () => { memo.style.height = 'auto'; memo.style.height = memo.scrollHeight + 'px'; };
      memo.addEventListener('input', fit);
      requestAnimationFrame(fit);
      memo.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); memo.blur(); } });
      memo.addEventListener('blur', () => { commit(); if (queueDirty) setTimeout(() => render(current()), 0); });
      if (!memo.value) li.classList.add('no-memo');
      // 메모를 위(크게), 곡 제목을 아래(작게)
      const text = document.createElement('div');
      text.className = 'text';
      text.append(memo, title);
      li.append(text);

      // 끌어다 놓기로 순서 바꾸기
      li.draggable = true;
      li.addEventListener('dragstart', (e) => {
        if (e.target !== li) return;
        e.dataTransfer.setData('text/plain', t.key);
        e.dataTransfer.effectAllowed = 'move';
        li.classList.add('dragging');
      });
      li.addEventListener('dragend', () => li.classList.remove('dragging'));
      li.addEventListener('dragover', (e) => { e.preventDefault(); li.classList.add('drop-target'); });
      li.addEventListener('dragleave', () => li.classList.remove('drop-target'));
      li.addEventListener('drop', (e) => {
        e.preventDefault();
        li.classList.remove('drop-target');
        const key = e.dataTransfer.getData('text/plain');
        if (key && key !== t.key) dispatch({ type: 'moveTo', key, to: i });
      });
    } else {
      li.append(title);
    }

    if (failed) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = '재생 불가';
      li.append(tag);
    }
    if (host) {
      const actions = document.createElement('span');
      actions.className = 'actions';
      actions.append(
        smallBtn('▶', '이 곡 재생', () => dispatch({ type: 'play', index: i })),
        smallBtn('🔗', '유튜브 링크 복사', async () => {
          const link = 'https://youtu.be/' + t.videoId;
          try { await navigator.clipboard.writeText(link); toast('링크를 복사했습니다.'); } catch { toast(link); }
        }),
        smallBtn('미리듣기', '유튜브 새 탭에서 열기 (방에는 영향 없음)', () => {
          window.open('https://www.youtube.com/watch?v=' + t.videoId, '_blank', 'noopener');
        }),
        smallBtn('↑', '위로', () => dispatch({ type: 'move', key: t.key, dir: -1 })),
        smallBtn('↓', '아래로', () => dispatch({ type: 'move', key: t.key, dir: 1 })),
        smallBtn('✕', '삭제', () => { rememberForUndo(); dispatch({ type: 'remove', key: t.key }); }),
      );
      li.append(actions);
    }
    el.queue.append(li);
  });
}

function rememberForUndo() {
  const s = current();
  if (!s || !s.queue.length) return;
  undoStack.push({ queue: s.queue.map((t) => ({ ...t })), index: s.index });
  if (undoStack.length > 20) undoStack.shift();
}

function renderCoHosts(s) {
  const list = Array.isArray(s.coHosts) ? s.coHosts : [];
  const names = s.coHostNames || {};
  el.cohostList.replaceChildren();
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '공동 방장이 없습니다.';
    el.cohostList.append(li);
    return;
  }
  for (const u of list) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'title';
    name.textContent = names[u] || u.slice(0, 6);
    const actions = document.createElement('span');
    actions.className = 'actions';
    actions.append(
      smallBtn('방장 넘기기', '이 사람을 방장으로', () => {
        if (!confirm(`'${name.textContent}'에게 방장을 넘길까요? 나는 공동 방장이 됩니다.`)) return;
        dispatch({ type: 'transferHost', uid: u });
      }),
      smallBtn('빼기', '공동 방장에서 제외', () => dispatch({ type: 'removeCoHost', uid: u })),
    );
    li.append(name, actions);
    el.cohostList.append(li);
  }
}

function smallBtn(text, title, onClick) {
  const b = document.createElement('button');
  b.className = 'btn small';
  b.textContent = text;
  b.title = title;
  b.onclick = onClick;
  return b;
}

main();
