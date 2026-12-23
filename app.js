"use strict";
// 개인 대시보드: 일정(구글 캘린더) · 할 일(구글 시트) · 메일(Gmail)을 한 화면에.
// 보조 서버(worker)는 접근 토큰만 발급하고, 데이터는 브라우저가 구글에서 직접 받는다.

const CFG = window.DASH_CONFIG || {};
const WORKER = (CFG.WORKER_URL || "").replace(/\/+$/, "");
const DEMO = !WORKER || new URLSearchParams(location.search).has("demo");
const SHEET_TITLE = "개인 대시보드 할 일";
const TAB = "할일";
const HEADER = ["id", "할 일", "마감일", "완료", "만든 날", "완료한 날", "링크", "구분"];
const CATS = ["업무", "개인"];
// 메일 칸: 사람이 보낸 메일 · 기록관리 메일 · 별표 (알림·광고·여행·결제는 Gmail 필터가 받은편지함 밖으로 보냄)
// 사람·기록관리는 안 읽은 메일만 (읽으면 대시보드에서 빠짐), 별표는 읽어도 계속 보임
const MAIL_QUERY = {
  people: "is:unread in:inbox category:primary -label:기록관리",
  archive: "is:unread in:inbox label:기록관리",
  starred: "is:starred",
};
// 요약 줄의 '새 메일' 개수
const UNREAD_QUERY = { people: MAIL_QUERY.people, archive: MAIL_QUERY.archive };
const WD = ["일", "월", "화", "수", "목", "금", "토"];
const $ = (id) => document.getElementById(id);

// ---------- 작은 도우미 ----------
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c instanceof Node ? c : String(c));
  return n;
}
const safeUrl = (u) => (typeof u === "string" && u.startsWith("https://") ? u : null);
const pad = (n) => String(n).padStart(2, "0");
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const parseDay = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
function dayLabel(d) {
  const t = startOfDay(new Date());
  const diff = Math.round((startOfDay(d) - t) / 86400000);
  const base = `${d.getMonth() + 1}월 ${d.getDate()}일 (${WD[d.getDay()]})`;
  return diff === 0 ? `오늘 · ${base}` : diff === 1 ? `내일 · ${base}` : base;
}
function decodeEntities(s) {
  return new DOMParser().parseFromString(s || "", "text/html").documentElement.textContent;
}
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function setBody(id, ...nodes) { $(id).replaceChildren(...nodes); }
function panelError(id, msg, retry) {
  setBody(id, el("div", { class: "panel-error" }, msg, " ", retry ? el("button", { class: "btn", type: "button", onclick: retry }, "다시 시도") : null));
}

// ---------- 로그인 · 토큰 ----------
class AuthError extends Error {}
let session = localStorage.getItem("dash.session");
let tokenCache = null;
let tokenScope = "";
const canWriteCal = () => DEMO || tokenScope.includes("auth/calendar.events") || /auth\/calendar(\s|$)/.test(tokenScope);

async function getToken() {
  if (tokenCache && tokenCache.exp > Date.now() + 60_000) return tokenCache.token;
  const r = await fetch(WORKER + "/api/token", { method: "POST", headers: { Authorization: "Bearer " + session } });
  if (r.status === 401) throw new AuthError();
  if (!r.ok) throw new Error("보조 서버 응답 오류 " + r.status);
  const j = await r.json();
  tokenCache = { token: j.access_token, exp: j.expires_at };
  tokenScope = j.scope || "";
  return j.access_token;
}

