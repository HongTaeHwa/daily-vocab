// 포인트(docs/POINTS.md) — 두 앱. 적립은 가족 서버가 하고(가짜 Worker tests/lib/fake-family-worker.cjs 가 같은 규칙으로) 앱은 받은 값을 보여 준다.
// 아이 앱: 꺼져 있으면 카드·결과 줄 없음 → 보호자가 켜면 홈 🪙 카드 → 시험 끝 → 결과 화면 ‘+NP 받았어요’(첫 점수) → 같은 시험 다시는 ‘포인트가 없어요’
//          → 틀린 단어 다시 풀기(기록 review: true) +2P → 포인트 화면(GET /points, 가족 코드: 잔액·환산·내역) → 끄면 카드 사라짐 → 옛 Worker 면 아무것도 없음.
// 보호자 앱: 🪙 포인트 탭(꺼짐) → 켜기 {pointsEnabled:true} → 비율 {pointRate:20} → 내역(⚠️ 화면 이탈)·오늘 카드 한 줄 → 교환(모자라면 요청 없음, 확인 창, 본문·잔액)
//          → 조정(사유 필수, 0 아래로 안 감) → 끄기 → 옛 Worker 면 ‘다시 배포’ 안내.
const { chromium } = require("playwright");
const { createFakeWorker } = require("./lib/fake-family-worker.cjs");
(async () => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ["--no-sandbox"],
  });
  const errors = [];
  const assert = (v, m) => {
    if (!v) throw Error(m);
  };
  const waitFor = async (fn, m, ms = 6000) => {
    const t0 = Date.now();
    while (!(await fn())) {
      if (Date.now() - t0 > ms) throw Error("timeout: " + m);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const SERVER = "https://ai.test", FAMILY_CODE = "family-1234", PARENT_CODE = "parent-9999";
  const HANEUL = "11111111-2222-4333-8444-555555555555", HANEUL_CODE = "483921";
  const url = process.env.APP_URL || "http://127.0.0.1:8000/daily-vocab/";
  const newPage = async (width) => {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: "block" });
    page.on("pageerror", (e) => errors.push(e.message));
    return page;
  };

  // ===== 아이 앱 =====
  const joinChild = async (page) => {
    await page.goto(url);
    await page.evaluate((cfg) => localStorage.setItem("daily_vocab_ai_v2", JSON.stringify(cfg)), { server: SERVER, passcode: FAMILY_CODE });
    await page.reload();
    await page.click("#tabSettings");
    await page.evaluate(() => { document.getElementById("familySettings").open = true; });
    await page.fill("#childCode", HANEUL_CODE);
    await page.click("#joinChild");
    await waitFor(() => page.evaluate(() => document.getElementById("familyStatus").textContent.includes("마지막 전송")), "joined");
  };
  // 121~130번 10문제: authority 만 맞히면 1/10(10점), 모두 모르면 0점
  const takeTest = async (page, right) => {
    await page.click("#tabHome");
    await page.click('[data-mode="en_ko"]');
    await page.selectOption("#range", "0");
    await page.uncheck("#shuffle");
    await page.click("#start");
    for (let i = 0; i < 10; i++) {
      if (right && (await page.evaluate(() => question.w.en)) === "authority") {
        await page.fill("#answerInput", "권위");
        await page.click("#check");
      } else await page.click("#unknown");
      await page.click("#next");
    }
    assert(await page.isVisible("#finish"), "test finished");
  };
  const finishText = (page) => page.textContent("#finishPoints");
  {
    const page = await newPage(800);
    // 옛 Worker 처럼 /sets 는 404(예제 세트 40단어를 그대로 쓴다)
    const { children, paths, seedChild } = await createFakeWorker(page, { server: SERVER, familyCode: FAMILY_CODE, parentCode: PARENT_CODE, setSync: false, daily: false });
    const haneul = seedChild(HANEUL, "하늘", HANEUL_CODE);
    await joinChild(page);
    await page.click("#tabHome");
    assert(await page.isHidden("#pointCard"), "no point card while points are off");
    assert((await page.evaluate(() => JSON.parse(localStorage.getItem("daily_vocab_family_v1")).settings.points.enabled)) === false, "summary stored (off)");

    // 보호자가 켠다 → 앱을 다시 열면 /settings 로 받아 홈 카드
    haneul.plan = { pointsEnabled: true, pointRate: 10, pointsSince: new Date(Date.now() - 1000).toISOString() };
    await page.reload();
    await waitFor(() => page.isVisible("#pointCard"), "point card after the parent turned points on");
    assert((await page.textContent("#pointBalance")) === "0P" && (await page.textContent("#pointToday")).includes("오늘은 아직 없어요"), "empty card: " + (await page.textContent("#pointCard")));

    // 첫 시험: 1/10 = 10점 → 1P
    await takeTest(page, true);
    await waitFor(async () => (await finishText(page)).includes("받았어요"), "points line on the result screen");
    let text = await finishText(page);
    assert(text.includes("🪙 +1P 받았어요") && text.includes("모은 포인트 1P") && text.includes("+1P · 첫 점수 10점"), "first score line: " + text);
    const sent = paths("/sync").flatMap((r) => r.body.records).find((r) => r.total === 10 && r.correct === 1);
    assert(sent && !("review" in sent) && !("points" in sent), "the device sends the record only (no points claim): " + JSON.stringify(sent));
    await page.click("#newTest");
    assert((await page.textContent("#pointBalance")) === "1P" && (await page.textContent("#pointToday")).includes("오늘 +1P"), "card after the first test: " + (await page.textContent("#pointCard")));

    // 같은 시험 다시(전부 맞혀도) → 포인트 없음 안내, 잔액 그대로
    await takeTest(page, true);
    await waitFor(async () => (await finishText(page)).includes("포인트가 없어요"), "no points for a retake");
    assert(haneul.pointState.balance === 1, "retake does not add points");
    await page.click("#newTest");

    // 틀린 단어 다시 풀기 → 기록 review: true → +2P(하루 한 번)
    await page.click("#review");
    for (let i = 0; i < 9; i++) {
      await page.click("#unknown");
      await page.click("#next");
    }
    await waitFor(async () => (await finishText(page)).includes("받았어요"), "review points line");
    text = await finishText(page);
    assert(text.includes("+2P 받았어요") && text.includes("틀린 단어 다시 풀기") && text.includes("모은 포인트 3P"), "review line: " + text);
    assert(paths("/sync").flatMap((r) => r.body.records).some((r) => r.review === true && r.total === 9), "review record flagged");
    await page.click("#newTest");
    await page.click("#review");
    for (let i = 0; i < 9; i++) {
      await page.click("#unknown");
      await page.click("#next");
    }
    await waitFor(async () => (await finishText(page)).includes("하루에 한 번"), "second review the same day has no points");
    await page.click("#newTest");

    // 중단한 시험은 줄이 없다
    await page.click("#start");
    await page.click("#unknown");
    await page.click("#next");
    page.once("dialog", (d) => d.accept());
    await page.click("#backSettings");
    await waitFor(() => page.isVisible("#finish"), "stopped test shows the result");
    assert(await page.isHidden("#finishPoints"), "no points line for a stopped test");
    await page.click("#newTest");

    // 포인트 화면: 가족 코드로 내역을 받아 잔액·환산·내역
    const before = paths("/points/" + HANEUL, "GET").length;
    await page.click("#pointCard");
    assert(await page.isVisible("#points"), "points view opened");
    await waitFor(() => page.evaluate(() => document.querySelectorAll("#pointsList .point-row").length === 2), "ledger rows");
    const listReq = paths("/points/" + HANEUL, "GET")[before];
    assert(listReq.passcode === FAMILY_CODE && listReq.search.includes("limit=50"), "ledger request: " + listReq.search);
    assert((await page.textContent("#pointsBalance")) === "3P" && (await page.textContent("#pointsWon")).includes("= 30원 (1P = 10원)"), "balance and money: " + (await page.textContent("#pointsWon")));
    const rows = await page.$$eval("#pointsList .point-row", (els) => els.map((e) => e.textContent));
    assert(rows[0].includes("틀린 단어 다시 풀기") && rows[0].includes("+2P") && rows[1].includes("첫 점수 10점 (1/10)") && rows[1].includes("+1P"), "ledger: " + JSON.stringify(rows));
    assert(await page.isHidden("#pointsMore") && (await page.textContent("#pointsRules")).includes("어떻게 모아요?"), "no more button, rules shown");
    assert(await page.evaluate(() => document.getElementById("tabHome").classList.contains("active")), "home tab stays active on the points view");
    await page.click("#closePoints");
    assert(await page.isVisible("#home"), "back to home");

    // 보호자가 끄면 카드가 사라진다
    haneul.plan = { ...haneul.plan, pointsEnabled: false };
    await page.reload();
    await waitFor(() => page.evaluate(() => JSON.parse(localStorage.getItem("daily_vocab_family_v1")).settings.points?.enabled === false), "off received");
    assert(await page.isHidden("#pointCard"), "card hidden after points were turned off");
    assert(children.get(HANEUL).pointState.balance === 3, "balance kept on the server");
    await page.close();
  }
  {
    // 옛 Worker(포인트 없음): 카드도 결과 줄도 없다
    const page = await newPage(800);
    const { seedChild } = await createFakeWorker(page, { server: SERVER, familyCode: FAMILY_CODE, parentCode: PARENT_CODE, setSync: false, daily: false, points: false });
    seedChild(HANEUL, "하늘", HANEUL_CODE);
    await joinChild(page);
    await takeTest(page, false);
    assert((await page.isHidden("#finishPoints")) && (await page.evaluate(() => JSON.parse(localStorage.getItem("daily_vocab_family_v1")).settings.points)) === null, "old Worker: no points line");
    await page.click("#newTest");
    assert(await page.isHidden("#pointCard"), "old Worker: no point card");
    await page.close();
  }

  // ===== 보호자 앱 =====
  const openParent = async (page, hash) => {
    await page.goto(url); // 같은 origin 의 아이 앱에서 보호자 저장소를 미리 넣는다
    await page.evaluate((s) => localStorage.setItem("daily_vocab_parent_v1", JSON.stringify(s)), { parentCode: PARENT_CODE, server: SERVER });
    await page.goto(url + "parent.html" + hash);
  };
  const noteHas = (page, id, t) => page.evaluate(([i, x]) => document.getElementById(i).textContent.includes(x), [id, t]);
  {
    const page = await newPage(420);
    const fake = await createFakeWorker(page, { server: SERVER, familyCode: FAMILY_CODE, parentCode: PARENT_CODE });
    const { paths } = fake;
    const haneul = fake.seedChild(HANEUL, "하늘", HANEUL_CODE);
    haneul.devices = { "dev-a": { label: "iPhone", joinedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() } };
    await openParent(page, "#/child/" + HANEUL + "/points");
    await waitFor(() => page.isVisible("#panelPoints"), "points tab");
    await waitFor(async () => (await page.textContent("#pointsLedgerStatus")).includes("켜면 그때부터"), "empty ledger while off");
    assert((await page.textContent("#pointsState")) === "꺼짐" && (await page.textContent("#pointsBalance")) === "0P" && !(await page.isChecked("#pointsEnabled")), "off state");
    assert(await page.evaluate(() => document.getElementById("subPoints").classList.contains("active")), "points sub tab active");
    assert((await page.$$eval("#pointsRate option", (o) => o.map((x) => x.value))).join() === "1,5,10,20,50,100" && (await page.inputValue("#pointsRate")) === "10", "rate choices");

    // 켜기·비율: 그 항목만 저장
    await page.check("#pointsEnabled");
    await waitFor(() => noteHas(page, "pointsSetStatus", "포인트를 켰어요"), "points turned on");
    let plans = paths("/family/" + HANEUL + "/plan", "POST");
    assert(JSON.stringify(plans[plans.length - 1].body) === JSON.stringify({ pointsEnabled: true }) && plans[plans.length - 1].passcode === PARENT_CODE, "enable body: " + JSON.stringify(plans[plans.length - 1].body));
    assert((await page.textContent("#pointsState")) === "켜짐" && typeof haneul.plan.pointsSince === "string", "on state");
    await page.selectOption("#pointsRate", "20");
    await waitFor(() => noteHas(page, "pointsSetStatus", "1P = 20원으로 바꿨어요"), "rate saved");
    plans = paths("/family/" + HANEUL + "/plan", "POST");
    assert(JSON.stringify(plans[plans.length - 1].body) === JSON.stringify({ pointRate: 20 }) && haneul.plan.pointsEnabled === true, "rate body keeps the rest");

    // 아이가 시험을 본다(서버 적립): 세트 100점(화면 이탈 2회) 10P + 오늘의 단어 90점 8P + 끝까지 3P
    const at = (s) => new Date(Date.now() + s * 1000).toISOString();
    const day = (() => {
      const d = new Date();
      return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
    })();
    fake.awardPoints(haneul, [
      { id: "p1", setName: "하늘 DAY04", mode: "en_ko", total: 10, correct: 10, completedAt: at(1), awayCount: 2 },
      { id: "p2", setName: "오늘의 단어", mode: "en_ko", total: 10, correct: 9, completedAt: at(2), daily: day },
    ]);
    await page.reload();
    await waitFor(() => page.evaluate(() => document.querySelectorAll("#pointsLedger .point-row").length === 3), "ledger after the child's tests");
    const listReq = paths("/family/" + HANEUL + "/points", "GET").pop();
    assert(listReq.passcode === PARENT_CODE && listReq.search.includes("limit=50"), "parent ledger request");
    assert((await page.textContent("#pointsBalance")) === "21P" && (await page.textContent("#pointsWon")) === "= 420원", "balance: " + (await page.textContent("#pointsWon")));
    assert((await page.textContent("#pointsStats")).includes("오늘 +21P") && (await page.textContent("#pointsStats")).includes("최근 7일 +21P"), "stats: " + (await page.textContent("#pointsStats")));
    let rows = await page.$$eval("#pointsLedger .point-row", (els) => els.map((e) => e.textContent));
    assert(rows[0].includes("오늘의 단어 끝까지 풀기") && rows[0].includes("+3P") && rows[1].includes("📬 오늘의 단어") && rows[1].includes("첫 점수 90점 (9/10)") && rows[1].includes("+8P"), "ledger top: " + JSON.stringify(rows));
    assert(rows[2].includes("하늘 DAY04") && rows[2].includes("첫 점수 100점 (10/10)") && rows[2].includes("⚠️ 화면 이탈 2회") && rows[2].includes("+10P"), "away flag in the ledger: " + rows[2]);

    // 교환: 모자라면 요청 없음 → 확인 창 → 본문·잔액·내역
    await page.fill("#redeemPoints", "30");
    assert((await page.textContent("#redeemWon")).includes("30P = 600원") && (await page.textContent("#redeemWon")).includes("지금 21P 있어요"), "redeem preview: " + (await page.textContent("#redeemWon")));
    await page.click("#redeemGo");
    assert((await noteHas(page, "redeemStatus", "포인트가 모자라요")) && paths("/family/" + HANEUL + "/points", "POST").length === 0, "too many points: no request");
    await page.fill("#redeemPoints", "10");
    await page.fill("#redeemNote", "현금");
    let asked = "";
    page.once("dialog", (d) => {
      asked = d.message();
      d.accept();
    });
    await page.click("#redeemGo");
    await waitFor(() => noteHas(page, "redeemStatus", "교환했어요. 10P → 200원 · 남은 포인트 11P"), "redeemed");
    assert(asked.includes("10P(200원)"), "confirm text: " + asked);
    let actions = paths("/family/" + HANEUL + "/points", "POST");
    assert(JSON.stringify(actions[0].body) === JSON.stringify({ type: "redeem", points: 10, note: "현금" }) && actions[0].passcode === PARENT_CODE, "redeem body: " + JSON.stringify(actions[0].body));
    await waitFor(async () => (await page.textContent("#pointsBalance")) === "11P", "balance after redeeming");
    rows = await page.$$eval("#pointsLedger .point-row", (els) => els.map((e) => e.textContent));
    assert(rows.length === 4 && rows[0].includes("🎁 교환") && rows[0].includes("200원 · 현금") && rows[0].includes("−10P"), "redeem row: " + rows[0]);
    assert((await page.inputValue("#redeemPoints")) === "" && (await page.textContent("#pointsStats")).includes("10P 교환"), "form cleared, stats");

    // 조정: 사유 필수 → 잔액보다 많이 빼도 0까지만
    await page.evaluate(() => { document.getElementById("adjustBox").open = true; });
    await page.fill("#adjustPoints", "5");
    await page.click("#adjustGo");
    assert((await noteHas(page, "adjustStatus", "사유를 적어 주세요")) && paths("/family/" + HANEUL + "/points", "POST").length === 1, "adjust needs a reason");
    await page.fill("#adjustNote", "방 청소 칭찬");
    await page.click("#adjustGo");
    await waitFor(() => noteHas(page, "adjustStatus", "5P 더했어요 · 지금 16P"), "gift added");
    actions = paths("/family/" + HANEUL + "/points", "POST");
    assert(JSON.stringify(actions[1].body) === JSON.stringify({ type: "adjust", points: 5, note: "방 청소 칭찬" }), "adjust body");
    await page.fill("#adjustPoints", "-100");
    await page.fill("#adjustNote", "바로잡기");
    await page.click("#adjustGo");
    await waitFor(() => noteHas(page, "adjustStatus", "16P 뺐어요 · 지금 0P"), "never below zero");
    rows = await page.$$eval("#pointsLedger .point-row", (els) => els.map((e) => e.textContent));
    assert(rows[0].includes("보호자 조정") && rows[0].includes("바로잡기") && rows[0].includes("−16P") && rows[1].includes("🎁 보호자 선물") && rows[1].includes("+5P"), "adjust rows: " + JSON.stringify(rows.slice(0, 2)));

    // 오늘 카드 한 줄
    fake.awardPoints(haneul, [{ id: "p3", setName: "하늘 DAY05", mode: "en_ko", total: 10, correct: 8, completedAt: at(3) }]);
    await page.goto(url + "parent.html#/");
    await page.click("#refreshFamily");
    await waitFor(() => page.evaluate(() => document.querySelector(".points-line")?.textContent.includes("🪙 6P (오늘 +27)")), "today card points line");

    // 끄기: 잔액은 남고 카드 줄은 사라진다
    await page.goto(url + "parent.html#/child/" + HANEUL + "/points");
    await waitFor(() => page.isVisible("#panelPoints"), "points tab again");
    await page.uncheck("#pointsEnabled");
    await waitFor(() => noteHas(page, "pointsSetStatus", "포인트를 껐어요"), "points turned off");
    assert((await page.textContent("#pointsState")) === "꺼짐" && (await page.textContent("#pointsBalance")) === "6P", "off keeps the balance");
    await page.goto(url + "parent.html#/");
    await waitFor(() => page.isVisible("#familyOverview .child-card"), "today cards");
    assert((await page.$(".points-line")) === null, "no points line while off");
    // 좁은 화면에서도 가로로 넘치지 않는다
    await page.goto(url + "parent.html#/child/" + HANEUL + "/points");
    await waitFor(() => page.isVisible("#panelPoints"), "points tab for the layout check");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "points tab fits a phone");
    await page.close();
  }
  {
    // 옛 Worker: ‘다시 배포’ 안내만
    const page = await newPage(420);
    const fake = await createFakeWorker(page, { server: SERVER, familyCode: FAMILY_CODE, parentCode: PARENT_CODE, points: false });
    fake.seedChild(HANEUL, "하늘", HANEUL_CODE);
    await openParent(page, "#/child/" + HANEUL + "/points");
    await waitFor(() => page.isVisible("#pointsOld"), "old Worker notice");
    assert((await page.textContent("#pointsOld")).includes("다시 배포") && (await page.isHidden("#pointsMain")), "old Worker: redeploy notice only");
    assert(fake.paths("/family/" + HANEUL + "/points").length === 0, "old Worker: no points request");
    await page.close();
  }

  assert(errors.length === 0, "page errors: " + errors.join(" | "));
  console.log("PASS: points — child app (card after the parent turns it on, first-score line, retake/second review/stopped test, review flag, points view, off, old Worker) + parent app (enable/rate bodies, ledger with away flag, redeem guard/confirm/body, adjust reason/floor, today card line, off, old Worker)");
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
