// 이 파일은 tools/build_page.py 가 생성합니다. 직접 고칠 때는 src/*.js 를 고치고 다시 빌드하세요.

// ─────────────────────────────────────────────────────────────
// 24시 바퀴벌레 긴급출동 — Firebase 무료 등급(Spark)용 페이지 스크립트
//   · 로그인: Firebase Auth(이메일/비밀번호). 화면에서는 아이디만 받고
//     내부에서 "<아이디>@<프로젝트 도메인>" 합성 이메일로 바꿔 로그인한다.
//   · 데이터: Realtime Database + database.rules.json (인증 필수, 역할별 분리)
//   · 평문 비밀번호는 어디에도 저장하지 않는다.
// ─────────────────────────────────────────────────────────────
firebase.initializeApp({
  apiKey: "AIzaSyAHU0tia2PKucx8rhXZ6D6R8OtLf5bMLEk",
  authDomain: "cockroach-a8822.firebaseapp.com",
  databaseURL: "https://cockroach-a8822-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "cockroach-a8822",
  storageBucket: "cockroach-a8822.firebasestorage.app",
  messagingSenderId: "811643267338",
  appId: "1:811643267338:web:bc72a1103574eb6462f2f3"
});
var DB = firebase.database();
var AUTH = firebase.auth();

// 로컬 점검(tests/)용 훅 — 페이지 로드 전에 window.__FB_EMULATOR 를 넣으면 에뮬레이터에 붙는다.
// 운영 페이지에서는 undefined 라 아무 일도 하지 않는다.
if (typeof window !== 'undefined' && window.__FB_EMULATOR) {
  if (window.__FB_EMULATOR.database) DB.useEmulator(window.__FB_EMULATOR.database[0], window.__FB_EMULATOR.database[1]);
  if (window.__FB_EMULATOR.auth) AUTH.useEmulator(window.__FB_EMULATOR.auth);
}

// 합성 이메일 도메인(아이디 + 이 도메인 = Firebase Auth 계정 이메일)
var EMAIL_DOMAIN = 'cockroach-a8822.firebaseapp.com';
var ROLE_LABEL = { master: '마스터', worker: '작업자', guest: '게스트' };
var BOOK_LOCAL_KEY = 'eseo_my_bookings';

// ── 전역
var CU = null;                 // 로그인한 직원 {key(=uid), uid, id, name, phone, role, status, workerStatus, coverAreas}
var ALL_BK = [];               // 마스터: 전체 예약 / 작업자: 내가 수락한 콜
var BK_FILTER = '', BK_PAGE = 0, BK_PER = 10;
var PEND = {};                 // 접수중(미수락) 콜
var UBK = null, UWK = null, UAL = null, UQ = null;
var CALL_TMR = null, AUDIO = null;
var LAST_CNT = -1, ALARM_MUTED = false;
var WK_LIST = [];              // 작업자 목록(마스터:users / 그 외:public/workers)
var MEMBERS = [];              // 마스터 회원관리용
var CUST_UID = null;           // 고객(익명 로그인) uid
var MY_CODE = {};              // bid → 예약번호
var PAGE_STACK = [];

// ── 공용 헬퍼
function loginEmail(id) {
  return String(id || '').trim().toLowerCase() + '@' + EMAIL_DOMAIN;
}
function validLoginId(id) {
  return /^[a-z0-9._-]{3,20}$/.test(String(id || '').trim().toLowerCase());
}
function errMsg(e) {
  var c = (e && e.code) || '';
  if (c === 'auth/wrong-password' || c === 'auth/invalid-login-credentials' || c === 'auth/user-not-found')
    return '아이디 또는 비밀번호가 틀렸습니다.';
  if (c === 'auth/invalid-email') return '아이디는 영문·숫자로 3~20자로 입력하세요.';
  if (c === 'auth/email-already-in-use') return '이미 사용 중인 아이디입니다.';
  if (c === 'auth/weak-password') return '비밀번호는 6자 이상이어야 합니다.';
  if (c === 'auth/network-request-failed') return '네트워크 오류입니다. 잠시 후 다시 시도하세요.';
  if (c === 'auth/too-many-requests') return '시도가 너무 많습니다. 잠시 후 다시 시도하세요.';
  if (c === 'auth/requires-recent-login') return '다시 로그인한 뒤 변경해 주세요.';
  if (c === 'PERMISSION_DENIED') return '권한이 없습니다.';
  return (e && (e.message || e.code)) ? String(e.message || e.code) : '알 수 없는 오류';
}
function nowMs() { return Date.now(); }

// ── 로그인 요청 한 줄 처리 ─────────────────────────────────
// 익명 가입과 이메일 로그인이 겹치면 늦게 끝난 쪽이 세션을 덮어쓴다(Firebase SDK는 응답이 온 순서대로
// currentUser를 바꾼다). 그래서 두 요청을 한 줄로 세워 이메일 로그인이 항상 마지막에 끝나게 한다.
var AUTH_OP = Promise.resolve();
function queueAuthOp(fn) {
  var p = AUTH_OP.then(fn, fn);
  AUTH_OP = p.then(function() {}, function() {});
  return p;
}

// 로그아웃 직후 바로 익명 로그인을 부르지 않고 잠시 미뤄 두는 타이머(이메일 로그인을 누르면 취소)
var GUEST_TMR = null;
var GUEST_DELAY_MS = 700;
function cancelGuestTimer() {
  if (GUEST_TMR) { clearTimeout(GUEST_TMR); GUEST_TMR = null; }
}

// 고객(익명) 세션 확보 — 이미 로그인돼 있으면 그 uid를 그대로 쓴다.
function ensureAuth() {
  if (AUTH.currentUser) return Promise.resolve(AUTH.currentUser.uid);
  cancelGuestTimer();
  return queueAuthOp(function() {
    if (AUTH.currentUser) return AUTH.currentUser.uid;   // 그 사이 이메일 로그인이 끝났으면 익명 로그인을 하지 않는다
    return AUTH.signInAnonymously().then(function(c) {
      // 완료 시점에 이미 비익명(직원) 사용자가 있으면 익명 세션으로 덮지 않고 그 세션을 그대로 쓴다
      if (AUTH.currentUser && !AUTH.currentUser.isAnonymous) return AUTH.currentUser.uid;
      return c.user.uid;
    });
  });
}
// 예약번호 4자리: /lookup/{code} 가 비어 있는 값을 고른다(규칙이 중복 생성도 막는다)
function pickFreeCode(tries) {
  tries = tries || 0;
  var c = String(Math.floor(1000 + Math.random() * 9000));
  return DB.ref('lookup/' + c).once('value').then(function(s) {
    if (!s.exists()) return c;
    if (tries > 30) throw new Error('예약번호를 만들 수 없습니다(저장 공간 확인).');
    return pickFreeCode(tries + 1);
  });
}
function loadMyLocal() {
  try { return JSON.parse(localStorage.getItem(BOOK_LOCAL_KEY) || '[]') || []; } catch (e) { return []; }
}
function saveMyLocal(arr) {
  try { localStorage.setItem(BOOK_LOCAL_KEY, JSON.stringify(arr.slice(-30))); } catch (e) {}
}
function rememberBooking(bid, code, info) {
  var arr = loadMyLocal().filter(function(x) { return x.bid !== bid; });
  arr.push({ bid: bid, code: code, at: nowMs(), name: (info && info.name) || '', tail: (info && info.tail) || '' });
  saveMyLocal(arr);
  MY_CODE[bid] = code;
}
// 상태 변경: 예약 + 예약번호 조회키(+작업자 내역)를 한 번에
function setStatus(bid, st, extra) {
  var code = MY_CODE[bid] || null;
  var paths = {};
  paths['bookings/' + bid + '/status'] = st;
  paths['bookings/' + bid + '/updatedAt'] = nowMs();
  if (code) paths['lookup/' + code + '/status'] = st;
  if (CU && roleOf(CU) === 'worker') {
    paths['dispatch/' + CU.key + '/' + bid + '/status'] = st;
    paths['dispatch/' + CU.key + '/' + bid + '/updatedAt'] = nowMs();
  }
  if (extra) Object.keys(extra).forEach(function(k) { paths[k] = extra[k]; });
  return DB.ref().update(paths);
}
function roleOf(u) { return (u && (u.role || (u.status === 'pending' ? 'guest' : 'guest'))) || 'guest'; }
function isMasterUser() { return !!CU && CU.role === 'master'; }
function deepCopy(o) { return JSON.parse(JSON.stringify(o)); }

// 지역 데이터
var SEOUL = ['강남구','강동구','강북구','강서구','관악구','광진구','구로구','금천구','노원구',
  '도봉구','동대문구','동작구','마포구','서대문구','서초구','성동구','성북구','송파구',
  '양천구','영등포구','용산구','은평구','종로구','중구','중랑구'];
var REGIONS = {
  '서울': SEOUL,
  '경기북부': ['의정부시','양주시','동두천시','포천시','연천군','가평군','남양주시','구리시'],
  '경기남부': ['수원시','성남시','용인시','안양시','안산시','화성시','평택시','시흥시','군포시','의왕시','하남시','오산시','이천시','안성시','여주시','과천시','광주시'],
  '경기서부': ['부천시','광명시','김포시','파주시','고양시'],
  '인천': ['인천중구','인천동구','미추홀구','연수구','남동구','부평구','계양구','인천서구','강화군','옹진군'],
  '강원': ['춘천시','원주시','강릉시','동해시','태백시','속초시','삼척시'],
  '충북': ['청주시','충주시','제천시','보은군','옥천군','영동군','증평군','진천군','괴산군','음성군','단양군'],
  '충남': ['천안시','공주시','보령시','아산시','서산시','논산시','계룡시','당진시'],
  '대전': ['대전동구','대전중구','대전서구','유성구','대덕구'],
  '세종': ['세종시'],
  '전북': ['전주시','군산시','익산시','정읍시','남원시','김제시'],
  '전남': ['목포시','여수시','순천시','나주시','광양시'],
  '광주': ['광주동구','광주서구','광주남구','광주북구','광산구'],
  '경북': ['포항시','경주시','김천시','안동시','구미시','영주시','영천시','상주시','문경시','경산시'],
  '경남': ['창원시','진주시','통영시','사천시','김해시','밀양시','거제시','양산시'],
  '부산': ['부산중구','부산서구','부산동구','영도구','부산진구','동래구','부산남구','부산북구','해운대구','사하구','금정구','부산강서구','연제구','수영구','사상구','기장군'],
  '대구': ['대구중구','대구동구','대구서구','대구남구','대구북구','수성구','달서구','달성군'],
  '울산': ['울산중구','울산남구','울산동구','울산북구','울주군'],
  '제주': ['제주시','서귀포시']
};



// ── 화면 렌더링(원본 페이지 코드 그대로) ────────────────

function goTo(key) {
  if (key === 'admin-panel' && !CU) { goTo('admin-gate'); return; }
  var map = {
    'main':'s-main','booking':'s-booking','price':'s-price',
    'my-booking':'s-my-booking','about':'s-about','area':'s-area',
    'admin-gate':'s-admin-gate','register':'s-register','admin-panel':'s-admin'
  };
  var curActive = document.querySelector('.screen.active, .pg.active, .dark-pg.active');
  if (curActive && curActive.id) {
    var curKey = Object.keys(map).find(function(k) { return map[k] === curActive.id; }) || curActive.id;
    if (curKey !== key) {
      PAGE_STACK.push(curKey);
      if (PAGE_STACK.length > 20) PAGE_STACK.shift();
    }
  }
  document.querySelectorAll('.screen,.pg,.dark-pg').forEach(function(el) {
    el.classList.remove('active'); el.style.display = '';
  });
  var id = map[key] || ('s-' + key);
  var el = document.getElementById(id);
  if (!el) return;
  el.classList.add('active');
  window.scrollTo(0, 0);
  if (key === 'main') {
    document.body.classList.add('locked');
    PAGE_STACK = [];
  } else {
    // ── position:fixed(locked) 해제 후 WebView 터치레이어 재계산 대기
    // 일부 기기에서 locked 해제 직후 첫 터치가 이전 레이어에 흡수되는 현상 방지
    document.body.classList.remove('locked');
    // scrollTop 강제 초기화로 WebView 레이아웃 재계산 유도
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }
  if (key === 'admin-gate' || key === 'register') cancelGuestTimer();
  if (key === 'about') loadMasterCallStatus();
  if (key === 'area') loadAreaMap();
  if (key === 'admin-panel') {
    startListeners();
    setTimeout(function() { renderStCard(CU ? CU.workerStatus || '대기중' : '대기중'); }, 200);
  }

  // ── IME 워밍업
  // position:fixed 해제 후 WebView가 터치레이어를 재계산하는 시간(약 100ms) 이후에
  // readonly 트릭으로 IME를 등록 → 키보드 없이 첫 탭부터 한글 입력 가능
  var inputScreens = ['booking','my-booking','admin-gate','register'];
  if (inputScreens.indexOf(key) >= 0) {
    setTimeout(function() {
      var screen = document.getElementById(id);
      if (!screen) return;
      var first = screen.querySelector('input[type="text"],input[type="tel"],textarea');
      if (!first) return;
      first.setAttribute('readonly', 'readonly');
      first.focus();
      setTimeout(function() {
        first.removeAttribute('readonly');
        first.blur();
      }, 50);
    }, 120);
  }

}

function goBack() {
  if (PAGE_STACK.length > 0) {
    var prev = PAGE_STACK.pop();
    var map = {
      'main':'s-main','booking':'s-booking','price':'s-price',
      'my-booking':'s-my-booking','about':'s-about','area':'s-area',
      'admin-gate':'s-admin-gate','register':'s-register','admin-panel':'s-admin'
    };
    document.querySelectorAll('.screen,.pg,.dark-pg').forEach(function(el) {
      el.classList.remove('active'); el.style.display = '';
    });
    var id = map[prev] || ('s-' + prev);
    var el = document.getElementById(id);
    if (!el) return;
    el.classList.add('active');
    window.scrollTo(0, 0);
    if (prev === 'main') { document.body.classList.add('locked'); PAGE_STACK = []; }
    else document.body.classList.remove('locked');
    if (prev === 'about') loadMasterCallStatus();
    if (prev === 'area') loadAreaMap();
  } else {
    goTo('main');
  }
}