async function g(url, opts = {}, retried = false) {
  const token = await getToken();
  const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: "Bearer " + token } });
  if (r.status === 401 && !retried) { tokenCache = null; return g(url, opts, true); }
  if (!r.ok) {
    const e = new Error("구글 응답 오류 " + r.status);
    e.status = r.status;
    throw e;
  }
  return r.status === 204 ? null : r.json();
}
const gjson = (url, method, body) => g(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

function showLogin(msg) {
  $("board").hidden = true;
  $("btn-logout").hidden = true;
  $("login").hidden = false;
  $("login-error").textContent = msg || "";
}

async function finishLoginFromHash() {
  const m = location.hash.match(/code=([A-Za-z0-9_-]+)/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  const r = await fetch(WORKER + "/auth/exchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: m[1] }),
  });
  if (!r.ok) throw new Error("로그인 마무리에 실패했습니다. 다시 로그인해 주세요.");
  session = (await r.json()).session;
  localStorage.setItem("dash.session", session);
}

async function logout() {
  if (!confirm("이 기기에서 로그아웃할까요?")) return;
  try { await fetch(WORKER + "/auth/logout", { method: "POST", headers: { Authorization: "Bearer " + session } }); } catch {}
  localStorage.removeItem("dash.session");
  session = null;
  tokenCache = null;
  showLogin();
}

// ---------- 일정 ----------
async function fetchEvents() {
  if (DEMO) return demoEvents();
  const list = await g("https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader");
  const cals = (list.items || []).filter((c) => c.selected && !c.hidden);
  const from = calFirst();
  const to = addDays(from, CAL_WEEKS * 7);
  const per = await Promise.all(cals.map(async (c) => {
    const p = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "100" });
    try {
      const r = await g(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(c.id)}/events?` + p);
      const writable = c.accessRole === "owner" || c.accessRole === "writer";
      return (r.items || []).map((e) => ({ e, color: c.backgroundColor, calId: c.id, writable }));
    } catch { return []; }
  }));
  return per.flat().filter(({ e }) => e.status !== "cancelled").map(({ e, color, calId, writable }) => {
    const allDay = !!e.start.date;
    const start = allDay ? parseDay(e.start.date) : new Date(e.start.dateTime);
    const end = allDay ? parseDay(e.end.date) : new Date(e.end.dateTime);
    return {
      id: e.id, calId, title: e.summary || "(제목 없음)", rawTitle: e.summary || "", start, end, allDay, location: e.location || "", link: e.htmlLink, color,
      recurring: !!e.recurringEventId, editable: writable && (!e.eventType || e.eventType === "default"),
    };
  });
}

// 이번 주 월요일부터 4주를 달력으로 보여 줌
const CAL_WEEKS = 4;
let calEvents = [];
let calSel = null;
let calShift = 0; // 이번 주에서 몇 주 앞(+)/뒤(-)를 보는지
function calFirst() { return addDays(weekStart(new Date()), calShift * 7); }
// 주 넘기기: n = -1(이전 주) · +1(다음 주) · 0(오늘로)
async function calMove(n) {
  calShift = n === 0 ? 0 : calShift + n;
  calEditing = null;
  calSel = calShift === 0 ? dayKey(new Date()) : dayKey(calFirst());
  updateCalNav();
  if (DEMO) return reloadCal();
  const navBtns = document.querySelectorAll(".cal-nav button");
  navBtns.forEach((b) => { b.disabled = true; });
  try { await reloadCal(); }
  catch (e) { if (e instanceof AuthError) showLogin("로그인이 만료되었습니다. 다시 로그인해 주세요."); }
  finally { navBtns.forEach((b) => { b.disabled = false; }); }
}
// 고른 날짜가 보이도록 달력 위치를 옮김 (일정을 다른 주에 저장했을 때)
function calShowDay(k) {
  const diff = Math.round((weekStart(parseDay(k)) - weekStart(new Date())) / (7 * 86400000));
  if (diff < calShift || diff >= calShift + CAL_WEEKS) calShift = diff;
  calSel = k;
  updateCalNav();
}
function updateCalNav() {
  const a = calFirst(), b = addDays(a, CAL_WEEKS * 7 - 1);
  const md = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
  const r = document.getElementById("cal-range");
  if (r) r.textContent = (a.getFullYear() !== new Date().getFullYear() ? a.getFullYear() + ". " : "") + `${md(a)} ~ ${md(b)}`;
  const t = document.getElementById("cal-this");
  if (t) t.classList.toggle("on", calShift === 0 && (!calSel || calSel === dayKey(new Date())));
}
function weekStart(d) { const s = startOfDay(d); return new Date(s.getFullYear(), s.getMonth(), s.getDate() - (s.getDay() + 6) % 7); }
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
function eventsOn(day) {
  const next = addDays(day, 1);
  return calEvents
    .filter((e) => e.start < next && (e.end > day || (+e.end === +e.start && e.start >= day)))
    .sort((x, y) => (y.allDay - x.allDay) || (x.start - y.start));
}

function renderEvents(events) {
  calEvents = events;
  const today = startOfDay(new Date());
  const now = new Date();
  const first = calFirst();
  if (!calSel || parseDay(calSel) < first || parseDay(calSel) >= addDays(first, CAL_WEEKS * 7)) calSel = dayKey(today);
  updateCalNav();

  const head = el("div", { class: "cal-head" }, [1, 2, 3, 4, 5, 6, 0].map((i) => el("div", { class: "cal-wd" + (i === 0 ? " sun" : i === 6 ? " sat" : "") }, WD[i])));
  const cells = [];
  for (let i = 0; i < CAL_WEEKS * 7; i++) {
    const d = addDays(first, i);
    const k = dayKey(d);
    const list = eventsOn(d);
    const cls = ["cal-cell", d < today ? "past" : "", k === dayKey(today) ? "today" : "", k === calSel ? "sel" : "",
      d.getDay() === 0 ? "sun" : d.getDay() === 6 ? "sat" : ""].filter(Boolean).join(" ");
    const label = i === 0 || d.getDate() === 1 ? `${d.getMonth() + 1}/${d.getDate()}` : String(d.getDate());
    const shown = list.map((ev) => {
      const color = /^#[0-9a-f]{6}$/i.test(ev.color || "") ? ev.color : null;
      const startsHere = startOfDay(ev.start).getTime() === d.getTime();
      return el("div", { class: "cal-ev" + (ev.allDay ? " allday" : ""), style: color ? `--c:${color}` : null, title: ev.title },
        !ev.allDay && startsHere ? el("span", { class: "t" }, hhmm(ev.start) + " ") : null, ev.title);
    });
    cells.push(el("div", { class: cls, role: "button", tabindex: "0", "aria-label": `${dayLabel(d)} 일정 ${list.length}개`,
      onclick: () => { calSel = k; renderEvents(calEvents); },
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); calSel = k; renderEvents(calEvents); } } },
      el("div", { class: "cal-num" }, el("span", {}, label)),
      shown,
      el("div", { class: "cal-more", hidden: true })));
  }

  // 고른 날의 자세한 일정 (+ 일정 추가 · 수정 · 삭제)
  const sel = parseDay(calSel);
  const selList = eventsOn(sel);
  const detail = [el("div", { class: "day-head" },
    el("div", { class: "day" + (calSel === dayKey(today) ? " today" : "") }, dayLabel(sel)),
    calEditing ? null : el("button", { class: "btn small-btn", type: "button", onclick: () => openCalForm({ mode: "new" }) }, "+ 일정 추가"))];
  if (calEditing) detail.push(calForm(calEditing));
  else {
    if (!selList.length) detail.push(el("div", { class: "empty" }, "일정이 없습니다."));
    for (const ev of selList) {
      const past = !ev.allDay && ev.end < now;
      const time = ev.allDay ? "종일" : ev.start < sel ? "계속" : hhmm(ev.start);
      const color = /^#[0-9a-f]{6}$/i.test(ev.color || "") ? ev.color : null;
      const link = safeUrl(ev.link);
      detail.push(el("div", { class: "event" + (past ? " past" : "") },
        el("span", { class: "time" }, time),
        el("span", { class: "dot", style: color ? `background:${color}` : null }),
        el("span", { class: "title" },
          link ? el("a", { href: link, target: "_blank", rel: "noopener" }, ev.title) : ev.title,
          ev.location ? el("span", { class: "loc" }, ev.location) : null),
        ev.editable ? el("span", { class: "acts" },
          el("button", { class: "act", type: "button", onclick: () => openCalForm({ mode: "edit", ev }) }, "수정"),
          el("button", { class: "act del", type: "button", onclick: () => deleteEvent(ev) }, "삭제")) : null));
    }
  }
  setBody("cal-body", head, el("div", { class: "cal-grid" }, cells), el("div", { class: "cal-detail" }, detail));
  fitCal();
  return eventsOn(today).length;
}

// ---------- 일정 추가 · 수정 · 삭제 (구글 캘린더에 바로 반영) ----------
let calEditing = null; // null | { mode: "new" } | { mode: "edit", ev } | { mode: "reauth" }
function openCalForm(state) {
  calEditing = canWriteCal() ? state : { mode: "reauth" };
  renderEvents(calEvents);
  const f = document.querySelector(".cal-form input[type=text]");
  if (f) f.focus();
}
function closeCalForm() { calEditing = null; renderEvents(calEvents); }
function tzOffset(d) {
  const m = -d.getTimezoneOffset();
  return (m >= 0 ? "+" : "-") + pad(Math.floor(Math.abs(m) / 60)) + ":" + pad(Math.abs(m) % 60);
}
function isoLocal(day, time) {
  const d = new Date(`${day}T${time}:00`);
  return `${day}T${time}:00${tzOffset(d)}`;
}

// 15분 단위 시간 목록 (구글 캘린더와 같은 방식). 목록에 없는 시각(예: 09:10)은 끼워 넣음
function timeLabel(v) {
  const [h, m] = v.split(":").map(Number);
  return `${h < 12 ? "오전" : "오후"} ${h % 12 === 0 ? 12 : h % 12}:${pad(m)}`;
}
function durLabel(m) {
  if (m < 60) return `${m}분`;
  const h = m / 60;
  return Number.isInteger(h) ? `${h}시간` : Number.isInteger(h * 2) ? `${h}시간` : `${Math.floor(h)}시간 ${m % 60}분`;
}
// 시간 고르기: [오전/오후] + [12:00 ~ 11:45, 15분 단위] 두 칸. value는 "HH:MM"(24시간)
function timePicker(value, label) {
  const ap = el("select", { class: "time-sel ap", "aria-label": label + " 오전/오후" },
    el("option", { value: "0" }, "오전"), el("option", { value: "720" }, "오후"));
  const hm = el("select", { class: "time-sel hm", "aria-label": label });
  const hmText = (m) => `${Math.floor(m / 60) === 0 ? 12 : Math.floor(m / 60)}:${pad(m % 60)}`;
  for (let m = 0; m < 720; m += 15) hm.append(el("option", { value: String(m) }, hmText(m)));
  const node = el("span", { class: "time-pick" }, ap, hm);
  const p = {
    node,
    get value() { const t = Number(ap.value) + Number(hm.value); return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`; },
    set value(v) {
      const [h, mi] = v.split(":").map(Number);
      const t = h * 60 + mi;
      ap.value = t >= 720 ? "720" : "0";
      const r = String(t % 720);
      if (![...hm.options].some((o) => o.value === r)) {
        const after = [...hm.options].find((o) => Number(o.value) > Number(r));
        hm.insertBefore(el("option", { value: r }, hmText(Number(r))), after || null);
      }
      hm.value = r;
    },
    // 각 시:분 칸 옆에 길이 표시 (fn이 분 → 글자 또는 "")
    label(fn) { for (const o of hm.options) { const t = Number(ap.value) + Number(o.value); const extra = fn ? fn(t) : ""; o.textContent = hmText(Number(o.value)) + (extra ? ` (${extra})` : ""); } },
  };
  p.value = value;
  return p;
}

function calForm(state) {
  if (state.mode === "reauth") {
    return el("div", { class: "cal-form reauth" },
      el("p", {}, "대시보드에서 일정을 추가·수정하려면 구글 캘린더 '쓰기' 권한을 한 번 더 허락해야 합니다. 한 기기에서 한 번만 하면 모든 기기에 적용됩니다."),
      el("div", { class: "row" },
        el("button", { class: "btn primary", type: "button", onclick: () => { location.href = WORKER + "/auth/start"; } }, "구글에서 권한 허락하기"),
        el("button", { class: "btn", type: "button", onclick: closeCalForm }, "취소")));
  }
  const ev = state.ev;
  const now = new Date();
  let sd = calSel, st = "09:00", ed = calSel, et = "10:00", allDay = false;
  if (ev) {
    allDay = ev.allDay;
    sd = dayKey(ev.start);
    ed = ev.allDay ? dayKey(addDays(ev.end, -1)) : dayKey(ev.end);
    if (ed < sd) ed = sd;
    if (!ev.allDay) { st = hhmm(ev.start); et = hhmm(ev.end); }
  } else if (calSel === dayKey(now)) {
    const h = Math.min(now.getHours() + 1, 23);
    st = `${pad(h)}:00`;
    const end = new Date(parseDay(sd).getTime() + (h + 1) * 3600000);
    ed = dayKey(end); et = hhmm(end);
  }
  const title = el("input", { type: "text", value: ev ? ev.rawTitle : "", placeholder: "일정 제목", maxlength: "200", "aria-label": "일정 제목" });
  const all = el("input", { type: "checkbox", checked: allDay, "aria-label": "종일" });
  const sDate = el("input", { type: "date", value: sd, "aria-label": "시작 날짜" });
  const sTime = timePicker(st, "시작 시간");
  const eDate = el("input", { type: "date", value: ed, "aria-label": "끝 날짜" });
  const eTime = timePicker(et, "끝 시간");
  const loc = el("input", { type: "text", value: ev ? ev.location : "", placeholder: "장소 (선택)", maxlength: "200", "aria-label": "장소" });
  const msg = el("div", { class: "cal-msg" });
  const syncAll = () => { sTime.node.hidden = eTime.node.hidden = all.checked; };
  all.addEventListener("change", syncAll);
  syncAll();
  // 구글 캘린더처럼: 시작을 옮기면 길이(기간)를 그대로 두고 끝도 같이 옮김, 끝 목록에는 길이를 함께 표시
  const toMin = (d, t) => Math.round((new Date(`${d}T${t}:00`) - new Date(`${sDate.value}T00:00:00`)) / 60000);
  let dur = Math.max(15, toMin(eDate.value, eTime.value) - toMin(sDate.value, sTime.value)) || 60;
  const moveEnd = () => {
    const end = new Date(new Date(`${sDate.value}T${sTime.value}:00`).getTime() + dur * 60000);
    eDate.value = dayKey(end);
    eTime.value = hhmm(end);
    labelDurations();
  };
  const labelDurations = () => {
    const sameDay = eDate.value === sDate.value;
    const [sh, sm] = sTime.value.split(":").map(Number);
    eTime.label((t) => (sameDay && t > sh * 60 + sm ? durLabel(t - (sh * 60 + sm)) : ""));
  };
  const remember = () => { const m = toMin(eDate.value, eTime.value) - toMin(sDate.value, sTime.value); if (m > 0) dur = m; labelDurations(); };
  sDate.addEventListener("change", moveEnd);
  sTime.node.addEventListener("change", moveEnd);
  eDate.addEventListener("change", remember);
  eTime.node.addEventListener("change", remember);
  labelDurations();
  const saveBtn = el("button", { class: "btn primary", type: "submit" }, ev ? "저장" : "추가");
  const form = el("form", { class: "cal-form" },
    el("div", { class: "row" }, title, loc),
    el("div", { class: "row" }, el("label", { class: "chk" }, all, "종일"), sDate, sTime.node, el("span", { class: "lbl" }, "~"), eDate, eTime.node),
    ev && ev.recurring ? el("div", { class: "note" }, "반복 일정입니다. 이 날짜의 일정만 바뀝니다.") : null,
    msg,
    el("div", { class: "row" }, saveBtn, el("button", { class: "btn", type: "button", onclick: closeCalForm }, "취소")));
  form.addEventListener("keydown", (e) => { if (e.key === "Escape") closeCalForm(); });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const summary = title.value.trim();
    if (!summary) { msg.textContent = "제목을 적어 주세요."; return title.focus(); }
    if (!sDate.value || !eDate.value) { msg.textContent = "날짜를 골라 주세요."; return; }
    let start, end;
    if (all.checked) {
      if (eDate.value < sDate.value) { msg.textContent = "끝 날짜가 시작 날짜보다 빠릅니다."; return; }
      start = { date: sDate.value };
      end = { date: dayKey(addDays(parseDay(eDate.value), 1)) };
    } else {
      if (!sTime.value || !eTime.value) { msg.textContent = "시간을 적어 주세요."; return; }
      start = { dateTime: isoLocal(sDate.value, sTime.value) };
      end = { dateTime: isoLocal(eDate.value, eTime.value) };
      if (new Date(end.dateTime) <= new Date(start.dateTime)) { msg.textContent = "끝 시간이 시작 시간보다 늦어야 합니다."; return; }
    }
    saveBtn.disabled = true;
    msg.textContent = "저장하는 중…";
    try {
      await saveEvent(ev, { summary, location: loc.value.trim(), start, end, allDay: all.checked });
      calShowDay(sDate.value);
      calEditing = null;
      await reloadCal();
    } catch (err) {
      saveBtn.disabled = false;
      if (err instanceof AuthError) return showLogin("로그인이 만료되었습니다. 다시 로그인해 주세요.");
      if (err.status === 403) { calEditing = { mode: "reauth" }; return renderEvents(calEvents); }
      msg.textContent = "저장하지 못했습니다. 잠시 뒤 다시 해 주세요. (" + err.message + ")";
    }
  });
  return form;
}

