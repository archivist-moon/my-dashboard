// 데스크 텔레그램 봇
//  1) 아침 브리핑: 정해 둔 시각에 오늘 일정 · 할 일 · 새 메일 수를 보냄
//  2) 마감 알림: 시간이 정해진 할 일을 마감 n분 전에 알려 줌
//  3) 텔레그램에서 할 일 · 일정 넣기: "보고서 정리 금요일 오후 3시", "일정 회의 내일 2시~3시"
// 메일은 개수만 보내고 제목·내용은 보내지 않는다.
//
// 비밀값: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET
// KV:  tg:chat(연결된 대화방) · tg:cfg(설정) · tg:sheet(할 일 시트 id) · tg:link:<코드> · tg:briefed:<날짜> · tg:noti:<할일id>:<마감>

import { parseLine, addDaysKey } from "./parse.js";
import { getWeather, weatherLines } from "./weather.js";

const SHEET_TITLE = "개인 대시보드 할 일";
const TAB = "할일";
const MAIL_QUERY = {
  people: "is:unread in:inbox category:primary -label:기록관리",
  archive: "is:unread in:inbox label:기록관리",
};
const DEFAULT_CFG = { brief: "07:30", lead: 30, briefOn: true, alertOn: true };
const KO_WD = ["일", "월", "화", "수", "목", "금", "토"];
const pad = (n) => String(n).padStart(2, "0");

// ---------- 한국 시간 ----------
function kst(d = new Date()) {
  const t = new Date(d.getTime() + 9 * 3600_000);
  return {
    key: `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`,
    hm: `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`,
    wd: t.getUTCDay(),
  };
}
const kstDate = (key, hm = "00:00") => new Date(`${key}T${hm}:00+09:00`);
function dayLabel(key) {
  const [y, m, d] = key.split("-").map(Number);
  return `${m}월 ${d}일 (${KO_WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
}
function timeKo(hm) {
  const [h, m] = hm.split(":").map(Number);
  return `${h < 12 ? "오전" : "오후"} ${h % 12 === 0 ? 12 : h % 12}:${pad(m)}`;
}
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

// ---------- 텔레그램 API ----------
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return r.json().catch(() => ({ ok: false }));
}
const send = (env, chat, text, extra = {}) =>
  tg(env, "sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });

async function getCfg(env) {
  return { ...DEFAULT_CFG, ...((await env.DASH.get("tg:cfg", "json")) || {}) };
}

// ---------- 구글 ----------
async function gfetch(env, access, url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { Authorization: "Bearer " + access, "Content-Type": "application/json", ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`google ${r.status}`);
  return r.status === 204 ? null : r.json();
}
async function sheetId(env, access) {
  let id = await env.DASH.get("tg:sheet");
  if (id) return id;
  const q = `name='${SHEET_TITLE}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`;
  const f = await gfetch(env, access, "https://www.googleapis.com/drive/v3/files?fields=files(id)&q=" + encodeURIComponent(q));
  id = f.files && f.files[0] && f.files[0].id;
  if (id) await env.DASH.put("tg:sheet", id);
  return id;
}
const rng = (r) => encodeURIComponent(`'${TAB}'!${r}`);

