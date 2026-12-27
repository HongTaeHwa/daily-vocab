"use strict";
// sets.js — 세트 저장소(기기에 저장·이름 바꾸기·삭제), 세트 편집기 연결(editor.js SetEditor), 백업/가져오기, 보호자 설정(AI 연결),
// AI 2차 채점 요청, 단어 찾기, 문제 물어보기, 설치·서비스워커. 시험 진행·기록·화면 전환은 quiz.js 에 있다. 보호자 설정(AI 연결) 동작은 바꾸지 않는다.
// shared.js 의 서버 주소·단어 규칙·초안 파서·사진 도우미(family.js·테스트도 이 전역 이름을 쓴다). clean 은 tidy 의 옛 이름.
const { AI_SERVER_DEFAULT, normalizeServer, WORD_PATTERN, parseDraft, preparePhoto, canvasToBase64Jpeg, readJson, writeJson } = Shared;
const clean = tidy;
const SETS_LOCKED_TEXT = "🔒 보호자가 세트 고치기를 잠갔어요. 세트는 보호자 폰에서 고칠 수 있어요.";
// 연결된 아이 기기에서 보호자가 세트 고치기를 잠갔는지(family.js).
function setsLockedNow() {
  return typeof childSetsLocked === "function" && childSetsLocked();
}
const status = (text) => {
  $("setStatus").textContent = text;
};
function persistSets(next) {
  if (!storageAvailable) {
    status("저장 자료 오류를 먼저 해결하세요. 기존 자료를 덮어쓰지 않습니다.");
    return false;
  }
  try {
    localStorage.setItem(setsKey, JSON.stringify(next));
    sets = next;
    return true;
  } catch (e) {
    status("저장 실패: 공간 또는 브라우저 설정을 확인하고 JSON으로 백업하세요.");
    return false;
  }
}

// ---- 세트 편집기 (editor.js): 화면·검증·사진 인식·AI 채우기는 모듈이, 저장·이름 바꾸기·삭제는 아래 콜백이 한다 ----
// 보호자가 아이에게 보낼 세트는 보호자 앱(parent.js)이 같은 편집기 모듈로 따로 만든다.
// AI 브리지: 편집기가 쓸 때마다 그때의 AI 연결 설정으로 만든다. 설정이 없으면 null → onNeedAi 가 설정 화면으로 안내한다.
function aiBridge() {
  const config = aiConfig();
  if (!config) return null;
  return {
    recognize: (image, mediaType, signal) => aiRequest(config, "/recognize", { image, mediaType }, signal),
    define: (words, signal) => aiRequest(config, "/define", { words }, signal),
  };
}
SetEditor.mount($("editor"), {
  ai: aiBridge,
  // 시험 중에는 저장·이름 바꾸기를 하지 않고, 보호자가 세트 고치기를 잠갔으면(편집 중에 잠겨도) 저장·이름 바꾸기·삭제를 거절한다.
  guard: (action) => (action !== "delete" && sessionRunning ? false : setsLockedNow() ? SETS_LOCKED_TEXT : true),
  onSave(set) {
    keepWordDetails(set);
    return saveSetLocally(set);
  },
  onClose() {
    showView("home");
  },
  onRename: renameSetLocally,
  onDelete: deleteSetLocally,
  onNeedAi(reason) {
    SetEditor.setStatus("먼저 설정 → ‘보호자 설정 · AI 연결’에서 AI 서버 주소와 접속 코드를 입력하세요.");
    showView("settings");
    $("aiSettings").open = true;
    $("aiStatus").textContent = reason;
    $("aiSettings").scrollIntoView({ behavior: "smooth", block: "center" });
  },
});
// 홈의 ‘새 세트’·‘단어 보기·수정’이 부른다.
function openEditor(set) {
  const locked = setsLockedNow(); // 보호자가 아이 기기에서 세트 고치기를 잠갔다: 새 세트는 열지 않고, 있는 세트는 읽기 전용 ‘단어 보기’
  if (locked && !set) {
    status(SETS_LOCKED_TEXT);
    return;
  }
  if (!SetEditor.open(set || null, { readOnly: locked, readOnlyText: SETS_LOCKED_TEXT })) return;
  showView("editor");
}
$("createSet").onclick = () => openEditor();
$("editSet").onclick = () => openEditor(sets.find((s) => s.id === activeSetId));
$("resumeEditor").onclick = () => {
  if (SetEditor.isOpen()) showView("editor");
};
// 같은 세트를 고쳐 저장하면 번호·영어가 같은 단어의 원래 id(숫자)·발음·한글 발음을 이어받는다.
function keepWordDetails(set) {
  const previous = sets.find((s) => s.id === set.id);
  for (const w of set.words) {
    const old = previous?.words.find((x) => String(x.id) === w.id && x.en === w.en);
    if (old) {
      w.id = old.id;
      w.ipa = w.ipa || old.ipa;
      w.hangul = old.hangul;
    }
  }
}
function saveSetLocally(set) {
  const { id, name, words } = set;
  const previous = sets.find((s) => s.id === id);
  const index = sets.findIndex((s) => s.id === id);
  const next = index >= 0 ? [...sets.slice(0, index), set, ...sets.slice(index + 1)] : [...sets, set];
  if (!persistSets(next)) return false;
  if (previous && previous.name !== name && historyRecords.some((r) => r.setId === id))
    persistHistory(historyRecords.map((r) => (r.setId === id ? { ...r, setName: name } : r)));
  SetEditor.close();
  selectSet(id);
  showView("home");
  status(`‘${name}’ 세트를 저장했어요 (${words.length}단어). 아래에서 시험을 시작해 보세요.`);
  if (typeof queueSetsSync === "function") queueSetsSync(); // family.js: 연결된 아이의 다른 기기·보호자에게도 같은 세트가 가도록
  return true;
}
function renameSetLocally(target, name) {
  if (!name || name.length > 120) {
    status("세트 이름을 1~120자로 입력하세요.");
    return false;
  }
  const next = sets.map((s) => (s.id === target.id ? { ...s, name, updatedAt: new Date().toISOString() } : s));
  if (!persistSets(next)) return false;
  if (historyRecords.some((r) => r.setId === target.id && r.setName !== name))
    persistHistory(historyRecords.map((r) => (r.setId === target.id ? { ...r, setName: name } : r)));
  populateSets();
  renderHome();
  renderHistory();
  if (typeof queueSetsSync === "function") queueSetsSync(); // family.js
  status(`이름을 ‘${name}’(으)로 바꿨어요.`);
  return true;
}
// 마지막 세트도 지울 수 있다(세트 0개 허용). 연결된 아이 기기면 다른 기기에서도 지워진다(family.js 묘비).
function deleteSetLocally(target) {
  const set = sets.find((s) => s.id === target.id);
  if (!set) return false;
  const linked = typeof isLinked === "function" && isLinked();
  const question = linked
    ? `‘${set.name}’ 세트를 삭제할까요? 같은 아이로 연결된 다른 기기에서도 사라져요. 시험 기록은 남아요.`
    : `‘${set.name}’ 세트를 삭제할까요? 단어는 사라지지만 시험 기록은 남아요.`;
  if (!confirm(question) || !persistSets(sets.filter((s) => s.id !== set.id))) return false;
  if (typeof noteSetDeleted === "function") noteSetDeleted(set.id);
  SetEditor.close();
  selectSet(sets[0]?.id ?? null);
  showView("home");
  status(sets.length ? "세트를 삭제했어요." : "세트를 모두 지웠어요. 새 세트를 만들거나 보호자가 보내 주면 여기에 나타나요.");
  if (typeof queueSetsSync === "function") queueSetsSync();
  return true;
}

