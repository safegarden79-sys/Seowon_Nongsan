/* 서원농산 작업 체크 — 공유 서버
   외부 라이브러리 없이 Node 만으로 동작한다.  실행:  node server.js
   기본 포트 3000. 환경변수 PORT 로 변경 가능. */

const http   = require("http");
const fs     = require("fs");
const path   = require("path");
const crypto = require("crypto");
const webpush = require("./webpush");

const ROOT   = __dirname;
/* 자료를 어디에 둘지. Render 에 유료 디스크를 붙이면 그 경로를 DATA_DIR 로 준다.
   (예: DATA_DIR=/var/data) 그러면 다시 배포해도 자료가 살아남는다.
   주지 않으면 지금까지처럼 프로그램 폴더에 둔다. */
const DIR    = path.resolve(process.env.DATA_DIR || ROOT);   // 상대 경로로 들어와도 절대 경로로 바꾼다
const DATA   = path.join(DIR, "data.json");
const BACKUP = path.join(DIR, "backup");
const PORT   = process.env.PORT || 3000;
/* 주문 사진 글자 인식(챙길 품목 → 📷 주문 올리기)을 구글 Vision 에 맡길 때 쓰는 열쇠. 없으면 폰에서 직접 읽는다(Tesseract). */
const VISION_KEY = process.env.GOOGLE_VISION_KEY || "";
/* 날짜별 낙찰 기록(history)을 며칠까지 보관할지. 캘린더에서 "최근 한 달"을 보여주려는
   용도라 여유 있게 40일로 둔다. */
const HISTORY_DAYS = 40;
/* 재고 관리에서 '전량 출고'한 줄(출고 기록)을 며칠까지 보관할지. 소요금액을 월별로
   적산해 보려는 용도라 1년 넘게 둔다. */
const SHIPPED_DAYS = 400;

if (!fs.existsSync(DIR))    fs.mkdirSync(DIR, { recursive: true });

/* 자료를 정말 붙여둔 디스크에 쓰고 있는지 한눈에 보이게 한다.
   디스크를 붙이고도 DATA_DIR 를 안 주면 프로그램 폴더에 쓰게 되는데,
   그러면 다시 배포할 때마다 그날 자료가 사라진다. 겉으로는 멀쩡해 보여서 놓치기 쉽다. */
const 자료위치 = (() => {
  /* DATA_DIR 를 '/var/data' 가 아니라 'var/data' 로 넣으면 프로그램 폴더 안에 만들어진다.
     쓰기는 되므로 겉으로는 멀쩡해 보이지만 배포 때 그대로 사라진다. 그래서 경로가
     프로그램 폴더 안쪽인지를 먼저 본다. */
  const 안쪽 = DIR === ROOT || DIR.startsWith(ROOT + path.sep);
  try {
    const t = path.join(DIR, ".쓰기시험");
    fs.writeFileSync(t, "1"); fs.unlinkSync(t);
  } catch (e) { return DIR + " — 쓸 수 없습니다! (" + e.code + ")"; }
  if (DIR === ROOT) return "프로그램 폴더 — 배포하면 사라집니다";
  if (안쪽) return DIR + " — 프로그램 폴더 안이라 배포하면 사라집니다 (DATA_DIR 를 / 로 시작하는 경로로 고치세요)";
  return DIR + " — 배포해도 남습니다";
})();

/* 화면 파일이 바뀌면 이 값이 달라진다. 접속자에게 함께 내려보내서
   새 판이 올라오면 각자 폰이 스스로 받아 적용하게 한다. */
const BUILD = (() => {
  const h = crypto.createHash("sha1");
  for (const f of ["index.html", "sw.js"]) {
    try { h.update(fs.readFileSync(path.join(ROOT, f))); } catch (e) {}
  }
  return h.digest("hex").slice(0, 8);
})();

/* ---------- 상태 ---------- */
let state = { version: 0, lots: {}, got: {}, cars: {}, notes: {}, lotnotes: {}, history: {},
  inv: {}, shipped: {}, pollers: {}, pickup: {}, reauc: {}, log: [], workday: today() };

function today() {
  const d = new Date(Date.now() + 9 * 3600e3);      // 한국 시간 기준
  return d.toISOString().slice(0, 10);
}
try {
  if (fs.existsSync(DATA)) state = Object.assign(state, JSON.parse(fs.readFileSync(DATA, "utf8")));
} catch (e) { console.error("기존 자료를 읽지 못했습니다. 새로 시작합니다.", e.message); }
if (!state.history) state.history = {};
if (!state.inv)     state.inv = {};
if (!state.shipped) state.shipped = {};
/* 실수 대비 — 손으로 지운 낙찰 줄(trash)과, 재고에서 빠질 때의 잔여 수량(lastLeft). 낙찰 기록 화면에서 재고로 되돌릴 때 쓴다.
   둘 다 HISTORY_DAYS 지나면 pruneHistory 가 정리한다 */
if (!state.trash) state.trash = {};
if (!state.lastLeft) state.lastLeft = {};
if (!state.pollers) state.pollers = {};
if (!state.pickup)  state.pickup = {};    // 대기 표시 (오늘 작업용 — 새 작업 시작·낙찰 전체 삭제로 비운다)
if (!state.need)    state.need = {};      // 품목별 거래처 필요분 — 낙찰 날짜 → 품목 → {"segyero|특": 수량, ...}
if (!state.round1)  state.round1 = {};    // 1차 반입완료 — 낙찰 날짜 → {ids:[그때 다 챙긴 줄], by, at}. 그 줄들을 따로 접어 둔다
if (!state.split)   state.split = {};     // 낙찰 줄별 가게출·타출 수량 — id → {s: 가게출, o: 타출} (잔여 = 수량 − 둘)
if (!state.reauc)   state.reauc = {};     // 재경매로 분류한 줄 (지난 날짜 합계에도 쓰이므로 기록처럼 남긴다)
if (!state.pushSubs) state.pushSubs = {};
/* 🔐 기기 승인 (2026-12-18) — 새 폰은 관리자(호열) 폰에서 수락해야 앱을 볼 수 있다.
   기기 id 는 폰 쿠키(sdev)에 두고, state.devices[id] = {user, model, ua, code, status: pending|ok|no, at, by, seen}. */
if (!state.devices) state.devices = {};
/* 안드로이드 앱(APK) 알림을 켠 사람 — 그 사람에게는 웹 푸시를 또 보내지 않는다(같은 폰에 크롬 알림까지 두 번 뜨던 문제, 2026-12-20) */
if (!state.appNotify) state.appNotify = {};
if (!state.devGateSince) state.devGateSince = Date.now();   // 이 기능이 처음 켜진 때 — 이때부터 48시간은 원래 쓰던 폰을 그대로 들인다
if (!state.fifo)    state.fifo = {};      // 선입선출 준비표 — 경매일 → 품목 → {plan, memo, done, by, at}
if (!state.prep)    state.prep = {};      // 경매 전 준비 양식 — 경매일 → 줄(품목|규격) → 칸 → 수량 (화면에서는 뺐다)
/* ✅ 챙길 품목 = 거래처 주문 원본 — 경매일 → { segyero|ilil|chorok: {imgs:[{f,by,at}], text, by, at} }
   붙여 넣은 글·사진을 그대로 둔다. 사진 파일은 DATA_DIR/orders/ (40일 지나면 함께 정리) */
if (!state.orders)  state.orders = {};
const ORD_DIR = path.join(DIR, "orders");
try { fs.mkdirSync(ORD_DIR, { recursive: true }); } catch (e) {}
const ORD_WHO = { segyero: "세계로", ilil: "일일향", baechu: "배추전", chorok: "초록" };

/* ---------- 새 낙찰 알림 ----------
   ① 웹 푸시: 아이폰(홈 화면에 추가한 앱)·크롬이 '알림 허용'하면 구독을 받아 두고, 새 낙찰 때 보낸다.
   ② 안드로이드 서원농산 앱(APK): 앱 안의 알림 서비스가 /api/notify 에 붙어 있다가 받으면 알림을 띄운다.
      (APK 의 웹뷰는 웹 푸시를 못 받으므로 앱이 직접 띄운다) */
const VAPID = webpush.loadVapid(path.join(DIR, "vapid.json"));
const notifyClients = new Set();
function lotLine(r) {
  const unit = parseFloat(r.unit) ? parseFloat(r.unit) + "kg " : "";
  const item = String(r.item || "").replace(/\s+/g, "").replace(/^(.+)\((.+)\)$/, "$2$1");   // 고추(꽈리) → 꽈리고추
  return `${String(r.mkt || "").replace("청과", "")} ${item} · ${r.who || "-"} · ${unit}${r.grade || ""} ${r.qty}박스 · ${Number(r.price || 0).toLocaleString("ko-KR")}원`;
}
function notifyNewLots(rows) {
  if (!rows.length) return;
  const 시장 = {};
  rows.forEach(r => { const m = String(r.mkt || "").replace("청과", ""); 시장[m] = (시장[m] || 0) + 1; });
  const msg = {
    title: rows.length === 1 ? "🔔 새 낙찰" : `🔔 새 낙찰 ${rows.length}줄 (${Object.entries(시장).map(([m, n]) => m + " " + n).join(" · ")})`,
    body: rows.slice(0, 4).map(lotLine).join("\n") + (rows.length > 4 ? `\n외 ${rows.length - 4}줄` : ""),
    tag: "lots-" + Date.now(), at: Date.now(), n: rows.length
  };
  const line = "event: lots\ndata: " + JSON.stringify(msg) + "\n\n";
  for (const res of notifyClients) { try { res.write(line); } catch (e) { notifyClients.delete(res); } }
  const subject = state.publicUrl || "https://seowon-nongsan.local";
  for (const [ep, s] of Object.entries(state.pushSubs)) {
    if (appNotifyOn(subUser(s))) continue;      // 이 사람은 안드로이드 앱 알림으로 받는다 → 한 낙찰에 한 번만
    webpush.send(s.sub, msg, VAPID, subject).then(r => {
      if (r.gone) { delete state.pushSubs[ep]; persist(); }
      else if (!r.ok) console.error("웹 푸시 실패", r.status, r.error || "", ep.slice(0, 60));
    });
  }
}

