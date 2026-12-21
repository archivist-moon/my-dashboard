// 개인 대시보드 보조 서버 (Cloudflare Worker)
// 하는 일: 구글 로그인을 한 번 받아 두고(refresh token 보관),
//          대시보드가 요청할 때마다 짧게 쓰는 접근 토큰을 새로 발급해 준다.
// 대시보드 화면의 메일·일정은 이 서버를 거치지 않는다. 브라우저가 구글에서 직접 받는다.
// 텔레그램 봇(telegram.js)을 연결하면, 이 서버가 브리핑·마감 알림을 위해 일정·할 일·메일 개수를 읽고
// 텔레그램에서 받은 할 일·일정을 구글 시트·캘린더에 넣는다. 메일 제목·내용은 보내지 않는다.
//
// 필요한 설정 (wrangler.toml / 비밀값):
//   GOOGLE_CLIENT_ID      구글 OAuth 클라이언트 ID
//   GOOGLE_CLIENT_SECRET  구글 OAuth 클라이언트 보안 비밀 (wrangler secret put 으로만 등록)
//   ALLOWED_EMAIL         로그인을 허용할 구글 계정 1개
//   APP_URL               대시보드 주소 (예: https://아이디.github.io/저장소/)
//   KV 바인딩 DASH
//   (텔레그램) TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET — wrangler secret put 으로만 등록

import * as Telegram from "./telegram.js";
import { getWeather, CITIES } from "./weather.js";

const SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/drive.file",
].join(" ");

const SESSION_TTL = 60 * 60 * 24 * 90; // 기기별 로그인 유지 90일

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const appOrigin = new URL(env.APP_URL).origin;

    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }), appOrigin);

    try {
      switch (url.pathname) {
        case "/auth/start":
          return authStart(url, env);
        case "/auth/callback":
          return await authCallback(url, env);
        case "/auth/exchange":
          return cors(await authExchange(request, env), appOrigin);
        case "/api/token":
          return cors(await apiToken(request, env), appOrigin);
        case "/auth/logout":
          return cors(await authLogout(request, env), appOrigin);
        case "/api/tg/link":
          if (request.method !== "POST" || !(await checkSession(request, env))) return cors(json({ error: "no_session" }, 401), appOrigin);
          return cors(json(await Telegram.apiLink(request, env)), appOrigin);
        case "/api/tg/action":
          if (request.method !== "POST" || !(await checkSession(request, env))) return cors(json({ error: "no_session" }, 401), appOrigin);
          return cors(json(await Telegram.apiAction(request, env, getAccess)), appOrigin);
        case "/api/weather":
          if (request.method !== "POST" || !(await checkSession(request, env))) return cors(json({ error: "no_session" }, 401), appOrigin);
          return cors(json(await apiWeather(request, env)), appOrigin);
        case "/tg/webhook":
          if (request.method !== "POST" || !env.TELEGRAM_BOT_TOKEN) return new Response("no", { status: 404 });
          return await Telegram.webhook(request, env, getAccess);
        default:
          return new Response("개인 대시보드 보조 서버", { status: 200 });
      }
    } catch (e) {
      // 텔레그램은 실패 응답을 받으면 같은 메시지를 계속 다시 보내므로 200으로 끝냄
      if (url.pathname === "/tg/webhook") return new Response("ok");
      return cors(json({ error: "server_error" }, 500), appOrigin);
    }
  },
  // 5분마다: 아침 브리핑 · 마감 알림
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Telegram.scheduled(env, getAccess).catch(() => {}));
  },
};

// 1) 구글 로그인 화면으로 보내기
async function authStart(url, env) {
  const state = randomId();
  await env.DASH.put("state:" + state, "1", { expirationTtl: 600 });
  const p = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: url.origin + "/auth/callback",
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    login_hint: env.ALLOWED_EMAIL,
    state,
  });
  return Response.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + p, 302);
}

// 2) 구글에서 돌아오면 토큰을 받아 보관하고, 대시보드로 일회용 코드를 넘김
async function authCallback(url, env) {
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !code || !(await env.DASH.get("state:" + state))) {
    return html("로그인 요청이 만료되었거나 올바르지 않습니다. 대시보드에서 다시 로그인해 주세요.", 400);
  }
  await env.DASH.delete("state:" + state);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: url.origin + "/auth/callback",
      grant_type: "authorization_code",
    }),
  });
  const tok = await res.json();
  if (!res.ok) return html("구글 토큰 발급에 실패했습니다: " + (tok.error || res.status), 400);

  // id_token은 구글 토큰 주소에서 TLS로 직접 받은 것이므로 내용만 읽어 계정을 확인한다.
  const claims = decodeJwt(tok.id_token);
  const email = (claims.email || "").toLowerCase();
  if (!claims.email_verified || email !== env.ALLOWED_EMAIL.toLowerCase()) {
    return html("허용되지 않은 계정입니다: " + escapeHtml(email), 403);
  }

  if (tok.refresh_token) await env.DASH.put("refresh_token", tok.refresh_token);
  else if (!(await env.DASH.get("refresh_token"))) {
    return html("구글이 장기 토큰을 주지 않았습니다. 구글 계정 설정에서 이 앱의 권한을 지운 뒤 다시 로그인해 주세요.", 400);
  }
  await cacheAccess(env, tok.access_token, tok.expires_in, tok.scope);

  const once = randomId();
  await env.DASH.put("once:" + once, "1", { expirationTtl: 120 });
  return Response.redirect(env.APP_URL + "#code=" + once, 302);
}

