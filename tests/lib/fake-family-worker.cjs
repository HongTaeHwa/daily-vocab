// 가짜 가족 Worker — tests/family.cjs · daily.cjs · parent.cjs · parent-sets.cjs 공용. Playwright 라우트로 worker/worker.js 의 FamilyStore 역할을 흉내 낸다.
// 라우트: /join /settings/<id> /records/<id> /sync /sets/<id> /daily/<id> /grade /recognize /define /push/(key|subscribe|unsubscribe|test), 보호자 /family /family/<id> /family/<id>/records /family/children
//        /family/<id>/(plan|code|name) /family/<id>/sets(/<setId>) /family/<id>/exam. 질문(/tutor 의 FamilyStore /question)은 seedChild 뒤 child.questions 에 직접 넣는다.
//
// const fake = await createFakeWorker(page, { server, familyCode, parentCode, setSync, daily, recordsPageSize, pagedDetail, detailPageSize, newWords, push, exam });
//   setSync (기본 true)       /sets/<id>·/family/<id>/sets 를 처리한다. false 면 옛 Worker처럼 404 not_found 이고 아이에게 세트 저장소가 없다(요약은 /sync 의 세트 목록).
//   daily (기본 true)         /daily/<id> 조회·생성(복습 최대 3 + newWords). false 면 언제나 409 plan_disabled.
//   recordsPageSize (기본 500) /records 한 페이지 최대 개수(페이지 넘김을 시험하려면 작게).
//   pagedDetail (기본 true)   /family/<id> 가 ?days(기본 30)·limit(기본 200)로 기록을 줄이고 recordCount·more 를 붙이며 /family/<id>/records?before&limit 를 처리한다.
//                             false 면 옛 Worker(2026-10-19 이전)처럼 상세가 전체 기록을 주고(recordCount·more 없음) /family/<id>/records 는 404 not_found.
//   detailPageSize (기본 500)  /family/<id>/records 한 페이지 최대 개수(‘더 보기’ 페이지 넘김을 시험하려면 작게).
//   push (기본 true)          알림 경로: GET /push/key → {publicKey}, POST /push/subscribe·unsubscribe·test(아이 role 은 가족·보호자 코드, 보호자 role 은 보호자 코드만).
//                             false 면 VAPID 키가 없는 Worker 처럼 /push/… 가 503 push_unconfigured.
//   exam (기본 true)          보호자가 보내는 종합 시험: POST·DELETE /family/<id>/exam(보호자 코드), /settings·/join·상세의 exam, /sync 의 exam 으로 완료 표시.
//                             아이 항목의 exam 에 직접 넣어도 된다(child.exam). false 면 옛 Worker 처럼 경로가 404 not_found 이고 응답에 exam 이 없다.
//   목록(GET /family)의 기록은 Worker와 같이 최근 14일(20개 미만이면 최신 20개)이다.
// → { requests, children, codes, gone, dailies, pushSubs, paths(path, method?), seedChild(id, name, code), liveSets(child), planOf(child), setMode("ok"|"abort"|"notfound") }
//   pushSubs: Map("child:<childId>:<deviceId>" | "parent:<deviceId>" → 구독 요청 본문)
//   requests: [{method, path, search, passcode, body}], children: Map(id → 아이), codes: Map(아이 코드 → id), gone: 지운 아이 id(그 id 의 /sync 는 404 unknown_child).
"use strict";
const DEFAULT_NEW_WORDS = ["glimpse", "verdict", "linger", "thrive", "plead", "subtle", "wither", "forge", "ample", "dwell", "exert", "notion"];