/* 캘린더용 날짜별 기록을 너무 오래된 것부터 지운다 (매일 들어오는 낙찰 줄마다 부른다) */
function pruneHistory() {
  const cutoff = Date.now() - HISTORY_DAYS * 86400e3;
  for (const d of Object.keys(state.history)) {
    const t = new Date(d + "T00:00:00+09:00").getTime();
    if (isNaN(t) || t < cutoff) delete state.history[d];
  }
  for (const d of Object.keys(state.prep || {})) {
    const t = new Date(d + "T00:00:00+09:00").getTime();
    if (isNaN(t) || t < cutoff) delete state.prep[d];
  }
  for (const d of Object.keys(state.fifo || {})) {
    const t = new Date(d + "T00:00:00+09:00").getTime();
    if (isNaN(t) || t < cutoff) delete state.fifo[d];
  }
  for (const d of Object.keys(state.orders || {})) {          // 주문 원본도 같은 기간만 두고, 사진 파일도 지운다
    const t = new Date(d + "T00:00:00+09:00").getTime();
    if (!isNaN(t) && t >= cutoff) continue;
    for (const w of Object.keys(state.orders[d] || {}))
      for (const im of ((state.orders[d][w] || {}).imgs || [])) { try { fs.unlinkSync(path.join(ORD_DIR, im.f)); } catch (e) {} }
    delete state.orders[d];
  }
  for (const d of Object.keys(state.need || {})) {
    const t = new Date(d + "T00:00:00+09:00").getTime();
    if (isNaN(t) || t < cutoff) delete state.need[d];
  }
  for (const d of Object.keys(state.round1 || {})) {
    const t = new Date(d + "T00:00:00+09:00").getTime();
    if (isNaN(t) || t < cutoff) delete state.round1[d];
  }
  for (const box of [state.trash, state.lastLeft]) for (const id of Object.keys(box || {})) {
    const t = new Date(String(id).split("|")[2] + "T00:00:00+09:00").getTime();
    if (!(t >= cutoff)) delete box[id];
  }
  for (const id of Object.keys(state.split || {})) {           // 가게출·타출도 그 날짜 기록과 함께 정리
    const t = new Date(String(id).split("|")[2] + "T00:00:00+09:00").getTime();
    if (!(t >= cutoff)) delete state.split[id];
  }
  /* 재경매 표시도 그 날짜 기록과 함께 정리한다 (id = K|시장|날짜|번호|수량|단가) */
  for (const id of Object.keys(state.reauc || {})) {
    const t = new Date(String(id).split("|")[2] + "T00:00:00+09:00").getTime();
    if (t < cutoff) delete state.reauc[id];
  }
}
pruneHistory();

/* 낙찰 줄을 날짜별 영구 기록에도 함께 쌓는다. 이 기록은 '낙찰 내역 전체 삭제'나
   '새 작업 시작'을 눌러도 지워지지 않는다 — 캘린더에서 지난 날짜를 다시 볼 수 있어야 하기 때문이다. */
function addToHistory(rows) {
  (rows || []).forEach(r => {
    if (!r || !r.id || !r.date) return;
    state.history[r.date] = state.history[r.date] || {};
    state.history[r.date][r.id] = Object.assign({}, state.history[r.date][r.id] || {}, r);
  });
}

/* ---------- 재고 관리 (재고) ----------
   낙찰 줄은 들어오는 즉시 재고 목록(state.inv)에 잔여 수량 = 낙찰 수량으로 올라간다. 화면(재고 관리 탭)에는
   경매일이 지난 줄만 보이고, 오늘 경매일 줄은 하루가 지나면 rollover() 가 오늘 목록에서 빼면서 보이게 된다.
   이 목록은 '새 작업 시작'·'낙찰 내역 전체 삭제'와 상관없이 날을 넘겨 남는다 — 어제 받은
   물건이 오늘도 창고에 남아 있을 수 있기 때문이다. '전량 출고'를 누르면 목록에서 빠지고
   출고 기록(state.shipped)으로 옮겨져 소요금액 적산에 쓰인다. 이미 출고한 줄은 같은 id 로
   다시 들어와도(poller 재전송) 목록에 되살리지 않는다. */
/* 재고 관리 줄은 낙찰(경매일) 뒤 10일이 지나면 자동으로 지운다. 경매일 = id 안의 날짜(없으면 date).
   예: 11/01 낙찰 → 11/11 이 되면 삭제. 🔒 고정한 줄은 손으로 풀기 전까지 지우지 않는다. */
const INV_KEEP_DAYS = 10;
const invDay = r => { const d = String((r && r.id) || "").split("|")[2] || ""; return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : String((r && r.date) || ""); };
function invExpireDay() { return new Date(Date.parse(today() + "T00:00:00Z") - INV_KEEP_DAYS * 864e5).toISOString().slice(0, 10); }
const invExpired = r => { const d = invDay(r); return !!d && d <= invExpireDay(); };
/* 날짜별 기록에서 그 줄 — 보통 id 안의 날짜에 있지만 날짜를 손으로 옮긴 줄은 다른 날짜에 있다 */
function histLot(id) {
  const d = String(id).split("|")[2];
  if ((state.history[d] || {})[id]) return state.history[d][id];
  for (const day of Object.values(state.history)) if (day[id]) return day[id];
  return null;
}
function pruneInv() {
  const gone = Object.values(state.inv).filter(r => invExpired(r) && !r.lock && !r.kept);   // 고정했거나 기록에서 되살린 줄은 남긴다
  if (!gone.length) return 0;
  for (const r of gone) { state.lastLeft[r.id] = r.left; delete state.inv[r.id]; }
  return gone.length;
}
function addToInv(rows, now) {
  let n = 0;
  (rows || []).forEach(r => {
    if (!r || !r.id || state.shipped[r.id]) return;
    if (invExpired(r) && !state.inv[r.id]) return;     // 10일 지난 낙찰은 재고에 새로 올리지 않는다
    const old = state.inv[r.id];
    const qty = Number(r.qty) || 0;
    if (old) {
      state.inv[r.id] = Object.assign({}, old, r, { left: Math.min(old.left, qty) });
    } else {
      state.inv[r.id] = Object.assign({}, r, { left: qty, inAt: now });
      n++;
    }
  });
  return n;
}
function pruneShipped() {
  const cutoff = Date.now() - SHIPPED_DAYS * 86400e3;
  for (const id of Object.keys(state.shipped)) {
    if (!(state.shipped[id].shippedAt >= cutoff)) delete state.shipped[id];
  }
}
pruneShipped();

/* 매 변경마다 즉시 저장한다. 임시 파일에 쓴 뒤 바꿔치기해서
   저장 도중 서버가 꺼져도 자료가 깨지지 않는다. */
let seenDirty = false;   // 기기 '마지막 접속'(seen)만 바뀌고 아직 저장 안 됨
function persist() {
  seenDirty = false;
  try {
    const tmp = DATA + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, DATA);
  } catch (e) { console.error("저장 실패", e.message); }
}

/* ---------- 접속자에게 밀어주기 (SSE) ---------- */
const clients = new Set();
/* history(날짜별 기록)와 shipped(출고 기록)는 꽤 커질 수 있어서 실시간으로 계속 내려보내는
   자료에는 안 싣는다. 캘린더는 /api/history*, 재고 관리의 출고 기록은 /api/shipped 로
   필요할 때만 따로 받아간다. */
const payload = () => {
  const { history, shipped, trash, lastLeft, pushSubs, devices, devGateSince, appNotify, ...rest } = state;
  return Object.assign({ build: BUILD, now: Date.now(), vision: !!VISION_KEY }, rest);   // 판 번호·서버 시각·글자 인식기 유무를 얹어 보낸다
};
/* 웹 푸시 구독의 사람 = 그 구독을 만든 승인 기기의 이름(없으면 구독 때 적은 이름) */
const subUser = s => (s.dev && state.devices[s.dev] && state.devices[s.dev].user) || s.user || "";
/* 안드로이드 앱이 '알림 켜짐'을 알려 온 지 36시간 안이면 그 사람은 앱으로 받는 중으로 본다 */
const APP_NOTIFY_MS = 36 * 3600e3;
const appNotifyOn = u => { const a = u && state.appNotify[u]; return !!(a && a.on && Date.now() - a.at < APP_NOTIFY_MS); };

