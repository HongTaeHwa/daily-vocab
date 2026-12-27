// Cloudflare Worker 프록시(worker/worker.js) 단위 테스트. Node만 필요(Playwright 불필요).
// Anthropic 호출은 globalThis.fetch 를 바꿔 가짜 응답으로 대체한다. 알림(Web Push)은 가짜 푸시 서비스로 받아 VAPID 서명을 검증하고 본문을 복호화한다.
const assert = require("assert");
const path = require("path");
const { pathToFileURL } = require("url");
(async () => {
  const { default: worker, AnthropicRelay, FamilyStore } = await import(
    pathToFileURL(path.join(__dirname, "..", "worker", "worker.js")).href
  );
  const ORIGIN = "https://hongtaehwa.github.io";
  const env = {
    ANTHROPIC_API_KEY: "sk-ant-test",
    APP_PASSCODE: "family-1234",
    CLAUDE_MODEL: "claude-opus-5-6",
    ALLOWED_ORIGINS: "https://hongtaehwa.github.io",
  };
  const okWords = {
    words: [
      { number: 121, english: "authority", ipa: "əˈθɔːrəti", korean: "권위 · 권한", aliases: ["권위", "권한", "권위"], generated: "yes" },
      { number: 0, english: " devote ", ipa: "[dɪˈvoʊt]", korean: "바치다", aliases: ["바치다", "바치"], generated: true },
      { number: 5, english: "", ipa: "", korean: "x", aliases: [] },
    ],
    note: "",
  };
  const okResponse = (body) => ({
    status: 200,
    json: {
      id: "msg_1",
      model: body.model,
      stop_reason: "end_turn",
      content: [{ type: "text", text: body.system ? JSON.stringify(okWords) : "확인" }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });
  const calls = [];
  let upstream = okResponse;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), headers: init.headers, body });
    const r = upstream(body);
    return new Response(JSON.stringify(r.json), {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  };
  const req = (p, { method = "POST", origin = ORIGIN, passcode = "family-1234", body, raw } = {}) =>
    new Request("https://ai.example.workers.dev" + p, {
      method,
      headers: {
        ...(origin ? { origin } : {}),
        ...(passcode !== null ? { "x-app-passcode": passcode } : {}),
        "content-type": "application/json",
      },
      body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
    });

  // CORS preflight
  let res = await worker.fetch(req("/recognize", { method: "OPTIONS" }), env);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
  assert(res.headers.get("access-control-allow-headers").includes("x-app-passcode"));
  res = await worker.fetch(req("/recognize", { method: "OPTIONS", origin: "https://evil.example" }), env);
  assert.equal(res.headers.get("access-control-allow-origin"), null, "no CORS for unknown origin");

  // origin / passcode / config / routing
  res = await worker.fetch(req("/ping", { origin: "https://evil.example", body: {} }), env);
  assert.equal(res.status, 403);
  res = await worker.fetch(req("/ping", { passcode: "nope", body: {} }), env);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN, "CORS on error responses");
  res = await worker.fetch(req("/ping", { passcode: null, body: {} }), env);
  assert.equal(res.status, 401);
  res = await worker.fetch(req("/ping", { body: {} }), { ...env, ANTHROPIC_API_KEY: "" });
  assert.equal(res.status, 500);
  res = await worker.fetch(req("/ping", { body: {} }), { ...env, APP_PASSCODE: "" });
  assert.equal(res.status, 500);
  res = await worker.fetch(req("/other", { body: {} }), env);
  assert.equal(res.status, 404);
  res = await worker.fetch(new Request("https://ai.example.workers.dev/ping", { method: "GET" }), env);
  assert.equal(res.status, 404);
  assert.equal(calls.length, 0, "no upstream call before auth passes");

  // ping: headers, fallbacks, model
  res = await worker.fetch(req("/ping", { body: {} }), env);
  assert.equal(res.status, 200);
  let data = await res.json();
  assert.deepEqual(data, { ok: true, model: "claude-opus-5-6" });
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].headers["x-api-key"], "sk-ant-test");
  assert.equal(calls[0].headers["anthropic-version"], "2023-06-01");
  assert.equal(calls[0].headers["anthropic-beta"], "server-side-fallback-2026-07-01");
  assert.equal(calls[0].body.fallbacks, "default");
  assert.equal(calls[0].body.model, "claude-opus-5-6");
  assert(!JSON.stringify(calls[0].headers).includes("family-1234"), "passcode never forwarded");

  // trailing slash path, rate limiter binding
  res = await worker.fetch(req("/ping/", { body: {} }), env);
  assert.equal(res.status, 200);
  const limiter = { keys: [], allow: true, limit: async ({ key }) => (limiter.keys.push(key), { success: limiter.allow }) };
  limiter.allow = false;
  res = await worker.fetch(req("/ping", { body: {} }), { ...env, RATE_LIMITER: limiter });
  assert.equal(res.status, 429);
  assert(limiter.keys[0].startsWith("/ping:"));

  // model selection
  calls.length = 0;
  res = await worker.fetch(req("/ping", { body: {} }), { ...env, CLAUDE_MODEL: "claude-haiku-5-5" });
  assert.equal(res.status, 200);
  assert.equal(calls[0].body.model, "claude-haiku-5-5");
  assert.equal(calls[0].body.fallbacks, undefined, "haiku has no fallbacks");
  assert.equal(calls[0].headers["anthropic-beta"], undefined);
  calls.length = 0;
  await worker.fetch(req("/ping", { body: {} }), { ...env, CLAUDE_MODEL: "not-a-model" });
  assert.equal(calls[0].body.model, "claude-opus-5-6", "unknown model falls back to default");
  calls.length = 0;
  await worker.fetch(req("/ping", { body: {} }), { ...env, CLAUDE_MODEL: "claude-opus-5-5" });
  assert.equal(calls[0].body.model, "claude-opus-5-5", "the previous Opus stays available for a rollback");

  // recognize validation
  res = await worker.fetch(req("/recognize", { body: { image: "" } }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(req("/recognize", { body: { image: "not base64!!" } }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(req("/recognize", { raw: "nope" }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(req("/recognize", { body: { image: "A".repeat(8 * 1024 * 1024 + 4) } }), env);
  assert.equal(res.status, 413);

  // recognize success → sanitized rows
  calls.length = 0;
  res = await worker.fetch(req("/recognize", { body: { image: "aGVsbG8=", mediaType: "image/png" } }), env);
  assert.equal(res.status, 200);
  data = await res.json();
  assert.deepEqual(data.words, [
    { number: 121, en: "authority", ko: "권위 · 권한", ipa: "əˈθɔːrəti", aliases: ["권위", "권한"], generated: false },
    { number: 0, en: "devote", ko: "바치다", ipa: "dɪˈvoʊt", aliases: ["바치다", "바치"], generated: true },
  ]);
  assert.equal(data.note, "");
  assert.equal(data.model, "claude-opus-5-6");
  assert.deepEqual(data.usage, { input: 10, output: 5 });
  const sent = calls[0].body;
  assert.equal(sent.messages[0].content[0].type, "image");
  assert.equal(sent.messages[0].content[0].source.data, "aGVsbG8=");
  assert.equal(sent.messages[0].content[0].source.media_type, "image/png");
  assert.equal(sent.output_config.format.type, "json_schema");
  assert.equal(sent.output_config.format.schema.additionalProperties, false);
  assert(sent.system.includes("aliases"));
  assert(sent.system.includes("Keep the part of speech") && !sent.system.includes("stem forms"), "photo aliases keep the part of speech");
  assert(sent.output_config.format.schema.properties.words.items.properties.ipa, "schema has ipa");
  assert(sent.output_config.format.schema.properties.words.items.required.includes("generated"), "schema requires generated");
  assert(sent.system.includes("generated") && sent.system.includes("no Korean meaning"), "prompt covers english-only pages");
  assert(sent.messages[0].content[1].text.includes("generated"), "user text asks to flag generated meanings");
  assert.equal(sent.max_tokens, 8192);
  assert.equal(sent.thinking, undefined, "adaptive thinking by omission");

  // define (AI 사전): validation, prompt, matching back to the requested spelling, dedup, unknown words dropped
  res = await worker.fetch(req("/define", { body: {} }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(req("/define", { body: { words: "apple" } }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(req("/define", { body: { words: ["apple", "drop table;"] } }), env);
  assert.equal(res.status, 400);
  assert((await res.json()).message.includes("drop table;"));
  res = await worker.fetch(req("/define", { body: { words: Array.from({ length: 61 }, (_, i) => "w" + i) } }), env);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "too_many");
  res = await worker.fetch(req("/define", { raw: "nope" }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(new Request("https://ai.example.workers.dev/define", { method: "GET" }), env);
  assert.equal(res.status, 404);
  calls.length = 0;
  upstream = (body) => ({
    status: 200,
    json: {
      model: body.model,
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 4 },
      content: [
        {
          type: "text",
          text: JSON.stringify({
            words: [
              { english: "Apple", ipa: "[ˈæpəl]", korean: "사과", aliases: ["사과", "사과"] },
              { english: "give up", ipa: "", korean: "포기하다", aliases: ["포기하다", "포기"] },
              { english: "zzz", ipa: "", korean: "", aliases: [] },
              { english: "banana", ipa: "", korean: "바나나", aliases: [] },
              { english: "apple", ipa: "", korean: "중복", aliases: [] },
            ],
            note: "zzz는 영어 단어가 아닙니다.",
          }),
        },
      ],
    },
  });
  res = await worker.fetch(req("/define", { body: { words: ["apple", " give  up ", "zzz", "APPLE"] } }), env);
  assert.equal(res.status, 200);
  data = await res.json();
  assert.deepEqual(data.words, [
    { en: "apple", ko: "사과", ipa: "ˈæpəl", aliases: ["사과"] },
    { en: "give up", ko: "포기하다", ipa: "", aliases: ["포기하다", "포기"] },
  ]);
  assert.equal(data.note, "zzz는 영어 단어가 아닙니다.");
  assert.equal(data.model, "claude-opus-5-6");
  assert.deepEqual(data.usage, { input: 3, output: 4 });
  assert.equal(calls.length, 1, "one upstream call per define request");
  const defineSent = calls[0].body;
  assert(defineSent.system.includes("dictionary"), "dictionary prompt");
  assert(defineSent.system.includes("Keep the part of speech") && !defineSent.system.includes("stem forms"), "dictionary aliases keep the part of speech");
  assert.equal(
    defineSent.messages[0].content,
    "다음 영어 단어들의 뜻·발음·허용 답안을 JSON으로 만드세요.\n1. apple\n2. give up\n3. zzz",
    "deduped, numbered word list",
  );
  assert.equal(defineSent.output_config.format.type, "json_schema");
  assert.deepEqual(defineSent.output_config.format.schema.properties.words.items.required, ["english", "ipa", "korean", "aliases"]);
  assert.equal(defineSent.fallbacks, "default");
  assert.equal(defineSent.thinking, undefined);
  upstream = (body) => ({
    status: 200,
    json: {
      model: body.model,
      stop_reason: "end_turn",
      usage: {},
      content: [{ type: "text", text: JSON.stringify({ words: [{ english: "zzz", ipa: "", korean: "", aliases: [] }], note: "모르는 단어입니다" }) }],
    },
  });
  res = await worker.fetch(req("/define", { body: { words: ["zzz"] } }), env);
  assert.equal(res.status, 422, "nothing defined → 422");
  assert((await res.json()).message.includes("모르는 단어입니다"));
  upstream = (body) => ({ status: 200, json: { model: body.model, usage: {}, stop_reason: "refusal", content: [] } });
  res = await worker.fetch(req("/define", { body: { words: ["apple"] } }), env);
  assert.equal(res.status, 422);
  assert((await res.json()).message.includes("거부"));
  limiter.keys.length = 0;
  limiter.allow = true;
  upstream = okResponse;
  res = await worker.fetch(req("/define", { body: { words: ["apple"] } }), { ...env, RATE_LIMITER: limiter });
  assert(limiter.keys[0].startsWith("/define:"), "define has its own rate-limit bucket");

  // grade (2차 채점): 검증, 라우팅, 기본 haiku 모델(fallbacks 없음), 프롬프트, 판정 전달, GRADE_MODEL
  // ---- 영어 읽기 듣기 /hear (Workers AI) ----
  {
    const wav = (seconds, { rate = 16000, channels = 1, bits = 16 } = {}) => {
      const n = Math.round(seconds * 16000) * 2, b = Buffer.alloc(44 + n);
      b.write("RIFF", 0); b.writeUInt32LE(36 + n, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
      b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(bits, 34); b.write("data", 36); b.writeUInt32LE(n, 40);
      return b.toString("base64");
    };
    const kept = new Map();
    const hearStore = new FamilyStore({ storage: { get: async (k) => structuredClone(kept.get(k)), put: async (k, v) => void kept.set(k, structuredClone(v)) } }, {});
    const runs = [];
    let run = async () => ({ text: " Empathy. ", segments: [] });
    const henv = {
      ...env,
      AI: { run: (model, input) => (runs.push({ model, input }), run()) },
      FAMILY: { idFromName: (n) => n, get: () => ({ fetch: (u, init) => hearStore.fetch(new Request(u, init)) }) },
    };
    const hear = (body, e = henv, o = {}) => worker.fetch(req("/hear", { body, ...o }), e);
    const before = calls.length;
    res = await hear({ en: " empathy ", audio: wav(1) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { text: "Empathy.", model: "@cf/openai/whisper-large-v3-turbo" });
    assert.deepEqual({ ...runs[0].input, audio: 0 }, { audio: 0, task: "transcribe", language: "en", vad_filter: true }, "the recognizer is never told the expected word");
    assert.equal(calls.length, before, "no Anthropic call for listening");
    assert.deepEqual([...kept.keys()], ["hear"], "only a daily counter is stored");
    assert.deepEqual(kept.get("hear"), { date: new Date().toISOString().slice(0, 10), count: 1 });
    // 권한·메서드·검증: 하나도 AI 를 부르거나 횟수를 쓰지 않는다
    assert.equal((await hear({ en: "a", audio: wav(1) }, henv, { passcode: "nope" })).status, 401);
    assert.equal((await worker.fetch(new Request("https://ai.example.workers.dev/hear"), henv)).status, 404);
    for (const body of [{}, { en: "empathy" }, { en: "공감", audio: wav(1) }, { en: "empathy", audio: "@@" }, { en: "empathy", audio: "AAAA" }, { en: "empathy", audio: wav(0.05) }, { en: "empathy", audio: wav(8.1) }, { en: "empathy", audio: wav(1, { rate: 8000 }) }, { en: "empathy", audio: wav(1, { channels: 2 }) }, { en: "empathy", audio: wav(1).slice(0, -8) }])
      assert.equal((await hear(body)).status, 400, "bad hear body: " + JSON.stringify(body).slice(0, 80));
    assert.equal((await worker.fetch(req("/hear", { raw: "nope" }), henv)).status, 400);
    assert.equal(runs.length, 1);
    assert.equal(kept.get("hear").count, 1);
    assert.equal((await hear({ en: "look forward to", audio: wav(8) })).status, 200, "phrases and the longest clip");
    // 바인딩이 없으면(재배포 전 설정) 503, 요청 제한 버킷
    assert.equal((await hear({ en: "a", audio: wav(1) }, { ...henv, AI: undefined })).status, 503);
    assert.equal((await hear({ en: "a", audio: wav(1) }, { ...henv, FAMILY: undefined })).status, 503, "no listening without the daily counter");
    const hearLimiter = { keys: [], limit: async ({ key }) => (hearLimiter.keys.push(key), { success: false }) };
    assert.equal((await hear({ en: "a", audio: wav(1) }, { ...henv, RATE_LIMITER: hearLimiter })).status, 429);
    assert(hearLimiter.keys[0].startsWith("/hear:"));
    // 실패(무료 한도 초과 포함)는 502 이고 녹음은 로그에 남지 않는다
    const logged = [], consoleError = console.error;
    console.error = (...a) => logged.push(a.join(" "));
    run = async () => { throw Error("4006: you have used up your daily free allocation"); };
    res = await hear({ en: "empathy", audio: wav(1) });
    console.error = consoleError;
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, "hear_failed");
    assert(logged.length === 1 && logged[0].length < 300 && !logged[0].includes(wav(1).slice(60, 100)), "no audio in logs");
    // 하루 400번이면 AI 를 부르지 않는다. 날이 바뀌면 다시 센다
    run = async () => ({ text: "" });
    kept.set("hear", { ...kept.get("hear"), count: 399 });
    assert.deepEqual((await (await hear({ en: "empathy", audio: wav(1) })).json()).text, "", "nothing heard is an empty text");
    const used = runs.length;
    res = await hear({ en: "empathy", audio: wav(1) });
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error, "hear_limit");
    assert.equal(runs.length, used, "the free allocation is never exceeded");
    kept.set("hear", { date: "2020-01-01", count: 400 });
    assert.equal((await hear({ en: "empathy", audio: wav(1) })).status, 200);
    assert.equal(kept.get("hear").count, 1);
  }

  res = await worker.fetch(req("/grade", { body: {} }), env);
  assert.equal(res.status, 400, "grade needs en/ko/answer");
  res = await worker.fetch(req("/grade", { body: { en: "weight", ko: "무게", answer: "  " } }), env);
  assert.equal(res.status, 400, "blank answer rejected");
  res = await worker.fetch(req("/grade", { raw: "nope" }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(new Request("https://ai.example.workers.dev/grade", { method: "GET" }), env);
  assert.equal(res.status, 404, "grade is POST only");
  res = await worker.fetch(req("/grade", { passcode: "nope", body: { en: "weight", ko: "무게", answer: "몸무게" } }), env);
  assert.equal(res.status, 401);
  calls.length = 0;
  upstream = (body) => ({
    status: 200,
    json: { id: "msg_g", model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ accept: true, reason: "무게와 같은 뜻" }) }], usage: { input_tokens: 5, output_tokens: 3 } },
  });
  res = await worker.fetch(req("/grade", { body: { en: " weight ", ko: "무게", aliases: ["무게", "무게", " 중량 ", ""], answer: "몸무게" } }), env);
  assert.equal(res.status, 200);
  let graded = await res.json();
  assert.deepEqual([graded.accept, graded.reason, graded.model, graded.usage.input], [true, "무게와 같은 뜻", "claude-haiku-5-5", 5], "grade result: " + JSON.stringify(graded));
  assert.equal(calls.length, 1, "one upstream call per grade");
  const gradeSent = calls[0].body;
  assert.equal(gradeSent.model, "claude-haiku-5-5", "grade uses the cheap model by default");
  assert.equal(gradeSent.fallbacks, undefined, "haiku: no fallbacks");
  assert.equal(calls[0].headers["anthropic-beta"], undefined, "haiku: no fallback beta header");
  assert.equal(gradeSent.thinking, undefined);
  assert(gradeSent.system.includes("vocabulary quiz"), "grade prompt");
  assert(gradeSent.system.includes("part of speech must match") && gradeSent.system.includes("선언") && !gradeSent.system.includes("수정 vs 수정하다"), "grade prompt separates nouns from verbs");
  assert.equal(gradeSent.messages[0].content, "영어 단어: weight\n교재의 뜻: 무게\n이미 정답으로 인정하는 답: 무게, 중량\n학생의 답: 몸무게", "grade user message: " + gradeSent.messages[0].content);
  assert.deepEqual(gradeSent.output_config.format.schema.required, ["accept", "reason"]);
  await worker.fetch(req("/grade", { body: { en: "weight", ko: "무게", answer: "몸무게" } }), { ...env, GRADE_MODEL: "claude-sonnet-5-5" });
  assert.equal(calls[1].body.model, "claude-sonnet-5-5", "GRADE_MODEL overrides the default");
  assert.equal(calls[1].body.fallbacks, "default", "sonnet keeps fallbacks");
  upstream = (body) => ({
    status: 200,
    json: { id: "msg_g", model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ accept: "yes", reason: "다른 뜻이에요" }) }], usage: {} },
  });
  graded = await (await worker.fetch(req("/grade", { body: { en: "weight", ko: "무게", answer: "기다리다" } }), env)).json();
  assert.deepEqual([graded.accept, graded.reason], [false, "다른 뜻이에요"], "non-boolean accept counts as reject");
  upstream = (body) => ({ status: 200, json: { id: "msg_g", model: body.model, stop_reason: "refusal", content: [], usage: {} } });
  res = await worker.fetch(req("/grade", { body: { en: "weight", ko: "무게", answer: "기다리다" } }), env);
  assert.equal(res.status, 422, "refusal → 422");
  upstream = okResponse;

  // lookup (단어 찾기): 검증, 라우팅, sonnet 기본(fallbacks 있음), 프롬프트, 결과 정리, 못 찾음·철자 제안, LOOKUP_MODEL
  res = await worker.fetch(req("/lookup", { body: {} }), env);
  assert.equal(res.status, 400, "lookup needs a word");
  res = await worker.fetch(req("/lookup", { body: { word: "drop table;" } }), env);
  assert.equal(res.status, 400, "lookup rejects non-words");
  res = await worker.fetch(new Request("https://ai.example.workers.dev/lookup", { method: "GET" }), env);
  assert.equal(res.status, 404, "lookup is POST only");
  res = await worker.fetch(req("/lookup", { passcode: "nope", body: { word: "weight" } }), env);
  assert.equal(res.status, 401);
  calls.length = 0;
  const lookupJson = (data) => (body) => ({
    status: 200,
    json: { id: "msg_l", model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(data) }], usage: { input_tokens: 7, output_tokens: 9 } },
  });
  upstream = lookupJson({
    found: true, english: " Weight ", suggestion: "", pos: "명사", korean: "무게 · 체중", ipa: "[weɪt]", aliases: ["무게", "체중", "무게", ""],
    examples: [{ english: "What is your weight?", korean: "네 몸무게는 얼마니?" }, { english: "", korean: "x" }, { english: "The box has a heavy weight.", korean: "그 상자는 무겁다." }, { english: "Four.", korean: "넷." }],
    forms: { past: "", pastParticiple: "", presentParticiple: "", thirdPerson: "", plural: "", comparative: "", superlative: "" },
    similar: [{ english: "mass", korean: "질량" }, { english: "heaviness", korean: "무거움" }, { english: "drop table;", korean: "x" }], opposite: [], family: [], note: "",
  });
  res = await worker.fetch(req("/lookup", { body: { word: " weight " } }), env);
  assert.equal(res.status, 200);
  let looked = await res.json();
  assert.deepEqual(
    [looked.found, looked.en, looked.pos, looked.ko, looked.ipa, looked.aliases, looked.examples.length, looked.examples[1].en, looked.similar, looked.model, looked.usage.output],
    [true, "Weight", "명사", "무게 · 체중", "weɪt", ["무게", "체중"], 3, "The box has a heavy weight.", ["mass", "heaviness"], "claude-sonnet-5-5", 9],
    "lookup result cleaned: " + JSON.stringify(looked),
  );
  assert.equal(calls.length, 1, "one upstream call per lookup");
  const lookupSent = calls[0].body;
  assert.equal(lookupSent.model, "claude-sonnet-5-5", "lookup uses sonnet by default");
  assert.equal(lookupSent.fallbacks, "default", "sonnet keeps fallbacks");
  assert(lookupSent.system.includes("Keep the part of speech") && !lookupSent.system.includes("stem forms"), "lookup aliases keep the part of speech");
  assert(lookupSent.system.includes("dictionary") && lookupSent.messages[0].content === "단어: weight", "lookup prompt: " + lookupSent.messages[0].content);
  assert(lookupSent.output_config.format.schema.required.includes("examples") && lookupSent.output_config.effort === "low", "lookup schema/effort");
  // 변화형·참고 단어: 스키마와 프롬프트
  const lookupSchema = lookupSent.output_config.format.schema;
  assert(["forms", "similar", "opposite", "family"].every((k) => lookupSchema.required.includes(k)), "lookup schema requires forms and reference words");
  assert.deepEqual(lookupSchema.properties.forms.required, ["past", "pastParticiple", "presentParticiple", "thirdPerson", "plural", "comparative", "superlative"], "form fields");
  assert.deepEqual(lookupSchema.properties.opposite.items.required, ["english", "korean"], "reference words carry a gloss");
  assert(lookupSent.system.includes("pastParticiple") && lookupSent.system.includes("comparative and superlative") && lookupSent.system.includes("antonyms") && lookupSent.system.includes("derived from the same root"), "lookup prompt asks for forms, antonyms and derived words");
  assert.deepEqual([looked.forms, looked.refs], [[], [{ kind: "similar", en: "mass", ko: "질량" }, { kind: "similar", en: "heaviness", ko: "무거움" }]], "noun without special forms: no forms, similar words with glosses");
  // 동사: 과거형·과거분사·현재분사·3인칭 단수 순서, ‘둘 중 하나’는 앞의 것, 단어가 아닌 것은 버림, 자기 자신·겹치는 참고 단어 제외, 종류별 상한
  upstream = lookupJson({
    found: true, english: "go", suggestion: "", pos: "동사", korean: "가다", ipa: "ɡoʊ", aliases: ["가다"], examples: [],
    forms: { past: " went ", pastParticiple: "gone/been", presentParticiple: "going", thirdPerson: "goes", plural: "12", comparative: "", superlative: "" },
    similar: [{ english: "move", korean: "움직이다" }, { english: "Go", korean: "가다" }, { english: "travel", korean: "여행하다" }, { english: "leave", korean: "떠나다" }, { english: "head", korean: "향하다" }, { english: "proceed", korean: "나아가다" }],
    opposite: [{ english: "come", korean: "오다" }, { english: "stay", korean: "머무르다" }, { english: "move", korean: "움직이다" }, { english: "stop", korean: "멈추다" }, { english: "arrive", korean: "도착하다" }],
    family: [{ english: "going", korean: "가기" }, { english: "", korean: "x" }, { english: "ongoing", korean: "\t진행 중인 " }],
    note: "",
  });
  looked = await (await worker.fetch(req("/lookup", { body: { word: "went" } }), env)).json();
  assert.deepEqual(looked.forms, [{ kind: "past", en: "went" }, { kind: "pp", en: "gone" }, { kind: "ing", en: "going" }, { kind: "third", en: "goes" }], "verb forms in order, cleaned: " + JSON.stringify(looked.forms));
  assert.deepEqual(looked.similar, ["move", "travel", "leave", "head"], "similar stays a plain list for old apps (the word itself dropped, 4 at most)");
  assert.deepEqual(
    looked.refs.map((r) => r.kind + ":" + r.en + ":" + r.ko),
    ["similar:move:움직이다", "similar:travel:여행하다", "similar:leave:떠나다", "similar:head:향하다", "opposite:come:오다", "opposite:stay:머무르다", "opposite:stop:멈추다", "family:going:가기", "family:ongoing:진행 중인"],
    "reference words: " + JSON.stringify(looked.refs),
  );
  // 형용사: 비교급·최상급(두 단어도 됨)
  upstream = lookupJson({
    found: true, english: "careful", suggestion: "", pos: "형용사", korean: "조심하는", ipa: "ˈkerfəl", aliases: ["조심하는"], examples: [],
    forms: { past: "", pastParticiple: "", presentParticiple: "", thirdPerson: "", plural: "", comparative: "more careful", superlative: "most careful" },
    similar: [], opposite: [{ english: "careless", korean: "부주의한" }], family: [{ english: "carefully", korean: "조심스럽게" }], note: "",
  });
  looked = await (await worker.fetch(req("/lookup", { body: { word: "careful" } }), env)).json();
  assert.deepEqual([looked.forms, looked.similar, looked.refs.map((r) => r.kind)], [[{ kind: "comparative", en: "more careful" }, { kind: "superlative", en: "most careful" }], [], ["opposite", "family"]], "adjective forms");
  // 옛 형식(글자만 적은 similar, forms 없음)도 읽는다
  upstream = lookupJson({ found: true, english: "apple", suggestion: "", pos: "명사", korean: "사과", ipa: "", aliases: [], examples: [], similar: ["fruit"], note: "" });
  looked = await (await worker.fetch(req("/lookup", { body: { word: "apple" } }), env)).json();
  assert.deepEqual([looked.forms, looked.similar, looked.refs], [[], ["fruit"], [{ kind: "similar", en: "fruit", ko: "" }]], "plain similar list still read");
  // 변화형 풀이(of = 기본형): 기본형으로 돌리지 않고 보낸 글자 그대로, 변화형·참고 단어 없음, 응답에 of
  assert.equal(looked.of, undefined, "an ordinary lookup has no of");
  assert(lookupSent.system.includes("기본형: X") && lookupSent.system.includes("do not go back to X"), "lookup prompt explains tapped forms");
  for (const bad of ["drop table;", 5, ["go"]]) {
    res = await worker.fetch(req("/lookup", { body: { word: "went", of: bad } }), env);
    assert.equal(res.status, 400, "lookup rejects a bad base word: " + JSON.stringify(bad));
  }
  upstream = lookupJson({
    found: true, english: "go", suggestion: "", pos: "동사", korean: "갔다", ipa: "went", aliases: ["갔다"], examples: [{ english: "I went home.", korean: "나는 집에 갔다." }],
    forms: { past: "went", pastParticiple: "gone", presentParticiple: "", thirdPerson: "", plural: "", comparative: "", superlative: "" },
    similar: [{ english: "left", korean: "떠났다" }], opposite: [{ english: "came", korean: "왔다" }], family: [], note: "go의 과거형이에요.",
  });
  calls.length = 0;
  looked = await (await worker.fetch(req("/lookup", { body: { word: " went ", of: " Go " } }), env)).json();
  assert.equal(calls[0].body.messages[0].content, "단어: went\n기본형: Go", "form lookup names the base word");
  assert.deepEqual(
    [looked.found, looked.en, looked.of, looked.ko, looked.ipa, looked.examples.length, looked.forms, looked.similar, looked.refs, looked.note],
    [true, "went", "Go", "갔다", "went", 1, [], [], [], "go의 과거형이에요."],
    "form lookup keeps the form as written, no forms or reference words: " + JSON.stringify(looked),
  );
  calls.length = 0;
  looked = await (await worker.fetch(req("/lookup", { body: { word: "Put", of: "put" } }), env)).json();
  assert.deepEqual([calls[0].body.messages[0].content, looked.of, looked.en, looked.forms.length], ["단어: Put", undefined, "go", 2], "a form spelled like its base word is an ordinary lookup");
  looked = await (await worker.fetch(req("/lookup", { body: { word: "apple", of: "" } }), env)).json();
  assert.deepEqual([looked.found, looked.of], [true, undefined], "an empty base word is ignored");
  upstream = lookupJson({ found: false, english: "recieve", suggestion: "receive", pos: "", korean: "", ipa: "", aliases: [], examples: [], forms: { past: "x", pastParticiple: "", presentParticiple: "", thirdPerson: "", plural: "", comparative: "", superlative: "" }, similar: [{ english: "get", korean: "받다" }], opposite: [], family: [], note: "" });
  looked = await (await worker.fetch(req("/lookup", { body: { word: "recieve" } }), env)).json();
  assert.deepEqual([looked.found, looked.en, looked.suggestion, looked.ko, looked.aliases], [false, "recieve", "receive", "", []], "not found → suggestion");
  assert.deepEqual([looked.forms, looked.similar, looked.refs], [[], [], []], "not found → no forms or reference words");
  upstream = lookupJson({ found: true, english: "zzz", suggestion: "", pos: "", korean: "  ", ipa: "", aliases: [], examples: [], similar: [], note: "모르는 단어" });
  looked = await (await worker.fetch(req("/lookup", { body: { word: "zzz" } }), env)).json();
  assert.deepEqual([looked.found, looked.note], [false, "모르는 단어"], "found without a meaning counts as not found");
  await worker.fetch(req("/lookup", { body: { word: "apple" } }), { ...env, LOOKUP_MODEL: "claude-haiku-5-5" });
  assert.equal(calls[calls.length - 1].body.model, "claude-haiku-5-5", "LOOKUP_MODEL overrides");
  assert.equal(calls[calls.length - 1].body.fallbacks, undefined, "haiku lookup has no fallbacks");
  upstream = okResponse;

  // tutor (문제 물어보기): 검증, 라우팅, sonnet 기본, 사진 + 도움 종류 프롬프트, 결과 정리, 모르는 종류 → explain, TUTOR_MODEL
  res = await worker.fetch(req("/tutor", { body: {} }), env);
  assert.equal(res.status, 400, "tutor needs an image");
  res = await worker.fetch(req("/tutor", { body: { image: "!!!", kind: "explain" } }), env);
  assert.equal(res.status, 400, "tutor rejects non-base64");
  res = await worker.fetch(new Request("https://ai.example.workers.dev/tutor", { method: "GET" }), env);
  assert.equal(res.status, 404, "tutor is POST only");
  res = await worker.fetch(req("/tutor", { passcode: "nope", body: { image: "aGVsbG8=" } }), env);
  assert.equal(res.status, 401);
  calls.length = 0;
  const tutorJson = (data) => (body) => ({
    status: 200,
    json: { id: "msg_t", model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(data) }], usage: { input_tokens: 100, output_tokens: 50 } },
  });
  const tutorData = {
    problem: " 1번 3) 요지 고르기 ", summary: "아기 마사지와 체중 증가 이야기예요.", translation: "첫 줄 해석\n둘째 줄 해석", steps: ["질문이 무엇을 묻는지 보세요.", "", "글 전체의 중심 생각을 찾아요."],
    grammar: ["3인칭 단수 동사에 -s"], answer: "③ — 접촉이 아기 성장에 도움이 된다는 글이에요", checked: "✓한 ①은 지나친 일반화예요.",
    words: [{ english: "gauge", korean: "측정하다" }, { english: "", korean: "x" }, { english: "absorption", korean: "흡수" }], note: "",
  };
  upstream = tutorJson(tutorData);
  res = await worker.fetch(req("/tutor", { body: { image: "aGVsbG8=", mediaType: "image/png", kind: "check", question: " 3번이 왜 3번이에요? " } }), env);
  assert.equal(res.status, 200);
  const tutored = await res.json();
  assert.deepEqual(
    [tutored.kind, tutored.problem, tutored.steps, tutored.words, tutored.answer.startsWith("③"), tutored.translation, tutored.model, tutored.usage.input],
    ["check", "1번 3) 요지 고르기", ["질문이 무엇을 묻는지 보세요.", "글 전체의 중심 생각을 찾아요."], [{ en: "gauge", ko: "측정하다" }, { en: "absorption", ko: "흡수" }], true, "첫 줄 해석\n둘째 줄 해석", "claude-sonnet-5-5", 100],
    "tutor result cleaned: " + JSON.stringify(tutored),
  );
  const tutorSent = calls[0].body;
  assert.equal(tutorSent.model, "claude-sonnet-5-5", "tutor uses sonnet by default");
  assert(tutorSent.messages[0].content[0].type === "image" && tutorSent.messages[0].content[0].source.media_type === "image/png", "tutor sends the image");
  assert(tutorSent.messages[0].content[1].text.includes("표시한 답") && tutorSent.messages[0].content[1].text.includes("3번이 왜 3번이에요?"), "tutor prompt: " + tutorSent.messages[0].content[1].text);
  assert(tutorSent.system.includes("tutor") && tutorSent.output_config.format.schema.required.includes("answer") && tutorSent.output_config.effort === "medium", "tutor schema/effort");
  await worker.fetch(req("/tutor", { body: { image: "aGVsbG8=", kind: "weird" } }), env);
  assert(calls[1].body.messages[0].content[1].text.includes("단계별로 설명") && (await (await worker.fetch(req("/tutor", { body: { image: "aGVsbG8=", kind: "weird" } }), env)).json()).kind === "explain", "unknown kind falls back to explain");
  await worker.fetch(req("/tutor", { body: { image: "aGVsbG8=", kind: "translate" } }), { ...env, TUTOR_MODEL: "claude-opus-5-6" });
  assert.equal(calls[calls.length - 1].body.model, "claude-opus-5-6", "TUTOR_MODEL overrides");
  upstream = okResponse;

  // fallbacks unsupported (400) → retried without
  calls.length = 0;
  upstream = (body) =>
    body.fallbacks
      ? { status: 400, json: { type: "error", error: { type: "invalid_request_error", message: "fallbacks: unsupported" } } }
      : okResponse(body);
  res = await worker.fetch(req("/ping", { body: {} }), env);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.fallbacks, undefined);
  assert.equal(calls[1].headers["anthropic-beta"], undefined);

  // upstream error mapping (never exposes 401 as app passcode failure)
  const upstreamCase = async (status, type, expect, includes) => {
    upstream = () => ({ status, json: { type: "error", error: { type, message: "upstream says " + status } } });
    const r = await worker.fetch(req("/ping", { body: {} }), env);
    assert.equal(r.status, expect, `upstream ${status} → ${expect}`);
    const j = await r.json();
    assert(j.message.includes(includes), `message for ${status}: ${j.message}`);
    assert.equal(j.upstreamStatus, status);
  };
  await upstreamCase(401, "authentication_error", 502, "Anthropic API 키");
  await upstreamCase(403, "permission_error", 502, "권한");
  await upstreamCase(404, "not_found_error", 502, "모델");
  await upstreamCase(413, "invalid_request_error", 413, "사진이 너무");
  await upstreamCase(429, "rate_limit_error", 429, "한도");
  await upstreamCase(529, "overloaded_error", 503, "혼잡");
  await upstreamCase(500, "api_error", 503, "혼잡");
  await upstreamCase(400, "invalid_request_error", 502, "upstream says 400");

  // specific Anthropic 400s get actionable guidance; optional workspace header
  upstream = () => ({ status: 400, json: { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } } });
  res = await worker.fetch(req("/ping", { body: {} }), env);
  assert.equal(res.status, 402);
  assert((await res.json()).message.includes("크레딧"));
  upstream = () => ({ status: 400, json: { type: "error", error: { type: "invalid_request_error", message: "anthropic-workspace-id is required when authenticating with an identity-linked API key" } } });
  res = await worker.fetch(req("/ping", { body: {} }), env);
  assert.equal(res.status, 502);
  assert((await res.json()).message.includes("워크스페이스"));
  upstream = okResponse;
  calls.length = 0;
  await worker.fetch(req("/ping", { body: {} }), { ...env, ANTHROPIC_WORKSPACE_ID: "wrkspc_123" });
  assert.equal(calls[0].headers["anthropic-workspace-id"], "wrkspc_123", "workspace header forwarded");
  calls.length = 0;
  await worker.fetch(req("/ping", { body: {} }), env);
  assert.equal(calls[0].headers["anthropic-workspace-id"], undefined, "no workspace header by default");

  // stop reasons and bad payloads
  const recognizeCase = async (json, expect, includes) => {
    upstream = (body) => ({ status: 200, json: { model: body.model, usage: {}, ...json } });
    const r = await worker.fetch(req("/recognize", { body: { image: "aGVsbG8=" } }), env);
    assert.equal(r.status, expect, `recognize case → ${expect}`);
    const j = await r.json();
    assert(j.message.includes(includes), j.message);
  };
  await recognizeCase({ stop_reason: "refusal", content: [] }, 422, "거부");
  await recognizeCase({ stop_reason: "max_tokens", content: [{ type: "text", text: "{" }] }, 422, "잘렸");
  await recognizeCase({ stop_reason: "end_turn", content: [{ type: "text", text: "not json" }] }, 502, "해석");
  // Opus 5.6: 스키마에 맞지 않은 답은 JSON 으로 읽혀도 버린다
  await recognizeCase({ stop_reason: "schema_enforcement_failed", content: [] }, 502, "다시 시도");
  await recognizeCase({ stop_reason: "schema_enforcement_failed", content: [{ type: "text", text: JSON.stringify({ words: [{ number: 1, english: "apple", korean: "사과", ipa: "", aliases: [], generated: false }], note: "" }) }] }, 502, "제대로 정리하지 못했습니다");
  await recognizeCase(
    { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ words: [], note: "사진이 흐립니다" }) }] },
    422,
    "흐립니다",
  );

  // Durable Object relay: Worker forwards through env.RELAY (pinned to North America); the object forwards to Anthropic
  upstream = okResponse;
  const relayCalls = [];
  const relayObject = new AnthropicRelay({}, env);
  const RELAY = {
    idFromName: (name) => "id:" + name,
    get: (id, opts) => {
      relayCalls.push({ id, opts });
      return { fetch: (url, init) => relayObject.fetch(new Request(url, init)) };
    },
  };
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const headers = Object.fromEntries(new Headers(init.headers));
    const body = JSON.parse(init.body);
    seen.push({ url: String(url), headers, body });
    const r = okResponse(body);
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
  };
  res = await worker.fetch(req("/ping", { body: {} }), { ...env, RELAY });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, model: "claude-opus-5-6" });
  assert.equal(relayCalls.length, 1, "relay used once");
  assert.equal(relayCalls[0].opts.locationHint, "wnam", "relay pinned to North America");
  assert.equal(seen.length, 1, "one upstream call via relay");
  assert.equal(seen[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(seen[0].headers["x-api-key"], "sk-ant-test", "relay forwards the key header");
  assert.equal(seen[0].headers["anthropic-beta"], "server-side-fallback-2026-07-01");
  assert.equal(seen[0].headers["x-app-passcode"], undefined, "relay never forwards the passcode");
  assert.equal(seen[0].body.model, "claude-opus-5-6");
  // relay failure falls back to a direct call
  seen.length = 0;
  res = await worker.fetch(req("/ping", { body: {} }), { ...env, RELAY: { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("relay down"); } }) } });
  assert.equal(res.status, 200, "falls back to direct fetch when relay fails");
  assert.equal(seen.length, 1);
  // region block from Anthropic is reported as temporary (503), not as a key problem
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { type: "forbidden", message: "Request not allowed" } }), { status: 403, headers: { "content-type": "application/json" } });
  res = await worker.fetch(req("/ping", { body: {} }), env);
  assert.equal(res.status, 503);
  assert((await res.json()).message.includes("지역"));
  // diag route needs no passcode and reports upstream status
  globalThis.fetch = async () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), { status: 401, headers: { "content-type": "application/json" } });
  res = await worker.fetch(new Request("https://ai.example.workers.dev/diag"), env);
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.upstreamStatus, 401);
  assert.equal(d.ok, true);
  assert.equal(d.relay, false);

  // network failure / timeout
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  res = await worker.fetch(req("/ping", { body: {} }), env);
  assert.equal(res.status, 504);
  assert.equal((await res.json()).error, "upstream_unreachable");
  globalThis.fetch = async () => {
    throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
  };
  res = await worker.fetch(req("/recognize", { body: { image: "aGVsbG8=" } }), env);
  assert.equal(res.status, 504);
  assert.equal((await res.json()).error, "upstream_timeout");

  // ---- 가족 기록함: /sync(가족·보호자 코드) → FamilyStore(Durable Object), /family(보호자 코드만) ----
  // Anthropic은 부르지 않는다(지금 globalThis.fetch 는 던지는 상태 그대로 둔다).
  const familyStorage = () => {
    const m = new Map();
    const copy = (v) => structuredClone(v);
    return {
      async get(k) {
        if (Array.isArray(k)) return new Map(k.filter((x) => m.has(x)).map((x) => [x, copy(m.get(x))])); // 여러 키: 있는 것만 Map
        return m.has(k) ? copy(m.get(k)) : undefined;
      },
      async put(k, v) {
        if (typeof k === "object") for (const [a, b] of Object.entries(k)) m.set(a, copy(b));
        else m.set(k, copy(v));
      },
      async delete(k) {
        if (Array.isArray(k)) return k.filter((x) => m.delete(x)).length;
        return m.delete(k);
      },
      async list({ prefix = "", start, end, reverse = false, limit } = {}) {
        // Durable Object storage.list 와 같은 뜻: start 포함·end 미포함, reverse 는 순서만 바꾼다(limit 는 그 순서로)
        let keys = [...m.keys()].filter((k) => k.startsWith(prefix) && (start === undefined || k >= start) && (end === undefined || k < end)).sort();
        if (reverse) keys.reverse();
        if (limit) keys = keys.slice(0, limit);
        return new Map(keys.map((k) => [k, copy(m.get(k))]));
      },
    };
  };
  const familyObject = new FamilyStore({ storage: familyStorage() }, { ...env, PARENT_PASSCODE: "parent-9999" });
  const FAMILY = { idFromName: (n) => "id:" + n, get: () => ({ fetch: (u, init) => familyObject.fetch(new Request(u, init)) }) };
  const fenv = { ...env, PARENT_PASSCODE: "parent-9999", FAMILY };
  const PARENT = { passcode: "parent-9999" };
  const child = { id: "11111111-2222-4333-8444-555555555555", name: " 하늘 " };
  const hoursAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();
  const POINTS_OFF = { enabled: false, rate: 10, balance: 0, earned: 0, redeemed: 0, today: 0, week: 0, streakDays: 0 }; // 포인트를 켜지 않은 아이의 요약
  const rec = (id, completedAt, extra = {}) => ({
    id, setName: "DAY04", mode: "en_ko", range: "121~130번", startedAt: completedAt, completedAt, total: 10, correct: 7, partial: false, activeMs: 65000,
    missed: [{ en: " authority ", ko: "권위", unknown: true }, { en: "devote", ko: "바치다" }, { en: "", ko: "x" }],
    ...extra,
  });
  const familyCase = async (p, opts, expect, includes) => {
    const r = await worker.fetch(req(p, opts), opts.env || fenv);
    assert.equal(r.status, expect, `${opts.method || "POST"} ${p} → ${expect}`);
    const j = await r.json();
    if (includes) assert(JSON.stringify(j).includes(includes), `${p}: ${JSON.stringify(j)}`);
    return j;
  };
  res = await worker.fetch(req("/family", { method: "OPTIONS" }), fenv);
  assert(res.headers.get("access-control-allow-methods").includes("DELETE"), "CORS allows GET/DELETE for the family routes");
  // 바인딩·코드·설정
  await familyCase("/sync", { body: { child }, env: { ...env } }, 500, "가족 기록함");
  await familyCase("/sync", { body: { child }, passcode: "nope" }, 401);
  await familyCase("/sync", { body: { child }, origin: "https://evil.example" }, 403);
  await familyCase("/sync", { body: { child }, env: { ...fenv, APP_PASSCODE: "" } }, 500, "APP_PASSCODE");
  await familyCase("/family", { method: "GET" }, 401, "보호자 코드"); // 가족 코드로는 읽을 수 없다
  await familyCase("/family", { method: "GET", ...PARENT, env: { ...fenv, PARENT_PASSCODE: "" } }, 500, "PARENT_PASSCODE");
  await familyCase("/family", { method: "POST", ...PARENT, body: {} }, 404);
  await familyCase("/sync", { method: "GET" }, 404);
  await familyCase("/family/short", { method: "GET", ...PARENT }, 404, "not_found");
  // 검증(하나라도 틀리면 전체 거절)
  await familyCase("/sync", { body: { child: { id: "short", name: "a" } } }, 400, "child.id");
  await familyCase("/sync", { body: { child: { ...child, name: "  " } } }, 400, "이름");
  await familyCase("/sync", { body: { child: { ...child, name: "가".repeat(21) } } }, 400, "20자");
  await familyCase("/sync", { body: { child, records: Array.from({ length: 101 }, (_, i) => rec("r" + i, hoursAgo(1))) } }, 400, "100개");
  await familyCase("/sync", { body: { child, records: [rec("bad", "not-a-date")] } }, 400, "시각");
  await familyCase("/sync", { body: { child, records: [rec("bad", hoursAgo(1), { correct: 11 })] } }, 400, "점수");
  await familyCase("/sync", { body: { child, records: [rec("bad", hoursAgo(1), { total: 0 })] } }, 400, "점수");
  await familyCase("/sync", { body: { child, records: [rec("bad", hoursAgo(1), { mode: "x" })] } }, 400, "시험 방식");
  await familyCase("/sync", { body: { child, records: [rec("bad id!", hoursAgo(1))] } }, 400, "기록 id");
  await familyCase("/sync", { body: { child, records: [rec("bad", hoursAgo(1), { missed: Array(201).fill({ en: "a", ko: "b" }) })] } }, 400, "틀린 단어");
  await familyCase("/sync", { body: { child, sets: "nope" } }, 400, "세트");
  await familyCase("/sync", { raw: "{" }, 400);
  await familyCase("/sync", { raw: JSON.stringify({ child, pad: "x".repeat(256 * 1024) }) }, 413);
  // 아이 등록만(기록 0개) → 목록에 나타난다
  data = await familyCase("/sync", { body: { child, sets: [{ name: "DAY04", count: 40 }, { name: "", count: 3 }] } }, 200);
  assert.deepEqual([data.ok, data.stored, data.trimmed], [true, 0, 0]);
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  assert.equal(data.children.length, 1);
  assert.equal(data.children[0].name, "하늘", "name trimmed");
  assert.deepEqual(data.children[0].sets, [{ name: "DAY04", count: 40 }]);
  assert.deepEqual(data.children[0].records, []);
  assert.equal(data.children[0].lastTestAt, null);
  // 기록 저장 → 최신순, 틀린 단어 정리, 14일 요약
  const r1 = rec("r1", hoursAgo(1)), r2 = rec("r2", hoursAgo(25), { partial: true, total: 5, correct: 3 });
  data = await familyCase("/sync", { body: { child, records: [r2, r1] } }, 200);
  assert.equal(data.stored, 2);
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  let c = data.children[0];
  assert.equal(c.lastTestAt, r1.completedAt);
  assert.deepEqual(c.sets, [{ name: "DAY04", count: 40 }], "sets kept when omitted");
  assert.deepEqual(c.records.map((r) => r.id), ["r1", "r2"], "newest first");
  assert.deepEqual(c.records[0].missed, [{ en: "authority", ko: "권위", unknown: true }, { en: "devote", ko: "바치다" }]);
  assert.equal(c.records[1].partial, true);
  assert.equal(c.records[0].activeMs, 65000);
  assert(typeof c.records[0].receivedAt === "string");
  const recent = Array.from({ length: 25 }, (_, i) => rec("recent" + i, hoursAgo(2 + i)));
  data = await familyCase("/sync", { body: { child, records: [...recent, rec("old", hoursAgo(24 * 30))] } }, 200);
  assert.equal(data.stored, 26);
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  c = data.children[0];
  assert.equal(c.records.length, 27, "summary = last 14 days when that is 20+ records");
  assert(!c.records.some((r) => r.id === "old"), "30-day-old record not in summary");
  assert.equal(c.records[0].id, "r1");
  data = await familyCase("/family/" + child.id, { method: "GET", ...PARENT }, 200);
  assert.equal(data.child.name, "하늘");
  assert.equal(data.records.length, 27, "detail = last 30 days by default");
  assert(!data.records.some((r) => r.id === "old") && data.records[0].id === "r1", "30-day-old record left for ‘more’, newest first");
  assert.deepEqual([data.recordCount, data.more], [28, true], "recordCount = every record, more = older ones exist");
  assert(Array.isArray(data.questions) && data.today && typeof data.today.date === "string", "questions and today unchanged");
  data = await familyCase("/family/" + child.id + "?days=31", { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.records.length, data.records[27].id, data.more], [28, "old", false], "days=31 reaches the old record, nothing more");
  data = await familyCase("/family/" + child.id + "?days=365&limit=5", { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.records.map((r) => r.id), data.recordCount, data.more], [["r1", "recent0", "recent1", "recent2", "recent3"], 28, true], "limit keeps the newest");
  for (const bad of ["days=0", "days=366", "days=abc", "days=1.5", "limit=0", "limit=501", "limit=-1", "limit=x"])
    await familyCase("/family/" + child.id + "?" + bad, { method: "GET", ...PARENT }, 400, bad.split("=")[0]);
  // GET /family?days=1~30 (기본 14): 아이별 요약 기록 창
  data = await familyCase("/family?days=1", { method: "GET", ...PARENT }, 200);
  assert(data.children[0].records.length >= 20 && data.children[0].records.length < 27 && data.children[0].records.every((r) => Date.parse(r.completedAt) > Date.now() - 86400000), "1-day window");
  data = await familyCase("/family?days=30", { method: "GET", ...PARENT }, 200);
  assert.equal(data.children[0].records.length, 27, "30-day window");
  assert.equal(data.children[0].recordCount, 28, "list shows the exact count too");
  await familyCase("/family?days=31", { method: "GET", ...PARENT }, 400, "days");
  await familyCase("/family?days=0", { method: "GET", ...PARENT }, 400, "days");
  // 같은 기록을 다시 보내면 덮어쓴다(중복 없음, 개수도 그대로)
  await familyCase("/sync", { body: { child, records: [rec("r1", r1.completedAt, { correct: 9 }), rec("r1b", hoursAgo(0.5))] } }, 200);
  data = await familyCase("/family/" + child.id + "?days=365", { method: "GET", ...PARENT }, 200);
  assert.equal(data.records.length, 29, "resend does not duplicate");
  assert.equal(data.recordCount, 29, "resend is not counted again, the new record is");
  assert.equal(data.records.find((r) => r.id === "r1").correct, 9, "resend overwrites");
  // ‘더 보기’ 페이지(보호자 코드만): before 이전(미포함) 최신순
  const page1 = await familyCase("/family/" + child.id + "/records?limit=10", { method: "GET", ...PARENT }, 200);
  assert.deepEqual([page1.records.length, page1.records[0].id, page1.more], [10, "r1b", true], "first page from the newest");
  assert(typeof page1.serverTime === "string", "serverTime on pages");
  const page2 = await familyCase("/family/" + child.id + "/records?before=" + encodeURIComponent(page1.records[9].completedAt) + "&limit=10", { method: "GET", ...PARENT }, 200);
  const page3 = await familyCase("/family/" + child.id + "/records?before=" + encodeURIComponent(page2.records[9].completedAt) + "&limit=10", { method: "GET", ...PARENT }, 200);
  const paged = [...page1.records, ...page2.records, ...page3.records].map((r) => r.id);
  assert.deepEqual([page2.more, page3.records.length, page3.more, new Set(paged).size, paged[28]], [true, 9, false, 29, "old"], "pages continue without overlap: " + paged.join(","));
  data = await familyCase("/family/" + child.id + "/records", { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.records.length, data.more], [29, false], "default page size 100");
  await familyCase("/family/" + child.id + "/records", { method: "GET" }, 401, "보호자 코드"); // 가족 코드로는 읽을 수 없다
  await familyCase("/family/" + child.id + "/records", { body: {}, ...PARENT }, 404, "not_found");
  await familyCase("/family/99999999-aaaa-4bbb-8ccc-dddddddddddd/records", { method: "GET", ...PARENT }, 404, "unknown_child");
  await familyCase("/family/" + child.id + "/records?before=nope", { method: "GET", ...PARENT }, 400, "before");
  await familyCase("/family/" + child.id + "/records?limit=0", { method: "GET", ...PARENT }, 400, "limit");
  await familyCase("/family/" + child.id + "/records?limit=501", { method: "GET", ...PARENT }, 400, "limit");
  // 옛 대략값 recordCount(다시 보낸 기록까지 셈)는 상세를 처음 볼 때 한 번 실제로 센다
  await familyObject.storage.put("child:" + child.id, { ...(await familyObject.storage.get("child:" + child.id)), recordCount: 57, recordCountExact: undefined });
  data = await familyCase("/family/" + child.id, { method: "GET", ...PARENT }, 200);
  assert.equal(data.recordCount, 29, "legacy approximate count recounted");
  assert.equal((await familyObject.storage.get("child:" + child.id)).recordCountExact, true, "recount remembered");
  // 보호자 코드는 /sync 에도, AI 요청에도 통한다
  await familyCase("/sync", { body: { child }, ...PARENT }, 200);
  globalThis.fetch = async (url, init) => {
    const r = okResponse(JSON.parse(init.body));
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
  };
  res = await worker.fetch(req("/ping", { body: {}, ...PARENT }), fenv);
  assert.equal(res.status, 200, "parent code accepted for AI routes");
  res = await worker.fetch(req("/ping", { body: {}, ...PARENT }), env);
  assert.equal(res.status, 401, "parent code unknown when PARENT_PASSCODE is unset");
  // 모르는 아이, 요청 제한 버킷, 저장소 장애
  await familyCase("/family/99999999-aaaa-4bbb-8ccc-dddddddddddd", { method: "GET", ...PARENT }, 404, "unknown_child");
  await familyCase("/family/99999999-aaaa-4bbb-8ccc-dddddddddddd", { method: "DELETE", ...PARENT }, 404, "unknown_child");
  limiter.keys.length = 0;
  limiter.allow = true;
  await familyCase("/sync", { body: { child }, env: { ...fenv, RATE_LIMITER: limiter } }, 200);
  await familyCase("/family/" + child.id, { method: "GET", ...PARENT, env: { ...fenv, RATE_LIMITER: limiter } }, 200);
  await familyCase("/family/" + child.id + "/records", { method: "GET", ...PARENT, env: { ...fenv, RATE_LIMITER: limiter } }, 200);
  assert(limiter.keys[0].startsWith("/sync:") && limiter.keys[1].startsWith("/family:") && limiter.keys[2].startsWith("/family:"), "family rate-limit buckets (pages share /family): " + limiter.keys.join(","));
  limiter.allow = false;
  await familyCase("/sync", { body: { child }, env: { ...fenv, RATE_LIMITER: limiter } }, 429);
  limiter.allow = true;
  await familyCase("/sync", { body: { child }, env: { ...fenv, FAMILY: { idFromName: () => "x", get: () => ({ fetch: async () => { throw Error("down"); } }) } } }, 503, "가족 기록함");
  // 상한: 아이당 5,000개를 넘으면 오래된 것부터 지운다
  let lastTrim = 0;
  for (let b = 0; b < 51; b++) {
    const bulk = Array.from({ length: 100 }, (_, i) => rec("bulk" + (b * 100 + i), hoursAgo(2000 + b * 100 + i)));
    const j = await familyCase("/sync", { body: { child, records: bulk } }, 200);
    lastTrim = j.trimmed;
  }
  assert(lastTrim > 0, "last bulk sync trimmed old records");
  // 기록 5,000개 아이의 상세 첫 응답은 200개 이하(보호자 앱이 받는 양), 전체 수는 recordCount
  data = await familyCase("/family/" + child.id, { method: "GET", ...PARENT }, 200);
  assert(data.records.length <= 200 && data.recordCount === 5000 && data.more === true, `detail of a 5,000-record child: ${data.records.length} records, recordCount ${data.recordCount}`);
  data = await familyCase("/family/" + child.id + "?days=365", { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.records.length, data.recordCount, data.more], [200, 5000, true], "a year of records is still capped at limit 200");
  // ‘더 보기’ 페이지로 끝까지 받으면 정확히 5,000개(겹침 없음): 오래된 bulk 는 지워지고 최근 것은 남는다
  const everything = [];
  let cursor = "", pages = 0, more = true;
  while (more && pages < 20) {
    const p = await familyCase("/family/" + child.id + "/records?limit=500" + (cursor ? "&before=" + encodeURIComponent(cursor) : ""), { method: "GET", ...PARENT }, 200);
    everything.push(...p.records);
    cursor = p.records[p.records.length - 1].completedAt;
    more = p.more;
    pages++;
  }
  assert.equal(everything.length, 5000, "capped at 5000 records per child");
  assert.equal(new Set(everything.map((r) => r.id)).size, 5000, "pages never overlap");
  assert(everything.some((r) => r.id === "old") && !everything.some((r) => r.id === "bulk5099"), "oldest bulk records dropped, newer kept");
  // 삭제(보호자만) → 목록에서 사라진다
  await familyCase("/family/" + child.id, { method: "DELETE" }, 401);
  data = await familyCase("/family/" + child.id, { method: "DELETE", ...PARENT }, 200);
  assert.equal(data.deleted, 5000);
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  assert.deepEqual(data.children, []);
  // 지운 아이 id로 온 기기의 /sync 는 404 unknown_child(되살리지 않음). 모르는 새 아이는 옛 앱 호환으로 그대로 만든다(아래 kid).
  await familyCase("/sync", { body: { child, records: [rec("ghost", hoursAgo(1))] } }, 404, "unknown_child");
  await familyCase("/settings/" + child.id, { method: "GET" }, 404, "unknown_child");
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  assert.deepEqual(data.children, [], "a deleted child is not re-created by a device sync");

  // ---- 오늘의 단어: 계획(plan)·교재 앵커·생성(복습+새 단어, 제외 규칙, 재요청)·완료 표시·크론 ----
  const kid = { id: "22222222-3333-4444-8555-666666666666", name: "한결" };
  const kstDate = (offsetDays = 0) => new Date(Date.now() + 9 * 3600000 + offsetDays * 86400000).toISOString().slice(0, 10);
  const today = kstDate(0), tomorrow = kstDate(1), day3 = kstDate(2), day4 = kstDate(3);
  const anthropicCalls = [];
  const candidateQueue = [];
  const relatedOf = {}; // 가짜 AI 가 붙이는 related(새 단어 → 찾아본 단어)
  const define = (en) => ({ english: en, ipa: "ˈ" + en, korean: en + "의 뜻", aliases: [en + "뜻", en + "뜻2"], related: relatedOf[en] || "" });
  const dailyMock = async (url, init) => {
    const body = JSON.parse(init.body);
    anthropicCalls.push(body);
    const content = body.messages[0].content;
    const review = (/복습 단어\(그대로 정의\): ([^\n]+)/.exec(content)?.[1] || "").split(",").map((s) => s.trim()).filter(Boolean);
    const count = Number(/새 단어 (\d+)개/.exec(content)?.[1] || 0);
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const fresh = candidateQueue.length ? candidateQueue.shift() : Array.from({ length: count }, (_, i) => "auto" + letters[anthropicCalls.length % 26] + letters[i % 26]); // 숫자 없는 가짜 단어(WORD_PATTERN 통과)
    const payload = { words: [...review.map(define), ...fresh.map(define)], note: "" };
    return new Response(
      JSON.stringify({ model: body.model, stop_reason: "end_turn", usage: {}, content: [{ type: "text", text: JSON.stringify(payload) }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  globalThis.fetch = dailyMock;
  // 아이 등록 + 교재 앵커 + 틀린 단어가 있는 기록
  await familyCase("/sync", {
    body: {
      child: kid,
      sets: [{ name: "중등 DAY05", count: 40 }],
      anchor: { setName: "중등 DAY05", words: ["authority", "devote", " evident ", "bad word!!", "authority"] },
      records: [rec("k1", hoursAgo(5), { missed: [{ en: "linger", ko: "남다" }, { en: "glimpse", ko: "흘끗 봄", unknown: true }] })],
    },
  }, 200);
  data = await familyCase("/family/" + kid.id, { method: "GET", ...PARENT }, 200);
  assert.deepEqual(data.child.anchor.words, ["authority", "devote", "evident"], "anchor cleaned and deduped");
  assert.equal(data.child.anchor.setName, "중등 DAY05");
  assert.deepEqual(data.levelAnchor, { source: "device", sets: ["중등 DAY05"], count: 3 }, "without server sets the device anchor is the level anchor");
  assert.deepEqual(data.child.plan, { enabled: false, level: "중2 상위권", dailyCount: 10, hour: 16, timeLimitSec: 0, setsLocked: false, remindHour: null, pointsEnabled: false, pointRate: 10, pointsSince: null }, "default plan");
  assert.equal(data.today.exists, false);
  await familyCase("/sync", { body: { child: kid, anchor: { words: "nope" } } }, 400, "anchor");
  // 빈 앵커(기기에 손대지 않은 예제 세트뿐)는 저장된 수준 기준을 지우고, 앵커를 아예 안 보내면 그대로 둔다
  await familyCase("/sync", { body: { child: kid, anchor: { setName: "", words: [] } } }, 200);
  data = await familyCase("/family/" + kid.id, { method: "GET", ...PARENT }, 200);
  assert.equal(data.child.anchor, undefined, "empty anchor clears the stored anchor");
  assert.deepEqual(data.levelAnchor, { source: "none", sets: [], count: 0 }, "no level anchor at all");
  await familyCase("/sync", { body: { child: kid, anchor: { setName: "중등 DAY05", words: ["authority", "devote", "evident"] } } }, 200);
  await familyCase("/sync", { body: { child: kid } }, 200);
  data = await familyCase("/family/" + kid.id, { method: "GET", ...PARENT }, 200);
  assert.deepEqual(data.child.anchor.words, ["authority", "devote", "evident"], "anchor kept when a sync carries none");
  // 계획이 꺼져 있으면 409
  await familyCase("/daily/" + kid.id, { method: "GET" }, 409, "plan_disabled");
  await familyCase("/daily/" + kid.id, { body: {} }, 409, "plan_disabled");
  // 계획 저장: 보호자만, 검증
  await familyCase("/family/" + kid.id + "/plan", { body: { enabled: true } }, 401, "보호자 코드");
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { dailyCount: 30 } }, 400, "5~20");
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { hour: 24 } }, 400, "0~23");
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { level: "  " } }, 400, "수준");
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { enabled: "yes" } }, 400, "enabled");
  await familyCase("/family/99999999-aaaa-4bbb-8ccc-dddddddddddd/plan", { ...PARENT, body: { enabled: true } }, 404, "unknown_child");
  data = await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { enabled: true, dailyCount: 5, level: " 고1·수능 기초 " } }, 200);
  assert.deepEqual([data.child.plan.enabled, data.child.plan.dailyCount, data.child.plan.level, data.child.plan.hour], [true, 5, "고1·수능 기초", 16]);
  // 문제당 제한 시간: 0(없음) 또는 5~120초. 아이 기기는 GET /settings 로 받아 간다(가족 코드).
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { timeLimitSec: 3 } }, 400, "5~120");
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { timeLimitSec: 200 } }, 400, "5~120");
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { timeLimitSec: "15" } }, 400, "5~120");
  data = await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { timeLimitSec: 15 } }, 200);
  assert.equal(data.child.plan.timeLimitSec, 15);
  assert.equal(data.child.plan.dailyCount, 5, "other plan fields kept");
  data = await familyCase("/settings/" + kid.id, { method: "GET" }, 200);
  assert.deepEqual(data, { childId: kid.id, name: "한결", timeLimitSec: 15, setsLocked: false, dailyEnabled: true, dailyHour: 16, remindHour: null, exam: null, points: POINTS_OFF }, "settings for the device");
  await familyCase("/settings/99999999-aaaa-4bbb-8ccc-dddddddddddd", { method: "GET" }, 404, "unknown_child");
  await familyCase("/settings/" + kid.id, { method: "GET", passcode: "nope" }, 401);
  await familyCase("/settings/" + kid.id, { method: "POST", body: {} }, 404);
  // 세트 수정 잠금: true/false 만 받고 다른 계획 항목은 그대로. 아이 기기는 /settings 로 받아 간다.
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { setsLocked: "yes" } }, 400, "true 또는 false");
  data = await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { setsLocked: true } }, 200);
  assert.deepEqual([data.child.plan.setsLocked, data.child.plan.timeLimitSec, data.child.plan.dailyCount], [true, 15, 5], "lock stored without touching the other plan fields");
  data = await familyCase("/settings/" + kid.id, { method: "GET" }, 200);
  assert.deepEqual(data, { childId: kid.id, name: "한결", timeLimitSec: 15, setsLocked: true, dailyEnabled: true, dailyHour: 16, remindHour: null, exam: null, points: POINTS_OFF }, "settings carry the lock to the device");
  data = await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { setsLocked: false } }, 200);
  assert.equal(data.child.plan.setsLocked, false, "lock released");
  await familyCase("/sync", { body: { child: kid, records: [rec("kt", hoursAgo(0.2), { total: 4, correct: 2, timeouts: 2, missed: [] })] } }, 200);
  data = await familyCase("/family/" + kid.id, { method: "GET", ...PARENT }, 200);
  assert.equal(data.records.find((r) => r.id === "kt").timeouts, 2, "timeouts kept on the record");
  await familyCase("/family/" + kid.id + "/plan", { ...PARENT, body: { timeLimitSec: 0 } }, 200);
  assert.equal(anthropicCalls.length, 0, "no Claude call so far");
  // 아직 없음 → 404 no_daily (옛 Worker의 not_found 와 구분)
  await familyCase("/daily/" + kid.id, { method: "GET" }, 404, "no_daily");
  // 생성: 복습 2개(linger, glimpse) + 새 단어 3개. 앵커(authority, devote)는 걸러진다.
  candidateQueue.push(["authority", "devote", "verdict", "thrive", "plead", "subtle"]);
  data = await familyCase("/daily/" + kid.id, { body: {} }, 200);
  assert.equal(anthropicCalls.length, 1, "one Claude call when candidates suffice");
  assert.equal(anthropicCalls[0].model, "claude-sonnet-5-5", "daily model default");
  assert(anthropicCalls[0].system.includes("daily English vocabulary quiz"), "daily prompt");
  assert(anthropicCalls[0].system.includes("Keep the part of speech") && !anthropicCalls[0].system.includes("stem forms"), "daily aliases keep the part of speech");
  assert.equal(anthropicCalls[0].output_config.format.type, "json_schema");
  const sentContent = anthropicCalls[0].messages[0].content;
  assert(
    sentContent.includes("학생 수준: 고1·수능 기초") && sentContent.includes("authority, devote, evident") &&
      sentContent.includes("복습 단어(그대로 정의): linger, glimpse") && sentContent.includes("새 단어 6개"),
    "prompt content: " + sentContent,
  );
  assert.equal(data.date, today);
  assert.deepEqual(data.words.map((w) => w.en), ["linger", "glimpse", "verdict", "thrive", "plead"], "review first, anchor words filtered");
  assert.deepEqual(data.words.map((w) => w.kind), ["review", "review", "new", "new", "new"]);
  assert.deepEqual(data.words.map((w) => w.id), [1, 2, 3, 4, 5]);
  assert.equal(data.words[0].ko, "linger의 뜻", "review word defined by the model");
  assert.deepEqual(data.words[2].aliases, ["verdict뜻", "verdict뜻2"]);
  assert.equal(data.level, "고1·수능 기초");
  assert.equal(data.model, "claude-sonnet-5-5");
  assert.equal(data.completed, undefined);
  // 같은 날 다시 요청하면 만들지 않고 그대로, 보호자 코드로 조회도 된다
  await familyCase("/daily/" + kid.id, { body: {} }, 200);
  assert.equal(anthropicCalls.length, 1, "no second generation for the same day");
  data = await familyCase("/daily/" + kid.id + "?date=" + today, { method: "GET", ...PARENT }, 200);
  assert.equal(data.words.length, 5);
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  let k = data.children.find((c) => c.id === kid.id);
  assert.deepEqual([k.today.exists, k.today.count, k.today.completed, k.plan.dailyCount], [true, 5, null, 5]);
  // 완료 표시: daily 날짜가 붙은 기록(중단 기록은 완료로 치지 않는다)
  const k2At = hoursAgo(0.5);
  await familyCase("/sync", { body: { child: kid, records: [rec("k2p", hoursAgo(0.7), { total: 2, correct: 1, partial: true, daily: today, missed: [] })] } }, 200);
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  assert.equal(data.children.find((c) => c.id === kid.id).today.completed, null, "partial record does not complete the daily quiz");
  await familyCase("/sync", { body: { child: kid, records: [rec("k2", k2At, { total: 5, correct: 4, daily: today, missed: [{ en: "plead", ko: "plead의 뜻" }] })] } }, 200);
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  assert.deepEqual(data.children.find((c) => c.id === kid.id).today.completed, { recordId: "k2", correct: 4, total: 5, completedAt: k2At });
  data = await familyCase("/family/" + kid.id, { method: "GET", ...PARENT }, 200);
  assert.equal(data.today.words.length, 5);
  assert.equal(data.today.completed.correct, 4);
  assert.equal(data.records.find((r) => r.id === "k2").daily, today, "daily date kept on the record");
  // 다음 날: 어제 틀린 plead 만 복습으로 다시 나온다. 어제 오늘의 단어에서 맞힌 linger·glimpse 는 3일 뒤에야 다시 나온다(맞힌 단어는 덜 나오게).
  // 이미 낸 단어(verdict, thrive)는 걸러지고 모자라면 한 번 더 요청한다
  candidateQueue.push(["verdict", "thrive", "plead", "wither"], ["forge", "ample", "dwell", "exert"]);
  anthropicCalls.length = 0;
  data = await familyCase("/daily/" + kid.id, { body: { date: tomorrow } }, 200);
  assert.equal(anthropicCalls.length, 2, "second call when the first batch was mostly used words");
  assert(anthropicCalls[0].messages[0].content.includes("새 단어 8개"), "first call asks 2× the need");
  assert(anthropicCalls[0].messages[0].content.includes("복습 단어(그대로 정의): plead\n"), "only the word missed yesterday is reviewed");
  assert(anthropicCalls[1].messages[0].content.includes("새 단어 6개"), "retry asks 2× the remaining need");
  assert(anthropicCalls[1].messages[0].content.includes("wither"), "already picked words are excluded in the retry");
  assert(anthropicCalls[0].messages[0].content.includes("최근에 이미 낸 단어(제외): "), "served words sent as avoid list");
  assert.deepEqual(data.words.map((w) => w.en), ["plead", "wither", "forge", "ample", "dwell"], "missed word first, words answered correctly yesterday wait");
  assert.deepEqual(data.words.map((w) => w.kind), ["review", "new", "new", "new", "new"]);
  // 거부 → 422 (저장되지 않음)
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ model: "m", stop_reason: "refusal", usage: {}, content: [] }), { status: 200, headers: { "content-type": "application/json" } });
  await familyCase("/daily/" + kid.id, { body: { date: day3 } }, 422, "거부");
  await familyCase("/daily/" + kid.id + "?date=" + day3, { method: "GET" }, 404, "no_daily");
  // 모자란 새 단어를 다시 요청(2회차)하다 실패(시간 초과·거부)해도 1회차에서 얻은 새 단어가 있으면 그것으로 저장한다
  // (아이 기기는 504 대신 오늘의 단어를 받고, 크론은 다음 시간에 AI를 또 부르지 않는다). 1회차부터 실패하면 저장하지 않는다.
  // 복습 대상: 아직 맞히지 못한 plead, 한 번 맞힌 지 3일이 넘은 linger·glimpse. 하루 5개의 4분의 1(2개)만 복습으로 내고 나머지는 채울 때 쓴다.
  const partialDay = kstDate(40), partialDay2 = kstDate(41), failDay = kstDate(42);
  const failSecond = (failure) => {
    let calls = 0;
    return async (url, init) => {
      if (++calls === 1) return dailyMock(url, init);
      anthropicCalls.push(JSON.parse(init.body));
      return failure();
    };
  };
  const timeoutError = () => {
    throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
  };
  anthropicCalls.length = 0;
  candidateQueue.push(["zephyr", "verdict", "lantern"]); // verdict 는 이미 낸 단어 → 쓸 수 있는 새 단어 2개, 새 단어 3개에 모자라 2회차
  globalThis.fetch = failSecond(timeoutError);
  data = await familyCase("/daily/" + kid.id, { body: { date: partialDay } }, 200);
  assert.equal(anthropicCalls.length, 2, "the second call was made and timed out");
  assert(anthropicCalls[1].messages[0].content.includes("새 단어 2개") && anthropicCalls[1].messages[0].content.includes("zephyr"), "retry asked for the rest");
  // 다시 요청할 때는 모자라면 채울 틀린 단어(최근 60일)의 뜻도 함께 묻는다. 실패했으니 뜻은 기록의 것을 쓴다.
  assert(anthropicCalls[1].messages[0].content.includes("복습 단어(그대로 정의): plead, linger, glimpse"), "retry also asks to define the spare missed words");
  assert(anthropicCalls[0].messages[0].content.includes("복습 단어(그대로 정의): plead, linger\n"), "words still due are reviewed 40 days later: the missed one first");
  assert.deepEqual(
    data.words.map((w) => [w.id, w.en, w.kind]),
    [[1, "plead", "review"], [2, "linger", "review"], [3, "glimpse", "review"], [4, "zephyr", "new"], [5, "lantern", "new"]],
    "first call's new words kept, the rest filled with missed words",
  );
  assert.deepEqual([data.words[2].ko, data.words[2].ipa, data.words[2].aliases], ["흘끗 봄", "", []], "filled word uses the meaning from the record when the retry failed");
  data = await familyCase("/daily/" + kid.id + "?date=" + partialDay, { method: "GET" }, 200);
  assert.deepEqual([data.words.length, data.date], [5, partialDay], "daily stored in full for the day");
  candidateQueue.push(["quiver"]);
  globalThis.fetch = failSecond(() => new Response(JSON.stringify({ model: "m", stop_reason: "refusal", usage: {}, content: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  data = await familyCase("/daily/" + kid.id, { body: { date: partialDay2 } }, 200);
  // 틀린 단어 3개로도 모자라면 오래전에 낸 단어를 그날의 뜻과 함께 다시 낸다. 가장 오래된 verdict·thrive(첫날)는 그날 맞힌 단어라 뒤로 밀리고,
  // 풀지 않은 단어 중 가장 오래된 wither(둘째 날)가 나온다(맞힌 단어는 덜 나오게).
  assert.deepEqual(data.words.map((w) => w.en), ["plead", "linger", "glimpse", "wither", "quiver"], "a refused retry keeps the first call's word and fills the rest");
  assert.deepEqual([data.words[3].kind, data.words[3].ko, data.words[3].aliases], ["review", "wither의 뜻", ["wither뜻", "wither뜻2"]], "old word comes back with its stored definition");
  assert.equal((await familyObject.storage.get("served:" + kid.id)).words.wither, partialDay2, "a reused old word is stamped with the new day");
  globalThis.fetch = async () => timeoutError();
  await familyCase("/daily/" + kid.id, { body: { date: failDay } }, 504, "upstream_timeout");
  await familyCase("/daily/" + kid.id + "?date=" + failDay, { method: "GET" }, 404, "no_daily");
  globalThis.fetch = dailyMock;
  data = await familyCase("/daily/" + kid.id, { body: { date: failDay } }, 200);
  assert.equal(data.words.length, 5, "made in full on the next try");
  // 하루 단어 수 채우기(2026-12-15): 낸 단어가 수백 개 쌓인 아이. 예전에는 AI 에게 최근 200개만 알려 줘서 제안이 대부분 버려지고 복습 3~4개만 남았다.
  const poolKid = { id: "44444444-3333-4444-8555-666666666666", name: "가득" };
  const usedDay = kstDate(-10), oldDay = kstDate(-90);
  const usedWords = Array.from({ length: 300 }, (_, i) => "used" + "abcdefghijklmnopqrstuvwxyz"[Math.floor(i / 26)] + "abcdefghijklmnopqrstuvwxyz"[i % 26]);
  const docWord = (en, i) => ({ id: i + 1, en, ko: en + " 옛뜻", ipa: "ˈ" + en, aliases: [en + "옛"], kind: "new" });
  await familyCase("/sync", { body: { child: poolKid } }, 200);
  await familyCase("/family/" + poolKid.id + "/plan", { ...PARENT, body: { enabled: true, dailyCount: 20 } }, 200);
  await familyObject.storage.put("served:" + poolKid.id, { words: { ...Object.fromEntries(usedWords.map((w) => [w, usedDay])), bygone: oldDay, ancient: oldDay, relic: oldDay } });
  await familyObject.storage.put("daily:" + poolKid.id + ":" + usedDay, { childId: poolKid.id, date: usedDay, words: usedWords.slice(0, 30).map(docWord) });
  await familyObject.storage.put("daily:" + poolKid.id + ":" + oldDay, { childId: poolKid.id, date: oldDay, words: ["bygone", "ancient", "relic"].map(docWord) });
  const avoidOf = (call) => (/최근에 이미 낸 단어\(제외\): ([^\n]+)/.exec(call.messages[0].content)?.[1] || "").split(", ");
  // 서버가 거르는 단어(최근 60일 안에 낸 300개)를 모두 알려 준다. 60일이 지난 단어(bygone)는 알려 주지 않고 새 단어로 다시 받는다.
  anthropicCalls.length = 0;
  candidateQueue.push(["bygone", ...usedWords.slice(0, 5), ...Array.from({ length: 19 }, (_, i) => "novel" + "abcdefghijklmnopqrs"[i])]);
  data = await familyCase("/daily/" + poolKid.id, { body: {} }, 200);
  assert.equal(anthropicCalls.length, 1, "one call is enough when the model knows every used word");
  assert.equal(anthropicCalls[0].messages[0].content.includes("새 단어 40개"), true, "asks 2× the daily count");
  assert.deepEqual([avoidOf(anthropicCalls[0]).length, avoidOf(anthropicCalls[0]).includes("usedll"), avoidOf(anthropicCalls[0]).includes("bygone")], [300, true, false], "avoid list = every word served in the last 60 days");
  assert.deepEqual([data.words.length, data.words[0].en, data.words[0].kind, data.words.filter((w) => w.kind === "new").length], [20, "bygone", "new", 20], "20 new words, a word older than 60 days comes back as new");
  assert(!data.words.some((w) => usedWords.includes(w.en)), "recently served words are still filtered");
  // AI 가 세 번 모두 이미 낸 단어만 제안해도 20개를 채운다: 가장 오래전에 낸 단어부터(뜻은 그날의 오늘의 단어에서), 다시 낸 단어는 오늘 날짜로
  anthropicCalls.length = 0;
  candidateQueue.push(usedWords.slice(0, 40), usedWords.slice(40, 80), usedWords.slice(80, 120));
  data = await familyCase("/daily/" + poolKid.id, { body: { date: tomorrow } }, 200);
  assert.equal(anthropicCalls.length, 3, "three attempts before giving up on new words");
  assert.equal(avoidOf(anthropicCalls[2]).length, 320, "retries carry the full avoid list (300 + yesterday's 20)");
  assert.deepEqual([data.words.length, data.words.filter((w) => w.kind === "review").length], [20, 20], "the daily count is kept with review words");
  assert.deepEqual(data.words.slice(0, 3).map((w) => [w.en, w.ko, w.ipa, w.aliases]), [["ancient", "ancient 옛뜻", "ˈancient", ["ancient옛"]], ["relic", "relic 옛뜻", "ˈrelic", ["relic옛"]], ["usedaa", "usedaa 옛뜻", "ˈusedaa", ["usedaa옛"]]], "oldest served words first, with their stored definitions");
  assert.deepEqual(data.words.map((w) => w.id), Array.from({ length: 20 }, (_, i) => i + 1));
  let pool = (await familyObject.storage.get("served:" + poolKid.id)).words;
  assert.deepEqual([pool.ancient, pool.usedaa, pool.usedbz], [tomorrow, tomorrow, usedDay], "reused words are stamped with the new day, the others keep theirs");
  // 다음 날은 다른 옛 단어로 채운다(같은 단어가 매일 돌아오지 않는다)
  candidateQueue.push(usedWords.slice(0, 40), usedWords.slice(0, 40), usedWords.slice(0, 40));
  data = await familyCase("/daily/" + poolKid.id, { body: { date: day3 } }, 200);
  assert.deepEqual(
    [data.words.length, data.words[0].en, data.words[12].en, data.words.some((w) => w.en === "ancient")],
    [20, "usedas", "bygone", false],
    "the next day fills with the next oldest words (12 left with a stored definition, then the first day's)",
  );
  // 수준 기준(2026-12-15): 서버에 세트가 있으면 최근에 고친 교재 세트 3개에서 20개씩 고르게. 찾아본 단어·복습·오늘의 단어 세트와 지운 세트는 기준이 아니다.
  assert(anthropicCalls[0].system.includes("center of a range") && anthropicCalls[0].system.includes("one step harder"), "level is a range in the prompt");
  assert(anthropicCalls[0].messages[0].content.includes("지금 공부 중인 단어: (없음)"), "no anchor without sets");
  const setWords = (stem) => Array.from({ length: 30 }, (_, i) => ({ id: i + 1, en: stem + "abcdefghijklmnopqrstuvwxyz"[Math.floor(i / 26)] + "abcdefghijklmnopqrstuvwxyz"[i % 26], ko: "뜻" }));
  const putSet = (id, name, stem, updatedAt, extra = {}) => familyObject.storage.put("set:" + poolKid.id + ":" + id, { id, name, words: setWords(stem), updatedAt, ...extra });
  await putSet("lookup", "찾아본 단어", "look", hoursAgo(1));
  await putSet("rv", "복습 12/1 (2)", "revi", hoursAgo(2));
  await putSet("dw", "오늘의 단어 12/3", "dail", hoursAgo(3));
  await putSet("gone", "중등 DAY09", "gone", hoursAgo(4), { deletedAt: hoursAgo(4) });
  await putSet("t3", "중등 DAY08", "trio", hoursAgo(5));
  await putSet("t2", "중등 DAY07", "duet", hoursAgo(6));
  await putSet("t1", "중등 DAY06", "solo", hoursAgo(7));
  await putSet("t0", "중등 DAY05", "zero", hoursAgo(8));
  anthropicCalls.length = 0;
  data = await familyCase("/daily/" + poolKid.id, { body: { date: day4 } }, 200);
  const anchorSent = (/지금 공부 중인 단어\(수준 기준, 제외\): ([^\n]+)/.exec(anthropicCalls[0].messages[0].content)?.[1] || "").split(", ");
  assert.deepEqual(
    [anchorSent.length, ...["trio", "duet", "solo", "zero", "look", "revi", "dail", "gone"].map((stem) => anchorSent.filter((w) => w.startsWith(stem)).length)],
    [60, 20, 20, 20, 0, 0, 0, 0, 0],
    "anchor = 20 words from each of the 3 most recent textbook sets: " + anchorSent.join(" "),
  );
  assert(anchorSent.includes("trioaa") && anchorSent.includes("triobc"), "anchor words are spread over the whole set");
  // 보호자 상세 응답의 levelAnchor = 실제로 쓰는 기준(세트 이름·수, 단어는 없음)
  assert.deepEqual((await familyCase("/family/" + poolKid.id, { method: "GET", ...PARENT }, 200)).levelAnchor, { source: "sets", sets: ["중등 DAY08", "중등 DAY07", "중등 DAY06"], count: 60 }, "detail carries the level anchor in use");
  assert.equal(data.words.length, 20);
  await familyCase("/family/" + poolKid.id, { method: "DELETE", ...PARENT }, 200);
  // 찾아본 단어와 복습 간격(2026-12-20): 하루 20개 = 복습 최대 5 + 찾아본 단어 최대 5 + 새 단어(절반쯤은 찾아본 단어와 비슷한 단어).
  const lookKid = { id: "66666666-7777-4888-8999-aaaaaaaaaaaa", name: "찾기" };
  const lookedUp = ["devote", "fragile", "harvest", "obscure", "yield", "brisk", "mend"]; // 찾은 순서(mend 가 가장 최근)
  await familyCase("/sync", { body: { child: lookKid, records: [rec("l1", hoursAgo(1), { missed: [{ en: "stale", ko: "상한" }] })] } }, 200);
  await familyCase("/family/" + lookKid.id + "/plan", { ...PARENT, body: { enabled: true, dailyCount: 20 } }, 200);
  await familyObject.storage.put("set:" + lookKid.id + ":lookup", {
    id: "lookup", name: "찾아본 단어", updatedAt: hoursAgo(1),
    words: [...lookedUp.map((en, i) => ({ id: i + 1, en, ko: en + " 찾은뜻", ipa: "ˌ" + en, hangul: "", aliases: [en + "찾"] })), { id: 8, en: "no meaning", ko: "" }],
  });
  Object.assign(relatedOf, { devotion: "Devote", delicate: "fragile", reap: "nothing" });
  const autoWords = (stem, n) => Array.from({ length: n }, (_, i) => stem + "abcdefghijklmnopqrstuvwxyz"[i]);
  candidateQueue.push(["devote", "devotion", "delicate", "reap", ...autoWords("fresh", 20)]);
  anthropicCalls.length = 0;
  data = await familyCase("/daily/" + lookKid.id, { body: {} }, 200);
  let lookContent = anthropicCalls[0].messages[0].content;
  assert(anthropicCalls[0].system.includes("looked up") && anthropicCalls[0].output_config.format.schema.properties.words.items.required.includes("related"), "lookup rule and related field in the daily prompt/schema");
  assert(lookContent.includes("학생이 최근에 찾아본 단어(제외, 비슷한 단어의 기준): mend, brisk, yield, obscure, harvest, fragile, devote\n"), "looked-up words sent newest first: " + lookContent);
  assert(lookContent.includes("새 단어 28개를 제안하세요. 그중 14개쯤은 찾아본 단어와 관련된 단어로 하세요."), "asks 2× the new words, half related");
  assert.deepEqual(data.words.map((w) => w.kind), ["review", ...Array(5).fill("lookup"), ...Array(14).fill("new")], "20 words = 1 review + 5 looked-up + 14 new");
  assert.deepEqual(data.words.slice(0, 6).map((w) => w.en), ["stale", "mend", "brisk", "yield", "obscure", "harvest"], "most recently looked-up words first");
  assert.deepEqual([data.words[1].ko, data.words[1].ipa, data.words[1].aliases], ["mend 찾은뜻", "ˌmend", ["mend찾"]], "looked-up word keeps the meaning from the set");
  assert.deepEqual(data.words.slice(6, 10).map((w) => [w.en, w.from]), [["devotion", "devote"], ["delicate", "fragile"], ["reap", undefined], ["fresha", undefined]], "related words carry the looked-up word they came from; the looked-up word itself is not a new word");
  assert.equal((await familyObject.storage.get("served:" + lookKid.id)).words.mend, today, "looked-up words are marked as served");
  // 오늘의 단어를 풀었다: mend·devotion 만 틀림 → 다음 날 복습은 그 둘뿐(맞힌 stale·찾아본 단어 4개는 3일 뒤), 남은 찾아본 단어 2개가 나온다
  await familyCase("/sync", { body: { child: lookKid, records: [rec("l2", hoursAgo(0.1), { total: 20, correct: 18, daily: today, missed: [{ en: "mend", ko: "mend 찾은뜻" }, { en: "devotion", ko: "devotion의 뜻" }] })] } }, 200);
  anthropicCalls.length = 0;
  data = await familyCase("/daily/" + lookKid.id, { body: { date: tomorrow } }, 200);
  lookContent = anthropicCalls[0].messages[0].content;
  assert.deepEqual(data.words.slice(0, 5).map((w) => [w.en, w.kind]), [["mend", "review"], ["devotion", "review"], ["fragile", "lookup"], ["devote", "lookup"], [data.words[4].en, "new"]], "missed words come back the next day, correct ones wait");
  assert.equal(data.words.length, 20);
  assert(lookContent.includes("비슷한 단어의 기준): fragile, devote, mend, brisk, yield, obscure, harvest\n"), "recently served looked-up words still guide related words");
  // 3일 뒤(둘째 날 것은 풀지 않음): 풀지 않은 찾아본 단어와 틀린 단어가 먼저, 그다음 한 번 맞힌 지 3일 된 단어. 복습은 하루 20개의 4분의 1(5개)까지
  data = await familyCase("/daily/" + lookKid.id, { body: { date: day4 } }, 200);
  assert.deepEqual(data.words.filter((w) => w.kind === "review").map((w) => w.en), ["fragile", "devote", "mend", "devotion", "stale"], "due words: unanswered and missed first, then words answered once 3 days ago");
  assert.deepEqual([data.words.length, data.words.filter((w) => w.kind === "lookup").length], [20, 0], "no looked-up words left to add");
  await familyCase("/family/" + lookKid.id, { method: "DELETE", ...PARENT }, 200);
  // 오늘 것 다시 만들기(보호자 코드 + remake): 가족 코드는 있던 것을 그대로 받고, 보호자 코드는 오늘 것을 새로 만들어 바꾼다(날짜는 언제나 오늘)
  globalThis.fetch = dailyMock;
  const beforeRemake = await familyCase("/daily/" + kid.id + "?date=" + today, { method: "GET" }, 200);
  assert.equal(beforeRemake.completed.correct, 4, "today's words were finished before the remake");
  anthropicCalls.length = 0;
  data = await familyCase("/daily/" + kid.id, { body: { remake: true } }, 200);
  assert.deepEqual([anthropicCalls.length, data.createdAt, data.remadeAt], [0, beforeRemake.createdAt, undefined], "the family code cannot remake");
  await new Promise((r) => setTimeout(r, 5));
  candidateQueue.push(["meadow", "harbor", "timber", "velvet"]);
  data = await familyCase("/daily/" + kid.id, { ...PARENT, body: { remake: true, date: tomorrow } }, 200);
  assert.equal(anthropicCalls.length, 1, "remake calls Claude again");
  assert.deepEqual([data.date, data.words.length, data.completed, data.remadeAt === data.createdAt, data.createdAt > beforeRemake.createdAt], [today, 5, undefined, true, true], "today's words replaced: " + JSON.stringify(data.words.map((w) => w.en)));
  assert(data.words.some((w) => w.en === "meadow" && w.kind === "new") && !data.words.some((w) => w.en === "verdict"), "new words in the remade quiz");
  const remade = data;
  // 다시 만들기 전에 끝낸 기록이 늦게(다시) 올라와도 새것의 완료로 치지 않는다. 그 뒤에 끝낸 기록은 친다.
  await familyCase("/sync", { body: { child: kid, records: [rec("k2", k2At, { total: 5, correct: 4, daily: today, missed: [{ en: "plead", ko: "plead의 뜻" }] })] } }, 200);
  data = await familyCase("/daily/" + kid.id + "?date=" + today, { method: "GET" }, 200);
  assert.equal(data.completed, undefined, "a record finished before the remake does not complete the new quiz");
  await new Promise((r) => setTimeout(r, 5));
  const k9At = new Date().toISOString();
  await familyCase("/sync", { body: { child: kid, records: [rec("k9", k9At, { total: 5, correct: 5, daily: today, missed: [] })] } }, 200);
  data = await familyCase("/daily/" + kid.id + "?date=" + today, { method: "GET" }, 200);
  assert.deepEqual(data.completed, { recordId: "k9", correct: 5, total: 5, completedAt: k9At }, "a record finished after the remake completes it");
  // 다시 만들다 실패하면 있던 것이 그대로 남는다
  globalThis.fetch = async () => timeoutError();
  await familyCase("/daily/" + kid.id, { ...PARENT, body: { remake: true } }, 504, "upstream_timeout");
  data = await familyCase("/daily/" + kid.id + "?date=" + today, { method: "GET" }, 200);
  assert.deepEqual([data.createdAt, data.words.length, data.completed.recordId], [remade.createdAt, 5, "k9"], "a failed remake keeps the current quiz");
  // 보호자 코드라도 remake 가 없으면 있던 것 그대로
  globalThis.fetch = dailyMock;
  anthropicCalls.length = 0;
  data = await familyCase("/daily/" + kid.id, { ...PARENT, body: {} }, 200);
  assert.deepEqual([anthropicCalls.length, data.createdAt], [0, remade.createdAt], "make-now without remake returns the existing quiz");
  // 크론: 계획 시각(16시 KST)이 지나면 1회 생성, 다시 돌려도 중복 없음, 시각 전이면 생성 안 함, 계획 꺼진 아이는 건너뜀
  globalThis.fetch = dailyMock;
  anthropicCalls.length = 0;
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const runCron = async (iso) => {
    pending.length = 0;
    await worker.scheduled({ scheduledTime: Date.parse(iso) }, fenv, ctx);
    await Promise.all(pending);
  };
  await runCron(day3 + "T07:00:00Z"); // 16:00 KST
  assert.equal(anthropicCalls.length, 1, "cron generated once for the enabled child");
  data = await familyCase("/daily/" + kid.id + "?date=" + day3, { method: "GET" }, 200);
  assert.equal(data.date, day3);
  await runCron(day3 + "T08:00:00Z");
  assert.equal(anthropicCalls.length, 1, "cron does not regenerate");
  await runCron(day4 + "T01:00:00Z"); // 10:00 KST, before the plan hour
  assert.equal(anthropicCalls.length, 1, "cron waits for the plan hour");
  await familyCase("/daily/" + kid.id + "?date=" + day4, { method: "GET" }, 404, "no_daily");
  const kid2 = { id: "33333333-3333-4444-8555-666666666666", name: "둘째" };
  await familyCase("/sync", { body: { child: kid2 } }, 200);
  await runCron(day4 + "T07:00:00Z");
  assert.equal(anthropicCalls.length, 2, "cron generated day4 for the enabled child only");
  await familyCase("/daily/" + kid2.id + "?date=" + day4, { method: "GET" }, 409, "plan_disabled");
  await worker.scheduled({ scheduledTime: Date.parse(day4 + "T07:00:00Z") }, { ...env }, ctx); // FAMILY 없음 → 조용히 종료
  // 삭제하면 오늘의 단어·이미 낸 단어도 지운다
  await familyCase("/family/" + kid.id, { method: "DELETE", ...PARENT }, 200);
  await familyCase("/daily/" + kid.id, { method: "GET" }, 404, "unknown_child");
  await familyCase("/family/" + kid2.id, { method: "DELETE", ...PARENT }, 200);

  // ---- 아이 코드·전용 링크: 보호자가 아이를 만들고(코드 발급) 아이 기기가 코드로 연결한다. 같은 아이의 두 기기는 한곳에 모인다. ----
  await familyCase("/family/children", { body: { name: "하늘" } }, 401, "보호자 코드");
  await familyCase("/family/children", { ...PARENT, body: { name: "  " } }, 400, "이름");
  await familyCase("/family/children", { ...PARENT, body: { name: "가".repeat(21) } }, 400, "이름");
  data = await familyCase("/family/children", { ...PARENT, body: { name: " 하늘 " } }, 200);
  const made = data.child;
  assert(/^[0-9a-f-]{36}$/.test(made.id) && /^\d{6}$/.test(made.joinCode) && made.name === "하늘" && made.createdBy === "parent", "child created with a 6-digit code: " + JSON.stringify(made));
  assert.deepEqual(made.devices, {});
  assert.equal(made.plan.enabled, false);
  await familyCase("/join", { body: { code: "12" } }, 400, "6자리");
  await familyCase("/join", { body: { code: "000000" } }, 404, "unknown_code");
  await familyCase("/join", { passcode: "nope", body: { code: made.joinCode } }, 401);
  const phone = { id: "aaaaaaaa-1111-4222-8333-444444444444", label: "iPhone" };
  const tablet = { id: "bbbbbbbb-1111-4222-8333-444444444444", label: " Android 태블릿 " };
  data = await familyCase("/join", { body: { code: made.joinCode.slice(0, 3) + " " + made.joinCode.slice(3), device: phone } }, 200);
  assert.deepEqual([data.childId, data.name, data.timeLimitSec, data.setsLocked], [made.id, "하늘", 0, false], "join returns the child id, the server name, the time limit and the lock (space in the code tolerated)");
  await familyCase("/join", { ...PARENT, body: { code: made.joinCode, device: tablet } }, 200); // 보호자 코드로도 연결된다
  await familyCase("/join", { body: { code: made.joinCode, device: { id: "bad id", label: "x" } } }, 200); // 잘못된 기기 정보는 무시
  data = await familyCase("/family/" + made.id, { method: "GET", ...PARENT }, 200);
  assert.deepEqual(Object.keys(data.child.devices).sort(), [phone.id, tablet.id].sort(), "both devices registered, invalid one ignored");
  assert.equal(data.child.devices[tablet.id].label, "Android 태블릿", "device label cleaned");
  // 기기의 앱 버전(선택): 형식이 맞으면 저장, 틀리면 버림, 보내지 않으면 알던 값을 둔다
  assert.equal(data.child.devices[phone.id].app, undefined, "no app version until the device sends one");
  await familyCase("/join", { body: { code: made.joinCode, device: { ...phone, app: "20261018-36" } } }, 200);
  await familyCase("/join", { body: { code: made.joinCode, device: { ...tablet, app: "<b>v1</b>" } } }, 200);
  data = await familyCase("/family/" + made.id, { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.child.devices[phone.id].app, data.child.devices[tablet.id].app], ["20261018-36", undefined], "app version stored, malformed one dropped");
  await familyCase("/join", { body: { code: made.joinCode, device: phone } }, 200);
  const withApp = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  assert.equal(withApp.children.find((x) => x.id === made.id).devices[phone.id].app, "20261018-36", "app version kept when not sent, listed for the parent");
  assert.equal(data.child.joinCode, made.joinCode);
  // 같은 아이의 두 기기에서 온 기록은 한곳에 모이고, 기기가 보낸 이름은 서버 이름을 덮어쓰지 않는다
  await familyCase("/sync", { body: { child: { id: made.id, name: "다른이름" }, device: phone, records: [rec("p1", hoursAgo(3), { awayCount: 2, awayMs: 5000 })] } }, 200);
  await familyCase("/sync", { body: { child: { id: made.id, name: "하늘" }, device: tablet, records: [rec("t1", hoursAgo(2))] } }, 200);
  data = await familyCase("/family/" + made.id, { method: "GET", ...PARENT }, 200);
  assert.equal(data.child.name, "하늘", "server name is authoritative");
  assert.deepEqual(data.records.map((r) => r.id), ["t1", "p1"], "records from both devices merged");
  assert.deepEqual([data.records[1].awayCount, data.records[1].awayMs, data.records[0].awayCount], [2, 5000, undefined], "away fields kept only when present");
  assert(data.child.devices[phone.id].lastSeenAt >= data.child.devices[phone.id].joinedAt, "lastSeenAt updated on sync");
  await familyCase("/sync", { body: { child: { id: made.id, name: "하늘" }, records: [rec("a1", hoursAgo(1), { aiPass: 2 }), rec("a2", hoursAgo(1), { aiPass: 0 })] } }, 200);
  data = await familyCase("/family/" + made.id, { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.records.find((r) => r.id === "a1").aiPass, data.records.find((r) => r.id === "a2").aiPass], [2, undefined], "aiPass kept only when present");
  // 이름 바꾸기·코드 새로 만들기(옛 코드는 무효)
  await familyCase("/family/" + made.id + "/name", { body: { name: "하늘이" } }, 401, "보호자 코드");
  await familyCase("/family/" + made.id + "/name", { ...PARENT, body: { name: "" } }, 400, "이름");
  data = await familyCase("/family/" + made.id + "/name", { ...PARENT, body: { name: "하늘이" } }, 200);
  assert.equal(data.child.name, "하늘이");
  data = await familyCase("/family/" + made.id + "/code", { ...PARENT }, 200);
  const newCode = data.child.joinCode;
  assert(/^\d{6}$/.test(newCode) && newCode !== made.joinCode, "new code issued");
  await familyCase("/join", { body: { code: made.joinCode, device: phone } }, 404, "unknown_code");
  data = await familyCase("/join", { body: { code: newCode, device: phone } }, 200);
  assert.equal(data.name, "하늘이", "join uses the renamed name");
  await familyCase("/family/99999999-aaaa-4bbb-8ccc-dddddddddddd/code", { ...PARENT }, 404, "unknown_child");
  // 목록에도 코드·기기가 나온다(보호자 전용 응답)
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  const listed = data.children.find((c) => c.id === made.id);
  assert.equal(listed.joinCode, newCode);
  assert.equal(Object.keys(listed.devices).length, 2);
  // 삭제하면 코드도 지워져 더 연결할 수 없다
  await familyCase("/family/" + made.id, { method: "DELETE", ...PARENT }, 200);
  await familyCase("/join", { body: { code: newCode } }, 404, "unknown_code");

  // ---- 세트 동기화: 아이 기기 POST /sets/<childId>(가족 코드), 보호자 /family/<childId>/sets ----
  const sid = (await familyCase("/family/children", { ...PARENT, body: { name: "세트아이" } }, 200)).child.id;
  const word = (id, en, ko) => ({ id, en, ko, ipa: "", hangul: "", aliases: [ko] });
  const setA = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "DAY 05", words: [word(161, "amend", "수정하다"), word(162, "alter", "바꾸다")], updatedAt: hoursAgo(5) };
  await familyCase("/sets/" + sid, { method: "GET" }, 404, "not_found");
  await familyCase("/sets/99999999-aaaa-4bbb-8ccc-dddddddddddd", { body: { sets: [] } }, 404, "unknown_child");
  await familyCase("/sets/" + sid, { body: { sets: [setA] }, passcode: "nope" }, 401);
  await familyCase("/sets/" + sid, { body: { sets: "x" } }, 400, "세트");
  await familyCase("/sets/" + sid, { body: { sets: [{ ...setA, name: " " }] } }, 400, "이름");
  await familyCase("/sets/" + sid, { body: { sets: [{ ...setA, words: [] }] } }, 400, "단어");
  await familyCase("/sets/" + sid, { body: { sets: [{ ...setA, words: [word(1, "a", "ㄱ"), word(1, "b", "ㄴ")] }] } }, 400, "겹치는");
  await familyCase("/sets/" + sid, { body: { sets: [{ ...setA, words: [word(1, "", "ㄱ")] }] } }, 400, "빈 단어");
  await familyCase("/sets/" + sid, { body: { sets: [{ ...setA, updatedAt: "nope" }] } }, 400, "시각");
  await familyCase("/sets/" + sid, { body: { known: [{ id: "bad id" }] } }, 400, "known");
  await familyCase("/sets/" + sid, { body: { deleted: [{ id: setA.id }] } }, 400, "deleted");
  // 기기 A 첫 동기화: 올리기 → 요약만 돌아온다
  let sr = await familyCase("/sets/" + sid, { body: { device: tablet, known: [{ id: setA.id, updatedAt: setA.updatedAt }], sets: [{ ...setA, name: " DAY 05 " }] } }, 200);
  assert.deepEqual(sr.summary.map((s) => [s.id, s.name, s.count, s.updatedAt]), [[setA.id, "DAY 05", 2, setA.updatedAt]], "summary after the first upload");
  assert.deepEqual([sr.sets, sr.deleted], [[], []], "uploader has nothing to pull");
  data = await familyCase("/family/" + sid, { method: "GET", ...PARENT }, 200);
  assert.deepEqual(data.child.sets, sr.summary, "child summary carries the set list");
  assert(data.child.devices[tablet.id], "device registered by the sets sync");
  // 기기 B(아무것도 모름): 세트 전체를 내려받는다
  sr = await familyCase("/sets/" + sid, { body: { device: phone, known: [], sets: [] } }, 200);
  assert.equal(sr.sets.length, 1, "new device pulls the set");
  assert.deepEqual([sr.sets[0].words[0].en, sr.sets[0].words[0].aliases, sr.sets[0].updatedAt], ["amend", ["수정하다"], setA.updatedAt], "pulled set keeps words and time");
  // 기기 B가 더 새 버전을 올리면 A가 받고, 오래된 버전을 올리면 무시하고 새 것을 돌려준다
  const newer = { ...setA, name: "DAY 05 (수정)", words: [...setA.words, word(163, "assess", "평가하다")], updatedAt: hoursAgo(1) };
  sr = await familyCase("/sets/" + sid, { body: { known: [{ id: setA.id, updatedAt: newer.updatedAt }], sets: [newer] } }, 200);
  assert.equal(sr.summary[0].count, 3, "newer version stored");
  sr = await familyCase("/sets/" + sid, { body: { known: [{ id: setA.id, updatedAt: setA.updatedAt }], sets: [{ ...setA, name: "옛날" }] } }, 200);
  assert.deepEqual([sr.sets.length, sr.sets[0].name, sr.summary[0].name], [1, "DAY 05 (수정)", "DAY 05 (수정)"], "older upload ignored, newer pulled");
  // 보호자: 목록(보호자 코드만)·보내기·보기·삭제
  await familyCase("/family/" + sid + "/sets", { method: "GET" }, 401, "보호자 코드");
  sr = await familyCase("/family/" + sid + "/sets", { method: "GET", ...PARENT }, 200);
  assert.deepEqual(sr.sets.map((s) => s.name), ["DAY 05 (수정)"], "parent list");
  await familyCase("/family/" + sid + "/sets", { ...PARENT, body: {} }, 400, "set");
  await familyCase("/family/" + sid + "/sets", { ...PARENT, body: { set: { name: "x", words: [] } } }, 400, "단어");
  sr = await familyCase("/family/" + sid + "/sets", { ...PARENT, body: { set: { name: " 보호자 세트 ", words: [word(1, " apple ", "사과"), word(2, "banana", "바나나")] } } }, 200);
  assert(/^[0-9a-f-]{36}$/.test(sr.set.id) && sr.set.name === "보호자 세트" && sr.set.count === 2 && sr.summary.length === 2, "parent upload: " + JSON.stringify(sr));
  const parentSetId = sr.set.id;
  sr = await familyCase("/family/" + sid + "/sets/" + parentSetId, { method: "GET", ...PARENT }, 200);
  assert.deepEqual([sr.set.words[0].en, sr.set.words[1].en, typeof sr.set.updatedAt], ["apple", "banana", "string"], "parent reads the set with words");
  await familyCase("/family/" + sid + "/sets/nope-id", { method: "GET", ...PARENT }, 404, "unknown_set");
  await familyCase("/family/99999999-aaaa-4bbb-8ccc-dddddddddddd/sets", { ...PARENT, body: { set: { name: "x", words: [word(1, "a", "ㄱ")] } } }, 404, "unknown_child");
  // 보호자가 같은 id로 다시 보내면 고쳐진다(수정 시각 갱신)
  const before = sr.set.updatedAt;
  await new Promise((r) => setTimeout(r, 5));
  sr = await familyCase("/family/" + sid + "/sets", { ...PARENT, body: { set: { id: parentSetId, name: "보호자 세트 2", words: [word(1, "apple", "사과")] } } }, 200);
  assert(sr.set.count === 1 && sr.set.updatedAt > before && sr.summary.length === 2, "parent edit replaces the set");
  // 아이 기기가 보호자 세트를 받고, 기기에서 지운 세트는 묘비로 남아 다른 기기에서도 지워진다
  sr = await familyCase("/sets/" + sid, { body: { known: [{ id: setA.id, updatedAt: newer.updatedAt }], sets: [] } }, 200);
  assert.deepEqual(sr.sets.map((s) => s.id), [parentSetId], "device pulls the parent set only");
  const pulledAt = sr.sets[0].updatedAt;
  sr = await familyCase("/sets/" + sid, { body: { known: [{ id: parentSetId, updatedAt: pulledAt }], sets: [], deleted: [{ id: setA.id, deletedAt: new Date().toISOString() }] } }, 200);
  assert.deepEqual([sr.summary.map((s) => s.id), sr.deleted, sr.sets], [[parentSetId], [], []], "deleting device: summary without the set");
  sr = await familyCase("/sets/" + sid, { body: { known: [{ id: setA.id, updatedAt: newer.updatedAt }, { id: parentSetId, updatedAt: "2000-01-01T00:00:00.000Z" }], sets: [] } }, 200);
  assert.deepEqual([sr.deleted, sr.sets.map((s) => s.id)], [[setA.id], [parentSetId]], "other device told to delete and given the newer parent set");
  // 지운 뒤에 다른 기기가 고친 세트는 살아난다(나중 시각 우선)
  sr = await familyCase("/sets/" + sid, { body: { known: [], sets: [{ ...newer, name: "되살림", updatedAt: new Date(Date.now() + 1000).toISOString() }] } }, 200);
  assert.deepEqual(sr.summary.map((s) => s.name).sort(), ["되살림", "보호자 세트 2"], "edit after delete wins");
  // 보호자 삭제 → 기기에서도 지워짐; 옛 앱의 /sync 세트 요약은 서버 요약을 덮어쓰지 못한다
  sr = await familyCase("/family/" + sid + "/sets/" + parentSetId, { method: "DELETE", ...PARENT }, 200);
  assert.deepEqual(sr.summary.map((s) => s.name), ["되살림"], "parent delete");
  await familyCase("/family/" + sid + "/sets/" + parentSetId, { method: "DELETE", ...PARENT }, 404, "unknown_set");
  sr = await familyCase("/sets/" + sid, { body: { known: [{ id: parentSetId, updatedAt: pulledAt }] } }, 200);
  assert.deepEqual(sr.deleted, [parentSetId], "device learns about the parent delete");
  await familyCase("/sync", { body: { child: { id: sid, name: "세트아이" }, sets: [{ name: "옛 앱", count: 40 }] } }, 200);
  data = await familyCase("/family/" + sid, { method: "GET", ...PARENT }, 200);
  assert.deepEqual(data.child.sets.map((s) => s.name), ["되살림"], "legacy /sync summary ignored once sets are synced");
  // 상한: 한 번에 50개 초과, 아이당 50개 초과
  const many = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ id: "many-" + (from + i), name: "s" + (from + i), words: [word(1, "a", "ㄱ")], updatedAt: hoursAgo(1) }));
  await familyCase("/sets/" + sid, { body: { sets: many(51) } }, 400, "50");
  await familyCase("/sets/" + sid, { body: { sets: many(49) } }, 200);
  await familyCase("/sets/" + sid, { body: { sets: many(1, 60) } }, 400, "too_many_sets");
  await familyCase("/family/" + sid + "/sets", { ...PARENT, body: { set: { name: "x", words: [word(1, "a", "ㄱ")] } } }, 400, "too_many_sets");
  // 문제 물어보기 질문 요약: 연결된 아이 id 를 보내면 사진 없이 요약만 남아 보호자 상세의 questions 로 보인다
  const savedFetch = globalThis.fetch; // 이 구간의 fetch 는 오늘의 단어 모의라 tutor 응답으로 잠시 바꾼다
  globalThis.fetch = async (url, init) => {
    const r = tutorJson(tutorData)(JSON.parse(init.body));
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
  };
  await familyCase("/tutor", { body: { image: "aGVsbG8=", kind: "grammar", question: "왜 aids 인가요?", child: { id: sid } } }, 200);
  await familyCase("/tutor", { body: { image: "aGVsbG8=", kind: "explain", child: { id: "99999999-aaaa-4bbb-8ccc-dddddddddddd" } } }, 200); // 모르는 아이여도 답은 준다
  await familyCase("/tutor", { body: { image: "aGVsbG8=", kind: "explain" } }, 200); // 연결 안 된 기기: 저장 없음
  data = await familyCase("/family/" + sid, { method: "GET", ...PARENT }, 200);
  assert.equal(data.questions.length, 1, "one question logged for the linked child");
  assert.deepEqual([data.questions[0].kind, data.questions[0].question, data.questions[0].problem, data.child.questionCount], ["grammar", "왜 aids 인가요?", "1번 3) 요지 고르기", 1], "question summary: " + JSON.stringify(data.questions[0]));
  assert(!JSON.stringify(data.questions[0]).includes("aGVsbG8=") && typeof data.questions[0].askedAt === "string", "no image stored");
  globalThis.fetch = savedFetch;
  // 아이를 지우면 세트·질문 키도 지워진다
  await familyCase("/family/" + sid, { method: "DELETE", ...PARENT }, 200);
  await familyCase("/sets/" + sid, { body: {} }, 404, "unknown_child");
  assert.equal([...(await familyObject.storage.list({ prefix: "set:" + sid + ":" })).keys()].length, 0, "set keys removed with the child");
  assert.equal([...(await familyObject.storage.list({ prefix: "q:" + sid + ":" })).keys()].length, 0, "question keys removed with the child");

  // ---- 포인트(docs/POINTS.md): /sync 가 처음 점수·행동에 따라 장부에 적고, 보호자가 교환·조정한다 ----
  {
    const realNow = Date.now;
    // 가짜 시계의 1일째: 지금보다 1시간 넘게 뒤의 한국 시각 낮 12시(켠 시각(pointsSince, 실제 시각)보다 뒤이고, 몇 분 전 기록이 자정을 넘나들지 않게)
    const base = (Math.floor((realNow() + 3600000 - 3 * 3600000) / 86400000) + 1) * 86400000 + 3 * 3600000;
    let dayNo = 0;
    const setDay = (n) => ((dayNo = n), (Date.now = () => base + n * 86400000));
    const at = (minutesAgo = 1) => new Date(base + dayNo * 86400000 - minutesAgo * 60000).toISOString();
    const kst = (iso) => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10);
    const kid = (await familyCase("/family/children", { ...PARENT, body: { name: "포인트" } }, 200)).child;
    const who = { id: kid.id, name: "포인트" };
    const planPath = "/family/" + kid.id + "/plan";
    const ptPath = "/family/" + kid.id + "/points";
    const syncP = async (...records) => (await familyCase("/sync", { body: { child: who, records } }, 200)).points;
    const kinds = (p) => p.earned.map((e) => [e.kind, e.points]);
    // 설정 검증·권한
    await familyCase(planPath, { ...PARENT, body: { pointsEnabled: "yes" } }, 400, "pointsEnabled");
    await familyCase(planPath, { ...PARENT, body: { pointRate: 7 } }, 400, "pointRate");
    await familyCase(planPath, { body: { pointsEnabled: true } }, 401, "보호자 코드");
    // 꺼져 있으면 /sync 응답에 포인트가 없고 요약은 꺼짐
    assert.equal(await syncP(rec("pt-off", hoursAgo(0.1))), undefined, "no points while disabled");
    let data = await familyCase("/settings/" + kid.id, { method: "GET" }, 200);
    assert.deepEqual(data.points, POINTS_OFF, "settings: points off");
    // 켜기: 다른 계획 항목 유지, 켠 시각 기록
    await familyCase(planPath, { ...PARENT, body: { timeLimitSec: 15 } }, 200);
    data = await familyCase(planPath, { ...PARENT, body: { pointsEnabled: true, pointRate: 20 } }, 200);
    assert.deepEqual([data.child.plan.pointsEnabled, data.child.plan.pointRate, data.child.plan.timeLimitSec, typeof data.child.plan.pointsSince], [true, 20, 15, "string"], "plan keeps other fields");
    assert.deepEqual([data.points.enabled, data.points.rate, data.points.balance], [true, 20, 0], "plan response carries the summary");
    // 켜기 전에 끝낸 시험은 적립하지 않는다
    let p = await syncP(rec("pt-before", hoursAgo(1)));
    assert.deepEqual([p.earned, p.balance], [[], 0], "records finished before enabling earn nothing");
    // 1일째: 세트 시험 처음 점수(9/10 → 90점 → 8P)
    setDay(0);
    p = await syncP(rec("pt-a1", at(30), { correct: 9, awayCount: 2, awayMs: 4000 }));
    assert.deepEqual(kinds(p), [["score", 8]], "first score 90 → 8P");
    assert.deepEqual([p.earned[0].setName, p.earned[0].mode, p.earned[0].score, p.earned[0].correct, p.earned[0].total, p.earned[0].recordId, p.earned[0].away, p.earned[0].day], ["DAY04", "en_ko", 90, 9, 10, "pt-a1", 2, kst(at(30))], "entry details (away flag kept)");
    assert.deepEqual([p.enabled, p.rate, p.balance, p.today, p.week, p.streakDays], [true, 20, 8, 8, 8, 1], "summary after the first award");
    // 같은 기록 다시 보내기·같은 세트 같은 방식 다시 풀기(100점이어도)는 없음
    p = await syncP(rec("pt-a1", at(30), { correct: 9 }), rec("pt-a2", at(20), { correct: 10 }));
    assert.deepEqual([p.earned, p.balance], [[], 8], "resent record and a retake of the same set+mode earn nothing");
    // 중단·10문제 미만·미래 시각은 없음, 다른 방식은 따로 처음(100점 → 10P)
    p = await syncP(
      rec("pt-part", at(19), { setName: "DAY05", partial: true }),
      rec("pt-short", at(18), { setName: "DAY06", total: 9, correct: 9 }),
      rec("pt-future", new Date(base + 10 * 60000).toISOString(), { setName: "DAY07" }),
      rec("pt-b1", at(17), { mode: "ko_en", correct: 10 }),
    );
    assert.deepEqual(kinds(p), [["score", 10]], "partial/short/future skipped, another mode counts");
    // 세트 시험은 하루 2개까지
    p = await syncP(rec("pt-c1", at(16), { setName: "DAY08", correct: 10 }));
    assert.deepEqual([p.earned, p.balance], [[], 18], "third set test of the day earns nothing");
    // 오늘의 단어: 문제 수 제한 없음, 처음 점수(5/5 → 10P) + 끝까지 +3, 다시 풀면 없음
    const today = kst(at(15));
    p = await syncP(rec("pt-d1", at(15), { setName: "오늘의 단어", total: 5, correct: 5, daily: today }));
    assert.deepEqual(kinds(p), [["score", 10], ["daily_done", 3]], "daily words: score + done");
    p = await syncP(rec("pt-d2", at(14), { setName: "오늘의 단어", total: 5, correct: 5, daily: today }));
    assert.deepEqual(p.earned, [], "daily words once a day");
    // 틀린 단어 다시 풀기: 하루 한 번 +2(점수 포인트 없음)
    p = await syncP(rec("pt-r1", at(13), { range: "오답 복습", total: 3, correct: 3, review: true }), rec("pt-r2", at(12), { range: "오답 복습", total: 3, correct: 3, review: true }));
    assert.deepEqual(kinds(p), [["review", 2]], "review once a day");
    // 보호자 종합 시험: 지금 그 시험일 때 한 번(7/10 → 4P) + 끝내기 +5
    await familyObject.storage.put("exam:" + kid.id, { id: "pt-exam-1", name: "종합 시험 12/20", words: [], createdAt: at(60) });
    p = await syncP(rec("pt-e0", at(11), { setName: "종합 시험 12/20", exam: "other-exam" }));
    assert.deepEqual(p.earned, [], "a different exam id earns nothing");
    p = await syncP(rec("pt-e1", at(10), { setName: "종합 시험 12/20", exam: "pt-exam-1" }));
    assert.deepEqual(kinds(p), [["score", 4], ["exam_done", 5]], "parent exam: score + done");
    p = await syncP(rec("pt-e2", at(9), { setName: "종합 시험 12/20", exam: "pt-exam-1", correct: 10 }));
    assert.deepEqual([p.earned, p.balance, p.today], [[], 42, 42], "parent exam once; 8+10+13+2+9 = 42");
    // 연속: 2일째(짧은 시험만 본 뒤 제대로 한 시험), 3일째에 +3
    setDay(1);
    p = await syncP(rec("pt-s2", at(5)));
    assert.deepEqual([kinds(p), p.streakDays, p.today, p.week], [[["score", 4]], 2, 4, 46], "day 2");
    setDay(2);
    p = await syncP(rec("pt-s3", at(5)));
    assert.deepEqual([kinds(p), p.streakDays], [[["score", 4], ["streak", 3]], 3], "3-day streak bonus");
    assert.equal(p.earned[1].streak, 3);
    p = await syncP(rec("pt-s3b", at(4), { mode: "ko_en" }));
    assert.deepEqual(kinds(p), [["score", 4]], "no second streak bonus the same day");
    // 4일 넘게 지난 기록은 적립하지 않는다(켠 뒤에 끝낸 것이어도)
    setDay(4);
    p = await syncP(rec("pt-late", new Date(base + 30 * 60000).toISOString(), { setName: "DAY09" }));
    assert.deepEqual(p.earned, [], "a record older than 3 days earns nothing");
    // 하루 빠져서(4일째 없음) 5일째부터 다시 1일 → 7일째에 3일 보너스를 다시
    p = await syncP(rec("pt-s5", at(5)));
    assert.deepEqual([kinds(p), p.streakDays], [[["score", 4]], 1], "streak restarts after a missed day");
    setDay(5);
    await syncP(rec("pt-s6", at(5)));
    for (let n = 6; n <= 10; n++) {
      setDay(n);
      p = await syncP(rec("pt-s" + (n + 1), at(5)));
      const want = n === 6 ? [["score", 4], ["streak", 3]] : n === 10 ? [["score", 4], ["streak", 7]] : [["score", 4]];
      assert.deepEqual(kinds(p), want, "streak day " + (n - 3));
    }
    assert.equal(p.streakDays, 7);
    const earnedTotal = 42 + 4 + 7 + 4 + 4 + 4 + 4 * 5 + 3 + 7; // 95
    assert.deepEqual([p.balance, p.earned.length], [earnedTotal, 2]);
    // 내역: 아이 기기(가족 코드)와 보호자, 최신순·페이지
    data = await familyCase("/points/" + kid.id + "?limit=2", { method: "GET" }, 200);
    assert.deepEqual([data.entries.map((e) => e.kind), data.more, data.points.balance], [["streak", "score"], true, earnedTotal], "newest first");
    const page2 = await familyCase("/points/" + kid.id + "?limit=2&before=" + encodeURIComponent(data.entries[1].id), { method: "GET" }, 200);
    assert(page2.entries.length === 2 && page2.entries[0].id < data.entries[1].id, "next page starts before the cursor");
    const all = await familyCase(ptPath + "?limit=200", { method: "GET", ...PARENT }, 200);
    assert.deepEqual([all.entries.length, all.more, all.entries.reduce((n, e) => n + e.points, 0)], [20, false, earnedTotal], "ledger sums to the balance");
    await familyCase("/points/" + kid.id + "?before=bad cursor!", { method: "GET" }, 400, "before");
    await familyCase("/points/" + kid.id + "?limit=0", { method: "GET" }, 400, "limit");
    await familyCase("/points/" + kid.id, { body: {} }, 404, "not_found");
    await familyCase("/points/99999999-aaaa-4bbb-8ccc-dddddddddddd", { method: "GET" }, 404, "unknown_child");
    await familyCase(ptPath, { method: "GET" }, 401, "보호자 코드");
    // 교환·조정: 보호자 코드만, 검증, 잔액
    await familyCase(ptPath, { body: { type: "redeem", points: 10 } }, 401, "보호자 코드");
    for (const [body, field] of [
      [{}, "type"], [{ type: "gift", points: 1 }, "type"], [{ type: "redeem", points: 0 }, "교환"], [{ type: "redeem", points: 1.5 }, "교환"],
      [{ type: "adjust", points: 0, note: "x" }, "조정"], [{ type: "adjust", points: 5 }, "사유"], [{ type: "adjust", points: 10001, note: "x" }, "조정"],
    ])
      await familyCase(ptPath, { ...PARENT, body }, 400, field);
    await familyCase(ptPath, { ...PARENT, body: { type: "redeem", points: earnedTotal + 1 } }, 400, "not_enough_points");
    data = await familyCase(ptPath, { ...PARENT, body: { type: "redeem", points: 50, note: " 현금 " } }, 200);
    assert.deepEqual([data.entry.kind, data.entry.points, data.entry.won, data.entry.rate, data.entry.note, data.points.balance, data.points.redeemed, data.points.earned], ["redeem", -50, 1000, 20, "현금", earnedTotal - 50, 50, earnedTotal], "redeem at the current rate");
    data = await familyCase(ptPath, { ...PARENT, body: { type: "adjust", points: 5, note: "방 정리 칭찬" } }, 200);
    assert.deepEqual([data.entry.kind, data.entry.points, data.entry.note, data.points.balance, data.points.today], ["adjust", 5, "방 정리 칭찬", earnedTotal - 45, 4 + 7], "adjust up (not counted as earned today)");
    data = await familyCase(ptPath, { ...PARENT, body: { type: "adjust", points: -10000, note: "바로잡기" } }, 200);
    assert.deepEqual([data.entry.points, data.points.balance], [-(earnedTotal - 45), 0], "adjust down stops at zero");
    await familyCase(ptPath, { ...PARENT, body: { type: "adjust", points: -1, note: "x" } }, 400, "not_enough_points");
    // 목록·상세·기기 설정·연결 응답의 요약
    data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
    assert.deepEqual(data.children.find((c) => c.id === kid.id).points, { enabled: true, rate: 20, balance: 0, earned: earnedTotal, redeemed: 50, today: 11, week: 4 * 7 + 3 + 7, streakDays: 7 }, "list item summary");
    data = await familyCase("/family/" + kid.id, { method: "GET", ...PARENT }, 200);
    assert.equal(data.points.streakDays, 7, "detail summary");
    data = await familyCase("/join", { body: { code: kid.joinCode, device: { id: "pt-device-0001", label: "태블릿" } } }, 200);
    assert.deepEqual([data.points.enabled, data.points.rate], [true, 20], "join carries the summary");
    // 이틀 뒤에는 연속이 끊긴 것으로 보인다
    setDay(12);
    data = await familyCase("/settings/" + kid.id, { method: "GET" }, 200);
    assert.deepEqual([data.points.streakDays, data.points.today], [0, 0], "streak shows 0 after a missed day");
    // 끄면 적립만 멈추고 잔액·내역은 남는다. 다시 켜면 그때부터
    await familyCase(ptPath, { ...PARENT, body: { type: "adjust", points: 30, note: "선물" } }, 200);
    await familyCase(planPath, { ...PARENT, body: { pointsEnabled: false } }, 200);
    assert.equal(await syncP(rec("pt-x1", at(5))), undefined, "disabled again → no award");
    data = await familyCase("/points/" + kid.id, { method: "GET" }, 200);
    assert.deepEqual([data.points.enabled, data.points.balance, data.entries[0].note], [false, 30, "선물"], "balance and ledger stay while disabled");
    data = await familyCase(ptPath, { ...PARENT, body: { type: "redeem", points: 30 } }, 200);
    assert.equal(data.points.balance, 0, "redeem works while disabled");
    Date.now = realNow;
    // 아이를 지우면 장부·요약도 지운다
    await familyCase("/family/" + kid.id, { method: "DELETE", ...PARENT }, 200);
    assert.deepEqual([[...(await familyObject.storage.list({ prefix: "pt:" + kid.id + ":" })).keys()].length, await familyObject.storage.get("points:" + kid.id)], [0, undefined], "ledger removed with the child");
  }

  // ---- 보호자가 보내는 종합 시험: POST·DELETE /family/<childId>/exam(보호자 코드) → /settings·/join·상세의 exam, /sync 의 exam 으로 완료 표시 ----
  const ekid = (await familyCase("/family/children", { ...PARENT, body: { name: "시험아이" } }, 200)).child;
  const echild = { id: ekid.id, name: "시험아이" };
  const examPath = "/family/" + ekid.id + "/exam";
  await familyCase(examPath, { body: { count: 10 } }, 401, "보호자 코드");
  await familyCase(examPath, { method: "GET", ...PARENT }, 404, "not_found");
  await familyCase("/family/99999999-aaaa-4bbb-8ccc-dddddddddddd/exam", { ...PARENT, body: { count: 10 } }, 404, "unknown_child");
  for (const [body, field] of [
    [{}, "count"], [{ count: 4 }, "count"], [{ count: 101 }, "count"], [{ count: 10.5 }, "count"], [{ count: "10" }, "count"],
    [{ count: 10, pick: "often" }, "pick"], [{ count: 10, setIds: [] }, "setIds"], [{ count: 10, setIds: ["bad id"] }, "setIds"], [{ count: 10, setIds: "exam-set-1" }, "setIds"],
  ])
    await familyCase(examPath, { ...PARENT, body }, 400, field);
  await familyCase(examPath, { ...PARENT, body: { count: 10 } }, 400, "no_words"); // 아직 세트가 없다
  // 세트 두 개(Amend 가 두 세트에 겹침) + 기록: amend 3번, alter 2번(더 최근), assess 2번, apple 1번 틀림(중단 기록도 센다)
  const eSet1 = { id: "exam-set-1", name: "DAY 05", words: [word(161, "amend", "수정하다"), word(162, "alter", "바꾸다"), word(163, "assess", "평가하다"), word(164, "adopt", "채택하다")] };
  const eSet2 = { id: "exam-set-2", name: "과일", words: [word(1, "apple", "사과"), word(2, "Amend", "고치다"), word(3, "banana", "바나나"), word(4, "cherry", "체리")] };
  for (const set of [eSet1, eSet2]) await familyCase("/family/" + ekid.id + "/sets", { ...PARENT, body: { set } }, 200);
  const miss = (...ens) => ens.map((en) => ({ en, ko: "뜻" }));
  await familyCase("/sync", {
    body: {
      child: echild,
      records: [
        rec("m1", hoursAgo(50), { missed: miss("amend", "assess", "apple") }),
        rec("m2", hoursAgo(40), { missed: miss("AMEND", "assess") }),
        rec("m3", hoursAgo(30), { partial: true, missed: miss("amend", "alter") }),
        rec("m4", hoursAgo(20), { missed: miss("alter") }),
      ],
    },
  }, 200);
  let exam = (await familyCase(examPath, { ...PARENT, body: { count: 5 } }, 200)).exam; // pick 기본 = 자주 틀린 단어 먼저
  assert.deepEqual(
    exam.words.slice(0, 4).map((w) => [w.en, w.missed, w.setId]),
    [["amend", 3, "exam-set-1"], ["alter", 2, "exam-set-1"], ["assess", 2, "exam-set-1"], ["apple", 1, "exam-set-2"]],
    "most-missed first, ties → most recently missed: " + JSON.stringify(exam.words),
  );
  assert(["adopt", "banana", "cherry"].includes(exam.words[4].en) && exam.words[4].missed === 0, "the rest fills up (Amend from the 2nd set is a duplicate)");
  assert.deepEqual(
    [exam.pick, exam.setCount, exam.missedWords, exam.words.length, /^[0-9a-f-]{36}$/.test(exam.id), /^종합 시험 \d{1,2}\/\d{1,2}$/.test(exam.name), exam.completed],
    ["missed", 2, 4, 5, true, true, undefined],
    "exam summary: " + JSON.stringify({ ...exam, words: undefined }),
  );
  assert.deepEqual(Object.keys(exam.words[0]).sort(), ["aliases", "en", "hangul", "id", "ipa", "ko", "missed", "setId"], "exam word = set word + setId + missed");
  assert.deepEqual((await familyCase("/settings/" + ekid.id, { method: "GET" }, 200)).exam, exam, "device settings carry the exam");
  assert.deepEqual((await familyCase("/family/" + ekid.id, { method: "GET", ...PARENT }, 200)).exam, exam, "parent detail shows the exam");
  assert.equal((await familyCase("/join", { body: { code: ekid.joinCode } }, 200)).exam.id, exam.id, "join carries the exam");
  // 고른 세트만(모르는 id 는 무시)·무작위·전부 / 세트별 골고루 / 고른 세트가 없으면 거절
  exam = (await familyCase(examPath, { ...PARENT, body: { count: 100, setIds: ["exam-set-2", "nope-set"], pick: "random" } }, 200)).exam;
  assert.deepEqual([exam.words.map((w) => w.en).sort(), exam.setCount, exam.pick], [["Amend", "apple", "banana", "cherry"], 1, "random"], "only the chosen set, every word");
  exam = (await familyCase(examPath, { ...PARENT, body: { count: 6, pick: "even" } }, 200)).exam;
  assert.deepEqual(exam.words.map((w) => w.setId), ["exam-set-1", "exam-set-2", "exam-set-1", "exam-set-2", "exam-set-1", "exam-set-2"], "even alternates the sets");
  await familyCase(examPath, { ...PARENT, body: { count: 5, setIds: ["nope-set"] } }, 400, "no_words");
  // 완료 표시: 그 시험 id 의 완료 기록 중 가장 먼저 끝낸 것(중단·다른 시험 id 는 무시), 기록에는 exam 이 남는다
  const t3 = rec("t3", hoursAgo(1), { exam: exam.id, total: 6, correct: 5 });
  await familyCase("/sync", { body: { child: echild, records: [rec("t1", hoursAgo(3), { exam: "other-exam" }), rec("t2", hoursAgo(2), { exam: exam.id, partial: true, total: 6, correct: 2 }), t3, rec("bad", hoursAgo(1), { exam: "bad id!" })] } }, 200);
  let examNow = (await familyCase("/settings/" + ekid.id, { method: "GET" }, 200)).exam;
  assert.deepEqual(examNow.completed, { recordId: "t3", correct: 5, total: 6, completedAt: t3.completedAt }, "first full completion marked");
  await familyCase("/sync", { body: { child: echild, records: [rec("t4", hoursAgo(0.5), { exam: exam.id, total: 6, correct: 6 })] } }, 200);
  assert.equal((await familyCase("/settings/" + ekid.id, { method: "GET" }, 200)).exam.completed.recordId, "t3", "a later retry keeps the first result");
  const t0 = rec("t0", hoursAgo(4), { exam: exam.id, total: 6, correct: 4 });
  await familyCase("/sync", { body: { child: echild, records: [t0] } }, 200); // 오프라인이던 기기가 더 먼저 끝낸 기록을 늦게 올림
  assert.equal((await familyCase("/settings/" + ekid.id, { method: "GET" }, 200)).exam.completed.recordId, "t0", "an earlier completion replaces it");
  const examRecords = (await familyCase("/records/" + ekid.id, { method: "GET" }, 200)).records;
  assert.deepEqual([examRecords.find((r) => r.id === "t3").exam, examRecords.find((r) => r.id === "bad").exam], [exam.id, undefined], "exam id kept on records (bad ids dropped)");
  // 거두기(보호자 코드만, 없어도 ok) → 아이 기기에서 사라짐. 아이를 지우면 시험도 지워진다.
  await familyCase(examPath, { method: "DELETE" }, 401, "보호자 코드");
  await familyCase(examPath, { method: "DELETE", ...PARENT }, 200);
  assert.equal((await familyCase("/settings/" + ekid.id, { method: "GET" }, 200)).exam, null, "exam removed");
  await familyCase(examPath, { method: "DELETE", ...PARENT }, 200);
  await familyCase(examPath, { ...PARENT, body: { count: 5 } }, 200);
  await familyCase("/family/" + ekid.id, { method: "DELETE", ...PARENT }, 200);
  assert.equal(await familyObject.storage.get("exam:" + ekid.id), undefined, "exam key removed with the child");
  await familyCase(examPath, { method: "DELETE", ...PARENT }, 404, "unknown_child");

  // ---- 기록 복원: 아이 기기가 GET /records/<childId>(가족 코드)로 서버 사본을 내려받는다(since 이후 오름차순 또는 최신순, 최대 500개) ----
  const rid = (await familyCase("/family/children", { ...PARENT, body: { name: "복원아이" } }, 200)).child.id;
  const rchild = { id: rid, name: "복원아이" };
  const at = (h) => new Date(Date.parse("2026-10-01T00:00:00Z") + h * 3600000).toISOString();
  await familyCase("/sync", { body: { child: rchild, records: [rec("x3", at(3)), rec("x1", at(1), { daily: "2026-10-01", aiPass: 1, awayCount: 1, awayMs: 2000 }), rec("x2", at(2), { partial: true, timeouts: 1 })] } }, 200);
  await familyCase("/records/" + rid, { method: "GET", passcode: "nope" }, 401);
  await familyCase("/records/" + rid, { body: {} }, 404, "not_found"); // POST는 없다
  await familyCase("/records/short", { method: "GET" }, 404, "not_found");
  await familyCase("/records/99999999-aaaa-4bbb-8ccc-dddddddddddd", { method: "GET" }, 404, "unknown_child");
  await familyCase("/records/" + rid + "?since=nope", { method: "GET" }, 400, "since");
  await familyCase("/records/" + rid, { method: "GET", env: { ...fenv, APP_PASSCODE: "" } }, 500, "APP_PASSCODE");
  await familyCase("/records/" + rid, { method: "GET", origin: "https://evil.example" }, 403);
  let rr = await familyCase("/records/" + rid, { method: "GET" }, 200);
  assert.deepEqual(rr.records.map((r) => r.id), ["x3", "x2", "x1"], "newest first without since");
  assert.equal(rr.more, false);
  assert(typeof rr.serverTime === "string" && Number.isFinite(Date.parse(rr.serverTime)), "serverTime");
  assert.deepEqual(
    [rr.records[2].daily, rr.records[2].aiPass, rr.records[2].awayCount, rr.records[1].partial, rr.records[1].timeouts, rr.records[0].missed, rr.records[0].total, rr.records[0].correct],
    ["2026-10-01", 1, 1, true, 1, [{ en: "authority", ko: "권위", unknown: true }, { en: "devote", ko: "바치다" }], 10, 7],
    "compact records returned as stored: " + JSON.stringify(rr.records),
  );
  rr = await familyCase("/records/" + rid + "?limit=2", { method: "GET" }, 200);
  assert.deepEqual([rr.records.map((r) => r.id), rr.more], [["x3", "x2"], true], "limit with more");
  rr = await familyCase("/records/" + rid + "?since=" + encodeURIComponent(at(1)) + "&limit=2", { method: "GET" }, 200);
  assert.deepEqual([rr.records.map((r) => r.id), rr.more], [["x1", "x2"], true], "ascending from since (inclusive)");
  rr = await familyCase("/records/" + rid + "?since=" + encodeURIComponent(at(2)) + "&limit=2", { method: "GET" }, 200);
  assert.deepEqual([rr.records.map((r) => r.id), rr.more], [["x2", "x3"], false], "next page from the last completedAt");
  rr = await familyCase("/records/" + rid + "?since=" + encodeURIComponent("2026-10-01T09:00:00+09:00") + "&limit=9999", { method: "GET" }, 200); // 09:00 KST = 00:00Z → 전부, limit 상한 500
  assert.deepEqual(rr.records.map((r) => r.id), ["x1", "x2", "x3"], "since normalized to ISO, limit capped");
  rr = await familyCase("/records/" + rid + "?since=" + encodeURIComponent(at(4)), { method: "GET" }, 200);
  assert.deepEqual([rr.records, rr.more], [[], false], "nothing after the newest record");
  rr = await familyCase("/records/" + rid, { method: "GET", ...PARENT }, 200); // 보호자 코드로도 읽을 수 있다
  assert.equal(rr.records.length, 3);
  // 보호자 ‘더 보기’ 경계: before 는 미포함, ISO 로 맞춘 뒤 비교한다(아이 기기 복원 경로 /records 와 따로)
  rr = await familyCase("/family/" + rid + "/records?before=" + encodeURIComponent(at(3)), { method: "GET", ...PARENT }, 200);
  assert.deepEqual([rr.records.map((r) => r.id), rr.more], [["x2", "x1"], false], "before is exclusive");
  rr = await familyCase("/family/" + rid + "/records?before=" + encodeURIComponent(at(3)) + "&limit=1", { method: "GET", ...PARENT }, 200);
  assert.deepEqual([rr.records.map((r) => r.id), rr.more], [["x2"], true], "page of one with more");
  rr = await familyCase("/family/" + rid + "/records?before=" + encodeURIComponent("2026-10-01T11:00:00+09:00"), { method: "GET", ...PARENT }, 200); // 11:00 KST = 02:00Z
  assert.deepEqual(rr.records.map((r) => r.id), ["x1"], "before normalized to ISO");
  rr = await familyCase("/family/" + rid + "/records?before=" + encodeURIComponent(at(1)), { method: "GET", ...PARENT }, 200);
  assert.deepEqual([rr.records, rr.more], [[], false], "nothing before the oldest record");
  rr = await familyCase("/family/" + rid + "/records?before=" + encodeURIComponent(at(9)), { method: "GET", ...PARENT }, 200);
  assert.equal(rr.records[0].daily === undefined && rr.records[2].daily, "2026-10-01", "compact records as stored on pages");
  limiter.keys.length = 0;
  limiter.allow = true;
  await familyCase("/records/" + rid, { method: "GET", env: { ...fenv, RATE_LIMITER: limiter } }, 200);
  assert(limiter.keys[0].startsWith("/records:"), "records has its own rate-limit bucket: " + limiter.keys[0]);
  await familyCase("/family/" + rid, { method: "DELETE", ...PARENT }, 200);
  await familyCase("/records/" + rid, { method: "GET" }, 404, "unknown_child");
  await familyCase("/family/" + rid + "/records", { method: "GET", ...PARENT }, 404, "unknown_child");

  // ---- 연속 학습(streakDays·streakLastDay): 아이 항목의 ‘시험 본 날’(한국 날짜)로 목록 14일·상세 30일 창보다 긴 연속도 센다 ----
  // 중단 기록만 있는 날도 이어진 것으로 본다(보호자 앱 computeStats 와 같다). 하루라도 빈 날이 있으면 거기서 끊긴다.
  const kstMinute = (offsetDays, minute = 1) => new Date(Date.parse(kstDate(offsetDays) + "T00:00:00+09:00") + minute * 60000).toISOString(); // 그 한국 날짜의 0시 N분
  const streakKid = { id: "33333333-4444-4555-8666-777777777777", name: "연속" };
  const streakRecs = [
    ...Array.from({ length: 45 }, (_, i) => rec("st" + i, kstMinute(-i), { missed: [] })), // 오늘부터 45일
    rec("st0b", kstMinute(0, 2), { missed: [] }), // 같은 날 두 번
    rec("stp", kstMinute(-45), { partial: true, missed: [] }), // 중단 기록뿐인 날 → 46일째
    rec("stold", kstMinute(-47), { missed: [] }), // 하루(-46) 빈 날 앞은 세지 않는다
  ];
  await familyCase("/sync", { body: { child: streakKid, records: streakRecs } }, 200);
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  let sk = data.children.find((c) => c.id === streakKid.id);
  assert.deepEqual([sk.streakDays, sk.streakLastDay, "studyDays" in sk, sk.records.length], [46, kstDate(0), false, 20], "streak counted past the 14-day list window, no day list in the response");
  data = await familyCase("/family/" + streakKid.id, { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.child.streakDays, data.child.streakLastDay, "studyDays" in data.child, data.records.length], [46, kstDate(0), false, 31], "detail: same streak past its 30-day window");
  await familyCase("/sync", { body: { child: streakKid, records: streakRecs.slice(0, 3) } }, 200); // 다시 보낸 기록
  data = await familyCase("/family/" + streakKid.id + "/plan", { ...PARENT, body: { timeLimitSec: 0 } }, 200);
  assert.deepEqual([data.child.streakDays, "studyDays" in data.child], [46, false], "plan response carries the streak, resends change nothing");
  assert.equal((await familyObject.storage.get("child:" + streakKid.id)).studyDays.length, 47, "study days kept on the child entry");
  // 어제까지 이어진 아이: streakLastDay 가 어제(오늘 안 봐도 끊기지 않았는지는 앱이 판단한다)
  const yKid = { id: "55555555-6666-4777-8888-999999999999", name: "어제" };
  await familyCase("/sync", { body: { child: yKid, records: [rec("y1", kstMinute(-1)), rec("y2", kstMinute(-2)), rec("y4", kstMinute(-4))] } }, 200);
  data = await familyCase("/family/" + yKid.id, { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.child.streakDays, data.child.streakLastDay], [2, kstDate(-1)], "streak up to yesterday");
  // 이 규칙 전에 만든 아이(studyDays 없음): 처음 볼 때 저장된 기록으로 한 번 채우고, 그 뒤로는 /sync 가 더한다
  const oldKid = "44444444-5555-4666-8777-888888888888";
  await familyObject.storage.put("child:" + oldKid, { id: oldKid, name: "옛아이", createdAt: hoursAgo(24 * 40), updatedAt: hoursAgo(24 * 20), sets: [], recordCount: 3, recordCountExact: true, devices: {} });
  for (const i of [0, 1, 2]) await familyObject.storage.put("rec:" + oldKid + ":" + kstMinute(-20 - i) + ":o" + i, rec("o" + i, kstMinute(-20 - i)));
  await familyCase("/sync", { body: { child: { id: oldKid, name: "옛아이" } } }, 200); // 기록 없는 /sync 는 날짜 목록을 만들지 않는다
  assert.equal((await familyObject.storage.get("child:" + oldKid)).studyDays, undefined, "no partial day list before the backfill");
  data = await familyCase("/family", { method: "GET", ...PARENT }, 200);
  sk = data.children.find((c) => c.id === oldKid);
  assert.deepEqual([sk.streakDays, sk.streakLastDay], [3, kstDate(-20)], "old child backfilled from its records");
  assert.equal((await familyObject.storage.get("child:" + oldKid)).studyDays.length, 3, "backfill stored once");
  await familyCase("/sync", { body: { child: { id: oldKid, name: "옛아이" }, records: [rec("o-today", kstMinute(0))] } }, 200);
  data = await familyCase("/family/" + oldKid, { method: "GET", ...PARENT }, 200);
  assert.deepEqual([data.child.streakDays, data.child.streakLastDay], [1, kstDate(0)], "a new day after a gap starts again");
  data = await familyCase("/family/children", { ...PARENT, body: { name: "새아이" } }, 200);
  assert.deepEqual([data.child.streakDays, data.child.streakLastDay, "studyDays" in data.child], [0, null, false], "a new child starts at 0");
  for (const id of [streakKid.id, yKid.id, oldKid, data.child.id]) await familyCase("/family/" + id, { method: "DELETE", ...PARENT }, 200);

  // ---- 알림(2B, Web Push): 키·구독 검증·코드 역할·VAPID 서명·aes128gcm 암호화·트리거 4종(daily·reminder·finish·summary)·만료 정리 ----
  // 암호화와 서명은 이 테스트가 받는 기기 쪽에서 Node WebCrypto 로 직접 복호화·검증한다(Worker 구현을 확인하는 유일한 자동 검증).
  const nodeCrypto = require("crypto");
  const { subtle } = nodeCrypto.webcrypto;
  const b64u = (buf) => Buffer.from(buf).toString("base64url");
  const vapidPair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const VAPID_PUBLIC = b64u(await subtle.exportKey("raw", vapidPair.publicKey));
  const VAPID_PRIVATE = (await subtle.exportKey("jwk", vapidPair.privateKey)).d;
  const VAPID_SUBJECT = "https://hongtaehwa.github.io/daily-vocab/";
  const vapidVerifyKey = nodeCrypto.createPublicKey({ key: await subtle.exportKey("jwk", vapidPair.publicKey), format: "jwk" });
  const PUSH_HOST = "https://push.example.test";
  const browsers = new Map(); // endpoint → 가짜 브라우저(기기 키 쌍 + auth)
  const newBrowser = async (path) => {
    const pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const raw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
    const auth = new Uint8Array(nodeCrypto.randomBytes(16));
    const b = { pair, raw, auth, subscription: { endpoint: PUSH_HOST + path, keys: { p256dh: b64u(raw), auth: b64u(auth) } } };
    browsers.set(b.subscription.endpoint, b);
    return b;
  };
  const hkdfNode = async (salt, ikm, info, len) =>
    new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), len * 8));
  // RFC 8291/8188 복호화(받는 기기 쪽): salt(16) | rs(4) | idlen(1) | 보낸 쪽 임시 공개 키 | 암호문 → 평문 JSON
  const decryptPush = async (b, body) => {
    const salt = body.slice(0, 16);
    const rs = Buffer.from(body.slice(16, 20)).readUInt32BE(0);
    const idlen = body[20];
    const asPublic = body.slice(21, 21 + idlen);
    assert.deepEqual([rs, idlen, asPublic[0]], [4096, 65, 4], "aes128gcm header: rs 4096, keyid = uncompressed P-256 point");
    const asKey = await subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: asKey }, b.pair.privateKey, 256));
    const ikm = await hkdfNode(b.auth, shared, Buffer.concat([Buffer.from("WebPush: info\0"), b.raw, asPublic]), 32);
    const cek = await hkdfNode(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdfNode(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
    const aes = await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
    const plain = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce }, aes, body.slice(21 + idlen)));
    let end = plain.length - 1;
    while (end > 0 && plain[end] === 0) end--;
    assert.equal(plain[end], 2, "last-record delimiter 0x02");
    return JSON.parse(Buffer.from(plain.slice(0, end)).toString("utf8"));
  };
  // VAPID: Authorization "vapid t=<JWT>, k=<공개 키>" → ES256(raw r||s) 서명을 공개 키로 검증, aud·exp·sub
  const checkVapid = (authorization, endpoint) => {
    const m = /^vapid t=([^,\s]+), k=([A-Za-z0-9_-]+)$/.exec(authorization || "");
    assert(m, "vapid authorization header: " + authorization);
    assert.equal(m[2], VAPID_PUBLIC, "k = VAPID public key");
    const [h, p, s] = m[1].split(".");
    assert(nodeCrypto.verify("sha256", Buffer.from(h + "." + p), { key: vapidVerifyKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")), "JWT signature verifies with the VAPID public key");
    assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    const now = Date.now() / 1000;
    assert(claims.aud === new URL(endpoint).origin && claims.sub === VAPID_SUBJECT && claims.exp > now + 11.9 * 3600 && claims.exp <= now + 12 * 3600 + 5, "JWT claims: " + JSON.stringify(claims));
  };
  // 푸시 서비스 모의: PUSH_HOST 로 가는 요청을 기록하고 상태를 돌려준다(기본 201, "throw" 면 네트워크 오류). 나머지는 오늘의 단어 Anthropic 모의.
  // "hold" 이면 응답을 멈춰 두었다가 heldPushes 의 함수를 부를 때 201 로 돌려준다(느린 푸시 서비스).
  const pushLog = [];
  const pushStatus = new Map();
  const heldPushes = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith(PUSH_HOST)) return dailyMock(url, init);
    pushLog.push({ endpoint: String(url), headers: init.headers, body: new Uint8Array(init.body) });
    const status = pushStatus.get(String(url)) ?? 201;
    if (status === "throw") throw new TypeError("fetch failed");
    if (status === "hold") return new Promise((resolve) => heldPushes.push(() => resolve(new Response(null, { status: 201 }))));
    return new Response(null, { status });
  };
  // FamilyStore 가 응답 뒤로 미룬 알림(시험 마침·오늘의 단어 도착, state.waitUntil 로 알려 줌)이 끝날 때까지 기다린 뒤 보낸 수를 센다.
  const pushBg = [];
  const settlePush = async () => {
    while (pushBg.length) await Promise.allSettled(pushBg.splice(0));
  };
  const pushed = async () => {
    await settlePush();
    return pushLog.length;
  };
  // 보낸 푸시를 열어 본다: {endpoint, headers, msg}. 매번 서명·암호화를 검증한다.
  const sentSince = async (n) =>
    settlePush().then(() => Promise.all(
      pushLog.slice(n).map(async (e) => {
        checkVapid(e.headers.authorization, e.endpoint);
        assert(e.headers["content-encoding"] === "aes128gcm" && e.headers["content-type"] === "application/octet-stream" && e.headers.urgency === "normal", "push headers: " + JSON.stringify({ ...e.headers, authorization: "…" }));
        assert(!Buffer.from(e.body).toString("utf8").includes("매일") && !Buffer.from(e.body).toString("utf8").includes("title"), "body is encrypted");
        return { endpoint: e.endpoint, headers: e.headers, msg: await decryptPush(browsers.get(e.endpoint), e.body) };
      }),
    ));
  // 로그에 endpoint·키가 남지 않는지 본다(상태 코드만)
  const errorLines = [];
  const realError = console.error;
  console.error = (...args) => {
    errorLines.push(args.map(String).join(" "));
    realError(...args);
  };
  const pushStore = new FamilyStore({ storage: familyStorage(), waitUntil: (p) => pushBg.push(p) }, { ...env, PARENT_PASSCODE: "parent-9999", VAPID_PUBLIC_KEY: VAPID_PUBLIC, VAPID_PRIVATE_KEY: VAPID_PRIVATE, VAPID_SUBJECT });
  const penv = {
    ...fenv,
    VAPID_PUBLIC_KEY: VAPID_PUBLIC,
    VAPID_PRIVATE_KEY: VAPID_PRIVATE,
    VAPID_SUBJECT,
    FAMILY: { idFromName: (n) => "id:" + n, get: () => ({ fetch: (u, init) => pushStore.fetch(new Request(u, init)) }) },
  };
  const pcase = (p, opts, expect, includes) => familyCase(p, { ...opts, env: opts.env || penv }, expect, includes);
  const kstAt = (date, hh, mm = 0) => new Date(Date.parse(`${date}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+09:00`)).toISOString();
  const runPushCron = async (date, hour) => {
    const pend = [];
    await worker.scheduled({ scheduledTime: Date.parse(kstAt(date, hour)) }, penv, { waitUntil: (p) => pend.push(p) });
    await Promise.all(pend);
  };
  const pushKeys = async (prefix) => [...(await pushStore.storage.list({ prefix })).keys()];
  const pause = () => new Promise((r) => setTimeout(r, 3));

  // 키: 미설정 Worker 는 /push/… 모두 503 push_unconfigured(다른 기능은 그대로), 설정되면 가족·보호자 코드로 공개 키
  data = await familyCase("/push/key", { method: "GET" }, 503, "push_unconfigured");
  assert(data.message.includes("알림 서버가 아직 준비되지 않았어요"), "unconfigured message: " + data.message);
  await familyCase("/push/subscribe", { body: {} }, 503, "push_unconfigured");
  await familyCase("/push/test", { body: {} }, 503, "push_unconfigured");
  await pcase("/push/key", { method: "GET", env: { ...penv, VAPID_PRIVATE_KEY: "short" } }, 503, "형식");
  await pcase("/push/key", { method: "GET", env: { ...penv, VAPID_PUBLIC_KEY: "" } }, 503, "push_unconfigured");
  data = await pcase("/push/key", { method: "GET" }, 200);
  assert.deepEqual(data, { publicKey: VAPID_PUBLIC }, "public key for the family code");
  await pcase("/push/key", { method: "GET", ...PARENT }, 200);
  await pcase("/push/key", { method: "GET", passcode: "nope" }, 401);
  await pcase("/push/key", { body: {} }, 404, "not_found");
  await pcase("/push/subscribe", { method: "GET" }, 404, "not_found");
  await pcase("/push/other", { body: {} }, 404, "not_found");
  limiter.keys.length = 0;
  limiter.allow = true;
  await pcase("/push/key", { method: "GET", env: { ...penv, RATE_LIMITER: limiter } }, 200);
  assert(limiter.keys[0].startsWith("/push:"), "push has its own rate-limit bucket: " + limiter.keys[0]);

  // 보호자 구독(보호자 코드만): 기본 kinds 모두 켬·요약 21시. 아이가 아직 없으면 저녁 요약은 보내지 않는다.
  const devP = { id: "parent-phone-1", label: "iPhone" };
  const bP = await newBrowser("/sub/parent-1");
  const parentSub = (b, device, extra = {}) => ({ role: "parent", device, subscription: b.subscription, ...extra });
  await pcase("/push/subscribe", { body: parentSub(bP, devP) }, 401, "보호자 코드"); // 가족 코드로는 보호자 구독을 만들 수 없다
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bP, devP, { summaryHour: 24 }) }, 400, "summaryHour");
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bP, devP, { kinds: { finish: "yes" } }) }, 400, "kinds");
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bP, devP) }, 200);
  let stored = await pushStore.storage.get("push:parent:" + devP.id);
  assert.deepEqual([stored.endpoint, stored.kinds, stored.summaryHour, stored.failures, stored.label], [bP.subscription.endpoint, { finish: true, summary: true }, 21, 0, "iPhone"], "parent subscription stored");
  const D0 = kstDate(9), D1 = kstDate(10), D2 = kstDate(11), D3 = kstDate(12), D4 = kstDate(13);
  await runPushCron(D0, 21);
  assert.equal((await pushed()), 0, "no summary without children");
  // 테스트 알림(보호자): VAPID 서명·암호화·헤더를 실제로 풀어 확인
  await pcase("/push/test", { body: { role: "parent", device: devP } }, 401, "보호자 코드");
  data = await pcase("/push/test", { ...PARENT, body: { role: "parent", device: devP } }, 200);
  assert.deepEqual(data, { ok: true, status: 201 });
  let got = await sentSince(0);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].msg, { title: "🔔 알림이 잘 와요", body: "매일 영단어 알림 설정이 끝났어요", url: "./parent.html#/settings", tag: "test" }, "decrypted test push");
  assert.deepEqual([got[0].endpoint, got[0].headers.ttl, got[0].headers.topic], [bP.subscription.endpoint, "300", "test"], "test push TTL and topic");
  assert((await pushStore.storage.get("push:parent:" + devP.id)).lastOkAt, "lastOkAt after a delivered push");
  await pcase("/push/test", { ...PARENT, body: { role: "parent", device: { id: "unknown-device-1" } } }, 404, "no_subscription");

  // 아이 기기 구독(가족 코드): 검증 → 저장 → 테스트 알림
  const pkid = (await pcase("/family/children", { ...PARENT, body: { name: "용한" } }, 200)).child;
  const pkid2 = (await pcase("/family/children", { ...PARENT, body: { name: "한나" } }, 200)).child;
  const devA = { id: "child-phone-a1", label: "iPhone" }, devB = { id: "child-tablet-b1", label: "Android 태블릿" };
  const bA = await newBrowser("/sub/child-a"), bA2 = await newBrowser("/sub/child-a2");
  const childSub = (b, device = devA, extra = {}) => ({ role: "child", childId: pkid.id, device, subscription: b.subscription, ...extra });
  await pcase("/push/subscribe", { body: { ...childSub(bA), role: "x" } }, 400, "role");
  await pcase("/push/subscribe", { body: { ...childSub(bA), childId: undefined } }, 400, "childId");
  await pcase("/push/subscribe", { body: { ...childSub(bA), device: { id: "bad id" } } }, 400, "device.id");
  for (const bad of [
    { endpoint: "http://push.example.test/sub/x" },
    { endpoint: PUSH_HOST + "/" + "x".repeat(1000) },
    { endpoint: "not a url" },
    { keys: { p256dh: "short", auth: bA.subscription.keys.auth } },
    { keys: { p256dh: "A" + bA.subscription.keys.p256dh.slice(1), auth: bA.subscription.keys.auth } }, // 0x04(비압축 점)로 시작하지 않음
    { keys: { p256dh: bA.subscription.keys.p256dh, auth: "!".repeat(22) } },
    { keys: { p256dh: bA.subscription.keys.p256dh, auth: bA.subscription.keys.auth + "AAAA" } },
  ])
    await pcase("/push/subscribe", { body: { ...childSub(bA), subscription: { ...bA.subscription, ...bad } } }, 400, "알림");
  await pcase("/push/subscribe", { body: { ...childSub(bA), childId: "99999999-aaaa-4bbb-8ccc-dddddddddddd" } }, 404, "unknown_child");
  await pcase("/push/subscribe", { body: childSub(bA), passcode: "nope" }, 401);
  await pcase("/push/subscribe", { body: { ...childSub(bA), subscription: { ...bA.subscription, keys: { p256dh: bA.subscription.keys.p256dh + "=", auth: bA.subscription.keys.auth + "==" } } } }, 200); // 패딩 있는 base64url 도 받는다
  await pcase("/push/subscribe", { body: childSub(bA) }, 200);
  let n = (await pushed());
  data = await pcase("/push/test", { body: { role: "child", childId: pkid.id, device: devA } }, 200);
  got = await sentSince(n);
  assert.deepEqual([got.length, got[0].endpoint, got[0].msg.url, got[0].msg.title], [1, bA.subscription.endpoint, "./", "🔔 알림이 잘 와요"], "child test push decrypted");
  // 같은 기기가 다시 구독하면 덮어쓰고, 같은 브라우저(endpoint)가 다른 기기 id 로 오면 옛 것을 지운다(알림이 두 번 오지 않게)
  await pcase("/push/subscribe", { body: childSub(bA2) }, 200);
  assert.deepEqual(await pushKeys("push:child:" + pkid.id + ":"), ["push:child:" + pkid.id + ":" + devA.id], "re-subscribe replaces");
  assert.equal((await pushStore.storage.get("push:child:" + pkid.id + ":" + devA.id)).endpoint, bA2.subscription.endpoint);
  await pcase("/push/subscribe", { body: childSub(bA2, devB) }, 200);
  assert.deepEqual(await pushKeys("push:child:" + pkid.id + ":"), ["push:child:" + pkid.id + ":" + devB.id], "same endpoint under a new device id replaces the old entry");
  await pcase("/push/subscribe", { body: childSub(bA, devA) }, 200);
  assert.equal((await pushKeys("push:child:" + pkid.id + ":")).length, 2, "two child devices subscribed");
  // 보호자 기기는 5대까지: 넘으면 가장 오래 소식이 없는 구독부터 지운다
  for (let i = 2; i <= 6; i++) {
    await pause();
    await pcase("/push/subscribe", { ...PARENT, body: parentSub(await newBrowser("/sub/parent-" + i), { id: "parent-phone-" + i, label: "폰" }) }, 200);
  }
  let parentKeys = await pushKeys("push:parent:");
  assert(parentKeys.length === 5 && !parentKeys.includes("push:parent:" + devP.id), "parent devices capped at 5, the oldest dropped: " + parentKeys.join(","));
  for (let i = 2; i <= 6; i++) await pcase("/push/unsubscribe", { ...PARENT, body: { role: "parent", device: { id: "parent-phone-" + i } } }, 200);
  await pcase("/push/unsubscribe", { ...PARENT, body: { role: "parent", device: { id: "parent-phone-9" } } }, 200); // 없어도 ok
  await pcase("/push/unsubscribe", { body: { role: "parent", device: { id: "parent-phone-9" } } }, 401, "보호자 코드");
  assert.deepEqual(await pushKeys("push:parent:"), [], "parent subscriptions removed");
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bP, devP) }, 200);

  // 🧒 시험 마침(보호자 폰): /sync 로 처음 들어온 방금 끝낸 완료 기록 1건 → 문구·Topic·TTL. 아이 기기로는 가지 않는다.
  const finishTopic = "f" + pkid.id.replace(/-/g, "").slice(0, 31);
  n = (await pushed());
  const fin = rec("fin1", hoursAgo(0.02), { correct: 9, awayCount: 1, awayMs: 2000, timeouts: 1 });
  await pcase("/sync", { body: { child: { id: pkid.id, name: "다른이름" }, records: [fin] } }, 200);
  got = await sentSince(n);
  assert.equal(got.length, 1, "one finish push to the parent");
  assert.deepEqual(got[0].msg, {
    title: "🧒 용한 · DAY04 9/10 (90점)",
    body: "영어 → 한글 · 121~130번 ⚠️ 화면 이탈 1회 · ⏱ 시간 초과 1개",
    url: "./parent.html#/child/" + pkid.id + "/records",
    tag: "finish-" + pkid.id,
  }, "finish message (server name, score, warnings)");
  assert.deepEqual([got[0].endpoint, got[0].headers.ttl, got[0].headers.topic], [bP.subscription.endpoint, "3600", finishTopic], "finish TTL and per-child topic");
  assert(finishTopic.length <= 32 && /^[A-Za-z0-9]+$/.test(finishTopic), "topic fits RFC 8030 (≤32 base64url chars)");
  n = (await pushed());
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [fin] } }, 200); // 다시 보낸 기록
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [rec("fin2", hoursAgo(0.02), { partial: true })] } }, 200); // 중단
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [rec("fin3", hoursAgo(7))] } }, 200); // 7시간 전
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [1, 2, 3, 4].map((i) => rec("bulkf" + i, hoursAgo(0.05 * i))) } }, 200); // 밀린 기록 4개
  assert.equal((await pushed()), n, "no finish push for a resend, a partial, an old record or a backlog of 4");
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [rec("fin4", hoursAgo(0.03), { correct: 5 }), rec("fin5", hoursAgo(0.01), { partial: true })] } }, 200);
  got = await sentSince(n);
  assert.deepEqual([got.length, got[0].msg.title, got[0].msg.body], [1, "🧒 용한 · DAY04 5/10 (50점)", "영어 → 한글 · 121~130번"], "the completed one of a small batch, no warnings");
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bP, devP, { kinds: { finish: false, summary: true } }) }, 200);
  n = (await pushed());
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [rec("fin6", hoursAgo(0.01))] } }, 200);
  assert.equal((await pushed()), n, "finish switched off on the parent phone");
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bP, devP) }, 200);
  // 푸시 서비스가 느려도 /sync 는 시험 마침 알림을 기다리지 않고 바로 응답하고(아이 기기 20초 제한 안에 ‘보냈어요’),
  // 보호자 기기 여러 대에는 차례로가 아니라 한꺼번에 보낸다. 전송 결과(lastOkAt)는 응답 뒤에 반영된다.
  const devR = { id: "parent-phone-slow", label: "Galaxy" };
  const bR = await newBrowser("/sub/parent-slow");
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bR, devR) }, 200);
  pushStatus.set(bP.subscription.endpoint, "hold");
  pushStatus.set(bR.subscription.endpoint, "hold");
  n = (await pushed());
  let slowDone = false;
  const slowSync = pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [rec("slow1", hoursAgo(0.01), { correct: 8 })] } }, 200).finally(() => (slowDone = true));
  const firstDone = await Promise.race([slowSync.then(() => "sync"), new Promise((r) => setTimeout(() => r("push"), 2000))]);
  for (let i = 0; i < 400 && heldPushes.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  const inFlight = heldPushes.length;
  pushStatus.clear();
  while (!slowDone || heldPushes.length) {
    heldPushes.splice(0).forEach((release) => release());
    await new Promise((r) => setTimeout(r, 5));
  }
  await slowSync;
  assert.equal(firstDone, "sync", "/sync answers while the finish pushes are still on their way");
  assert.equal(inFlight, 2, "both parent devices are pushed at the same time, not one after another");
  got = await sentSince(n);
  assert.deepEqual(got.map((g) => g.endpoint).sort(), [bP.subscription.endpoint, bR.subscription.endpoint].sort(), "finish push reaches both parent devices");
  assert(got.every((g) => g.msg.title === "🧒 용한 · DAY04 8/10 (80점)"), "same finish message on both");
  assert((await pushStore.storage.get("push:parent:" + devR.id)).lastOkAt, "delivery recorded after the response");
  await pcase("/push/unsubscribe", { ...PARENT, body: { role: "parent", device: { id: devR.id } } }, 200);

  // 공부 알림 시각(plan.remindHour): null 또는 0~23, 다른 계획 항목 유지. 아이 기기 설정(/settings·/join)에 오늘의 단어·알림 시각이 함께 간다.
  await pcase("/family/" + pkid.id + "/plan", { ...PARENT, body: { remindHour: 24 } }, 400, "remindHour");
  await pcase("/family/" + pkid.id + "/plan", { ...PARENT, body: { remindHour: "20" } }, 400, "remindHour");
  await pcase("/family/" + pkid.id + "/plan", { ...PARENT, body: { remindHour: 1.5 } }, 400, "remindHour");
  await pcase("/family/" + pkid.id + "/plan", { body: { remindHour: 20 } }, 401, "보호자 코드");
  data = await pcase("/family/" + pkid.id + "/plan", { ...PARENT, body: { enabled: true, dailyCount: 5, remindHour: 20 } }, 200);
  assert.deepEqual([data.child.plan.remindHour, data.child.plan.enabled, data.child.plan.hour], [20, true, 16], "remindHour saved with the plan");
  data = await pcase("/family/" + pkid.id + "/plan", { ...PARENT, body: { timeLimitSec: 10 } }, 200);
  assert.equal(data.child.plan.remindHour, 20, "remindHour kept when other fields change");
  data = await pcase("/settings/" + pkid.id, { method: "GET" }, 200);
  assert.deepEqual(data, { childId: pkid.id, name: "용한", timeLimitSec: 10, setsLocked: false, dailyEnabled: true, dailyHour: 16, remindHour: 20, exam: null, points: POINTS_OFF }, "device settings carry the alarm times");
  data = await pcase("/join", { body: { code: pkid2.joinCode, device: { id: "child2-phone-1", label: "iPhone" } } }, 200);
  assert.deepEqual([data.dailyEnabled, data.dailyHour, data.remindHour], [false, 16, null], "join carries the alarm times");

  // 📬 오늘의 단어 도착: 아이 기기가 스스로 만들면 없음, 보호자의 ‘지금 만들기’·크론이 만들면 아이의 모든 기기에
  n = (await pushed());
  data = await pcase("/daily/" + pkid.id, { body: { date: D0, origin: "parent" } }, 200); // 아이 기기(가족 코드)가 만든 것: 본문의 origin 은 믿지 않는다
  assert.equal((await pushed()), n, "no arrival push when the child device made it");
  data = await pcase("/daily/" + pkid.id, { ...PARENT, body: { date: kstDate(8) } }, 200);
  got = await sentSince(n);
  const reviewN = data.words.filter((w) => w.kind === "review").length;
  assert(reviewN > 0, "daily has review words");
  assert.deepEqual(got.map((g) => g.endpoint).sort(), [bA.subscription.endpoint, bA2.subscription.endpoint].sort(), "arrival push to both child devices only");
  assert.deepEqual(got[0].msg, { title: `📬 오늘의 단어 ${data.words.length}개가 도착했어요`, body: `복습 ${reviewN}개 + 새 단어 ${data.words.length - reviewN}개 · 앱을 열어 풀어 보세요`, url: "./", tag: "daily" }, "arrival message");
  assert.deepEqual([got[0].headers.ttl, got[0].headers.topic], ["86400", "daily"]);
  // 크론(16시)이 만들면 도착 알림, 같은 크론에서 리마인더 시각(20시)이 아니면 리마인더 없음
  n = (await pushed());
  await runPushCron(D1, 16);
  got = await sentSince(n);
  assert.deepEqual(got.map((g) => g.msg.tag), ["daily", "daily"], "cron-made daily → arrival push to the two devices");
  // 📝 종합 시험 도착: 보호자가 보내면 아이의 모든 기기에(응답 뒤에)
  await pcase("/family/" + pkid.id + "/sets", { ...PARENT, body: { set: { name: "DAY 06", words: [word(1, "authority", "권위"), word(2, "devote", "바치다"), word(3, "grab", "붙잡다")] } } }, 200);
  n = (await pushed());
  data = await pcase("/family/" + pkid.id + "/exam", { ...PARENT, body: { count: 5 } }, 200);
  got = await sentSince(n);
  const examMissed = data.exam.missedWords;
  assert(examMissed > 0 && data.exam.words.length === 3, "exam from the child's set with missed words: " + JSON.stringify(data.exam));
  assert.deepEqual(got.map((g) => g.endpoint).sort(), [bA.subscription.endpoint, bA2.subscription.endpoint].sort(), "exam push to both child devices only");
  assert.deepEqual(got[0].msg, { title: "📝 종합 시험이 도착했어요", body: `보호자가 보낸 3문제 · 자주 틀린 단어 ${examMissed}개 · 앱을 열어 풀어 보세요`, url: "./", tag: "exam" }, "exam arrival message");
  assert.deepEqual([got[0].headers.ttl, got[0].headers.topic], ["86400", "exam"]);
  await pcase("/family/" + pkid.id + "/exam", { method: "DELETE", ...PARENT }, 200);

  // ✏️ 공부 리마인더: remindHour(20시)에 그날(한국 날짜) 끝낸 시험이 없으면 하루 1번, 시각이 다르거나 이미 했으면 없음
  n = (await pushed());
  await runPushCron(D1, 19);
  assert.equal((await pushed()), n, "no reminder before the hour");
  await runPushCron(D1, 20);
  got = await sentSince(n);
  assert.deepEqual(got.map((g) => g.msg.tag).sort(), ["reminder", "reminder"], "reminder to both child devices");
  assert.deepEqual(got[0].msg, { title: "✏️ 오늘 아직 단어 시험을 안 봤어요", body: "짧게라도 한 번 풀어 볼까요?", url: "./", tag: "reminder" });
  assert.equal(got[0].headers.ttl, "86400");
  assert(await pushStore.storage.get(`sent:${pkid.id}:${D1}:reminder`), "reminder marked as sent for the day");
  n = (await pushed());
  await runPushCron(D1, 20);
  assert.equal((await pushed()), n, "only once a day");
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [rec("d2a", kstAt(D2, 10), { correct: 8 })] } }, 200); // D2 오전에 시험을 봤다
  n = (await pushed());
  await runPushCron(D2, 20);
  got = await sentSince(n);
  assert(!got.some((g) => g.msg.tag === "reminder"), "no reminder after a finished test that day");
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [rec("d3p", kstAt(D3, 10), { partial: true })] } }, 200); // D3 에는 중단 기록뿐
  n = (await pushed());
  await runPushCron(D3, 20);
  got = await sentSince(n);
  assert.equal(got.filter((g) => g.msg.tag === "reminder").length, 2, "a partial record does not count as studying");

  // 🌙 저녁 요약: 보호자 기기의 summaryHour(21시)에 아이별 오늘 한 줄, 하루 1번. 다른 시각의 보호자 기기는 그 시각에.
  const devQ = { id: "parent-tablet-q", label: "iPad" };
  const bQ = await newBrowser("/sub/parent-q");
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bQ, devQ, { summaryHour: 22, kinds: { finish: false, summary: true } }) }, 200);
  await pcase("/sync", { body: { child: { id: pkid.id, name: "용한" }, records: [rec("d2b", kstAt(D2, 20, 30), { correct: 9, daily: D2 })] } }, 200); // 크론이 만든 D2 오늘의 단어를 풀었다
  n = (await pushed());
  await runPushCron(D2, 21);
  got = await sentSince(n);
  assert.equal(got.length, 1, "summary to the 21h parent device only");
  assert.deepEqual(got[0].msg, { title: "🌙 Evening Study Report", body: "용한 ✅ 2 tests · avg 85 · Daily Words ✓\n한나 ⏳ Today's practice still awaits", url: "./parent.html#/", tag: "summary" }, "summary lines per child (English)");
  assert.deepEqual([got[0].endpoint, got[0].headers.ttl, got[0].headers.topic], [bP.subscription.endpoint, "86400", "summary"]);
  n = (await pushed());
  await runPushCron(D2, 21);
  assert.equal((await pushed()), n, "summary once a day");
  await runPushCron(D2, 22);
  got = await sentSince(n);
  assert.deepEqual([got.length, got[0].endpoint, got[0].msg.body], [1, bQ.subscription.endpoint, "용한 ✅ 2 tests · avg 85 · Daily Words ✓\n한나 ⏳ Today's practice still awaits"], "22h device gets it at 22");
  await pcase("/push/subscribe", { ...PARENT, body: parentSub(bP, devP, { kinds: { finish: true, summary: false } }) }, 200);
  n = (await pushed());
  await runPushCron(D3, 21);
  assert.equal((await pushed()), n, "summary switched off");
  // remindHour 를 끄면 리마인더 없음
  await pcase("/family/" + pkid.id + "/plan", { ...PARENT, body: { remindHour: null } }, 200);
  n = (await pushed());
  await runPushCron(D4, 20);
  got = await sentSince(n);
  assert(!got.some((g) => g.msg.tag === "reminder"), "no reminder when remindHour is null");
  // 3일 지난 ‘보냄’ 표시는 크론이 지운다
  assert((await pushKeys("sent:")).some((k) => k.includes(":" + D1 + ":")), "D1 marks exist");
  await runPushCron(kstDate(14), 3);
  const sentLeft = await pushKeys("sent:");
  assert(!sentLeft.some((k) => k.includes(":" + D1 + ":")) && sentLeft.some((k) => k.includes(":" + D2 + ":")), "marks older than 3 days removed: " + sentLeft.join(","));

  // 만료·실패 정리: 404/410 → 바로 지움, 그 밖(5xx·네트워크·401 등)은 5번 연달아면 지움. 로그에는 상태 코드만(endpoint·키 없음).
  pushStatus.set(bA.subscription.endpoint, 410);
  data = await pcase("/push/test", { body: { role: "child", childId: pkid.id, device: devA } }, 502, "push_failed");
  assert(data.message.includes("만료") && data.status === 410, "expired subscription reported: " + data.message);
  assert.equal(await pushStore.storage.get("push:child:" + pkid.id + ":" + devA.id), undefined, "410 removes the subscription");
  await pcase("/push/test", { body: { role: "child", childId: pkid.id, device: devA } }, 404, "no_subscription");
  const failKey = "push:child:" + pkid.id + ":" + devB.id;
  for (const [i, status] of [500, "throw", 429, 401, 503].entries()) {
    pushStatus.set(bA2.subscription.endpoint, status);
    await pcase("/push/test", { body: { role: "child", childId: pkid.id, device: devB } }, 502, "push_failed");
    if (i < 4) assert.equal((await pushStore.storage.get(failKey)).failures, i + 1, "failure counted: " + status);
  }
  assert.equal(await pushStore.storage.get(failKey), undefined, "five failures in a row remove the subscription");
  assert(errorLines.some((l) => l.includes("push_rejected") && l.includes("401")), "rejections logged with the status");
  const secrets = [PUSH_HOST, "push.example.test", VAPID_PRIVATE, bA.subscription.keys.p256dh, bA.subscription.keys.auth, bA2.subscription.keys.auth];
  assert(!errorLines.some((l) => secrets.some((s) => l.includes(s))), "logs carry no endpoint or key: " + errorLines.filter((l) => l.includes("push")).join(" | "));
  // 성공하면 실패 횟수는 0으로
  pushStatus.clear();
  await pcase("/push/subscribe", { body: childSub(bA2, devB) }, 200);
  pushStatus.set(bA2.subscription.endpoint, 500);
  await pcase("/push/test", { body: { role: "child", childId: pkid.id, device: devB } }, 502);
  pushStatus.clear();
  await pcase("/push/test", { body: { role: "child", childId: pkid.id, device: devB } }, 200);
  assert.equal((await pushStore.storage.get(failKey)).failures, 0, "a delivered push resets the failure count");
  // 아이를 지우면 그 아이 기기들의 구독과 ‘보냄’ 표시도 지운다(보호자 구독은 남는다)
  await pcase("/family/" + pkid.id, { method: "DELETE", ...PARENT }, 200);
  assert.deepEqual([await pushKeys("push:child:" + pkid.id + ":"), await pushKeys("sent:" + pkid.id + ":")], [[], []], "child subscriptions and marks removed with the child");
  assert((await pushKeys("push:parent:")).length === 2, "parent subscriptions stay");
  await pcase("/push/subscribe", { body: childSub(bA) }, 404, "unknown_child");
  console.error = realError;
  globalThis.fetch = dailyMock;

  console.log(
    "PASS: worker CORS/origin/passcode/rate-limit/validation/sanitization/generated flag/define dictionary/grade judge/reading listener/word lookup/tutor help/fallback retry/upstream error mapping/family store/detail window+record pages/daily words/child codes/set sync/parent exams/points (first score, actions, streak, redeem, adjust)/record restore/web push (key, subscriptions, VAPID JWT verified, aes128gcm decrypted, daily/exam/reminder/finish/summary, expiry cleanup)",
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