const CAL_API = "https://www.googleapis.com/calendar/v3/calendars/";
async function saveEvent(ev, v) {
  if (DEMO) {
    const start = v.allDay ? parseDay(v.start.date) : new Date(v.start.dateTime);
    const end = v.allDay ? parseDay(v.end.date) : new Date(v.end.dateTime);
    const data = { title: v.summary, rawTitle: v.summary, start, end, allDay: v.allDay, location: v.location };
    if (ev) Object.assign(ev, data);
    else calEvents.push({ id: uid(), calId: "demo", link: null, color: "#2563eb", recurring: false, editable: true, ...data });
    return;
  }
  const body = { summary: v.summary, location: v.location };
  if (ev) {
    // 종일 ↔ 시간 일정 전환이 되도록 반대쪽 칸은 비움
    body.start = v.allDay ? { date: v.start.date, dateTime: null, timeZone: null } : { dateTime: v.start.dateTime, date: null };
    body.end = v.allDay ? { date: v.end.date, dateTime: null, timeZone: null } : { dateTime: v.end.dateTime, date: null };
    await gjson(`${CAL_API}${encodeURIComponent(ev.calId)}/events/${encodeURIComponent(ev.id)}`, "PATCH", body);
  } else {
    body.start = v.start;
    body.end = v.end;
    await gjson(`${CAL_API}primary/events`, "POST", body);
  }
}

async function deleteEvent(ev) {
  if (!canWriteCal()) return openCalForm({ mode: "reauth" });
  const when = ev.allDay ? dayLabel(ev.start) : `${dayLabel(ev.start)} ${hhmm(ev.start)}`;
  if (!confirm(`'${ev.title}' (${when}) 일정을 구글 캘린더에서 지울까요?` + (ev.recurring ? "\n반복 일정은 이 날짜 것만 지워집니다." : ""))) return;
  try {
    if (DEMO) calEvents = calEvents.filter((x) => x !== ev);
    else await g(`${CAL_API}${encodeURIComponent(ev.calId)}/events/${encodeURIComponent(ev.id)}`, { method: "DELETE" });
    await reloadCal();
  } catch (err) {
    if (err instanceof AuthError) return showLogin("로그인이 만료되었습니다. 다시 로그인해 주세요.");
    if (err.status === 403) return openCalForm({ mode: "reauth" });
    alert("지우지 못했습니다: " + err.message);
  }
}

async function reloadCal() {
  counts.events = renderEvents(DEMO ? calEvents : await fetchEvents());
  updateSummary();
}

// 칸에 들어가는 만큼만 일정을 보이고 나머지는 '+n'으로 (넓은 화면은 칸 높이에 맞춤, 좁은 화면은 3개까지)
const WIDE = window.matchMedia("(min-width: 1200px)");
function fitCal() {
  document.querySelectorAll(".cal-cell").forEach((c) => {
    const evs = [...c.querySelectorAll(".cal-ev")];
    const more = c.querySelector(".cal-more");
    const setN = (n) => {
      evs.forEach((e, i) => { e.hidden = i >= n; });
      more.hidden = n >= evs.length;
      more.textContent = `+${evs.length - n}`;
    };
    let n = WIDE.matches ? evs.length : Math.min(evs.length, 3);
    setN(n);
    if (WIDE.matches) while (n > 0 && c.scrollHeight > c.clientHeight + 1) setN(--n);
  });
}
let fitTimer = 0;
window.addEventListener("resize", () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitCal, 100); });

// ---------- 메일 ----------
let mailFilter = ["people", "archive", "starred"].includes(localStorage.getItem("dash.mailFilter")) ? localStorage.getItem("dash.mailFilter") : "people";
let mailAccount = "";