/* ---------- 🔐 기기 승인 ---------- */
const DEV_ADMINS = ["호열"];                     // 이 이름으로 승인된 폰이 다른 폰을 수락·거절한다
const DEV_LEGACY_MS = 48 * 3600e3;               // 기능이 켜진 뒤 48시간은 '원래 쓰던 폰'(이름이 저장돼 있던 폰)을 바로 들인다
/* 수집기(PC)는 쿠키가 없다 — 낙찰·신호·백필 조작만 기기 승인 없이 받는다 */
const POLLER_OPS = new Set(["lots", "poll", "histlots"]);
function cookieOf(req, k) {
  const m = String(req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + k + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}
function devOf(req) {
  const id = cookieOf(req, "sdev");
  const d = id && state.devices[id];
  if (d) { d.seen = Date.now(); seenDirty = true; }
  return d ? Object.assign({ id }, d) : null;
}
const devOK = d => !!(d && d.status === "ok");
const devAdmin = d => devOK(d) && DEV_ADMINS.includes(d.user);
function modelOf(ua) {
  ua = String(ua || "");
  const a = ua.match(/Android [\d.]+;(?: [^;)]*;)*? ?([^;)]+?)(?: Build\/[^;)]*)?\)/);
  if (/iPhone/.test(ua)) return "아이폰";
  if (/iPad/.test(ua)) return "아이패드";
  if (a && a[1] && !/^(K|wv|Linux)$/.test(a[1].trim())) return a[1].trim();
  if (/Android/.test(ua)) return "안드로이드";
  if (/Windows/.test(ua)) return "윈도우 PC";
  if (/Macintosh/.test(ua)) return "맥";
  return "알 수 없는 기기";
}
const devPublic = (id, d) => ({ id, user: d.user, model: d.model, code: d.code, status: d.status, at: d.at, by: d.by, seen: d.seen, app: d.app });
/* 관리자 폰에 '새 기기 접속 요청' 알림 — 화면은 SSE(event: dev), 휴대폰 알림은 관리자 폰의 웹 푸시 */
function announceDevice(id, d) {
  const line = "event: dev\ndata: " + JSON.stringify({ pending: Object.values(state.devices).filter(x => x.status === "pending").length }) + "\n\n";
  for (const res of clients) { if (devAdmin(res.dev)) try { res.write(line); } catch (e) {} }
  const msg = { title: "🔐 새 기기 접속 요청", body: `${d.user} 이름으로 · ${d.model}\n확인 번호 ${d.code} — SEOWONY 를 열어 수락하세요`, tag: "dev-" + id, at: Date.now() };
  const subject = state.publicUrl || "https://seowon-nongsan.local";
  for (const [ep, sub] of Object.entries(state.pushSubs)) {
    const sd = sub.dev && state.devices[sub.dev];
    if (!(sd && sd.status === "ok" && DEV_ADMINS.includes(sd.user))) continue;
    webpush.send(sub.sub, msg, VAPID, subject).then(r => { if (r.gone) { delete state.pushSubs[ep]; persist(); } });
  }
}
/* 승인이 풀린 기기의 실시간 연결은 바로 끊는다 */
function dropDevice(id) {
  for (const res of clients) if (res.dev && res.dev.id === id) { try { res.end(); } catch (e) {} clients.delete(res); }
}
function denyJSON(res, d) {
  res.writeHead(403, { "Content-Type": TYPES[".json"] });
  res.end(JSON.stringify({ ok: false, device: d ? d.status : "none", error: "이 기기는 아직 승인되지 않았습니다" }));
}

function broadcast() {
  const msg = "data: " + JSON.stringify(payload()) + "\n\n";
  for (const res of clients) { try { res.write(msg); } catch (e) { clients.delete(res); } }
}
/* 수집기(poller) 신호만 가볍게 밀어준다. 몇 초마다 오므로 전체 상태·기록·저장은 건드리지 않는다. */
function broadcastPollers() {
  const msg = "event: poll\ndata: " + JSON.stringify({ pollers: state.pollers, now: Date.now() }) + "\n\n";
  for (const res of clients) { try { res.write(msg); } catch (e) { clients.delete(res); } }
}
/* 수집기가 사이트에서 줄을 처음 본 때(seenAt) → 서버가 받은 때까지 걸린 시간. 최근 50개만 둔다. */
const lagLog = [];
function lagStats() {
  if (!lagLog.length) return null;
  const a = lagLog.map(x => x.lag).sort((x, y) => x - y);
  return { n: a.length, 최근: lagLog[lagLog.length - 1].lag, 중간: a[Math.floor(a.length / 2)], 최대: a[a.length - 1],
    초과3초: a.filter(x => x > 3000).length };
}
/* 작업 기록 한 줄 = {at, by(행동한 사람), text(한 일), lots?(대상 낙찰 줄의 품목·등급·단량·수량·생산자), more?(다 못 적은 줄 수)} */
const LOG_LOTS = 30;
const logLot = l => { const o = {}; for (const k of ["item", "grade", "unit", "qty", "who", "mkt"]) if (l[k] != null && l[k] !== "") o[k] = l[k]; return o; };
function bump(by, text, lots) {
  state.version++;
  if (text) {
    const e = { at: Date.now(), by, text };
    const ls = (Array.isArray(lots) ? lots : [lots]).filter(Boolean);
    if (ls.length) { e.lots = ls.slice(0, LOG_LOTS).map(logLot); if (ls.length > LOG_LOTS) e.more = ls.length - LOG_LOTS; }
    state.log.unshift(e);
    state.log = state.log.slice(0, 60);
  }
  persist();
  broadcast();
}

/* 기록에 남길 줄 이름. 오늘 목록에 없으면 그 날짜 기록에서 찾는다. */
/* id 로 낙찰 줄을 찾는다: 오늘 목록 → 재고 → 출고 기록 → 날짜별 기록. 없으면 id 안의 수량이라도 */
function lotOf(id) {
  const p = String(id).split("|");
  return state.lots[id] || state.inv[id] || state.shipped[id] || (state.history[p[2]] || {})[id]
    || { item: "낙찰 줄", qty: Number(p[4]) || undefined };
}
const 시장0 = rows => { const m = {}; (rows || []).forEach(r => { if (r && r.mkt) m[r.mkt] = 1; }); return m; };

/* 서울청과 마이페이지(auction.asp)는 날짜 없이 '오늘' 치만 보여 주는데, 밤 22:30 수집을 시작할 때
   사이트가 아직 어젯밤 경매 결과를 보여 주는 날이 있다. 수집기는 15시 이후 읽은 줄에 내일 경매일을 붙이므로
   어제 낙찰이 오늘 경매일로 한 번 더 들어온다(2026-11-18 밤: 11/18 서울 8줄이 11/19 로 똑같이 들어옴).
   그래서 한 번에 들어온 서울청과 줄이 그 날짜 '전날' 기록과 번호·생산자·품목·단위·등급·수량·단가까지
   모두 같으면 그 묶음의 서울 줄을 지난 경매 줄로 보고 버린다. (새 낙찰이 하나라도 섞이면 사이트가 오늘 경매로
   바뀐 것이므로 그대로 받는다 — 진짜로 어제와 똑같은 낙찰이 우연히 나와도 놓치지 않게.) */