async function readTodos(env, access) {
  const id = await sheetId(env, access);
  if (!id) return [];
  const r = await gfetch(env, access, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${rng("A2:H")}`);
  return (r.values || []).map((v) => {
    const dm = String(v[2] || "").match(/(\d{4})[-./]\s*(\d{1,2})[-./]\s*(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
    return {
      id: v[0] || "",
      text: String(v[1] || ""),
      due: dm ? `${dm[1]}-${pad(dm[2])}-${pad(dm[3])}` : "",
      time: dm && dm[4] ? `${pad(dm[4])}:${dm[5]}` : "",
      done: v[3] === "완료" || String(v[3]).toUpperCase() === "TRUE",
      cat: String(v[7] || "").trim() === "업무" ? "업무" : "개인",
    };
  }).filter((t) => t.text);
}

async function todayEvents(env, access, key) {
  const list = await gfetch(env, access, "https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader");
  const cals = (list.items || []).filter((c) => c.selected && !c.hidden);
  const p = new URLSearchParams({
    timeMin: kstDate(key).toISOString(), timeMax: kstDate(addDaysKey(key, 1)).toISOString(),
    singleEvents: "true", orderBy: "startTime", maxResults: "50",
  });
  const per = await Promise.all(cals.map((c) =>
    gfetch(env, access, `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(c.id)}/events?` + p)
      .then((r) => r.items || []).catch(() => [])));
  return per.flat().filter((e) => e.status !== "cancelled").map((e) => {
    const allDay = !!e.start.date;
    return { title: e.summary || "(제목 없음)", allDay, start: allDay ? "" : kst(new Date(e.start.dateTime)).hm, loc: e.location || "",
      sort: allDay ? "00:00" : kst(new Date(e.start.dateTime)).hm, startDay: allDay ? e.start.date : kst(new Date(e.start.dateTime)).key };
  }).sort((a, b) => (a.allDay === b.allDay ? a.sort.localeCompare(b.sort) : a.allDay ? -1 : 1));
}

async function mailCount(env, access, q) {
  const r = await gfetch(env, access, "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=50&q=" + encodeURIComponent(q));
  const n = (r && r.messages ? r.messages.length : 0);
  return r && r.nextPageToken ? `${n}+` : String(n);
}

// ---------- 1) 아침 브리핑 ----------
export async function buildBrief(env, access) {
  const now = kst();
  const place = await env.DASH.get("cfg:weather", "json");
  const [events, todos, people, archive, weather] = await Promise.all([
    todayEvents(env, access, now.key).catch(() => null),
    readTodos(env, access).catch(() => null),
    mailCount(env, access, MAIL_QUERY.people).catch(() => "?"),
    mailCount(env, access, MAIL_QUERY.archive).catch(() => "?"),
    place ? getWeather(place).catch(() => null) : null,
  ]);
  const L = [`☀️ <b>${dayLabel(now.key)}</b> 데스크 브리핑`, ""];
  const wl = weatherLines(weather);
  if (wl.length) L.push(...wl, "");

  if (!events) L.push("📅 일정을 불러오지 못했습니다.");
  else if (!events.length) L.push("📅 오늘 일정 없음");
  else {
    L.push(`📅 <b>오늘 일정 ${events.length}개</b>`);
    for (const e of events) L.push(`  ${e.allDay ? "종일" : e.startDay < now.key ? "계속" : e.start}  ${esc(e.title)}${e.loc ? ` <i>(${esc(e.loc)})</i>` : ""}`);
  }
  L.push("");

  if (!todos) L.push("📝 할 일을 불러오지 못했습니다.");
  else {
    const open = todos.filter((t) => !t.done);
    const over = open.filter((t) => t.due && t.due < now.key);
    const today = open.filter((t) => t.due === now.key).sort((a, b) => (a.time || "24:00").localeCompare(b.time || "24:00"));
    const work = open.filter((t) => t.cat === "업무").length;
    L.push(`📝 <b>할 일</b> 업무 ${work} · 개인 ${open.length - work}`);
    for (const t of today) L.push(`  ⏰ 오늘${t.time ? " " + timeKo(t.time) : ""}까지 · ${esc(t.text)}`);
    for (const t of over) {
      const days = Math.round((kstDate(now.key) - kstDate(t.due)) / 86400000);
      L.push(`  ❗ ${days}일 지남 · ${esc(t.text)}`);
    }
    if (!today.length && !over.length) L.push("  오늘 마감인 할 일은 없습니다.");
  }
  L.push("");
  L.push(`✉️ <b>새 메일</b> 사람 ${people} · 기록관리 ${archive}`);
  return L.join("\n");
}

// ---------- 정해진 시간마다 (5분 간격) ----------
export async function scheduled(env, getAccess) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  const chat = await env.DASH.get("tg:chat");
  if (!chat) return;
  const cfg = await getCfg(env);
  const now = kst();
  let access = null;
  const acc = async () => (access ||= await getAccess(env));

  // 아침 브리핑: 정한 시각부터 3시간 안에 한 번
  if (cfg.briefOn && now.hm >= cfg.brief && now.hm < addHm(cfg.brief, 180) && !(await env.DASH.get("tg:briefed:" + now.key))) {
    const a = await acc();
    if (a) {
      const r = await send(env, chat, await buildBrief(env, a));
      if (r.ok) await env.DASH.put("tg:briefed:" + now.key, "1", { expirationTtl: 3 * 86400 });
    }
  }

  // 마감 알림: 시간이 정해진 할 일을 마감 lead분 전부터 마감 시각까지 사이에 한 번
  if (cfg.alertOn) {
    const a = await acc();
    if (!a) return;
    const todos = await readTodos(env, a).catch(() => []);
    const nowMs = Date.now();
    for (const t of todos) {
      if (t.done || !t.due || !t.time) continue;
      const dueMs = kstDate(t.due, t.time).getTime();
      if (dueMs < nowMs || dueMs - nowMs > cfg.lead * 60_000) continue;
      const k = `tg:noti:${t.id || t.text}:${t.due}T${t.time}`;
      if (await env.DASH.get(k)) continue;
      const left = Math.max(1, Math.round((dueMs - nowMs) / 60_000));
      const r = await send(env, chat, `⏰ <b>${left}분 뒤 마감</b> (${timeKo(t.time)})\n${esc(t.text)}  <i>· ${t.cat}</i>`);
      if (r.ok) await env.DASH.put(k, "1", { expirationTtl: 3 * 86400 });
    }
  }
}
function addHm(hm, min) {
  const [h, m] = hm.split(":").map(Number);
  const t = Math.min(h * 60 + m + min, 24 * 60 - 1);
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
}

// ---------- 3) 텔레그램에서 넣기 ----------
async function addTodo(env, access, p) {
  const id = await sheetId(env, access);
  if (!id) throw new Error("할 일 시트를 찾지 못했습니다. 대시보드를 한 번 열어 주세요.");
  const tid = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const due = p.date ? p.date + (p.start ? " " + p.start : "") : "";
  await gfetch(env, access, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${rng("A:H")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST", body: JSON.stringify({ values: [[tid, p.title, due, "", kst().key, "", "", p.cat]] }),
  });
  return tid;
}
async function removeTodo(env, access, tid) {
  const id = await sheetId(env, access);
  const r = await gfetch(env, access, `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${rng("A2:A")}`);
  const i = (r.values || []).findIndex((v) => v[0] === tid);
  if (i < 0) return false;
  const meta = await gfetch(env, access, `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=sheets.properties`);
  const tab = (meta.sheets || []).find((s) => s.properties.title === TAB);
  await gfetch(env, access, `https://sheets.googleapis.com/v4/spreadsheets/${id}:batchUpdate`, {
    method: "POST", body: JSON.stringify({ requests: [{ deleteDimension: { range: { sheetId: tab.properties.sheetId, dimension: "ROWS", startIndex: i + 1, endIndex: i + 2 } } }] }),
  });
  return true;
}
async function addEvent(env, access, p) {
  const body = { summary: p.title };
  if (!p.start) {
    body.start = { date: p.date };
    body.end = { date: addDaysKey(p.date, 1) };
  } else {
    let end = p.end;
    let endDay = p.date;
    if (!end) {
      const [h, m] = p.start.split(":").map(Number);
      const t = h * 60 + m + 60;
      if (t >= 1440) endDay = addDaysKey(p.date, 1);
      end = `${pad(Math.floor(t / 60) % 24)}:${pad(t % 60)}`;
    }
    body.start = { dateTime: `${p.date}T${p.start}:00+09:00`, timeZone: "Asia/Seoul" };
    body.end = { dateTime: `${endDay}T${end}:00+09:00`, timeZone: "Asia/Seoul" };
  }
  const ev = await gfetch(env, access, "https://www.googleapis.com/calendar/v3/calendars/primary/events", { method: "POST", body: JSON.stringify(body) });
  return ev.id;
}

