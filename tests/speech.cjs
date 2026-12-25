// 영어 읽기 음성 인식: 그 단어로 들렸을 때만 통과(correctEn·pickHeard), 중간 결과, 첫 ✕는 다시 읽기 안내, ‘소리 내어 읽었어요’가 열리는 조건, 서버로 듣기(/hear) 전환·녹음 형식·되돌아가기, 막힌 기기의 전환, 갤럭시 브리지(bridge.js).
// 인식기는 가짜(window.SpeechRecognition), 마이크는 Web Audio 로 만든 가짜 소리다. 녹음(AudioWorklet)·말 구간 찾기·WAV 만들기는 실제 코드가 돈다.
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const url = process.env.APP_URL || "http://127.0.0.1:8000/daily-vocab/";
const assert = (v, m) => { if (!v) throw Error(m); };

// window.__say: 다음 인식들의 대본 [{finals:[후보…]|null, partials:[…], error, hang, throws}], window.__always: 대본이 없을 때의 대본, window.__recs: 만들어진 인식기들
const fakeRecognizer = () => {
  window.__say = []; window.__recs = [];
  class FakeRecognition {
    constructor() { window.__recs.push(this); }
    start() {
      const step = window.__say.shift() || window.__always || {};
      if (step.throws) throw new DOMException("no", step.throws);
      const emit = (texts, isFinal) => this.onresult?.({ resultIndex: 0, results: [Object.assign(texts.map((transcript) => ({ transcript, confidence: 0.5 })), { isFinal })] });
      this.timers = [setTimeout(() => {
        this.onstart?.({});
        for (const p of step.partials || []) emit([p], false);
        if (step.finals) emit(step.finals, true);
        if (step.error) this.onerror?.({ error: step.error });
        if (!step.hang) this.onend?.({});
      }, 30)];
    }
    stop() {}
    abort() { this.aborted = true; this.timers?.forEach(clearTimeout); }
  }
  window.SpeechRecognition = window.webkitSpeechRecognition = FakeRecognition;
};
// window.__mic: "word"(0.4초 뒤 0.5초 동안 소리) | "silence" | "denied" | "broken"(갤럭시 앱 v1.6 이하처럼 마이크를 열지 못함)
const fakeMic = () => {
  window.__mic = "word"; window.__micOpen = 0; window.__micUsed = 0;
  navigator.mediaDevices.getUserMedia = async () => {
    window.__micUsed++;
    if (window.__mic === "denied") throw new DOMException("no", "NotAllowedError");
    if (window.__mic === "broken") throw new DOMException("Could not start audio source", "NotReadableError");
    const ctx = new AudioContext(), out = ctx.createMediaStreamDestination(), gain = ctx.createGain(), tone = ctx.createOscillator();
    await ctx.resume();
    gain.gain.value = 0; tone.frequency.value = 300; tone.connect(gain).connect(out); tone.start();
    if (window.__mic === "word") { gain.gain.setValueAtTime(0.2, ctx.currentTime + 0.4); gain.gain.setValueAtTime(0, ctx.currentTime + 0.9); }
    window.__micOpen++;
    const track = out.stream.getAudioTracks()[0], stop = track.stop.bind(track);
    track.stop = () => { window.__micOpen--; stop(); ctx.close(); };
    return out.stream;
  };
};