async function createFakeWorker(page, { server, familyCode, parentCode, setSync = true, daily = true, recordsPageSize = 500, pagedDetail = true, detailPageSize = 500, newWords = DEFAULT_NEW_WORDS, push = true, exam = true } = {}) {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, DELETE, OPTIONS" };
  const reply = (route, status, body) => route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(body) });
  const notFound = (route) => reply(route, 404, { error: "not_found", message: "지원하지 않는 요청입니다." });
  const requests = [];
  const children = new Map(); // 가짜 가족 기록함(Worker의 FamilyStore 역할)
  const codes = new Map(); // 아이 코드 → childId
  const gone = new Set(); // 보호자가 지운 아이 id(Worker의 gone:<id> 묘비): 그 id의 /sync 는 404 unknown_child
  const dailies = new Map(); // childId:date → 오늘의 단어
  const pushSubs = new Map(); // 알림 구독
  let nextCode = 777777, nextSetId = 1, nextExamId = 1, mode = "ok";
  const now = () => new Date().toISOString();
  const localDate = () => {
    const d = new Date();
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
  };
  const planOf = (c) => ({ enabled: false, level: "중2 상위권", dailyCount: 10, hour: 16, timeLimitSec: 0, setsLocked: false, remindHour: null, ...(c.plan || {}) });
  // 아이 기기가 받아 가는 보호자 설정(Worker deviceSettingsOf 와 같은 항목)
  const deviceSettings = (c) => {
    const p = planOf(c);
    return { timeLimitSec: p.timeLimitSec, setsLocked: p.setsLocked, dailyEnabled: p.enabled === true, dailyHour: p.hour, remindHour: Number.isInteger(p.remindHour) ? p.remindHour : null };
  };
  const examField = (c) => (exam ? { exam: c.exam || null } : {});
  // 종합 시험 만들기(Worker makeExam 과 같은 규칙, 무작위 대신 세트 순서): 기록 전체의 틀린 횟수, 같은 영어 단어는 한 번만
  const makeExam = (c, { setIds = null, count, pick = "missed" }) => {
    const misses = new Map();
    for (const r of c.records.values())
      for (const m of r.missed || []) {
        const k = m.en.toLowerCase();
        const cur = misses.get(k) || { n: 0, last: "" };
        cur.n++;
        if (r.completedAt > cur.last) cur.last = r.completedAt;
        misses.set(k, cur);
      }
    const seen = new Set();
    const groups = liveSets(c)
      .filter((st) => !setIds || setIds.includes(st.id))
      .map((st) => st.words.filter((w) => !seen.has(w.en.toLowerCase()) && seen.add(w.en.toLowerCase())).map((w) => ({ setId: st.id, ...w, missed: misses.get(w.en.toLowerCase())?.n || 0 })))
      .filter((g) => g.length);
    if (!groups.length) return null;
    const all = groups.flat();
    let words;
    if (pick === "even") {
      const queues = groups.map((g) => g.slice());
      words = [];
      for (let i = 0; words.length < count && queues.some((q) => q.length); i++) {
        const q = queues[i % queues.length];
        if (q.length) words.push(q.shift());
      }
    } else if (pick === "missed") {
      const last = (w) => misses.get(w.en.toLowerCase())?.last || "";
      words = [...all.filter((w) => w.missed > 0).sort((a, b) => b.missed - a.missed || last(b).localeCompare(last(a))), ...all.filter((w) => !w.missed)].slice(0, count);
    } else words = all.slice(0, count);
    const d = new Date();
    return { id: "exam-" + nextExamId++, name: `종합 시험 ${d.getMonth() + 1}/${d.getDate()}`, pick, setCount: groups.length, missedWords: words.filter((w) => w.missed > 0).length, createdAt: now(), words };
  };
  const seedChild = (id, name, code) => {
    children.set(id, { id, name, joinCode: code, devices: {}, sets: [], ...(setSync ? { setStore: new Map() } : {}), records: new Map(), questions: [], lastTestAt: null, createdBy: "parent" });
    codes.set(code, id);
    return children.get(id);
  };
  const liveSets = (c) => [...c.setStore.values()].filter((s) => !s.deletedAt);
  const setSummary = (c) => liveSets(c).map((s) => ({ id: s.id, name: s.name, count: s.words.length, updatedAt: s.updatedAt })).sort((a, b) => a.name.localeCompare(b.name, "ko"));
  const touchDevice = (c, device) => {
    if (device && device.id) c.devices[device.id] = { label: device.label || "기기", joinedAt: c.devices[device.id]?.joinedAt || now(), lastSeenAt: now(), ...(device.app || c.devices[device.id]?.app ? { app: device.app || c.devices[device.id].app } : {}) };
  };
  const todayOf = (c, date) => {
    const d = dailies.get(c.id + ":" + date);
    return { date, exists: Boolean(d), count: d ? d.words.length : 0, completed: d?.completed || null };
  };
  const newestFirst = (c) => [...c.records.values()].sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  // 목록의 아이별 기록: 최근 14일, 그보다 적으면 최신 20개(Worker summary 와 같은 규칙)
  const listRecords = (c) => {
    const all = newestFirst(c);
    const since = new Date(Date.now() - 14 * 86400000).toISOString();
    const recent = all.filter((r) => r.completedAt >= since);
    return recent.length >= 20 ? recent : all.slice(0, 20);
  };
  // 연속 학습(Worker 의 streakDays·streakLastDay): 시험을 본 날이 가장 최근 날까지 며칠 이어졌는지(중단 기록 포함). 가짜는 이 컴퓨터의 날짜로 센다(Worker 는 한국 날짜).
  // child.streak 가 null 이면 옛 Worker(값 없음), 객체면 그 값을 그대로 준다.
  const dayOf = (d) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
  const streakOf = (c) => {
    if (c.streak === null) return {};
    if (c.streak) return { ...c.streak };
    const days = new Set([...c.records.values()].map((r) => dayOf(new Date(r.completedAt))));
    const last = [...days].sort().pop();
    if (!last) return { streakDays: 0, streakLastDay: null };
    const d = new Date(last + "T12:00:00");
    let n = 0;
    while (days.has(dayOf(d))) {
      n++;
      d.setDate(d.getDate() - 1);
    }
    return { streakDays: n, streakLastDay: last };
  };
  const summaryOf = (c) => ({
    id: c.id, name: c.name, joinCode: c.joinCode, devices: c.devices, sets: c.setStore ? setSummary(c) : c.sets, anchor: c.anchor, updatedAt: c.updatedAt, lastTestAt: c.lastTestAt,
    questionCount: (c.questions || []).length, lastQuestionAt: (c.questions || [])[0]?.askedAt || null,
    plan: planOf(c), today: todayOf(c, localDate()),
    recordCount: c.records.size,
    ...streakOf(c),
    records: listRecords(c),
  });
  const makeDaily = (c, date) => {
    const plan = planOf(c);
    const latest = [...c.records.values()].sort((a, b) => b.completedAt.localeCompare(a.completedAt));
    const review = [];
    for (const r of latest) for (const m of r.missed || []) if (review.length < 3 && !review.some((x) => x.en === m.en)) review.push({ en: m.en, ko: m.ko, kind: "review" });
    // 찾아본 단어(테스트가 child.lookups = [{en, ko}] 로 심는다): 최대 3개를 그대로 내고, 첫 새 단어에 from(비슷해서 나온 단어 표시)
    const looked = (c.lookups || []).slice(0, 3).map((w) => ({ en: w.en, ko: w.ko, kind: "lookup" }));
    const fresh = newWords.filter((w) => !review.some((r) => r.en === w)).slice(0, plan.dailyCount - review.length - looked.length).map((w, i) => ({ en: w, ko: w + "의 뜻", kind: "new", ...(looked.length && i === 0 ? { from: looked[0].en } : {}) }));
    const words = [...review, ...looked, ...fresh].map((w, i) => ({ id: i + 1, en: w.en, ko: w.ko, ipa: "ˈ" + w.en, aliases: [w.ko, w.en + "뜻"], kind: w.kind, ...(w.from ? { from: w.from } : {}) }));
    const made = { childId: c.id, date, level: plan.level, model: "claude-sonnet-5-5", createdAt: now(), words, note: "" };
    dailies.set(c.id + ":" + date, made);
    return made;
  };

  await page.route(server + "/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const url = new URL(req.url());
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    const passcode = req.headers()["x-app-passcode"];
    requests.push({ method: req.method(), path: url.pathname, search: url.search, passcode, body });
    if (mode === "abort") return route.abort("connectionrefused");
    if (mode === "notfound") return notFound(route);
    const familyOk = [familyCode, parentCode].includes(passcode);
    const unauthorized = () => reply(route, 401, { error: "unauthorized", message: "접속 코드가 맞지 않습니다." });
    const unknownChild = () => reply(route, 404, { error: "unknown_child", message: "그 아이의 기록이 없습니다." });
    if (url.pathname === "/join" && req.method() === "POST") {
      if (!familyOk) return unauthorized();
      const code = String(body.code || "").replace(/\D/g, "");
      const c = children.get(codes.get(code));
      if (!c || c.joinCode !== code) return reply(route, 404, { error: "unknown_code", message: "그 아이 코드를 찾을 수 없어요." });
      touchDevice(c, body.device);
      return reply(route, 200, { ok: true, childId: c.id, name: c.name, ...deviceSettings(c), ...examField(c) });
    }
    const sm = /^\/settings\/([A-Za-z0-9-]+)$/.exec(url.pathname);
    if (sm && req.method() === "GET") {
      if (!familyOk) return unauthorized();
      const c = children.get(sm[1]);
      if (!c) return unknownChild();
      return reply(route, 200, { childId: c.id, name: c.name, ...deviceSettings(c), ...examField(c) });
    }
    const rm = /^\/records\/([A-Za-z0-9-]+)$/.exec(url.pathname);
    if (rm && req.method() === "GET") {
      if (!familyOk) return unauthorized();
      const c = children.get(rm[1]);
      if (!c) return unknownChild();
      const since = url.searchParams.get("since") || "";
      const pageSize = Math.min(Number(url.searchParams.get("limit")) || 500, recordsPageSize);
      const all = [...c.records.values()].filter((r) => r.completedAt >= since).sort((a, b) => a.completedAt.localeCompare(b.completedAt));
      return reply(route, 200, { records: all.slice(0, pageSize), more: all.length > pageSize, serverTime: now() });
    }
    if (url.pathname === "/sync" && req.method() === "POST") {
      if (!familyOk) return unauthorized();
      if (gone.has(body.child.id)) return reply(route, 404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 보호자 폰에서 아이를 다시 만들어 주세요." });
      const c = children.get(body.child.id) || { id: body.child.id, name: body.child.name, devices: {}, sets: [], records: new Map(), lastTestAt: null };
      if (!c.name) c.name = body.child.name;
      if (body.sets) c.sets = body.sets;
      if (body.anchor) {
        if (body.anchor.words.length) c.anchor = body.anchor;
        else delete c.anchor; // 빈 앵커 = 수준 기준 삭제(Worker와 같은 규칙)
      }
      touchDevice(c, body.device);
      c.updatedAt = now();
      for (const r of body.records) {
        c.records.set(r.id, r);
        if (!c.lastTestAt || r.completedAt > c.lastTestAt) c.lastTestAt = r.completedAt;
        const d = r.daily && !r.partial ? dailies.get(c.id + ":" + r.daily) : null;
        if (d && !(d.remadeAt && r.completedAt < d.remadeAt)) d.completed = { recordId: r.id, correct: r.correct, total: r.total, completedAt: r.completedAt };
        // 종합 시험: 그 시험 id 의 완료 기록 중 가장 먼저 끝낸 것
        if (exam && c.exam && r.exam === c.exam.id && !r.partial && (!c.exam.completed || r.completedAt < c.exam.completed.completedAt))
          c.exam = { ...c.exam, completed: { recordId: r.id, correct: r.correct, total: r.total, completedAt: r.completedAt } };
      }
      children.set(c.id, c);
      return reply(route, 200, { ok: true, stored: body.records.length, trimmed: 0, syncedAt: c.updatedAt });
    }
    const setsM = /^\/sets\/([A-Za-z0-9-]+)$/.exec(url.pathname);
    if (setsM && req.method() === "POST") {
      if (!setSync) return notFound(route); // 옛 Worker
      if (!familyOk) return unauthorized();
      const c = children.get(setsM[1]);
      if (!c) return unknownChild();
      touchDevice(c, body.device);
      for (const d of body.deleted || []) {
        const cur = c.setStore.get(d.id);
        if (cur && cur.updatedAt >= d.deletedAt) continue;
        c.setStore.set(d.id, { id: d.id, name: cur?.name || "", words: [], updatedAt: d.deletedAt, deletedAt: d.deletedAt });
      }
      for (const s of body.sets || []) {
        const cur = c.setStore.get(s.id);
        if (cur && cur.updatedAt >= s.updatedAt) continue;
        c.setStore.set(s.id, { ...s });
      }
      const known = new Map((body.known || []).map((k) => [k.id, k.updatedAt]));
      const pull = liveSets(c).filter((s) => !known.has(s.id) || known.get(s.id) < s.updatedAt);
      const removed = [...c.setStore.values()].filter((s) => s.deletedAt && known.has(s.id)).map((s) => s.id);
      c.updatedAt = now();
      return reply(route, 200, { ok: true, sets: pull, deleted: removed, summary: setSummary(c), syncedAt: c.updatedAt });
    }
    const dm = /^\/daily\/([A-Za-z0-9-]+)$/.exec(url.pathname);
    if (!daily && url.pathname.startsWith("/daily/")) return reply(route, 409, { error: "plan_disabled", message: "보호자가 아직 오늘의 단어를 켜지 않았어요." });
    if (dm) {
      if (!familyOk) return unauthorized();
      const c = children.get(dm[1]);
      if (!c) return unknownChild();
      const date = (req.method() === "GET" ? url.searchParams.get("date") : body?.date) || localDate();
      const existing = dailies.get(c.id + ":" + date);
      // 보호자의 ‘오늘 것 다시 만들기’: 새 단어(re…)로 바꾸고 remadeAt 을 붙인다(완료 표시는 사라진다)
      if (existing && req.method() === "POST" && body?.remake === true && passcode === parentCode && planOf(c).enabled) {
        const made = makeDaily(c, date);
        made.words = made.words.map((w) => (w.kind === "new" ? { ...w, en: "re" + w.en } : w));
        made.remadeAt = made.createdAt;
        return reply(route, 200, made);
      }
      if (existing) return reply(route, 200, existing);
      if (!planOf(c).enabled) return reply(route, 409, { error: "plan_disabled", message: "보호자가 아직 오늘의 단어를 켜지 않았어요." });
      if (req.method() === "GET") return reply(route, 404, { error: "no_daily", message: "오늘의 단어가 아직 없어요." });
      return reply(route, 200, makeDaily(c, date));
    }
    const pushM = /^\/push\/(key|subscribe|unsubscribe|test)$/.exec(url.pathname);
    if (pushM && req.method() === (pushM[1] === "key" ? "GET" : "POST")) {
      // 알림(Web Push): 키·구독·해지·테스트. 보호자 role 은 보호자 코드만(Worker 와 같은 코드 역할)
      if (!familyOk) return unauthorized();
      if (!push) return reply(route, 503, { error: "push_unconfigured", message: "알림 서버가 아직 준비되지 않았어요. 보호자가 Worker에 알림 키(VAPID)를 등록하면 켤 수 있어요." });
      if (pushM[1] === "key") return reply(route, 200, { publicKey: "BFakeVapidPublicKeyForTests" });
      if (body?.role === "parent" && passcode !== parentCode) return reply(route, 401, { error: "unauthorized", message: "보호자 코드가 맞지 않습니다." });
      if (!["child", "parent"].includes(body?.role) || !body?.device?.id) return reply(route, 400, { error: "bad_request", message: "role·device.id 가 필요합니다." });
      if (body.role === "child" && !children.has(body.childId)) return unknownChild();
      const key = body.role === "parent" ? "parent:" + body.device.id : "child:" + body.childId + ":" + body.device.id;
      if (pushM[1] === "subscribe") {
        if (!/^https:\/\//.test(body.subscription?.endpoint || "") || !body.subscription?.keys?.p256dh || !body.subscription?.keys?.auth) return reply(route, 400, { error: "bad_request", message: "알림 주소·키가 올바르지 않습니다." });
        pushSubs.set(key, body);
        return reply(route, 200, { ok: true });
      }
      if (pushM[1] === "unsubscribe") {
        pushSubs.delete(key);
        return reply(route, 200, { ok: true });
      }
      if (!pushSubs.has(key)) return reply(route, 404, { error: "no_subscription", message: "서버에 이 기기의 알림 등록이 없어요. 알림을 껐다가 다시 켜 주세요." });
      return reply(route, 200, { ok: true, status: 201 });
    }
    if (url.pathname === "/recognize" && req.method() === "POST") {
      // 사진 인식 가짜 응답(보호자 앱 편집기가 보호자 코드로 부르는지 확인용): 사진마다 apple 한 단어
      if (!familyOk) return unauthorized();
      return reply(route, 200, { words: [{ number: 1, en: "apple", ko: "사과", ipa: "ˈæpl", aliases: ["사과"], generated: false }], note: "", model: "claude-opus-5-5", usage: {} });
    }
    if (url.pathname === "/define" && req.method() === "POST") {
      if (!familyOk) return unauthorized();
      return reply(route, 200, { words: (body.words || []).map((en) => ({ en, ko: en + "의 뜻", ipa: "ˈ" + en, aliases: [en + "의 뜻"] })), note: "", model: "claude-sonnet-5-5", usage: {} });
    }
    if (url.pathname === "/grade" && req.method() === "POST") {
      // AI 2차 채점 가짜 응답: ‘비슷한뜻’만 같은 뜻으로 인정한다(시험 중 허용 답안 학습 → 시험 뒤 세트 동기화 확인용)
      if (!familyOk) return unauthorized();
      const accept = body.answer === "비슷한뜻";
      return reply(route, 200, { accept, reason: accept ? "같은 뜻으로 인정" : "다른 뜻이에요", model: "claude-haiku-5-5", usage: {} });
    }
    // ---- 보호자 코드 경로 ----
    const cm = /^\/family\/children$/.test(url.pathname) && req.method() === "POST";
    const am = /^\/family\/([A-Za-z0-9-]+)\/(plan|code|name)$/.exec(url.pathname);
    const m = /^\/family(?:\/([A-Za-z0-9-]+))?$/.exec(url.pathname);
    const csm = setSync ? /^\/family\/([A-Za-z0-9-]+)\/sets(?:\/([A-Za-z0-9_-]+))?$/.exec(url.pathname) : null;
    const pm = pagedDetail && req.method() === "GET" ? /^\/family\/([A-Za-z0-9-]+)\/records$/.exec(url.pathname) : null;
    const em = exam && ["POST", "DELETE"].includes(req.method()) ? /^\/family\/([A-Za-z0-9-]+)\/exam$/.exec(url.pathname) : null;
    if (!cm && !am && !m && !csm && !pm && !em) return notFound(route);
    if (passcode !== parentCode) return reply(route, 401, { error: "unauthorized", message: "보호자 코드가 맞지 않습니다." });
    if (pm) {
      // ‘더 보기’: before 보다 먼저 끝난(미포함) 기록을 최신순으로
      const c = children.get(pm[1]);
      if (!c) return unknownChild();
      const before = url.searchParams.get("before");
      if (before && !Number.isFinite(Date.parse(before))) return reply(route, 400, { error: "bad_request", message: "before는 ISO 시각이어야 합니다." });
      const limit = Math.min(Number(url.searchParams.get("limit")) || 100, detailPageSize);
      const all = newestFirst(c).filter((r) => !before || r.completedAt < new Date(before).toISOString());
      return reply(route, 200, { records: all.slice(0, limit), more: all.length > limit, serverTime: now() });
    }
    if (em) {
      const c = children.get(em[1]);
      if (!c) return unknownChild();
      if (req.method() === "DELETE") {
        delete c.exam;
        return reply(route, 200, { ok: true });
      }
      if (!Number.isInteger(body?.count) || body.count < 5 || body.count > 100) return reply(route, 400, { error: "bad_request", message: "문제 수(count)는 5~100개여야 합니다." });
      const made = makeExam(c, body);
      if (!made) return reply(route, 400, { error: "no_words", message: "고른 세트에 단어가 없어요. 세트를 먼저 보내거나 다른 세트를 골라 주세요." });
      c.exam = made;
      return reply(route, 200, { ok: true, exam: made });
    }
    if (csm) {
      const c = children.get(csm[1]);
      if (!c) return unknownChild();
      if (!csm[2] && req.method() === "GET") return reply(route, 200, { sets: setSummary(c) });
      if (!csm[2] && req.method() === "POST") {
        const set = body.set || {};
        if (!set.name || !Array.isArray(set.words) || !set.words.length) return reply(route, 400, { error: "bad_request", message: "세트 단어가 없습니다." });
        const stored = { id: set.id || "pset-" + nextSetId++, name: String(set.name).trim(), words: set.words, updatedAt: now() };
        c.setStore.set(stored.id, stored);
        return reply(route, 200, { ok: true, set: { id: stored.id, name: stored.name, count: stored.words.length, updatedAt: stored.updatedAt }, summary: setSummary(c) });
      }
      const cur = c.setStore.get(csm[2]);
      if (!cur || cur.deletedAt) return reply(route, 404, { error: "unknown_set", message: "그 세트가 없어요." });
      if (req.method() === "GET") return reply(route, 200, { set: cur });
      const t = now();
      c.setStore.set(cur.id, { ...cur, words: [], updatedAt: t, deletedAt: t });
      return reply(route, 200, { ok: true, summary: setSummary(c) });
    }
    if (cm) {
      const code = String(nextCode++);
      const c = seedChild("child-" + code, String(body.name || "").trim(), code);
      return reply(route, 200, { ok: true, child: { ...summaryOf(c), records: undefined, today: undefined } });
    }
    if (am) {
      const c = children.get(am[1]);
      if (!c) return unknownChild();
      if (am[2] === "plan") {
        c.plan = { ...planOf(c), ...body, updatedAt: now() };
        return reply(route, 200, { ok: true, child: { ...summaryOf(c), records: undefined } });
      }
      if (am[2] === "code") {
        codes.delete(c.joinCode);
        c.joinCode = String(nextCode++);
        codes.set(c.joinCode, c.id);
      } else c.name = String(body.name || "").trim();
      return reply(route, 200, { ok: true, child: { ...summaryOf(c), records: undefined, today: undefined } });
    }
    if (!m[1]) return reply(route, 200, { children: [...children.values()].map(summaryOf), serverTime: now() });
    const c = children.get(m[1]);
    if (!c) return unknownChild();
    if (req.method() === "DELETE") {
      children.delete(m[1]);
      codes.delete(c.joinCode);
      gone.add(m[1]);
      return reply(route, 200, { ok: true, deleted: c.records.size });
    }
    const s = summaryOf(c);
    const d = dailies.get(c.id + ":" + localDate());
    const all = newestFirst(c);
    let window = {};
    if (pagedDetail) {
      // 새 Worker: 최근 days일 안에서 최신 limit개 + 전체 수 + 더 있음
      const since = new Date(Date.now() - Number(url.searchParams.get("days") || 30) * 86400000).toISOString();
      const records = all.filter((r) => r.completedAt >= since).slice(0, Number(url.searchParams.get("limit") || 200));
      window = { records, recordCount: all.length, more: all.length > records.length };
    } else window = { records: all }; // 옛 Worker: 인자를 무시하고 전체
    return reply(route, 200, {
      child: { ...s, records: undefined, today: undefined },
      ...window,
      today: { date: localDate(), exists: Boolean(d), words: d?.words || [], note: "", completed: d?.completed || null },
      questions: c.questions || [],
      ...examField(c),
      ...(c.levelAnchor ? { levelAnchor: c.levelAnchor } : {}), // 아이 항목에 직접 넣으면 준다(없으면 2026-12-15 전 Worker 처럼 생략)
    });
  });

  return {
    requests,
    children,
    codes,
    gone,
    dailies,
    pushSubs,
    paths: (path, method) => requests.filter((r) => r.path === path && (!method || r.method === method)),
    seedChild,
    liveSets,
    planOf,
    setMode: (next) => {
      mode = next;
    },
  };
}

module.exports = { createFakeWorker };