// 3) 대시보드가 일회용 코드를 기기별 세션으로 바꿔 감
async function authExchange(request, env) {
  if (request.method !== "POST") return json({ error: "method" }, 405);
  const { code } = await request.json().catch(() => ({}));
  if (!code || !(await env.DASH.get("once:" + code))) return json({ error: "invalid_code" }, 401);
  await env.DASH.delete("once:" + code);
  const session = randomId();
  await env.DASH.put("session:" + session, String(Date.now()), { expirationTtl: SESSION_TTL });
  return json({ session });
}

// 4) 세션이 맞으면 짧게 쓰는 접근 토큰을 돌려줌 (필요하면 새로 발급)
async function apiToken(request, env) {
  if (request.method !== "POST") return json({ error: "method" }, 405);
  if (!(await checkSession(request, env))) return json({ error: "no_session" }, 401);

  const a = await getAccess(env, true);
  if (!a) return json({ error: "reauth" }, 401);
  return json({ access_token: a.token, expires_at: a.exp, scope: a.scope || "" });
}

// 보관한 접근 토큰을 돌려주고, 곧 만료되면 refresh token으로 새로 받음.
// full=false면 토큰 문자열만, true면 {token, exp, scope}. 실패하면 null.
async function getAccess(env, full = false) {
  const cached = await env.DASH.get("access", "json");
  if (cached && cached.scope && cached.exp > Date.now() + 120_000) return full ? cached : cached.token;

  const refresh = await env.DASH.get("refresh_token");
  if (!refresh) return null;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: "refresh_token",
    }),
  });
  const tok = await res.json();
  if (!res.ok) {
    if (tok.error === "invalid_grant") await env.DASH.delete("refresh_token");
    return null;
  }
  const exp = await cacheAccess(env, tok.access_token, tok.expires_in, tok.scope);
  return full ? { token: tok.access_token, exp, scope: tok.scope || "" } : tok.access_token;
}

// 날씨 지역 정하기 · 오늘 날씨 받기 (모든 기기와 텔레그램 브리핑이 같은 지역을 씀)
async function apiWeather(request, env) {
  const body = await request.json().catch(() => ({}));
  const s = body.set;
  if (s === null) await env.DASH.delete("cfg:weather");
  else if (s && typeof s === "object") {
    const city = CITIES.find((c) => c[0] === s.name);
    const lat = city ? city[1] : Number(s.lat), lon = city ? city[2] : Number(s.lon);
    if (!(lat > 32 && lat < 39.5 && lon > 124 && lon < 132)) return { error: "대한민국 안의 위치만 정할 수 있습니다." };
    const name = String(s.name || "").slice(0, 20) || "지금 위치";
    await env.DASH.put("cfg:weather", JSON.stringify({ name, lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100 }));
  }
  const place = await env.DASH.get("cfg:weather", "json");
  if (!place) return { place: null, cities: CITIES.map((c) => c[0]) };
  const weather = await getWeather(place).catch(() => null);
  return { place, weather, cities: CITIES.map((c) => c[0]) };
}

async function authLogout(request, env) {
  const id = bearer(request);
  if (id) await env.DASH.delete("session:" + id);
  return json({ ok: true });
}

// ---- 도우미 ----
async function checkSession(request, env) {
  const id = bearer(request);
  return id && /^[A-Za-z0-9_-]{20,}$/.test(id) && (await env.DASH.get("session:" + id));
}
function bearer(request) {
  const h = request.headers.get("Authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : null;
}
async function cacheAccess(env, token, expiresIn, scope) {
  const exp = Date.now() + (expiresIn || 3600) * 1000;
  await env.DASH.put("access", JSON.stringify({ token, exp, scope: scope || "" }), { expirationTtl: Math.max(60, (expiresIn || 3600) - 60) });
  return exp;
}
function randomId() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decodeJwt(t) {
  try {
    const p = t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(p + "===".slice((p.length + 3) % 4));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
  } catch {
    return {};
  }
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
function html(msg, status) {
  return new Response(`<!doctype html><meta charset="utf-8"><title>개인 대시보드</title><p style="font-family:sans-serif;padding:2em">${escapeHtml(msg)}</p>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function cors(res, origin) {
  const r = new Response(res.body, res);
  r.headers.set("Access-Control-Allow-Origin", origin);
  r.headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  r.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  r.headers.set("Access-Control-Max-Age", "86400");
  r.headers.set("Vary", "Origin");
  return r;
}