// ---- 백업·가져오기 ----
function download(data, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$("exportSets").onclick = () =>
  download(
    {
      version: 2,
      sets,
      history: historyRecords,
      missed: Object.fromEntries(
        sets.map((s) => {
          try {
            return [s.id, JSON.parse(localStorage.getItem("daily_vocab_missed_" + s.id) || "[]")];
          } catch {
            return [s.id, []];
          }
        }),
      ),
    },
    "매일영단어-백업.json",
  );
$("importSets").onchange = async () => {
  try {
    const file = $("importSets").files[0];
    if (!file) return;
    if (setsLockedNow()) throw Error("보호자가 세트 고치기를 잠갔어요. 세트는 보호자 폰에서 만들어 보내 주세요."); // 가져오기는 새 세트를 만들어 올리므로 막는다
    if (file.size > 5 * 1024 * 1024) throw Error("5MB 이하 JSON만 가능합니다");
    const data = JSON.parse(await file.text());
    if (
      data.version !== 2 ||
      !Array.isArray(data.sets) ||
      !data.sets.length ||
      data.sets.length > 100 ||
      !data.sets.every(
        (s) =>
          s &&
          typeof s.id === "string" &&
          typeof s.name === "string" &&
          s.name.length <= 120 &&
          Array.isArray(s.words) &&
          s.words.length > 0 &&
          s.words.length <= 2000 &&
          s.words.every(
            (w) =>
              w &&
              ["string", "number"].includes(typeof w.id) &&
              typeof w.en === "string" &&
              w.en.trim() &&
              typeof w.ko === "string" &&
              w.ko.trim() &&
              Array.isArray(w.aliases) &&
              w.aliases.every((a) => typeof a === "string"),
          ) &&
          new Set(s.words.map((w) => String(w.id))).size === s.words.length,
      ) ||
      new Set(data.sets.map((s) => s.id)).size !== data.sets.length ||
      !Array.isArray(data.history || []) ||
      !(data.history || []).every(validRecord)
    )
      throw Error("백업 형식 또는 단어/이력이 올바르지 않습니다");
    const idMap = new Map(data.sets.map((s) => [s.id, crypto.randomUUID()]));
    const importedAt = new Date().toISOString();
    const imported = data.sets.map((s) => ({ ...s, id: idMap.get(s.id), updatedAt: importedAt })); // 새 수정 시각: 연결된 아이의 다른 기기에도 올라가도록
    if (!persistSets([...sets, ...imported])) return;
    if (typeof queueSetsSync === "function") queueSetsSync(); // family.js
    // 보통 기록은 복사본이라 새 id를 받는다. 서버에서 복원한 요약 기록(restored)은 id를 그대로 두고 이미 있으면 건너뛰어, 뒤에 다시 복원해도 같은 시험이 두 번 생기지 않게 한다.
    const existing = new Set(historyRecords.map((r) => r.id));
    const records = (data.history || [])
      .filter((r) => !(r.restored === true && existing.has(r.id)))
      .map((r) => ({ ...r, id: r.restored === true ? r.id : crypto.randomUUID(), setId: idMap.get(r.setId) || "import-deleted-" + r.setId }));
    const merged = [...records, ...historyRecords].sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
    if (!persistHistory(merged)) status("세트는 가져왔지만 이력 저장에 실패했습니다. 원본 JSON을 보관하세요.");
    let missedFailed = 0;
    for (const s of data.sets) {
      const missed = data.missed?.[s.id];
      if (!Array.isArray(missed)) continue;
      try {
        localStorage.setItem("daily_vocab_missed_" + idMap.get(s.id), JSON.stringify(missed.filter((id) => s.words.some((w) => w.id === id))));
      } catch {
        missedFailed++;
      }
    }
    selectSet(imported[0].id);
    if (missedFailed) status("틀린 단어 목록 일부를 저장하지 못했어요. 저장 공간을 확인하세요.");
    $("backupStatus").textContent = `세트 ${imported.length}개를 복사해 가져왔어요. 기존 세트는 그대로예요.`;
    status("가져온 세트를 선택했어요.");
  } catch (e) {
    $("backupStatus").textContent = "가져오기 실패: " + e.message;
  } finally {
    $("importSets").value = "";
  }
};

// ---- AI 연결 설정·요청 (Cloudflare Worker 프록시; 사진 인식·AI 사전은 위 aiBridge 로 편집기가 부른다) — 보호자 설정 동작은 변경하지 않는다 ----
// 앱은 Worker 주소와 가족용 접속 코드만 저장한다. Anthropic API 키는 Worker 비밀값에만 있다.
// 설정은 이 브라우저의 localStorage에만 두고 백업 JSON·CSV로 내보내지 않는다.
const AI_STORAGE_KEY = "daily_vocab_ai_v2";
// 배포한 Worker 주소(AI_SERVER_DEFAULT)와 주소 검사(normalizeServer)는 shared.js. 보호자는 접속 코드만 입력하면 된다.
try {
  localStorage.removeItem("daily_vocab_ai_v1"); // 이전 버전이 기기에 저장했던 API 키 제거
} catch {}
function savedAi() {
  return readJson(AI_STORAGE_KEY, (v) => v && typeof v === "object");
}
function aiConfig() {
  const saved = savedAi();
  const server = normalizeServer(saved?.server || AI_SERVER_DEFAULT);
  const passcode = typeof saved?.passcode === "string" ? saved.passcode.trim() : "";
  return server && passcode ? { server, passcode } : null;
}
function storeAi(next) {
  try {
    localStorage.setItem(AI_STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    $("aiStatus").textContent = "저장 실패: 브라우저 저장 공간 또는 설정을 확인하세요.";
    return false;
  }
}
function renderAiSettings() {
  const config = aiConfig();
  $("aiServer").value = savedAi()?.server || AI_SERVER_DEFAULT;
  $("aiPasscode").value = "";
  $("aiState").textContent = config ? "연결 설정됨" : "설정 필요";
  $("clearAi").disabled = !config;
  $("testAi").disabled = !config;
}
$("saveAi").onclick = () => {
  const server = normalizeServer($("aiServer").value);
  const passcode = $("aiPasscode").value.trim() || savedAi()?.passcode || "";
  if (!server) {
    $("aiStatus").textContent = "AI 서버 주소를 https:// 로 시작하는 Worker 주소로 입력하세요.";
    return;
  }
  if (passcode.length < 4) {
    $("aiStatus").textContent = "접속 코드를 4자 이상 입력하세요.";
    return;
  }
  if (!storeAi({ server, passcode })) return;
  renderAiSettings();
  if (typeof onAiSettingsSaved === "function") onAiSettingsSaved(); // family.js: 설정 갱신 + 링크로 받아 둔 아이 코드 자동 연결
  $("aiStatus").textContent =
    "저장했습니다. ‘연결 확인’을 눌러 AI 서버가 응답하는지 확인해 보세요." +
    (SetEditor.isOpen() ? " 편집 중이던 세트는 홈의 ‘편집 중인 세트로 돌아가기’에서 이어집니다." : "");
  renderHome();
};
$("clearAi").onclick = () => {
  localStorage.removeItem(AI_STORAGE_KEY);
  renderAiSettings();
  if (typeof renderFamilySettings === "function") renderFamilySettings();
  $("aiStatus").textContent = "AI 연결 설정을 삭제했습니다.";
};
function describeAiError(status, payload) {
  const message = typeof payload?.message === "string" ? payload.message : "";
  if (status === 401) return "접속 코드가 맞지 않습니다. 보호자 설정에서 다시 입력하세요.";
  if (status === 403) return "이 주소에서는 AI 서버를 쓸 수 없습니다. 보호자가 Worker의 ALLOWED_ORIGINS를 확인해 주세요.";
  if (status === 404) return "AI 서버 주소가 올바르지 않습니다. 보호자 설정을 확인하세요.";
  if (message) return message;
  if (status === 429) return "요청이 너무 많습니다. 잠시 후 다시 시도하세요.";
  return `AI 서버 오류 ${status}`;
}
async function aiRequest(config, path, body, signal) {
  let response;
  try {
    response = await fetch(config.server + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-app-passcode": config.passcode },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError") throw Error("요청이 취소되었거나 시간이 초과됐습니다");
    throw Error("AI 서버에 연결하지 못했습니다. 인터넷 연결과 서버 주소를 확인하세요.");
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {}
  if (response.status === 200 && payload) return payload;
  const error = Error(describeAiError(response.status, payload));
  error.status = response.status;
  throw error;
}
$("testAi").onclick = async () => {
  const config = aiConfig();
  if (!config) return;
  $("testAi").disabled = true;
  $("aiStatus").textContent = "AI 서버에 연결을 확인하는 중…";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const result = await aiRequest(config, "/ping", {}, controller.signal);
    $("aiStatus").textContent = "연결 성공" + (result?.model ? " · " + result.model : "");
  } catch (e) {
    $("aiStatus").textContent = "연결 실패: " + e.message;
  } finally {
    clearTimeout(timer);
    $("testAi").disabled = false;
  }
};
// ---- 2차 채점(quiz.js의 grade가 부른다): 책의 뜻과 글자가 다른 답을 AI가 ‘같은 뜻인지’ 판정 ----
// AI 서버가 설정된 기기에서, 기기 채점이 오답인 답에 대해서만 부른다. 실패·시간 초과(8초)·옛 Worker(404)면 null → 오답 그대로.
const GRADE_TIMEOUT_MS = 8000;
async function judgeMeaning(word, answer) {
  const config = aiConfig();
  if (!config) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GRADE_TIMEOUT_MS);
  try {
    const result = await aiRequest(config, "/grade", { en: word.en, ko: word.ko, aliases: koAliases(word).slice(0, 30), answer: String(answer).slice(0, 100) }, controller.signal);
    if (typeof result?.accept !== "boolean") return null;
    return { accept: result.accept, reason: typeof result.reason === "string" ? result.reason.slice(0, 60) : "" };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
judgeMeaning.available = () => Boolean(aiConfig()) && navigator.onLine !== false;

// 영어 읽기 두 번째 시도: 녹음한 단어 하나(WAV base64)를 AI 서버의 음성 인식(POST /hear)에 보내 들린 말을 받는다(quiz.js startHearing).
// 쓸 수 없는 서버(옛 Worker 404, 설정 전 503, 하루 한도 429)면 10분, 그 밖의 실패는 1분 동안 브라우저 음성 인식으로 돌아간다.
const HEAR_TIMEOUT_MS = 12000;
let hearBlockedUntil = 0;
async function hearReading(en, audio, signal) {
  const config = aiConfig();
  if (!config) throw Error("AI 연결이 없습니다");
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop);
  const timer = setTimeout(stop, HEAR_TIMEOUT_MS);
  try {
    const result = await aiRequest(config, "/hear", { en, audio }, controller.signal);
    return typeof result.text === "string" ? result.text.trim().slice(0, 200) : "";
  } catch (e) {
    if (!signal?.aborted) hearBlockedUntil = Date.now() + ([404, 429, 503].includes(e.status) ? 600000 : 60000);
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
hearReading.available = () => Boolean(aiConfig()) && navigator.onLine !== false && Date.now() >= hearBlockedUntil;

// ---- 설치·서비스워커 ----
let installPrompt;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
  $("installApp").classList.remove("hidden");
});
$("installApp").onclick = async () => {
  if (installPrompt) {
    await installPrompt.prompt();
    installPrompt = null;
    $("installApp").classList.add("hidden");
  }
};
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .then((reg) => {
      reg.addEventListener("updatefound", () => {
        const worker = reg.installing;
        worker?.addEventListener("statechange", () => {
          if (worker.state === "installed" && navigator.serviceWorker.controller)
            status("새 버전이 준비됐습니다. 시험을 마친 후 앱을 닫고 다시 열어 주세요.");
        });
      });
    })
    .catch(() => ($("backupStatus").textContent = "오프라인용 앱 저장은 이 브라우저에서 지원되지 않아요. 인터넷 연결 상태에서는 그대로 쓸 수 있어요."));
renderAiSettings();
renderHome();
// ---- 단어 찾기 (🔍 찾기 탭): AI 사전으로 뜻·발음·예문을 보여 주고 ‘찾아본 단어’ 세트에 넣는다 ----
// 저장 키 daily_vocab_lookups_v1 = [{en, ko, ipa, pos, aliases, examples:[{en,ko}], forms:[{kind,en}], similar, refs:[{kind,en,ko}], formOf?:{en, ko, kinds}, note, firstAt, lastAt, count}] (최신순, 최대 500, 이 기기에만).
// 찾아본 단어 세트: id "lookup", 이름 ‘찾아본 단어’. 보통 세트라 시험·틀린 단어 복습·세트 동기화·보호자 화면에 그대로 보인다.
// 같은 단어를 다시 찾으면 AI를 부르지 않고 저장된 결과를 보여 주며 횟수만 올린다. 시험 중에는 탭이 숨어 쓸 수 없다.
// 결과 카드 아래의 변화형(과거형·비교급 등)과 참고 단어(비슷한 말·반대말·파생어): 누르면 그 단어를 찾는다 → 같은 길로 ‘찾아본 단어’ 세트에 들어가 시험·오늘의 단어로 이어진다.
// 변화형(went)은 Worker 에 기본형(of: go)을 함께 보내 그 꼴 자체의 뜻(갔다)을 받고, 결과에 formOf(어느 단어의 어떤 꼴인지)를 적어 둔다. 칩의 🔊는 넘어가지 않고 발음만.
// forms 가 없는 저장 결과는 이 기능 전에 찾은 것이라, 다시 찾을 때 AI 연결이 있으면 한 번 새로 받아 채운다.
const LOOKUPS_KEY = "daily_vocab_lookups_v1";
const LOOKUP_SET_ID = "lookup";
const LOOKUP_SET_NAME = "찾아본 단어";
const LOOKUP_LIMIT = 500;
const LOOKUP_TIMEOUT_MS = 30000;
const lookupKey = (en) => String(en || "").trim().toLowerCase();
function readLookups() {
  return (readJson(LOOKUPS_KEY, Array.isArray) || []).filter((x) => x && typeof x.en === "string" && typeof x.ko === "string").slice(0, LOOKUP_LIMIT);
}
let lookups = readLookups();
let lookupBusy = false;
let currentLookup = null;
let lookupBackTo = null; // 참고 단어 칩으로 넘어왔을 때 앞 단어(‘← 앞 단어’ 버튼)
let lookupOldWorker = false; // 응답에 forms 가 없는 옛 Worker: 이 창에서는 옛 저장 결과를 새로 받지 않는다(받아도 채워지지 않는다)
let lookupNoFormPages = false; // 변화형 풀이(of)를 모르는 옛 Worker: 이 창에서는 변화형 칩이 전처럼 발음만 들려준다
// 변화형 이름(Worker /lookup 의 forms[].kind)과 참고 단어 종류(refs[].kind) → 칩을 넣을 상자
const LOOKUP_FORM_LABELS = { past: "과거형", pp: "과거분사", ing: "현재분사(-ing)", third: "3인칭 단수", plural: "복수형", comparative: "비교급", superlative: "최상급" };
const LOOKUP_REF_BOXES = { similar: "lookupSimilar", opposite: "lookupOpposite", family: "lookupFamily" };
function lookupFormsOf(list) {
  return (Array.isArray(list) ? list : [])
    .filter((f) => f && LOOKUP_FORM_LABELS[f.kind] && typeof f.en === "string")
    .map((f) => ({ kind: f.kind, en: clean(f.en) }))
    .filter((f) => WORD_PATTERN.test(f.en))
    .slice(0, 8);
}
function lookupRefsOf(list) {
  return (Array.isArray(list) ? list : [])
    .filter((r) => r && LOOKUP_REF_BOXES[r.kind] && typeof r.en === "string")
    .map((r) => ({ kind: r.kind, en: clean(r.en), ko: typeof r.ko === "string" ? clean(r.ko) : "" }))
    .filter((r) => WORD_PATTERN.test(r.en))
    .slice(0, 12);
}
// 변화형으로 넘어가 찾은 낱말(went)에 적어 둔 기본형 정보: {en: 기본형, ko: 기본형의 뜻, kinds: 어떤 꼴인지} 또는 null
function lookupFormOf(entry) {
  const f = entry?.formOf;
  if (!f || typeof f.en !== "string" || !WORD_PATTERN.test(clean(f.en))) return null;
  const kinds = (Array.isArray(f.kinds) ? f.kinds : []).filter((k) => typeof k === "string" && LOOKUP_FORM_LABELS[k]);
  return kinds.length ? { en: clean(f.en), ko: typeof f.ko === "string" ? clean(f.ko) : "", kinds } : null;
}
const lookupFormLabel = (kinds) => kinds.map((k) => LOOKUP_FORM_LABELS[k]).join(" · ");
function writeLookups() {
  writeJson(LOOKUPS_KEY, lookups);
}
function rememberLookup(entry) {
  const key = lookupKey(entry.en), now = new Date().toISOString();
  const existing = lookups.find((x) => lookupKey(x.en) === key);
  const next = existing
    ? { ...existing, ...entry, firstAt: existing.firstAt || now, lastAt: now, count: (existing.count || 1) + 1 }
    : { ...entry, firstAt: now, lastAt: now, count: 1 };
  lookups = [next, ...lookups.filter((x) => lookupKey(x.en) !== key)].slice(0, LOOKUP_LIMIT);
  writeLookups();
  return next;
}
// 찾은 단어를 ‘찾아본 단어’ 세트에 넣는다(세트가 없으면 만들고, 이미 있는 단어면 그대로). 돌려주는 값: {number, added, failed?}.
function addToLookupSet(entry) {
  const existing = sets.find((s) => s.id === LOOKUP_SET_ID);
  const words = existing ? existing.words : [];
  const found = words.find((w) => lookupKey(w.en) === lookupKey(entry.en));
  if (found) return { number: found.id, added: false };
  const nextId = words.reduce((m, w) => Math.max(m, Number.isInteger(Number(w.id)) ? Number(w.id) : 0), 0) + 1;
  const aliases = entry.aliases?.length ? entry.aliases : entry.ko.split(/[·,;|]/).map((s) => s.trim()).filter(Boolean);
  const word = { id: nextId, en: entry.en, ko: entry.ko, ipa: entry.ipa || "", hangul: "", aliases };
  const set = { id: LOOKUP_SET_ID, name: existing?.name || LOOKUP_SET_NAME, words: [...words, word], updatedAt: new Date().toISOString() };
  if (!persistSets(existing ? sets.map((s) => (s.id === LOOKUP_SET_ID ? set : s)) : [...sets, set])) return { number: nextId, added: false, failed: true };
  if (!activeSetId) selectSet(LOOKUP_SET_ID); // 세트가 하나도 없던 기기: 이 세트가 첫 세트가 된다
  else {
    if (activeSetId === LOOKUP_SET_ID) WORDS = set.words;
    populateSets();
  }
  if (typeof queueSetsSync === "function") queueSetsSync(); // family.js: 연결된 아이의 다른 기기·보호자 폰에도
  return { number: nextId, added: true };
}
function speakEnglish(text) {
  if (!("speechSynthesis" in window)) {
    setFeedback($("lookupStatus"), "bad", "이 브라우저에는 음성 읽기 기능이 없어요.");
    return;
  }
  const synth = window.speechSynthesis;
  synth.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US";
  u.rate = 0.85;
  const v = synth.getVoices().find((x) => x.lang.toLowerCase().startsWith("en-us"));
  if (v) u.voice = v;
  synth.speak(u);
}
function lookupSetNumber(en) {
  return sets.find((s) => s.id === LOOKUP_SET_ID)?.words.find((w) => lookupKey(w.en) === lookupKey(en))?.id ?? null;
}
// 결과 카드 아래쪽: 기본형(변화형으로 넘어온 낱말일 때), 변화형 칩(낱말을 누르면 그 꼴의 뜻으로, 🔊는 발음)과 참고 단어 칩(누르면 그 단어를 찾는다). 이미 찾아본 단어에는 ✓.
function renderLookupMore(entry) {
  const h = Shared.h;
  const own = lookupKey(entry.en);
  const stored = (en) => lookups.find((x) => lookupKey(x.en) === lookupKey(en));
  const check = () => h("span", { "aria-hidden": "true" }, "✓");
  const refChip = (en, ko) => {
    const seen = Boolean(stored(en));
    return h("button", { type: "button", class: "ref-chip" + (seen ? " seen" : ""), dataset: { word: en }, "aria-label": `${en}${ko ? " " + ko : ""} 찾아보기${seen ? " (찾아본 단어)" : ""}` },
      h("b", null, en), ko ? h("small", null, ko) : null, seen ? check() : null);
  };
  // 변화형으로 넘어온 낱말(went): ‘go의 과거형’과 기본형으로 가는 칩
  const base = lookupFormOf(entry);
  const baseBox = $("lookupBase");
  baseBox.textContent = "";
  if (base) {
    $("lookupBaseTitle").textContent = `${base.en}의 ${lookupFormLabel(base.kinds)}`;
    baseBox.append(refChip(base.en, stored(base.en)?.ko || base.ko));
  }
  $("lookupBaseBox").classList.toggle("hidden", !base);
  const forms = lookupFormsOf(entry.forms);
  const formsBox = $("lookupForms");
  formsBox.textContent = "";
  let formLinks = 0;
  for (const f of forms) {
    const label = LOOKUP_FORM_LABELS[f.kind];
    const link = lookupKey(f.en) !== own; // 기본형과 글자가 같은 꼴(put → put)은 넘어갈 곳이 없어 글자만
    const seen = link && Boolean(stored(f.en));
    const inside = [h("small", null, label), h("b", null, f.en), seen ? check() : null];
    if (link) formLinks++;
    formsBox.append(
      h("span", { class: "form-chip" + (seen ? " seen" : "") },
        link
          ? h("button", { type: "button", class: "form-word", dataset: { word: f.en }, "aria-label": `${label} ${f.en} 뜻 보기${seen ? " (찾아본 단어)" : ""}` }, inside)
          : h("span", { class: "form-word" }, inside),
        h("button", { type: "button", class: "form-say", dataset: { say: f.en }, "aria-label": `${f.en} 발음 듣기` }, "🔊")),
    );
  }
  $("lookupFormsBox").classList.toggle("hidden", !forms.length);
  // 이 기능 전에 저장된 결과에는 refs 가 없고 비슷한 말(글자만)만 있다
  const refs = lookupRefsOf(Array.isArray(entry.refs) ? entry.refs : (entry.similar || []).map((en) => ({ kind: "similar", en }))).filter((r) => lookupKey(r.en) !== own);
  for (const [kind, id] of Object.entries(LOOKUP_REF_BOXES)) {
    const box = $(id);
    box.textContent = "";
    for (const r of refs.filter((x) => x.kind === kind)) box.append(refChip(r.en, r.ko));
    $(id + "Box").classList.toggle("hidden", !box.childElementCount);
  }
  $("lookupRefsHelp").classList.toggle("hidden", !refs.length && !base && !formLinks);
}
// from: 참고 단어 칩으로 넘어왔을 때의 앞 단어(‘← 앞 단어’ 버튼으로 돌아간다)
function renderLookupResult(entry, saved, from = "") {
  currentLookup = entry;
  lookupBackTo = from && lookupKey(from) !== lookupKey(entry.en) ? from : null;
  $("lookupBack").classList.toggle("hidden", !lookupBackTo);
  $("lookupBack").textContent = lookupBackTo ? `← ${lookupBackTo}` : "";
  $("lookupResult").classList.remove("hidden");
  $("lookupWord").textContent = entry.en + (entry.pos ? ` (${entry.pos})` : "");
  $("lookupIpa").textContent = entry.ipa ? `발음 /${entry.ipa}/` : "";
  $("lookupMeaning").textContent = entry.ko;
  const ul = $("lookupExamples");
  ul.textContent = "";
  for (const ex of entry.examples || []) {
    const li = document.createElement("li");
    li.textContent = ex.en;
    const ko = document.createElement("small");
    ko.textContent = ex.ko;
    li.append(ko);
    ul.append(li);
  }
  renderLookupMore(entry);
  $("lookupNote").textContent = entry.note || "";
  const saveText = saved.failed
    ? `‘${LOOKUP_SET_NAME}’ 세트에 저장하지 못했어요. 저장 공간을 확인하세요.`
    : saved.added
      ? `‘${LOOKUP_SET_NAME}’ 세트에 ${saved.number}번으로 넣었어요. 홈에서 이 세트로 시험을 볼 수 있어요.`
      : `‘${LOOKUP_SET_NAME}’ 세트 ${saved.number ?? "?"}번에 이미 있어요 · ${entry.count || 1}번째 찾기`;
  setFeedback($("lookupSaved"), saved.failed ? "bad" : "good", saveText);
}
// 저장된 결과를 그대로 보여 준다(찾은 횟수는 올리지 않는다): 최근 목록, ‘← 앞 단어’, 뒤로 가기
function showStoredLookup(entry, from = "") {
  $("lookupInput").value = entry.en;
  renderLookupResult(entry, { number: lookupSetNumber(entry.en), added: false }, from);
}
// 브라우저 기록: 보여 준 단어를 지금 항목에 적어 두고, 참고 단어 칩으로 넘어갈 때(from)는 새 항목을 쌓는다
// → 뒤로 가기(Android 뒤로 버튼)가 찾기 탭을 떠나지 않고 앞 단어로 돌아간다. 찾기 화면이 아닐 때는 건드리지 않는다.
function noteLookupShown(en, from) {
  try {
    const state = history.state, word = lookupKey(en), back = from ? lookupKey(from) : "";
    if (state?.view !== "lookup") return;
    if (!back) {
      history.replaceState({ view: "lookup", word }, "");
      return;
    }
    if (state.word !== back) history.replaceState({ view: "lookup", word: back }, "");
    history.pushState({ view: "lookup", word, from: back }, "");
  } catch {}
}
window.addEventListener("popstate", (e) => {
  // quiz.js 의 popstate 가 먼저 찾기 화면으로 바꾼다. 여기서는 그 항목의 단어를 저장된 결과로 다시 보여 준다.
  const state = e.state;
  if (sessionRunning || state?.view !== "lookup" || !state.word) return;
  const entry = lookups.find((x) => lookupKey(x.en) === state.word);
  if (!entry) return;
  const from = state.from ? lookups.find((x) => lookupKey(x.en) === state.from) : null;
  showStoredLookup(entry, from ? from.en : "");
});
// 참고 단어 칩: 그 단어를 찾아 결과 카드를 바꾼다. 입력해서 찾을 때와 같은 길이라 ‘찾아본 단어’ 세트에도 들어간다.
function openRelatedWord(word) {
  if (lookupBusy || !word) return;
  const from = currentLookup?.en || "";
  $("lookupInput").value = word;
  window.scrollTo({ top: 0, behavior: "smooth" });
  lookupWord(word, { from });
}
// 변화형 칩의 낱말(went): 그 꼴 자체의 뜻 화면으로 넘어간다(‘갔다’, go의 과거형). 참고 단어와 같은 길이라 ‘찾아본 단어’ 세트에도 들어간다.
function openFormWord(word) {
  if (lookupBusy || !word || !currentLookup) return;
  const base = currentLookup;
  const kinds = [...new Set(lookupFormsOf(base.forms).filter((f) => lookupKey(f.en) === lookupKey(word)).map((f) => f.kind))]; // walked = 과거형 · 과거분사
  if (!kinds.length) return;
  if (lookupNoFormPages && !lookups.some((x) => lookupKey(x.en) === lookupKey(word))) {
    speakEnglish(word);
    return;
  }
  $("lookupInput").value = word;
  window.scrollTo({ top: 0, behavior: "smooth" });
  lookupWord(word, { from: base.en, formOf: { en: base.en, ko: base.ko, kinds } });
}
// 찾기 탭을 열 때와 목록이 바뀔 때. 최근 50개만 그린다.
function renderLookup() {
  $("lookupCount").textContent = lookups.length + "개";
  $("lookupQuiz").disabled = sessionRunning || !sets.some((s) => s.id === LOOKUP_SET_ID && s.words.length);
  const box = $("lookupRecent");
  box.textContent = "";
  renderTutorHistory();
  if (!lookups.length) {
    box.textContent = "아직 찾아본 단어가 없어요. 위에서 단어를 찾으면 여기에 쌓여요.";
    return;
  }
  for (const x of lookups.slice(0, 50)) {
    const row = document.createElement("div");
    row.className = "lookup-row";
    const main = document.createElement("div");
    main.className = "row-main";
    const en = document.createElement("strong");
    en.textContent = x.en;
    const ko = document.createElement("span");
    ko.textContent = x.ko;
    const meta = document.createElement("small");
    meta.textContent = (x.ipa ? `/${x.ipa}/ · ` : "") + `${x.count || 1}번 · ${new Date(x.lastAt).toLocaleDateString("ko-KR")}`;
    main.append(en, ko, meta);
    main.addEventListener("click", () => {
      showStoredLookup(x);
      noteLookupShown(x.en);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
    row.append(main);
    if (x.examples?.length) {
      const d = document.createElement("details"), s = document.createElement("summary");
      s.textContent = "예문 보기";
      d.append(s);
      for (const ex of x.examples) {
        const p = document.createElement("p");
        p.textContent = ex.en;
        const k = document.createElement("small");
        k.textContent = " — " + ex.ko;
        p.append(k);
        d.append(p);
      }
      row.append(d);
    }
    box.append(row);
  }
}
// options.from: 참고 단어 칩으로 넘어올 때의 앞 단어(결과 카드에 ‘← 앞 단어’, 브라우저 기록에 새 항목)
// options.formOf: 변화형 칩으로 넘어올 때 {en: 기본형, ko, kinds} — 기본형으로 돌리지 않고 그 꼴 자체를 찾는다
async function lookupWord(raw, options = {}) {
  if (lookupBusy) return;
  const word = String(raw || "").trim().replace(/\s+/g, " ");
  const out = $("lookupStatus");
  const from = options.from || "";
  const formOf = options.formOf || null;
  if (!word) {
    setFeedback(out, "bad", "찾을 영어 단어를 입력하거나 말해 주세요.");
    return;
  }
  if (!WORD_PATTERN.test(word)) {
    setFeedback(out, "bad", "영어 단어나 짧은 구만 찾을 수 있어요(영문자로 시작, 40자 이하).");
    return;
  }
  const show = (entry, type, text) => {
    renderLookupResult(entry, addToLookupSet(entry), from);
    noteLookupShown(entry.en, lookupBackTo);
    setFeedback(out, type, text);
    renderLookup();
  };
  const cached = lookups.find((x) => lookupKey(x.en) === lookupKey(word));
  const showCached = () => show(rememberLookup(cached), "info", "전에 찾아본 단어라 바로 보여 줘요.");
  const config = aiConfig();
  // 변화형·반대말이 생기기 전에 저장된 결과(forms 없음)는 AI 연결이 있으면 한 번 새로 받아 채운다. 받지 못하면 저장된 것을 그대로 보여 준다.
  const refresh = Boolean(cached && !formOf && !Array.isArray(cached.forms) && config && !lookupOldWorker && navigator.onLine !== false);
  if (cached && !refresh) {
    showCached();
    return;
  }
  if (!config) {
    setFeedback(out, "bad", "AI 사전을 쓰려면 보호자가 설정 → ‘보호자 설정 · AI 연결’에서 접속 코드를 저장해야 해요.");
    return;
  }
  lookupBusy = true;
  $("lookupGo").disabled = true;
  $("lookupResult").classList.add("busy"); // 찾는 동안 참고 단어 칩은 흐리게(한 번에 하나만 찾는다)
  setFeedback(out, "info", `‘${word}’을(를) AI 사전에서 찾는 중…`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const r = await aiRequest(config, "/lookup", formOf ? { word, of: formOf.en } : { word }, controller.signal);
    const detailed = Array.isArray(r?.forms); // 새 Worker 는 변화형이 없는 단어에도 빈 목록을 준다
    if (!detailed) lookupOldWorker = true;
    const ko = typeof r?.ko === "string" ? clean(r.ko) : "";
    if (!r?.found || !ko) {
      if (cached) {
        showCached();
        return;
      }
      const suggestion = typeof r?.suggestion === "string" ? clean(r.suggestion) : "";
      if (!from) $("lookupResult").classList.add("hidden"); // 칩으로 넘어오다 못 찾으면 보던 단어는 그대로 둔다
      if (suggestion && WORD_PATTERN.test(suggestion)) $("lookupInput").value = suggestion; // 철자 제안을 입력칸에 넣어 ‘찾기’만 누르면 되게
      setFeedback(out, "bad", `‘${word}’의 뜻을 찾지 못했어요.` + (suggestion ? ` 혹시 ‘${suggestion}’인가요? 입력칸에 넣어 두었으니 ‘찾기’를 눌러 보세요.` : " 철자를 확인해 주세요.") + (r?.note ? " " + clean(r.note) : ""));
      return;
    }
    // 변화형 풀이를 모르는 옛 Worker 는 of 를 무시하고 기본형(go)의 결과를 준다: 저장하지 않고 보던 단어에서 발음만 들려준다
    if (formOf && !(typeof r.of === "string" && lookupKey(r.of) === lookupKey(formOf.en) && lookupKey(r.en) === lookupKey(word))) {
      lookupNoFormPages = true;
      $("lookupInput").value = currentLookup?.en || word;
      speakEnglish(word);
      setFeedback(out, "info", `‘${formOf.en}’의 ${lookupFormLabel(formOf.kinds)} ‘${word}’ — 발음을 들려줘요.`);
      return;
    }
    const fresh = {
      en: clean(r.en) || word,
      ko,
      ipa: clean(r.ipa),
      pos: clean(r.pos),
      aliases: (Array.isArray(r.aliases) ? r.aliases : []).map(clean).filter(Boolean).slice(0, 10),
      examples: (Array.isArray(r.examples) ? r.examples : []).filter((e) => e && typeof e.en === "string" && typeof e.ko === "string").map((e) => ({ en: clean(e.en), ko: clean(e.ko) })).filter((e) => e.en && e.ko).slice(0, 3),
      similar: (Array.isArray(r.similar) ? r.similar : []).map(clean).filter(Boolean).slice(0, 4),
      note: clean(r.note),
    };
    if (detailed) {
      fresh.forms = lookupFormsOf(r.forms);
      fresh.refs = lookupRefsOf(r.refs);
      // 기본형이 다른 단어로 돌아왔다(children → child): 옛 결과는 그대로 두되 다시 받지 않게 표시한다
      if (cached && lookupKey(fresh.en) !== lookupKey(cached.en)) cached.forms = [];
    }
    if (formOf) fresh.formOf = { en: formOf.en, ko: formOf.ko || "", kinds: formOf.kinds };
    const entry = rememberLookup(fresh);
    show(entry, "good", `‘${entry.en}’을(를) 찾았어요.`);
  } catch (e) {
    if (cached) showCached();
    else setFeedback(out, "bad", "찾지 못했어요: " + (e?.message || e) + (e?.status === 404 ? " 보호자가 Worker를 새 버전으로 다시 배포해 주세요." : ""));
  } finally {
    clearTimeout(timer);
    lookupBusy = false;
    $("lookupGo").disabled = false;
    $("lookupResult").classList.remove("busy");
  }
}
$("lookupGo").onclick = () => lookupWord($("lookupInput").value);
// ✕: 입력칸을 비우고 바로 다시 쓸 수 있게 초점을 둔다(누를 때 입력칸이 초점을 잃지 않아 화면 키보드가 내려가지 않는다)
$("lookupClear").addEventListener("mousedown", (e) => e.preventDefault());
$("lookupClear").onclick = () => {
  $("lookupInput").value = "";
  $("lookupInput").focus();
};
$("lookupInput").addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter") lookupWord($("lookupInput").value);
});
$("lookupMic").onclick = () =>
  startRecognition("en-US", $("lookupStatus"), $("lookupMic"), (transcript) => {
    $("lookupInput").value = transcript;
    lookupWord(transcript);
  });
$("lookupHear").onclick = () => currentLookup && speakEnglish(currentLookup.en);
// 결과 카드의 칩: 변화형의 🔊는 발음, 변화형 낱말은 그 꼴의 뜻으로, 참고 단어(기본형 칩 포함)는 그 단어 찾기
$("lookupResult").addEventListener("click", (e) => {
  const say = e.target.closest(".form-say"), form = e.target.closest("button.form-word"), ref = e.target.closest(".ref-chip");
  if (say) speakEnglish(say.dataset.say);
  else if (form) openFormWord(form.dataset.word);
  else if (ref) openRelatedWord(ref.dataset.word);
});
// ‘← 앞 단어’: 칩으로 쌓인 기록 항목이면 뒤로 가기와 같게, 아니면(탭을 다녀온 뒤 등) 저장된 결과를 바로 보여 준다
$("lookupBack").onclick = () => {
  if (lookupBusy || !lookupBackTo) return;
  const state = history.state, back = lookupKey(lookupBackTo);
  if (state?.view === "lookup" && state.word === lookupKey(currentLookup?.en) && state.from === back) {
    history.back();
    return;
  }
  const entry = lookups.find((x) => lookupKey(x.en) === back);
  if (!entry) return;
  showStoredLookup(entry);
  noteLookupShown(entry.en);
};
$("lookupQuiz").onclick = () => {
  if (sessionRunning || !sets.some((s) => s.id === LOOKUP_SET_ID)) return;
  selectSet(LOOKUP_SET_ID);
  showView("home");
  status(`‘${LOOKUP_SET_NAME}’ 세트를 골랐어요. 방식과 범위를 고르고 ▶ 시작을 누르세요.`);
};

// ---- 문제 물어보기 (🔍 찾기 탭): 문제지 사진 + 도움 종류 → Worker /tutor → 요약·해석·풀이·어법·정답(접힘)·단어 후보 ----
// 저장 키 daily_vocab_tutor_v1 = [{id, kind, question, problem, summary, translation, steps, grammar, answer, checked, words, note, askedAt}] (최신순, 최대 100, 이 기기에만).
// 사진은 읽는 동안만 전송하고 저장하지 않는다. 연결된 아이 기기는 요청에 child.id 를 넣어 Worker가 질문 요약(사진 없음)을 보호자용으로 남긴다.
const TUTOR_KEY = "daily_vocab_tutor_v1";
const TUTOR_LIMIT = 100;
const TUTOR_TIMEOUT_MS = 120000;
const TUTOR_KIND_LABELS = { explain: "풀이 설명", translate: "해석", grammar: "어법 설명", check: "내 답 확인", ask: "직접 질문" };
function readTutorHistory() {
  return (readJson(TUTOR_KEY, Array.isArray) || []).filter((x) => x && typeof x.id === "string" && typeof x.askedAt === "string").slice(0, TUTOR_LIMIT);
}
let tutorHistory = readTutorHistory();
let tutorFile = null, tutorKind = "explain", tutorAbort = null, tutorPreviewUrl = "";
function writeTutorHistory() {
  writeJson(TUTOR_KEY, tutorHistory);
}
function setTutorFile(file) {
  tutorFile = file || null;
  if (tutorPreviewUrl) {
    URL.revokeObjectURL(tutorPreviewUrl);
    tutorPreviewUrl = "";
  }
  const box = $("tutorPreview");
  box.textContent = "";
  if (!tutorFile) return;
  tutorPreviewUrl = URL.createObjectURL(tutorFile);
  const img = document.createElement("img");
  img.className = "thumb";
  img.src = tutorPreviewUrl;
  img.alt = "문제 사진";
  box.append(img);
  setFeedback($("tutorStatus"), "info", "사진을 선택했어요. 도움 종류를 고르고 ‘물어보기’를 누르세요.");
}
$("tutorPick").onclick = () => $("tutorPhoto").click();
$("tutorShoot").onclick = () => $("tutorCamera").click();
$("tutorPhoto").onchange = () => {
  setTutorFile($("tutorPhoto").files[0]);
  $("tutorPhoto").value = "";
};
$("tutorCamera").onchange = () => {
  setTutorFile($("tutorCamera").files[0]);
  $("tutorCamera").value = "";
};
document.querySelectorAll(".tutor-kinds .kind").forEach((b) =>
  b.addEventListener("click", () => {
    tutorKind = b.dataset.kind;
    document.querySelectorAll(".tutor-kinds .kind").forEach((x) => {
      const on = x === b;
      x.classList.toggle("active", on);
      x.setAttribute("aria-pressed", String(on));
    });
  }),
);
function renderTutorAnswer(a) {
  $("tutorAnswer").classList.remove("hidden");
  $("tutorProblem").textContent = [a.problem, TUTOR_KIND_LABELS[a.kind] || a.kind, a.question ? `질문: ${a.question}` : ""].filter(Boolean).join(" · ");
  $("tutorSummary").textContent = a.summary || "";
  $("tutorTranslationBox").classList.toggle("hidden", !a.translation);
  $("tutorTranslation").textContent = a.translation || "";
  const ol = $("tutorSteps");
  ol.textContent = "";
  for (const s of a.steps || []) {
    const li = document.createElement("li");
    li.textContent = s;
    ol.append(li);
  }
  $("tutorGrammarBox").classList.toggle("hidden", !(a.grammar || []).length);
  const ul = $("tutorGrammar");
  ul.textContent = "";
  for (const g of a.grammar || []) {
    const li = document.createElement("li");
    li.textContent = g;
    ul.append(li);
  }
  $("tutorChecked").classList.toggle("hidden", !a.checked);
  $("tutorChecked").textContent = a.checked || "";
  $("tutorAnswerBox").open = false; // 정답은 접어 둔다: 먼저 생각하고 연다
  $("tutorAnswerText").textContent = a.answer || "";
  const chips = $("tutorWords");
  chips.textContent = "";
  for (const w of a.words || []) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    const inSet = lookupSetNumber(w.en) !== null;
    chip.textContent = `${w.en} — ${w.ko}${inSet ? " ✓" : ""}`;
    chip.disabled = inSet;
    chip.addEventListener("click", () => {
      const entry = rememberLookup({ en: w.en, ko: w.ko, ipa: "", pos: "", aliases: [], examples: [], similar: [], note: "" });
      const saved = addToLookupSet(entry);
      chip.textContent = `${w.en} — ${w.ko} ✓`;
      chip.disabled = true;
      renderLookup();
      setFeedback($("tutorStatus"), "good", `‘${w.en}’을(를) ‘${LOOKUP_SET_NAME}’ 세트 ${saved.number}번에 넣었어요.`);
    });
    chips.append(chip);
  }
  if (!(a.words || []).length) chips.textContent = "어려운 단어 후보가 없어요.";
  $("tutorNote").textContent = a.note || "";
}
function renderTutorHistory() {
  $("tutorCount").textContent = tutorHistory.length + "개";
  const box = $("tutorHistory");
  box.textContent = "";
  if (!tutorHistory.length) {
    box.textContent = "아직 물어본 문제가 없어요.";
    return;
  }
  for (const h of tutorHistory.slice(0, 30)) {
    const row = document.createElement("div");
    row.className = "lookup-row";
    const main = document.createElement("div");
    main.className = "row-main";
    const title = document.createElement("strong");
    title.textContent = h.problem || "(문제)";
    const kind = document.createElement("span");
    kind.textContent = (TUTOR_KIND_LABELS[h.kind] || h.kind) + (h.question ? ` · ${h.question}` : "");
    const meta = document.createElement("small");
    meta.textContent = new Date(h.askedAt).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    main.append(title, kind, meta);
    main.addEventListener("click", () => {
      renderTutorAnswer(h);
      $("tutorAnswer").scrollIntoView({ behavior: "smooth", block: "start" });
    });
    row.append(main);
    box.append(row);
  }
}
async function askTutor() {
  if (tutorAbort) return;
  const out = $("tutorStatus");
  if (!tutorFile) {
    setFeedback(out, "bad", "먼저 문제 사진을 고르거나 찍어 주세요.");
    return;
  }
  const config = aiConfig();
  if (!config) {
    setFeedback(out, "bad", "AI 선생님을 쓰려면 보호자가 설정 → ‘보호자 설정 · AI 연결’에서 접속 코드를 저장해야 해요.");
    return;
  }
  const question = $("tutorQuestion").value.trim().slice(0, 300);
  const kind = question && tutorKind === "explain" ? "ask" : tutorKind;
  const controller = new AbortController();
  let timedOut = false;
  tutorAbort = () => controller.abort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TUTOR_TIMEOUT_MS);
  $("tutorAsk").disabled = true;
  $("tutorCancel").disabled = false;
  setFeedback(out, "info", "사진을 읽고 설명을 만드는 중… (10~30초 걸려요)");
  try {
    const image = await canvasToBase64Jpeg(await preparePhoto(tutorFile));
    if (controller.signal.aborted) throw Error("취소");
    const linked = typeof isLinked === "function" && isLinked() && typeof family === "object" && family?.childId;
    const r = await aiRequest(config, "/tutor", { image, mediaType: "image/jpeg", kind, question, ...(linked ? { child: { id: family.childId } } : {}) }, controller.signal);
    const entry = {
      id: crypto.randomUUID(),
      kind: typeof r.kind === "string" ? r.kind : kind,
      question,
      problem: clean(r.problem),
      summary: clean(r.summary),
      translation: typeof r.translation === "string" ? r.translation.trim() : "",
      steps: (Array.isArray(r.steps) ? r.steps : []).map(clean).filter(Boolean),
      grammar: (Array.isArray(r.grammar) ? r.grammar : []).map(clean).filter(Boolean),
      answer: clean(r.answer),
      checked: clean(r.checked),
      words: (Array.isArray(r.words) ? r.words : []).filter((w) => w && typeof w.en === "string" && typeof w.ko === "string").map((w) => ({ en: clean(w.en), ko: clean(w.ko) })).filter((w) => w.en && w.ko),
      note: clean(r.note),
      askedAt: new Date().toISOString(),
    };
    tutorHistory = [entry, ...tutorHistory].slice(0, TUTOR_LIMIT);
    writeTutorHistory();
    renderTutorAnswer(entry);
    renderTutorHistory();
    setFeedback(out, "good", "설명을 준비했어요. 먼저 풀이를 읽고 답을 정한 뒤 ‘정답 보기’를 열어 보세요.");
    $("tutorAnswer").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    setFeedback(
      out,
      "bad",
      timedOut
        ? "시간이 너무 오래 걸려 멈췄어요. 문제 하나만 나오게 찍어 다시 시도해 주세요."
        : controller.signal.aborted
          ? "취소했어요."
          : "설명을 만들지 못했어요: " + (e?.message || e) + (e?.status === 404 ? " 보호자가 Worker를 새 버전으로 다시 배포해 주세요." : ""),
    );
  } finally {
    clearTimeout(timer);
    tutorAbort = null;
    $("tutorAsk").disabled = false;
    $("tutorCancel").disabled = true;
  }
}
$("tutorAsk").onclick = askTutor;
$("tutorCancel").onclick = () => tutorAbort?.();

if (typeof initFamily === "function") initFamily(); // family.js: 가족 기록함(아이 코드 연결·기록 보내기·세트 동기화·오늘의 단어)

// 새 버전 자동 받기: 홈·기록·설정 화면에 있고 시험·세트 편집·입력 중이 아닐 때만 다시 불러온다(찾기 화면은 설명을 기다리는 중일 수 있다)
Shared.autoUpdate({
  canReload: () =>
    !sessionRunning && !window.SetEditor?.isOpen() && !Shared.typingNow() && ["home", "history", "settings"].some((id) => $(id).classList.contains("active")),
});
if (window.markVocabAppReady) window.markVocabAppReady();