const lotSig = r => [r.mkt, r.no, r.who, r.item, r.unit, r.grade, r.qty, r.price].map(x => String(x ?? "").trim()).join("|");
const prevDay = d => new Date(Date.parse(d + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
function staleSeoulRows(rows) {
  const byDate = {};
  (rows || []).forEach(r => {
    if (r && r.id && r.mkt === "서울청과" && /^\d{4}-\d{2}-\d{2}$/.test(String(r.date || "")) && !state.lots[r.id])
      (byDate[r.date] = byDate[r.date] || []).push(r);
  });
  const out = new Set();
  for (const [d, rs] of Object.entries(byDate)) {
    const prev = state.history[prevDay(d)];
    if (!prev) continue;
    const sigs = new Set(Object.values(prev).map(lotSig));
    if (rs.every(r => sigs.has(lotSig(r)))) rs.forEach(r => out.add(r));
  }
  return out;
}

/* ---------- 작업 처리 ---------- */
function applyOp(user, op, meta = {}) {
  const now = Date.now();
  /* 수집기가 보낸 시각(그 PC 시계). 받은 시각과의 차 = PC 시계 차이 + 전송 시간 */
  const net = Number(meta.sentAt) > 0 ? now - Number(meta.sentAt) : null;
  const by = String(user || "?").slice(0, 12);

  switch (op.t) {
    case "lots": {                                   // 실시간 수집기(또는 직접 추가)가 넣은 낙찰 줄 반영
      if (!op.quiet) {
        const stale = staleSeoulRows(op.rows);
        if (stale.size) {
          op = Object.assign({}, op, { rows: (op.rows || []).filter(r => !stale.has(r)) });
          bump(by, `서울청과 지난 경매 줄 ${stale.size}줄 무시 (사이트가 아직 어제 낙찰을 보여 줌)`);
          if (!op.rows.length) return;
        }
      }
      let added = 0, updated = 0; const fresh = [], changed = [];
      (op.rows || []).forEach(r => {
        if (!r.id) return;
        const old = state.lots[r.id];
        state.lots[r.id] = Object.assign({}, old || {}, r, {
          addedBy: old ? old.addedBy : by,
          addedAt: old ? old.addedAt : now,
          updatedBy: by, updatedAt: now
        });
        if (old && ["item", "grade", "unit", "qty", "who"].some(k => k in r && String(old[k] ?? "") !== String(r[k] ?? ""))) changed.push(r);
        if (old) updated++; else { added++; fresh.push(r); }
        if (state.got[r.id] && state.got[r.id].n > r.qty) state.got[r.id].n = r.qty;
      });
      addToHistory(op.rows);                          // 캘린더용 날짜별 기록에도 함께 남긴다
      pruneHistory();
      addToInv(op.rows, now);                         // 재고 관리(재고) 목록에도 올린다
      /* 수집기(poller)가 마지막으로 낙찰을 올린 때. 화면과 /api/health 에서 poller 가 살아 있는지 본다. */
      const seen = (op.rows || []).map(r => Number(r && r.seenAt)).filter(x => x > 0);
      const lag = seen.length ? Math.max(0, now - Math.min(...seen)) : null;
      if (lag != null) { lagLog.push({ at: now, lag, mkt: Object.keys(시장0(op.rows)).join("·") }); if (lagLog.length > 50) lagLog.shift(); }
      if (!op.quiet) state.lastLots = { at: now, by, n: (op.rows || []).length, lag, net };   // 되살리기(quiet)는 수집기 수신으로 치지 않는다
      /* 어느 시장에서 몇 줄이 들어왔는지 함께 적는다. 한 번에 여러 줄이 들어왔을 때
         시장이 뒤섞이지 않았는지 기록만 보고 확인할 수 있다. */
      const 시장 = {};
      (op.rows || []).forEach(r => { if (r && r.mkt) 시장[r.mkt] = (시장[r.mkt] || 0) + 1; });
      const 내역 = Object.keys(시장).map(m => `${m} ${시장[m]}`).join(" · ");
      if (!op.quiet) notifyNewLots(fresh);            // 새로 생긴 줄만 알림 (같은 줄 갱신은 알리지 않는다). quiet = 되살리기용, 알림 없음
      /* 줄마다 한 줄씩 보인다(화면이 '서울 낙찰'처럼 시장을 붙인다). 새 줄도 바뀐 줄도 없으면 줄 수만 */
      if (fresh.length) bump(by, "낙찰", fresh);
      if (changed.length) bump(by, "낙찰 갱신", changed);
      if (!fresh.length && !changed.length) bump(by, `낙찰 ${updated}줄 다시 받음${내역 ? ` (${내역})` : ""}`);
      return;
    }
    case "poll": {                                   // 수집기 신호 — 시장별 로그인 세션 상태 (몇 초마다 온다)
      const mkt = String(op.mkt || "");
      if (!["서울청과", "동화청과"].includes(mkt)) return;
      const session = ["ok", "expired", "error"].includes(op.session) ? op.session : "error";
      const old = state.pollers[mkt] || {};
      state.pollers[mkt] = {
        session, msg: String(op.msg || "").slice(0, 120), at: now, by,
        okAt: session === "ok" ? now : (old.okAt || null),
        since: old.session === session ? old.since : now,
        interval: Math.max(0, Math.min(600, Number(op.interval) || 0)) || null,   // 수집기가 몇 초마다 확인하는지
        net,                                          // PC 시계 차이 + 전송 시간(ms). 낙찰 지연에서 이만큼은 시계 탓일 수 있다
        rows: Number.isFinite(Number(op.rows)) ? Number(op.rows) : (old.rows ?? null) // 그 시장 화면의 낙찰 줄 수
      };
      if (old.session !== session) {                 // 상태가 바뀔 때만 기록·저장한다
        const 말 = { ok: "로그인 정상", expired: "로그인 만료!", error: "확인 오류" }[session];
        bump(by, `${mkt} ${말}${op.msg ? ` (${String(op.msg).slice(0, 40)})` : ""}`);
      } else broadcastPollers();
      return;
    }
    case "histlots": {                                // 지난 낙찰 내역 백필 — 오늘 작업 목록(state.lots)에는 넣지 않는다
      let n = 0;
      (op.rows || []).forEach(r => { if (r && r.id && r.date) n++; });
      addToHistory(op.rows);
      pruneHistory();
      bump(by, `지난 낙찰 내역 ${n}줄 가져옴`);
      return;
    }
    case "invimport": {                              // 캘린더 기록에서 기간을 골라 재고 관리 목록으로 불러온다
      const from = String(op.from || ""), to = String(op.to || "9999-12-31");
      const rows = [];
      Object.keys(state.history).filter(d => d >= from && d <= to)
        .forEach(d => rows.push(...Object.values(state.history[d])));
      const n = addToInv(rows, now);
      bump(by, `재고 관리로 ${n}줄 불러옴 (${from}~${op.to || "오늘"})`);
      return;
    }
    case "invrestore": {                             // 낙찰 기록에서 고른 줄을 재고로 되돌린다 (kept = 10일 자동 삭제에서 제외)
      const done = [];
      for (const x of (Array.isArray(op.items) ? op.items : [op]).slice(0, 200)) {
        const id = String((x && x.id) || "");
        if (!id || state.inv[id]) continue;            // 이미 재고에 있으면 그대로
        const src = histLot(id) || state.trash[id] || state.shipped[id];
        if (!src) continue;
        const { shippedAt, shippedBy, delAt, delBy, left: _l, lock, wait, carry, ...lot } = src;
        const qty = Number(lot.qty) || 0, want = x.left == null ? qty : Math.round(Number(x.left) || 0);
        const left = Math.max(0, Math.min(qty, want));
        if (state.trash[id]) {                         // 손으로 지운 줄은 날짜별 기록에도 다시 넣는다
          if (lot.date && !histLot(id)) (state.history[lot.date] = state.history[lot.date] || {})[id] = lot;
          delete state.trash[id];
        }
        delete state.shipped[id]; delete state.lastLeft[id];
        state.inv[id] = Object.assign({}, lot, { left, inAt: now, kept: { by, at: now } });
        done.push(state.inv[id]);
      }
      if (!done.length) return;
      bump(by, done.length === 1 ? `재고로 복귀 · 잔여 ${done[0].left}/${done[0].qty}` : "재고로 복귀", done);
      return;
    }
    case "invclear": {                               // 재고 관리 목록만 전부 비운다 (캘린더 기록·출고 기록은 남는다)
      const n = Object.keys(state.inv).length;
      for (const r of Object.values(state.inv)) state.lastLeft[r.id] = r.left;
      state.inv = {};
      bump(by, `재고 관리 목록 ${n}줄 전부 삭제`);
      return;
    }
    case "invlock": {                                // 재고 관리 — 체크(고정). 풀기 전에는 잔여 수량·출고·삭제가 안 된다
      const it = state.inv[op.id];
      if (!it) return;
      if (op.on) it.lock = { by, at: now }; else delete it.lock;
      bump(by, `재고 ${op.on ? "고정" : "고정 풀기"}`, it);
      return;
    }
    case "invleft": {                                // 재고 관리 — 잔여 수량 고치기
      const it = state.inv[op.id];
      if (!it || it.lock) return;                    // 고정(체크)한 줄은 고치지 않는다
      it.left = Math.max(0, Math.min(Number(it.qty) || 0, Math.round(Number(op.left) || 0)));
      it.leftBy = by; it.leftAt = now;
      bump(by, `재고 잔여 ${it.left}/${it.qty}`, it);
      return;
    }
    case "ship": {                                   // 전량 출고 — 목록에서 빼서 출고 기록으로 옮긴다
      const it = state.inv[op.id];
      if (!it || it.lock) return;                    // 고정(체크)한 줄은 출고하지 않는다
      state.lastLeft[op.id] = it.left;
      delete state.inv[op.id];
      state.shipped[op.id] = Object.assign({}, it, { left: 0, leftBefore: Number(it.left) || 0, shippedAt: now, shippedBy: by });
      pruneShipped();
      bump(by, `전량 출고`, it);
      return;
    }
    case "unship": {                                 // 전량 출고를 잘못 눌렀을 때 되돌린다 — 출고 직전 잔여 그대로, 한 번만
      const it = state.shipped[op.id];
      if (!it || state.inv[op.id]) return;           // 이미 되돌렸거나(출고 기록에 없음) 재고에 있으면 아무것도 안 한다
      delete state.shipped[op.id];
      const { shippedAt, shippedBy, leftBefore, left: _l, lock, wait, ...rest } = it;
      const qty = Number(it.qty) || 0;
      /* 출고 직전 잔여: 새 출고 기록은 leftBefore, 예전 기록은 lastLeft(출고 때 남겨 둔 값), 둘 다 없으면 낙찰 수량 */
      const before = leftBefore != null ? leftBefore : state.lastLeft[op.id] != null ? state.lastLeft[op.id] : qty;
      const left = Math.max(0, Math.min(qty, Math.round(Number(before) || 0)));
      delete state.lastLeft[op.id];
      const row = Object.assign(rest, { left, unshipped: { by, at: now } });
      if (invExpired(row)) row.kept = { by, at: now };   // 낙찰 10일이 지난 줄은 되돌리자마자 자동 삭제되지 않게
      state.inv[op.id] = row;
      bump(by, `전량 출고 되돌림 · 잔여 ${left}/${qty}`, row);
      return;
    }
    case "ordtext": {                                // 챙길 품목 — 거래처 주문 글 (붙여 넣은 그대로)
      const d = String(op.date || ""), who = String(op.who || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !ORD_WHO[who]) return;
      const day = state.orders[d] = state.orders[d] || {};
      const text = String(op.text || "").slice(0, 8000).replace(/\s+$/, "");
      const cur = day[who] = day[who] || {};
      if (text) Object.assign(cur, { text, by, at: now }); else { delete cur.text; delete cur.by; delete cur.at; }
      if (!Object.keys(cur).length) delete day[who];
      if (!Object.keys(day).length) delete state.orders[d];
      bump(by, `${ORD_WHO[who]} 주문 글 ${text ? "저장" : "지움"} (${d.slice(5)})`);
      return;
    }
    case "ordimgdel": {                              // 챙길 품목 — 주문 사진 한 장 지우기
      const d = String(op.date || ""), f = String(op.f || ""), who = String(op.who || "");
      const s = ((state.orders[d] || {})[who]);
      if (!s || !ORD_WHO[who]) return;
      const before = (s.imgs || []).length;
      s.imgs = (s.imgs || []).filter(im => im.f !== f);
      if (s.imgs.length === before) return;
      if (/^[\w.-]+\.jpg$/.test(f)) { try { fs.unlinkSync(path.join(ORD_DIR, f)); } catch (e) {} }
      if (!s.imgs.length) delete s.imgs;
      if (!Object.keys(s).length) delete state.orders[d][who];
      if (!Object.keys(state.orders[d]).length) delete state.orders[d];
      bump(by, `${ORD_WHO[who]} 주문 사진 지움 (${d.slice(5)})`);
      return;
    }
    case "prepsave": {                               // 준비 양식 저장 — 수량을 적은 품목만 남겨 보여준다 (on:false 면 다시 전체 양식)
      const d = String(op.date || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
      const day = state.prep[d] = state.prep[d] || {};
      if (op.on) day._saved = { by, at: now }; else delete day._saved;
      bump(by, `준비 양식 ${op.on ? "저장" : "다시 고치기"} (${d.slice(5)})`);
      return;
    }
    case "prep": {                                   // 경매 전 준비 양식 한 칸 (세계로 box·봉지대·봉지소 / 일일향 / 초록)
      const d = String(op.date || ""), row = String(op.row || "").slice(0, 40), col = String(op.col || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !row || !["box", "bagL", "bagS", "ilil", "chorok"].includes(col)) return;
      const day = state.prep[d] = state.prep[d] || {};
      const r = day[row] = day[row] || {};
      /* 칸마다 단위를 고른다: 수량(정수) 또는 kg(소수 첫째 자리까지). 단위는 r[col+"U"]="kg" 로 둔다(없으면 수량) */
      if (op.unit === "kg") r[col + "U"] = "kg"; else if (op.unit === "ea") delete r[col + "U"];
      const kg = r[col + "U"] === "kg";
      const num = Number(op.value);
      const v = op.value === "" || op.value == null || !isFinite(num) ? null
        : Math.max(0, kg ? Math.round(num * 10) / 10 : Math.round(num));
      if (v == null) delete r[col]; else r[col] = v;
      if (!Object.keys(r).length) delete day[row];     // 숫자도 단위(kg) 표시도 없으면 줄째 지운다
      const 칸 = { box: "세계로 박스", bagL: "세계로 봉지(대)", bagS: "세계로 봉지(소)", ilil: "일일향", chorok: "초록" }[col];
      const 보기 = v == null ? "지움" : kg ? (v < 1 ? `${Math.round(v * 1000)}g` : `${v}kg`) : v;
      bump(by, `준비 양식 · ${row.replace("|", " ")} ${칸} ${보기}`);
      return;
    }
    case "fifo": {                                   // 선입선출 준비표 — 품목별 오늘 목표 수량·메모·준비 확인
      const d = String(op.date || ""), item = String(op.item || "").slice(0, 40);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !item) return;
      const day = state.fifo[d] = state.fifo[d] || {};
      const cur = Object.assign({}, day[item] || {});
      if ("plan" in op) cur.plan = op.plan === "" || op.plan == null ? null : Math.max(0, Math.round(Number(op.plan) || 0));
      if ("memo" in op) cur.memo = String(op.memo || "").slice(0, 100);
      if ("done" in op) cur.done = !!op.done;
      cur.by = by; cur.at = now;
      day[item] = cur;
      const 말 = "done" in op ? (cur.done ? "준비 확인" : "준비 확인 취소") : "plan" in op ? `목표 ${cur.plan ?? "-"}` : "메모";
      bump(by, `선입선출 · ${item} ${말}`);
      return;
    }
    case "pickup": {                                 // 대기 표시 켜기/끄기
      if (!op.id) return;
      if (op.on) state.pickup[op.id] = { by, at: now };
      else delete state.pickup[op.id];
      bump(by, `대기${op.on ? " 표시" : " 해제"}`, lotOf(op.id));
      return;
    }
    case "need": {                                   // 품목별 거래처 필요분 (낙찰 표 품목 제목 줄 밑 칸)
      const date = String(op.date || ""), item = String(op.item || "").slice(0, 40), key = String(op.key || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !item || !/^(segyero|ilil|baechu|chorok)\|(특|상)$/.test(key)) return;
      const day = state.need[date] = state.need[date] || {};
      const it = day[item] = Object.assign({}, day[item] || {});
      const n = parseInt(op.value, 10);
      if (n > 0) it[key] = Math.min(n, 99999); else delete it[key];
      if (!Object.keys(it).length) delete day[item];
      bump(by, `${ORD_WHO[key.split("|")[0]] || ""} 필요분 ${n > 0 ? n : "지움"}`, { item, grade: key.split("|")[1] });
      return;
    }
    case "round1": {                                 // 1차 반입완료 — 그때 다 챙긴 줄을 따로 묶어 접고, 남은 줄만 위에 보이게 한다
      const date = String(op.date || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      if (op.on) {
        const ids = (Array.isArray(op.ids) ? op.ids : []).map(String).filter(id => state.lots[id]).slice(0, 2000);
        state.round1[date] = { ids, by, at: now };
        bump(by, `${date.slice(5).replace("-", "/")} 1차 반입완료 (${ids.length}줄 정리)`);
      } else {
        delete state.round1[date];
        bump(by, `${date.slice(5).replace("-", "/")} 1차 반입완료 취소`);
      }
      return;
    }
    case "split": {                                  // 낙찰 표 가게출(s)·타출(o) 수량. 잔여 = 수량 − 가게출 − 타출 (0 밑으로 안 내려가게 막는다)
      const id = String(op.id || ""), k = op.k === "o" ? "o" : op.k === "s" ? "s" : "";
      const p = id.split("|");
      if (!k || p.length < 6) return;
      const qty = Number(p[4]) || 0;
      const cur = Object.assign({}, state.split[id] || {});
      let n = parseInt(op.n, 10); if (!(n > 0)) n = 0;
      n = Math.min(n, Math.max(0, qty - (Number(cur[k === "s" ? "o" : "s"]) || 0)));
      if (n > 0) cur[k] = n; else delete cur[k];
      if (Object.keys(cur).length) state.split[id] = cur; else delete state.split[id];
      bump(by, `${k === "s" ? "가게출" : "타출"} ${n || "지움"} · 잔여 ${qty - (cur.s || 0) - (cur.o || 0)}`, lotOf(id));
      return;
    }
    case "reauc": {                                  // 재경매로 분류 / 일반 낙찰로 되돌리기 (줄을 세 번 연속 탭)
      if (!op.id) return;
      if (op.on) state.reauc[op.id] = { by, at: now };
      else delete state.reauc[op.id];
      bump(by, op.on ? "재경매" : "재경매 해제", lotOf(op.id));
      return;
    }
    case "got": {                                    // 박스 몇 개 챙겼는지
      const lot = state.lots[op.id];
      if (!lot) return;
      const n = Math.max(0, Math.min(lot.qty || 0, Number(op.n) || 0));
      state.got[op.id] = { n, by, at: now };
      /* 품목·등급·단량·수량·생산자는 bump 가 lots 로 함께 남긴다 — 같은 품목이라도 어느 줄인지 알 수 있게 */
      bump(by, n > 0 ? `챙김 ${n}/${lot.qty}` : "챙김 취소", lot);
      return;
    }
    case "car": {                                    // 상차 체크
      if (op.done) state.cars[op.id] = { by, at: now };
      else delete state.cars[op.id];
      bump(by, `${op.name || op.id} ${op.done ? "완료" : "완료 취소"}`);
      return;
    }
    case "note": {
      if (op.text) state.notes[op.id] = { text: String(op.text).slice(0, 300), by, at: now };
      else delete state.notes[op.id];
      bump(by, `${op.name || op.id} 메모`);
      return;
    }
    case "lotnote": {                                // 낙찰 줄에 남기는 주석
      const lot = state.lots[op.id];
      if (op.text) state.lotnotes[op.id] = { text: String(op.text).slice(0, 200), by, at: now };
      else delete state.lotnotes[op.id];
      bump(by, op.text ? `주석: ${String(op.text).slice(0, 60)}` : "주석 지움", lotOf(op.id));
      return;
    }
    case "transfer": {                               // 지난 날짜에서 넘어온 대기 줄을 낙찰 내역에서 빼 재고 관리로 넘긴다(이관)
      const ids = (Array.isArray(op.ids) ? op.ids : [op.id]).map(String).slice(0, 500);
      const done = [];
      for (const id of ids) {
        const l = state.lots[id]; if (!l) continue;
        const idDay = String(id).split("|")[2] || "";
        const past = (l.carry && l.carry !== l.date) || (/^\d{4}-\d{2}-\d{2}$/.test(idDay) && idDay < lotDay(l));
        if (!past) continue;                           // 오늘 낙찰 줄은 이관하지 않는다
        addToInv([l], now);                            // 이미 재고에 있으면 그대로, 전량 출고한 줄은 되살리지 않는다
        if (state.inv[id]) delete state.inv[id].wait;   // 대기로 옮겼던 재고 줄은 다시 재고 화면에 보인다
        delete state.lots[id]; delete state.got[id]; delete state.lotnotes[id]; delete state.pickup[id];
        done.push(l);
      }
      if (!done.length) return;
      bump(by, "재고로 이관", done);
      return;
    }
    case "invwait": {                                // 재고 줄을 대기로 이관 (재고 관리 → 낙찰 내역 '어제 넘어온 줄', 대기 ★ 켬)
      const it = state.inv[op.id];
      if (!it || it.lock) return;                    // 고정(체크)한 줄은 옮기지 않는다
      const day = lotCloseDay();
      if (!state.lots[it.id]) {
        const { left, inAt, lock, leftBy, leftAt, wait, ...lot } = it;
        if (lot.date && lot.date < day) lot.carry = day; else delete lot.carry;
        state.lots[it.id] = lot;
      }
      state.pickup[it.id] = { by, at: now };
      state.inv[it.id] = Object.assign({}, it, { wait: { by, at: now } });   // 잔여 수량은 그대로 두고 재고 화면에서만 가린다
      bump(by, "대기로 이관", it);
      return;
    }
    case "dellot": {                                 // 잘못 들어간 낙찰 줄 하나만 지운다 (오늘 목록 + 그 날짜 기록 모두에서)
      const lot = state.lots[op.id];
      if (!lot || (state.inv[op.id] && state.inv[op.id].lock)) return;   // 재고에서 고정(체크)한 줄은 지우지 않는다
      state.trash[op.id] = Object.assign({}, lot, { delAt: now, delBy: by });     // 실수로 지웠을 때 낙찰 기록에서 되돌린다
      if (state.inv[op.id]) state.lastLeft[op.id] = state.inv[op.id].left;
      delete state.lots[op.id];
      delete state.got[op.id];
      delete state.lotnotes[op.id];
      if (lot.date && state.history[lot.date]) delete state.history[lot.date][op.id];
      delete state.pickup[op.id]; delete state.reauc[op.id]; delete state.split[op.id];
      delete state.inv[op.id];                        // 잘못 들어간 줄이니 재고 관리 목록에서도 뺀다
      bump(by, "낙찰 줄 삭제", lot);
      return;
    }
    case "clearlots": {                              // 낙찰 내역만 전부 삭제 (상차 체크는 유지, 캘린더 기록은 남는다)
      state.lots = {}; state.got = {}; state.lotnotes = {}; state.pickup = {}; state.round1 = {};
      bump(by, "낙찰 내역 전체 삭제");
      return;
    }
    case "newday": {                                 // 새 작업 시작 — 모두에게 적용된다 (캘린더 기록은 남는다)
      state.lots = {}; state.got = {}; state.cars = {}; state.notes = {}; state.lotnotes = {}; state.pickup = {}; state.round1 = {};
      state.log = []; state.workday = today();
      bump(by, "새 작업 시작 (전체 초기화)");
      return;
    }
  }
}

/* ---------- 요청 처리 ---------- */
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".png": "image/png", ".jpg": "image/jpeg", ".css": "text/css; charset=utf-8",
  ".apk": "application/vnd.android.package-archive", ".wav": "audio/wav" };

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  cors(res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  if (u.pathname === "/api/health") {
    res.writeHead(200, { "Content-Type": TYPES[".json"] });
    return res.end(JSON.stringify({ ok: true, version: state.version, 판: BUILD, 자료위치, 접속자: clients.size,
      낙찰: Object.keys(state.lots).length, 작업일: state.workday, 기록일수: Object.keys(state.history).length,
      마지막낙찰수신: state.lastLots ? new Date(state.lastLots.at + 9 * 3600e3).toISOString().replace("T", " ").slice(0, 16) + " (" + state.lastLots.by + ")" : null,
      수집기: Object.fromEntries(Object.entries(state.pollers).map(([m, p]) => [m,
        { 세션: p.session, 신호초전: Math.round((Date.now() - p.at) / 1000), 간격초: p.interval, 시계차와전송ms: p.net ?? undefined, 메시지: p.msg || undefined }])),
      수신지연ms: lagStats(),
      /* 낙찰 지연(seenAt→서버)에서 'PC 시계 차이 + 전송'(net)을 빼면 수집기 안에서 기다린 시간이 남는다 */
      마지막낙찰: state.lastLots ? { 지연ms: state.lastLots.lag, 시계차와전송ms: state.lastLots.net ?? null } : null,
      알림: { 웹푸시: Object.keys(state.pushSubs).length, 앱: notifyClients.size },
      재고: Object.keys(state.inv).length, 출고기록: Object.keys(state.shipped).length,
      가동초: Math.round(process.uptime()) }));
  }

  /* 안드로이드 앱 업데이트 — 앱이 열릴 때 이 판 번호를 보고 더 높으면 '업데이트할까요?' 를 묻는다.
     판 정보는 android/build-apk.sh 가 APK 와 함께 app/version.json 에 쓴다. APK 는 /app/SEOWONY.apk */
  if (u.pathname === "/api/app") {
    let v = null;
    try { v = JSON.parse(fs.readFileSync(path.join(ROOT, "app", "version.json"), "utf8")); } catch (e) {}
    res.writeHead(v ? 200 : 404, { "Content-Type": TYPES[".json"], "Cache-Control": "no-cache" });
    return res.end(JSON.stringify(v ? { ...v, url: "/app/SEOWONY.apk" } : { error: "앱 판 정보 없음" }));
  }

  /* 🔐 기기 승인 API */
  if (u.pathname === "/api/dev/me") {
    const d = devOf(req);
    res.writeHead(200, { "Content-Type": TYPES[".json"], "Cache-Control": "no-store" });
    return res.end(JSON.stringify(d ? { ok: true, ...devPublic(d.id, d), admin: devAdmin(d) } : { ok: true, status: "none" }));
  }
  if (u.pathname === "/api/dev/register" && req.method === "POST") {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 4e3) req.destroy(); });
    req.on("end", () => {
      let j = {}; try { j = JSON.parse(body || "{}"); } catch (e) {}
      const user = String(j.user || "").trim().slice(0, 12);
      if (!user) { res.writeHead(400, { "Content-Type": TYPES[".json"] }); return res.end(JSON.stringify({ ok: false, error: "이름이 없습니다" })); }
      let d = devOf(req), id = d && d.id;
      if (!id) id = crypto.randomBytes(16).toString("hex");
      const cur = state.devices[id];
      if (cur && cur.status === "ok" && cur.user === user) {          // 이미 승인된 폰이 같은 이름으로 다시 오면 그대로
        if (j.model) cur.model = String(j.model).slice(0, 40);
      } else {
        const legacy = !!j.legacy && Date.now() - state.devGateSince < DEV_LEGACY_MS && !cur;
        const ua = String(req.headers["user-agent"] || "").slice(0, 200);
        state.devices[id] = {
          user, model: String(j.model || modelOf(ua)).slice(0, 40), ua, app: /SeowonApp|; wv\)/.test(ua) ? "안드로이드 앱" : "",
          code: String(crypto.randomInt(1000, 10000)), status: legacy ? "ok" : "pending",
          at: Date.now(), by: legacy ? "(원래 쓰던 폰 — 자동 승인)" : "", seen: Date.now()
        };
        bump("기기", legacy ? `${user} · ${state.devices[id].model} 원래 쓰던 폰으로 자동 승인` : `${user} · ${state.devices[id].model} 접속 요청 (번호 ${state.devices[id].code})`);
        persist();
        if (!legacy) announceDevice(id, state.devices[id]);
      }
      res.writeHead(200, { "Content-Type": TYPES[".json"], "Cache-Control": "no-store",
        "Set-Cookie": `sdev=${id}; Path=/; Max-Age=315360000; SameSite=Lax; HttpOnly${(req.headers["x-forwarded-proto"] || "") === "https" ? "; Secure" : ""}` });
      res.end(JSON.stringify({ ok: true, ...devPublic(id, state.devices[id]), admin: devAdmin({ id, ...state.devices[id] }) }));
    });
    return;
  }
  if (u.pathname === "/api/dev/list") {
    const d = devOf(req);
    if (!devAdmin(d)) return denyJSON(res, d);
    res.writeHead(200, { "Content-Type": TYPES[".json"], "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: true, me: d.id, devices: Object.entries(state.devices).map(([id, x]) => devPublic(id, x)).sort((a, b) => b.at - a.at) }));
  }
  if (u.pathname === "/api/dev/decide" && req.method === "POST") {
    const d = devOf(req);
    if (!devAdmin(d)) return denyJSON(res, d);
    let body = "";
    req.on("data", c => { body += c; if (body.length > 2e3) req.destroy(); });
    req.on("end", () => {
      let j = {}; try { j = JSON.parse(body || "{}"); } catch (e) {}
      const t = state.devices[j.id];
      if (!t || j.id === d.id) { res.writeHead(400, { "Content-Type": TYPES[".json"] }); return res.end(JSON.stringify({ ok: false, error: "그 기기를 찾지 못했습니다" })); }
      if (j.act === "ok") { t.status = "ok"; t.by = d.user; t.decidedAt = Date.now(); bump(d.user, `기기 수락: ${t.user} · ${t.model}`); }
      else if (j.act === "no") { t.status = "no"; t.by = d.user; t.decidedAt = Date.now(); dropDevice(j.id); bump(d.user, `기기 거절·해제: ${t.user} · ${t.model}`); }
      else if (j.act === "del") { delete state.devices[j.id]; dropDevice(j.id); bump(d.user, `기기 목록에서 지움: ${t.user} · ${t.model}`); }
      persist(); broadcast();
      res.writeHead(200, { "Content-Type": TYPES[".json"] });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  /* 승인된 기기만 자료를 본다. (/api/health·/api/app·/api/push/key·/api/notify·화면 파일은 그대로 열어 둔다 —
     /api/notify 는 안드로이드 앱의 알림 서비스가 쿠키 없이 붙는 곳이라 막으면 알림이 끊긴다) */
  const GATED = ["/api/push/app", "/api/state", "/api/stream", "/api/history", "/api/itemstats", "/api/shipped", "/api/records", "/api/ordimg", "/api/push/subscribe", "/api/push/test", "/api/ocr"];
  if (GATED.some(g => u.pathname === g || u.pathname.startsWith(g + "/")) || u.pathname.startsWith("/ordimg/")) {
    const d = devOf(req);
    if (!devOK(d)) return denyJSON(res, d);
    req.dev = d;
  }

  /* 안드로이드 앱 화면이 알림 켜짐/꺼짐을 알린다 (앱을 열 때·10분마다) */
  if (u.pathname === "/api/push/app" && req.method === "POST") {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 1e3) req.destroy(); });
    req.on("end", () => {
      let j = {}; try { j = JSON.parse(body || "{}"); } catch (e) {}
      const who = req.dev.user, prev = state.appNotify[who];
      state.appNotify[who] = { on: !!j.on, at: Date.now(), dev: req.dev.id };
      if (!prev || prev.on !== !!j.on) persist();
      res.writeHead(200, { "Content-Type": TYPES[".json"] });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (u.pathname === "/api/state") {
    res.writeHead(200, { "Content-Type": TYPES[".json"] });
    return res.end(JSON.stringify(payload()));
  }

  /* 캘린더 — 날짜별 요약(그 날 몇 줄, 어느 시장 몇 줄). 최근 HISTORY_DAYS 일만 남아있다. */
  if (u.pathname === "/api/history") {
    const days = {};
    Object.keys(state.history).sort().forEach(d => {
      const rows = Object.values(state.history[d]);
      const mkt = {};
      rows.forEach(r => { if (r && r.mkt) mkt[r.mkt] = (mkt[r.mkt] || 0) + 1; });
      days[d] = { count: rows.length, mkt };
    });
    res.writeHead(200, { "Content-Type": TYPES[".json"] });
    return res.end(JSON.stringify({ ok: true, days }));
  }

  /* 캘린더 — 하루치 낙찰 줄 전체 (예: /api/history/2026-09-15) */
  if (u.pathname.startsWith("/api/history/")) {
    const date = decodeURIComponent(u.pathname.slice("/api/history/".length));
    res.writeHead(200, { "Content-Type": TYPES[".json"] });
    return res.end(JSON.stringify({ ok: true, date, lots: state.history[date] || {} }));
  }

  /* 재고 관리 — 출고 기록 전체(최근 SHIPPED_DAYS 일). 소요금액 적산은 화면에서 한다. */
  /* ---------- 알림 ---------- */
  if (u.pathname === "/api/push/key") {               // 웹 푸시 공개 열쇠
    res.writeHead(200, { "Content-Type": TYPES[".json"] });
    return res.end(JSON.stringify({ ok: true, key: VAPID.publicKey }));
  }
  if ((u.pathname === "/api/push/subscribe" || u.pathname === "/api/push/unsubscribe") && req.method === "POST") {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on("end", () => {
      try {
        const j = JSON.parse(body);
        const ep = j.sub && j.sub.endpoint || j.endpoint;
        if (!ep || !/^https:\/\//.test(ep)) throw new Error();
        if (u.pathname.endsWith("/subscribe")) {
          if (!j.sub.keys || !j.sub.keys.p256dh || !j.sub.keys.auth) throw new Error();
          state.pushSubs[ep] = { sub: { endpoint: ep, keys: j.sub.keys }, user: String(j.user || "?").slice(0, 12), dev: req.dev && req.dev.id, at: Date.now() };
          /* VAPID 'sub' 에 넣을 이 서버 주소 (사람 이메일 대신 서버 주소를 쓴다) */
          const proto = req.headers["x-forwarded-proto"] || "https";
          if (req.headers.host) state.publicUrl = `${proto}://${req.headers.host}`;
        } else delete state.pushSubs[ep];
        persist();
        res.writeHead(200, { "Content-Type": TYPES[".json"] });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": TYPES[".json"] });
        res.end(JSON.stringify({ ok: false, error: "구독 정보를 읽지 못했습니다" }));
      }
    });
    return;
  }
  if (u.pathname === "/api/push/test" && req.method === "POST") {   // 시험 알림 (앱의 '시험 알림' 버튼)
    notifyNewLots([{ mkt: "서울청과", item: "시험 알림", who: "서원농산", unit: "", grade: "", qty: 1, price: 0 }]);
    res.writeHead(200, { "Content-Type": TYPES[".json"] });
    return res.end(JSON.stringify({ ok: true, 웹푸시: Object.keys(state.pushSubs).length, 앱: notifyClients.size }));
  }
  /* 안드로이드 앱 알림 서비스용 — 새 낙찰 때만 짧은 신호가 온다 (전체 자료는 안 보내 데이터를 아낀다) */
  if (u.pathname === "/api/notify") {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    res.write("retry: 5000\n\n");
    notifyClients.add(res);
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch (e) {} }, 25000);
    req.on("close", () => { clearInterval(ping); notifyClients.delete(res); });
    return;
  }

  /* 선입선출 준비표용 — 날짜별 품목 낙찰 수량 (재경매 제외). 품목 이름 맞추기는 화면에서 한다. */
  if (u.pathname === "/api/itemstats") {
    const agg = {};
    for (const [d, rows] of Object.entries(state.history)) {
      for (const r of Object.values(rows)) {
        if (!r || state.reauc[r.id]) continue;
        const k = (r.item || "품목 미상") + "\u0000" + d;
        agg[k] = (agg[k] || 0) + (Number(r.qty) || 0);
      }
    }
    const rows = Object.entries(agg).map(([k, qty]) => { const [item, date] = k.split("\u0000"); return { item, date, qty }; });
    res.writeHead(200, { "Content-Type": TYPES[".json"] });
    return res.end(JSON.stringify({ ok: true, rows }));
  }

  /* 재고 관리 '낙찰 기록' — 최근 40일 낙찰 줄 전부 + 손으로 지운 줄. 출고·삭제·마지막 잔여 수량을 붙여 준다 */
  if (u.pathname === "/api/records") {
    const rows = [], seen = new Set();
    const put = (r, x) => {
      if (!r || !r.id || seen.has(r.id)) return;
      seen.add(r.id);
      const sh = state.shipped[r.id], o = { id: r.id, mkt: r.mkt, no: r.no, item: r.item, who: r.who, unit: r.unit, grade: r.grade, qty: r.qty, price: r.price, date: r.date };
      if (sh) { o.shippedAt = sh.shippedAt; o.shippedBy = sh.shippedBy; }
      if (state.lastLeft[r.id] != null) o.lastLeft = state.lastLeft[r.id];
      rows.push(Object.assign(o, x));
    };
    for (const day of Object.values(state.history)) for (const r of Object.values(day)) put(r);
    for (const r of Object.values(state.trash)) put(r, { delAt: r.delAt, delBy: r.delBy });
    res.writeHead(200, { "Content-Type": TYPES[".json"], "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: true, rows }));
  }

  if (u.pathname === "/api/shipped") {
    res.writeHead(200, { "Content-Type": TYPES[".json"] });
    return res.end(JSON.stringify({ ok: true, rows: Object.values(state.shipped) }));
  }

  if (u.pathname === "/api/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write("retry: 3000\n\n");
    res.write("data: " + JSON.stringify(payload()) + "\n\n");
    res.dev = req.dev;
    clients.add(res);
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch (e) {} }, 25000);
    req.on("close", () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  /* 주문 사진 → 글자. 구글 Vision 열쇠(GOOGLE_VISION_KEY)가 있을 때만. 없으면 503 → 폰이 직접 읽는다.
     글자만 돌려준다. 품목·수량 해석은 화면 쪽(parseOrder)이 한다. */
  /* 챙길 품목 — 주문 사진 올리기 {date, who, user, data:"data:image/jpeg;base64,..."} (폰에서 1800px 로 줄여 보낸다) */
  if (u.pathname === "/api/ordimg" && req.method === "POST") {
    const parts = []; let size = 0;
    req.on("data", c => { size += c.length; if (size > 1.5e7) return req.destroy(); parts.push(c); });
    req.on("end", () => {
      try {
        const j = JSON.parse(Buffer.concat(parts).toString("utf8"));
        const d = String(j.date || ""), who = String(j.who || "");
        const m = /^data:image\/jpeg;base64,(.+)$/.exec(j.data || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !ORD_WHO[who] || !m) throw new Error("사진·날짜·거래처가 올바르지 않습니다");
        const f = `${d}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.jpg`;
        fs.writeFileSync(path.join(ORD_DIR, f), Buffer.from(m[1], "base64"));
        const by = String(j.user || "?").slice(0, 12);
        const day = state.orders[d] = state.orders[d] || {};
        const s = day[who] = day[who] || {};
        (s.imgs = s.imgs || []).push({ f, by, at: Date.now() });
        bump(by, `${ORD_WHO[who]} 주문 사진 올림 (${d.slice(5)})`);
        res.writeHead(200, { "Content-Type": TYPES[".json"] });
        res.end(JSON.stringify({ ok: true, f }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": TYPES[".json"] });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  if (u.pathname.startsWith("/ordimg/")) {
    const f = decodeURIComponent(u.pathname.slice(8));
    const file = path.join(ORD_DIR, f);
    if (!/^[\w.-]+\.jpg$/.test(f) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=604800", "Access-Control-Allow-Origin": "*" });
    return fs.createReadStream(file).pipe(res);
  }

  if (u.pathname === "/api/ocr" && req.method === "POST") {
    if (!VISION_KEY) {
      res.writeHead(503, { "Content-Type": TYPES[".json"] });
      return res.end(JSON.stringify({ ok: false, error: "서버에 글자 인식 열쇠가 없습니다" }));
    }
    let body = "";
    req.on("data", c => { body += c; if (body.length > 1.6e7) req.destroy(); });
    req.on("end", async () => {
      try {
        const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(JSON.parse(body).data || "");
        if (!m) throw new Error("사진을 읽지 못했습니다");
        const r = await fetch("https://vision.googleapis.com/v1/images:annotate?key=" + encodeURIComponent(VISION_KEY), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requests: [{ image: { content: m[2] },
            features: [{ type: "DOCUMENT_TEXT_DETECTION" }], imageContext: { languageHints: ["ko", "en"] } }] })
        });
        const j = await r.json();
        if (!r.ok) throw new Error((j.error && j.error.message) || ("구글이 거절했습니다 (" + r.status + ")"));
        const one = (j.responses || [])[0] || {};
        if (one.error) throw new Error(one.error.message || "구글이 사진을 읽지 못했습니다");
        res.writeHead(200, { "Content-Type": TYPES[".json"] });
        res.end(JSON.stringify({ ok: true, text: (one.fullTextAnnotation || {}).text || "" }));
      } catch (e) {
        console.error("글자 인식 실패:", e.message);
        res.writeHead(502, { "Content-Type": TYPES[".json"] });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  if (u.pathname === "/api/op" && req.method === "POST") {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 4e6) req.destroy(); });
    req.on("end", () => {
      try {
        const { user, ops, sentAt } = JSON.parse(body);
        const d = devOf(req);
        /* 승인된 폰은 무엇이든, 쿠키 없는 수집기(PC)는 낙찰·신호·백필만. 승인 안 된 폰이 보낸 조작은 버린다 */
        const allowed = devOK(d) ? (ops || []) : d ? [] : (ops || []).filter(op => op && POLLER_OPS.has(op.t));
        if ((ops || []).length && !allowed.length) return denyJSON(res, d);
        allowed.forEach(op => applyOp(devOK(d) ? d.user : user, op, { sentAt }));
        res.writeHead(200, { "Content-Type": TYPES[".json"] });
        res.end(JSON.stringify({ ok: true, version: state.version }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": TYPES[".json"] });
        res.end(JSON.stringify({ ok: false, error: "요청을 읽지 못했습니다" }));
      }
    });
    return;
  }

  // 정적 파일
  let name = u.pathname === "/" ? "/index.html" : u.pathname;
  const file = path.join(ROOT, path.normalize(name).replace(/^(\.\.[/\\])+/, ""));
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    /* 화면·스크립트는 늘 서버에 다시 물어보게 한다. 그래야 새 판이 바로 내려간다. */
    const fresh = /\.(html|js|webmanifest|apk)$/i.test(file);
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
      "Cache-Control": fresh ? "no-cache" : "public, max-age=86400"
    });
    return fs.createReadStream(file).pipe(res);
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("찾을 수 없습니다");
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { persist(); console.log("\n자료를 저장하고 종료합니다."); process.exit(0); });
}

/* 하루 한 번 자료를 백업해 둔다 (최근 14개 보관) */
function backup() {
  try {
    if (!fs.existsSync(BACKUP)) fs.mkdirSync(BACKUP, { recursive: true });
    fs.writeFileSync(path.join(BACKUP, `data-${today()}.json`), JSON.stringify(state));
    const old = fs.readdirSync(BACKUP).filter(f => f.startsWith("data-")).sort();
    while (old.length > 14) { try { fs.unlinkSync(path.join(BACKUP, old.shift())); } catch (e) {} }
  } catch (e) { console.error("백업 실패", e.message); }
}
backup();
setInterval(backup, 6 * 3600e3);

/* ---------- 기기 '마지막 접속' 갱신 (2026-12-29) ----------
   앱을 켜 둔 폰은 실시간 연결(SSE) 하나로 계속 자료를 받아서, 요청을 새로 보내지 않는 동안 seen 이 멈춰 있었다.
   → 연결이 살아 있는 기기는 SEEN_TICK_MS 마다 seen 을 지금으로 고친다.
   seen 만 바뀐 것은 매번 저장하지 않고, SEEN_SAVE_MS 마다 한 번(바뀐 게 있을 때만) 저장한다 → 재시작해도 되돌아가지 않는다. */
const SEEN_TICK_MS = 2 * 60e3, SEEN_SAVE_MS = 5 * 60e3;
setInterval(() => {
  const now = Date.now();
  for (const res of clients) {
    const d = res.dev && state.devices[res.dev.id];
    if (d) { d.seen = now; seenDirty = true; }
  }
}, SEEN_TICK_MS);
setInterval(() => { if (seenDirty) persist(); }, SEEN_SAVE_MS);

/* ---------- 하루가 지나면 지난 낙찰을 재고 관리로 ----------
   경매일 = 경매가 끝나는 날(수집기 auction_date 와 같은 규칙: 한국 시간 15시 이후는 내일).
   경매일이 바뀌면 오늘 작업 목록(state.lots)에서 지난 경매일 줄을 빼서 재고(state.inv)로 넘긴다.
   그 줄들은 날짜별 기록(history)에 그대로 남아 낙찰 내역에서 날짜를 골라 계속 볼 수 있다. */
function auctionDay() {
  const k = new Date(Date.now() + 9 * 3600e3);
  if (k.getUTCHours() >= 15) k.setUTCDate(k.getUTCDate() + 1);
  return k.toISOString().slice(0, 10);
}
/* 재고로 넘기는 기준 — 경매는 밤 22:30 에 시작해 새벽에 끝나므로, 한국 시간 0시 30분이 지나면 그날(경매가 끝나는 날)
   낙찰을 재고로 넘긴다. 이 날짜 '전'의 줄이 재고 대상이다. (00:00~00:30 은 아직 오늘 경매 중으로 본다) */
const INV_CUT_MIN = 30;                                // 0시 30분
function invCutDay() {
  const k = new Date(Date.now() + 9 * 3600e3);
  if (k.getUTCHours() * 60 + k.getUTCMinutes() >= INV_CUT_MIN) k.setUTCDate(k.getUTCDate() + 1);
  return k.toISOString().slice(0, 10);
}
/* 오늘 작업 목록(챙김 체크·주석·대기)을 닫는 기준 — 새벽 0시 30분 전에 다 못 가져오는 날이 있어
   챙김 여부는 새벽 5시 30분까지 열어 둔다. 재고 관리에는 0시 30분부터 보이고(invCutDay, 화면 재고기준KST),
   오늘 작업 목록에서는 5시 30분에 빠진다(이때 챙김·주석·대기도 정리). */
const LOT_CLOSE_MIN = 5 * 60 + 30;                     // 새벽 5시 30분
function lotCloseDay() {
  const k = new Date(Date.now() + 9 * 3600e3);
  if (k.getUTCHours() * 60 + k.getUTCMinutes() >= LOT_CLOSE_MIN) k.setUTCDate(k.getUTCDate() + 1);
  return k.toISOString().slice(0, 10);
}
/* 대기(★)로 표시한 줄은 마감하지 않고 다음 날 낙찰 내역으로 넘긴다(carry = 넘겨 간 날짜, 원래 경매일 date 는 그대로).
   다음 날 화면에서 챙김·주석·대기를 이어서 하고, 그날도 대기면 또 다음 날로 넘어간다. 대기를 풀면 그날 5시 30분에 마감된다. */
const lotDay = l => l.carry || l.date;
function rollover() {
  const pruned = pruneInv();
  if (pruned) bump("서원이", `낙찰 뒤 ${INV_KEEP_DAYS}일 지난 재고 ${pruned}줄을 재고 관리에서 자동 삭제했습니다`);
  for (const r of Object.values(state.inv)) if (r.wait && !state.lots[r.id]) delete r.wait;   // 대기가 끝난(마감·삭제된) 줄은 재고 화면에 다시 보인다
  const day = lotCloseDay();
  const old = Object.values(state.lots).filter(l => !lotDay(l) || lotDay(l) < day);
  if (!old.length) return;
  const keep = old.filter(l => l.date && state.pickup[l.id]);
  const close = old.filter(l => !keep.includes(l));
  for (const l of keep) state.lots[l.id] = Object.assign({}, l, { carry: day });
  if (close.length) {
    addToInv(close, Date.now());                       // 이미 재고에 있으면 그대로, 전량 출고한 줄은 되살리지 않는다
    for (const l of close) { if (state.inv[l.id]) delete state.inv[l.id].wait; delete state.lots[l.id]; delete state.got[l.id]; delete state.lotnotes[l.id]; delete state.pickup[l.id]; }
  }
  bump("서원이", [close.length && `지난 경매 낙찰 ${close.length}줄의 챙김을 마감했습니다 (새벽 5시 30분, 재고 관리에서 계속 관리)`,
    keep.length && `대기 ${keep.length}줄은 ${day.slice(5).replace("-", "/")} 낙찰 내역으로 넘겼습니다`].filter(Boolean).join(" · "));
}
rollover();
setInterval(rollover, 60 * 1000);

/* 예기치 못한 오류로 서버가 죽지 않게 막는다 */
process.on("uncaughtException", e => { console.error("오류:", e.message); persist(); });
process.on("unhandledRejection", e => console.error("오류:", e));

server.listen(PORT, () => {
  console.log(`서원농산 공유 서버 실행 중 — 포트 ${PORT} · 화면 판 ${BUILD}`);
  console.log(`자료 ${자료위치}`);
  console.log(`작업일 ${state.workday} · 낙찰 ${Object.keys(state.lots).length}줄 · 기록 ${Object.keys(state.history).length}일치 · 접속자에게 실시간 전달`);
});