async function fetchMail(filter) {
  if (DEMO) return demoMail(filter);
  if (!mailAccount) mailAccount = (await g("https://gmail.googleapis.com/gmail/v1/users/me/profile")).emailAddress;
  const p = new URLSearchParams({ q: MAIL_QUERY[filter], maxResults: "20" });
  const list = await g("https://gmail.googleapis.com/gmail/v1/users/me/messages?" + p);
  const ids = ((list && list.messages) || []).map((m) => m.id);
  const msgs = await Promise.all(ids.map((id) =>
    g(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`).catch(() => null)));
  return {
    more: !!(list && list.nextPageToken),
    search: `https://mail.google.com/mail/?authuser=${encodeURIComponent(mailAccount)}#search/${encodeURIComponent(MAIL_QUERY[filter])}`,
    items: msgs.filter(Boolean).map((m) => {
      const h = Object.fromEntries((m.payload.headers || []).map((x) => [x.name.toLowerCase(), x.value]));
      const from = h.from || "";
      const name = (from.match(/^\s*"?([^"<]*?)"?\s*</) || [])[1] || from.replace(/[<>]/g, "");
      return {
        from: name.trim() || from,
        subject: h.subject || "(제목 없음)",
        snippet: decodeEntities(m.snippet),
        date: new Date(Number(m.internalDate)),
        unread: (m.labelIds || []).includes("UNREAD"),
        link: `https://mail.google.com/mail/?authuser=${encodeURIComponent(mailAccount)}#all/${m.threadId}`,
      };
    }),
  };
}

function renderMail(res) {
  const today = startOfDay(new Date());
  if (!res.items.length) {
    setBody("mail-body", el("div", { class: "empty" }, mailFilter === "starred" ? "별표한 메일이 없습니다." : "새 메일이 없습니다."));
    return;
  }
  const nodes = res.items.map((m) => {
    const link = safeUrl(m.link);
    const date = m.date >= today ? hhmm(m.date) : `${m.date.getMonth() + 1}/${m.date.getDate()}`;
    return el("div", { class: "mail" + (m.unread ? " unread" : "") },
      el("div", { class: "body" },
        el("div", { class: "row1" }, el("span", { class: "from" }, m.from), el("span", { class: "date" }, date)),
        link ? el("a", { class: "subj", href: link, target: "_blank", rel: "noopener", title: m.subject }, m.subject) : el("span", { class: "subj" }, m.subject),
        el("div", { class: "snip" }, m.snippet)),
      el("button", { class: "btn to-todo", type: "button", title: "이 메일을 할 일로 추가", onclick: (ev) => mailToTodo(m, ev.currentTarget) }, "할 일로"));
  });
  const search = safeUrl(res.search);
  if (res.more && search) nodes.push(el("div", { class: "more" }, el("a", { href: search, target: "_blank", rel: "noopener" }, "Gmail에서 더 보기")));
  setBody("mail-body", ...nodes);
}

async function loadMail(quiet = false) {
  if (!quiet) setBody("mail-body", el("div", { class: "loading" }, "메일을 불러오는 중…"));
  try {
    const res = await fetchMail(mailFilter);
    renderMail(res);
    return res;
  } catch (e) {
    if (e instanceof AuthError) throw e;
    if (!quiet) panelError("mail-body", "메일을 불러오지 못했습니다.", () => loadMail());
    return null;
  }
}

// 메일 칸과 '새 메일' 개수만 조용히 다시 읽기 (다른 창에서 메일을 읽고 돌아왔을 때)
let mailRefreshing = false;
let lastMailLoad = 0;
async function refreshMail() {
  if (DEMO || mailRefreshing || loading || $("board").hidden) return;
  mailRefreshing = true;
  try {
    const [, p, a] = await Promise.all([loadMail(true), countUnread(UNREAD_QUERY.people), countUnread(UNREAD_QUERY.archive)]);
    counts.people = p;
    counts.archive = a;
    updateSummary();
    lastMailLoad = Date.now();
  } catch (e) {
    if (e instanceof AuthError) showLogin("로그인이 필요합니다.");
  } finally {
    mailRefreshing = false;
  }
}
function onReturn() {
  if (document.visibilityState !== "visible" || $("board").hidden) return;
  if (Date.now() - lastLoad > 120_000) return loadAll();
  if (Date.now() - lastMailLoad > 3_000) setTimeout(refreshMail, 700);
}

async function mailToTodo(m, btn) {
  btn.disabled = true;
  await addTodo({ text: m.subject, due: "", link: m.link, cat: $("todo-cat").value });
  btn.textContent = "추가됨";
}

// 안 읽은 메일을 정확히 셈 (Gmail의 추정치는 부정확해서 목록을 직접 셈, 500통 넘으면 '500+')
async function countUnread(q) {
  if (DEMO) return { n: 1, more: false };
  const r = await g("https://gmail.googleapis.com/gmail/v1/users/me/messages?" + new URLSearchParams({ q, maxResults: "500", fields: "messages/id,nextPageToken" }));
  return { n: ((r && r.messages) || []).length, more: !!(r && r.nextPageToken) };
}
const fmtCount = (c) => (c.more ? `${c.n}+` : String(c.n));

// ---------- 할 일 (구글 시트 저장) ----------
let todos = [];
let showDone = false;
let todoFilter = localStorage.getItem("dash.todoFilter") || "all";

const SheetStore = {
  id: localStorage.getItem("dash.sheetId"),
  tabId: null,
  base() { return `https://sheets.googleapis.com/v4/spreadsheets/${this.id}`; },
  range(r) { return encodeURIComponent(`'${TAB}'!${r}`); },

  async ensure() {
    if (this.id) {
      try {
        const meta = await g(this.base() + "?fields=spreadsheetUrl,sheets.properties");
        return this.useMeta(meta);
      } catch (e) {
        if (e instanceof AuthError) throw e;
        this.id = null;
      }
    }
    const q = `name='${SHEET_TITLE}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`;
    const found = await g("https://www.googleapis.com/drive/v3/files?fields=files(id)&q=" + encodeURIComponent(q));
    if (found.files && found.files.length) {
      this.id = found.files[0].id;
      return this.useMeta(await g(this.base() + "?fields=spreadsheetUrl,sheets.properties"));
    }
    const created = await gjson("https://sheets.googleapis.com/v4/spreadsheets", "POST", {
      properties: { title: SHEET_TITLE, locale: "ko_KR", timeZone: "Asia/Seoul" },
      sheets: [{ properties: { title: TAB, gridProperties: { frozenRowCount: 1 } } }],
    });
    this.id = created.spreadsheetId;
    await gjson(`${this.base()}/values/${this.range("A1:H1")}?valueInputOption=RAW`, "PUT", { values: [HEADER] });
    return this.useMeta(created);
  },
  useMeta(meta) {
    localStorage.setItem("dash.sheetId", this.id);
    const tab = (meta.sheets || []).find((s) => s.properties.title === TAB);
    if (!tab) throw new Error(`시트 안에 '${TAB}' 탭이 없습니다.`);
    this.tabId = tab.properties.sheetId;
    const a = $("sheet-link");
    const url = safeUrl(meta.spreadsheetUrl);
    if (url) { a.href = url; a.hidden = false; }
  },
  async rows() {
    const r = await g(`${this.base()}/values/${this.range("A2:H")}`);
    return r.values || [];
  },
  async load() {
    await this.ensure();
    await this.ensureHeader();
    return (await this.rows()).map((v, i) => fromRow(v, i + 2)).filter((t) => t.text);
  },
  // 예전 시트(7칸)에 '구분' 제목을 한 번 붙여 줌
  async ensureHeader() {
    const key = "dash.hdr8:" + this.id;
    if (localStorage.getItem(key)) return;
    const r = await g(`${this.base()}/values/${this.range("H1")}`);
    if (!(r.values && r.values[0] && r.values[0][0])) {
      await gjson(`${this.base()}/values/${this.range("H1")}?valueInputOption=RAW`, "PUT", { values: [["구분"]] });
    }
    localStorage.setItem(key, "1");
  },
  async findRow(t) {
    const rows = await this.rows();
    const i = t.id ? rows.findIndex((v) => v[0] === t.id) : rows.findIndex((v) => !v[0] && v[1] === t.text);
    if (i < 0) throw new Error("시트에서 해당 할 일을 찾지 못했습니다. 새로고침해 주세요.");
    return i + 2;
  },
  async add(t) {
    await gjson(`${this.base()}/values/${this.range("A:H")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, "POST", { values: [toRow(t)] });
  },
  async update(t) {
    const row = await this.findRow(t);
    if (!t.id) t.id = uid();
    await gjson(`${this.base()}/values/${this.range(`A${row}:H${row}`)}?valueInputOption=RAW`, "PUT", { values: [toRow(t)] });
  },
  async remove(t) {
    const row = await this.findRow(t);
    await gjson(`${this.base()}:batchUpdate`, "POST", {
      requests: [{ deleteDimension: { range: { sheetId: this.tabId, dimension: "ROWS", startIndex: row - 1, endIndex: row } } }],
    });
  },
};

const DemoStore = {
  key: "dash.demoTodos",
  async load() {
    const saved = localStorage.getItem(this.key);
    return (saved ? JSON.parse(saved) : demoTodos()).map((t) => ({ ...t, cat: normCat(t.cat) }));
  },
  save() { localStorage.setItem(this.key, JSON.stringify(todos)); },
  async add() { this.save(); },
  async update() { this.save(); },
  async remove() { this.save(); },
};
const store = DEMO ? DemoStore : SheetStore;

function fromRow(v, row) {
  const done = v[3] === "완료" || v[3] === true || String(v[3]).toUpperCase() === "TRUE";
  return { id: v[0] || "", text: (v[1] || "").toString(), due: normDate(v[2]), dueTime: normTime(v[2]), done, created: v[4] || "", doneAt: v[5] || "", link: v[6] || "", cat: normCat(v[7]), row };
}
function toRow(t) {
  return [t.id, t.text, t.due ? t.due + (t.dueTime ? " " + t.dueTime : "") : "", t.done ? "완료" : "", t.created || "", t.doneAt || "", t.link || "", normCat(t.cat)];
}
function normCat(c) {
  return String(c || "").trim() === "업무" ? "업무" : "개인";
}
function normTime(s) {
  const m = String(s || "").match(/\d{1,2}[-./]\s*\d{1,2}\s+(\d{1,2}):(\d{2})/);
  return m ? `${pad(m[1])}:${m[2]}` : "";
}
// 할 일 시간 고르기: [시간 없음/오전/오후] + [시:분 15분 단위]. value는 "" 또는 "HH:MM"
function todoTimePicker(value, id) {
  const ap = el("select", { class: "tt-ap", "aria-label": "마감 시간 오전/오후", title: "마감 시간 (선택)" },
    el("option", { value: "" }, "시간 없음"), el("option", { value: "0" }, "오전"), el("option", { value: "720" }, "오후"));
  if (id) ap.id = id;
  const hm = el("select", { class: "tt-hm", "aria-label": "마감 시간" });
  for (let m = 0; m < 720; m += 15) hm.append(el("option", { value: String(m) }, `${Math.floor(m / 60) === 0 ? 12 : Math.floor(m / 60)}:${pad(m % 60)}`));
  const node = el("span", { class: "todo-time" }, ap, hm);
  const sync = () => { hm.hidden = !ap.value; };
  ap.addEventListener("change", () => {
    if (ap.value && !hm.dataset.set) hm.value = ap.value === "0" ? "540" : "360"; // 오전 9:00 · 오후 6:00
    sync();
  });
  hm.addEventListener("change", () => { hm.dataset.set = "1"; });
  const p = {
    node,
    get value() { if (!ap.value) return ""; const t = Number(ap.value) + Number(hm.value); return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`; },
    set value(v) {
      delete hm.dataset.set;
      if (!v) { ap.value = ""; hm.value = "0"; return sync(); }
      const [h, mi] = v.split(":").map(Number); const t = h * 60 + mi;
      ap.value = t >= 720 ? "720" : "0";
      const r = String(t % 720);
      if (![...hm.options].some((o) => o.value === r)) {
        const after = [...hm.options].find((o) => Number(o.value) > Number(r));
        hm.insertBefore(el("option", { value: r }, `${Math.floor(r / 60) === 0 ? 12 : Math.floor(r / 60)}:${pad(r % 60)}`), after || null);
      }
      hm.value = r; hm.dataset.set = "1"; sync();
    },
  };
  p.value = value || "";
  return p;
}
function normDate(s) {
  const m = String(s || "").match(/(\d{4})[-./]\s*(\d{1,2})[-./]\s*(\d{1,2})/);
  return m ? `${m[1]}-${pad(m[2])}-${pad(m[3])}` : "";
}

async function loadTodos() {
  setBody("todo-body", el("div", { class: "loading" }, "할 일을 불러오는 중…"));
  try {
    todos = await store.load();
    renderTodos();
  } catch (e) {
    if (e instanceof AuthError) throw e;
    panelError("todo-body", e.message.startsWith("구글") ? "할 일을 불러오지 못했습니다." : e.message, loadTodos);
  }
}

async function saveWith(fn, t) {
  try {
    await fn.call(store, t);
  } catch (e) {
    if (e instanceof AuthError) return showLogin("로그인이 만료되었습니다. 다시 로그인해 주세요.");
    alert("저장하지 못했습니다: " + e.message);
    await loadTodos();
  }
}

async function addTodo({ text, due, dueTime, link, cat }) {
  // 시간만 고르고 날짜를 비우면 오늘로
  if (dueTime && !due) due = dayKey(new Date());
  const t = { id: uid(), text: text.trim(), due: due || "", dueTime: due ? dueTime || "" : "", done: false, created: dayKey(new Date()), doneAt: "", link: link || "", cat: normCat(cat) };
  if (!t.text) return;
  todos.push(t);
  renderTodos();
  await saveWith(store.add, t);
}

async function toggleTodo(t) {
  t.done = !t.done;
  t.doneAt = t.done ? dayKey(new Date()) : "";
  renderTodos();
  await saveWith(store.update, t);
}

async function editTodo(t, text, due, dueTime, cat) {
  if (dueTime && !due) due = dayKey(new Date());
  if (!due) dueTime = "";
  if (text === t.text && due === t.due && dueTime === (t.dueTime || "") && cat === t.cat) return renderTodos();
  if (!text.trim()) return renderTodos();
  t.text = text.trim();
  t.due = due;
  t.dueTime = dueTime;
  t.cat = normCat(cat);
  renderTodos();
  await saveWith(store.update, t);
}

async function deleteTodo(t) {
  if (!confirm(`'${t.text}'을(를) 지울까요?`)) return;
  todos = todos.filter((x) => x !== t);
  renderTodos();
  await saveWith(store.remove, t);
}

// diff: 며칠 남았는지 (시간이 지났으면 오늘이라도 -1로 봄)
function dueInfo(t) {
  if (!t.due) return null;
  const d = parseDay(t.due);
  let diff = Math.round((d - startOfDay(new Date())) / 86400000);
  const tm = t.dueTime ? timeKo(t.dueTime) : "";
  if (diff === 0 && t.dueTime && new Date(`${t.due}T${t.dueTime}:00`) < new Date()) {
    return { label: `오늘 ${tm} 지남`, cls: "over", diff: -1 };
  }
  const label = diff === 0 ? (tm ? `오늘 ${tm}까지` : "오늘까지")
    : diff === 1 ? (tm ? `내일 ${tm}까지` : "내일까지")
    : diff < 0 ? `${-diff}일 지남`
    : `${d.getMonth() + 1}/${d.getDate()}` + (tm ? ` ${tm}` : "");
  return { label, cls: diff < 0 ? "over" : diff <= 1 ? "soon" : "", diff };
}
function timeKo(v) {
  const [h, m] = v.split(":").map(Number);
  return `${h < 12 ? "오전" : "오후"} ${h % 12 === 0 ? 12 : h % 12}:${pad(m)}`;
}

function todoNode(t, showTag = false) {
  const info = dueInfo(t);
  const link = safeUrl(t.link);
  const txt = el("span", { class: "txt", title: "눌러서 고치기" }, t.text,
    info && !t.done ? el("span", { class: "due " + info.cls }, info.label) : null,
    link ? el("a", { class: "src", href: link, target: "_blank", rel: "noopener", title: "관련 메일 열기" }, "메일") : null);
  const row = el("div", { class: "todo" + (t.done ? " done" : "") });
  const startEdit = () => {
    const ti = el("input", { type: "text", value: t.text, maxlength: "300", "aria-label": "할 일" });
    const di = el("input", { type: "date", value: t.due, "aria-label": "마감일" });
    const tp = todoTimePicker(t.dueTime || "");
    const ci = el("select", { "aria-label": "구분" }, CATS.map((c) => el("option", { value: c, selected: c === t.cat }, c)));
    let closed = false;
    const save = () => { if (closed) return; closed = true; editTodo(t, ti.value, di.value, tp.value, ci.value); };
    const cancel = () => { if (closed) return; closed = true; renderTodos(); };
    const onKey = (e) => { if (e.key === "Enter") save(); if (e.key === "Escape") cancel(); };
    [ti, di, ci].forEach((x) => x.addEventListener("keydown", onKey));
    tp.node.addEventListener("keydown", (e) => { if (e.key === "Escape") cancel(); });
    const box = el("div", { class: "edit-box" }, ti,
      el("div", { class: "edit-row" }, di, tp.node, ci,
        el("button", { class: "btn primary", type: "button", onclick: save }, "저장"),
        el("button", { class: "btn", type: "button", onclick: cancel }, "취소")));
    row.replaceChildren(box);
    ti.focus();
  };
  txt.addEventListener("click", (ev) => { if (ev.target.tagName !== "A") startEdit(); });
  row.append(...[
    el("input", { type: "checkbox", checked: t.done, "aria-label": "완료", onchange: () => toggleTodo(t) }),
    showTag ? el("span", { class: "cat cat-" + (t.cat === "업무" ? "work" : "home") }, t.cat) : null,
    txt,
    el("span", { class: "acts" },
      el("button", { class: "act", type: "button", onclick: () => toggleTodo(t) }, t.done ? "되돌리기" : "완료"),
      t.done ? null : el("button", { class: "act", type: "button", onclick: startEdit }, "수정"),
      el("button", { class: "act del", type: "button", title: "지우기", "aria-label": "지우기", onclick: () => deleteTodo(t) }, "삭제")),
  ].filter(Boolean));
  return row;
}

function sortOpen(list) {
  return list.filter((t) => !t.done).sort((a, b) => {
    if (a.due && b.due) return (a.due + (a.dueTime || "24:00")).localeCompare(b.due + (b.dueTime || "24:00"));
    if (a.due) return -1;
    if (b.due) return 1;
    return (a.created || "").localeCompare(b.created || "");
  });
}

function renderTodos() {
  document.querySelectorAll(".todo-tab").forEach((b) => b.classList.toggle("active", b.dataset.filter === todoFilter));
  const scope = todoFilter === "all" ? todos : todos.filter((t) => t.cat === todoFilter);
  const nodes = [];
  if (todoFilter === "all") {
    for (const c of CATS) {
      const open = sortOpen(todos.filter((t) => t.cat === c));
      nodes.push(el("div", { class: "group-head cat-" + (c === "업무" ? "work" : "home") }, `${c} `, el("span", { class: "muted" }, `${open.length}`)));
      nodes.push(...(open.length ? open.map((t) => todoNode(t)) : [el("div", { class: "empty small" }, `남은 ${c} 할 일이 없습니다.`)]));
    }
  } else {
    const open = sortOpen(scope);
    nodes.push(...(open.length ? open.map((t) => todoNode(t)) : [el("div", { class: "empty" }, `남은 ${todoFilter} 할 일이 없습니다.`)]));
  }
  const cutoff = dayKey(new Date(Date.now() - 14 * 86400000));
  const done = scope.filter((t) => t.done && (!t.doneAt || t.doneAt >= cutoff)).sort((a, b) => (b.doneAt || "").localeCompare(a.doneAt || ""));
  if (done.length) {
    nodes.push(el("button", { class: "done-toggle", type: "button", onclick: () => { showDone = !showDone; renderTodos(); } },
      `${showDone ? "▾" : "▸"} 최근 완료 ${done.length}개`));
    if (showDone) nodes.push(...done.map((t) => todoNode(t, todoFilter === "all")));
  }
  setBody("todo-body", ...nodes);
  updateSummary();
}

// ---------- 요약 · 새로고침 ----------
const counts = { events: null, people: null, archive: null };

function updateSummary() {
  const open = todos.filter((t) => !t.done);
  const over = open.filter((t) => t.due && dueInfo(t).diff < 0).length;
  const dueToday = open.filter((t) => t.due && dueInfo(t).diff === 0).length;
  const work = open.filter((t) => t.cat === "업무").length;
  const chip = (cls, icon, label, ...rest) => el("span", { class: "chip " + cls }, el("span", { class: "ic", "aria-hidden": "true" }, icon), el("span", { class: "lb" }, label), ...rest);
  const num = (n) => el("b", {}, n);
  const parts = [];
  if (counts.events != null) parts.push(chip("c-cal", "📅", "오늘 일정", num(counts.events), "개"));
  const td = chip("c-todo", "📝", "할 일", "업무 ", num(work), el("i", { class: "sep" }, "·"), "개인 ", num(open.length - work));
  if (dueToday) td.append(el("span", { class: "warn" }, `오늘 마감 ${dueToday}`));
  if (over) td.append(el("span", { class: "over" }, `마감 지남 ${over}`));
  parts.push(td);
  if (counts.people != null) parts.push(chip("c-mail", "✉️", "새 메일", "사람 ", num(fmtCount(counts.people)), el("i", { class: "sep" }, "·"), "기록관리 ", num(fmtCount(counts.archive))));
  const wx = weatherChip();
  if (wx) parts.push(wx);
  $("summary").replaceChildren(...parts);
}

let lastLoad = 0;
let loading = false;

$("cal-prev").addEventListener("click", () => calMove(-1));
$("cal-this").addEventListener("click", () => calMove(0));
$("cal-next").addEventListener("click", () => calMove(1));
updateCalNav();

async function loadAll() {
  if (loading) return;
  loading = true;
  $("btn-refresh").disabled = true;
  try {
    $("login").hidden = true;
    $("board").hidden = false;
    $("btn-logout").hidden = DEMO;
    const now = new Date();
    $("today-title").textContent = `${now.getMonth() + 1}월 ${now.getDate()}일 ${WD[now.getDay()]}요일`;
    if (!calEditing) setBody("cal-body", el("div", { class: "loading" }, "일정을 불러오는 중…"));

    const cal = (calEditing ? Promise.resolve(null) : fetchEvents()).then((ev) => { if (ev) counts.events = renderEvents(ev); }).catch((e) => {
      if (e instanceof AuthError) throw e;
      panelError("cal-body", "일정을 불러오지 못했습니다.", loadAll);
    });
    const mail = loadMail();
    const unread = Promise.all([countUnread(UNREAD_QUERY.people), countUnread(UNREAD_QUERY.archive)])
      .then(([p, a]) => { counts.people = p; counts.archive = a; })
      .catch((e) => { if (e instanceof AuthError) throw e; });
    const wx = loadWeather().catch((e) => { if (e instanceof AuthError) throw e; });
    await Promise.all([cal, mail, unread, loadTodos(), wx]);
    updateSummary();
    lastLoad = lastMailLoad = Date.now();
    $("updated").textContent = `${hhmm(new Date())} 갱신`;
  } catch (e) {
    if (e instanceof AuthError) showLogin("로그인이 필요합니다.");
    else console.error(e);
  } finally {
    loading = false;
    $("btn-refresh").disabled = false;
  }
}

// ---------- 예시 데이터 (가상) ----------
function demoEvents() {
  const t = startOfDay(new Date());
  const at = (dd, h, m) => new Date(t.getTime() + dd * 86400000 + (h * 60 + m) * 60000);
  const ev = (title, s, e, extra = {}) => ({ id: uid(), calId: "demo", title, rawTitle: title, start: s, end: e, allDay: false, location: "", link: null, color: "#2563eb", recurring: false, editable: true, ...extra });
  return [
    ev("주간 업무 회의", at(0, 9, 30), at(0, 10, 30), { location: "3층 회의실" }),
    ev("점심 약속", at(0, 12, 0), at(0, 13, 0), { color: "#16a34a" }),
    ev("보고서 검토", at(0, 15, 0), at(0, 16, 0)),
    ev("휴가", at(2, 0, 0), at(3, 0, 0), { allDay: true, color: "#f59e0b" }),
    ev("외부 교육", at(1, 14, 0), at(1, 17, 0), { location: "교육장", color: "#9333ea" }),
    ev("치과 예약", at(4, 18, 30), at(4, 19, 0), { color: "#16a34a" }),
    ev("기록관리 세미나", at(8, 10, 0), at(8, 12, 0), { color: "#9333ea" }),
    ev("가족 모임", at(10, 18, 0), at(10, 20, 0), { color: "#16a34a" }),
    ev("월간 보고", at(-1, 16, 0), at(-1, 17, 0)),
  ];
}
function demoMail(filter) {
  const now = Date.now();
  const all = [
    { from: "운영지원팀", subject: "[안내] 연말 정산 서류 제출 일정", snippet: "올해 연말정산 관련 제출 서류와 마감일을 안내드립니다…", date: new Date(now - 40 * 60000) },
    { from: "학회 사무국", subject: "학술대회 발표 신청 접수 확인", snippet: "제출하신 발표 신청서가 정상 접수되었습니다…", date: new Date(now - 3 * 3600000) },
    { from: "온라인 서점", subject: "주문하신 상품이 발송되었습니다", snippet: "배송 조회는 아래 링크에서 확인하실 수 있습니다…", date: new Date(now - 26 * 3600000) },
    { from: "스터디 모임", subject: "다음 모임 장소 변경 공지", snippet: "이번 달 모임은 장소가 바뀌었습니다. 확인 부탁드려요…", date: new Date(now - 50 * 3600000) },
  ].map((m) => ({ ...m, link: null }));
  all[0].unread = true;
  all[1].unread = true;
  const items = filter === "people" ? [all[0]] : filter === "archive" ? [all[1]] : all.slice(1, 2);
  return { more: false, search: null, items };
}
function demoTodos() {
  const d = (n) => dayKey(new Date(Date.now() + n * 86400000));
  return [
    { id: uid(), text: "연말정산 서류 챙기기", due: d(0), dueTime: "18:00", done: false, created: d(-2), doneAt: "", link: "", cat: "개인" },
    { id: uid(), text: "학술대회 발표 자료 초안", due: d(5), done: false, created: d(-3), doneAt: "", link: "", cat: "업무" },
    { id: uid(), text: "회의록 정리해서 공유", due: d(-1), done: false, created: d(-4), doneAt: "", link: "", cat: "업무" },
    { id: uid(), text: "읽을 책 목록 정리", due: "", done: false, created: d(-1), doneAt: "", link: "", cat: "개인" },
    { id: uid(), text: "출장 경비 정산", due: "", done: true, created: d(-6), doneAt: d(-1), link: "", cat: "업무" },
  ];
}

// ---------- 날씨 (보조 서버가 오픈메테오에서 받아 요약) ----------
let wxState = JSON.parse(localStorage.getItem("dash.wx") || "null"); // { place, weather, cities }
async function wxCall(body) {
  if (DEMO) {
    const cities = ["서울", "대전", "세종", "성남", "부산", "제주"];
    if (body.set === null) return { place: null, cities };
    const name = body.set ? body.set.name || "지금 위치" : (wxState && wxState.place ? wxState.place.name : "대전");
    return { place: { name }, cities, weather: { place: name, now: -3, sky: "맑음", icon: "☀️", min: -7, max: 4, pop: 60,
      rain: { from: 15, to: 18, max: 60, snow: false, fromText: "오후 3시", text: "오후 3시~오후 6시 비 예보 (최대 60%)" }, dust: { pm10: 95, pm25: 40, grade: 2, name: "나쁨" } } };
  }
  return tgCall("/api/weather", body);
}
async function loadWeather() {
  wxState = await wxCall({});
  localStorage.setItem("dash.wx", JSON.stringify(wxState));
  updateSummary();
}
function weatherChip() {
  if (!wxState) return null;
  const open = () => openWeather();
  const w = wxState.weather;
  if (!wxState.place) return el("button", { class: "chip c-wx unset", type: "button", onclick: open }, el("span", { class: "ic" }, "🌤️"), el("span", { class: "lb" }, "날씨 지역 정하기"));
  if (!w) return el("button", { class: "chip c-wx", type: "button", onclick: open }, el("span", { class: "ic" }, "🌡️"), wxState.place.name + " 날씨를 받지 못했습니다");
  const tip = [`${w.place} ${w.sky}`, `지금 ${w.now}° · 최저 ${w.min}° / 최고 ${w.max}°`,
    w.rain ? w.rain.text : `비 올 확률 최대 ${w.pop}%`, w.dust ? `미세먼지 ${w.dust.name} (PM10 ${w.dust.pm10} · PM2.5 ${w.dust.pm25})` : ""].filter(Boolean).join("\n");
  return el("button", { class: "chip c-wx", type: "button", title: tip + "\n(눌러서 지역 바꾸기)", onclick: open },
    el("span", { class: "ic", "aria-hidden": "true" }, w.icon),
    el("span", { class: "lb" }, w.place), el("b", {}, `${w.now}°`),
    el("span", { class: "mm" }, `${w.min}° / ${w.max}°`),
    w.rain ? el("span", { class: "warn" }, w.rain.snow ? "🌨️" : "☔", el("span", { class: "t" }, ` ${w.rain.snow ? "눈" : "비"} ${w.rain.fromText || ""}부터`)) : null,
    w.dust && w.dust.grade >= 2 ? el("span", { class: "over" }, "😷", el("span", { class: "t" }, ` 미세먼지 ${w.dust.name}`)) : null);
}
function openWeather() {
  const dlg = $("tg-dialog");
  dlg.querySelector(".tg-head b").textContent = "날씨 지역";
  if (!dlg.open) dlg.showModal();
  const cities = (wxState && wxState.cities) || [];
  const cur = wxState && wxState.place ? wxState.place.name : "";
  const msg = el("p", { class: "muted small tg-msg" });
  const set = async (val) => {
    msg.textContent = "바꾸는 중…";
    try {
      const r = await wxCall({ set: val });
      if (r.error) { msg.textContent = r.error; return; }
      wxState = r; localStorage.setItem("dash.wx", JSON.stringify(r)); updateSummary();
      dlg.close();
    } catch (e) {
      if (e instanceof AuthError) { dlg.close(); return showLogin("로그인이 만료되었습니다. 다시 로그인해 주세요."); }
      msg.textContent = "바꾸지 못했습니다. (" + e.message + ")";
    }
  };
  const here = () => {
    if (!navigator.geolocation) { msg.textContent = "이 기기에서는 위치를 알 수 없습니다."; return; }
    msg.textContent = "위치를 확인하는 중… (위치 권한을 물으면 허용해 주세요)";
    navigator.geolocation.getCurrentPosition(
      (p) => set({ name: "지금 위치", lat: p.coords.latitude, lon: p.coords.longitude }),
      () => { msg.textContent = "위치를 알 수 없습니다. 목록에서 골라 주세요."; },
      { timeout: 10000, maximumAge: 600000 });
  };
  $("tg-body").replaceChildren(
    el("p", {}, "날씨를 볼 지역을 고르세요. 대시보드와 텔레그램 아침 브리핑에 함께 쓰입니다."),
    el("div", { class: "wx-cities" }, cities.map((c) => el("button", { class: "btn" + (c === cur ? " primary" : ""), type: "button", onclick: () => set({ name: c }) }, c))),
    el("div", { class: "tg-row" },
      el("button", { class: "btn", type: "button", onclick: here }, "📍 지금 있는 곳으로"),
      cur ? el("button", { class: "btn ghost", type: "button", onclick: () => set(null) }, "날씨 끄기") : null),
    msg,
    el("p", { class: "muted small" }, "날씨는 오픈메테오(Open-Meteo)에서 받습니다. 지역 좌표만 보내고 다른 정보는 보내지 않습니다. 미세먼지는 예보 모델 값이라 에어코리아 실측과 다를 수 있습니다."));
}

// ---------- 텔레그램 브리핑 · 알림 ----------
async function tgCall(path, body) {
  if (DEMO) return demoTg(path, body);
  const r = await fetch(WORKER + path, {
    method: "POST",
    headers: { Authorization: "Bearer " + session, "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  if (r.status === 401) throw new AuthError();
  if (!r.ok) throw new Error("보조 서버 응답 오류 " + r.status);
  return r.json();
}
let demoTgState = { linked: false, cfg: { brief: "07:30", lead: 30, briefOn: true, alertOn: true } };
function demoTg(path, body) {
  if (path.endsWith("/link")) return { ready: true, bot: "my_desk_bot", linked: demoTgState.linked, url: demoTgState.linked && !body.newCode ? "" : "https://t.me/my_desk_bot?start=demo", cfg: demoTgState.cfg };
  if (body.action === "unlink") demoTgState.linked = false;
  if (body.action === "cfg") Object.assign(demoTgState.cfg, body);
  return { ok: true, cfg: demoTgState.cfg };
}

async function openTg() {
  const dlg = $("tg-dialog");
  dlg.querySelector(".tg-head b").textContent = "텔레그램 브리핑 · 알림";
  if (!dlg.open) dlg.showModal();
  const body = $("tg-body");
  body.replaceChildren(el("p", { class: "muted" }, "확인하는 중…"));
  let st;
  try {
    st = await tgCall("/api/tg/link", { sheetId: SheetStore.id || "" });
  } catch (e) {
    if (e instanceof AuthError) { dlg.close(); return showLogin("로그인이 만료되었습니다. 다시 로그인해 주세요."); }
    return body.replaceChildren(el("p", { class: "tg-err" }, "보조 서버에 연결하지 못했습니다. (" + e.message + ")"));
  }
  if (!st.ready) {
    return body.replaceChildren(el("p", {}, "텔레그램 봇이 아직 보조 서버에 등록되지 않았습니다. 봇을 만든 뒤 다시 열어 주세요."));
  }
  if (!st.linked) {
    body.replaceChildren(
      el("p", {}, "아래 버튼을 누르면 텔레그램이 열립니다. 봇 화면에서 ", el("b", {}, "'시작'"), "을 누르면 이 데스크와 연결됩니다."),
      el("div", { class: "tg-row" },
        el("a", { class: "btn primary", href: st.url, target: "_blank", rel: "noopener" }, "텔레그램 연결하기"),
        el("button", { class: "btn", type: "button", onclick: openTg }, "연결 확인")),
      el("p", { class: "muted small" }, "연결 버튼은 15분 동안만 쓸 수 있습니다. 시간이 지나면 이 창을 다시 열어 주세요."));
    return;
  }
  const cfg = st.cfg;
  const briefOn = el("input", { type: "checkbox", checked: cfg.briefOn });
  const briefAt = el("select", { "aria-label": "브리핑 시각" });
  for (let m = 5 * 60; m <= 11 * 60; m += 15) {
    const v = `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
    briefAt.append(el("option", { value: v, selected: v === cfg.brief }, timeKo(v)));
  }
  if (![...briefAt.options].some((o) => o.value === cfg.brief)) briefAt.prepend(el("option", { value: cfg.brief, selected: true }, timeKo(cfg.brief)));
  const alertOn = el("input", { type: "checkbox", checked: cfg.alertOn });
  const lead = el("select", { "aria-label": "몇 분 전" },
    [10, 15, 30, 60, 120, 180].map((n) => el("option", { value: String(n), selected: n === cfg.lead }, n < 60 ? `${n}분 전` : `${n / 60}시간 전`)));
  if (![...lead.options].some((o) => +o.value === cfg.lead)) lead.prepend(el("option", { value: String(cfg.lead), selected: true }, `${cfg.lead}분 전`));
  const msg = el("p", { class: "muted small tg-msg" });
  const save = async () => {
    msg.textContent = "저장하는 중…";
    try {
      await tgCall("/api/tg/action", { action: "cfg", brief: briefAt.value, lead: Number(lead.value), briefOn: briefOn.checked, alertOn: alertOn.checked });
      msg.textContent = "저장했습니다.";
    } catch (e) { msg.textContent = "저장하지 못했습니다. (" + e.message + ")"; }
  };
  [briefOn, briefAt, alertOn, lead].forEach((x) => x.addEventListener("change", save));
  body.replaceChildren(
    el("p", { class: "tg-ok" }, "✅ 텔레그램과 연결되어 있습니다", st.bot ? ` (@${st.bot})` : "", "."),
    el("div", { class: "tg-set" },
      el("label", { class: "chk" }, briefOn, "아침 브리핑"), briefAt,
      el("span", { class: "muted small" }, "오늘 일정 · 할 일 · 새 메일 수")),
    el("div", { class: "tg-set" },
      el("label", { class: "chk" }, alertOn, "마감 알림"), lead,
      el("span", { class: "muted small" }, "시간을 정한 할 일만")),
    msg,
    el("div", { class: "tg-help" },
      el("b", {}, "텔레그램에서 넣기"),
      el("div", {}, "그냥 적으면 할 일: ", el("code", {}, "보고서 정리 금요일 오후 3시")),
      el("div", {}, "맨 앞에 '일정': ", el("code", {}, "일정 기록관리 회의 내일 2시~3시반")),
      el("div", {}, "개인 할 일은 ", el("code", {}, "#개인"), "을 붙이면 됩니다. 넣은 뒤 '되돌리기' 버튼으로 취소할 수 있습니다.")),
    el("div", { class: "tg-row" },
      el("button", { class: "btn", type: "button", onclick: async (e) => {
        e.target.disabled = true; msg.textContent = "보내는 중…";
        try { const r = await tgCall("/api/tg/action", { action: "test" }); msg.textContent = r.ok ? "텔레그램으로 브리핑을 보냈습니다." : (r.error || "보내지 못했습니다."); }
        catch (err) { msg.textContent = "보내지 못했습니다. (" + err.message + ")"; }
        e.target.disabled = false;
      } }, "지금 브리핑 받아 보기"),
      el("button", { class: "btn ghost", type: "button", onclick: async () => {
        if (!confirm("텔레그램 연결을 끊을까요? 브리핑과 알림이 더 오지 않습니다.")) return;
        await tgCall("/api/tg/action", { action: "unlink" });
        openTg();
      } }, "연결 끊기")),
    el("p", { class: "muted small" }, "메일은 개수만 보내고 제목·내용은 텔레그램으로 보내지 않습니다. 일정·할 일 제목은 텔레그램을 거쳐 전달됩니다."));
}

// ---------- 시작 ----------
let newTodoTime = null;
function wire() {
  newTodoTime = todoTimePicker("", "todo-time");
  $("todo-due").after(newTodoTime.node);
  $("btn-refresh").addEventListener("click", loadAll);
  $("btn-tg").addEventListener("click", openTg);
  $("tg-close").addEventListener("click", () => $("tg-dialog").close());
  $("tg-dialog").addEventListener("click", (e) => { if (e.target === $("tg-dialog")) $("tg-dialog").close(); });
  $("btn-logout").addEventListener("click", logout);
  $("btn-login").addEventListener("click", () => { location.href = WORKER + "/auth/start"; });
  $("todo-form").addEventListener("submit", (e) => {
    e.preventDefault();
    addTodo({ text: $("todo-text").value, due: $("todo-due").value, dueTime: newTodoTime.value, cat: $("todo-cat").value });
    $("todo-text").value = "";
    $("todo-due").value = "";
    newTodoTime.value = "";
    $("todo-text").focus();
  });
  $("todo-cat").value = localStorage.getItem("dash.lastCat") || "업무";
  $("todo-cat").addEventListener("change", () => localStorage.setItem("dash.lastCat", $("todo-cat").value));
  document.querySelectorAll(".todo-tab").forEach((b) => b.addEventListener("click", () => {
    todoFilter = b.dataset.filter;
    localStorage.setItem("dash.todoFilter", todoFilter);
    if (todoFilter !== "all") { $("todo-cat").value = todoFilter; localStorage.setItem("dash.lastCat", todoFilter); }
    renderTodos();
  }));
  document.querySelectorAll(".mail-tab").forEach((b) => b.addEventListener("click", () => {
    document.querySelectorAll(".mail-tab").forEach((x) => x.classList.toggle("active", x === b));
    mailFilter = b.dataset.filter;
    localStorage.setItem("dash.mailFilter", mailFilter);
    loadMail().catch((e) => { if (e instanceof AuthError) showLogin("로그인이 필요합니다."); });
  }));
  // 화면을 다시 볼 때 2분 넘게 지났으면 갱신, 켜 두면 5분마다 갱신
  document.addEventListener("visibilitychange", onReturn);
  window.addEventListener("focus", onReturn);
  setInterval(() => { if (document.visibilityState === "visible" && !$("board").hidden) loadAll(); }, 5 * 60_000);
}

(async function init() {
  wire();
  document.querySelectorAll(".mail-tab").forEach((x) => x.classList.toggle("active", x.dataset.filter === mailFilter));
  if (DEMO) {
    $("demo-banner").hidden = false;
    return loadAll();
  }
  try {
    await finishLoginFromHash();
  } catch (e) {
    return showLogin(e.message);
  }
  if (!session) return showLogin();
  loadAll();
})();

// 휴대폰 홈 화면에 앱으로 설치할 수 있게
if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