(async () => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
  });
  const errors = [];
  const open = async ({ recognizer = true, ai = false, scripts = [] } = {}) => {
    const context = await browser.newContext({ viewport: { width: 800, height: 1100 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    if (recognizer) await page.addInitScript(fakeRecognizer);
    else await page.addInitScript(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; Object.defineProperty(window, "webkitSpeechRecognition", { value: undefined }); });
    await page.addInitScript(fakeMic);
    for (const s of scripts) await page.addInitScript(s);
    if (ai) await page.addInitScript(() => localStorage.setItem("daily_vocab_ai_v2", JSON.stringify({ server: "https://ai.test", passcode: "family-1234" })));
    const hears = [];
    const server = { status: 200, text: "Empathy." };
    await page.route("https://ai.test/**", async (route) => {
      const r = route.request();
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
      if (r.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (!r.url().endsWith("/hear")) return route.fulfill({ status: 404, headers, json: { error: "not_found" } });
      hears.push({ passcode: r.headers()["x-app-passcode"], ...r.postDataJSON() });
      return route.fulfill({ status: server.status, headers, json: server.status === 200 ? { text: server.text } : { error: "x", message: "x" } });
    });
    await page.goto(url);
    await page.click('[data-mode="read_meaning"]');
    await page.uncheck("#shuffle");
    await page.click("#start");
    const read = (re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector("#readFeedback").textContent), re.source, { timeout: 8000 }).catch(async () => { throw Error("read feedback " + re + " ≠ " + (await page.textContent("#readFeedback"))); });
    const say = (...steps) => page.evaluate((s) => window.__say.push(...s), steps);
    return { context, page, hears, server, read, say };
  };

  const basics = async () => {
    const { page, context, read, say } = await open();
    // 채점 규칙
    const rules = await page.evaluate(() => {
      const ok = [["right", "write"], ["wait", "weight"], ["8", "eight"], ["12", "twelve"], ["very", "vary"], ["color", "colour"], ["organize", "organise"], ["center", "centre"], ["flower", "flour"], ["give up", "give up"], ["I will give up now", "give up"], ["every day", "everyday"], ["Devote. Devote.", "devote"], ["the word is apple", "apple"], ["Christmas", "Christmas"]];
      // 틀린 발음을 실제 음성 인식이 적은 말들(합성 음성, 2026-12-25)과 한국 학생이 헷갈리는 소리(v·b, f·p, r·l, th·s)
      const no = [["Hate.", "height"], ["Recept.", "receipt"], ["Is land.", "island"], ["Autority", "authority"], ["Recibe", "recipe"], ["Sward", "sword"], ["For again", "foreign"], ["Vagio.", "vague"], ["devoted", "devote"], ["D-boot.", "devote"], ["Rebeal. Rebeal.", "reveal"], ["bibid", "vivid"], ["berry", "very"], ["pine", "fine"], ["light", "right"], ["sink", "think"], ["gibb up", "give up"], ["we went to the park with him", "too"], ["experiment", "experience"], ["complain", "complete"], ["house", "devote"], ["disaster", "disappear"], ["", "devote"], ["나는", "devote"], ["I really do not know this boat", "devote"], ["give", "give up"]];
      return { ok: ok.filter(([s, en]) => !pickHeard([s], { en }).pass), no: no.filter(([s, en]) => pickHeard([s], { en }).pass) };
    });
    assert(!rules.ok.length, "should pass: " + JSON.stringify(rules.ok));
    assert(!rules.no.length, "should fail: " + JSON.stringify(rules.no));

    // 마이크로 채점할 수 있으면 확인 없이 넘어가는 버튼은 보이지 않는다
    const manual = () => page.evaluate(() => ["parentConfirm", "readTyped"].map((id) => !document.getElementById(id).classList.contains("hidden")).join());
    assert((await manual()) === "false,false", "no way around the microphone: " + (await manual()));
    // 그 단어로 들리면 버튼을 더 누르지 않아도 통과. 첫 번째 후보만 보고, 읽을 단어를 인식기에 알려 주지 않는다.
    assert((await page.textContent("#readInstruction")).includes("지금 말하세요"), "instruction tells when to speak");
    await say({ finals: ["authority", "author"] });
    await page.click("#micEnglish");
    await read(/✓ 영어 읽기 확인 · 인식: authority/);
    const rec = await page.evaluate(() => { const r = window.__recs[0]; return [r.lang, r.maxAlternatives, r.interimResults, r.hintWords]; });
    assert(JSON.stringify(rec) === '["en-US",1,true,null]', "recognizer options: " + JSON.stringify(rec));
    await page.fill("#answerInput", "권위"); await page.click("#check"); await page.click("#next");

    // 첫 번째 ✕(다른 후보에 정답이 있어도): 다음으로 넘어갈 수 없고 다시 읽기 안내 → 두 번째 ✕: 확정 → 바르게 다시 읽어 ✓
    await say({ finals: ["the vote", "devote"] }, { finals: ["devoted"] }, { finals: ["devote"] });
    await page.click("#micEnglish");
    await read(/인식된 말: the vote · 이 단어로 들리지 않았어요.*한 번 더 읽어/);
    assert(!(await page.textContent("#readFeedback")).includes("꼼꼼히"), "no server promise without an AI connection");
    await page.fill("#answerInput", "바치다"); await page.click("#check");
    assert(await page.isDisabled("#next"), "one mishearing never lets the word go by as wrong");
    await page.click("#micEnglish");
    await page.waitForFunction(() => !document.querySelector("#next").disabled);
    assert((await page.textContent("#next")).includes("읽기 ✕"), "second miss can be passed as wrong");
    assert((await manual()) === "false,false", "a wrong reading cannot be confirmed by hand");
    await page.click("#micEnglish");
    await read(/✓ 영어 읽기 확인 · 인식: devote/);
    assert((await page.textContent("#next")) === "다음 →", "next label returns after a pass: " + (await page.textContent("#next")));
    // 통과한 뒤 다시 눌러 잘못 들려도 ✓는 그대로
    await say({ finals: ["zebra"] });
    await page.click("#micEnglish");
    await read(/이미 확인했어요/);
    assert(await page.evaluate(() => question.readPass), "a pass is never taken back");
    await page.click("#next");
    assert(await page.evaluate(() => results[1].pass), "devote counted as correct");

    // 최종 결과도 끝 신호도 오지 않는 기기(iPhone): 조용해지면 중간 결과로 채점하고 인식기를 끈다
    await say({ partials: ["in", "indicate"], hang: true });
    await page.click("#micEnglish");
    await read(/지금 말하세요/);
    await read(/✓ 영어 읽기 확인 · 인식: indicate/);
    assert(await page.evaluate(() => window.__recs.at(-1).aborted && !recognition), "hanging recognizer is stopped");
    // 두 번 아무 말도 얻지 못하면 직접 입력 채점과 ‘소리 내어 읽었어요’가 열린다. 다음 문제에서는 다시 닫힌다.
    await page.fill("#answerInput", "나타내다"); await page.click("#check"); await page.click("#next");
    await say({ error: "no-speech" }, { error: "no-speech", hang: true });
    await page.click("#micEnglish");
    await read(/음성이 들리지 않았습니다/);
    assert((await manual()) === "false,false", "one silent try is not enough");
    await page.click("#micEnglish");
    await read(/음성이 들리지 않았습니다.*‘소리 내어 읽었어요’를 누르세요/);
    assert((await manual()) === "true,true" && !(await page.evaluate(() => recognition)), "manual check opens after two silent tries");
    await page.fill("#readInput", "house"); await page.click("#checkRead");
    await read(/✕ 인식된 말: house/);
    await page.click("#parentConfirm");
    await read(/직접 확인/);
    await page.fill("#answerInput", "아무거나"); await page.click("#check"); await page.click("#next");
    assert((await manual()) === "false,false", "closed again for the next word");
    assert((await page.evaluate(() => window.__micUsed)) === 0, "no recording without an AI connection");
    await context.close();
  };

  const server = async () => {
    const { page, context, hears, server, read, say } = await open({ ai: true });
    // 첫 시도는 브라우저가 듣고, 못 알아들었을 때만 녹음해서 보낸다
    await say({ finals: ["Ampacity"] });
    server.text = "Authority.";
    await page.click("#micEnglish");
    await read(/이번에는 더 꼼꼼히 들을게요/);
    assert(!hears.length && (await page.evaluate(() => window.__micUsed)) === 0, "first try never leaves the browser recognizer");
    await page.click("#micEnglish");
    await read(/지금 말하세요/);
    await read(/✓ 영어 읽기 확인 · 인식: Authority\./);
    assert(hears.length === 1 && hears[0].en === "authority" && hears[0].passcode === "family-1234", "hear request");
    assert(Object.keys(hears[0]).sort().join() === "audio,en,passcode", "only the word and the clip are sent: " + Object.keys(hears[0]));
    const wav = Buffer.from(hears[0].audio, "base64"), seconds = (wav.length - 44) / 32000;
    assert(wav.toString("latin1", 0, 4) === "RIFF" && wav.readUInt32LE(24) === 16000 && wav.readUInt16LE(22) === 1 && wav.readUInt16LE(34) === 16 && wav.readUInt32LE(40) === wav.length - 44, "wav header");
    assert(seconds > 0.7 && seconds < 2.5, "clip is cut around the word: " + seconds);
    let peak = 0; for (let i = 44; i < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
    assert(peak > 20000, "quiet voices are raised: " + peak);
    assert((await page.evaluate(() => window.__micOpen)) === 0 && (await page.evaluate(() => window.__recs.length)) === 1, "microphone is released");
    await page.fill("#answerInput", "권위"); await page.click("#check"); await page.click("#next");

    // 소리가 없으면 보내지 않는다
    await say({ error: "no-speech" });
    await page.click("#micEnglish");
    await read(/음성이 들리지 않았습니다/);
    await page.evaluate(() => (window.__mic = "silence"));
    await page.click("#micEnglish");
    await read(/소리가 들리지 않았어요/);
    assert(hears.length === 1 && (await page.evaluate(() => window.__micOpen)) === 0, "silence is not sent");
    // 듣는 중에 다시 누르면 멈춘다
    await page.click("#micEnglish"); await read(/지금 말하세요/); await page.click("#micEnglish");
    await read(/듣기를 멈췄어요/);
    assert((await page.evaluate(() => window.__micOpen)) === 0, "stop releases the microphone");
    // 권한 거부
    await page.evaluate(() => (window.__mic = "denied"));
    await page.click("#micEnglish");
    await read(/마이크 접근이 거부/);
    // 옛 Worker(404): 안내하고 다음부터는 브라우저 음성 인식으로 돌아간다
    await page.evaluate(() => (window.__mic = "word")); server.status = 404;
    await page.click("#micEnglish");
    await read(/이번에는 확인하지 못했어요/);
    await say({ finals: ["devote"] });
    await page.click("#micEnglish");
    await read(/✓ 영어 읽기 확인 · 인식: devote/);
    assert(hears.length === 2, "blocked server is not asked again");
    await context.close();
  };

  const noRecognizer = async () => {
    const { page, context, hears, server, read } = await open({ recognizer: false, ai: true });
    assert((await page.textContent("#readFeedback")).includes("아직 읽기 확인 전"), "server listening replaces a missing recognizer");
    server.text = "the thirty";
    await page.click("#micEnglish");
    await read(/인식된 말: the thirty · 이 단어로 들리지 않았어요/);
    assert(!(await page.textContent("#readFeedback")).includes("꼼꼼히"), "the server already listened closely");
    // 확인하는 사이 다음 문제로 넘어가면 늦은 결과는 버린다
    server.text = "authority";
    await page.click("#micEnglish"); await read(/지금 말하세요/);
    await page.click("#unknown"); await page.click("#next");
    await page.waitForTimeout(1500);
    assert((await page.textContent("#readFeedback")).includes("아직 읽기 확인 전") && !(await page.evaluate(() => question.readChecked)), "late result is dropped");
    assert(hears.length === 1 && (await page.evaluate(() => window.__micOpen)) === 0, "stopped clip is not sent");
    await context.close();
  };

  const galaxy = async () => {
    const bridge = fs.readFileSync(path.join(__dirname, "..", "android/app/src/main/assets/bridge.js"), "utf8");
    const fake = `window.__starts = []; window.AndroidSpeech = { start: (lang, options) => { window.__starts.push([lang, JSON.parse(options)]); const send = (e) => window.__androidSpeechEvent(e);
      setTimeout(() => { send({ type: "start" }); if (lang === "ko-KR") send({ type: "result", texts: ["권위"], final: true }); else { send({ type: "result", texts: ["auto"], final: false }); send({ type: "result", texts: ["authority"], final: true }); } send({ type: "end" }); }, 30); },
      stop() {}, abort() {}, speak() {}, stopSpeaking() {} };`;
    const { page, context, read } = await open({ recognizer: false, scripts: [{ content: fake }, { content: bridge }] });
    await page.click("#micEnglish");
    await read(/✓ 영어 읽기 확인 · 인식: authority/);
    await page.click("#micKorean");
    await page.waitForFunction(() => document.querySelector("#answerInput").value === "권위");
    const starts = await page.evaluate(() => window.__starts);
    assert(JSON.stringify(starts) === JSON.stringify([["en-US", { max: 1, partial: true, hints: [] }], ["ko-KR", { max: 1, partial: false, hints: [] }]]), "bridge options: " + JSON.stringify(starts));
    await context.close();
  };

  // 음성 인식이 막힌 기기(아이폰 홈 화면 앱 등): 같은 터치에서 서버가 듣고, 다음 문제부터는 처음부터 서버가 듣는다
  const blocked = async (always) => {
    const { page, context, hears, server, read } = await open({ ai: true });
    await page.evaluate((a) => (window.__always = a), always);
    server.text = "Authority.";
    await page.click("#micEnglish");
    await read(/✓ 영어 읽기 확인 · 인식: Authority/);
    await page.fill("#answerInput", "권위"); await page.click("#check"); await page.click("#next");
    server.text = "Devote.";
    await page.click("#micEnglish");
    await read(/✓ 영어 읽기 확인 · 인식: Devote/);
    assert(hears.length === 2 && (await page.evaluate(() => window.__recs.length)) === 1, "blocked recognizer is tried once: " + JSON.stringify(always));
    await context.close();
  };
  // 녹음이 안 되는 기기(갤럭시 앱 v1.6 이하): 두 번째 시도는 같은 터치에서 브라우저 음성 인식으로 돌아가고, 그 뒤로는 녹음하지 않는다
  const broken = async () => {
    const { page, context, hears, read, say } = await open({ ai: true });
    await page.evaluate(() => (window.__mic = "broken"));
    await say({ finals: ["Ampacity"] }, { finals: ["authority"] });
    await page.click("#micEnglish");
    await read(/이 단어로 들리지 않았어요/);
    await page.click("#micEnglish");
    await read(/✓ 영어 읽기 확인 · 인식: authority/);
    await page.fill("#answerInput", "권위"); await page.click("#check"); await page.click("#next");
    await say({ finals: ["the vote"] }, { finals: ["devote"] });
    await page.click("#micEnglish"); await read(/이 단어로 들리지 않았어요/);
    await page.click("#micEnglish"); await read(/✓ 영어 읽기 확인 · 인식: devote/);
    assert(!hears.length && (await page.evaluate(() => window.__micUsed)) === 1, "recording is tried once");
    // 둘 다 안 되면 끝없이 오가지 않고, 두 번 뒤에 직접 확인이 열린다
    await page.fill("#answerInput", "바치다"); await page.click("#check"); await page.click("#next");
    await page.evaluate(() => (window.__always = { error: "service-not-allowed", hang: true }));
    await page.click("#micEnglish"); await read(/차단됐습니다/);
    await page.click("#micEnglish"); await read(/‘소리 내어 읽었어요’를 누르세요/);
    assert(await page.isVisible("#parentConfirm"), "manual check opens when nothing works");
    await context.close();
  };

  await Promise.all([basics(), server(), noRecognizer(), galaxy(), broken(), blocked({ error: "service-not-allowed", hang: true }), blocked({ error: "not-allowed" }), blocked({ throws: "InvalidStateError" })]);
  assert(!errors.length, "page errors: " + errors.join("; "));
  await browser.close();
  console.log("PASS: strict reading score, partial results, retry before a wrong mark, manual check only when the microphone fails, server listening and clip format, blocked recognizer/recording fallbacks, Galaxy bridge options");
})().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