function toast(msg) {
  var el = document.getElementById('toast');
  el.textContent = msg; el.classList.add('show');
  setTimeout(function() { el.classList.remove('show'); }, 2600);
}

function unlockAudio() {
  if (AUDIO) return;
  try {
    AUDIO = new (window.AudioContext || window.webkitAudioContext)();
    var b = AUDIO.createBuffer(1, 1, 22050);
    var s = AUDIO.createBufferSource();
    s.buffer = b; s.connect(AUDIO.destination); s.start(0);
  } catch(e) {}
}

function playSound() {
  try {
    if (!AUDIO) AUDIO = new (window.AudioContext || window.webkitAudioContext)();
    if (AUDIO.state === 'suspended') AUDIO.resume();
    var ctx = AUDIO;
    [[1200,0],[900,0],[1200,.25],[900,.25],[1200,.5],[900,.5]].forEach(function(p) {
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.type = 'square';
      o.frequency.setValueAtTime(p[0], ctx.currentTime + p[1]);
      g.gain.setValueAtTime(0.6, ctx.currentTime + p[1]);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + p[1] + 0.15);
      o.start(ctx.currentTime + p[1]); o.stop(ctx.currentTime + p[1] + 0.18);
    });
    if (navigator.vibrate) navigator.vibrate([400, 150, 400, 150, 400]);
  } catch(e) {}
}

function customConfirm(msg, onOk, onCancel) {
  var ex = document.getElementById('custom-confirm');
  if (ex) ex.remove();
  var d = document.createElement('div');
  d.id = 'custom-confirm';
  d.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:20px;';
  d.innerHTML = '<div style="background:#fff;border-radius:20px;padding:24px 20px;width:100%;max-width:320px;box-shadow:0 8px 32px rgba(0,0,0,.2);">'
    + '<p style="font-size:.95rem;color:#222;line-height:1.6;margin:0 0 20px;text-align:center;font-weight:500;">' + msg + '</p>'
    + '<div style="display:flex;gap:10px;">'
    + '<button id="cc-cancel" style="flex:1;padding:13px;border:1px solid #ddd;border-radius:12px;background:#fff;font-size:.9rem;font-weight:700;cursor:pointer;color:#555;">취소</button>'
    + '<button id="cc-ok" style="flex:1;padding:13px;border:none;border-radius:12px;background:#e74c3c;font-size:.9rem;font-weight:700;cursor:pointer;color:#fff;">확인</button>'
    + '</div></div>';
  document.body.appendChild(d);
  document.getElementById('cc-ok').onclick = function() { d.remove(); if(onOk) onOk(); };
  document.getElementById('cc-cancel').onclick = function() { d.remove(); if(onCancel) onCancel(); };
}

function toggleBkRegion() {
  var list = document.getElementById('bk-region-list');
  var arrow = document.getElementById('bk-region-arrow');
  if (!list) return;
  if (list.style.display === 'none') {
    var html = '';
    Object.keys(REGIONS).forEach(function(region) {
      html += '<div style="margin-bottom:10px;">'
        + '<div style="font-size:.75rem;font-weight:700;color:#555;margin-bottom:5px;">' + region + '</div>'
        + '<div style="display:flex;flex-wrap:wrap;gap:5px;">';
      REGIONS[region].forEach(function(a) {
        html += '<button data-area="' + a + '" onclick="selRegBtn(this)" style="padding:6px 12px;border:1px solid #dee2e6;border-radius:20px;background:#fff;font-size:.78rem;cursor:pointer;">' + a + '</button>';
      });
      html += '</div></div>';
    });
    list.innerHTML = html;
    list.style.display = 'block';
    if (arrow) arrow.textContent = '▲';
  } else {
    list.style.display = 'none';
    if (arrow) arrow.textContent = '▼';
  }
}

function selRegBtn(b){selectBkRegion(b.getAttribute("data-area"));}

function selectBkRegion(area) {
  document.getElementById('bk-region').value = area;
  var label = document.getElementById('bk-region-label');
  if (label) { label.textContent = '📍 ' + area; label.style.color = '#212529'; }
  var list = document.getElementById('bk-region-list');
  if (list) list.style.display = 'none';
  var arrow = document.getElementById('bk-region-arrow');
  if (arrow) arrow.textContent = '▼';
  var btns = list ? list.querySelectorAll('button') : [];
  btns.forEach(function(b) {
    b.style.background = b.textContent === area ? '#212529' : '#fff';
    b.style.color = b.textContent === area ? '#fff' : '#212529';
    b.style.borderColor = b.textContent === area ? '#212529' : '#dee2e6';
  });
}

function resumeAlarmCheck() {
  if (!CU || CU.role === 'master') return;
  if ((CU.workerStatus||'대기중') !== '대기중') return;
  if (ALARM_MUTED) return;
  var pl = Object.values(PEND);
  if (pl.length > 0 && !CALL_TMR) startCallAlarm(pl[0]);
}

function canAlarm(bkRegion) {
  if (!CU) return false;
  var st = CU.workerStatus || '대기중';
  if (st !== '대기중') return false;
  if (CU.role === 'master') return true;
  if (!bkRegion) return true;
  var myAreas = CU.coverAreas && CU.coverAreas.length ? CU.coverAreas :
    (CU.area ? CU.area.split(',').map(function(a){return a.trim();}).filter(Boolean) : []);
  if (!myAreas.length) return true;
  return myAreas.some(function(a) {
    return bkRegion.indexOf(a) >= 0 || a.indexOf(bkRegion) >= 0;
  });
}

