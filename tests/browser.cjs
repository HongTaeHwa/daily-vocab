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
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // 발음 듣기(🔊)가 읽으라고 넘긴 글자를 적어 둔다(헤드리스 브라우저에는 소리가 없다).
  await page.addInitScript(() => {
    window.__spoken = [];
    const fake = { speak: (u) => window.__spoken.push({ text: u.text, lang: u.lang }), cancel() {}, getVoices: () => [] };
    Object.defineProperty(window, "speechSynthesis", { value: fake, configurable: true });
  });
  await page.goto(process.env.APP_URL || "http://127.0.0.1:8000/daily-vocab/");
  await page.waitForTimeout(500);
  const assert = (v, m) => {
    if (!v) throw Error(m);
  };
  assert(
    (await page.locator("#setSelect option").count()) === 1,
    "default set",
  );
  assert((await page.evaluate(() => WORDS.length)) === 40, "40 default words");
  // 기록이 하나도 없는 기기: 빈 화면 문구, 연결되지 않은 기기라 서버 가져오기 버튼은 없다
  await page.click("#tabHistory");
  assert((await page.textContent("#historyList")).includes("아직 이 기기에서 본 시험이 없어요") && (await page.locator("#historyRestore").count()) === 0, "empty history without a restore button on an unlinked device");
  await page.click("#tabHome");
  for (const mode of ["read_meaning", "en_ko", "ko_en"]) {
    await page.click(`[data-mode="${mode}"]`);
    await page.click("#start");
    // 단어 옆 🔊: 영어 단어가 보이는 방식은 처음부터, 한글 → 영어는 영어 단어가 답이라 정답을 본 뒤에만 보인다
    const heard = async () => (await page.evaluate(() => window.__spoken.splice(0))).map((x) => x.text + "/" + x.lang).join();
    const en = await page.evaluate(() => question.w.en);
    assert((await page.locator("#hear").count()) === 0 && (await page.isVisible("#hearWord")) === (mode !== "ko_en"), "hear button next to the word before answering: " + mode);
    if (mode !== "ko_en") {
      assert((await page.textContent("#promptWord")) === en, "english word shown: " + mode);
      await page.focus("#answerInput");
      await page.click("#hearWord");
      assert((await heard()) === en + "/en-US", "hear button reads the shown word: " + mode);
      assert((await page.evaluate(() => document.activeElement.id)) === "answerInput", "hearing keeps the answer field focused: " + mode);
      assert(await page.$eval("#hearWord", (b) => b.classList.contains("speaking")), "hear button shows it is reading: " + mode);
    }
    await page.click("#unknown");
    assert(await page.isVisible("#hearWord"), "hear button once the answer is shown: " + mode);
    await page.click("#hearWord");
    assert((await heard()) === en + "/en-US", "hear button reads the answer word: " + mode);
    await page.click("#next");
    assert(!(await page.$eval("#hearWord", (b) => b.classList.contains("speaking"))) && (await page.isVisible("#hearWord")) === (mode !== "ko_en"), "hear button resets on the next word: " + mode);
    assert(
      (await page.evaluate(() => position)) === 1,
      "mode progression " + mode,
    );
    page.once("dialog", (d) => d.accept());
    await page.click("#backSettings");
    await page.click("#newTest");
  }
  await page.click("#createSet");
  await page.fill("#setName", "2026-10-11 테스트");
  await page.click("#toggleDraftText");
  await page.fill("#wordDraft", "1\tapple\t사과\t사과 열매\n2\tbook\t책\t도서");
  // 저장하지 않은 초안: 홈에서 ‘새 세트’를 다시 눌러도 묻고, 취소하면 초안이 그대로 남는다(전에는 말없이 지워졌다)
  await page.click("#tabHome");
  let draftPrompt = "";
  page.once("dialog", (d) => { draftPrompt = d.message(); d.dismiss(); });
  await page.click("#createSet");
  assert(draftPrompt.includes("저장하지 않은 단어 2개") && (await page.isVisible("#home")), "reopening a new set asks before dropping the draft: " + draftPrompt);
  await page.click("#resumeEditor");
  assert((await page.inputValue("#wordDraft")).includes("apple") && (await page.inputValue("#setName")) === "2026-10-11 테스트", "cancelled reopen keeps the unsaved draft");
  await page.check("#confirmed");
  await page.click("#saveSet");
  assert((await page.evaluate(() => WORDS.length)) === 2, "save new set");
  // 기록 탭은 처음에 ‘전체 세트’: 새 세트(기록 없음)를 골라 둬도 다른 세트의 기록이 보인다
  await page.click("#tabHistory");
  assert((await page.evaluate(() => document.getElementById("historyFilter").value)) === "all" && (await page.locator("#historyList .history-entry").count()) === 3, "history defaults to all sets even when the selected set has no records");
  await page.selectOption("#historyFilter", await page.evaluate(() => activeSetId));
  const emptyText = await page.textContent("#historyList");
  assert(emptyText.includes("이 세트로 본 시험은 아직 없어요") && emptyText.includes("전체 세트에는 시험 3회"), "empty set filter points to the other records: " + emptyText);
  await page.click("#showAllHistory");
  assert((await page.evaluate(() => document.getElementById("historyFilter").value)) === "all" && (await page.locator("#historyList .history-entry").count()) === 3, "show all sets button");
  await page.click("#tabHome");
  await page.click('[data-mode="en_ko"]');
  await page.uncheck("#shuffle");
  await page.click("#start");
  await page.fill("#answerInput", "사과가 아님");
  await page.click("#check");
  assert(
    (await page.evaluate(() => question.answerPass)) === false,
    "strict meaning",
  );
  // 기기 채점 규칙: 자리표시 조사(…을/…에게)·괄호 설명은 무시, 뜻으로 끝나는 짧은 합성어(몸무게)는 인정, 그 밖에는 여전히 엄격
  assert(
    await page.evaluate(
      () =>
        correctKo("제출하다", { ko: "…을 제출하다", aliases: [] }) &&
        correctKo("주다", { ko: "…에게 …을 주다", aliases: [] }) &&
        correctKo("수정하다", { ko: "(법 등을) 수정하다 · 개정하다", aliases: [] }) &&
        correctKo("몸무게", { ko: "무게", aliases: ["무게"] }) &&
        !correctKo("무", { ko: "무게", aliases: [] }) &&
        !correctKo("가방무게추", { ko: "무게", aliases: [] }) &&
        !correctKo("아주무거운무게", { ko: "무게", aliases: [] }),
    ),
    "particle/compound leniency without losing strictness",
  );
  // 품사: 책의 뜻이 동사·형용사면 명사형은 허용 답안에 있어도 오답, 명사면 ‘…하다’가 오답, 두 품사가 함께 적혀 있으면 둘 다 정답
  const partFailures = await page.evaluate(() => {
    // [책의 뜻, 허용 답안, 답, 기대] 기대: true 정답 / "꼴" 품사가 다르다는 안내 / false 그 밖의 오답(AI 2차 채점으로)
    const cases = [
      ["선언하다 · 발표하다", ["선언하다", "선언", "공표하다", "공표"], "선언하다", true],
      ["선언하다 · 발표하다", ["선언하다", "선언", "공표하다", "공표"], "공표하다", true],
      ["선언하다 · 발표하다", ["선언하다", "선언", "공표하다", "공표"], "선언", "선언하다"],
      ["선언하다 · 발표하다", ["선언하다", "선언", "공표하다", "공표"], "공표", "공표하다"],
      ["선언하다", ["선포"], "선포", false],
      ["…을 선언하다", ["선언"], "선언", "…을 선언하다"],
      ["(공식적으로, 널리) 선언하다", ["선언"], "선언", "(공식적으로 널리) 선언하다"],
      ["선언(하다)", [], "선언", true],
      ["선언(하다)", [], "선언하다", true],
      ["선언하다 · 선언", ["발표", "발표하다"], "발표", true],
      ["선언하다/선언", ["선언", "선언하다"], "선언", true],
      ["제한하다 · 제한", ["한정", "한정하다"], "한정", true],
      ["치다 · 파업", ["타격"], "타격", true],
      ["행복한", ["행복", "행복하다"], "행복", "행복한"],
      ["행복한", ["행복", "행복하다"], "행복하다", true],
      ["조용히", ["조용"], "조용", "조용히"],
      ["국가의", ["국가"], "국가", "국가의"],
      ["돌보다", ["보살피다", "돌봄"], "돌봄", false],
      ["기부", ["기부금", "기부하다"], "기부하다", "기부"],
      ["기부", ["기부금", "기부하다"], "기부금", true],
      ["선언", ["선포", "선언하다"], "선포", true],
      ["바다", ["해양"], "해양", true],
      ["무게", ["중량"], "몸무게", true],
      ["적절한", ["알맞은"], "알맞은", true],
    ];
    return cases.filter(([ko, aliases, answer, want]) => (correctKo(answer, { ko, aliases }) || koOtherPart(answer, { ko, aliases }) || false) !== want).map((c) => JSON.stringify(c));
  });
  assert(partFailures.length === 0, "part of speech: " + partFailures.join(" / "));
  // 기본 세트: 책에 적힌 뜻은 하나도 빠짐없이 정답이고, declare 의 허용 답안에 남아 있는 ‘선언’은 오답
  assert(
    await page.evaluate(() => {
      const words = sets.find((s) => s.id === "day04").words, declare = words.find((w) => w.en === "declare");
      return words.every((w) => w.ko.split(" · ").every((m) => correctKo(m, w))) && declare.aliases.includes("선언") && !correctKo("선언", declare) && correctKo("공표하다", declare);
    }),
    "printed meanings of the base set stay correct",
  );
  // 영어 읽기 채점: 구·대문자·하이픈 단어도 인식되면 통과, 구의 일부만 말하면 아님
  assert(
    await page.evaluate(
      () =>
        correctEn("give up", { en: "give up" }) &&
        correctEn("I will give up now", { en: "give up" }) &&
        correctEn("christmas", { en: "Christmas" }) &&
        correctEn("email", { en: "e-mail" }) &&
        correctEn("the word is apple", { en: "apple" }) &&
        !correctEn("give", { en: "give up" }) &&
        !correctEn("apples", { en: "apple" }),
    ),
    "reading check handles phrases, capitals and hyphens",
  );
  await page.click("#next");
  await page.click("#unknown");
  await page.click("#next");
  assert(
    (await page.evaluate(() => historyRecords[0].results[0].word.en)) ===
      "apple",
    "snapshot",
  );
  await page.click("#newTest");
  await page.selectOption("#setSelect", "day04");
  // 홈에서 세트를 바꿔도 기록 탭 필터는 그대로(전체), 홈의 최근 결과는 세트와 상관없이 최근 3개
  assert((await page.evaluate(() => document.getElementById("historyFilter").value)) === "all" && (await page.locator("#historyList .history-entry").count()) === 4, "history filter does not follow the selected set");
  const recentText = await page.textContent("#recentResults");
  assert((await page.locator("#recentResults .recent-row").count()) === 3 && recentText.includes("2026-10-11 테스트") && recentText.includes("기본 예제 DAY04"), "home recent results span every set: " + recentText);
  await page.click("#tabHistory");
  await page.selectOption("#historyFilter", "day04");
  await page.click("#tabHome");
  assert(
    (await page.locator("#historyList .history-entry").count()) === 3,
    "set isolation (only the three partial day04 records)",
  );
  const custom = await page.evaluate(
    () => sets.find((s) => s.id !== "day04").id,
  );
  await page.selectOption("#setSelect", custom);
  await page.click("#editSet");
  page.once("dialog", (d) => d.accept());
  await page.click("#deleteSet");
  assert(
    (await page.locator("#historyList .history-entry").count()) === 3,
    "set filter shows only its own records after delete",
  );
  await page.click("#tabHistory");
  await page.selectOption("#historyFilter", "all");
  assert(
    (await page.locator("#historyList .history-entry").count()) === 4,
    "deleted history visible under all sets",
  );
  await page.click("#historyList details:has(.history-retry) summary");
  await page.click(".history-retry");
  assert(
    (await page.evaluate(() => queue.length)) === 2,
    "deleted snapshot retry",
  );
  page.once("dialog", (d) => d.accept());
  await page.click("#backSettings");
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem(
      "day04_wordtest_history_v1",
      JSON.stringify([
        {
          id: "legacy",
          mode: "en_ko",
          range: "121~160",
          completedAt: new Date().toISOString(),
          results: [{ id: 121, pass: false, unknown: true }],
        },
      ]),
    );
    localStorage.setItem("day04_wordtest_missed_v2", "[121]");
  });
  await page.reload();
  assert(
    (await page.evaluate(() => historyRecords[0].results[0].word.en)) ===
      "authority",
    "migration",
  );
  assert(
    await page.evaluate(
      () => !!localStorage.getItem("daily_vocab_legacy_backup_v1"),
    ),
    "migration backup",
  );
  assert((await page.evaluate(() => lastMissed[0])) === 121, "migrate missed");
  // 서버에서 복원한 요약 기록(restored: 점수는 total/correct, results 는 틀린 단어만)도 저장·새로고침·백업 왕복을 지난다(같은 id는 한 번만 가져옴)
  await page.evaluate(() =>
    persistHistory([
      { id: "restored-1", setId: "day04", setName: "기본 예제 DAY04", mode: "en_ko", range: "121~130번", startedAt: "2026-10-01T00:00:00.000Z", completedAt: "2026-10-01T00:05:00.000Z", activeMs: 1000, restored: true, restoredAt: "2026-10-02T00:00:00.000Z", total: 10, correct: 9, results: [{ id: 121, word: { id: 121, en: "authority", ko: "권위", ipa: "", hangul: "", aliases: [] }, pass: false, unknown: true }] },
      ...historyRecords,
    ]),
  );
  await page.reload();
  assert((await page.evaluate(() => [historyRecords.length, historyRecords.filter((r) => r.restored).length, recordScore(historyRecords.find((r) => r.restored)).pct])).join() === "2,1,90", "restored summary record survives a reload with its own score");
  await page.click("#tabHistory");
  assert((await page.textContent("#historyList")).includes("9 / 10 · 90점") && (await page.textContent("#historyList")).includes("☁️ 다른 기기"), "restored record rendered from total/correct");
  // 범위 시험을 끝내면 이번에 푼 단어만 오답이 바뀌고 다른 범위의 틀린 단어(150)는 남는다(전에는 이번 시험의 오답으로 통째로 바뀌었다)
  await page.evaluate(() => { localStorage.setItem("daily_vocab_missed_day04", "[150,125]"); selectSet("day04"); });
  await page.click("#tabHome");
  await page.click('[data-mode="en_ko"]');
  await page.uncheck("#shuffle");
  await page.selectOption("#range", "0");
  await page.click("#start");
  for (let i = 0; i < 10; i++) {
    if ((await page.evaluate(() => question.w.id)) === 125) {
      await page.fill("#answerInput", "방해하다");
      await page.click("#check");
    } else await page.click("#unknown");
    await page.click("#next");
  }
  assert(await page.isVisible("#finish"), "range test finished");
  const missedAfter = await page.evaluate(() => JSON.parse(localStorage.getItem("daily_vocab_missed_day04")).sort((a, b) => a - b).join());
  assert(missedAfter === "121,122,123,124,126,127,128,129,130,150", "missed list keeps other ranges: " + missedAfter);
  // Android 뒤로 가기: 끝난 시험 화면(버튼이 동작하지 않고 하단 탭이 없음)으로 돌아가지 않고 홈으로
  await page.goBack();
  assert((await page.isVisible("#home")) && (await page.isHidden("#quiz")) && (await page.isVisible(".tabbar")), "back after finishing lands on home, not the dead quiz screen");
  // 쉬던 시험을 버리고 새로 시작해도 지금 고른 방식(한글 → 영어)으로 시작한다
  await page.click("#start");
  await page.click("#unknown");
  await page.click("#next");
  await page.click("#pauseQuiz");
  await page.click('[data-mode="ko_en"]');
  page.once("dialog", (d) => d.accept());
  await page.click("#start");
  assert((await page.evaluate(() => [mode, sessionMeta.mode, historyRecords[0].mode, historyRecords[0].partial].join())) === "ko_en,ko_en,en_ko,true", "abandoned paused test keeps its own mode and the new test uses the chosen one");
  page.once("dialog", (d) => d.accept());
  await page.click("#backSettings");
  await page.click("#tabHistory");
  await page.click("#tabSettings");
  const downloadPromise = page.waitForEvent("download");
  await page.click("#exportSets");
  const download = await downloadPromise;
  const path = await download.path();
  await page.setInputFiles("#importSets", path);
  await page.waitForTimeout(200);
  assert((await page.evaluate(() => sets.length)) === 2, "JSON import");
  assert((await page.evaluate(() => [historyRecords.length, historyRecords.filter((r) => r.restored).length])).join() === "7,1", "import copies normal records and keeps a single copy of the restored record (4 on the device: restored, legacy, range test, abandoned pause)");
  // 기록 용량: 최신 200개는 그대로 두고 그보다 오래된 기록은 요약 기록(compacted: 점수 total/correct + 틀린 단어만)으로 줄인다.
  // 이 기능 전에 쌓인 기록은 앱을 열 때 줄이고(읽지 못한 기록이 섞여 있으면 원본을 보호하려고 쓰지 않음), 기록 탭·다시 풀기·CSV 는 그대로 된다.
  const HISTORY = "daily_vocab_history_v2";
  const seedHistory = (n, size, wrong, extra = []) =>
    page.evaluate(([n, size, wrong, extra, key]) => {
      const at = (i, m) => new Date(Date.UTC(2026, 8, 1) - i * 3600000 + m * 60000).toISOString();
      const list = Array.from({ length: n }, (_, i) => ({
        id: "bulk-" + i, setId: "day04", setName: "기본 예제 DAY04", mode: "en_ko", range: "전체 " + size + "단어", startedAt: at(i, 0), completedAt: at(i, 1), activeMs: 60000,
        results: Array.from({ length: size }, (_, k) => { const w = defaultWords[k % defaultWords.length]; return { id: w.id, word: structuredClone(w), pass: k >= wrong, unknown: k === 0 }; }),
      }));
      const raw = JSON.stringify([...list, ...extra]);
      localStorage.setItem(key, raw);
      return raw;
    }, [n, size, wrong, extra, HISTORY]);
  // 읽지 못한 기록이 섞여 있으면 앱을 열어도 저장 자료를 다시 쓰지 않는다(원본 보호)
  const guardedRaw = await seedHistory(230, 10, 3, [{ id: "broken", mode: "nope" }]);
  await page.reload();
  assert((await page.evaluate((k) => localStorage.getItem(k), HISTORY)) === guardedRaw && (await page.evaluate(() => historyRecords.length === 230 && historyRecords.every((r) => !r.compacted))), "history with an unreadable record is not rewritten on launch");
  const bulkRaw = await seedHistory(230, 10, 3);
  await page.reload();
  const shape = await page.evaluate((k) => {
    const stored = JSON.parse(localStorage.getItem(k));
    return { n: historyRecords.length, full: historyRecords.filter((r) => !r.compacted).length, first: historyRecords.findIndex((r) => r.compacted), oldest: historyRecords[229], pct: recordScore(historyRecords[229]).pct, stored: [stored.length, stored[229].compacted, stored[199].compacted].join(), length: localStorage.getItem(k).length };
  }, HISTORY);
  assert(shape.n === 230 && shape.full === 200 && shape.first === 200 && shape.stored === "230,true,", "newest 200 kept in full, older ones compacted and stored on launch: " + JSON.stringify([shape.n, shape.full, shape.first, shape.stored]));
  const oldest = shape.oldest;
  assert(oldest.id === "bulk-229" && oldest.compacted === true && !oldest.restored && oldest.total === 10 && oldest.correct === 7 && shape.pct === 70 && oldest.results.length === 3 && oldest.results.every((x) => !x.pass && x.word.en) && oldest.results[0].unknown === true && oldest.results[0].word.id === 121, "compacted record keeps score and missed words: " + JSON.stringify(oldest).slice(0, 300));
  const originalOldest = JSON.stringify(JSON.parse(bulkRaw)[229]).length;
  assert(shape.length < bulkRaw.length && JSON.stringify(oldest).length < originalOldest / 2, "stored history got smaller: " + [shape.length, bulkRaw.length, JSON.stringify(oldest).length, originalOldest].join(" / "));
  await page.click("#tabHistory");
  await page.selectOption("#historyFilter", "all");
  const oldestEntry = page.locator("#historyList .history-entry").nth(229);
  const oldestText = await oldestEntry.textContent();
  assert((await page.locator("#historyList .history-entry").count()) === 230 && oldestText.includes("7 / 10 · 70점") && oldestText.includes("모름 1개 포함") && oldestText.includes("틀린 단어 3개 보기") && !oldestText.includes("다른 기기"), "compacted entry in the history tab: " + oldestText);
  await oldestEntry.locator("summary").click();
  await oldestEntry.locator(".history-retry").click();
  assert((await page.isVisible("#quiz")) && (await page.evaluate(() => queue.map((w) => w.en).sort().join())) === "authority,devote,indicate", "retry from a compacted record quizzes its missed words");
  page.once("dialog", (d) => d.accept());
  await page.click("#backSettings");
  await page.click("#tabHistory");
  const csvDownload = page.waitForEvent("download");
  await page.click("#exportHistory");
  const csvRows = require("fs").readFileSync(await (await csvDownload).path(), "utf8").split("\r\n");
  assert(csvRows.length === 231 && csvRows[230].endsWith('"7","10","70","1","121 122 123","121","",""'), "CSV row of a compacted record: " + csvRows[230]);
  // 새 기록을 저장하면 200번째였던 기록이 요약 기록이 된다(가장 최근 200개는 언제나 그대로)
  await page.click("#tabHome");
  await page.click('[data-mode="en_ko"]');
  await page.click("#start");
  await page.click("#unknown");
  await page.click("#next");
  page.once("dialog", (d) => d.accept());
  await page.click("#backSettings");
  assert((await page.evaluate(() => [historyRecords.length, historyRecords.filter((r) => !r.compacted).length, historyRecords[200].id, historyRecords[200].compacted].join())) === "231,200,bulk-199,true", "saving a new record compacts the 201st");
  // 큰 시험: 그대로 두는 기록은 합쳐 60만 자까지, 기록 전체가 150만 자를 넘으면 가장 오래된 요약 기록부터 틀린 단어 목록을 비운다(점수는 남는다)
  await seedHistory(60, 200, 200);
  await page.reload();
  const big = await page.evaluate((k) => {
    const full = historyRecords.findIndex((r) => r.compacted);
    const last = historyRecords[59];
    return {
      n: historyRecords.length, full, prefix: historyRecords.slice(full).every((r) => r.compacted), fullChars: JSON.stringify(historyRecords.slice(0, full)).length, stored: localStorage.getItem(k).length,
      kept: historyRecords[full].results.length, emptied: historyRecords.filter((r) => r.compacted && !r.results.length).length, last: [last.total, last.correct, last.results.length, missedComplete(last)].join(),
    };
  }, HISTORY);
  assert(big.n === 60 && big.full >= 1 && big.full < 20 && big.prefix && big.fullChars <= 600000, "full records capped by size: " + JSON.stringify(big));
  assert(big.stored <= 1500000 && big.kept === 200 && big.emptied > 0 && big.emptied < 59 && big.last === "200,0,0,false", "oldest summaries lose their word lists to stay under the cap: " + JSON.stringify(big));
  await page.click("#tabHistory");
  const emptiedText = await page.locator("#historyList .history-entry").nth(59).textContent();
  assert(emptiedText.includes("0 / 200 · 0점") && emptiedText.includes("오답 200") && !emptiedText.includes("모름") && !emptiedText.includes("틀린 단어"), "score-only summary entry: " + emptiedText);
  await page.evaluate(() => {
    Storage.prototype.setItem = function () {
      throw Error("quota");
    };
  });
  await page.click("#tabHome");
  await page.click("#createSet");
  await page.fill("#setName", "저장 실패");
  await page.click("#toggleDraftText");
  await page.fill("#wordDraft", "1\tcat\t고양이");
  await page.check("#confirmed");
  await page.click("#saveSet");
  assert(
    (await page.textContent("#setStatus")).includes("저장 실패"),
    "quota warning",
  );
  assert(errors.length === 0, "browser errors " + errors.join(","));
  console.log(
    "PASS: 3 modes, 40-word default, editing, strict grading, set isolation, deleted history retry, migration backup, restored record format, JSON round trip, history compaction (newest 200 in full, summaries on launch/save, history tab/retry/CSV, size caps, unreadable history not rewritten), quota failure",
  );
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
