// 날씨 (오픈메테오, 가입·인증키 없음). 좌표만 보내고 다른 정보는 보내지 않는다.
// 대시보드와 텔레그램 브리핑이 같은 요약을 쓴다.

export const CITIES = [
  ["서울", 37.566, 126.978], ["부산", 35.180, 129.075], ["대구", 35.871, 128.602], ["인천", 37.456, 126.705],
  ["광주", 35.160, 126.851], ["대전", 36.351, 127.385], ["울산", 35.539, 129.311], ["세종", 36.480, 127.289],
  ["수원", 37.263, 127.029], ["성남", 37.420, 127.127], ["고양", 37.658, 126.832], ["용인", 37.241, 127.178],
  ["부천", 37.503, 126.766], ["안양", 37.394, 126.957], ["의정부", 37.738, 127.034], ["남양주", 37.636, 127.216],
  ["화성", 37.200, 126.831], ["평택", 36.992, 127.113], ["춘천", 37.881, 127.730], ["원주", 37.342, 127.920],
  ["강릉", 37.752, 128.876], ["청주", 36.642, 127.489], ["천안", 36.815, 127.114], ["공주", 36.447, 127.119],
  ["전주", 35.824, 127.148], ["군산", 35.968, 126.737], ["목포", 34.812, 126.392], ["여수", 34.760, 127.662],
  ["순천", 34.951, 127.487], ["포항", 36.019, 129.343], ["경주", 35.856, 129.225], ["안동", 36.568, 128.730],
  ["구미", 36.120, 128.344], ["창원", 35.228, 128.681], ["진주", 35.180, 128.108], ["김해", 35.229, 128.889],
  ["제주", 33.499, 126.531], ["서귀포", 33.254, 126.560],
];

// WMO 날씨 코드 → [이름, 그림]
function sky(code) {
  if (code === 0) return ["맑음", "☀️"];
  if (code === 1) return ["대체로 맑음", "🌤️"];
  if (code === 2) return ["구름 조금", "⛅"];
  if (code === 3) return ["흐림", "☁️"];
  if (code === 45 || code === 48) return ["안개", "🌫️"];
  if (code >= 51 && code <= 57) return ["이슬비", "🌦️"];
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return ["비", "🌧️"];
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return ["눈", "🌨️"];
  if (code >= 95) return ["뇌우", "⛈️"];
  return ["", "🌡️"];
}
const isSnow = (c) => (c >= 71 && c <= 77) || c === 85 || c === 86;
const isWet = (c) => (c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95 || isSnow(c);
const hourKo = (h) => (h === 0 ? "자정" : h === 12 ? "낮 12시" : `${h < 12 ? "오전" : "오후"} ${h % 12}시`);

// 미세먼지 등급 (환경부 기준)
function pmGrade(pm10, pm25) {
  const g10 = pm10 == null ? 0 : pm10 <= 30 ? 0 : pm10 <= 80 ? 1 : pm10 <= 150 ? 2 : 3;
  const g25 = pm25 == null ? 0 : pm25 <= 15 ? 0 : pm25 <= 35 ? 1 : pm25 <= 75 ? 2 : 3;
  return Math.max(g10, g25);
}
const PM_NAME = ["좋음", "보통", "나쁨", "매우 나쁨"];

export async function getWeather(place) {
  const q = `latitude=${place.lat}&longitude=${place.lon}&timezone=Asia%2FSeoul&forecast_days=1`;
  const opt = { cf: { cacheTtl: 600, cacheEverything: true } };
  const [w, a] = await Promise.all([
    fetch(`https://api.open-meteo.com/v1/forecast?${q}&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&hourly=precipitation_probability,weather_code`, opt).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?${q}&hourly=pm10,pm2_5`, opt).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  if (!w || !w.current) return null;

  const nowHour = +String(w.current.time).slice(11, 13);
  const [name, icon] = sky(w.current.weather_code);
  // 지금부터 오늘 밤까지 비·눈 확률 50% 넘는 시간대
  const wet = [];
  (w.hourly.time || []).forEach((t, i) => {
    const h = +t.slice(11, 13);
    const p = w.hourly.precipitation_probability[i];
    if (h >= nowHour && p >= 50 && isWet(w.hourly.weather_code[i])) wet.push({ h, p, snow: isSnow(w.hourly.weather_code[i]) });
  });
  let rain = null;
  if (wet.length) {
    rain = {
      from: wet[0].h, to: wet[wet.length - 1].h + 1, max: Math.max(...wet.map((x) => x.p)),
      snow: wet.filter((x) => x.snow).length > wet.length / 2,
    };
    rain.fromText = hourKo(rain.from);
    rain.text = `${hourKo(rain.from)}~${hourKo(rain.to % 24)} ${rain.snow ? "눈" : "비"} 예보 (최대 ${rain.max}%)`;
  }
  let dust = null;
  if (a && a.hourly) {
    const idx = (a.hourly.time || []).map((t, i) => [+t.slice(11, 13), i]).filter(([h]) => h >= Math.max(7, nowHour) && (h <= 21 || nowHour > 21)).map(([, i]) => i);
    const max = (arr) => { const v = idx.map((i) => arr[i]).filter((x) => x != null); return v.length ? Math.round(Math.max(...v)) : null; };
    const pm10 = max(a.hourly.pm10 || []), pm25 = max(a.hourly.pm2_5 || []);
    if (pm10 != null || pm25 != null) dust = { pm10, pm25, grade: pmGrade(pm10, pm25), name: PM_NAME[pmGrade(pm10, pm25)] };
  }
  return {
    place: place.name,
    now: Math.round(w.current.temperature_2m),
    sky: name, icon,
    min: Math.round(w.daily.temperature_2m_min[0]),
    max: Math.round(w.daily.temperature_2m_max[0]),
    pop: w.daily.precipitation_probability_max[0],
    rain, dust,
  };
}

// 텔레그램 브리핑용 몇 줄
export function weatherLines(x) {
  if (!x) return [];
  const L = [`${x.icon} <b>${x.place} 날씨</b> ${x.sky} · 지금 ${x.now}° · 최저 ${x.min}° / 최고 ${x.max}°`];
  if (x.rain) L.push(`  ${x.rain.snow ? "🌨️" : "☔"} ${x.rain.text} — 우산 챙기세요`);
  if (x.dust && x.dust.grade >= 2) L.push(`  😷 미세먼지 ${x.dust.name} (PM10 ${x.dust.pm10} · PM2.5 ${x.dust.pm25}) — 마스크 챙기세요`);
  return L;
}