const HELP = [
  "<b>데스크 봇 사용법</b>",
  "",
  "📝 <b>할 일 넣기</b> — 그냥 적으면 할 일이 됩니다.",
  "  보고서 정리 금요일 오후 3시",
  "  #개인 연말정산 서류 12/26",
  "",
  "📅 <b>일정 넣기</b> — 맨 앞에 '일정'",
  "  일정 기록관리 회의 내일 2시~3시반",
  "  일정 휴가 1/4",
  "",
  "날짜: 오늘·내일·모레·금요일·다음 주 수요일·12/26·12월 26일",
  "시간: 오후 3시·3시 반·14:30·2시~4시 (오전/오후 없이 1~7시는 오후)",
  "구분: 기본은 업무, '#개인'을 붙이면 개인",
  "",
  "/brief 지금 브리핑 받기",
  "/todos 남은 할 일 보기",
  "/time 07:30 아침 브리핑 시각 바꾸기 (/time off 끄기)",
  "/alert 30 마감 몇 분 전에 알릴지 (/alert off 끄기)",
].join("\n");

export async function webhook(request, env, getAccess) {
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) return new Response("no", { status: 403 });
  const u = await request.json().catch(() => ({}));
  const owner = await env.DASH.get("tg:chat");

  // '되돌리기' 버튼
  if (u.callback_query) {
    const q = u.callback_query;
    const chat = String(q.message && q.message.chat && q.message.chat.id);
    if (chat !== owner) return ok();
    const [kind, id] = String(q.data || "").split(":");
    const a = await getAccess(env);
    let done = false;
    try {
      if (a && kind === "ut") done = await removeTodo(env, a, id);
      if (a && kind === "ue") { await gfetch(env, a, `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(id)}`, { method: "DELETE" }); done = true; }
    } catch {}
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: done ? "되돌렸습니다." : "되돌리지 못했습니다." });
    if (done) await tg(env, "editMessageText", { chat_id: chat, message_id: q.message.message_id, text: "↩️ 되돌렸습니다: " + (q.message.text || "").split("\n")[0], parse_mode: "HTML" });
    return ok();
  }

  const msg = u.message;
  if (!msg || !msg.text || msg.chat.type !== "private") return ok();
  const chat = String(msg.chat.id);
  const text = msg.text.trim();

  // 연결: 대시보드에서 받은 /start 코드
  const st = text.match(/^\/start(?:\s+(\S+))?/);
  if (st && st[1] && (await env.DASH.get("tg:link:" + st[1]))) {
    await env.DASH.delete("tg:link:" + st[1]);
    await env.DASH.put("tg:chat", chat);
    await send(env, chat, "✅ 데스크와 연결되었습니다.\n\n" + HELP);
    return ok();
  }
  if (chat !== owner) {
    await send(env, chat, "이 봇은 데스크 주인만 쓸 수 있습니다. 데스크 화면의 '텔레그램' 버튼으로 연결해 주세요.");
    return ok();
  }

  const a = await getAccess(env);
  if (!a) { await send(env, chat, "구글 로그인이 만료되었습니다. 데스크에서 다시 로그인해 주세요."); return ok(); }

  try {
    if (/^\/(start|help|도움)/.test(text)) return (await send(env, chat, HELP)), ok();
    if (/^\/brief/.test(text)) return (await send(env, chat, await buildBrief(env, a))), ok();
    if (/^\/todos/.test(text)) return (await send(env, chat, await todoList(env, a))), ok();
    const tm = text.match(/^\/time(?:\s+(\S+))?/);
    if (tm) {
      const cfg = await getCfg(env);
      const v = (tm[1] || "").replace(/^(\d):/, "0$1:");
      if (/^off$/i.test(v)) cfg.briefOn = false;
      else if (/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) { cfg.brief = v; cfg.briefOn = true; }
      else return (await send(env, chat, `지금 아침 브리핑: ${cfg.briefOn ? timeKo(cfg.brief) : "꺼짐"}\n바꾸려면 예) /time 07:30  · 끄려면 /time off`)), ok();
      await env.DASH.put("tg:cfg", JSON.stringify(cfg));
      return (await send(env, chat, cfg.briefOn ? `☀️ 매일 ${timeKo(cfg.brief)}에 브리핑을 보냅니다.` : "아침 브리핑을 껐습니다.")), ok();
    }
    const al = text.match(/^\/alert(?:\s+(\S+))?/);
    if (al) {
      const cfg = await getCfg(env);
      if (/^off$/i.test(al[1] || "")) cfg.alertOn = false;
      else if (/^\d{1,3}$/.test(al[1] || "") && +al[1] >= 5 && +al[1] <= 720) { cfg.lead = +al[1]; cfg.alertOn = true; }
      else return (await send(env, chat, `지금 마감 알림: ${cfg.alertOn ? `${cfg.lead}분 전` : "꺼짐"}\n바꾸려면 예) /alert 30 (5~720분) · 끄려면 /alert off`)), ok();
      await env.DASH.put("tg:cfg", JSON.stringify(cfg));
      return (await send(env, chat, cfg.alertOn ? `⏰ 마감 ${cfg.lead}분 전에 알려 드립니다. (시간을 정한 할 일만)` : "마감 알림을 껐습니다.")), ok();
    }
    if (text.startsWith("/")) return (await send(env, chat, "모르는 명령입니다.\n\n" + HELP)), ok();

    const p = parseLine(text, kst().key);
    if (!p.title) return (await send(env, chat, "무엇을 넣을지 알 수 없습니다. 예) 보고서 정리 금요일 오후 3시")), ok();
    if (p.kind === "event") {
      if (!p.date) p.date = kst().key;
      const id = await addEvent(env, a, p);
      const when = `${dayLabel(p.date)} ${p.start ? timeKo(p.start) + (p.end ? " ~ " + timeKo(p.end) : "") : "종일"}`;
      await send(env, chat, `📅 일정을 넣었습니다\n<b>${esc(p.title)}</b>\n${when}`, undoBtn("ue:" + id));
    } else {
      const id = await addTodo(env, a, p);
      const when = p.date ? `${dayLabel(p.date)}${p.start ? " " + timeKo(p.start) : ""}까지` : "마감 없음";
      await send(env, chat, `📝 할 일을 넣었습니다 <i>· ${p.cat}</i>\n<b>${esc(p.title)}</b>\n${when}`, undoBtn("ut:" + id));
    }
  } catch (e) {
    await send(env, chat, "처리하지 못했습니다: " + esc(e.message || "오류"));
  }
  return ok();
}
const ok = () => new Response("ok");
const undoBtn = (data) => ({ reply_markup: { inline_keyboard: [[{ text: "되돌리기", callback_data: data }]] } });

