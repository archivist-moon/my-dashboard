// 텔레그램으로 받은 한 줄을 할 일 / 일정으로 읽는다.
// 예) "보고서 정리 금요일 오후 3시"            → 할 일, 마감 이번 주 금요일 15:00
//     "일정 국가기록원 회의 내일 2시~3시반"     → 일정, 내일 14:00~15:30
//     "할 일 #개인 연말정산 서류 12/26"         → 개인 할 일, 마감 12/26
// 시각에 오전/오후가 없고 1~7시면 오후로 본다 (예: "3시 회의" → 15:00).
// 날짜·시간은 모두 한국 시간 기준. today는 "YYYY-MM-DD" (한국 날짜).

const WD = { 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
const pad = (n) => String(n).padStart(2, "0");

export function addDaysKey(key, n) {
  const [y, m, d] = key.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
function weekdayOf(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function validDate(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export function parseLine(input, today) {
  let s = " " + String(input || "").replace(/\s+/g, " ").trim() + " ";
  const out = { kind: "todo", cat: "업무", title: "", date: "", start: "", end: "" };

  // 1) 종류: 맨 앞 "일정" / "할 일"
  let m = s.match(/^ (일정|약속|회의일정)\s*[:：]?\s*/);
  if (m) { out.kind = "event"; s = " " + s.slice(m[0].length); }
  else {
    m = s.match(/^ (할\s?일|todo)\s*[:：]?\s*/i);
    if (m) s = " " + s.slice(m[0].length);
  }

  // 2) 구분: #개인 / #업무 / 맨 앞 "개인" "업무"
  m = s.match(/\s#?(개인|업무)(?=\s)/);
  if (m && (m[0].includes("#") || s.indexOf(m[0]) === 0)) {
    out.cat = m[1];
    s = s.replace(m[0], " ");
  }

  const take = (re, fn) => {
    const r = s.match(re);
    if (!r) return false;
    if (fn(r) === false) return false;
    s = s.replace(r[0], " ");
    return true;
  };

  // 3) 날짜
  let date = "";
  take(/\s(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:일)?(?=\s|까지|에|부터)/, (r) => {
    if (!validDate(+r[1], +r[2], +r[3])) return false;
    date = `${r[1]}-${pad(r[2])}-${pad(r[3])}`;
  }) ||
  take(/\s(\d{1,2})\s?월\s?(\d{1,2})\s?일(?=\s|까지|에|부터)/, (r) => { date = monthDay(+r[1], +r[2], today); if (!date) return false; }) ||
  take(/\s(\d{1,2})[/.](\d{1,2})(?=\s|까지|에|부터)/, (r) => { date = monthDay(+r[1], +r[2], today); if (!date) return false; }) ||
  take(/\s(오늘|금일)(?=\s|까지|에|부터|은|은요)/, () => { date = today; }) ||
  take(/\s(내일|명일)(?=\s|까지|에|부터|은)/, () => { date = addDaysKey(today, 1); }) ||
  take(/\s(모레)(?=\s|까지|에|부터|은)/, () => { date = addDaysKey(today, 2); }) ||
  take(/\s(글피)(?=\s|까지|에|부터|은)/, () => { date = addDaysKey(today, 3); }) ||
  take(/\s(?:(이번\s?주|다음\s?주|담주|다다음\s?주)\s?)?([일월화수목금토])요일?(?=\s|까지|에|부터|날)/, (r) => {
    const want = WD[r[2]];
    const now = weekdayOf(today);
    // 월요일 시작 기준 주
    const monOffset = (now + 6) % 7;            // 오늘이 이번 주 월요일에서 며칠째
    const wantOffset = (want + 6) % 7;
    const which = (r[1] || "").replace(/\s/g, "");
    if (which === "다음주" || which === "담주") date = addDaysKey(today, 7 - monOffset + wantOffset);
    else if (which === "다다음주") date = addDaysKey(today, 14 - monOffset + wantOffset);
    else if (which === "이번주") date = addDaysKey(today, wantOffset - monOffset);
    else date = addDaysKey(today, (want - now + 7) % 7); // 다가오는 그 요일 (오늘 포함)
  }) ||
  take(/\s(\d{1,2})\s?일(?=\s|까지|에|부터)/, (r) => {
    const d = +r[1];
    const [y, mo] = today.split("-").map(Number);
    let k = validDate(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : "";
    if (!k || k < today) { const ny = mo === 12 ? y + 1 : y, nm = mo === 12 ? 1 : mo + 1; k = validDate(ny, nm, d) ? `${ny}-${pad(nm)}-${pad(d)}` : ""; }
    if (!k) return false;
    date = k;
  });

  // 4) 시간 (범위 "2시~3시반", "14:00-15:30" 먼저)
  const T = String.raw`(?:(오전|오후|아침|낮|저녁|밤|새벽)\s?)?(?:(\d{1,2}):(\d{2})|(\d{1,2})\s?시(?:\s?(반|(\d{1,2})\s?분))?|(정오|자정))`;
  const toTime = (mer, hh, mm, h2, half, m2, word) => {
    let h, mi;
    if (word === "정오") { h = 12; mi = 0; }
    else if (word === "자정") { h = 0; mi = 0; }
    else if (hh != null) { h = +hh; mi = +mm; }
    else { h = +h2; mi = half === "반" ? 30 : m2 ? +m2 : 0; }
    if (h > 24 || mi > 59) return null;
    if (mer === "오후" || mer === "저녁" || mer === "밤") { if (h < 12) h += 12; }
    else if (mer === "낮") { if (h < 7) h += 12; }
    else if (mer === "오전" || mer === "아침" || mer === "새벽") { if (h === 12) h = 0; }
    else if (hh == null && !word && h >= 1 && h <= 7) h += 12; // "3시" → 오후 3시
    if (h === 24) h = 0;
    return `${pad(h)}:${pad(mi)}`;
  };
  const rangeRe = new RegExp(String.raw`\s${T}\s?(?:~|-|부터)\s?${T}(?:까지)?(?=\s|에)`);
  let r = s.match(rangeRe);
  if (r) {
    const a = toTime(r[1], r[2], r[3], r[4], r[5], r[6], r[7]);
    // 끝 시각에 오전/오후가 없으면 시작과 같은 쪽으로 봄 ("오후 2시~3시")
    let b = toTime(r[8] || r[1], r[9], r[10], r[11], r[12], r[13], r[14]);
    if (a && b) {
      if (b <= a) { const [bh, bm] = b.split(":").map(Number); if (bh < 12) b = `${pad(bh + 12)}:${pad(bm)}`; }
      out.start = a; out.end = b;
      s = s.replace(r[0], " ");
    }
  }
  if (!out.start) {
    r = s.match(new RegExp(String.raw`\s${T}(?=\s|까지|에|부터)`));
    if (r) {
      const a = toTime(r[1], r[2], r[3], r[4], r[5], r[6], r[7]);
      if (a) { out.start = a; s = s.replace(r[0], " "); }
    }
  }

  // 5) 남은 글이 제목. 날짜·시간 뒤에 붙어 남은 조사 정리
  let title = s.replace(/\s(까지|에|부터|은|날)(?=\s)/g, " ").replace(/\s+/g, " ").trim();
  title = title.replace(/^(까지|에)\s+/, "").replace(/\s+(까지|에)$/, "").trim();
  out.title = title;

  if (!date && out.start) date = today;
  out.date = date;
  return out;
}

function monthDay(mo, d, today) {
  const y = +today.slice(0, 4);
  if (!validDate(y, mo, d)) return "";
  let k = `${y}-${pad(mo)}-${pad(d)}`;
  // 이미 60일 넘게 지난 날짜면 내년으로 ("1/5"를 12월에 적으면 내년 1월 5일)
  if (k < addDaysKey(today, -60)) k = `${y + 1}-${pad(mo)}-${pad(d)}`;
  return k;
}
