// AI 사진 인식(Cloudflare Worker 프록시) 앱 흐름: 보호자 설정 저장 → 연결 확인 → 사진 2장 인식 → 초안 병합 →
// 저장 → 시험, 그리고 오류 안내·취소·설정 삭제. Worker 주소는 라우트로 가로채 가짜 응답을 준다.
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({
    viewport: { width: 800, height: 1100 },
    serviceWorkers: "block",
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const assert = (v, m) => {
    if (!v) throw Error(m);
  };
  const SERVER = "https://ai.test";
  const PASSCODE = "family-1234";
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "POST, OPTIONS",
  };
  const requests = [];
  let mode = "ok";
  let lookupMode = "new"; // "v1" = 변화형 풀이(of)를 모르는 Worker(변화형·참고 단어는 줌), "old" = 변화형·참고 단어도 없는 옛 Worker 의 /lookup 응답
  const reply = (route, status, body) =>
    route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(SERVER + "/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const url = new URL(req.url());
    const body = JSON.parse(req.postData() || "{}");
    requests.push({ path: url.pathname, headers: req.headers(), body });
    if (mode === "abort") return route.abort("connectionrefused");
    if (mode === "auth") return reply(route, 401, { error: "unauthorized", message: "접속 코드가 맞지 않습니다." });
    if (mode === "busy") return reply(route, 503, { error: "upstream", message: "AI 서버가 혼잡합니다. 잠시 후 다시 시도해 주세요." });
    if (mode === "notfound") return reply(route, 404, { error: "not_found", message: "지원하지 않는 요청입니다." });
    if (mode === "slow") await new Promise((r) => setTimeout(r, 1500));
    if (url.pathname === "/ping") return reply(route, 200, { ok: true, model: "claude-opus-5-6" });
    if (url.pathname === "/tutor") {
      // 문제 물어보기 가짜 응답
      return reply(route, 200, {
        kind: body.kind, problem: "1번 3) 요지 고르기", summary: "아기 마사지가 체중 증가를 돕는다는 글이에요.", translation: body.kind === "translate" ? "첫 줄 해석\n둘째 줄 해석" : "",
        steps: ["질문이 무엇을 묻는지 봐요.", "글 전체의 중심 생각을 찾아요.", "너무 좁거나 넓은 선택지를 지워요."], grammar: ["주어가 3인칭 단수이면 동사에 -s"],
        answer: "③ — 접촉이 아기 성장에 도움이 된다는 글이에요", checked: body.kind === "check" ? "✓한 ①은 지나친 일반화예요. 정답은 ③" : "",
        words: [{ en: "gauge", ko: "측정하다" }, { en: "absorption", ko: "흡수" }], note: "", model: "claude-sonnet-5-5", usage: { input: 1, output: 1 },
      });
    }
    if (url.pathname === "/lookup") {
      // 단어 찾기 가짜 응답: weight·heavy·go·run 을 안다. recieve 는 철자 제안. lookupMode "old" = 변화형·참고 단어를 모르는 옛 Worker(similar 글자 목록만).
      // 변화형(heavier·went)은 기본형(of)과 함께 오면 그 꼴 자체를 풀이하고, of 가 없거나 of 를 모르는 Worker("v1"·"old")면 진짜 사전처럼 기본형의 결과를 준다.
      const w = String(body.word || "").toLowerCase();
      const dict = {
        weight: { pos: "명사", ko: "무게 · 체중", ipa: "weɪt", aliases: ["무게", "체중"], examples: [{ en: "What is your weight?", ko: "네 몸무게는 얼마니?" }, { en: "The box has a heavy weight.", ko: "그 상자는 무겁다." }], forms: [], refs: [{ kind: "similar", en: "mass", ko: "질량" }, { kind: "family", en: "heavy", ko: "무거운" }, { kind: "family", en: "weigh", ko: "무게가 나가다" }] },
        heavy: { pos: "형용사", ko: "무거운", ipa: "ˈhevi", aliases: ["무거운"], examples: [{ en: "This bag is heavy.", ko: "이 가방은 무겁다." }], forms: [{ kind: "comparative", en: "heavier" }, { kind: "superlative", en: "heaviest" }, { kind: "bogus", en: "x" }], refs: [{ kind: "similar", en: "weighty", ko: "무거운" }, { kind: "opposite", en: "light", ko: "가벼운" }, { kind: "family", en: "weight", ko: "무게" }, { kind: "family", en: "heavy", ko: "자기 자신" }, { kind: "family", en: "drop table;", ko: "x" }] },
        go: { pos: "동사", ko: "가다", ipa: "ɡoʊ", aliases: ["가다"], examples: [{ en: "I go to school.", ko: "나는 학교에 간다." }], forms: [{ kind: "past", en: "went" }, { kind: "pp", en: "gone" }, { kind: "ing", en: "going" }, { kind: "third", en: "goes" }], refs: [{ kind: "opposite", en: "come", ko: "오다" }] },
        run: { pos: "동사", ko: "달리다", ipa: "rʌn", aliases: ["달리다"], examples: [], forms: [{ kind: "past", en: "ran" }], refs: [{ kind: "similar", en: "jog", ko: "조깅하다" }] },
      };
      const formDict = {
        heavier: { base: "heavy", pos: "형용사", ko: "더 무거운", ipa: "ˈheviər", aliases: ["더 무거운"], examples: [{ en: "My bag is heavier than yours.", ko: "내 가방이 네 것보다 더 무겁다." }] },
        went: { base: "go", pos: "동사", ko: "갔다", ipa: "went", aliases: ["갔다"], examples: [] },
      };
      const form = formDict[w];
      if (form && body.of && lookupMode === "new") {
        const { base, ...basic } = form;
        return reply(route, 200, { found: true, en: body.word, suggestion: "", ...basic, similar: [], forms: [], refs: [], note: "", of: body.of, model: "claude-sonnet-5-5", usage: { input: 1, output: 1 } });
      }
      const head = dict[w] ? w : form ? form.base : w;
      const found = dict[head];
      if (found) {
        const { forms, refs, ...basic } = found;
        const similar = refs.filter((r) => r.kind === "similar").map((r) => r.en);
        return reply(route, 200, { found: true, en: head, suggestion: "", ...basic, similar, ...(lookupMode === "old" ? {} : { forms, refs }), note: "", model: "claude-sonnet-5-5", usage: { input: 1, output: 1 } });
      }
      return reply(route, 200, { found: false, en: w, suggestion: w === "recieve" ? "receive" : "", pos: "", ko: "", ipa: "", aliases: [], examples: [], similar: [], ...(lookupMode === "old" ? {} : { forms: [], refs: [] }), note: "", model: "claude-sonnet-5-5", usage: {} });
    }
    if (url.pathname === "/grade") {
      // 2차 채점 가짜 응답: ‘비슷한뜻’만 같은 뜻으로 인정한다
      const accept = body.answer === "비슷한뜻";
      return reply(route, 200, { accept, reason: accept ? "같은 뜻으로 인정" : "다른 뜻이에요", model: "claude-haiku-5-5", usage: { input: 1, output: 1 } });
    }
    if (url.pathname === "/define") {
      // AI 사전 가짜 응답: 아는 단어만 돌려주고 모르는 단어(zzz)는 메모로 알린다. 버튼 잠금 확인이 응답보다 먼저 되도록 잠깐 기다린다.
      await new Promise((r) => setTimeout(r, 300));
      const dict = {
        apple: { ko: "사과", ipa: "ˈæpəl", aliases: ["사과", "애플"] },
        run: { ko: "달리다 · 뛰다", ipa: "rʌn", aliases: ["달리다", "뛰다"] },
        cat: { ko: "고양이", ipa: "kæt", aliases: ["고양이"] },
      };
      const words = (body.words || []).filter((w) => dict[w.toLowerCase()]).map((w) => ({ en: w, ...dict[w.toLowerCase()] }));
      return reply(route, 200, { words, note: "zzz는 영어 단어가 아닙니다.", model: "claude-opus-5-6", usage: { input: 1, output: 1 } });
    }
    const imageCount = requests.filter((r) => r.path === "/recognize").length;
    const words =
      imageCount % 2 === 1
        ? [
            { number: 121, en: "authority", ko: "권위 · 권한", ipa: "əˈθɔːrəti", aliases: ["권위", "권한"] },
            { number: 122, en: "devote", ko: "바치다 · 헌신하다", aliases: ["바치다", "바치", "헌신하다", "헌신"] },
          ]
        : [
            { number: 0, en: "indicate", ko: "나타내다", aliases: ["나타내"], generated: true },
            { number: 122, en: "function", ko: "기능", aliases: [] },
          ];
    return reply(route, 200, { words, note: "", model: "claude-opus-5-6", usage: { input: 1, output: 1 } });
  });
  const url = process.env.APP_URL || "http://127.0.0.1:8000/daily-vocab/";
  await page.goto(url);

  // 이전 버전이 기기에 저장했던 API 키(v1)는 시작 시 제거된다
  await page.evaluate(() => localStorage.setItem("daily_vocab_ai_v1", JSON.stringify({ key: "sk-ant-old" })));
  await page.reload();
  assert((await page.evaluate(() => localStorage.getItem("daily_vocab_ai_v1"))) === null, "legacy api key purged");

  // 설정 없음: 추출 시 보호자 설정 안내
  assert((await page.textContent("#aiState")).includes("설정 필요"), "initial state");
  assert(await page.isDisabled("#testAi"), "test disabled without config");
  await page.click("#createSet");
  assert(await page.isHidden("#ocrEngine").catch(() => true), "no engine selector");
  const shot = await page.screenshot();
  await page.setInputFiles("#photos", { name: "p1.png", mimeType: "image/png", buffer: shot });
  assert((await page.textContent("#extractStatus")).includes("사진을 선택했습니다"), "photo selected feedback");
  await page.click("#extractWords");
  assert((await page.textContent("#extractStatus")).includes("보호자 설정"), "missing config guidance");
  assert(await page.evaluate(() => document.getElementById("aiSettings").open), "settings opened");
  assert(!(await page.isDisabled("#extractWords")), "button stays enabled");

  // 보호자 설정 저장 (주소 끝 슬래시 제거, 코드 입력칸은 비움)
  await page.fill("#aiServer", "not a url");
  await page.fill("#aiPasscode", PASSCODE);
  await page.click("#saveAi");
  assert((await page.textContent("#aiStatus")).includes("주소"), "invalid server rejected");
  await page.fill("#aiServer", SERVER + "/");
  await page.fill("#aiPasscode", "12");
  await page.click("#saveAi");
  assert((await page.textContent("#aiStatus")).includes("접속 코드"), "short passcode rejected");
  await page.fill("#aiPasscode", PASSCODE);
  await page.click("#saveAi");
  assert((await page.textContent("#aiState")).includes("연결 설정됨"), "state after save");
  assert((await page.inputValue("#aiPasscode")) === "", "passcode field cleared");
  assert((await page.inputValue("#aiServer")) === SERVER, "server shown without trailing slash");
  const stored = JSON.parse(await page.evaluate(() => localStorage.getItem("daily_vocab_ai_v2")));
  assert(stored.server === SERVER && stored.passcode === PASSCODE, "config persisted");

  // 연결 확인
  await page.click("#testAi");
  await page.waitForFunction(() => document.getElementById("aiStatus").textContent.includes("연결 성공"));
  assert(requests[0].path === "/ping", "ping path");
  assert(requests[0].headers["x-app-passcode"] === PASSCODE, "passcode header");
  assert(!JSON.stringify(requests[0].headers).includes("x-api-key"), "no api key header from app");

  // 사진 2장 인식 → 초안 병합
  await page.click("#tabHome");
  await page.click("#resumeEditor");
  assert(await page.isVisible("#editor"), "back to editor after settings");
  await page.setInputFiles("#photos", [
    { name: "p1.png", mimeType: "image/png", buffer: shot },
    { name: "p2.png", mimeType: "image/png", buffer: shot },
  ]);
  await page.click("#extractWords");
  assert((await page.textContent("#extractStatus")).includes("사진에서 단어를 가져옵니다"), "immediate feedback");
  assert(await page.isDisabled("#extractWords"), "button locked while running");
  await page.waitForFunction(() => !document.getElementById("extractWords").disabled);
  const draft = await page.inputValue("#wordDraft");
  const expected = [
    "121\tauthority\t권위 · 권한\t권위|권한\təˈθɔːrəti",
    "122\tdevote\t바치다 · 헌신하다\t바치다|바치|헌신하다|헌신",
    "3\tindicate\t나타내다\t나타내",
    "4\tfunction\t기능\t",
  ].join("\n");
  assert(draft === expected, "draft rows: " + JSON.stringify(draft));
  const recog = requests.filter((r) => r.path === "/recognize");
  assert(recog.length === 2, "one request per photo");
  assert(recog[0].body.mediaType === "image/jpeg" && recog[0].body.image.length > 100, "jpeg base64 sent");
  assert(/^[A-Za-z0-9+/]+={0,2}$/.test(recog[0].body.image), "clean base64");
  assert((await page.textContent("#extractStatus")).includes("2/2장 완료"), "completion status");
  assert((await page.textContent("#draftWarnings")).includes("책과 비교"), "review reminder");
  assert((await page.locator("#wordTableBody tr").count()) === 4, "table shows extracted rows");
  // 사진에 뜻이 없어 AI가 채운 단어(generated)는 안내하고 노란 칸으로 표시한다
  assert((await page.textContent("#extractStatus")).includes("뜻 1개는 사진에 없어 AI 사전으로 채웠어요"), "generated meaning announced");
  assert((await page.textContent("#draftWarnings")).includes("노란 칸"), "generated meaning warning");
  const cellClass = (row, key) => page.getAttribute(`#wordTableBody tr:nth-child(${row}) [data-key="${key}"]`, "class");
  assert((await cellClass(3, "ko")).includes("ai-filled"), "generated ko marked");
  assert(!(await cellClass(3, "ipa")).includes("ai-filled"), "empty ipa not marked");
  assert(!(await cellClass(1, "ko")).includes("ai-filled"), "printed meaning not marked");
  await page.fill('#wordTableBody tr:nth-child(3) [data-key="ko"]', "나타내다 · 가리키다");
  assert(!(await cellClass(3, "ko")).includes("ai-filled"), "mark cleared after edit");

  // 저장 → 시험
  await page.fill("#setName", "AI 세트");
  await page.check("#confirmed");
  await page.click("#saveSet");
  assert(
    (await page.evaluate(() => WORDS.find((w) => w.en === "authority")?.ipa)) === "əˈθɔːrəti",
    "ipa saved from fifth column",
  );
  assert((await page.evaluate(() => WORDS.find((w) => w.en === "devote")?.ipa)) === "", "missing ipa stays empty");
  await page.click('[data-mode="en_ko"]');
  await page.click("#start");
  assert((await page.evaluate(() => queue.length)) === 4, "ai set quiz has 4 words");
  // AI 2차 채점: 책의 뜻과 다른 답 → /grade 로 묻고 인정되면 정답 + 허용 답안에 학습, 거절되면 오답
  const judgedEn = await page.evaluate(() => question.w.en);
  await page.fill("#answerInput", "비슷한뜻");
  await page.click("#check");
  await page.waitForFunction(() => document.getElementById("answerFeedback").textContent.includes("AI 판정"));
  const grades = () => requests.filter((r) => r.path === "/grade");
  assert(grades().length === 1 && grades()[0].body.en === judgedEn && grades()[0].body.answer === "비슷한뜻" && Array.isArray(grades()[0].body.aliases) && grades()[0].headers["x-app-passcode"] === PASSCODE, "grade request: " + JSON.stringify(grades().map((g) => g.body)));
  assert((await page.evaluate(() => question.answerPass === true && question.aiPass === true)) && (await page.textContent("#answerFeedback")).includes("✓ 정답!") && (await page.textContent("#answerFeedback")).includes("같은 뜻으로 인정"), "AI-accepted answer counts as correct: " + (await page.textContent("#answerFeedback")));
  assert(await page.evaluate((en) => sets.find((s) => s.name === "AI 세트").words.find((w) => w.en === en).aliases.includes("비슷한뜻"), judgedEn), "accepted answer learned as an alias");
  await page.click("#next");
  await page.fill("#answerInput", "엉뚱한답");
  await page.click("#check");
  await page.waitForFunction(() => document.getElementById("answerFeedback").textContent.includes("AI 판정"));
  assert((await page.evaluate(() => question.answerPass === false && !question.aiPass)) && (await page.textContent("#answerFeedback")).includes("다른 뜻이에요"), "AI-rejected answer stays wrong");
  assert(grades().length === 2, "one grade call per non-matching answer");
  await page.click("#next");
  await page.fill("#answerInput", await page.evaluate(() => question.w.ko.split(" · ")[0]));
  await page.click("#check");
  assert(grades().length === 2 && (await page.evaluate(() => question.answerPass === true)), "exact answer never asks the AI");
  // 품사: 동사의 뜻을 명사형으로 쓰면 AI에게 묻지 않고 오답 + 바른 꼴 안내. 책에 명사만 있는데 ‘…하다’로 쓴 답은 AI가 정한다(걸러낸 허용 답안은 보내지 않는다)
  await page.click("#next");
  await page.evaluate(() => Object.assign(question.w, { ko: "선언하다 · 발표하다", aliases: ["선언하다", "선언"] }));
  await page.fill("#answerInput", "선언");
  await page.click("#check");
  const partText = await page.textContent("#answerFeedback");
  assert(grades().length === 2 && (await page.evaluate(() => question.answerPass === false)) && partText.includes("품사가 달라요") && partText.includes("‘선언하다’처럼 써야 해요"), "noun form of a verb is wrong without asking the AI: " + partText);
  await page.evaluate(() => { Object.assign(question.w, { ko: "기부", aliases: ["기부하다", "기부금"] }); displayQuestion(); });
  await page.fill("#answerInput", "기부하다");
  await page.click("#check");
  await page.waitForFunction(() => document.getElementById("answerFeedback").textContent.includes("AI 판정"));
  assert(grades().length === 3 && grades()[2].body.aliases.join() === "기부금" && (await page.evaluate(() => question.answerPass === false)), "verb form of a noun goes to the AI without the mismatched alias: " + JSON.stringify(grades()[2]?.body));

  // 오류 안내: 접속 코드 오류, 서버 혼잡, 연결 실패 → 취소 → 설정 삭제
  await page.goto(url);
  assert((await page.textContent("#aiState")).includes("연결 설정됨"), "config survives reload");

  // 🔍 단어 찾기: AI 사전 결과 카드 → ‘찾아본 단어’ 세트 자동 저장 → 다시 찾으면 요청 없이 저장된 결과 → 못 찾는 단어는 철자 제안 → 이 단어들로 시험 보기
  await page.click("#tabLookup");
  assert((await page.isVisible("#lookup")) && (await page.textContent("#lookupRecent")).includes("아직 찾아본 단어가 없어요") && (await page.isDisabled("#lookupQuiz")), "lookup view empty state");
  await page.fill("#lookupInput", " Weight ");
  await page.click("#lookupGo");
  await page.waitForFunction(() => !document.getElementById("lookupResult").classList.contains("hidden"));
  const lookupsReq = () => requests.filter((r) => r.path === "/lookup");
  assert(lookupsReq().length === 1 && lookupsReq()[0].body.word === "Weight" && lookupsReq()[0].headers["x-app-passcode"] === PASSCODE, "lookup request: " + JSON.stringify(lookupsReq().map((l) => l.body)));
  assert((await page.textContent("#lookupWord")).includes("weight") && (await page.textContent("#lookupMeaning")) === "무게 · 체중" && (await page.textContent("#lookupIpa")).includes("weɪt") && (await page.$$eval("#lookupExamples li", (l) => l.length)) === 2 && (await page.textContent("#lookupSimilar")).includes("mass"), "lookup card contents");
  // 참고 단어 칩(뜻 포함)과 숨은 상자: weight 는 변화형·반대말이 없다
  const chipTexts = (id) => page.$$eval(`#${id} > *`, (list) => list.map((b) => b.textContent).join("|")); // 칩 하나 = 상자의 자식 하나(변화형 칩은 낱말 + 🔊)
  const same = (actual, expected, message) => assert(JSON.stringify(actual) === JSON.stringify(expected), message + ": " + JSON.stringify(actual));
  same([await chipTexts("lookupSimilar"), await chipTexts("lookupFamily")], ["mass질량", "heavy무거운|weigh무게가 나가다"], "reference chips with glosses");
  assert((await page.isHidden("#lookupFormsBox")) && (await page.isHidden("#lookupOppositeBox")) && (await page.isVisible("#lookupFamilyBox")) && (await page.isVisible("#lookupRefsHelp")) && (await page.isHidden("#lookupBack")), "empty sections hidden, no back button on a typed lookup");
  assert((await page.textContent("#lookupSaved")).includes("찾아본 단어") && (await page.textContent("#lookupSaved")).includes("1번"), "saved to the lookup set: " + (await page.textContent("#lookupSaved")));
  assert(await page.evaluate(() => { const s = sets.find((x) => x.id === "lookup"); return Boolean(s && s.name === "찾아본 단어" && s.words.length === 1 && s.words[0].en === "weight" && s.words[0].aliases.includes("체중") && typeof s.updatedAt === "string"); }), "lookup set created with the word");
  assert((await page.textContent("#lookupCount")) === "1개" && (await page.textContent("#lookupRecent")).includes("weight") && (await page.textContent("#lookupRecent")).includes("1번") && !(await page.isDisabled("#lookupQuiz")), "recent list and quiz button");
  await page.fill("#lookupInput", "weight");
  await page.click("#lookupGo");
  await page.waitForFunction(() => document.getElementById("lookupStatus").textContent.includes("전에 찾아본"));
  assert(lookupsReq().length === 1 && (await page.textContent("#lookupRecent")).includes("2번") && (await page.evaluate(() => sets.find((x) => x.id === "lookup").words.length)) === 1, "cached lookup: no request, count 2, no duplicate word");
  await page.fill("#lookupInput", "recieve");
  await page.click("#lookupGo");
  await page.waitForFunction(() => document.getElementById("lookupStatus").textContent.includes("찾지 못했어요"));
  assert((await page.textContent("#lookupStatus")).includes("receive") && (await page.inputValue("#lookupInput")) === "receive" && (await page.isHidden("#lookupResult")) && (await page.evaluate(() => sets.find((x) => x.id === "lookup").words.length)) === 1, "unknown word: suggestion offered, nothing saved");
  assert(await page.isVisible("#lookupClear"), "clear button shown when the input has text");
  await page.click("#lookupClear");
  assert((await page.inputValue("#lookupInput")) === "" && (await page.isHidden("#lookupClear")) && (await page.evaluate(() => document.activeElement.id)) === "lookupInput" && lookupsReq().length === 2, "clear button empties the input, keeps focus, hides itself");
  await page.fill("#lookupInput", "drop table;");
  await page.click("#lookupGo");
  assert((await page.textContent("#lookupStatus")).includes("영어 단어") && lookupsReq().length === 2, "invalid input rejected without a request");
  await page.click("#lookupQuiz");
  assert((await page.isVisible("#home")) && (await page.textContent("#setSelect option:checked")).startsWith("찾아본 단어"), "quiz button selects the lookup set");
  assert((await page.evaluate(() => JSON.parse(localStorage.getItem("daily_vocab_lookups_v1")).length)) === 1, "lookups persisted on the device");

  // 변화형·참고 단어: 칩을 누르면 그 단어를 찾아 ‘찾아본 단어’ 세트에 넣는다 → ‘← 앞 단어’·뒤로 가기 → 변화형의 🔊는 발음 → 변화형 낱말은 그 꼴의 뜻 화면 → 옛 저장 결과는 한 번 새로 받는다 → 옛 Worker
  await page.evaluate(() => {
    window.__spoken = [];
    Object.defineProperty(window, "speechSynthesis", { value: { speak: (u) => window.__spoken.push(u.text + "/" + u.lang), cancel() {}, getVoices: () => [] }, configurable: true });
  });
  await page.click("#tabLookup");
  await page.locator("#lookupRecent .row-main").first().click(); // 최근 목록의 weight (찾은 횟수는 그대로)
  assert((await page.textContent("#lookupWord")).includes("weight") && lookupsReq().length === 2, "recent row shows the stored word without a request");
  await page.click('#lookupFamily .ref-chip[data-word="heavy"]');
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent.includes("heavy"));
  assert(lookupsReq().length === 3 && lookupsReq()[2].body.word === "heavy", "chip looks the word up: " + JSON.stringify(lookupsReq().map((l) => l.body.word)));
  assert((await page.inputValue("#lookupInput")) === "heavy" && (await page.textContent("#lookupMeaning")) === "무거운" && (await page.textContent("#lookupStatus")).includes("찾았어요"), "card moved to the chip word");
  same(
    [await chipTexts("lookupForms"), await chipTexts("lookupSimilar"), await chipTexts("lookupOpposite"), await chipTexts("lookupFamily")],
    ["비교급heavier🔊|최상급heaviest🔊", "weighty무거운", "light가벼운", "weight무게✓"],
    "forms, similar, opposite, family (own word and non-words dropped, looked-up word marked)",
  );
  assert((await page.textContent("#lookupSaved")).includes("2번으로 넣었어요") && (await page.evaluate(() => sets.find((x) => x.id === "lookup").words.map((w) => w.en).join())) === "weight,heavy", "chip word joins the lookup set (→ quizzes, daily words)");
  assert((await page.isVisible("#lookupBack")) && (await page.textContent("#lookupBack")) === "← weight" && (await page.textContent("#lookupCount")) === "2개", "back button names the previous word");
  await page.click('#lookupForms .form-say[data-say="heavier"]');
  same([await page.evaluate(() => window.__spoken.splice(0)), lookupsReq().length, await page.textContent("#lookupWord")], [["heavier/en-US"], 3, "heavy (형용사)"], "the speaker on a form chip speaks the form and stays on the word");
  await page.click("#lookupBack");
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent.includes("weight"));
  assert(lookupsReq().length === 3 && (await page.isHidden("#lookupBack")) && (await page.isVisible("#lookup")) && (await page.inputValue("#lookupInput")) === "weight", "back button returns to the previous word without a request");
  assert((await chipTexts("lookupFamily")) === "heavy무거운✓|weigh무게가 나가다" && (await page.evaluate(() => lookups.find((x) => x.en === "weight").count)) === 2, "looked-up chip marked, going back does not count as a lookup");
  await page.goForward();
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent.includes("heavy"));
  assert((await page.textContent("#lookupBack")) === "← weight" && lookupsReq().length === 3, "browser forward restores the chip word");
  await page.goBack(); // Android 뒤로 버튼: 찾기 탭을 떠나지 않고 앞 단어로
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent.includes("weight"));
  assert((await page.isVisible("#lookup")) && (await page.isHidden("#lookupBack")), "browser back returns to the previous word inside the lookup tab");
  await page.click('#lookupFamily .ref-chip[data-word="heavy"]'); // 이미 찾아본 단어: 요청 없이 넘어가고 횟수만 오른다
  await page.waitForFunction(() => document.getElementById("lookupStatus").textContent.includes("전에 찾아본"));
  assert(lookupsReq().length === 3 && (await page.textContent("#lookupWord")).includes("heavy") && (await page.textContent("#lookupBack")) === "← weight" && (await page.evaluate(() => lookups.find((x) => x.en === "heavy").count)) === 2, "cached chip word: no request");
  await page.click('#lookupOpposite .ref-chip[data-word="light"]'); // 가짜 서버가 모르는 단어: 보던 단어는 그대로
  await page.waitForFunction(() => document.getElementById("lookupStatus").textContent.includes("찾지 못했어요"));
  assert(lookupsReq().length === 4 && (await page.isVisible("#lookupResult")) && (await page.textContent("#lookupWord")).includes("heavy") && (await page.evaluate(() => sets.find((x) => x.id === "lookup").words.length)) === 2, "unknown chip word keeps the current card, saves nothing");
  // 변화형 낱말을 누르면 그 꼴의 뜻 화면으로: 기본형(of)을 함께 보내고, ‘heavy의 비교급’ + 기본형 칩, ‘찾아본 단어’ 세트에도 들어간다
  await page.click('#lookupForms button.form-word[data-word="heavier"]');
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent.includes("heavier"));
  same([lookupsReq().length, lookupsReq()[4].body], [5, { word: "heavier", of: "heavy" }], "a form word is looked up together with its base word");
  same(
    [await page.textContent("#lookupWord"), await page.textContent("#lookupMeaning"), await page.textContent("#lookupBaseTitle"), await chipTexts("lookupBase"), await page.isHidden("#lookupFormsBox"), await page.textContent("#lookupBack"), await page.inputValue("#lookupInput")],
    ["heavier (형용사)", "더 무거운", "heavy의 비교급", "heavy무거운✓", true, "← heavy", "heavier"],
    "form page: its own meaning, what it is a form of, a chip to the base word",
  );
  assert((await page.isVisible("#lookupRefsHelp")) && (await page.textContent("#lookupSaved")).includes("3번으로 넣었어요") && (await page.evaluate(() => sets.find((x) => x.id === "lookup").words.map((w) => w.en + ":" + w.ko).join())) === "weight:무게 · 체중,heavy:무거운,heavier:더 무거운", "form word joins the lookup set (→ quizzes, daily words)");
  same(await page.evaluate(() => lookups.find((x) => x.en === "heavier").formOf), { en: "heavy", ko: "무거운", kinds: ["comparative"] }, "form word stored with its base word");
  await page.click('#lookupBase .ref-chip[data-word="heavy"]'); // 기본형 칩: 찾아본 단어라 요청 없음
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent === "heavy (형용사)");
  same([lookupsReq().length, await chipTexts("lookupForms"), await page.isHidden("#lookupBaseBox")], [5, "비교급heavier✓🔊|최상급heaviest🔊", true], "base chip returns to the base word; the looked-up form is marked");
  await page.click('#lookupForms button.form-word[data-word="heavier"]'); // 이미 찾아본 꼴: 요청 없음
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent.includes("heavier"));
  assert((await page.textContent("#lookupBaseTitle")) === "heavy의 비교급" && lookupsReq().length === 5, "stored form page shown without a request");
  await page.goBack();
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent === "heavy (형용사)");
  assert(lookupsReq().length === 5 && (await page.isVisible("#lookup")) && (await page.isHidden("#lookupBaseBox")), "browser back from a form page returns to the base word");
  // 이 기능 전에 저장된 결과(forms 없음): 다시 찾을 때 한 번 새로 받아 채운다
  await page.evaluate(() => {
    const old = (en, ko) => ({ en, ko, ipa: "", pos: "", aliases: [ko], examples: [], similar: ["move"], note: "", firstAt: "2026-12-01T00:00:00.000Z", lastAt: "2026-12-01T00:00:00.000Z", count: 1 });
    lookups = [old("go", "가다"), old("run", "달리다"), ...lookups];
    writeLookups();
  });
  await page.fill("#lookupInput", "go");
  await page.click("#lookupGo");
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent.includes("go"));
  assert(lookupsReq().length === 6 && lookupsReq()[5].body.word === "go" && (await chipTexts("lookupForms")) === "과거형went🔊|과거분사gone🔊|현재분사(-ing)going🔊|3인칭 단수goes🔊" && (await chipTexts("lookupOpposite")) === "come오다" && (await page.isHidden("#lookupSimilarBox")), "old stored word refreshed once: " + (await chipTexts("lookupForms")));
  assert(await page.evaluate(() => { const g = lookups.find((x) => x.en === "go"); return g.count === 2 && g.firstAt === "2026-12-01T00:00:00.000Z" && g.forms.length === 4 && g.refs.length === 1; }), "refreshed entry keeps its history");
  await page.fill("#lookupInput", "go");
  await page.click("#lookupGo");
  await page.waitForFunction(() => document.getElementById("lookupStatus").textContent.includes("전에 찾아본"));
  assert(lookupsReq().length === 6, "refreshed word is served from the device afterwards");
  // 변화형 풀이를 모르는 Worker(of 를 무시하고 기본형을 돌려줌): 저장하지 않고 발음만, 그 뒤로는 요청 없이 발음만
  lookupMode = "v1";
  await page.evaluate(() => window.__spoken.splice(0));
  await page.click('#lookupForms button.form-word[data-word="went"]');
  await page.waitForFunction(() => document.getElementById("lookupStatus").textContent.includes("발음을 들려줘요"));
  same(
    [lookupsReq().length, lookupsReq()[6].body, await page.textContent("#lookupWord"), await page.textContent("#lookupStatus"), await page.inputValue("#lookupInput"), await page.evaluate(() => window.__spoken.splice(0)), await page.evaluate(() => lookups.some((x) => x.en === "went") || sets.find((x) => x.id === "lookup").words.some((w) => w.en === "went"))],
    [7, { word: "went", of: "go" }, "go (동사)", "‘go’의 과거형 ‘went’ — 발음을 들려줘요.", "go", ["went/en-US"], false],
    "Worker without form pages: the form is only spoken, nothing saved",
  );
  await page.click('#lookupForms button.form-word[data-word="gone"]');
  same([lookupsReq().length, await page.evaluate(() => window.__spoken.splice(0)), await page.textContent("#lookupWord")], [7, ["gone/en-US"], "go (동사)"], "Worker without form pages: later taps speak without a request");
  // 옛 Worker(응답에 forms·refs 없음): 비슷한 말만 칩으로(뜻 없이) 보이고, 같은 단어를 또 찾아도 다시 받지 않는다
  lookupMode = "old";
  await page.fill("#lookupInput", "run");
  await page.click("#lookupGo");
  await page.waitForFunction(() => document.getElementById("lookupWord").textContent.includes("run"));
  assert(lookupsReq().length === 8 && (await chipTexts("lookupSimilar")) === "jog" && (await page.isHidden("#lookupFormsBox")) && (await page.isHidden("#lookupOppositeBox")), "old Worker: similar words only");
  await page.fill("#lookupInput", "run");
  await page.click("#lookupGo");
  await page.waitForFunction(() => document.getElementById("lookupStatus").textContent.includes("전에 찾아본"));
  assert(lookupsReq().length === 8 && (await page.evaluate(() => lookups.find((x) => x.en === "run").forms)) === undefined, "old Worker: no repeated requests for the same stored word");
  lookupMode = "new";

  // 📷 문제 물어보기: 사진 + 도움 종류 + 직접 질문 → /tutor → 요약·풀이·어법·내 답 확인, 정답은 접힘, 단어 후보 → 찾아본 단어 세트, 질문 기록
  await page.click("#tabLookup");
  await page.click("#tutorAsk");
  assert((await page.textContent("#tutorStatus")).includes("사진을 고르거나"), "tutor needs a photo first");
  await page.setInputFiles("#tutorPhoto", { name: "q1.png", mimeType: "image/png", buffer: shot });
  assert((await page.textContent("#tutorStatus")).includes("사진을 선택했어요") && (await page.$$eval("#tutorPreview img", (i) => i.length)) === 1, "tutor photo preview");
  await page.click('.tutor-kinds .kind[data-kind="check"]');
  await page.fill("#tutorQuestion", "3번이 왜 3번이에요?");
  await page.click("#tutorAsk");
  await page.waitForFunction(() => !document.getElementById("tutorAnswer").classList.contains("hidden"));
  const tutors = () => requests.filter((r) => r.path === "/tutor");
  assert(tutors().length === 1 && tutors()[0].body.kind === "check" && tutors()[0].body.question === "3번이 왜 3번이에요?" && tutors()[0].body.mediaType === "image/jpeg" && tutors()[0].body.image.length > 100 && tutors()[0].body.child === undefined, "tutor request: " + JSON.stringify({ ...tutors()[0].body, image: "…" }));
  assert((await page.textContent("#tutorProblem")).includes("1번 3)") && (await page.textContent("#tutorProblem")).includes("내 답 확인") && (await page.$$eval("#tutorSteps li", (l) => l.length)) === 3 && (await page.textContent("#tutorGrammar")).includes("3인칭") && (await page.textContent("#tutorChecked")).includes("정답은 ③") && (await page.isHidden("#tutorTranslationBox")), "tutor answer sections");
  assert(!(await page.evaluate(() => document.getElementById("tutorAnswerBox").open)) && (await page.textContent("#tutorAnswerText")).startsWith("③"), "answer stays folded until opened");
  assert((await page.$$eval("#tutorWords button.chip", (b) => b.length)) === 2, "word candidates as chips");
  await page.locator('#tutorWords button.chip:has-text("gauge")').evaluate((b) => b.click()); // 고정 하단 탭 바에 가려질 수 있어 직접 클릭
  assert(await page.evaluate(() => sets.find((x) => x.id === "lookup").words.some((w) => w.en === "gauge")), "candidate added to the lookup set");
  assert((await page.isDisabled('#tutorWords button.chip:has-text("gauge")')) && (await page.textContent("#lookupCount")) === "6개", "chip marked and lookup count updated");
  assert((await page.textContent("#tutorCount")) === "1개" && (await page.textContent("#tutorHistory")).includes("1번 3)") && (await page.textContent("#tutorHistory")).includes("내 답 확인"), "tutor history");
  assert((await page.evaluate(() => JSON.parse(localStorage.getItem("daily_vocab_tutor_v1")).length)) === 1 && (await page.isDisabled("#tutorCancel")) && !(await page.isDisabled("#tutorAsk")), "tutor history persisted, buttons reset");
  await page.click("#tabHome");
  await page.click("#createSet");

  // 영어만 적은 단어의 뜻·발음을 AI 사전으로 채우기: 빈 칸만 채우고 노란 칸으로 표시, 못 찾은 단어 안내
  await page.click("#fillMeanings");
  assert((await page.textContent("#extractStatus")).includes("먼저 영어 단어"), "fill needs words");
  await page.click("#toggleDraftText");
  await page.fill("#wordDraft", ["apple", "2\trun\t\t\trʌn", "zzz", "5\tcat\t고양이"].join("\n"));
  await page.click("#toggleDraftText");
  assert((await page.locator("#wordTableBody tr").count()) === 4, "english-only rows in table");
  await page.click("#fillMeanings");
  assert((await page.isDisabled("#extractWords")) && (await page.isDisabled("#fillMeanings")), "ai buttons locked while filling");
  await page.waitForFunction(() => !document.getElementById("fillMeanings").disabled);
  const defines = () => requests.filter((r) => r.path === "/define");
  assert(defines().length === 1 && JSON.stringify(defines()[0].body.words) === JSON.stringify(["apple", "run", "zzz", "cat"]), "define request lists words with blanks: " + JSON.stringify(defines().map((d) => d.body)));
  assert(defines()[0].headers["x-app-passcode"] === PASSCODE, "define passcode header");
  const filled = await page.inputValue("#wordDraft");
  assert(
    filled === ["1\tapple\t사과\t사과|애플\tˈæpəl", "2\trun\t달리다 · 뛰다\t달리다|뛰다\trʌn", "3\tzzz\t\t", "5\tcat\t고양이\t\tkæt"].join("\n"),
    "filled draft: " + JSON.stringify(filled),
  );
  const fillStatus = await page.textContent("#extractStatus");
  assert(fillStatus.includes("뜻 2개") && fillStatus.includes("발음 2개") && fillStatus.includes("못 찾은 단어: zzz") && fillStatus.includes("영어 단어가 아닙니다"), "fill status: " + fillStatus);
  assert((await cellClass(1, "ko")).includes("ai-filled") && (await cellClass(1, "ipa")).includes("ai-filled"), "filled ko/ipa marked");
  assert(!(await cellClass(2, "ipa")).includes("ai-filled"), "own ipa kept");
  assert(!(await cellClass(4, "ko")).includes("ai-filled") && (await cellClass(4, "ipa")).includes("ai-filled"), "own meaning kept, ipa-only fill marked");
  await page.click("#fillMeanings");
  await page.waitForFunction(() => !document.getElementById("fillMeanings").disabled);
  assert(defines().length === 2 && JSON.stringify(defines()[1].body.words) === JSON.stringify(["zzz"]), "second fill asks only the still-empty word");
  assert((await page.inputValue("#wordDraft")) === filled, "second fill changes nothing");
  mode = "notfound";
  await page.click("#fillMeanings");
  await page.waitForFunction(() => !document.getElementById("fillMeanings").disabled);
  assert((await page.textContent("#extractStatus")).includes("다시 배포"), "old worker (no /define) guidance");
  mode = "ok";
  await page.click("#toggleDraftText");
  await page.fill("#wordDraft", "");
  await page.click("#toggleDraftText");
  await page.setInputFiles("#photos", { name: "p3.png", mimeType: "image/png", buffer: shot });
  const runAndWait = async () => {
    await page.click("#extractWords");
    await page.waitForFunction(() => !document.getElementById("extractWords").disabled);
    return page.textContent("#extractStatus");
  };
  mode = "auth";
  assert((await runAndWait()).includes("접속 코드가 맞지 않습니다"), "auth error guidance");
  assert((await page.inputValue("#wordDraft")) === "", "no draft on error");
  mode = "busy";
  assert((await runAndWait()).includes("혼잡"), "server message surfaced");
  mode = "abort";
  assert((await runAndWait()).includes("연결하지 못했습니다"), "network failure guidance");
  mode = "slow";
  await page.click("#extractWords");
  await page.click("#cancelExtract");
  assert((await page.textContent("#extractStatus")).includes("취소"), "cancel status");
  await page.waitForTimeout(2000);
  assert((await page.inputValue("#wordDraft")) === "", "cancel discards late result");
  assert(!(await page.isDisabled("#extractWords")), "button re-enabled after cancel");
  mode = "ok";
  await page.click("#tabSettings");
  await page.evaluate(() => (document.getElementById("aiSettings").open = true));
  await page.click("#clearAi");
  assert((await page.textContent("#aiState")).includes("설정 필요"), "state after clear");
  assert((await page.evaluate(() => localStorage.getItem("daily_vocab_ai_v2"))) === null, "storage cleared");
  if (errors.length) throw Error(errors.join(","));
  console.log(
    "PASS: legacy key purge, guardian settings, ping, two-photo recognition with numbering and generated meanings, save/quiz, AI dictionary fill, error guidance, cancel, clear",
  );
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