async function todoList(env, access) {
  const now = kst();
  const open = (await readTodos(env, access)).filter((t) => !t.done)
    .sort((a, b) => ((a.due || "9999") + (a.time || "24:00")).localeCompare((b.due || "9999") + (b.time || "24:00")));
  if (!open.length) return "남은 할 일이 없습니다. 🎉";
  const L = [`📝 <b>남은 할 일 ${open.length}개</b>`];
  for (const c of ["업무", "개인"]) {
    const list = open.filter((t) => t.cat === c);
    if (!list.length) continue;
    L.push("", `<b>${c}</b>`);
    for (const t of list) {
      let d = "";
      if (t.due) {
        const diff = Math.round((kstDate(t.due) - kstDate(now.key)) / 86400000);
        d = diff < 0 ? `❗${-diff}일 지남` : diff === 0 ? "오늘" : diff === 1 ? "내일" : `${+t.due.slice(5, 7)}/${+t.due.slice(8)}`;
        if (t.time && diff >= 0) d += " " + timeKo(t.time);
        d = ` <i>(${d})</i>`;
      }
      L.push(`• ${esc(t.text)}${d}`);
    }
  }
  return L.join("\n");
}

// ---------- 대시보드에서 부르는 것 (세션 확인은 worker.js에서) ----------
export async function apiLink(request, env) {
  const body = await request.json().catch(() => ({}));
  if (body.sheetId && /^[A-Za-z0-9_-]{20,}$/.test(body.sheetId)) await env.DASH.put("tg:sheet", body.sheetId);
  if (!env.TELEGRAM_BOT_TOKEN) return { ready: false };
  // 웹후크·명령 목록 등록 (여러 번 해도 같음)
  const hook = new URL(request.url).origin + "/tg/webhook";
  await tg(env, "setWebhook", { url: hook, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"] });
  await tg(env, "setMyCommands", { commands: [
    { command: "brief", description: "지금 브리핑 받기" },
    { command: "todos", description: "남은 할 일 보기" },
    { command: "time", description: "아침 브리핑 시각 (예: /time 07:30)" },
    { command: "alert", description: "마감 알림 몇 분 전 (예: /alert 30)" },
    { command: "help", description: "사용법" },
  ] });
  let bot = await env.DASH.get("tg:botname");
  if (!bot) {
    const me = await tg(env, "getMe");
    bot = me.ok ? me.result.username : "";
    if (bot) await env.DASH.put("tg:botname", bot);
  }
  const linked = !!(await env.DASH.get("tg:chat"));
  let url = "";
  if (body.newCode || !linked) {
    const code = crypto.randomUUID().replace(/-/g, "");
    await env.DASH.put("tg:link:" + code, "1", { expirationTtl: 900 });
    url = `https://t.me/${bot}?start=${code}`;
  }
  return { ready: true, bot, linked, url, cfg: await getCfg(env) };
}
export async function apiAction(request, env, getAccess) {
  const body = await request.json().catch(() => ({}));
  const chat = await env.DASH.get("tg:chat");
  if (body.action === "unlink") { await env.DASH.delete("tg:chat"); return { ok: true }; }
  if (body.action === "cfg") {
    const cfg = await getCfg(env);
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(body.brief || "")) cfg.brief = body.brief;
    if (Number.isInteger(body.lead) && body.lead >= 5 && body.lead <= 720) cfg.lead = body.lead;
    if (typeof body.briefOn === "boolean") cfg.briefOn = body.briefOn;
    if (typeof body.alertOn === "boolean") cfg.alertOn = body.alertOn;
    await env.DASH.put("tg:cfg", JSON.stringify(cfg));
    return { ok: true, cfg };
  }
  if (body.action === "test") {
    if (!chat) return { ok: false, error: "연결된 텔레그램이 없습니다." };
    const a = await getAccess(env);
    if (!a) return { ok: false, error: "구글 로그인이 필요합니다." };
    const r = await send(env, chat, await buildBrief(env, a));
    return { ok: !!r.ok };
  }
  return { ok: false };
}