function showBanner(title, body) {
  var ex = document.getElementById('alarm-banner');
  if (ex) ex.remove();
  var d = document.createElement('div');
  d.id = 'alarm-banner';
  d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:linear-gradient(135deg,#e74c3c,#c0392b);color:#fff;padding:16px 20px 14px;box-shadow:0 4px 20px rgba(0,0,0,.4);animation:slideDown .3s ease;';
  d.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:flex-start;">'
    + '<div><div style="font-weight:900;font-size:1rem;margin-bottom:4px;">🔔 ' + title + '</div>'
    + '<div style="font-size:.82rem;opacity:.92;">' + body + '</div></div>'
    + '<button onclick="dismissBanner()" style="background:rgba(255,255,255,.2);border:none;color:#fff;border-radius:8px;padding:6px 12px;font-size:.8rem;cursor:pointer;margin-left:10px;flex-shrink:0;">확인</button>'
    + '</div>';
  document.body.appendChild(d);
}

function dismissBanner() {
  var el = document.getElementById('alarm-banner');
  if (el) el.remove();
}

function toggleEl(id) {
  var el = document.getElementById(id);
  if (!el) return;
  var isHidden = el.style.display === 'none' || el.style.display === '';
  el.style.display = isHidden ? 'block' : 'none';
  if (id === 'pub-wk-list') {
    var arrow = document.getElementById('pub-wk-arrow');
    if (arrow) arrow.textContent = isHidden ? '접기 ▲' : '펼치기 ▼';
    if (isHidden) loadPubWorkers();
  }
  if (id === 'master-contact-wrap') {
    var arrow2 = document.getElementById('master-contact-arrow');
    if (arrow2) arrow2.textContent = isHidden ? '접기 ▲' : '펼치기 ▼';
    if (isHidden) loadMasterCallStatus();
  }
  if (id === 'biz-wrap') {
    var arrow3 = document.getElementById('biz-arrow');
    if (arrow3) arrow3.textContent = isHidden ? '접기 ▲' : '펼치기 ▼';
    if (!isHidden) {
      var imgWrap = document.getElementById('biz-img-wrap');
      if (imgWrap) imgWrap.style.display = 'none';
    }
  }
}

function getAreaSummary(w) {
  var areas = w.coverAreas || (w.area ? w.area.split(',').map(function(a) { return a.trim(); }).filter(Boolean) : []);
  if (!areas || !areas.length) return w.area || '지역 미설정';
  var seoulCnt = areas.filter(function(a) { return SEOUL.indexOf(a) >= 0; }).length;
  var others = areas.filter(function(a) { return SEOUL.indexOf(a) < 0; });
  var parts = [];
  if (seoulCnt === 25) parts.push('서울 전체');
  else if (seoulCnt > 0) parts.push('서울 ' + seoulCnt + '개구');
  if (others.length > 0) parts.push(others.slice(0, 2).join('·') + (others.length > 2 ? ' 외' + (others.length - 2) + '곳' : ''));
  return parts.join(' / ') || '지역 미설정';
}

function renderAreaRegionList() {
  var el = document.getElementById('area-region-list'); if (!el) return;
  var html = '';
  Object.keys(REGIONS).forEach(function(region) {
    var list = REGIONS[region];
    var avail = list.filter(function(a) { return AREA_COVERED[a]; });
    var hasAvail = avail.length > 0;
    var isSelected = AREA_SELECTED_REGION === region;
    html += '<button data-region="' + region + '" onclick="selectAreaRegion(this)"'
      + ' style="width:100%;text-align:left;padding:9px 11px;border:1px solid ' + (isSelected ? '#27ae60' : (hasAvail ? '#a5d6a7' : '#eee')) + ';'
      + 'border-radius:10px;background:' + (isSelected ? '#27ae60' : (hasAvail ? '#e8f5e9' : '#f9f9f9')) + ';'
      + 'color:' + (isSelected ? '#fff' : (hasAvail ? '#1b5e20' : '#999')) + ';'
      + 'cursor:pointer;font-size:.78rem;font-weight:' + (hasAvail ? '700' : '400') + ';">'
      + (hasAvail ? '🟢 ' : '⚪ ') + region
      + (hasAvail ? '<span style="float:right;font-size:.68rem;opacity:.8;">' + avail.length + '개</span>' : '')
      + '</button>';
  });
  el.innerHTML = html;
}

function selectAreaRegion(btn) {
  var region = btn.getAttribute('data-region');
  AREA_SELECTED_REGION = region;
  renderAreaRegionList();
  renderAreaMapView(region);
}

function renderAreaMapView(region) {
  var el = document.getElementById('area-map-view'); if (!el) return;
  var list = REGIONS[region] || [];
  var avail = list.filter(function(a) { return AREA_COVERED[a]; });
  var html = '<div style="margin-bottom:10px;">'
    + '<div style="font-weight:700;font-size:.9rem;color:#1b5e20;margin-bottom:6px;">📍 ' + region + '</div>'
    + '<div style="font-size:.75rem;color:' + (avail.length ? '#27ae60' : '#999') + ';margin-bottom:10px;font-weight:700;">'
    + (avail.length ? '✅ ' + avail.length + '개 지역 출동 가능' : '현재 대기 작업자 없음') + '</div>'
    + '</div>'
    + '<div style="display:flex;flex-wrap:wrap;gap:6px;">';
  list.forEach(function(a) {
    var ok = AREA_COVERED[a];
    html += '<div style="'
      + 'padding:8px 6px;border-radius:10px;text-align:center;'
      + 'background:' + (ok ? '#27ae60' : '#e8e8e8') + ';'
      + 'color:' + (ok ? '#fff' : '#aaa') + ';'
      + 'font-size:.72rem;font-weight:' + (ok ? '700' : '400') + ';'
      + 'min-width:44px;flex:1;max-width:60px;'
      + 'box-shadow:' + (ok ? '0 2px 6px rgba(39,174,96,.3)' : 'none') + ';">'
      + (ok ? '🟢' : '○') + '<br>' + (a.length > 2 && (a.slice(-1)==='시'||a.slice(-1)==='구'||a.slice(-1)==='군') ? a.slice(0,-1) : a)
      + '</div>';
  });
  html += '</div>';
  if (!avail.length) {
    html += '<div style="text-align:center;padding:20px;color:#bbb;font-size:.8rem;margin-top:10px;">현재 해당 지역 출동 가능한 작업자가 없습니다</div>';
  }
  el.innerHTML = html;
}

function showTab(id) {
  document.querySelectorAll('.apg').forEach(function(el) { el.classList.remove('on'); });
  document.querySelectorAll('.atab').forEach(function(el) { el.classList.remove('on'); });
  var c = document.getElementById(id); if (c) c.classList.add('on');
  var t = document.querySelector('[data-tab="' + id + '"]'); if (t) t.classList.add('on');
  if (id === 't-bk') renderBkList();
  if (id === 't-wk') renderWorkers();
  if (id === 't-call') { renderCallList(); renderMyRec(); }
  if (id === 't-mem') renderMembers();
}

function updateCallStatusUI(status) {
  var avBtn = document.getElementById('cs-available');
  var buBtn = document.getElementById('cs-busy');
  var label = document.getElementById('master-call-status-label');
  var pubStatus = document.getElementById('master-call-status-pub');
  if (avBtn) {
    avBtn.style.background = status === 'available' ? 'rgba(39,174,96,.7)' : 'rgba(255,255,255,.1)';
    avBtn.style.color = status === 'available' ? '#fff' : 'rgba(255,255,255,.5)';
  }
  if (buBtn) {
    buBtn.style.background = status === 'busy' ? 'rgba(231,76,60,.6)' : 'rgba(255,255,255,.1)';
    buBtn.style.color = status === 'busy' ? '#fff' : 'rgba(255,255,255,.5)';
  }
  if (label) {
    label.textContent = status === 'available'
      ? '✅ 현재 통화 가능 (오전 10시 ~ 오후 10시)'
      : '🔕 현재 통화 불가 · 오전 10시 이후 연락 주세요';
  }
  if (pubStatus) {
    if (status === 'available') {
      pubStatus.style.background = '#e8f5e9';
      pubStatus.style.color = '#2e7d32';
      pubStatus.textContent = '✅ 현재 통화 가능합니다';
    } else {
      pubStatus.style.background = '#fff3e0';
      pubStatus.style.color = '#e65100';
      pubStatus.textContent = '🔕 현재 통화 불가 · 오전 10시 이후 연락 주세요';
    }
  }
}

function startCallAlarm(bk) {
  if (!canAlarm(bk.region||bk.address||'')) return;
  ALARM_MUTED = false;
  stopCallAlarm();
  if (window.AndroidBridge) AndroidBridge.startAlarm();
  if (!ALARM_MUTED) playSound();
  showBanner('🚨 새 콜 접수!', bk.name + ' · ' + bk.size + ' · ' + bk.address);
  CALL_TMR = setInterval(function() {
    if (!PEND[bk.id]) { stopCallAlarm(); return; }
    if (!ALARM_MUTED && canAlarm(bk.region||bk.address||'')) playSound();
    showBanner('🚨 미수락 콜!', bk.name + ' · ' + bk.address);
  }, 5000);
}

function stopCallAlarm() {
  if (CALL_TMR) { clearInterval(CALL_TMR); CALL_TMR = null; }
  dismissBanner();
  if (window.AndroidBridge) AndroidBridge.stopAlarm();
}

function muteAlarm() {
  ALARM_MUTED = true;
  dismissBanner();
  if (window.AndroidBridge) AndroidBridge.stopAlarm();
  toast('🔕 알람 음소거 — 콜 카드는 계속 표시됩니다');
}

function updateBadge(cnt) {
  var b = document.getElementById('call-badge');
  if (b) { b.style.display = cnt > 0 ? 'inline-block' : 'none'; b.textContent = cnt; }
  var el = document.getElementById('pend-cnt');
  if (el) el.textContent = cnt > 0 ? '(' + cnt + '건)' : '';
}

function renderCallList() {
  var el = document.getElementById('call-list'); if (!el) return;
  var pend = Object.values(PEND);
  pend.sort(function(a,b) { return b.createdAt - a.createdAt; });
  if (!pend.length) {
    el.innerHTML = '<div class="empty" style="padding:20px;"><div class="ei">📭</div><p style="font-size:.83rem;">대기 중인 콜이 없습니다</p></div>';
    return;
  }
  var html = '';
  pend.forEach(function(b) {
    var isMaster = CU && CU.role === 'master';
    html += '<div class="call-card">'
      + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">'
      + '<div style="font-weight:900;font-size:.95rem;color:#e74c3c;">🚨 새 콜 접수!</div>'
      + '<div style="display:flex;align-items:center;gap:6px;">'
      + '<div style="font-size:.7rem;color:#999;">' + (b.dateStr || '') + '</div>'
      + '<button onclick="muteAlarm()" style="background:#555;color:#fff;border:none;border-radius:14px;padding:3px 9px;font-size:.68rem;cursor:pointer;font-weight:700;">🔕 알람끄기</button>'
      + '</div></div>'
      + '<div style="background:#f8f9fa;border-radius:12px;padding:12px;margin-bottom:10px;">'
      + '<div style="display:grid;grid-template-columns:auto 1fr;gap:5px 10px;font-size:.84rem;line-height:1.7;">'
      + '<span style="color:#999;">👤</span><span style="font-weight:700;">' + b.name + '</span>'
      + (isMaster
          ? '<span style="color:#999;">📞</span><span><a href="tel:' + b.phone + '" style="color:#1971c2;font-weight:700;">' + b.phone + ' ☎</a></span>'
          : '<span style="color:#999;">📞</span><span style="color:#aaa;font-size:.8rem;">콜 수락 후 공개됩니다</span>')
      + '<span style="color:#999;">📍</span><span style="font-weight:700;">' + b.address + '</span>'
      + '<span style="color:#999;">📐</span><span>' + b.size + '</span>'
      + (b.facilityRequest ? '<span style="color:#999;">🔧</span><span style="color:#007bff;font-weight:700;">시설보완 요청</span>' : '')
      + (b.memo ? '<span style="color:#999;">📝</span><span>' + b.memo + '</span>' : '')
      + '</div></div>'
      + '<button class="acc-btn" data-bid="' + b.id + '" data-name="' + b.name + '" data-phone="' + b.phone + '" onclick="acceptCallBtn(this)">✅ 이 콜 수락하기</button>'
      + '</div>';
  });
  el.innerHTML = html;
}

function renderMyRec() {
  var el = document.getElementById('my-call-list');
  var cel = document.getElementById('my-cnt');
  if (!el) return;
  var mine = ALL_BK.filter(function(b) {
    return CU && (b.acceptedBy === CU.id || b.workerName === CU.name || b.acceptedBy === CU.key);
  });
  mine.sort(function(a,b) { return (b.acceptedAt || b.createdAt) - (a.acceptedAt || a.createdAt); });
  if (cel) cel.textContent = mine.length > 0 ? '(총 ' + mine.length + '건)' : '';
  if (!mine.length) { el.innerHTML = '<div class="empty" style="padding:20px;"><p style="font-size:.83rem;">수락한 콜이 없습니다</p></div>'; return; }
  var sc = {'배정완료':'#17a2b8','연락중':'#8e44ad','이동중':'#fd7e14','작업중':'#e74c3c','완료':'#27ae60','취소':'#aaa','접수중':'#ffc107'};
  var done = mine.filter(function(b) { return b.status === '완료'; }).length;
  var act = mine.filter(function(b) { return b.status === '배정완료' || b.status === '출동중'; }).length;
  var html = '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:12px;">'
    + '<div style="background:#fff;border-radius:12px;padding:10px;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.06);"><div style="font-size:1.4rem;font-weight:900;color:#e74c3c;">' + mine.length + '</div><div style="font-size:.68rem;color:#999;">전체</div></div>'
    + '<div style="background:#fff;border-radius:12px;padding:10px;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.06);"><div style="font-size:1.4rem;font-weight:900;color:#27ae60;">' + done + '</div><div style="font-size:.68rem;color:#999;">완료</div></div>'
    + '<div style="background:#fff;border-radius:12px;padding:10px;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.06);"><div style="font-size:1.4rem;font-weight:900;color:#17a2b8;">' + act + '</div><div style="font-size:.68rem;color:#999;">진행중</div></div>'
    + '</div>';
  mine.forEach(function(b) {
    var st = b.status || '배정완료';
    var c = sc[st] || '#999';
    var dt = b.acceptedAt ? new Date(b.acceptedAt).toLocaleString('ko-KR') : (b.dateStr || '');
    html += '<div class="my-rec" style="border-left:4px solid ' + c + ';">'
      + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">'
      + '<div style="font-weight:900;font-size:.95rem;">' + b.name + '</div>'
      + '<span class="st-b st-' + st + '">' + st + '</span></div>'
      + '<div style="font-size:.83rem;color:#444;line-height:1.8;margin-bottom:10px;">'
      + '<div>📞 <a href="tel:' + b.phone + '" style="color:#1971c2;font-weight:700;">' + b.phone + '</a></div>'
      + '<div>📍 ' + b.address + '</div><div>📐 ' + b.size + '</div>'
      + (b.facilityRequest ? '<div style="color:#007bff;font-weight:700;">🔧 시설보완 요청</div>' : '')
      + (b.memo ? '<div>📝 ' + b.memo + '</div>' : '')
      + '<div style="font-size:.74rem;color:#bbb;">🕐 ' + dt + '</div>'
      + '</div>'
      + (st === '완료' ? '<div style="font-size:.78rem;color:#27ae60;font-weight:700;padding:8px 0;">✅ 서비스 완료 — 마스터만 변경 가능</div>' :
        '<div style="display:flex;gap:5px;flex-wrap:wrap;">'
        + '<button data-bid="' + b.id + '" data-st="연락중" onclick="recStBtn(this)" style="flex:1;min-width:60px;padding:7px 2px;border:none;border-radius:8px;font-size:.7rem;font-weight:700;cursor:pointer;background:' + (st==='연락중'?'#8e44ad':'#f0f0f0') + ';color:' + (st==='연락중'?'#fff':'#555') + ';">📞 연락중</button>'
        + '<button data-bid="' + b.id + '" data-st="이동중" onclick="recStBtn(this)" style="flex:1;min-width:60px;padding:7px 2px;border:none;border-radius:8px;font-size:.7rem;font-weight:700;cursor:pointer;background:' + (st==='이동중'?'#fd7e14':'#f0f0f0') + ';color:' + (st==='이동중'?'#fff':'#555') + ';">🚗 이동중</button>'
        + '<button data-bid="' + b.id + '" data-st="작업중" onclick="recStBtn(this)" style="flex:1;min-width:60px;padding:7px 2px;border:none;border-radius:8px;font-size:.7rem;font-weight:700;cursor:pointer;background:' + (st==='작업중'?'#e74c3c':'#f0f0f0') + ';color:' + (st==='작업중'?'#fff':'#555') + ';">🔴 작업중</button>'
        + '<button data-bid="' + b.id + '" data-st="완료" onclick="recStBtn(this)" style="flex:1;min-width:60px;padding:7px 2px;border:none;border-radius:8px;font-size:.7rem;font-weight:700;cursor:pointer;background:#27ae60;color:#fff;">✅ 완료</button>'
        + '<button data-bid="' + b.id + '" data-st="취소" onclick="recStBtn(this)" style="flex:1;min-width:60px;padding:7px 2px;border:none;border-radius:8px;font-size:.7rem;font-weight:700;cursor:pointer;background:#f0f0f0;color:#888;">❌ 취소</button>'
        + '</div>')
      + '</div>';
  });
  el.innerHTML = html;
}

function renderStCard(st) {
  var isMaster = CU && CU.role === 'master';
  var wkBar = document.getElementById('worker-st-bar');
  var mBar = document.getElementById('master-call-bar');
  var aWrap = document.getElementById('area-setting-wrap');
  if (wkBar) wkBar.style.display = isMaster ? 'none' : 'block';
  if (mBar) mBar.style.display = isMaster ? 'block' : 'none';
  if (aWrap && isMaster) aWrap.style.display = 'none';
  if (isMaster) return;
  var el = document.getElementById('my-st-label'); if (!el) return;
  var map = {'대기중':'🟢 대기중 — 콜 알람 ON','연락중':'📞 연락중 — 알람 OFF','이동중':'🚗 이동중 — 알람 OFF','작업중':'🔴 작업중 — 알람 OFF','퇴근':'⚫ 퇴근 — 알람 OFF'};
  el.textContent = map[st] || st;
  document.querySelectorAll('.ws-btn').forEach(function(b) { b.classList.toggle('on', b.getAttribute('data-st') === st); });
}

function toggleAreaSel() {
  var inner = document.getElementById('area-selector-inner');
  var arrow = document.getElementById('area-sel-arrow');
  if (!inner) return;
  var isHidden = inner.style.display === 'none';
  inner.style.display = isHidden ? 'block' : 'none';
  if (arrow) arrow.textContent = isHidden ? '접기 ▲' : '펼치기 ▼';
  if (isHidden) renderAreaSelector();
}

function showAreaSelector() {
  var wrap = document.getElementById('area-setting-wrap');
  if (wrap) wrap.style.display = 'block';
  var inner = document.getElementById('area-selector-inner');
  if (inner) inner.style.display = 'block';
  var arrow = document.getElementById('area-sel-arrow');
  if (arrow) arrow.textContent = '접기 ▲';
  renderAreaSelector();
}

function renderAreaSelector() {
  var sel = document.getElementById('area-selector'); if (!sel) return;
  var saved = {};
  if (CU && CU.coverAreas) CU.coverAreas.forEach(function(a) { saved[a] = true; });
  var html = '';
  Object.keys(REGIONS).forEach(function(region) {
    var allChecked = REGIONS[region].every(function(a) { return saved[a]; });
    html += '<div style="margin-bottom:12px;">'
      + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">'
      + '<div style="font-size:.78rem;font-weight:700;color:#333;">' + region + '</div>'
      + '<button data-region="' + region + '" onclick="toggleRegionAll(this)" style="font-size:.7rem;padding:3px 10px;border:1px solid ' + (allChecked ? '#27ae60' : '#ddd') + ';border-radius:20px;background:' + (allChecked ? '#27ae60' : '#fff') + ';color:' + (allChecked ? '#fff' : '#555') + ';cursor:pointer;font-weight:700;">'
      + (allChecked ? '✅ 전체선택됨' : region + ' 전체선택') + '</button>'
      + '</div>'
      + '<div style="display:flex;flex-wrap:wrap;gap:5px;">';
    REGIONS[region].forEach(function(a) {
      html += '<label style="font-size:.75rem;background:' + (saved[a] ? '#e8f5e9' : '#f5f5f5') + ';padding:5px 9px;border-radius:20px;cursor:pointer;border:1px solid ' + (saved[a] ? '#a5d6a7' : '#eee') + '">'
        + '<input type="checkbox" name="area-cb" value="' + a + '" ' + (saved[a] ? 'checked' : '') + ' style="width:14px;height:14px;margin-right:3px;">' + a + '</label>';
    });
    html += '</div></div>';
  });
  sel.innerHTML = html;
}

function toggleRegionAll(btn) {
  var region = btn.getAttribute('data-region');
  var areas = REGIONS[region];
  if (!areas) return;
  var allChecked = areas.every(function(a) {
    var cb = document.querySelector('input[name="area-cb"][value="' + a + '"]');
    return cb && cb.checked;
  });
  areas.forEach(function(a) {
    var cb = document.querySelector('input[name="area-cb"][value="' + a + '"]');
    if (cb) cb.checked = !allChecked;
  });
  if (!allChecked) {
    btn.style.background = '#27ae60'; btn.style.color = '#fff';
    btn.style.borderColor = '#27ae60'; btn.textContent = '✅ 전체선택됨';
  } else {
    btn.style.background = '#fff'; btn.style.color = '#555';
    btn.style.borderColor = '#ddd'; btn.textContent = region + ' 전체선택';
  }
}

function renderDash() {
  var isMaster = CU && CU.role === 'master';
  var today = new Date().toLocaleDateString('ko-KR');
  var myBk = isMaster ? ALL_BK : ALL_BK.filter(function(b) {
    return CU && (b.acceptedBy === CU.id || b.workerName === CU.name || b.acceptedBy === CU.key);
  });
  var tc = myBk.filter(function(b) { return (b.dateStr || '').startsWith(today); }).length;
  var pc = ALL_BK.filter(function(b) { return b.status === '접수중'; }).length;
  var e1 = document.getElementById('st-today'); if (e1) e1.textContent = tc;
  var e2 = document.getElementById('st-pend'); if (e2) e2.textContent = pc;
  var e3 = document.getElementById('st-total'); if (e3) e3.textContent = myBk.length;
  var dl = document.getElementById('dash-list'); if (!dl) return;
  var rec = myBk.slice(0, 5);
  if (!rec.length) { dl.innerHTML = '<div class="empty"><p>' + (isMaster ? '예약이 없습니다' : '수락한 예약이 없습니다') + '</p></div>'; return; }
  var html = '';
  if (isMaster) {
    var doneAll = ALL_BK.filter(function(b) { return b.status === '완료'; }).length;
    html = '<div style="background:#fff3cd;border-radius:12px;padding:10px 14px;margin-bottom:12px;font-size:.82rem;color:#856404;">📊 전체 ' + ALL_BK.length + '건 · 완료 ' + doneAll + '건 · 접수대기 ' + pc + '건</div>';
  }
  rec.forEach(function(b) {
    html += '<div class="bki"><div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px;">'
      + '<div><strong>' + b.name + '</strong> <span class="text-muted small">· ' + b.size + '</span>'
      + '<div class="text-muted" style="font-size:.72rem;">' + (b.dateStr || '') + '</div></div>'
      + '<div style="display:flex;align-items:center;gap:6px;">'
      + '<span class="st-b st-' + b.status + '">' + b.status + '</span>'
      + (isMaster ? '<button data-bid="' + b.id + '" onclick="delBkBtn(this)" style="background:none;border:none;color:#e74c3c;font-size:1rem;cursor:pointer;">🗑</button>' : '')
      + '</div></div>'
      + '<div style="font-size:.82rem;color:#555;">'
      + (isMaster ? '<p style="margin:0;">📞 <a href="tel:' + b.phone + '" style="color:#1971c2;font-weight:700;">' + b.phone + '</a></p>' : '')
      + '<p style="margin:0;">📍 ' + b.address + '</p>'
      + (b.workerName ? '<p style="margin:0;">👷 ' + b.workerName + '</p>' : '')
      + '</div></div>';
  });
  dl.innerHTML = html;
}

function renderBkList() {
  var el = document.getElementById('bk-list'); if (!el) return;
  var isMaster = CU && CU.role === 'master';
  var base = isMaster ? ALL_BK : ALL_BK.filter(function(b) {
    return CU && (b.acceptedBy === CU.id || b.workerName === CU.name || b.acceptedBy === CU.key);
  });
  var list = BK_FILTER ? base.filter(function(b) { return b.status === BK_FILTER; }) : base;
  if (!list.length) {
    el.innerHTML = '<div class="empty"><div class="ei">📭</div><p>예약이 없습니다</p></div>';
    var pg = document.getElementById('bk-paging'); if (pg) pg.innerHTML = ''; return;
  }
  var total = list.length;
  var maxPage = Math.ceil(total / BK_PER) - 1;
  if (BK_PAGE > maxPage) BK_PAGE = maxPage;
  var pageList = list.slice(BK_PAGE * BK_PER, (BK_PAGE + 1) * BK_PER);
  var html = '<div style="font-size:.78rem;color:#999;margin-bottom:8px;">' + (isMaster ? '전체 ' : '내 담당 ') + total + '건 · ' + (BK_PAGE + 1) + '/' + (maxPage + 1) + '페이지</div>';
  pageList.forEach(function(b) {
    var isDone = b.status === '완료';
    html += '<div class="bki"><div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px;">'
      + '<div><strong>' + b.name + '</strong> <span class="text-muted small">· ' + b.size + '</span>'
      + '<div class="text-muted" style="font-size:.72rem;">' + (b.dateStr || '') + '</div></div>'
      + '<div style="display:flex;align-items:center;gap:6px;">'
      + '<span class="st-b st-' + b.status + '">' + b.status + '</span>'
      + (isMaster ? '<button data-bid="' + b.id + '" onclick="delBkBtn(this)" style="background:none;border:none;color:#e74c3c;font-size:1rem;cursor:pointer;">🗑</button>' : '')
      + '</div></div>'
      + '<div style="font-size:.82rem;color:#555;line-height:1.75;">'
      + '<p style="margin:0;">📞 <a href="tel:' + b.phone + '" style="color:#1971c2;font-weight:700;">' + b.phone + '</a></p>'
      + '<p style="margin:0;">📍 ' + b.address + '</p>'
      + (b.facilityRequest ? '<p style="margin:0;color:#007bff;font-weight:700;">✅ 시설보완 요청</p>' : '')
      + (b.memo ? '<p style="margin:0;">📝 ' + b.memo + '</p>' : '')
      + (b.workerName ? '<p style="margin:0;">👷 담당: <b>' + b.workerName + '</b></p>' : '')
      + '</div>';
    if (isMaster) {
      html += '<div class="mt-2">';
      ['접수중','배정완료','출동중','완료','취소'].forEach(function(s) {
        html += '<button class="stbtn' + (b.status === s ? ' on' : '') + '" data-bid="' + b.id + '" data-st="' + s + '" onclick="stBtnClick(this)">' + s + '</button>';
      });
      html += '</div>';
    } else if (!isDone) {
      html += '<div class="mt-2">';
      ['배정완료','출동중','완료','취소'].forEach(function(s) {
        html += '<button class="stbtn' + (b.status === s ? ' on' : '') + '" data-bid="' + b.id + '" data-st="' + s + '" onclick="stBtnClick(this)">' + s + '</button>';
      });
      html += '</div>';
    } else {
      html += '<div class="mt-2" style="font-size:.75rem;color:#aaa;">✅ 완료 — 마스터만 변경 가능</div>';
    }
    if (!isDone && (b.status === '배정완료' || b.status === '출동중')) {
      html += '<div class="mt-2 d-flex gap-2">'
        + '<input type="text" id="wa-' + b.id + '" class="form-control form-control-sm" placeholder="작업자 이름" value="' + (b.workerName || '') + '" style="border-radius:8px;" inputmode="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">'
        + '<input type="tel" id="wp-' + b.id + '" class="form-control form-control-sm" placeholder="전화번호" value="' + (b.workerPhone || '') + '" style="border-radius:8px;" inputmode="tel" autocomplete="off">'
        + '<button class="btn btn-sm btn-dark" style="border-radius:8px;white-space:nowrap;" data-bid="' + b.id + '" onclick="assignBtn(this)">배정</button>'
        + '</div>';
    }
    html += '</div>';
  });
  el.innerHTML = html;
  var pgEl = document.getElementById('bk-paging'); if (!pgEl) return;
  var pgHtml = '';
  if (BK_PAGE > 0) pgHtml += '<button onclick="bkGoPage(' + (BK_PAGE - 1) + ')" style="padding:8px 16px;border:1px solid #ddd;border-radius:8px;background:#fff;cursor:pointer;">◀ 이전</button>';
  pgHtml += '<span style="padding:8px 12px;font-size:.82rem;color:#666;">' + (BK_PAGE + 1) + '/' + (maxPage + 1) + '</span>';
  if (BK_PAGE < maxPage) pgHtml += '<button onclick="bkGoPage(' + (BK_PAGE + 1) + ')" style="padding:8px 16px;border:1px solid #ddd;border-radius:8px;background:#fff;cursor:pointer;">다음 ▶</button>';
  pgEl.innerHTML = pgHtml;
}

function bkGoPage(p) { BK_PAGE = p; renderBkList(); }

function filterBk(st) { BK_FILTER = st; BK_PAGE = 0; renderBkList(); }

function renderWkAreaSel(key, saved) {
  var el = document.getElementById('wk-area-' + key); if (!el) return;
  var savedMap = {};
  if (saved && saved.forEach) saved.forEach(function(a) { savedMap[a] = true; });
  var html = '';
  Object.keys(REGIONS).forEach(function(region) {
    var allChk = REGIONS[region].every(function(a) { return savedMap[a]; });
    html += '<div style="margin-bottom:10px;">'
      + '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">'
      + '<div style="font-size:.75rem;font-weight:700;color:#555;">' + region + '</div>'
      + '<button data-mkey="' + key + '" data-region="' + region + '" onclick="toggleMasterRegionAll(this)" style="font-size:.68rem;padding:2px 8px;border:1px solid ' + (allChk ? '#27ae60' : '#ddd') + ';border-radius:20px;background:' + (allChk ? '#27ae60' : '#fff') + ';color:' + (allChk ? '#fff' : '#555') + ';cursor:pointer;">'
      + (allChk ? '✅ 전체' : '전체선택') + '</button>'
      + '</div><div style="display:flex;flex-wrap:wrap;gap:4px;">';
    REGIONS[region].forEach(function(a) {
      html += '<label style="font-size:.72rem;background:' + (savedMap[a] ? '#e8f5e9' : '#f5f5f5') + ';padding:4px 8px;border-radius:16px;cursor:pointer;border:1px solid ' + (savedMap[a] ? '#a5d6a7' : '#eee') + '">'
        + '<input type="checkbox" name="mwk-' + key + '" value="' + a + '" ' + (savedMap[a] ? 'checked' : '') + ' style="width:12px;height:12px;margin-right:3px;">' + a + '</label>';
    });
    html += '</div></div>';
  });
  el.innerHTML = html;
}

function toggleMasterRegionAll(btn) {
  var key = btn.getAttribute('data-mkey');
  var region = btn.getAttribute('data-region');
  var areas = REGIONS[region]; if (!areas) return;
  var allChk = areas.every(function(a) {
    var cb = document.querySelector('input[name="mwk-' + key + '"][value="' + a + '"]');
    return cb && cb.checked;
  });
  areas.forEach(function(a) {
    var cb = document.querySelector('input[name="mwk-' + key + '"][value="' + a + '"]');
    if (cb) cb.checked = !allChk;
  });
  if (!allChk) {
    btn.style.background = '#27ae60'; btn.style.color = '#fff';
    btn.style.borderColor = '#27ae60'; btn.textContent = '✅ 전체';
  } else {
    btn.style.background = '#fff'; btn.style.color = '#555';
    btn.style.borderColor = '#ddd'; btn.textContent = '전체선택';
  }
}

function closeWkModal() {
  document.getElementById('wk-modal').style.display = 'none';
}


// ── Firebase 무료 구조에 맞춘 데이터 계층 ──────────────

// ── 공지사항 ───────────────────────────────────────────────
function closeNotice() {
  var popup = document.getElementById('notice-popup');
  if (popup) popup.style.display = 'none';
}
function loadNotice() {
  DB.ref('public/notice').once('value', function(snap) {
    if (!snap.exists()) return;
    var d = snap.val();
    var input = document.getElementById('notice-input');
    if (input && d.text) input.value = d.text;
    if (!d.enabled || !d.text) return;
    var el = document.getElementById('notice-body');
    if (el) el.textContent = d.text;
    var popup = document.getElementById('notice-popup');
    if (popup) popup.style.display = 'flex';
  }, function() {});
}
function saveNotice() {
  if (!isMasterUser()) return toast('마스터만 공지를 저장할 수 있습니다.');
  var text = document.getElementById('notice-input').value.trim();
  if (!text) return toast('공지 내용을 입력하세요.');
  DB.ref('public/notice').set({ text: text, enabled: true, updatedAt: nowMs() }, function(err) {
    if (!err) toast('✅ 공지사항 저장 완료');
    else toast('오류: ' + errMsg(err));
  });
}
function disableNotice() {
  if (!isMasterUser()) return toast('마스터만 공지를 끌 수 있습니다.');
  DB.ref('public/notice').update({ enabled: false, updatedAt: nowMs() }, function(err) {
    if (!err) {
      toast('공지사항 비활성화 완료');
      var input = document.getElementById('notice-input');
      if (input) input.value = '';
    } else toast('오류: ' + errMsg(err));
  });
}

// ── 공개 작업자 (서비스소개 / 작업자 탭 공용) ─────────────
function loadPubWorkers() {
  var el = document.getElementById('pub-wk-list');
  if (!el) return;
  ensureAuth().then(function() {
  DB.ref('public/workers').once('value', function(snap) {
    var wk = [];
    if (snap.exists()) snap.forEach(function(c) {
      var d = c.val();
      if (d && d.name) wk.push(d);
    });
    if (!wk.length) { el.innerHTML = '<div class="empty"><p>등록된 작업자 없음</p></div>'; return; }
    var sm = {'대기중':'dot-g','이동중':'dot-r','작업중':'dot-r','퇴근':'dot-x'};
    var lm = {'대기중':'🟢 대기중','연락중':'📞 연락중','이동중':'🚗 이동중','작업중':'🔴 작업중','퇴근':'⚫ 퇴근'};
    var html = '';
    wk.forEach(function(w, i) {
      var st = w.workerStatus || '대기중';
      var areaSum = getAreaSummary(w);
      var areas = w.coverAreas ? Object.keys(w.coverAreas) : (w.area ? w.area.split(',').map(function(a) { return a.trim(); }).filter(Boolean) : []);
      var detailId = 'pub-d-' + i;
      var areaDetail = '<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:10px;padding-top:10px;border-top:1px solid #f0f0f0;">';
      if (areas.length) {
        areas.forEach(function(a) {
          areaDetail += '<span style="background:#e8f5e9;color:#2e7d32;padding:3px 9px;border-radius:20px;font-size:.73rem;">' + a + '</span>';
        });
      } else {
        areaDetail += '<span style="color:#aaa;font-size:.8rem;">지역 미설정</span>';
      }
      areaDetail += '</div>';
      html += '<div class="w-pub" data-tid="' + detailId + '" onclick="toggleEl(this.dataset.tid)">'
        + '<div style="display:flex;justify-content:space-between;align-items:center;">'
        + '<div style="flex:1;">'
        + '<div class="fw-bold" style="font-size:.9rem;"><span class="dot ' + (sm[st] || 'dot-x') + '"></span>' + w.name + '</div>'
        + (w.company ? '<div style="font-size:.72rem;color:#e74c3c;font-weight:700;">🏢 ' + w.company + '</div>' : '')
        + '<div class="small ' + (st === '대기중' ? 'text-success fw-bold' : 'text-secondary') + '">' + (lm[st] || st) + '</div>'
        + '<div style="font-size:.75rem;color:#777;margin-top:2px;">📍 ' + areaSum + '</div>'
        + '</div>'
        + '<span style="font-size:.72rem;color:#aaa;flex-shrink:0;">상세 ›</span>'
        + '</div>'
        + '<div id="' + detailId + '" style="display:none;">' + areaDetail + '</div>'
        + '</div>';
    });
    el.innerHTML = html;
  }, function() {
    el.innerHTML = '<div class="empty"><p>작업자 정보를 불러오지 못했습니다</p></div>';
  });
  }).catch(function() {
    el.innerHTML = '<div class="empty"><p>작업자 정보를 불러오지 못했습니다</p></div>';
  });
}

// ── 서비스 가능 지역 지도 ──────────────────────────────────
var AREA_COVERED = {};
var AREA_SELECTED_REGION = null;

function loadAreaMap() {
  var cntEl = document.getElementById('area-avail-cnt');
  ensureAuth().then(function() {
  DB.ref('public/workers').once('value', function(snap) {
    AREA_COVERED = {};
    var cnt = 0;
    if (snap.exists()) snap.forEach(function(c) {
      var d = c.val();
      if (d && (d.workerStatus === '대기중')) {
        cnt++;
        var areas = d.coverAreas ? Object.keys(d.coverAreas) : (d.area ? d.area.split(',').map(function(a) { return a.trim(); }).filter(Boolean) : []);
        areas.forEach(function(a) { AREA_COVERED[a] = true; });
      }
    });
    if (cntEl) cntEl.textContent = cnt;
    renderAreaRegionList();
  }, function() { renderAreaRegionList(); });
  }).catch(function() { renderAreaRegionList(); });
}

// ── 예약 신청(고객) ────────────────────────────────────────
function submitBooking() {
  var name   = document.getElementById('bk-name').value.trim();
  var phone  = document.getElementById('bk-phone').value.trim();
  var region = document.getElementById('bk-region').value.trim();
  var detail = document.getElementById('bk-address').value.trim();
  var addr   = region ? (region + ' ' + detail) : detail;
  var size   = document.getElementById('bk-size').value;
  var fac    = document.getElementById('bk-fac').checked;
  var memo   = document.getElementById('bk-memo').value.trim();
  if (!name)   return toast('이름을 입력하세요.');
  if (!phone)  return toast('연락처를 입력하세요.');
  if (phone.replace(/[^0-9]/g, '').length < 9) return toast('연락처를 정확히 입력하세요.');
  if (!region) return toast('출동 지역을 선택하세요.');
  if (!detail) return toast('세부 주소를 입력하세요.');

  var btn = document.querySelector('#s-booking button.btn-dark');
  if (btn) { btn.disabled = true; btn.textContent = '접수 중...'; }
  function done() { if (btn) { btn.disabled = false; btn.textContent = '예약 신청하기'; } }

  ensureAuth().then(function(uid) {
    return pickFreeCode().then(function(code) {
      var bid = DB.ref('bookings').push().key;
      var now = nowMs();
      var tail = phone.replace(/[^0-9]/g, '').slice(-4);
      var dateStr = new Date().toLocaleString('ko-KR');
      var paths = {};
      paths['bookings/' + bid] = {
        name: name, phone: phone, address: addr, region: region, size: size,
        facilityRequest: !!fac, memo: memo, status: '접수중',
        createdAt: now, dateStr: dateStr, cid: uid, code: code
      };
      paths['queue/' + bid] = {
        name: name, region: region, address: addr, size: size,
        facilityRequest: !!fac, createdAt: now, cid: uid
      };
      paths['lookup/' + code] = {
        bid: bid, status: '접수중', phoneTail: tail, cid: uid, createdAt: now, updatedAt: now
      };
      paths['alerts/' + DB.ref('alerts').push().key] = {
        type: 'new_booking', bid: bid, name: name, region: region, createdAt: now
      };
      return DB.ref().update(paths).then(function() {
        rememberBooking(bid, code, { name: name, tail: tail });
        done();
        ['bk-name','bk-phone','bk-address','bk-memo'].forEach(function(id) {
          var el = document.getElementById(id); if (el) el.value = '';
        });
        var ri = document.getElementById('bk-region'); if (ri) ri.value = '';
        var rl = document.getElementById('bk-region-label');
        if (rl) { rl.textContent = '지역을 선택하세요'; rl.style.color = '#6c757d'; }
        var bl = document.getElementById('bk-region-list'); if (bl) bl.style.display = 'none';
        var fa = document.getElementById('bk-fac'); if (fa) fa.checked = false;
        showBanner('✅ 예약 접수 완료 — 예약번호 ' + code,
          '진행 상황은 [내 예약정보]에서 예약번호 ' + code + ' 로 확인할 수 있습니다. 전화 주셔도 됩니다.');
        goTo('my-booking');
        var sp = document.getElementById('srch-phone'); if (sp) sp.value = code;
        setTimeout(loadMyBk, 300);
      });
    });
  }).catch(function(e) { done(); toast('예약 접수 실패: ' + errMsg(e)); });
}

// ── 내 예약 조회 ──────────────────────────────────────────
function bkCard(b, extraNote) {
  var matched = b.status === '배정완료' || b.status === '연락중' || b.status === '출동중' || b.status === '이동중' || b.status === '작업중';
  var done = b.status === '완료';
  var bc = done ? '#27ae60' : matched ? '#17a2b8' : '#eee';
  var html = '<div style="background:#fff;border-radius:16px;padding:16px;margin-bottom:12px;box-shadow:0 2px 8px rgba(0,0,0,.05);border-left:4px solid ' + bc + ';">'
    + '<div class="d-flex justify-content-between align-items-start mb-2">'
    + '<div><strong>' + (b.name || '') + '</strong> <span class="text-muted small">· ' + (b.size || '') + '</span></div>'
    + '<span class="st-b st-' + b.status + '">' + b.status + '</span></div>'
    + (b.code ? '<p class="small mb-1" style="color:#e74c3c;font-weight:700;">🔢 예약번호 ' + b.code + '</p>' : '')
    + (b.address ? '<p class="small text-secondary mb-1">📍 ' + b.address + '</p>' : '')
    + (b.facilityRequest ? '<p class="small text-primary fw-bold mb-1">✅ 시설보완 요청</p>' : '')
    + (b.memo ? '<p class="small text-muted mb-1">📝 ' + b.memo + '</p>' : '')
    + '<p class="small text-muted mb-0" style="font-size:.72rem;">' + (b.dateStr || '') + '</p>';
  if ((matched || done) && b.workerName) {
    html += '<div style="background:' + (done ? '#e8f5e9' : '#e3f2fd') + ';border-radius:10px;padding:10px;margin-top:8px;">'
      + '<p class="small mb-1 fw-bold" style="color:' + (done ? '#2e7d32' : '#1565c0') + '">' + (done ? '✅ 서비스 완료' : '✅ 작업자 매칭') + '</p>'
      + '<p class="small mb-1">👷 담당: <b>' + b.workerName + '</b></p>'
      + (b.workerPhone ? '<a href="tel:' + b.workerPhone + '" style="display:inline-block;background:#212529;color:#fff;border-radius:8px;padding:6px 14px;font-size:.8rem;font-weight:700;text-decoration:none;">📞 작업자 전화</a>' : '')
      + '</div>';
  } else if (!matched && !done) {
    html += '<p class="small text-muted mt-1">📞 작업자 매칭 후 연락처 공개</p>';
  }
  if (extraNote) html += '<p class="small text-muted mt-2" style="font-size:.74rem;">' + extraNote + '</p>';
  html += '</div>';
  return html;
}

function loadMyBk() {
  var q = document.getElementById('srch-phone').value.trim();
  var el = document.getElementById('my-bk-list');
  el.innerHTML = '<div class="load">⏳ 조회 중...</div>';
  ensureAuth().then(function() {
  var local = loadMyLocal();
  var jobs = local.slice().reverse().map(function(x) {
    return DB.ref('bookings/' + x.bid).once('value').then(function(s) {
      if (!s.exists()) return null;
      var d = s.val();
      d.id = x.bid; d.code = d.code || x.code;
      return d;
    }).catch(function() { return { __denied: true, code: x.code, name: x.name }; });
  });
  var codeJob = Promise.resolve(null);
  if (/^[0-9]{4}$/.test(q)) {
    codeJob = DB.ref('lookup/' + q).once('value').then(function(s) { return s.exists() ? s.val() : null; }).catch(function() { return null; });
  }
  Promise.all([Promise.all(jobs), codeJob]).then(function(res) {
    var rows = res[0].filter(Boolean);
    var lk = res[1];
    var html = '';
    if (/^[0-9]{4}$/.test(q)) {
      if (lk) {
        var st = lk.status || '접수중';
        html += '<div style="background:#f8f9fa;border-radius:14px;padding:14px;margin-bottom:14px;border-left:4px solid #e74c3c;">'
          + '<div style="font-size:.8rem;color:#888;margin-bottom:6px;">예약번호 조회 · ' + q + '</div>'
          + '<div style="display:flex;justify-content:space-between;align-items:center;">'
          + '<div style="font-weight:900;">' + st + '</div>'
          + '<span class="st-b st-' + st + '">' + st + '</span></div>'
          + (lk.workerName ? '<div style="font-size:.82rem;margin-top:6px;">👷 담당: <b>' + lk.workerName + '</b></div>' : '')
          + (lk.phoneTail ? '<div style="font-size:.78rem;color:#888;margin-top:4px;">연락처 끝자리 ' + lk.phoneTail + ' 로 접수된 예약입니다.</div>' : '')
          + '<div style="font-size:.75rem;color:#aaa;margin-top:6px;">주소·연락처 전체는 확인할 수 없습니다(개인정보 보호).</div>'
          + '</div>';
      } else {
        html += '<div style="background:#fff3cd;border:1px solid #ffc107;border-radius:10px;padding:10px 14px;margin-bottom:14px;font-size:.82rem;color:#856404;">예약번호 ' + q + ' 로 접수된 예약이 없습니다.</div>';
      }
    }
    var real = rows.filter(function(r) { return !r.__denied; });
    var denied = rows.filter(function(r) { return r.__denied; });
    if (real.length) {
      var doneC = real.filter(function(b) { return b.status === '완료'; }).length;
      html += '<div style="background:#f8f9fa;border-radius:12px;padding:10px 14px;margin-bottom:14px;font-size:.82rem;color:#555;">'
        + '📋 이 기기에서 접수한 예약 <b>' + real.length + '</b>건 · 완료 <b style="color:#27ae60;">' + doneC + '</b>건</div>';
      real.sort(function(a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      real.forEach(function(b) { html += bkCard(b); });
    }
    if (denied.length) {
      html += '<div style="background:#f1f3f5;border-radius:10px;padding:10px 14px;margin-bottom:12px;font-size:.8rem;color:#666;">'
        + '이 기기에서 접수한 예약 ' + denied.length + '건은 다른 기기/브라우저에서 접수해 상세 내용을 볼 수 없습니다. '
        + '예약번호(' + denied.map(function(d) { return d.code; }).join(', ') + ')로 진행 상태를 확인해 주세요.</div>';
    }
    if (!html) {
      html = '<div class="empty"><div class="ei">📭</div><p>예약 내역이 없습니다<br><span style="font-size:.78rem;color:#999;">예약번호 4자리를 입력하거나, 예약한 기기에서 조회하세요.</span></p></div>';
    }
    el.innerHTML = html;
  }).catch(function(e) { el.innerHTML = '<div class="empty"><p>조회 실패: ' + errMsg(e) + '</p></div>'; });
  }).catch(function(e) { el.innerHTML = '<div class="empty"><p>조회 실패: ' + errMsg(e) + '</p></div>'; });
}

// ── 로그인 / 로그아웃 / 가입 ───────────────────────────────
function doLogin() {
  var id = document.getElementById('login-id').value.trim();
  var pw = document.getElementById('login-pw').value.trim();
  if (!id || !pw) return toast('아이디와 비밀번호를 입력하세요.');
  if (!validLoginId(id)) return toast('아이디는 영문·숫자·._- 3~20자입니다.');
  var g = document.getElementById('gate-msg');
  if (g) g.style.display = 'none';
  cancelGuestTimer();        // 로그아웃 뒤 예약해 둔 익명 로그인은 취소 — 이메일 로그인을 바로 진행한다
  LOGIN_PENDING++;
  queueAuthOp(function() {
    // 대기 중인 익명 로그인이 있으면 끝난 뒤에 이메일 로그인을 시작한다.
    // (익명 응답이 늦게 도착해 방금 로그인한 이메일 세션을 덮어쓰지 않도록)
    return AUTH.signInWithEmailAndPassword(loginEmail(id), pw);
  }).then(function(cred) {
    LOGIN_PENDING--;
    DEFERRED_GUEST_LOAD = false;
    document.getElementById('login-pw').value = '';
    try { localStorage.setItem('saved_id', String(id).trim().toLowerCase()); } catch (e) {}
    var u = AUTH.currentUser;
    if (!u || u.isAnonymous) u = cred && cred.user;
    if (u && !u.isAnonymous) {
      // 같은 계정으로 다시 로그인하면 Firebase는 uid가 같아 onAuthStateChanged를 다시 부르지 않는다.
      // 그래서 성공한 세션을 기다리지 않고 바로 관리자 패널로 들어간다(중복 진입은 enterSession이 막는다).
      enterSession(u);
    } else {
      toast('로그인 상태를 확인하지 못했습니다. 다시 시도해 주세요.');
    }
  }, function(e) {
    LOGIN_PENDING--;
    toast(errMsg(e));
    if (AUTH.currentUser && AUTH.currentUser.isAnonymous) {
      // 로그인 진행 중에 끝난 익명 세션이 미뤄 둔 공지·작업자 로딩을 이제 처리한다
      if (DEFERRED_GUEST_LOAD) { DEFERRED_GUEST_LOAD = false; loadNotice(); loadPubWorkers(); }
    } else if (!AUTH.currentUser) {
      scheduleGuestSignIn();   // 로그인 실패 뒤에는 고객(익명) 상태로 돌아간다
    }
  });
}

function doLogout() {
  CU = null; ALL_BK = []; LAST_CNT = -1; PEND = {}; WK_LIST = []; MEMBERS = [];
  stopListeners(); dismissBanner();
  cancelGuestTimer();
  if (CALL_TMR) { clearInterval(CALL_TMR); CALL_TMR = null; }
  AUTH.signOut().then(function() {
    var g = document.getElementById('gate-msg'); if (g) g.style.display = 'none';
    goTo('main');
    toast('로그아웃 되었습니다.');
  });
}

function submitRegister() {
  var name = document.getElementById('reg-name').value.trim();
  var id = String(document.getElementById('reg-id').value || '').trim().toLowerCase();
  var pw = document.getElementById('reg-pw').value.trim();
  var phone = document.getElementById('reg-phone').value.trim();
  var company = document.getElementById('reg-company').value.trim();
  var area = document.getElementById('reg-area').value.trim();
  if (!name || !id || !pw || !phone) return toast('모든 필수 항목을 입력하세요.');
  if (!validLoginId(id)) return toast('아이디는 영문·숫자·._- 3~20자입니다.');
  if (pw.length < 6) return toast('비밀번호는 6자 이상으로 정하세요.');
  cancelGuestTimer();
  queueAuthOp(function() { return AUTH.createUserWithEmailAndPassword(loginEmail(id), pw); }).then(function(cred) {
    var uid = cred.user.uid;
    var now = nowMs();
    var paths = {};
    paths['users/' + uid] = {
      id: id, name: name, phone: phone, company: company, area: area,
      workerStatus: '대기중', status: 'pending', createdAt: now, updatedAt: now
    };
    paths['public/workers/' + uid] = {
      name: name, company: company, workerStatus: '대기중', area: area, updatedAt: now
    };
    return DB.ref().update(paths).then(function() {
      ['reg-name','reg-id','reg-pw','reg-phone','reg-company','reg-area'].forEach(function(i) {
        var el = document.getElementById(i); if (el) el.value = '';
      });
      return AUTH.signOut();
    }).then(function() {
      toast('✅ 가입 신청 완료! 마스터 승인 후 로그인할 수 있습니다.');
      goTo('admin-gate');
    });
  }).catch(function(e) { toast(errMsg(e)); });
}

// 본인 비밀번호 변경(합성 이메일이라 재설정 메일을 받을 수 없어 직접 변경만 가능)
function changeMyPassword() {
  var cur = document.getElementById('pw-cur').value.trim();
  var nw = document.getElementById('pw-new').value.trim();
  if (!cur || !nw) return toast('현재 비밀번호와 새 비밀번호를 입력하세요.');
  if (nw.length < 6) return toast('새 비밀번호는 6자 이상이어야 합니다.');
  var u = AUTH.currentUser;
  if (!u || u.isAnonymous) return toast('로그인이 필요합니다.');
  var cred = firebase.auth.EmailAuthProvider.credential(u.email, cur);
  u.reauthenticateWithCredential(cred).then(function() {
    return u.updatePassword(nw);
  }).then(function() {
    document.getElementById('pw-cur').value = '';
    document.getElementById('pw-new').value = '';
    toast('✅ 비밀번호가 변경되었습니다.');
  }).catch(function(e) { toast(errMsg(e)); });
}

// ── 로그인 상태 라우팅 ─────────────────────────────────────
var BOOTED = false;
var AUTH_SEEN = false;     // onAuthStateChanged 첫 통지 여부(첫 방문 vs 직원 로그아웃 구분)
var ENTERING_UID = null;   // enterSession 진행 중인 uid(같은 사용자 중복 진입 방지)
var LOGIN_PENDING = 0;     // 이메일 로그인 요청 진행 중 개수
var DEFERRED_GUEST_LOAD = false;   // 로그인 진행 중에 익명 세션이 잡혀 공지·작업자 로딩을 미뤄 둠

function showGateMsg(msg) {
  var el = document.getElementById('gate-msg');
  if (!el) return;
  el.style.display = 'block';
  el.innerHTML = '<div style="background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.25);border-radius:12px;padding:12px 14px;color:#fff;font-size:.85rem;line-height:1.6;margin-bottom:14px;">'
    + msg + '<div style="margin-top:10px;"><button onclick="doLogout()" style="width:100%;padding:10px;border:none;border-radius:10px;background:rgba(255,255,255,.15);color:#fff;font-weight:700;cursor:pointer;">로그아웃</button></div></div>';
}

function applyRoleUI() {
  var isM = isMasterUser();
  document.querySelectorAll('.master-tab').forEach(function(el) {
    el.style.display = isM ? 'block' : 'none';
  });
}

function enterSession(user) {
  if (!user || user.isAnonymous) return;
  var uid = user.uid;
  if (ENTERING_UID === uid) return;   // 같은 사용자 세션으로 진입하는 중이면 중복 실행하지 않는다
  ENTERING_UID = uid;
  Promise.all([
    DB.ref('users/' + uid).once('value'),
    DB.ref('roles/' + uid).once('value'),
    DB.ref('meta/masterUid').once('value')
  ]).then(function(res) {
    if (!AUTH.currentUser || AUTH.currentUser.uid !== uid) return;   // 그 사이 로그아웃/다른 계정으로 바뀐 경우
    var prof = res[0].val();
    var role = res[1].val();
    var masterUid = res[2].val();
    var isM = !!masterUid && masterUid === uid;
    if (!prof) {
      if (!isM) {
        return AUTH.signOut().then(function() {
          showGateMsg('등록된 계정 정보가 없습니다. 가입 신청 후 마스터 승인을 받아 주세요.');
          toast('등록된 계정 정보가 없습니다.');
        });
      }
      prof = { id: String(user.email || '').split('@')[0], name: '마스터관리자', phone: '', company: '',
               status: 'approved', workerStatus: '대기중', area: '', createdAt: nowMs() };
      return DB.ref('users/' + uid).set(prof).then(function() { return { prof: prof, isM: true, role: 'master' }; });
    }
    return { prof: prof, isM: isM, role: role };
  }).then(function(r) {
    if (!r) return;
    var prof = r.prof;
    if (prof.status === 'pending') {
      goTo('admin-gate');
      showGateMsg('⏳ 가입 승인 대기 중입니다.<br><span style="font-size:.8rem;opacity:.8;">마스터가 승인하면 로그인할 수 있습니다.</span>');
      return;
    }
    if (prof.status === 'rejected') {
      return AUTH.signOut().then(function() {
        goTo('admin-gate');
        showGateMsg('🚫 사용이 제한된 계정입니다. 마스터에게 문의하세요.');
      });
    }
    CU = {
      key: uid, uid: uid, id: prof.id || '', name: prof.name || '', phone: prof.phone || '',
      company: prof.company || '', role: r.isM ? 'master' : (r.role || 'guest'),
      status: prof.status || '', workerStatus: prof.workerStatus || '대기중',
      area: prof.area || '', coverAreas: prof.coverAreas || []
    };
    if (r.isM && r.role !== 'master') { DB.ref('roles/' + uid).set('master').catch(function() {}); }
    if (CU.role !== 'master' && CU.role !== 'worker') {
      goTo('main');
      toast('승인된 작업자만 접속할 수 있습니다.');
      return;
    }
    var g = document.getElementById('gate-msg'); if (g) g.style.display = 'none';
    applyRoleUI();
    goTo('admin-panel');
    setTimeout(function() {
      if (!CU) return;
      renderStCard(CU.workerStatus || '대기중');
      showTab('t-call');
      if (isMasterUser()) loadMasterCallStatus();
      else if ((CU.workerStatus || '대기중') === '대기중' && !(CU.coverAreas || []).length) showAreaSelector();
    }, 300);
  }).catch(function(e) {
    toast('로그인 처리 오류: ' + errMsg(e));
  }).then(function() {
    if (ENTERING_UID === uid) ENTERING_UID = null;
  });
}

// 익명(고객) 로그인 — 실패하면 예전처럼 안내 토스트
function guestSignIn() {
  ensureAuth().catch(function() {
    // 익명 로그인이 막혀 있으면 조회/예약만 제한된다
    toast('고객 접수 연결 실패 — 잠시 후 다시 시도해 주세요.');
  });
}
// 로그아웃 직후에는 익명 로그인을 곧바로 부르지 않고 잠시 뒤로 미룬다.
// 그 사이 이메일 로그인을 누르면 doLogin이 이 타이머를 취소한다(로그인 화면으로 가면 goTo가 취소).
function scheduleGuestSignIn() {
  cancelGuestTimer();
  GUEST_TMR = setTimeout(function() {
    GUEST_TMR = null;
    if (AUTH.currentUser) return;
    guestSignIn();
  }, GUEST_DELAY_MS);
}

function initAuth() {
  AUTH.onAuthStateChanged(function(u) {
    var first = !AUTH_SEEN;
    AUTH_SEEN = true;
    if (!u) {
      CUST_UID = null;
      if (CU) { CU = null; stopListeners(); }
      if (first) {
        // 첫 방문(고객): 익명 세션을 바로 만든다(공지·예약 조회에 필요)
        guestSignIn();
      } else {
        // 직원 로그아웃 직후: 바로 부르지 않고 잠시 뒤에 — 그 사이 이메일 로그인을 누르면 취소된다
        scheduleGuestSignIn();
      }
      return;
    }
    if (u.isAnonymous) {
      cancelGuestTimer();
      CUST_UID = u.uid;
      if (LOGIN_PENDING) { DEFERRED_GUEST_LOAD = true; return; }   // 이메일 로그인 진행 중 — 끝난 뒤(실패 시)에 처리
      loadNotice();
      loadPubWorkers();
      if (!BOOTED) {
        BOOTED = true;
        try {
          var sid = localStorage.getItem('saved_id');
          var li = document.getElementById('login-id');
          if (sid && li && !li.value) li.value = sid;
        } catch (e) {}
        goTo('main');
      }
      return;
    }
    cancelGuestTimer();
    DEFERRED_GUEST_LOAD = false;
    enterSession(u);
  });
}

// ── 대표 통화 상태(공개 노드) ──────────────────────────────
function setCallStatus(btn) {
  if (!isMasterUser()) return toast('마스터만 변경할 수 있습니다.');
  var status = btn.getAttribute('data-cs');
  DB.ref('public/masterStatus').set({ callStatus: status, updatedAt: nowMs() }, function(err) {
    if (!err) {
      updateCallStatusUI(status);
      toast(status === 'available' ? '📞 통화가능 상태로 변경' : '🔕 통화불가 상태로 변경');
    } else toast('오류: ' + errMsg(err));
  });
}
function loadMasterCallStatus() {
  ensureAuth().then(function() {
  DB.ref('public/masterStatus').once('value', function(snap) {
    var d = snap.val() || {};
    updateCallStatusUI(d.callStatus || 'available');
    var pub = document.getElementById('master-call-status-pub');
    if (pub) { /* 아래 updateCallStatusUI 가 처리 */ }
  }, function() {});
  }).catch(function() {});
}

// ── 리스너 ────────────────────────────────────────────────
function stopListeners() {
  if (UBK) { UBK(); UBK = null; }
  if (UWK) { UWK(); UWK = null; }
  if (UAL) { UAL(); UAL = null; }
  if (UQ) { UQ(); UQ = null; }
}

function startListeners() {
  if (!CU) return;
  if (isMasterUser()) startMasterListeners();
  else startWorkerListeners();
}

function startMasterListeners() {
  if (!UBK) {
    var r = DB.ref('bookings');
    var cb = function(snap) {
      ALL_BK = [];
      var np = {};
      if (snap.exists()) snap.forEach(function(c) {
        var d = Object.assign({ id: c.key }, c.val());
        ALL_BK.push(d);
        if (d.status === '접수중') np[c.key] = d;
        if (d.code) MY_CODE[c.key] = d.code;
      });
      ALL_BK.sort(function(a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      if (LAST_CNT >= 0 && ALL_BK.length > LAST_CNT) {
        showBanner('📋 새 예약 접수!', (ALL_BK[0].name || '') + ' · ' + (ALL_BK[0].size || '') + ' · ' + (ALL_BK[0].address || ''));
        playSound();
      }
      LAST_CNT = ALL_BK.length;
      PEND = np;
      renderBkList(); renderDash(); renderCallList();
      updateBadge(Object.keys(PEND).length);
    };
    r.on('value', cb, function(err) { toast('예약 목록 권한 오류: ' + errMsg(err)); });
    UBK = function() { r.off('value', cb); };
  }
  if (!UWK) {
    var ur = DB.ref('users');
    var uc = function(snap) {
      WK_LIST = []; MEMBERS = [];
      var ready = 0;
      if (snap.exists()) snap.forEach(function(c) {
        var d = Object.assign({ key: c.key }, c.val());
        MEMBERS.push(d);
        if (d.status === 'approved') {
          WK_LIST.push(d);
          if ((d.workerStatus || '대기중') === '대기중') ready++;
        }
      });
      renderWorkers();
      renderMembers();
      var el = document.getElementById('st-ready'); if (el) el.textContent = ready;
    };
    ur.on('value', uc, function(err) { toast('회원 목록 권한 오류: ' + errMsg(err)); });
    UWK = function() { ur.off('value', uc); };
  }
}

var MY_DL = null;
function startWorkerListeners() {
  if (!UQ) {
    var qr = DB.ref('queue');
    var qc = function(snap) {
      var np = {};
      if (snap.exists()) snap.forEach(function(c) {
        var d = Object.assign({ id: c.key }, c.val());
        np[c.key] = d;
      });
      Object.keys(np).forEach(function(k) {
        if (!PEND[k] && canAlarm(np[k].region || np[k].address || '')) startCallAlarm(np[k]);
      });
      Object.keys(PEND).forEach(function(k) { if (!np[k]) stopCallAlarm(); });
      PEND = np;
      renderCallList();
      updateBadge(Object.keys(PEND).length);
    };
    qr.on('value', qc, function(err) { toast('콜 목록 권한 오류: ' + errMsg(err)); });
    UQ = function() { qr.off('value', qc); };
  }
  if (!MY_DL) {
    var dr = DB.ref('dispatch/' + CU.key);
    var dc = function(snap) {
      ALL_BK = [];
      if (snap.exists()) snap.forEach(function(c) {
        var d = Object.assign({ id: c.key }, c.val());
        ALL_BK.push(d);
      });
      ALL_BK.sort(function(a, b) { return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0); });
      renderBkList(); renderDash(); renderMyRec();
    };
    dr.on('value', dc, function(err) { toast('내 콜 목록 권한 오류: ' + errMsg(err)); });
    MY_DL = function() { dr.off('value', dc); };
  }
  if (!UWK) {
    var pr = DB.ref('public/workers');
    var pc = function(snap) {
      WK_LIST = [];
      if (snap.exists()) snap.forEach(function(c) {
        WK_LIST.push(Object.assign({ key: c.key }, c.val()));
      });
      renderWorkers();
      var cnt = WK_LIST.filter(function(w) { return (w.workerStatus || '대기중') === '대기중'; }).length;
      var el = document.getElementById('st-ready'); if (el) el.textContent = cnt;
    };
    pr.on('value', pc, function() {});
    UWK = function() { pr.off('value', pc); };
  }
  if (UWK && MY_DL) {
    UBK = function() { if (MY_DL) { MY_DL(); MY_DL = null; } };
  }
}

// ── 콜 수락(작업자) ───────────────────────────────────────
function acceptCallBtn(btn) {
  var bid = btn.getAttribute('data-bid');
  var bname = btn.getAttribute('data-name');
  if (!CU || !CU.key) return;
  customConfirm(bname + ' 고객의 콜을 수락하시겠습니까?', function() {
    var qref = DB.ref('queue/' + bid);
    qref.transaction(function(cur) {
      if (cur === null) return;
      if (cur.claimedBy && cur.claimedBy !== CU.key) return;
      cur.claimedBy = CU.key;
      cur.claimedAt = nowMs();
      return cur;
    }).then(function(res) {
      var q = res.snapshot && res.snapshot.val();
      if (!res.committed || !q || q.claimedBy !== CU.key) {
        toast('이미 다른 작업자가 수락했습니다.');
        return;
      }
      return DB.ref('bookings/' + bid + '/code').once('value').then(function(cs) {
        if (cs.val()) MY_CODE[bid] = String(cs.val());
        return runAccept(bid, bname, q);
      });
    }).catch(function(e) { toast('수락 실패: ' + errMsg(e)); });
  });
}

function runAccept(bid, bname, q) {
      var paths = {};
      paths['bookings/' + bid + '/assignedUid'] = CU.key;
      paths['bookings/' + bid + '/workerName'] = CU.name || '';
      paths['bookings/' + bid + '/workerPhone'] = CU.phone || '';
      paths['bookings/' + bid + '/status'] = '연락중';
      paths['bookings/' + bid + '/acceptedAt'] = nowMs();
      paths['bookings/' + bid + '/acceptedBy'] = CU.key;
      paths['bookings/' + bid + '/updatedAt'] = nowMs();
      paths['queue/' + bid] = null;
      paths['dispatch/' + CU.key + '/' + bid] = {
        name: q.name, region: q.region, address: q.address, size: q.size,
        status: '연락중', createdAt: q.createdAt, claimedAt: nowMs(), updatedAt: nowMs(),
        workerName: CU.name || '', acceptedBy: CU.key
      };
      paths['users/' + CU.key + '/workerStatus'] = '연락중';
      paths['public/workers/' + CU.key + '/workerStatus'] = '연락중';
      paths['public/workers/' + CU.key + '/updatedAt'] = nowMs();
      var code = MY_CODE[bid];
      if (code) { paths['lookup/' + code + '/status'] = '연락중'; }
      return DB.ref().update(paths).then(function() {
        return DB.ref('bookings/' + bid + '/phone').once('value');
      }).then(function(s) {
        var ph = s.val() || '';
        if (ph) DB.ref('dispatch/' + CU.key + '/' + bid + '/phone').set(ph).catch(function() {});
        CU.workerStatus = '연락중';
        renderStCard('연락중');
        stopCallAlarm();
        toast('✅ ' + bname + ' 수락완료! 연락처: ' + (ph || '예약 상세에서 확인'));
      });
}

// ── 상태 변경(작업자) ─────────────────────────────────────
function recStBtn(btn) {
  var bid = btn.getAttribute('data-bid');
  var st  = btn.getAttribute('data-st');
  if (st === '완료') {
    customConfirm('완료 처리하시겠습니까?\n완료 후에는 다른 상태로 변경할 수 없습니다.', function() {
      setStatus(bid, '완료').then(function() {
        DB.ref('users/' + CU.key).update({ workerStatus: '대기중', updatedAt: nowMs() });
        DB.ref('public/workers/' + CU.key).update({ workerStatus: '대기중', updatedAt: nowMs() }).catch(function() {});
        CU.workerStatus = '대기중';
        ALARM_MUTED = false;
        renderStCard('대기중');
        showAreaSelector();
        setTimeout(function() {
          var pl = Object.values(PEND);
          if (pl.length > 0) startCallAlarm(pl[0]);
        }, 500);
        toast('✅ 완료 처리됐습니다. 대기중으로 전환됩니다.');
      }).catch(function(e) { toast('오류: ' + errMsg(e)); });
    });
    return;
  }
  if (st === '취소') {
    customConfirm('정말 취소하시겠습니까?\n취소하면 이 콜은 다른 작업자가 받을 수 있습니다.', function() {
      var paths = {};
      paths['bookings/' + bid + '/status'] = '접수중';
      paths['bookings/' + bid + '/workerName'] = '';
      paths['bookings/' + bid + '/workerPhone'] = '';
      paths['bookings/' + bid + '/acceptedBy'] = '';
      paths['bookings/' + bid + '/acceptedAt'] = 0;
      paths['bookings/' + bid + '/assignedUid'] = null;
      paths['dispatch/' + CU.key + '/' + bid] = null;
      var q = ALL_BK.filter(function(x) { return x.id === bid; })[0];
      if (q) {
        paths['queue/' + bid] = {
          name: q.name, region: q.region, address: q.address, size: q.size,
          facilityRequest: !!q.facilityRequest, createdAt: q.createdAt, cid: CUST_UID || ''
        };
      }
      var code = MY_CODE[bid];
      if (code) paths['lookup/' + code + '/status'] = '접수중';
      DB.ref().update(paths).then(function() {
        DB.ref('users/' + CU.key).update({ workerStatus: '대기중', updatedAt: nowMs() });
        DB.ref('public/workers/' + CU.key).update({ workerStatus: '대기중', updatedAt: nowMs() }).catch(function() {});
        CU.workerStatus = '대기중';
        ALARM_MUTED = false;
        renderStCard('대기중');
        toast('취소됐습니다. 콜이 접수중으로 돌아갑니다.');
      }).catch(function(e) { toast('오류: ' + errMsg(e)); });
    });
    return;
  }
  var wkSt = st === '이동중' ? '이동중' : st === '작업중' ? '작업중' : st === '연락중' ? '연락중' : null;
  setStatus(bid, st).then(function() {
    if (wkSt && CU) {
      DB.ref('users/' + CU.key).update({ workerStatus: wkSt, updatedAt: nowMs() });
      DB.ref('public/workers/' + CU.key).update({ workerStatus: wkSt, updatedAt: nowMs() }).catch(function() {});
      CU.workerStatus = wkSt;
      renderStCard(wkSt);
    }
    toast('상태: ' + st);
  }).catch(function(e) { toast('오류: ' + errMsg(e)); });
}

// ── 내 상태 / 담당 지역 저장 ──────────────────────────────
function setMyStatus(st) {
  if (!CU || isMasterUser()) return;
  DB.ref('users/' + CU.key).update({ workerStatus: st, updatedAt: nowMs() }, function(err) {
    if (err) return toast('오류: ' + errMsg(err));
    CU.workerStatus = st;
    renderStCard(st);
    DB.ref('public/workers/' + CU.key).update({ workerStatus: st, updatedAt: nowMs() }, function() {});
    var aw = document.getElementById('area-setting-wrap');
    if (st !== '대기중') {
      stopCallAlarm();
      toast('상태: ' + st + ' (알람 OFF)');
      if (aw) aw.style.display = 'none';
    } else {
      ALARM_MUTED = false;
      toast('상태: 대기중 — 알람 ON');
      showAreaSelector();
      var pl = Object.values(PEND);
      if (pl.length > 0) setTimeout(function() { startCallAlarm(pl[0]); }, 300);
    }
  });
}

function saveAreaSetting() {
  var cbs = document.querySelectorAll('input[name="area-cb"]:checked');
  var areas = [];
  cbs.forEach(function(cb) { areas.push(cb.value); });
  if (!areas.length) return toast('최소 1개 지역을 선택하세요.');
  if (CU) CU.coverAreas = areas;
  var map = {};
  areas.forEach(function(a) { map[a] = true; });
  var paths = {};
  paths['users/' + CU.key + '/coverAreas'] = map;
  paths['users/' + CU.key + '/area'] = areas.join(',');
  paths['users/' + CU.key + '/updatedAt'] = nowMs();
  paths['public/workers/' + CU.key + '/coverAreas'] = map;
  paths['public/workers/' + CU.key + '/area'] = areas.join(',');
  paths['public/workers/' + CU.key + '/updatedAt'] = nowMs();
  DB.ref().update(paths).then(function() {
    toast('✅ 담당 지역 저장 완료');
  }).catch(function(e) { toast('오류: ' + errMsg(e)); });
}

// ── 마스터: 예약 삭제 / 상태 / 배정 ───────────────────────
function delBkBtn(btn) {
  var bid = btn.getAttribute('data-bid');
  if (!bid) return;
  customConfirm('이 예약 기록을 삭제하겠습니까?', function() {
    var b = ALL_BK.filter(function(x) { return x.id === bid; })[0] || {};
    var paths = {};
    paths['bookings/' + bid] = null;
    paths['queue/' + bid] = null;
    if (MY_CODE[bid] || b.code) paths['lookup/' + (MY_CODE[bid] || b.code)] = null;
    if (b.assignedUid) paths['dispatch/' + b.assignedUid + '/' + bid] = null;
    DB.ref().update(paths).then(function() { toast('삭제 완료'); })
      .catch(function(e) { toast('오류: ' + errMsg(e)); });
  });
}

function stBtnClick(btn) {
  var bid = btn.getAttribute('data-bid');
  var st = btn.getAttribute('data-st');
  if (st === '완료') {
    customConfirm('완료 처리하시겠습니까?', function() {
      setStatus(bid, st).then(function() { toast('상태: ' + st); })
        .catch(function(e) { toast('오류: ' + errMsg(e)); });
    });
    return;
  }
  setStatus(bid, st).then(function() { toast('상태: ' + st); })
    .catch(function(e) { toast('오류: ' + errMsg(e)); });
}

function changeStatus(bid, st) {
  setStatus(bid, st).then(function() { toast('상태: ' + st); })
    .catch(function(e) { toast('오류: ' + errMsg(e)); });
}

function assignBtn(btn) {
  if (!isMasterUser()) return toast('마스터만 배정할 수 있습니다.');
  var bid = btn.getAttribute('data-bid');
  var ne = document.getElementById('wa-' + bid);
  var pe = document.getElementById('wp-' + bid);
  if (!ne || !ne.value.trim()) return toast('작업자 이름을 입력하세요.');
  DB.ref('bookings/' + bid).update({
    workerName: ne.value.trim(),
    workerPhone: pe ? pe.value.trim() : '',
    updatedAt: nowMs()
  }, function(err) {
    if (!err) toast('배정 완료(이름·연락처 기록)');
    else toast('오류: ' + errMsg(err));
  });
}

// ── 작업자 목록 / 상세 ────────────────────────────────────
function renderWorkers() {
  var el = document.getElementById('wk-list'); if (!el) return;
  var isM = isMasterUser();
  var wk = WK_LIST.filter(function(w) { return w.name; });
  if (!wk.length) { el.innerHTML = '<div class="empty"><div class="ei">👷</div><p>작업자 없음</p></div>'; return; }
  var lm = {'대기중':'🟢 대기중','연락중':'📞 연락중','이동중':'🚗 이동중','작업중':'🔴 작업중','퇴근':'⚫ 퇴근'};
  var html = '';
  wk.forEach(function(w) {
    var st = w.workerStatus || '대기중';
    var areaSum = getAreaSummary(w);
    html += '<div class="wkc" data-key="' + w.key + '" onclick="openWkModal(this)">'
      + '<div style="flex:1;">'
      + '<div class="fw-bold">' + w.name
      + (isM ? ' <span class="badge bg-secondary" style="font-size:.62rem;">' + (ROLE_LABEL[w.role] || '작업자') + '</span>' : '')
      + '</div>'
      + (w.company ? '<div style="font-size:.75rem;color:#e74c3c;font-weight:700;">🏢 ' + w.company + '</div>' : '')
      + '<div class="text-muted small">' + areaSum + '</div>'
      + '<div class="small mt-1 ' + (st === '대기중' ? 'text-success fw-bold' : 'text-secondary') + '">' + (lm[st] || st) + '</div>'
      + '</div>'
      + '<span style="font-size:.75rem;color:#aaa;">상세 ›</span>'
      + '</div>';
  });
  el.innerHTML = html;
}

function openWkModal(el) {
  var key = el.getAttribute('data-key');
  var isM = isMasterUser();
  var w = WK_LIST.filter(function(x) { return x.key === key; })[0];
  if (!w) return;
  document.getElementById('wk-modal-name').textContent = (w.name || '작업자') + ' 정보';

  var stList = ['대기중','연락중','이동중','작업중','퇴근'];
  var stColor = {'대기중':'#27ae60','연락중':'#8e44ad','이동중':'#f39c12','작업중':'#e74c3c','퇴근':'#555'};
  var stLabel = {'대기중':'🟢 대기중','연락중':'📞 연락중','이동중':'🚗 이동중','작업중':'🔴 작업중','퇴근':'⚫ 퇴근'};
  var areas = w.coverAreas ? Object.keys(w.coverAreas) : (w.area ? w.area.split(',').map(function(a) { return a.trim(); }).filter(Boolean) : []);
  var curSt = w.workerStatus || '대기중';
  var html = '';

  if (isM) {
    html += '<div style="font-size:.74rem;color:#999;margin-bottom:12px;">계정 ID(내부): ' + key + '</div>';
    html += '<div style="font-weight:700;font-size:.88rem;margin-bottom:10px;color:#333;">👤 기본 정보</div>';
    var fields = [
      { id: 'wk-f-name',  label: '이름',     val: w.name    || '', type: 'text', ph: '이름' },
      { id: 'wk-f-id',    label: '아이디',   val: w.id      || '', type: 'text', ph: '아이디' },
      { id: 'wk-f-phone', label: '연락처',   val: w.phone   || '', type: 'tel',  ph: '010-0000-0000' },
      { id: 'wk-f-co',    label: '소속업체', val: w.company || '', type: 'text', ph: '업체명 (선택)' }
    ];
    fields.forEach(function(f) {
      html += '<div style="margin-bottom:10px;">'
        + '<label style="font-size:.75rem;color:#666;display:block;margin-bottom:3px;">' + f.label + '</label>'
        + '<input type="' + f.type + '" id="' + f.id + '" value="' + String(f.val || '').replace(/"/g, '&quot;') + '" placeholder="' + f.ph + '"'
        + ' style="width:100%;padding:10px 12px;border:1px solid #ddd;border-radius:10px;font-size:.88rem;"'
        + ' inputmode="' + (f.type === 'tel' ? 'tel' : 'text') + '" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">'
        + '</div>';
    });
    html += '<div style="background:#f8f9fa;border:1px dashed #ddd;border-radius:10px;padding:9px 11px;font-size:.73rem;color:#777;line-height:1.6;margin-bottom:10px;">'
      + '🔒 비밀번호는 저장하지 않습니다. 비밀번호 변경은 본인만 할 수 있고, 잊으면 다시 가입해야 합니다(무료 등급).</div>';

    html += '<div style="margin-bottom:10px;">'
      + '<label style="font-size:.75rem;color:#666;display:block;margin-bottom:3px;">권한</label>'
      + '<select id="wk-f-role" style="width:100%;padding:10px 12px;border:1px solid #ddd;border-radius:10px;font-size:.88rem;">'
      + ['worker','guest'].map(function(r) {
          return '<option value="' + r + '"' + (w.role === r ? ' selected' : '') + '>' + ROLE_LABEL[r] + '</option>';
        }).join('')
      + '</select></div>';

    html += '<div style="margin-bottom:14px;">'
      + '<label style="font-size:.75rem;color:#666;display:block;margin-bottom:6px;">현재 상태 변경</label>'
      + '<div style="display:flex;flex-wrap:wrap;gap:6px;">';
    stList.forEach(function(s) {
      html += '<button data-st="' + s + '" data-wkkey="' + key + '" onclick="masterSetWkStatus(this)"'
        + ' style="flex:1;min-width:70px;padding:8px 4px;border:2px solid ' + (curSt === s ? stColor[s] : '#eee') + ';border-radius:10px;'
        + 'background:' + (curSt === s ? stColor[s] : '#f9f9f9') + ';color:' + (curSt === s ? '#fff' : '#555') + ';'
        + 'font-size:.75rem;font-weight:700;cursor:pointer;" id="wkst-btn-' + s.replace(/[^가-힣]/g, '') + '">'
        + stLabel[s] + '</button>';
    });
    html += '</div></div>';

    html += '<div style="margin-bottom:14px;">'
      + '<label style="font-size:.75rem;color:#666;display:block;margin-bottom:6px;">담당 지역</label>'
      + '<div id="wk-area-' + key + '" style="max-height:220px;overflow-y:auto;border:1px solid #eee;border-radius:10px;padding:10px;"></div>'
      + '</div>';

    html += '<div style="display:flex;gap:8px;margin-top:4px;">'
      + '<button data-wkkey="' + key + '" onclick="saveMasterEdit(this)"'
      + ' style="flex:2;padding:13px;border:none;border-radius:12px;background:#e74c3c;color:#fff;font-weight:700;font-size:.9rem;cursor:pointer;">✅ 저장</button>'
      + '<button data-wkkey="' + key + '" data-wkname="' + String(w.name || '').replace(/"/g, '&quot;') + '" onclick="deleteMasterWk(this)"'
      + ' style="flex:1;padding:13px;border:1px solid #e74c3c;border-radius:12px;background:#fff;color:#e74c3c;font-weight:700;font-size:.9rem;cursor:pointer;">🗑 삭제</button>'
      + '</div>';
  } else {
    var areaTagHtml = '<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:8px;">';
    if (areas.length) {
      areas.forEach(function(a) { areaTagHtml += '<span style="background:#e8f5e9;color:#2e7d32;padding:4px 10px;border-radius:20px;font-size:.75rem;">' + a + '</span>'; });
    } else { areaTagHtml += '<span style="color:#aaa;font-size:.8rem;">지역 미설정</span>'; }
    areaTagHtml += '</div>';
    html = '<div style="font-size:.85rem;color:#444;line-height:2;">'
      + '<div>🏢 소속: <b>' + (w.company || '미입력') + '</b></div>'
      + '<div>📊 상태: <b>' + (stLabel[curSt] || curSt) + '</b></div>'
      + '<div>📍 담당 지역: ' + getAreaSummary(w) + '</div>'
      + '</div>' + areaTagHtml;
  }

  document.getElementById('wk-modal-body').innerHTML = html;
  document.getElementById('wk-modal').style.display = 'flex';
  if (isM) setTimeout(function() { renderWkAreaSel(key, areas); }, 50);
}

function masterSetWkStatus(btn) {
  if (!isMasterUser()) return toast('마스터만 변경할 수 있습니다.');
  var key = btn.getAttribute('data-wkkey');
  var st = btn.getAttribute('data-st');
  var stColor = {'대기중':'#27ae60','연락중':'#8e44ad','이동중':'#f39c12','작업중':'#e74c3c','퇴근':'#555'};
  var stLabel = {'대기중':'🟢 대기중','연락중':'📞 연락중','이동중':'🚗 이동중','작업중':'🔴 작업중','퇴근':'⚫ 퇴근'};
  document.querySelectorAll('[id^="wkst-btn-"]').forEach(function(b) {
    var bst = b.getAttribute('data-st');
    b.style.background = bst === st ? stColor[bst] : '#f9f9f9';
    b.style.color = bst === st ? '#fff' : '#555';
    b.style.borderColor = bst === st ? stColor[bst] : '#eee';
  });
  var paths = {};
  paths['users/' + key + '/workerStatus'] = st;
  paths['users/' + key + '/updatedAt'] = nowMs();
  paths['public/workers/' + key + '/workerStatus'] = st;
  paths['public/workers/' + key + '/updatedAt'] = nowMs();
  DB.ref().update(paths).then(function() { toast('상태: ' + (stLabel[st] || st)); })
    .catch(function(err) { toast('오류: ' + errMsg(err)); });
}

function deleteMasterWk(btn) {
  if (!isMasterUser()) return toast('마스터만 삭제할 수 있습니다.');
  var key = btn.getAttribute('data-wkkey');
  var name = btn.getAttribute('data-wkname');
  customConfirm('⚠️ ' + name + ' 계정을 앱에서 삭제하겠습니까?\n(로그인 계정 자체는 Firebase 콘솔에서 지워야 합니다)', function() {
    var paths = {};
    paths['users/' + key] = null;
    paths['roles/' + key] = null;
    paths['public/workers/' + key] = null;
    DB.ref().update(paths).then(function() {
      toast('🗑 ' + name + ' 삭제 완료(로그인 계정은 콘솔에서 삭제)');
      closeWkModal();
    }).catch(function(err) { toast('오류: ' + errMsg(err)); });
  });
}

function saveMasterEdit(btn) {
  if (!isMasterUser()) return toast('마스터만 저장할 수 있습니다.');
  var key = btn.getAttribute('data-wkkey');
  var nameEl = document.getElementById('wk-f-name');
  var idEl = document.getElementById('wk-f-id');
  var phoneEl = document.getElementById('wk-f-phone');
  var coEl = document.getElementById('wk-f-co');
  var roleEl = document.getElementById('wk-f-role');
  if (!nameEl || !nameEl.value.trim()) return toast('이름을 입력하세요.');
  var cbs = document.querySelectorAll('input[name="mwk-' + key + '"]:checked');
  var areas = [];
  cbs.forEach(function(cb) { areas.push(cb.value); });
  var areaEl = document.getElementById('wk-area-' + key);
  var hasAreaUI = areaEl && areaEl.children.length > 0;
  if (hasAreaUI && areas.length === 0) return toast('최소 1개 지역을 선택하세요.');
  var map = {};
  areas.forEach(function(a) { map[a] = true; });

  var paths = {};
  paths['users/' + key + '/name'] = nameEl.value.trim();
  paths['users/' + key + '/phone'] = phoneEl ? phoneEl.value.trim() : '';
  paths['users/' + key + '/company'] = coEl ? coEl.value.trim() : '';
  paths['users/' + key + '/updatedAt'] = nowMs();
  if (hasAreaUI) {
    paths['users/' + key + '/coverAreas'] = map;
    paths['users/' + key + '/area'] = areas.join(',');
    paths['public/workers/' + key + '/coverAreas'] = map;
    paths['public/workers/' + key + '/area'] = areas.join(',');
  }
  paths['public/workers/' + key + '/name'] = nameEl.value.trim();
  paths['public/workers/' + key + '/company'] = coEl ? coEl.value.trim() : '';
  paths['public/workers/' + key + '/updatedAt'] = nowMs();
  if (roleEl) paths['roles/' + key] = roleEl.value;

  DB.ref().update(paths).then(function() {
    toast('✅ 저장 완료');
    closeWkModal();
  }).catch(function(err) { toast('오류: ' + errMsg(err)); });
}

// ── 회원 관리(가입 승인) ──────────────────────────────────
function renderMembers() {
  var pe = document.getElementById('mem-pend'), ae = document.getElementById('mem-appr');
  if (!pe || !ae) return;
  var pend = [], appr = [];
  MEMBERS.forEach(function(m) {
    if (m.role === 'master' || m.key === (CU && CU.key)) return;
    if (m.status === 'pending') pend.push(m);
    if (m.status === 'approved') appr.push(m);
  });
  pe.innerHTML = pend.length ? pend.map(function(m) {
    return '<div class="memc"><div><strong>' + (m.name || '') + '</strong> <span class="text-muted small">(' + (m.id || '') + ')</span></div>'
      + '<div class="text-muted small">' + (m.phone || '') + ' · ' + (m.area || '') + '</div>'
      + '<div class="mact"><button class="mb2 mb2-g" data-key="' + m.key + '" onclick="apprBtn(this)">✅ 승인</button>'
      + '<button class="mb2 mb2-r" data-key="' + m.key + '" onclick="rejBtn(this)">❌ 거절</button></div></div>';
  }).join('') : '<p class="text-muted small">대기 없음</p>';
  ae.innerHTML = appr.length ? appr.map(function(m) {
    return '<div class="memc"><div><strong>' + (m.name || '') + '</strong>'
      + ' <span class="badge ' + (m.role === 'worker' ? 'bg-secondary' : 'bg-light text-dark') + '" style="font-size:.62rem;">' + (ROLE_LABEL[m.role] || '게스트') + '</span>'
      + ' <span class="text-muted small">(' + (m.id || '') + ')</span></div>'
      + '<div class="text-muted small">' + (m.phone || '') + ' · ' + (m.area || '') + '</div>'
      + '<div class="mact">'
      + (m.role === 'worker'
          ? '<button class="mb2 mb2-x" data-key="' + m.key + '" onclick="demBtn(this)">⬇️ 게스트</button>'
          : '<button class="mb2 mb2-b" data-key="' + m.key + '" onclick="proBtn(this)">⬆️ 작업자</button>')
      + '<button class="mb2 mb2-r" data-key="' + m.key + '" onclick="revBtn(this)">🚫 정지</button>'
      + '</div></div>';
  }).join('') : '<p class="text-muted small">승인된 회원 없음</p>';
}

function approveMember(key, role) {
  var m = MEMBERS.filter(function(x) { return x.key === key; })[0] || {};
  var paths = {};
  paths['users/' + key + '/status'] = 'approved';
  paths['users/' + key + '/updatedAt'] = nowMs();
  paths['roles/' + key] = role || 'worker';
  paths['public/workers/' + key + '/name'] = m.name || '';
  paths['public/workers/' + key + '/company'] = m.company || '';
  paths['public/workers/' + key + '/area'] = m.area || '';
  paths['public/workers/' + key + '/workerStatus'] = m.workerStatus || '대기중';
  paths['public/workers/' + key + '/updatedAt'] = nowMs();
  if (m.coverAreas) paths['public/workers/' + key + '/coverAreas'] = m.coverAreas;
  DB.ref().update(paths).then(function() { toast('✅ 승인 완료 — ' + (m.name || '')); })
    .catch(function(e) { toast('오류: ' + errMsg(e)); });
}

function apprBtn(b) { if (!isMasterUser()) return toast('마스터만 승인할 수 있습니다.'); approveMember(b.getAttribute('data-key'), 'worker'); }
function rejBtn(b) {
  if (!isMasterUser()) return toast('마스터만 거절할 수 있습니다.');
  var key = b.getAttribute('data-key');
  var paths = {}; paths['users/' + key + '/status'] = 'rejected'; paths['users/' + key + '/updatedAt'] = nowMs(); paths['public/workers/' + key] = null;
  DB.ref().update(paths).then(function() { toast('거절 처리'); }).catch(function(e) { toast('오류: ' + errMsg(e)); });
}
function revBtn(b) {
  if (!isMasterUser()) return toast('마스터만 정지할 수 있습니다.');
  var key = b.getAttribute('data-key');
  customConfirm('계정을 정지하겠습니까?', function() {
    var paths = {}; paths['users/' + key + '/status'] = 'rejected'; paths['users/' + key + '/updatedAt'] = nowMs(); paths['public/workers/' + key] = null;
    DB.ref().update(paths).then(function() { toast('정지 완료'); }).catch(function(e) { toast('오류: ' + errMsg(e)); });
  });
}
function proBtn(b) {
  if (!isMasterUser()) return toast('마스터만 변경할 수 있습니다.');
  DB.ref('roles/' + b.getAttribute('data-key')).set('worker')
    .then(function() { toast('작업자로 변경'); }).catch(function(e) { toast('오류: ' + errMsg(e)); });
}
function demBtn(b) {
  if (!isMasterUser()) return toast('마스터만 변경할 수 있습니다.');
  DB.ref('roles/' + b.getAttribute('data-key')).set('guest')
    .then(function() { toast('게스트로 변경'); }).catch(function(e) { toast('오류: ' + errMsg(e)); });
}



// ── 초기화
document.addEventListener('touchstart', function f() { unlockAudio(); document.removeEventListener('touchstart', f); }, {once:true});
document.addEventListener('click', function f() { unlockAudio(); document.removeEventListener('click', f); }, {once:true});
initAuth();

