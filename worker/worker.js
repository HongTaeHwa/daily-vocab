// 매일 영단어 · AI 사진 인식·사전 프록시 (Cloudflare Worker)
//
// GitHub Pages의 앱은 이 Worker만 호출한다. Anthropic API 키는 Worker의 비밀값(ANTHROPIC_API_KEY)에만 있고
// 앱·저장소·기기 어디에도 들어가지 않는다. 가족용 접속 코드(APP_PASSCODE)가 맞는 요청만 처리한다.
//
//   POST /ping       헤더 X-App-Passcode            → { ok, model }  (Anthropic 연결까지 확인)
//   POST /recognize  헤더 X-App-Passcode, JSON {image, mediaType} → { words:[{number,en,ko,ipa,aliases,generated}], note, model, usage }
//                    사진에 뜻이 인쇄되어 있지 않은 단어(영어만 있는 목록·시험지)는 AI가 사전처럼 뜻·발음을 채우고 generated:true 로 표시한다.
//   POST /define     헤더 X-App-Passcode, JSON {words:["apple",…]} → { words:[{en,ko,ipa,aliases}], note, model, usage }  (AI 사전: 최대 60개)
//   POST /hear       헤더 X-App-Passcode, JSON {en, audio: WAV 16kHz 모노 16비트 base64} → { text, model }  (영어 읽기 듣기: Workers AI Whisper,
//                    무료 한도 안에서 하루 400번까지, 녹음은 저장·로그하지 않는다)
//   GET  /diag       (비밀값 사용 안 함) 이 Worker 위치에서 Anthropic이 요청을 받는지 확인
//   POST /sync       헤더 X-App-Passcode(가족 또는 보호자 코드), JSON {child:{id,name}, records:[…], sets:[…]} → { ok, stored, trimmed, syncedAt }
//                    아이 기기가 시험 기록(점수·틀린 단어·세트 이름)을 가족 기록함(FamilyStore)에 보낸다.
//   GET  /family?days=<1~30>   헤더 X-App-Passcode(보호자 코드만) → { children:[{id,name,sets,lastTestAt,recordCount,streakDays,streakLastDay,…,records}], serverTime }
//                              아이별 최근 days일(기본 14) 기록, 그보다 적으면 최근 20개. streakDays = 시험을 본 날(한국 날짜)이 streakLastDay(가장 최근에 본 날)까지
//                              며칠 이어졌는지(전체 기록 기준, 중단 기록 포함 — 보호자 앱 computeStats 와 같다). ‘오늘·어제까지’인지는 앱이 판단한다
//   GET  /family/<childId>?days=<1~365>&limit=<1~500>  보호자 코드 → { child, records, recordCount, more, questions, today, exam }
//                              기록은 최근 days일(기본 30) 안에서 최신순 최대 limit개(기본 200). recordCount = 그 아이의 전체 기록 수, more = 더 오래된 기록이 있음
//   GET  /family/<childId>/records?before=<ISO>&limit=<1~500>  보호자 코드 → { records, more, serverTime }
//                              보호자 앱의 ‘더 보기’: before 이전(미포함) 기록을 최신순으로 limit개(기본 100). before 가 없으면 최신부터
//   DELETE /family/<childId>   보호자 코드 → { ok, deleted }
//   POST /family/<childId>/plan  보호자 코드, JSON {enabled, level, dailyCount, hour, timeLimitSec, setsLocked, remindHour} → { ok, child }   (오늘의 단어 계획·아이 기기 설정, 빠진 항목은 유지)
//   POST /family/<childId>/exam  보호자 코드, JSON {setIds?, count 5~100, pick: missed|random|even} → { ok, exam:{id, name, pick, setCount, missedWords, createdAt, words:[{setId,id,en,ko,ipa,hangul,aliases,missed}]} }
//                                (종합 시험 보내기: 아이 세트에서 자주 틀린 단어 먼저 등으로 골라 저장, 아이 기기에 📝 알림. 아이당 하나라 새로 보내면 바뀐다)
//   DELETE /family/<childId>/exam  보호자 코드 → { ok }   (보낸 종합 시험 거두기)
//   GET  /daily/<childId>?date=  가족·보호자 코드 → 그날의 단어 { date, words:[{id,en,ko,ipa,aliases,kind}], level, completed? }
//                                없으면 404 no_daily, 계획이 꺼져 있으면 409 plan_disabled
//   POST /daily/<childId>        가족·보호자 코드, JSON {date?} → 없으면 Claude로 생성해 저장하고 돌려준다
//   POST /family/children        보호자 코드, JSON {name} → { ok, child }   (아이 만들기: 6자리 아이 코드 발급)
//   POST /family/<childId>/code  보호자 코드 → 아이 코드 새로 발급 { ok, child }  (옛 코드는 무효)
//   POST /family/<childId>/name  보호자 코드, JSON {name} → 이름 바꾸기 { ok, child }
//   POST /join                   가족·보호자 코드, JSON {code, device:{id,label}} → { ok, childId, name, timeLimitSec, setsLocked, dailyEnabled, dailyHour, remindHour, exam }   (아이 기기 연결)
//   GET  /settings/<childId>     가족·보호자 코드 → { childId, name, timeLimitSec, setsLocked, dailyEnabled, dailyHour, remindHour, exam }
//                                (아이 기기가 보호자 설정을 받아 감: 제한 시간·세트 수정 잠금·오늘의 단어 시각·공부 알림 시각·보호자가 보낸 종합 시험(completed 포함, 없으면 null))
//   GET  /records/<childId>?since=<ISO>&limit=<n>  가족·보호자 코드 → { records:[압축 기록…], more, serverTime }
//                                아이 기기의 기록 복원(새 기기·재설치). since가 있으면 그 시각부터(포함) 오름차순, 없으면 최신순. 최대 500개
//   GET  /push/key               가족·보호자 코드 → { publicKey }   (알림: VAPID 공개 키. 키가 없으면 503 push_unconfigured — 아래 /push/… 모두 같다)
//   POST /push/subscribe         아이 기기: 가족 코드, JSON {role:"child", childId, device:{id,label}, subscription:{endpoint, keys:{p256dh, auth}}}
//                                보호자 폰: 보호자 코드, JSON {role:"parent", device:{id,label}, subscription, kinds:{finish, summary}, summaryHour} → { ok }
//   POST /push/unsubscribe       같은 코드, JSON {role, childId?, device:{id}} → { ok }   (없어도 ok)
//   POST /push/test              같은 코드, JSON {role, childId?, device:{id}} → { ok, status }   (구독이 없으면 404 no_subscription, 푸시 서비스가 거절하면 502 push_failed)
//   (크론, 매시) scheduled() → FamilyStore /cron: 계획 시각이 지난 아이의 그날 단어를 만들고(📬 도착 알림), 공부 리마인더·보호자 저녁 요약 알림을 보낸다
//   알림(Web Push, sendPush): daily(크론·보호자가 만든 오늘의 단어 → 아이 기기), exam(보호자가 보낸 종합 시험 → 아이 기기), reminder(아이별 remindHour 까지 오늘 시험이 없으면 → 아이 기기),
//                                finish(/sync 로 방금 끝낸 시험이 오면 → 보호자 폰), summary(보호자 기기별 summaryHour → 아이별 오늘 한 줄), test(/push/test)
//
// 비밀값: ANTHROPIC_API_KEY, APP_PASSCODE, PARENT_PASSCODE(선택: 보호자 폰에서 아이들 기록 보기), VAPID_PRIVATE_KEY(선택: 알림)   (wrangler secret put ...)
// 변수:   CLAUDE_MODEL(기본 claude-opus-5-6), DAILY_MODEL(오늘의 단어 생성, 기본 claude-sonnet-5-5), ALLOWED_ORIGINS(쉼표 구분), ANTHROPIC_WORKSPACE_ID(선택),
//         VAPID_PUBLIC_KEY·VAPID_SUBJECT(알림, npm run vapid 로 만든 공개 키)   (wrangler.jsonc vars)
// 바인딩: AI(선택, Workers AI: 영어 읽기 듣기 /hear, 없으면 503), RATE_LIMITER(선택, ratelimits), RELAY(Durable Object, 아래 참고), FAMILY(Durable Object FamilyStore: 가족 기록함)
//
// 왜 Durable Object를 거치나: 한국에서 온 요청은 Cloudflare 홍콩(HKG) 데이터센터에서 실행될 때가 있는데,
// Anthropic은 홍콩발 요청을 403 "Request not allowed"로 거절한다. 그래서 Anthropic 호출만 북미에 고정된
// Durable Object(AnthropicRelay, locationHint "wnam")를 통해 보낸다. RELAY 바인딩이 없으면 직접 호출한다.

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const DEFAULT_MODEL = "claude-opus-5-6";
const ALLOWED_MODELS = ["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]; // opus-5-5 는 되돌릴 때 쓴다
const DEFAULT_ORIGINS = ["https://hongtaehwa.github.io"];
const MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_IMAGE_BASE64 = 8 * 1024 * 1024;
const MAX_DEFINE_WORDS = 60;
const LOOKUP_MODEL_DEFAULT = "claude-sonnet-5-5"; // 단어 찾기(뜻·발음·예문)는 한 단어씩이라 sonnet 이면 충분하다(`LOOKUP_MODEL`로 변경)
const TUTOR_MODEL_DEFAULT = "claude-sonnet-5-5"; // 문제 물어보기(문제지 사진 읽기 + 풀이 설명). 더 정확하게 하려면 TUTOR_MODEL=claude-opus-5-6
const TUTOR_KINDS = ["explain", "translate", "grammar", "check", "ask"];
const MAX_TUTOR_QUESTION = 300;
const MAX_CHILD_QUESTIONS = 300; // 아이당 보관하는 질문 요약 수(사진은 저장하지 않는다)
const QUESTIONS_IN_DETAIL = 100;
const GRADE_MODEL_DEFAULT = "claude-haiku-5-5"; // 2차 채점(뜻 판정)은 짧고 잦아서 빠르고 싼 모델을 쓴다(`GRADE_MODEL`로 바꿀 수 있음)
const MAX_GRADE_ANSWER = 100;
// 사전에 물어볼 수 있는 항목: 영문자로 시작하는 단어·짧은 구(공백, 마침표, 하이픈, 아포스트로피 허용, 40자 이하)
const WORD_PATTERN = /^[A-Za-z][A-Za-z .'’-]{0,39}$/;
const UPSTREAM_TIMEOUT_MS = 110000;
const RELAY_LOCATION = "wnam";
const FORWARDED_HEADERS = ["content-type", "x-api-key", "anthropic-version", "anthropic-beta", "anthropic-workspace-id"];

// ---- 가족 기록함(FamilyStore) 규칙 ----
// 보내는 쪽(/sync)은 가족 코드, 보는 쪽(/family…)은 보호자 코드만. 아이 기기에는 가족 코드만 있으므로 형제 기록을 볼 수 없다.
const FAMILY_PATH = /^\/family(?:\/([A-Za-z0-9-]{8,64}))?$/;
const FAMILY_MODES = ["read_meaning", "en_ko", "ko_en"];
const CHILD_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const RECORD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SYNC_BODY = 256 * 1024;
const MAX_SYNC_RECORDS = 100;
const MAX_SYNC_SETS = 100;
const MAX_MISSED_WORDS = 200;
const MAX_CHILD_NAME = 20;
const MAX_CHILD_RECORDS = 5000; // 아이당 보관 기록 수. 넘으면 오래된 것부터 지운다.
const SUMMARY_DAYS = 14; // GET /family 가 아이별로 돌려주는 최근 기록 범위(기본값, ?days=1~30)
const SUMMARY_DAYS_MAX = 30;
const SUMMARY_MIN_RECORDS = 20; // 최근 14일 기록이 이보다 적으면 최근 20개를 돌려준다
// GET /family/<childId>(보호자 상세): 아이당 5,000개까지 쌓이는 기록을 한 번에 보내지 않고 최근 days일 안에서 최신 limit개만 보낸다.
const DETAIL_DAYS = 30;
const DETAIL_DAYS_MAX = 365;
const DETAIL_LIMIT = 200;
const CHILD_RECORDS_PATH = /^\/family\/([A-Za-z0-9-]{8,64})\/records$/; // 보호자 앱 ‘더 보기’: 상세보다 오래된 기록 페이지(보호자 코드)
const CHILD_RECORDS_LIMIT = 100; // GET /family/<childId>/records 기본 개수(상한은 RECORDS_PAGE_MAX)
const STORAGE_BATCH = 128; // Durable Object storage put/delete 한 번에 넣을 수 있는 키 수

// ---- 오늘의 단어(매일 자동 생성 퀴즈) 규칙 ----
const CHILD_ACTION_PATH = /^\/family\/([A-Za-z0-9-]{8,64})\/(plan|code|name)$/; // 계획 저장·아이 코드 새로 만들기·이름 바꾸기(보호자)
const CHILDREN_PATH = /^\/family\/children$/; // 아이 만들기(보호자). 아이 id는 UUID라 "children"과 겹치지 않는다.
const JOIN_CODE_PATTERN = /^\d{6}$/; // 아이 기기 연결용 아이 코드(전용 링크 ?child=코드 에도 쓴다)
const MAX_DEVICES = 10; // 아이당 연결 기기 수
const MAX_DEVICE_LABEL = 40;
const DAILY_PATH = /^\/daily\/([A-Za-z0-9-]{8,64})$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAILY_MODEL_DEFAULT = "claude-sonnet-5-5";
// hour는 한국 시각, timeLimitSec 0 = 제한 없음(모든 시험에 적용), setsLocked = 아이 기기에서 세트 고치기 잠금,
// remindHour = 공부 알림 시각(한국 시각 0~23, null 이면 끔: 그 시각까지 오늘 시험이 없으면 아이 기기에 알림 1번)
// pointsEnabled = 포인트 사용(아이별, 기본 꺼짐), pointRate = 1P당 원(교환 비율), pointsSince = 켠 시각(그 뒤에 끝낸 시험만 적립)
const DAILY_DEFAULTS = { enabled: false, level: "중2 상위권", dailyCount: 10, hour: 16, timeLimitSec: 0, setsLocked: false, remindHour: null, pointsEnabled: false, pointRate: 10, pointsSince: null };

// ---- 포인트(docs/POINTS.md) ----
// 적립은 서버가 한다: /sync 로 온 기록을 규칙에 따라 아이의 장부에 적는다(기기가 포인트를 주장하는 길은 없다).
// 요약 points:<childId> = {balance, earned, redeemed, count, days(점수 포인트를 받은 한국 날짜), byDay{날짜: 그날 적립},
//   slots{날짜: [그날 쓴 자리]}, exams[적립한 종합 시험 id], streakPaid{start, marks}, updatedAt}
// 장부 pt:<childId>:<적은 시각>:<순번> = {id, at, day, kind, points(±), setName?, mode?, correct?, total?, score?, recordId?, away?, note?, won?, rate?, streak?}
// 자리(같은 자리는 한 번만 = 중복 적립 방지): s.daily(오늘의 단어 날짜에) · s.set.<세트 이름+방식 해시> · a.review, 종합 시험은 exams 목록.
const POINTS_PATH = /^\/points\/([A-Za-z0-9-]{8,64})$/; // 아이 기기의 포인트 화면(가족 코드)
const CHILD_POINTS_PATH = /^\/family\/([A-Za-z0-9-]{8,64})\/points$/; // 보호자: 내역(GET)·교환·조정(POST)
const POINT_RATES = [1, 5, 10, 20, 50, 100]; // 1P당 원
const POINT_SCORE_TABLE = [[100, 10], [90, 8], [80, 6], [70, 4], [60, 2], [0, 1]]; // [처음 점수 이상, 포인트]
const POINT_ACTIONS = { daily_done: 3, review: 2, exam_done: 5 }; // 오늘의 단어 끝까지·틀린 단어 다시 풀기·보호자 종합 시험 끝내기
const POINT_STREAKS = [[3, 3], [7, 7], [14, 15], [30, 30]]; // [연속 일수, 보너스]. 30일 뒤에는 30일마다 POINT_STREAK_REPEAT
const POINT_STREAK_REPEAT = 30;
const POINT_SET_MIN = 10; // 세트 시험·아이가 만든 종합 시험은 이 문제 수 이상
const POINT_SET_DAILY_MAX = 2; // 세트 시험 점수 포인트는 하루 이만큼
const POINT_LATE_MS = 3 * 86400000; // 끝낸 지 이보다 오래된 기록은 적립하지 않는다(오프라인이던 기기가 늦게 올리는 것은 여기까지)
const POINT_FUTURE_MS = 5 * 60000; // 끝낸 시각이 서버 시각보다 이만큼 넘게 미래면 적립하지 않는다(기기 시계)
const POINT_SLOT_DAYS = 6; // 자리 기록을 두는 날 수(늦은 기록 인정 기간보다 넉넉히)
const POINT_DAYS_MAX = 400;
const POINT_BYDAY_MAX = 40;
const POINT_EXAMS_MAX = 30;
const POINT_PAGE = 50;
const POINT_PAGE_MAX = 200;
const MAX_POINT_ENTRIES = 2000; // 아이당 장부 항목 수(넘으면 오래된 것부터 지운다. 잔액은 요약에 남는다)
const POINT_ADJUST_MAX = 10000;
const POINT_NOTE_MAX = 60;
const POINT_CURSOR = /^[0-9A-Za-z:.\-]{10,60}$/; // 내역 페이지의 before(항목 id)

const pointsForScore = (score) => POINT_SCORE_TABLE.find(([min]) => score >= min)[1];
const scoreOf = (r) => (r.total ? Math.round((r.correct / r.total) * 100) : 0); // 앱(pctOf)과 같은 반올림
// 연속 일수 n 에서 받을 수 있는 보너스 기준들: 3·7·14·30, 그 뒤 60·90…
function streakMarks(n) {
  const marks = POINT_STREAKS.filter(([d]) => d <= n).map(([d, p]) => [d, p]);
  for (let d = 30 + POINT_STREAK_REPEAT; d <= n; d += POINT_STREAK_REPEAT) marks.push([d, POINT_STREAK_REPEAT]);
  return marks;
}
// 세트 이름 + 방식 → 짧은 자리 이름(그날 그 세트·그 방식의 첫 시험만 센다)
function pointSlotHash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
const shiftDay = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
function emptyPoints() {
  return { balance: 0, earned: 0, redeemed: 0, count: 0, days: [], byDay: {}, slots: {}, exams: [], streakPaid: { start: null, marks: [] } };
}

// 보호자의 교환·조정(POST /family/<childId>/points): {type:"redeem", points: 1 이상, note?} | {type:"adjust", points: 0 아닌 ±정수, note(필수)}
function parsePointAction(body) {
  const type = body?.type;
  if (type !== "redeem" && type !== "adjust") return { error: "type은 redeem(교환) 또는 adjust(조정)여야 합니다." };
  const points = body.points;
  const note = clean(body.note).slice(0, POINT_NOTE_MAX);
  if (type === "redeem") {
    if (!Number.isInteger(points) || points < 1 || points > 1000000) return { error: "교환할 포인트는 1 이상의 정수여야 합니다." };
  } else {
    if (!Number.isInteger(points) || points === 0 || Math.abs(points) > POINT_ADJUST_MAX) return { error: `조정 포인트는 0이 아닌 ±${POINT_ADJUST_MAX.toLocaleString("en-US")} 이하의 정수여야 합니다.` };
    if (!note) return { error: "조정에는 사유를 적어 주세요." };
  }
  return { type, points, note };
}
const SETTINGS_PATH = /^\/settings\/([A-Za-z0-9-]{8,64})$/; // 아이 기기가 보호자 설정(제한 시간 등)을 받아 가는 경로
const RECORDS_PATH = /^\/records\/([A-Za-z0-9-]{8,64})$/; // 아이 기기가 자기 기록의 서버 사본을 내려받는 경로(기록 복원, 가족 코드)
const RECORDS_PAGE_MAX = 500; // GET /records 한 번에 돌려주는 기록 수 상한
const TIME_LIMIT_MIN = 5;
const TIME_LIMIT_MAX = 120;
const DAILY_COUNT_MIN = 5;
const DAILY_COUNT_MAX = 20;
// 하루치 구성(2026-12-20): 복습(틀린 단어)과 찾아본 단어를 각각 하루 단어 수의 4분의 1까지(10개 → 3·3, 20개 → 5·5), 나머지는 새 단어.
const dailyShare = (count) => Math.ceil(count / 4);
// 복습 간격: 틀리면 다음 날 다시, 맞히면 3일 뒤, 또 맞히면 7일 뒤, 세 번 연속 맞히면 졸업(더 내지 않음). 틀리면 처음으로.
const DAILY_REVIEW_GAPS = [3, 7];
const DAILY_HINT_MAX = 12; // AI 에게 ‘찾아본 단어’로 알려 주는 수(이 단어들과 비슷한 범주의 새 단어를 제안받는다)
const DAILY_HINT_DAYS = 14; // 오늘의 단어로 낸 뒤 이 기간 동안은 계속 비슷한 단어의 기준으로 쓴다
const DAILY_LOOKUP_SET = "lookup"; // 아이가 찾아본 단어 세트 id
const DAILY_REUSE_DAYS = 60; // 이 기간 안에 낸 단어만 새 단어에서 뺀다(그보다 오래된 단어는 다시 나올 수 있다)
const DAILY_EXCLUDE_MAX = 1500; // 요청에 “최근에 이미 낸 단어”로 넣는 수 상한(60일 × 하루 20개보다 넉넉히 — 서버가 거르는 단어를 모두 알려 준다)
const DAILY_FILL_DAYS = 60; // 새 단어가 모자랄 때 채울 틀린 단어를 찾는 기간
const DAILY_FILL_SCAN = 30; // 모자랄 때 예전에 낸 단어의 뜻을 찾아 읽는 옛 오늘의 단어 수(날짜) 상한
const DAILY_SERVED_MAX = 5000; // 아이별 ‘이미 낸 단어’ 보관 수
const DAILY_ATTEMPTS = 3;
const MAX_ANCHOR_WORDS = 60; // 교재 앵커: 아이 기기가 보내는 현재 세트 단어 수
const ANCHOR_SETS = 3; // 수준 기준으로 쓰는 최근 교재 세트 수(서버에 세트가 있을 때. 한 세트의 주제에 몰리지 않게 여러 세트에서 고르게)
// 수준 기준에서 빼는 세트: 아이가 찾아본 단어(id lookup), 보호자 앱이 만들어 보낸 ‘복습 M/D’·‘오늘의 단어 M/D’(교재가 아니라 틀린 단어·AI 가 낸 단어)
const ANCHOR_SKIP_ID = "lookup";
const ANCHOR_SKIP_NAME = /^(복습|오늘의 단어) \d{1,2}\/\d{1,2}/;
const MAX_PLAN_BODY = 16 * 1024;
const KST_OFFSET_MS = 9 * 3600000;
const STUDY_DAYS_MAX = 400; // 아이 항목에 두는 ‘시험을 본 날’(한국 날짜) 수. 연속 학습(streakDays)은 이 안에서 센다(보호자 앱도 400일까지)

// ---- 세트 동기화(아이 단위) 규칙 ----
// 세트는 아이 항목에 속한다(set:<childId>:<setId>). 아이 기기는 POST /sets/<childId>(가족 코드)로 자기 세트를 올리고
// 다른 기기·보호자가 바꾼 것을 받는다: 세트별 updatedAt이 나중인 쪽이 이기고 삭제는 묘비(deletedAt)로 남겨 다른 기기에서도 지운다.
// 보호자는 /family/<childId>/sets 로 목록을 보고 세트를 만들어 보내거나(사진 → 편집기) 고치고 지운다. 아이 항목의 sets 요약은 서버가 다시 계산한다.
const SETS_PATH = /^\/sets\/([A-Za-z0-9-]{8,64})$/;
const CHILD_SETS_PATH = /^\/family\/([A-Za-z0-9-]{8,64})\/sets(?:\/([A-Za-z0-9_-]{1,64}))?$/;
const SET_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SETS_BODY = 2 * 1024 * 1024;
const MAX_CHILD_SETS = 50; // 아이당 세트 수
const MAX_SET_WORDS = 2000; // 앱의 세트 저장 상한과 같다
const MAX_SET_NAME = 120;
const MAX_WORD_ALIASES = 30;
const MAX_SET_TOMBSTONES = 200;

// ---- 보호자가 보내는 종합 시험 ----
// 보호자가 아이 세트에서 문제를 골라(자주 틀린 단어 먼저·무작위·세트별 골고루) 아이에게 보낸다. 아이당 하나(exam:<childId>), 새로 보내면 바뀐다.
// 아이 기기는 GET /settings·/join 응답의 exam 으로 받아 홈 카드에서 풀고, 그 기록(exam = 시험 id)이 /sync 로 오면 처음 끝낸 결과를 completed 에 둔다.
const EXAM_PATH = /^\/family\/([A-Za-z0-9-]{8,64})\/exam$/;
const EXAM_PICKS = ["missed", "random", "even"];
const EXAM_COUNT_MIN = 5;
const EXAM_COUNT_MAX = 100;

// ---- 알림(2B, Web Push) 규칙 ----
// 구독(FamilyStore): push:child:<childId>:<deviceId> / push:parent:<deviceId> → {endpoint, keys:{p256dh, auth}, label, createdAt, updatedAt, lastOkAt, failures(, kinds, summaryHour)}
// 하루 1번 표시: sent:<scope(childId 또는 보호자 deviceId)>:<YYYY-MM-DD>:<kind>. 크론이 3일 지난 표시를 지운다.
// 아이 기기 구독은 가족 코드로, 보호자 구독은 보호자 코드로만 만든다. endpoint 는 비밀처럼 다룬다(응답·로그에 넣지 않는다).
const PUSH_PATH = /^\/push\/(key|subscribe|unsubscribe|test)$/;
const MAX_PARENT_PUSH = 5; // 보호자 기기 수(아이 기기는 아이당 MAX_DEVICES). 넘으면 가장 오래 소식이 없는 구독부터 지운다
const MAX_PUSH_ENDPOINT = 1000;
const PUSH_TIMEOUT_MS = 10000;
const PUSH_MAX_FAILURES = 5; // 연달아 이만큼 실패하면 구독을 지운다
const PUSH_TTL = { daily: 86400, exam: 86400, reminder: 86400, summary: 86400, finish: 3600, test: 300 }; // 기기가 꺼져 있을 때 푸시 서비스가 보관하는 시간(초)
const PUSH_SENT_KEEP_DAYS = 3;
const FINISH_MAX_AGE_MS = 6 * 3600000; // 이보다 오래전에 끝난 기록은 ‘방금 끝낸 시험’이 아니다(밀린 기록·재연결)
const FINISH_MAX_SKEW_MS = 10 * 60000; // 기기 시계가 조금 빠른 것은 봐준다
const FINISH_MAX_BATCH = 3; // 한 번에 이보다 많이 오면 밀린 기록을 올리는 것으로 보고 알리지 않는다
const SUMMARY_HOUR_DEFAULT = 21;
const VAPID_SUBJECT_DEFAULT = "https://hongtaehwa.github.io/daily-vocab/";
const PUSH_UNCONFIGURED = "알림 서버가 아직 준비되지 않았어요. 보호자가 Worker에 알림 키(VAPID)를 등록하면 켤 수 있어요.";
const MODE_LABELS = { read_meaning: "읽기 + 뜻", en_ko: "영어 → 한글", ko_en: "한글 → 영어·스펠링" };

// 실제 교재(예: 0161 amend [əménd] 동 (법 등을) 수정하다, 개정하다 ⊜ alter, revise / 예문 / ⊕ amendment …) 레이아웃 기준.
// 영어 단어만 있는 사진(단어 목록·시험지·손글씨)은 뜻이 없으므로 AI가 학습자 사전처럼 채우고 generated 로 표시한다.
const SYSTEM = `You read photos of pages from Korean English-vocabulary workbooks (영단어장) and extract every headword entry on the page as JSON.
Typical layout of one entry: an item number such as "0161" with small checkboxes, the English headword in bold, its pronunciation in square brackets such as [əménd], a part-of-speech tag (동/명/형/부), the Korean meanings (sometimes numbered "1. … 2. …", sometimes with a short parenthetical context such as "(법 등을)"), English synonyms after ⊜, one or more example sentences with Korean translations, and derived words after ⊕.
Some photos instead show only English words with no Korean meaning printed: a plain word list, a test sheet with blank lines for the meanings, a word box in a textbook, or a handwritten list. Extract those words too, and supply the meaning yourself as a learner's English-Korean dictionary for Korean middle-school students would (see "generated" below).
For each headword entry output:
- number: the printed item number as an integer ("0161" → 161, "3." → 3). Use 0 when no number is printed.
- english: the headword exactly as printed, without part-of-speech tags, symbols, or pronunciation.
- ipa: the pronunciation printed inside the square brackets, without the brackets. When the page prints none: an empty string for an entry whose meaning is printed (never invent one), or the standard American English IPA for an entry whose meaning you generated.
- korean: the Korean meanings only, joined with " · " (for example "(법 등을) 수정하다 · 개정하다" or "완화하다 · 안심시키다"). Drop sense numbers, part-of-speech tags, and English synonyms. Keep a short parenthetical context when the page prints one. When the page prints a meaning, use only the printed meaning and do not add meanings of your own. When the page prints no Korean meaning for the entry, give its 1 to 3 most common meanings in the form Korean vocabulary workbooks use (verbs ending in 다, nouns as bare nouns, adjectives such as "행복한"), most common first, for example "run" → "달리다 · 운영하다".
- aliases: 1 to 10 short Korean answers that should count as correct for this word: each meaning without its parenthetical context (for example "수정하다", "개정하다") plus common synonyms in the same sense. Keep the part of speech of the meaning: for a verb or adjective meaning never list the bare noun ("수정" is wrong for "수정하다", "행복" is wrong for "행복한"), and for a noun meaning never list a 하다 verb. No duplicates, no English.
- generated: true only when the page prints no Korean meaning for this entry and you supplied korean yourself; false when the meaning is printed on the page.
Rules:
- Include only headword entries. Skip derived words (⊕ lines), synonyms (⊜), example sentences and their translations, phrases, page headers and footers, page numbers, QR codes, and exercise or review pages.
- A printed meaning that is merely illegible is not a missing meaning: skip that entry and mention it in note instead of generating a meaning for it.
- Ignore faint mirrored text showing through from the other side of the page.
- Read multi-column layouts one column at a time, top to bottom, left column first. Keep the page order.
- Transcribe the English exactly; never invent entries that are not on the page. If an entry is cut off or illegible, skip it and mention it in note.
- note: one short Korean sentence about anything skipped or uncertain, or an empty string.`;

const SCHEMA = {
  type: "object",
  properties: {
    words: {
      type: "array",
      items: {
        type: "object",
        properties: {
          number: { type: "integer" },
          english: { type: "string" },
          ipa: { type: "string" },
          korean: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          generated: { type: "boolean" },
        },
        required: ["number", "english", "ipa", "korean", "aliases", "generated"],
        additionalProperties: false,
      },
    },
    note: { type: "string" },
  },
  required: ["words", "note"],
  additionalProperties: false,
};

// AI 사전: 영어 단어 목록 → 뜻·발음·허용 답안. 앱의 ‘빈 뜻 AI로 채우기’가 쓴다.
const DEFINE_SYSTEM = `You are a learner's English-Korean dictionary for Korean middle-school students preparing vocabulary tests. The user sends a numbered list of English words or short phrases. For each item output:
- english: the item exactly as given.
- korean: its 1 to 3 most common meanings, in the form Korean vocabulary workbooks print them (verbs ending in 다, nouns as bare nouns, adjectives such as "행복한"), joined with " · ", most common first. For example "amend" → "수정하다 · 개정하다", "authority" → "권위 · 권한". When a word is commonly used as more than one part of speech, include the most common meaning of each, for example "run" → "달리다 · 운영하다 · 달리기". Add a short parenthetical context only when the meaning is unclear without it, such as "(법 등을) 개정하다".
- ipa: the American English pronunciation in IPA without brackets, such as "əˈmend". Empty for phrases of more than two words.
- aliases: 1 to 10 short Korean answers that should count as correct: each meaning without its parenthetical context, plus common synonyms in the same sense. Keep the part of speech of the meaning: for a verb or adjective meaning never list the bare noun ("수정" is wrong for "수정하다", "행복" is wrong for "행복한"), and for a noun meaning never list a 하다 verb. No duplicates, no English.
Rules:
- Do not correct spelling. If an item is misspelled, is not an English word, or you do not know it, leave its korean empty and mention it in note.
- Output every item exactly once, in the given order.
- note: one short Korean sentence about items you could not define, or an empty string.`;

const DEFINE_SCHEMA = {
  type: "object",
  properties: {
    words: {
      type: "array",
      items: {
        type: "object",
        properties: {
          english: { type: "string" },
          ipa: { type: "string" },
          korean: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
        },
        required: ["english", "ipa", "korean", "aliases"],
        additionalProperties: false,
      },
    },
    note: { type: "string" },
  },
  required: ["words", "note"],
  additionalProperties: false,
};

// 단어 찾기(/lookup): 아이가 공부하다 만난 모르는 단어 하나의 뜻·품사·발음·허용 답안·예문·변화형(과거형·비교급 등)·비슷한 말·반대말·파생어. 못 찾으면 found:false + 철자 제안.
const LOOKUP_SYSTEM = `You are a learner's English-Korean dictionary for Korean middle-school students. The user sends one English word or short phrase that the student met while studying. Output JSON:
- found: true when the input is a real English word or phrase you can define; false when it is misspelled, not English, or unknown to you.
- english: the word in its base dictionary form (lowercase unless it is a proper noun) when found; otherwise the input as given.
- suggestion: when found is false and the input looks like a misspelling of an English word, the most likely intended word; otherwise an empty string.
- pos: the main part of speech in the style of Korean workbooks (명사, 동사, 형용사, 부사, 전치사, 접속사, 숙어 등), or an empty string.
- korean: its 1 to 3 most common meanings in the form Korean vocabulary workbooks print them (verbs ending in 다, nouns as bare nouns, adjectives such as "행복한"), joined with " · ", most common first.
- ipa: the American English pronunciation in IPA without brackets.
- aliases: 1 to 10 short Korean answers that should count as correct in a quiz: each meaning without its parenthetical context plus common synonyms in the same sense. Keep the part of speech of the meaning: for a verb or adjective meaning never list the bare noun ("수정" is wrong for "수정하다", "행복" is wrong for "행복한"), and for a noun meaning never list a 하다 verb. No duplicates, no English.
- examples: 2 or 3 short, natural example sentences that a middle-school student can read (under 12 words each), the most common sense first, each with a natural Korean translation.
- forms: the inflected forms the student has to memorize for the main part of speech in pos, one American English form each, and an empty string for every form that does not apply:
  past, pastParticiple and presentParticiple (the -ing form) for a verb or phrasal verb ("go": went, gone, going; "give up": gave up, given up, giving up);
  thirdPerson (the he/she/it present form) only when it is not simply the verb plus s (goes, studies, has, watches);
  comparative and superlative for an adjective or adverb that can be compared (higher and highest, better and best, more careful and most careful);
  plural only when it is not simply the noun plus s (children, knives, boxes, cities, sheep).
- similar: up to 4 English synonyms or near-synonyms the student may also meet, each with a short Korean gloss in the form workbooks print meanings (an empty array if none).
- opposite: up to 3 English antonyms, each with a short Korean gloss (an empty array if none).
- family: up to 4 words derived from the same root that are dictionary words themselves, usually another part of speech ("decide": decision, decisive; "high": height, highly; "interest": interesting, interested), each with a short Korean gloss. Never an inflected form already listed in forms (an empty array if none).
- note: one short Korean sentence about anything the student should know (a very different second meaning, an informal word, a common confusion), or an empty string.
When found is false, leave pos, korean, ipa, aliases, examples, similar, opposite and family empty and every form an empty string.
When the message has a second line "기본형: X", the student tapped this word on the page of X, where it is listed as one of its inflected forms (past tense, past participle, -ing form, he/she/it form, plural, comparative or superlative). Explain that form itself and do not go back to X: english is the form exactly as given; pos is its part of speech; korean is what the form itself means, in the tense, number or degree of the form (went: 갔다, gone: 간 · 가 버린, going: 가는 · 가고 있는, goes: 간다, children: 아이들, higher: 더 높은, best: 가장 좋은); ipa and aliases are for the form and every example sentence uses the form itself; every form is an empty string and similar, opposite and family are empty arrays; note may say in one short Korean sentence how the form is used (for example "have, has 뒤에 써요").`;
// 변화형: AI 응답의 칸 이름 → 앱에 주는 kind. 이 순서로 보여 준다(동사 → 명사 → 형용사).
const LOOKUP_FORMS = [["past", "past"], ["pastParticiple", "pp"], ["presentParticiple", "ing"], ["thirdPerson", "third"], ["plural", "plural"], ["comparative", "comparative"], ["superlative", "superlative"]];
// 참고 단어: 종류(= AI 응답의 칸 이름)와 개수 상한. 앱은 눌러서 그 단어를 찾는다.
const LOOKUP_REFS = [["similar", 4], ["opposite", 3], ["family", 4]];
const LOOKUP_REF_SCHEMA = { type: "array", items: { type: "object", properties: { english: { type: "string" }, korean: { type: "string" } }, required: ["english", "korean"], additionalProperties: false } };
const LOOKUP_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    english: { type: "string" },
    suggestion: { type: "string" },
    pos: { type: "string" },
    korean: { type: "string" },
    ipa: { type: "string" },
    aliases: { type: "array", items: { type: "string" } },
    examples: { type: "array", items: { type: "object", properties: { english: { type: "string" }, korean: { type: "string" } }, required: ["english", "korean"], additionalProperties: false } },
    forms: {
      type: "object",
      properties: Object.fromEntries(LOOKUP_FORMS.map(([field]) => [field, { type: "string" }])),
      required: LOOKUP_FORMS.map(([field]) => field),
      additionalProperties: false,
    },
    similar: LOOKUP_REF_SCHEMA,
    opposite: LOOKUP_REF_SCHEMA,
    family: LOOKUP_REF_SCHEMA,
    note: { type: "string" },
  },
  required: ["found", "english", "suggestion", "pos", "korean", "ipa", "aliases", "examples", "forms", "similar", "opposite", "family", "note"],
  additionalProperties: false,
};
function pickLookupModel(env) {
  return ALLOWED_MODELS.includes(env.LOOKUP_MODEL) ? env.LOOKUP_MODEL : LOOKUP_MODEL_DEFAULT;
}

// 문제 물어보기(/tutor): 문제지 사진 + 도움 종류(풀이·해석·어법·내 답 확인·직접 질문) → 쉬운 한국어 풀이. 답을 먼저 주지 않고 단계별로, 정답은 앱이 접어 둔다.
const TUTOR_SYSTEM = `You are a patient English tutor for a Korean middle-school student. The user sends a photo of an English worksheet or test page (reading passages, grammar, vocabulary, ordering words, multiple choice) and asks for one kind of help. The student may have written answers or check marks on the page.
Always answer in easy, friendly Korean (부드러운 존댓말 "~해요"), in short sentences; quote English words or sentences only when needed. Help the student understand and reason; never just hand over the answer.
Output JSON:
- problem: one line naming the problem you focus on (for example "1번 3) 요지 고르기"). If the request names a question number, focus on it; otherwise focus on the question the student marked or asked about; otherwise the whole page.
- summary: one or two sentences saying what the passage or exercise is about.
- translation: for kind "translate", a natural Korean translation of the passage or the sentence the student asked about (keep paragraph breaks); for other kinds, the Korean translation of only the key sentence(s) needed to solve the problem, or an empty string.
- steps: 3 to 6 short steps that walk the student through solving the problem (what the question asks, where to look in the passage, how to rule out wrong choices, how to arrange the words). For kind "grammar", explain the grammar point step by step. For kind "ask", answer the student's question step by step.
- grammar: 0 to 4 short grammar or vocabulary points worth remembering from this problem (for example "주어가 3인칭 단수이면 동사에 -s: Massage relaxes ... and aids ...").
- answer: the correct answer with a one-line reason (for example "③ — 글 전체가 '접촉이 아기 성장에 도움이 된다'는 내용이에요"). For ordering problems give the full sentence. If you are not sure, say so.
- checked: if the student's own answer or marks are visible, say in one or two sentences whether they are right and why (for example "✓한 ①은 지나친 일반화라 요지가 아니에요. 정답은 ③"); otherwise an empty string.
- words: 5 to 8 words or phrases from the passage that a Korean middle-school student may not know, each with a short Korean meaning in workbook style, most useful first.
- note: one short sentence if the photo is unclear or the request could not be fully answered, otherwise an empty string.`;
const TUTOR_SCHEMA = {
  type: "object",
  properties: {
    problem: { type: "string" },
    summary: { type: "string" },
    translation: { type: "string" },
    steps: { type: "array", items: { type: "string" } },
    grammar: { type: "array", items: { type: "string" } },
    answer: { type: "string" },
    checked: { type: "string" },
    words: { type: "array", items: { type: "object", properties: { english: { type: "string" }, korean: { type: "string" } }, required: ["english", "korean"], additionalProperties: false } },
    note: { type: "string" },
  },
  required: ["problem", "summary", "translation", "steps", "grammar", "answer", "checked", "words", "note"],
  additionalProperties: false,
};
const TUTOR_REQUESTS = {
  explain: "이 문제를 어떻게 푸는지 단계별로 설명해 주세요.",
  translate: "이 사진의 지문(학생이 가리킨 문장이 있으면 그 문장)을 자연스러운 한국어로 해석해 주세요.",
  grammar: "이 문제의 어법 포인트를 단계별로 설명해 주세요.",
  check: "학생이 사진에 표시한 답이 맞는지 확인하고 이유를 설명해 주세요.",
  ask: "학생의 질문에 단계별로 답해 주세요.",
};
function pickTutorModel(env) {
  return ALLOWED_MODELS.includes(env.TUTOR_MODEL) ? env.TUTOR_MODEL : TUTOR_MODEL_DEFAULT;
}

// 2차 채점(/grade): 앱이 책의 뜻·허용 답안과 글자 그대로 맞지 않는 답만 보내면, ‘같은 뜻인가’를 판정한다.
// 동의어·조사/활용 차이·합성어(몸무게↔무게)·한 글자 오타는 인정하고, 다른 뜻·품사가 다른 답(선언하다 ↔ 선언)·교재에 없는 다른 의미·막연한 답·여러 뜻 나열은 거절한다.
const GRADE_SYSTEM = `You grade one answer in a Korean student's English vocabulary quiz. The user gives the English word, the meaning(s) printed in the student's textbook, the answers already accepted as correct, and the student's answer (typed or transcribed from speech).
Decide whether the student's answer shows that they know the word in the textbook sense and as the right part of speech.
Accept when the answer has the same meaning as a textbook meaning or an accepted answer: a synonym or near-synonym in that sense, the same word with a different particle, spacing or inflection of the same part of speech (…을 제출하다 vs 제출하다, 선언한다 or 선언해 vs 선언하다, 중요하다 vs 중요한), a natural compound or narrower everyday form (몸무게 for 무게), or an obvious one-character typo or speech-recognition slip of the same word.
The part of speech must match a textbook meaning. If the textbook meanings are all verbs, a noun is wrong even when the idea is the same (선언, 선포 or 발표 for 선언하다); if they are all adjectives, a noun is wrong (행복 for 행복한); if they are all nouns, a verb is wrong (기부하다 for donation 기부). When the textbook lists meanings of several parts of speech, any of those parts of speech is fine. Judge this by the textbook meanings, not by the accepted answers.
One exception: some textbooks print a bare noun for an English word that is itself a verb or an adjective (declare: 선언, scarce: 부족). Then accept both that noun and the form that fits the English word (선언하다 for declare, 부족한 for scarce).
Reject when the part of speech is wrong, when the answer means something else, is a different sense of the English word that the textbook does not list, is too vague or general to show knowledge of this word, is in English, is empty or meaningless, or lists several unrelated meanings as guesses.
Output JSON: accept (true or false) and reason: one short Korean phrase under 30 characters that the student can read, such as "무게와 같은 뜻" or "다른 뜻이에요". When only the part of speech is wrong, name the part of speech of the textbook meaning, not of the student's answer: "동사로 써야 해요" when the textbook has 선언하다 and the student wrote 선포.`;
const GRADE_SCHEMA = {
  type: "object",
  properties: { accept: { type: "boolean" }, reason: { type: "string" } },
  required: ["accept", "reason"],
  additionalProperties: false,
};
function pickGradeModel(env) {
  return ALLOWED_MODELS.includes(env.GRADE_MODEL) ? env.GRADE_MODEL : GRADE_MODEL_DEFAULT;
}

// 오늘의 단어: 수준 라벨 + 교재 앵커(지금 공부 중인 단어) + 제외 목록 + 복습 단어 → 새 단어 제안과 전체 정의.
const DAILY_SYSTEM = `You create a short daily English vocabulary quiz for one Korean student. The user message gives the student's level, the words the student is currently studying (the "anchor" list, which shows the difficulty they already handle), words to avoid because they were used recently, review words to define exactly as given, and how many NEW words to propose.
Rules for NEW words:
- Choose words useful for Korean school English tests (textbook and academic vocabulary). Treat the given level as the center of a range, not a single point: about two thirds of the new words at that level and the rest one step harder (the next school stage). The anchor words only show the difficulty the student already handles; do not stay close to their topics or word families. Avoid rare, technical, archaic or slang words, proper nouns, abbreviations and phrases longer than two words. Use the base dictionary form in lowercase.
- Never propose an anchor word, an avoid-list word, a review word, or another form of one of them (plural, -ing, -ed, -ly, -ness).
- Vary parts of speech and topics across the list. Propose exactly the number of new words requested.
- The avoid list can be long. When the most typical words for the level are already on it, keep going with other useful words of the same level instead of repeating a listed word.
- When the message lists words the student recently looked up, those are words the student met while studying and did not know. Never propose a looked-up word itself or an inflected form of it. Make about half of the new words (the message gives the number) closely related to them: a synonym or antonym, a word from the same topic or situation, a word commonly confused with it, or a derivative with a different part of speech (devote → devotion). Spread the related words over several looked-up words, keep them within the level range above, and keep the remaining new words general. For each related word set "related" to the looked-up word it came from, exactly as listed; for every other item set "related" to an empty string.
For every item, review words first and exactly as given, then the new words, output:
- english: the word.
- korean: its 1 to 3 most common meanings, in the form Korean vocabulary workbooks print them (verbs ending in 다, nouns as bare nouns, adjectives such as "행복한"), joined with " · ", most common first.
- ipa: the American English pronunciation in IPA without brackets.
- aliases: 1 to 10 short Korean answers that should count as correct: each meaning without its parenthetical context, plus common synonyms in the same sense. Keep the part of speech of the meaning: for a verb or adjective meaning never list the bare noun ("수정" is wrong for "수정하다", "행복" is wrong for "행복한"), and for a noun meaning never list a 하다 verb. No duplicates, no English.
- related: the looked-up word a new word is related to, or an empty string.
- note: one short Korean sentence about anything you could not do, or an empty string.`;

// 오늘의 단어 응답: AI 사전과 같은 항목 + related(이 새 단어가 어느 ‘찾아본 단어’에서 나왔는지, 없으면 빈 문자열).
const DAILY_SCHEMA = {
  ...DEFINE_SCHEMA,
  properties: {
    ...DEFINE_SCHEMA.properties,
    words: {
      type: "array",
      items: {
        ...DEFINE_SCHEMA.properties.words.items,
        properties: { ...DEFINE_SCHEMA.properties.words.items.properties, related: { type: "string" } },
        required: [...DEFINE_SCHEMA.properties.words.items.required, "related"],
      },
    },
  },
};

function dailyUserMessage(level, anchor, avoid, review, count, hints = []) {
  return [
    `학생 수준: ${level}`,
    anchor.length ? `지금 공부 중인 단어(수준 기준, 제외): ${anchor.join(", ")}` : "지금 공부 중인 단어: (없음)",
    avoid.length ? `최근에 이미 낸 단어(제외): ${avoid.join(", ")}` : "",
    hints.length ? `학생이 최근에 찾아본 단어(제외, 비슷한 단어의 기준): ${hints.join(", ")}` : "",
    review.length ? `복습 단어(그대로 정의): ${review.map((r) => r.en).join(", ")}` : "",
    `새 단어 ${count}개를 제안하세요.` + (hints.length ? ` 그중 ${Math.ceil(count / 2)}개쯤은 찾아본 단어와 관련된 단어로 하세요.` : ""),
  ]
    .filter(Boolean)
    .join("\n");
}

function pickDailyModel(env) {
  return ALLOWED_MODELS.includes(env.DAILY_MODEL) ? env.DAILY_MODEL : DAILY_MODEL_DEFAULT;
}

// 한국 시각 기준 날짜(YYYY-MM-DD)와 시(0~23). 가족이 한국에 있으므로 서버 시간은 KST로 고정한다.
function kstNow(now = Date.now()) {
  const d = new Date(now + KST_OFFSET_MS);
  return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}

// 기록 시각(ISO) → 한국 날짜 YYYY-MM-DD
function kstDay(iso) {
  return new Date(Date.parse(iso) + KST_OFFSET_MS).toISOString().slice(0, 10);
}
// 시험을 본 날 목록에 기록들의 날짜를 더한다(중복 없이 오름차순, 최근 STUDY_DAYS_MAX 일).
function addStudyDays(days, records) {
  const set = new Set(days);
  for (const r of records) set.add(kstDay(r.completedAt));
  return [...set].sort().slice(-STUDY_DAYS_MAX);
}
// 연속 학습: 가장 최근에 시험을 본 날(streakLastDay)까지 하루도 빠짐없이 이어진 날 수. 시험을 본 적이 없으면 0, null.
function streakOf(days) {
  if (!days.length) return { streakDays: 0, streakLastDay: null };
  const at = (d) => Date.parse(d + "T00:00:00Z");
  let n = 1;
  while (n < days.length && at(days[days.length - 1 - n]) === at(days[days.length - n]) - 86400000) n++;
  return { streakDays: n, streakLastDay: days[days.length - 1] };
}

function allowedOrigins(env) {
  const configured = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return configured.length ? configured : DEFAULT_ORIGINS;
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const headers = { vary: "Origin" };
  if (allowedOrigins(env).includes(origin)) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-methods"] = "GET, POST, DELETE, OPTIONS";
    headers["access-control-allow-headers"] = "content-type, x-app-passcode";
    headers["access-control-max-age"] = "86400";
  }
  return headers;
}

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });
}

// 길이가 같을 때 비교 시간이 입력값에 따라 달라지지 않도록 한다.
function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  if (x.length !== y.length || !x.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// 접속 코드의 역할: 보호자 코드(PARENT_PASSCODE)는 모든 요청에, 가족 코드(APP_PASSCODE)는 AI와 기록 보내기에 쓴다.
function roleOf(request, env) {
  const given = request.headers.get("x-app-passcode") || "";
  if (env.PARENT_PASSCODE && safeEqual(given, env.PARENT_PASSCODE)) return "parent";
  if (env.APP_PASSCODE && safeEqual(given, env.APP_PASSCODE)) return "family";
  return null;
}

async function rateLimited(request, env, bucket, cors) {
  if (!env.RATE_LIMITER) return null;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const { success } = await env.RATE_LIMITER.limit({ key: bucket + ":" + ip });
  return success ? null : json(429, { error: "rate_limited", message: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." }, cors);
}

function pickModel(env) {
  return ALLOWED_MODELS.includes(env.CLAUDE_MODEL) ? env.CLAUDE_MODEL : DEFAULT_MODEL;
}

// Anthropic으로 가는 실제 HTTP 호출. RELAY(Durable Object)가 있으면 북미에 고정된 객체를 거친다.
async function upstreamFetch(env, headers, bodyText) {
  if (env.RELAY) {
    try {
      const stub = env.RELAY.get(env.RELAY.idFromName("anthropic-relay"), { locationHint: RELAY_LOCATION });
      return await stub.fetch("https://relay.internal/messages", { method: "POST", headers, body: bodyText });
    } catch (e) {
      console.error("relay_failed", e?.name || "", e?.message || "");
    }
  }
  return fetch(ANTHROPIC_URL, {
    method: "POST",
    headers,
    body: bodyText,
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
}

export class AnthropicRelay {
  constructor(state, env) {
    this.env = env;
  }
  async fetch(request) {
    const headers = {};
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers[name] = value;
    }
    const upstream = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers,
      body: await request.text(),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") || "application/json" },
    });
  }
}

// ---- 가족 기록함: 아이 기기가 보낸 시험 기록을 저장하고 보호자 폰에 보여 준다 ----
// SQLite 기반 Durable Object 하나(idFromName("family"))의 내장 키-값 저장소를 쓴다. 키 배치:
//   child:<childId>                              {id, name, sets:[{name,count}], createdAt, updatedAt, lastTestAt, recordCount, recordCountExact, studyDays}
//                                                (recordCountExact: recordCount 가 실제 기록 수다. 없으면 옛 대략값이라 상세를 처음 볼 때 한 번 센다)
//                                                (studyDays: 시험을 본 한국 날짜 목록, 최근 400일. 없으면 이 규칙 전에 만든 아이라 목록·상세를 처음 볼 때 기록으로 한 번 채운다.
//                                                 응답에는 넣지 않고 streakDays·streakLastDay 로 바꿔 보낸다 — childView)
//   rec:<childId>:<completedAt ISO>:<recordId>   압축 기록 {id, setName, mode, range, startedAt, completedAt, total, correct, partial, activeMs, missed, receivedAt}
//   push:child:<childId>:<deviceId> / push:parent:<deviceId>   알림 구독 {endpoint, keys, label, createdAt, updatedAt, lastOkAt, failures(, kinds, summaryHour)}
//   sent:<childId 또는 보호자 deviceId>:<YYYY-MM-DD>:<kind>   하루 1번 알림(reminder·summary)을 보냈다는 표시(3일 뒤 크론이 지움)
//   exam:<childId>                               보호자가 보낸 종합 시험 {id, name, pick, setCount, missedWords, createdAt, words, completed?} (아이당 하나)
// 같은 기록을 다시 보내면 같은 키라 덮어쓴다. 키가 완료 시각 순이라 prefix 나열이 곧 시간순이다.
export class FamilyStore {
  constructor(state, env = {}) {
    this.state = state;
    this.storage = state.storage;
    this.env = env;
    this.generating = new Map(); // 같은 날짜의 생성 요청이 겹치면(크론·기기) Claude를 한 번만 부른다
  }
  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method;
    const readBody = () => request.json().catch(() => ({}));
    if (url.pathname === "/sync" && method === "POST") return this.sync(await request.json());
    if (url.pathname === "/cron" && method === "POST") return this.cron(await readBody());
    if (url.pathname === "/hear-count" && method === "POST") return this.countHearing();
    if (url.pathname === "/join" && method === "POST") return this.join(await readBody());
    if (CHILDREN_PATH.test(url.pathname) && method === "POST") return this.createChild(await readBody());
    const action = CHILD_ACTION_PATH.exec(url.pathname);
    if (action && method === "POST") {
      const body = await readBody();
      if (action[2] === "plan") return this.savePlan(action[1], body);
      if (action[2] === "code") return this.regenerateCode(action[1]);
      return this.rename(action[1], body);
    }
    const settings = SETTINGS_PATH.exec(url.pathname);
    if (settings && method === "GET") return this.settings(settings[1]);
    const records = RECORDS_PATH.exec(url.pathname);
    if (records && method === "GET") return this.records(records[1], url.searchParams);
    const childRecords = CHILD_RECORDS_PATH.exec(url.pathname);
    if (childRecords && method === "GET") return this.olderRecords(childRecords[1], url.searchParams);
    const setsSync = SETS_PATH.exec(url.pathname);
    if (setsSync && method === "POST") return this.syncSets(setsSync[1], await readBody());
    if (url.pathname === "/question" && method === "POST") return this.addQuestion(await readBody());
    if (url.pathname === "/push/subscribe" && method === "POST") return this.pushSubscribe(await readBody());
    if (url.pathname === "/push/unsubscribe" && method === "POST") return this.pushUnsubscribe(await readBody());
    if (url.pathname === "/push/test" && method === "POST") return this.pushTest(await readBody());
    const childSets = CHILD_SETS_PATH.exec(url.pathname);
    if (childSets && !childSets[2] && method === "GET") return this.listSets(childSets[1]);
    if (childSets && !childSets[2] && method === "POST") return this.putSet(childSets[1], await readBody());
    if (childSets && childSets[2] && method === "GET") return this.getSet(childSets[1], childSets[2]);
    if (childSets && childSets[2] && method === "DELETE") return this.deleteSet(childSets[1], childSets[2]);
    const points = POINTS_PATH.exec(url.pathname);
    if (points && method === "GET") return this.listPoints(points[1], url.searchParams);
    const childPoints = CHILD_POINTS_PATH.exec(url.pathname);
    if (childPoints && method === "GET") return this.listPoints(childPoints[1], url.searchParams);
    if (childPoints && method === "POST") return this.pointAction(childPoints[1], await readBody());
    const exam = EXAM_PATH.exec(url.pathname);
    if (exam && method === "POST") return this.makeExam(exam[1], await readBody());
    if (exam && method === "DELETE") return this.removeExam(exam[1]);
    const daily = DAILY_PATH.exec(url.pathname);
    if (daily && method === "GET") return this.getDaily(daily[1], url.searchParams.get("date"));
    if (daily && method === "POST") {
      const body = await readBody();
      const origin = body?.origin === "parent" ? "parent" : "child";
      return this.generateDaily(daily[1], body?.date, origin, origin === "parent" && body?.remake === true); // 다시 만들기는 보호자 코드만
    }
    const match = FAMILY_PATH.exec(url.pathname);
    if (match && method === "GET") return match[1] ? this.child(match[1], url.searchParams) : this.summary(url.searchParams);
    if (match && match[1] && method === "DELETE") return this.remove(match[1]);
    return json(404, { error: "not_found", message: "지원하지 않는 요청입니다." });
  }
  // 서버로 듣기(/hear)의 하루 횟수. 무료 한도가 바뀌는 시각(UTC 0시)에 맞춰 센다. 키는 하나뿐이라 쌓이지 않는다.
  async countHearing() {
    const date = new Date().toISOString().slice(0, 10);
    const saved = await this.storage.get("hear");
    const count = saved?.date === date ? saved.count : 0;
    if (count >= HEAR_DAILY_MAX) return json(429, { error: "hear_limit" });
    await this.storage.put("hear", { date, count: count + 1 });
    return json(200, { count: count + 1 });
  }
  recordPrefix(childId) {
    return "rec:" + childId + ":";
  }
  // 응답을 붙잡지 않을 일(알림 보내기): 응답을 먼저 돌려주고 이 Durable Object 안에서 이어서 한다(Durable Object 는 응답 뒤에도 남은 일을 마친다.
  // waitUntil 은 있으면 알려 두는 것 — 테스트는 이것으로 끝나기를 기다린다). 실패는 로그만 남긴다.
  later(label, task) {
    const run = Promise.resolve()
      .then(task)
      .catch((e) => console.error(label, e?.name || "", e?.message || ""));
    try {
      this.state?.waitUntil?.(run);
    } catch {}
    return run;
  }
  // 응답에 넣는 아이 항목: 계획(기본값 채움)과 연속 학습(streakDays·streakLastDay). 날짜 목록(studyDays)은 보내지 않는다.
  childView(c) {
    const { studyDays, ...rest } = c;
    return { ...rest, plan: this.planOf(c), ...(Array.isArray(studyDays) ? streakOf(studyDays) : {}) };
  }
  // 시험을 본 날 목록이 없는(이 규칙 전에 만든) 아이는 저장된 기록 전체로 한 번 채워 둔다. 그 뒤로는 /sync 가 새 기록의 날짜를 더한다.
  async withStudyDays(c) {
    if (Array.isArray(c.studyDays)) return c;
    const records = [...(await this.storage.list({ prefix: this.recordPrefix(c.id) })).values()];
    const next = { ...c, studyDays: addStudyDays([], records.filter((r) => Number.isFinite(Date.parse(r?.completedAt)))) };
    await this.storage.put("child:" + c.id, next);
    return next;
  }
  dailyKey(childId, date) {
    return "daily:" + childId + ":" + date;
  }
  examKey(childId) {
    return "exam:" + childId;
  }
  async examOf(childId) {
    return (await this.storage.get(this.examKey(childId))) || null;
  }
  planOf(child) {
    return { ...DAILY_DEFAULTS, ...(child?.plan || {}) };
  }
  async putMany(entries) {
    const keys = Object.keys(entries);
    for (let i = 0; i < keys.length; i += STORAGE_BATCH)
      await this.storage.put(Object.fromEntries(keys.slice(i, i + STORAGE_BATCH).map((k) => [k, entries[k]])));
  }
  async deleteMany(keys) {
    for (let i = 0; i < keys.length; i += STORAGE_BATCH) await this.storage.delete(keys.slice(i, i + STORAGE_BATCH));
  }
  async sync({ child, records, sets, anchor, device }) {
    const now = new Date().toISOString();
    const key = "child:" + child.id;
    let current = await this.storage.get(key);
    if (!current) {
      // 보호자가 지운 아이(gone:<id> 묘비)는 연결돼 있던 기기가 기록을 보내도 되살리지 않는다. 그 밖의 모르는 아이는 옛 앱 호환으로 만든다.
      if (await this.storage.get("gone:" + child.id))
        return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 보호자 폰에서 아이를 다시 만들어 주세요." });
      current = { id: child.id, createdAt: now, createdBy: "device", sets: [], recordCount: 0, recordCountExact: true, devices: {}, studyDays: [] };
    }
    const entries = {};
    let lastTestAt = current.lastTestAt || null;
    for (const r of records) {
      entries[this.recordPrefix(child.id) + r.completedAt + ":" + r.id] = { ...r, receivedAt: now };
      if (!lastTestAt || r.completedAt > lastTestAt) lastTestAt = r.completedAt;
    }
    // 다시 보낸 기록은 같은 키라 덮어쓰므로 새 키만 센다(한 번에 100개 이하라 get 한 번). 시험 마침 알림도 새 기록만 본다.
    const keys = Object.keys(entries);
    const existing = keys.length ? await this.storage.get(keys) : new Map();
    const added = keys.length - existing.size;
    const fresh = records.filter((r) => !existing.has(this.recordPrefix(child.id) + r.completedAt + ":" + r.id));
    const next = {
      ...current,
      name: current.name || child.name, // 보호자가 만든 아이의 이름은 서버가 기준이다(기기가 보낸 이름으로 덮어쓰지 않는다)
      devices: registerDevice(current.devices, device, now),
      // 세트 동기화(/sets)를 시작한 아이는 서버가 계산한 요약이 기준이다(옛 앱이 보낸 이름·개수 목록으로 덮어쓰지 않는다).
      sets: current.setsSyncedAt ? current.sets || [] : sets === undefined ? current.sets || [] : sets,
      ...(anchor?.words.length ? { anchor: { ...anchor, updatedAt: now } } : {}),
      updatedAt: now,
      lastTestAt,
      // 새 기록만 더한다. 이 규칙 전에 만든 아이는 다시 보낸 기록까지 센 대략값이라(recordCountExact 없음) 상세를 처음 볼 때(child) 한 번 실제로 센다.
      recordCount: (current.recordCount || 0) + added,
      // 시험을 본 날(연속 학습). 목록이 없는 옛 아이는 그대로 두면 목록·상세를 볼 때 전체 기록으로 채운다(withStudyDays).
      ...(Array.isArray(current.studyDays) ? { studyDays: addStudyDays(current.studyDays, records) } : {}),
    };
    if (anchor && !anchor.words.length) delete next.anchor; // 빈 앵커 = 기기에 수준 기준으로 쓸 세트가 없다(예제뿐): 옛 수준 기준을 지운다
    await this.putMany({ ...entries, [key]: next });
    for (const r of records) if (r.daily && !r.partial) await this.markDaily(child.id, r); // 오늘의 단어로 본 시험(중단 제외)이면 그날 것에 완료 표시
    for (const r of records) if (r.exam && !r.partial) await this.markExam(child.id, r); // 보호자가 보낸 종합 시험(중단 제외)이면 그 시험에 완료 표시
    let trimmed = 0;
    if (next.recordCount > MAX_CHILD_RECORDS) {
      const all = await this.storage.list({ prefix: this.recordPrefix(child.id) });
      const extra = [...all.keys()].slice(0, Math.max(0, all.size - MAX_CHILD_RECORDS));
      await this.deleteMany(extra);
      trimmed = extra.length;
      await this.storage.put(key, { ...next, recordCount: all.size - extra.length, recordCountExact: true });
    }
    // 🧒 시험 마침 알림은 응답 뒤에 보낸다: 보호자 기기가 여러 대이고 푸시 서비스가 느려도 아이 기기의 기록 보내기(20초 제한)가 실패로 보이지 않게
    this.later("push_finish_failed", () => this.notifyFinish({ id: child.id, name: next.name }, fresh, records.length));
    // 포인트: 켜진 아이만. 적립이 실패해도 기록 저장은 성공이다(같은 기록을 다시 보내면 그때 적립된다 — 자리가 비어 있으므로).
    let points = null;
    try {
      points = await this.awardPoints(next, records);
    } catch (e) {
      console.error("points_award_failed", e?.name || "", e?.message || "");
    }
    return json(200, { ok: true, stored: records.length, trimmed, syncedAt: now, ...(points ? { points } : {}) });
  }
  // ---- 포인트 ----
  pointsKey(childId) {
    return "points:" + childId;
  }
  pointPrefix(childId) {
    return "pt:" + childId + ":";
  }
  async pointsState(childId) {
    return { ...emptyPoints(), ...((await this.storage.get(this.pointsKey(childId))) || {}) };
  }
  // 앱에 주는 요약: 켜짐·교환 비율·잔액·오늘과 최근 7일 적립·연속 일수(점수 포인트를 받은 날 기준, 어제까지 이어져 있으면 유지).
  pointsView(child, state, now = Date.now()) {
    const plan = this.planOf(child);
    const { date: today } = kstNow(now);
    const s = streakOf(state.days);
    let week = 0;
    for (let i = 0; i < 7; i++) week += state.byDay[shiftDay(today, -i)] || 0;
    return {
      enabled: plan.pointsEnabled === true,
      rate: plan.pointRate,
      balance: state.balance,
      earned: state.earned,
      redeemed: state.redeemed,
      today: state.byDay[today] || 0,
      week,
      streakDays: s.streakLastDay && s.streakLastDay >= shiftDay(today, -1) ? s.streakDays : 0,
    };
  }
  async pointsOf(child) {
    return this.pointsView(child, await this.pointsState(child.id));
  }
  // /sync 로 온 기록에서 포인트를 적는다. 돌려주는 값: 꺼져 있으면 null, 켜져 있으면 요약 + earned(방금 적은 항목).
  async awardPoints(child, records) {
    const plan = this.planOf(child);
    if (!plan.pointsEnabled) return null;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const state = await this.pointsState(child.id);
    const slots = Object.fromEntries(Object.entries(state.slots).map(([d, list]) => [d, [...list]]));
    const exams = [...state.exams];
    const byDay = { ...state.byDay };
    let days = [...state.days];
    let streakPaid = { start: state.streakPaid?.start || null, marks: [...(state.streakPaid?.marks || [])] };
    const entries = {};
    const earned = [];
    const add = (day, kind, points, extra = {}) => {
      const id = now + ":" + String(earned.length).padStart(3, "0") + crypto.randomUUID().slice(0, 4);
      const entry = { id, at: now, day, kind, points, ...extra };
      entries[this.pointPrefix(child.id) + id] = entry;
      earned.push(entry);
      byDay[day] = (byDay[day] || 0) + points;
    };
    const exam = records.some((r) => r.exam) ? await this.examOf(child.id) : null;
    const eligible = records
      .filter((r) => {
        const t = Date.parse(r.completedAt);
        return !r.partial && (!plan.pointsSince || r.completedAt >= plan.pointsSince) && t <= nowMs + POINT_FUTURE_MS && t >= nowMs - POINT_LATE_MS;
      })
      .sort((a, b) => a.completedAt.localeCompare(b.completedAt)); // 먼저 끝낸 시험이 ‘처음’
    for (const r of eligible) {
      const day = kstDay(r.completedAt);
      const score = scoreOf(r);
      const info = { setName: r.setName, mode: r.mode, correct: r.correct, total: r.total, score, recordId: r.id, ...(r.awayCount ? { away: r.awayCount } : {}) };
      const used = (d) => (slots[d] ||= []);
      let scored = false;
      if (r.review) {
        // 틀린 단어 다시 풀기: 점수 포인트는 없고 하루 한 번 행동 포인트
        if (!used(day).includes("a.review")) {
          used(day).push("a.review");
          add(day, "review", POINT_ACTIONS.review, info);
        }
      } else if (r.daily) {
        // 오늘의 단어: 그 날짜 것 한 번(자정을 넘겨 끝낸 것까지). 처음 점수 + 끝까지 푼 행동 포인트
        if (r.daily <= day && r.daily >= shiftDay(day, -1) && !used(r.daily).includes("s.daily")) {
          used(r.daily).push("s.daily");
          add(day, "score", pointsForScore(score), { ...info, daily: r.daily });
          add(day, "daily_done", POINT_ACTIONS.daily_done, { daily: r.daily, recordId: r.id });
          scored = true;
        }
      } else if (r.exam) {
        // 보호자가 보낸 종합 시험: 지금 그 시험일 때 시험당 한 번
        if (exam && exam.id === r.exam && !exams.includes(r.exam)) {
          exams.push(r.exam);
          add(day, "score", pointsForScore(score), { ...info, exam: r.exam });
          add(day, "exam_done", POINT_ACTIONS.exam_done, { setName: r.setName, exam: r.exam, recordId: r.id });
          scored = true;
        }
      } else if (r.total >= POINT_SET_MIN) {
        // 세트 시험·아이가 만든 종합 시험: 그날 그 세트·그 방식의 첫 시험, 하루 POINT_SET_DAILY_MAX 개까지
        const slot = "s.set." + pointSlotHash(r.mode + "|" + r.setName);
        const list = used(day);
        if (!list.includes(slot) && list.filter((s) => s.startsWith("s.set.")).length < POINT_SET_DAILY_MAX) {
          list.push(slot);
          add(day, "score", pointsForScore(score), info);
          scored = true;
        }
      }
      if (scored && !days.includes(day)) {
        // 점수 포인트를 받은 새 날: 연속 일수가 기준(3·7·14·30…)에 닿았고 이번 연속에서 아직 안 줬으면 보너스
        days = [...days, day].sort().slice(-POINT_DAYS_MAX);
        let n = 1;
        const last = days[days.length - 1];
        while (n < days.length && days[days.length - 1 - n] === shiftDay(last, -n)) n++;
        const start = shiftDay(last, -(n - 1));
        // 늦게 올라온 기록이 빈 날을 메워 시작일이 앞당겨진 것은 같은 연속이다(이미 준 보너스 유지). 시작일이 뒤로 갔으면 끊겼다가 새로 시작한 것.
        if (!streakPaid.start || start > streakPaid.start) streakPaid = { start, marks: [] };
        else streakPaid = { start, marks: streakPaid.marks };
        for (const [mark, bonus] of streakMarks(n)) {
          if (streakPaid.marks.includes(mark)) continue;
          streakPaid.marks.push(mark);
          add(day, "streak", bonus, { streak: mark });
        }
      }
    }
    if (!earned.length) return { ...this.pointsView(child, state, nowMs), earned: [] };
    const gained = earned.reduce((n, e) => n + e.points, 0);
    const { date: today } = kstNow(nowMs);
    const keepFrom = shiftDay(today, -POINT_SLOT_DAYS);
    const next = {
      ...state,
      balance: state.balance + gained,
      earned: state.earned + gained,
      count: state.count + earned.length,
      days,
      byDay: Object.fromEntries(Object.entries(byDay).sort().slice(-POINT_BYDAY_MAX)),
      slots: Object.fromEntries(Object.entries(slots).filter(([d]) => d >= keepFrom)),
      exams: exams.slice(-POINT_EXAMS_MAX),
      streakPaid,
      updatedAt: now,
    };
    await this.putMany({ ...entries, [this.pointsKey(child.id)]: next });
    if (next.count > MAX_POINT_ENTRIES) await this.trimPoints(child.id, next);
    return { ...this.pointsView(child, next, nowMs), earned };
  }
  async trimPoints(childId, state) {
    const all = await this.storage.list({ prefix: this.pointPrefix(childId) });
    const extra = [...all.keys()].slice(0, Math.max(0, all.size - MAX_POINT_ENTRIES));
    await this.deleteMany(extra);
    await this.storage.put(this.pointsKey(childId), { ...state, count: all.size - extra.length });
  }
  // 포인트 내역(최신순). before = 앞 페이지 마지막 항목의 id(미포함). 아이 기기(GET /points/<id>, 가족 코드)와 보호자(GET /family/<id>/points)가 함께 쓴다.
  async listPoints(childId, params) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다." });
    const before = params.get("before") || "";
    if (before && !POINT_CURSOR.test(before)) return json(400, { error: "bad_request", message: "before가 올바르지 않습니다." });
    const limit = intParam(params, "limit", 1, POINT_PAGE_MAX, POINT_PAGE);
    if (limit === undefined) return json(400, { error: "bad_request", message: `limit는 1~${POINT_PAGE_MAX} 사이의 정수여야 합니다.` });
    const prefix = this.pointPrefix(childId);
    const listed = [...(await this.storage.list({ prefix, reverse: true, limit: limit + 1, ...(before ? { end: prefix + before } : {}) })).values()];
    return json(200, { points: await this.pointsOf(c), entries: listed.slice(0, limit), more: listed.length > limit, serverTime: new Date().toISOString() });
  }
  // 보호자의 교환(잔액에서 빼고 그때의 비율로 금액을 남긴다)·조정(±, 사유 필수, 잔액은 0 아래로 내려가지 않는다). 포인트가 꺼져 있어도 된다(남은 잔액 교환).
  async pointAction(childId, body) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const parsed = parsePointAction(body);
    if (parsed.error) return json(400, { error: "bad_request", message: parsed.error });
    const state = await this.pointsState(childId);
    const plan = this.planOf(c);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    let delta;
    if (parsed.type === "redeem") {
      if (parsed.points > state.balance)
        return json(400, { error: "not_enough_points", message: `포인트가 모자라요. 지금 ${state.balance.toLocaleString("en-US")}P 있어요.` });
      delta = -parsed.points;
    } else {
      delta = Math.max(parsed.points, -state.balance);
      if (delta === 0) return json(400, { error: "not_enough_points", message: "뺄 포인트가 없어요." });
    }
    const id = now + ":x" + crypto.randomUUID().slice(0, 6);
    const entry = {
      id, at: now, day: kstNow(nowMs).date, kind: parsed.type, points: delta,
      ...(parsed.note ? { note: parsed.note } : {}),
      ...(parsed.type === "redeem" ? { rate: plan.pointRate, won: parsed.points * plan.pointRate } : {}),
    };
    const next = {
      ...state,
      balance: state.balance + delta,
      redeemed: state.redeemed + (parsed.type === "redeem" ? parsed.points : 0),
      count: state.count + 1,
      updatedAt: now,
    };
    await this.putMany({ [this.pointPrefix(childId) + id]: entry, [this.pointsKey(childId)]: next });
    if (next.count > MAX_POINT_ENTRIES) await this.trimPoints(childId, next);
    return json(200, { ok: true, points: this.pointsView(c, next, nowMs), entry });
  }
  async markDaily(childId, r) {
    const key = this.dailyKey(childId, r.daily);
    const d = await this.storage.get(key);
    if (!d) return;
    if (d.remadeAt && r.completedAt < d.remadeAt) return; // 다시 만들기 전의 것을 푼 기록(늦게 올라온 것 포함)
    if (d.completed && d.completed.completedAt >= r.completedAt) return;
    await this.storage.put(key, { ...d, completed: { recordId: r.id, correct: r.correct, total: r.total, completedAt: r.completedAt } });
  }
  // 종합 시험은 처음 끝낸 결과를 남긴다(‘한 번 더 풀기’는 기록에만). 다른 시험 id(그사이 보호자가 새로 보냄)면 무시.
  async markExam(childId, r) {
    const e = await this.examOf(childId);
    if (!e || e.id !== r.exam) return;
    if (e.completed && e.completed.completedAt <= r.completedAt) return;
    await this.storage.put(this.examKey(childId), { ...e, completed: { recordId: r.id, correct: r.correct, total: r.total, completedAt: r.completedAt } });
  }
  async todayOf(childId, date) {
    const d = await this.storage.get(this.dailyKey(childId, date));
    return { date, exists: Boolean(d), count: d ? d.words.length : 0, completed: d?.completed || null };
  }
  // 아이별 최근 14일(?days=1~30) 기록(20개 미만이면 최근 20개). 오늘·7일·이번 주 계산은 폰의 현지 시간으로 앱이 한다.
  async summary(params) {
    const days = intParam(params, "days", 1, SUMMARY_DAYS_MAX, SUMMARY_DAYS);
    if (days === undefined) return json(400, { error: "bad_request", message: `days는 1~${SUMMARY_DAYS_MAX} 사이의 정수여야 합니다.` });
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const { date: today } = kstNow();
    const children = [];
    for (const listed of (await this.storage.list({ prefix: "child:" })).values()) {
      const c = await this.withStudyDays(listed);
      const prefix = this.recordPrefix(c.id);
      let records = [...(await this.storage.list({ prefix, start: prefix + since })).values()].reverse();
      if (records.length < SUMMARY_MIN_RECORDS)
        records = [...(await this.storage.list({ prefix, reverse: true, limit: SUMMARY_MIN_RECORDS })).values()];
      children.push({ ...this.childView(c), today: await this.todayOf(c.id, today), records, points: await this.pointsOf(c) });
    }
    children.sort((a, b) => String(a.name).localeCompare(String(b.name), "ko"));
    return json(200, { children, serverTime: new Date().toISOString() });
  }
  // 보호자 상세: 기록은 최근 days일(기본 30) 안에서 최신순 limit개(기본 200)까지만. 더 오래된 것은 ‘더 보기’(GET /family/<id>/records?before=)로 받는다.
  async child(childId, params) {
    let c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const days = intParam(params, "days", 1, DETAIL_DAYS_MAX, DETAIL_DAYS);
    const limit = intParam(params, "limit", 1, RECORDS_PAGE_MAX, DETAIL_LIMIT);
    if (days === undefined || limit === undefined)
      return json(400, { error: "bad_request", message: `days는 1~${DETAIL_DAYS_MAX}, limit는 1~${RECORDS_PAGE_MAX} 사이의 정수여야 합니다.` });
    const prefix = this.recordPrefix(childId);
    c = await this.withStudyDays(c);
    if (!c.recordCountExact) {
      // 옛 규칙의 recordCount(다시 보낸 기록까지 센 대략값)는 한 번만 실제로 세어 고친다. 그 뒤로는 /sync 가 새 기록만 더한다.
      c = { ...c, recordCount: (await this.storage.list({ prefix })).size, recordCountExact: true };
      await this.storage.put("child:" + childId, c);
    }
    const since = prefix + new Date(Date.now() - days * 86400000).toISOString();
    const recent = [...(await this.storage.list({ prefix, start: since, reverse: true, limit: limit + 1 })).values()];
    const records = recent.slice(0, limit);
    const more = recent.length > limit || (await this.storage.list({ prefix, end: since, reverse: true, limit: 1 })).size > 0;
    const questions = [...(await this.storage.list({ prefix: this.questionPrefix(childId), reverse: true, limit: QUESTIONS_IN_DETAIL })).values()];
    const { date: today } = kstNow();
    const daily = await this.storage.get(this.dailyKey(childId, today));
    return json(200, {
      child: this.childView(c),
      records,
      recordCount: c.recordCount,
      more,
      questions,
      today: { date: today, exists: Boolean(daily), words: daily?.words || [], note: daily?.note || "", completed: daily?.completed || null },
      exam: await this.examOf(childId), // 보호자가 보낸 종합 시험(없으면 null)
      points: await this.pointsOf(c), // 포인트 요약(켜짐·교환 비율·잔액·오늘·최근 7일·연속)
      levelAnchor: await this.levelAnchorView(c), // 오늘의 단어가 실제로 쓰는 수준 기준(보호자 앱 ‘수준 기준’ 줄)
    });
  }
  // 보호자 앱에 보여 줄 수준 기준 요약(단어는 빼고 세트 이름과 수만): source "sets"(서버의 교재 세트) | "device"(아이 기기가 보낸 앵커) | "none"
  async levelAnchorView(child) {
    const a = await this.levelAnchor(child);
    return { source: a.source, sets: a.sets, count: a.words.length };
  }
  async remove(childId) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const keys = [...(await this.storage.list({ prefix: this.recordPrefix(childId) })).keys()];
    const dailies = [...(await this.storage.list({ prefix: "daily:" + childId + ":" })).keys()];
    const setKeys = [...(await this.storage.list({ prefix: this.setPrefix(childId) })).keys()];
    const questionKeys = [...(await this.storage.list({ prefix: this.questionPrefix(childId) })).keys()];
    const pushKeys = [...(await this.storage.list({ prefix: this.pushPrefix("child", childId) })).keys()]; // 이 아이 기기들의 알림 구독
    const sentKeys = [...(await this.storage.list({ prefix: "sent:" + childId + ":" })).keys()];
    const pointKeys = [...(await this.storage.list({ prefix: this.pointPrefix(childId) })).keys(), this.pointsKey(childId)]; // 포인트 장부·요약
    await this.deleteMany([...pointKeys, ...keys, ...dailies, ...setKeys, ...questionKeys, ...pushKeys, ...sentKeys, "served:" + childId, this.examKey(childId), "child:" + childId, ...(c.joinCode ? ["code:" + c.joinCode] : [])]);
    await this.storage.put("gone:" + childId, { deletedAt: new Date().toISOString() }); // 연결돼 있던 기기의 /sync 가 아이를 되살리지 못하게 묘비를 남긴다
    return json(200, { ok: true, deleted: keys.length });
  }
  // ---- 아이 만들기·아이 코드·기기 연결 ----
  // 보호자가 아이를 만들면 6자리 아이 코드를 발급하고(code:<코드> → childId), 아이 기기는 코드나 전용 링크로 연결한다.
  // 같은 코드를 넣은 기기(아이폰·태블릿)는 한 아이로 묶여 기록이 모이고 오늘의 단어도 같은 것을 받는다.
  async newJoinCode() {
    for (let i = 0; i < 20; i++) {
      const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      if (!(await this.storage.get("code:" + code))) return code;
    }
    throw Error("join code space exhausted");
  }
  async createChild(body) {
    const name = clean(body?.name);
    if (!name || name.length > MAX_CHILD_NAME) return json(400, { error: "bad_request", message: `아이 이름은 1~${MAX_CHILD_NAME}자로 적어 주세요.` });
    const now = new Date().toISOString();
    const joinCode = await this.newJoinCode();
    const child = { id: crypto.randomUUID(), name, createdAt: now, updatedAt: now, createdBy: "parent", joinCode, devices: {}, sets: [], recordCount: 0, recordCountExact: true, lastTestAt: null, studyDays: [] };
    await this.storage.put({ ["child:" + child.id]: child, ["code:" + joinCode]: { childId: child.id, createdAt: now } });
    return json(200, { ok: true, child: this.childView(child) });
  }
  async regenerateCode(childId) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const now = new Date().toISOString();
    const joinCode = await this.newJoinCode();
    const next = { ...c, joinCode, updatedAt: now };
    await this.storage.put({ ["child:" + childId]: next, ["code:" + joinCode]: { childId, createdAt: now } });
    if (c.joinCode) await this.storage.delete("code:" + c.joinCode);
    return json(200, { ok: true, child: this.childView(next) });
  }
  async rename(childId, body) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const name = clean(body?.name);
    if (!name || name.length > MAX_CHILD_NAME) return json(400, { error: "bad_request", message: `아이 이름은 1~${MAX_CHILD_NAME}자로 적어 주세요.` });
    const next = { ...c, name, updatedAt: new Date().toISOString() };
    await this.storage.put("child:" + childId, next);
    return json(200, { ok: true, child: this.childView(next) });
  }
  async join(body) {
    const code = String(body?.code ?? "").replace(/\D/g, "");
    if (!JOIN_CODE_PATTERN.test(code)) return json(400, { error: "bad_request", message: "아이 코드는 숫자 6자리예요." });
    const ref = await this.storage.get("code:" + code);
    const c = ref ? await this.storage.get("child:" + ref.childId) : null;
    if (!c || c.joinCode !== code)
      return json(404, { error: "unknown_code", message: "그 아이 코드를 찾을 수 없어요. 보호자 폰의 아이들 탭에서 코드를 다시 확인해 주세요." });
    const now = new Date().toISOString();
    await this.storage.put("child:" + c.id, { ...c, devices: registerDevice(c.devices, parseDevice(body?.device), now), updatedAt: now });
    return json(200, { ok: true, childId: c.id, name: c.name, ...this.deviceSettingsOf(c), exam: await this.examOf(c.id), points: await this.pointsOf(c) });
  }
  // 아이 기기가 받아 가는 보호자 설정: 문제당 제한 시간, 세트 수정 잠금, 오늘의 단어 켜짐·시각, 공부 알림 시각. 오늘의 단어 계획(plan)에 함께 저장돼 있다.
  // (오늘의 단어·공부 알림 시각은 아이 앱의 알림 상태 문구와 갤럭시 앱의 로컬 알림 시각에 쓴다)
  deviceSettingsOf(child) {
    const plan = this.planOf(child);
    return {
      timeLimitSec: plan.timeLimitSec,
      setsLocked: plan.setsLocked === true,
      dailyEnabled: plan.enabled === true,
      dailyHour: plan.hour,
      remindHour: Number.isInteger(plan.remindHour) ? plan.remindHour : null,
    };
  }
  // 아이 기기용 보호자 설정(이름·문제당 제한 시간·세트 수정 잠금·알림 시각)과 보호자가 보낸 종합 시험(exam, 없으면 null). 가족 코드로 읽는다.
  async settings(childId) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다." });
    return json(200, { childId, name: c.name, ...this.deviceSettingsOf(c), exam: await this.examOf(childId), points: await this.pointsOf(c) });
  }
  // 기록 복원(아이 기기, 가족 코드): 서버에 있는 이 아이의 압축 기록을 돌려준다. 새 기기나 다시 설치한 앱이 기록 탭을 채우는 데 쓴다.
  // since(ISO)가 있으면 그 시각부터(포함) 오름차순으로 limit개(앱은 마지막 completedAt을 다음 since로 넘기며 id로 겹침을 걸러낸다), 없으면 최신순 limit개.
  async records(childId, params) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다." });
    const since = isoDate(params.get("since"));
    if (since === undefined) return json(400, { error: "bad_request", message: "since는 ISO 시각이어야 합니다." });
    const wanted = Number(params.get("limit"));
    const limit = Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, RECORDS_PAGE_MAX) : RECORDS_PAGE_MAX;
    const prefix = this.recordPrefix(childId);
    const listed = since
      ? await this.storage.list({ prefix, start: prefix + since, limit: limit + 1 })
      : await this.storage.list({ prefix, reverse: true, limit: limit + 1 });
    const all = [...listed.values()];
    return json(200, { records: all.slice(0, limit), more: all.length > limit, serverTime: new Date().toISOString() });
  }
  // 보호자 앱 ‘더 보기’(보호자 코드): before 보다 먼저 끝난(미포함) 기록을 최신순으로 limit개. before 가 없으면 가장 최근부터.
  // 앱은 지금 목록의 마지막 completedAt 을 before 로 넘긴다. 키가 rec:<id>:<completedAt>:<recordId> 라 end = prefix + before 가 곧 ‘before 미만’이다.
  async olderRecords(childId, params) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const before = isoDate(params.get("before"));
    if (before === undefined) return json(400, { error: "bad_request", message: "before는 ISO 시각이어야 합니다." });
    const limit = intParam(params, "limit", 1, RECORDS_PAGE_MAX, CHILD_RECORDS_LIMIT);
    if (limit === undefined) return json(400, { error: "bad_request", message: `limit는 1~${RECORDS_PAGE_MAX} 사이의 정수여야 합니다.` });
    const prefix = this.recordPrefix(childId);
    const listed = [...(await this.storage.list({ prefix, reverse: true, limit: limit + 1, ...(before ? { end: prefix + before } : {}) })).values()];
    return json(200, { records: listed.slice(0, limit), more: listed.length > limit, serverTime: new Date().toISOString() });
  }
  // ---- 문제 물어보기 질문 요약(보호자용) ----
  // /tutor 가 연결된 아이 id 를 받으면 사진 없이 요약만 남긴다: q:<childId>:<askedAt>:<id>. 아이당 300개, 넘으면 오래된 것부터 지운다.
  questionPrefix(childId) {
    return "q:" + childId + ":";
  }
  async addQuestion({ childId, entry }) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다." });
    const now = new Date().toISOString();
    const q = { ...entry, askedAt: entry.askedAt || now };
    await this.storage.put({
      [this.questionPrefix(childId) + q.askedAt + ":" + q.id]: q,
      ["child:" + childId]: { ...c, questionCount: (c.questionCount || 0) + 1, lastQuestionAt: q.askedAt, updatedAt: now },
    });
    const all = await this.storage.list({ prefix: this.questionPrefix(childId) });
    if (all.size > MAX_CHILD_QUESTIONS) await this.deleteMany([...all.keys()].slice(0, all.size - MAX_CHILD_QUESTIONS));
    return json(200, { ok: true });
  }
  // ---- 세트 동기화(아이 단위) ----
  setPrefix(childId) {
    return "set:" + childId + ":";
  }
  async storedSets(childId) {
    return [...(await this.storage.list({ prefix: this.setPrefix(childId) })).values()];
  }
  // 보호자 목록·아이 항목에 두는 요약(살아 있는 세트만, 이름순).
  setSummary(stored) {
    return stored
      .filter((s) => !s.deletedAt)
      .map((s) => ({ id: s.id, name: s.name, count: s.words.length, updatedAt: s.updatedAt }))
      .sort((a, b) => a.name.localeCompare(b.name, "ko") || a.id.localeCompare(b.id));
  }
  unknownSet() {
    return json(404, { error: "unknown_set", message: "그 세트가 없어요. 목록을 새로고침해 주세요." });
  }
  // 아이 기기: known(기기에 있는 세트 id·수정 시각 전부) + sets(새로 만들거나 고친 세트 전체) + deleted(지운 세트 묘비).
  // 응답: sets(기기에 없거나 더 새 버전이 있는 세트 전체), deleted(기기가 아는데 서버에서 지워진 id), summary(살아 있는 세트 전부).
  async syncSets(childId, { known, sets, deleted, device }) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 보호자 폰에서 아이를 다시 만들어 주세요." });
    const now = new Date().toISOString();
    const byId = new Map((await this.storedSets(childId)).map((s) => [s.id, s]));
    const changes = {};
    for (const d of deleted) {
      const cur = byId.get(d.id);
      if (cur && cur.updatedAt >= d.deletedAt) continue; // 지운 뒤 다른 기기가 고쳤으면 고친 쪽이 남는다
      const tomb = { id: d.id, name: cur?.name || "", words: [], updatedAt: d.deletedAt, deletedAt: d.deletedAt };
      byId.set(d.id, tomb);
      changes[this.setPrefix(childId) + d.id] = tomb;
    }
    for (const s of sets) {
      const cur = byId.get(s.id);
      if (cur && cur.updatedAt >= s.updatedAt) continue; // 더 오래된 버전은 무시
      byId.set(s.id, s);
      changes[this.setPrefix(childId) + s.id] = s;
    }
    const live = [...byId.values()].filter((s) => !s.deletedAt);
    if (live.length > MAX_CHILD_SETS)
      return json(400, { error: "too_many_sets", message: `세트는 아이당 ${MAX_CHILD_SETS}개까지 둘 수 있어요. 안 쓰는 세트를 지워 주세요.` });
    const knownMap = new Map(known.map((k) => [k.id, k.updatedAt]));
    const pull = live.filter((s) => !knownMap.has(s.id) || knownMap.get(s.id) < s.updatedAt);
    const removed = [...byId.values()].filter((s) => s.deletedAt && knownMap.has(s.id)).map((s) => s.id);
    const summary = this.setSummary(live);
    await this.putMany({
      ...changes,
      ["child:" + childId]: { ...c, devices: registerDevice(c.devices, device, now), sets: summary, setsSyncedAt: now, updatedAt: now },
    });
    return json(200, { ok: true, sets: pull, deleted: removed, summary, syncedAt: now });
  }
  // 보호자: 목록·세트 하나(단어 포함)·만들어 보내기(또는 고치기)·삭제
  async listSets(childId) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    return json(200, { sets: this.setSummary(await this.storedSets(childId)) });
  }
  async getSet(childId, setId) {
    const s = await this.storage.get(this.setPrefix(childId) + setId);
    if (!s || s.deletedAt) return this.unknownSet();
    return json(200, { set: s });
  }
  async putSet(childId, { set }) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const now = new Date().toISOString();
    const stored = { ...set, updatedAt: now };
    const others = (await this.storedSets(childId)).filter((s) => s.id !== set.id);
    const live = [...others.filter((s) => !s.deletedAt), stored];
    if (live.length > MAX_CHILD_SETS)
      return json(400, { error: "too_many_sets", message: `세트는 아이당 ${MAX_CHILD_SETS}개까지 둘 수 있어요. 안 쓰는 세트를 지워 주세요.` });
    const summary = this.setSummary(live);
    await this.putMany({ [this.setPrefix(childId) + set.id]: stored, ["child:" + childId]: { ...c, sets: summary, setsSyncedAt: now, updatedAt: now } });
    return json(200, { ok: true, set: { id: stored.id, name: stored.name, count: stored.words.length, updatedAt: now }, summary });
  }
  async deleteSet(childId, setId) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const cur = await this.storage.get(this.setPrefix(childId) + setId);
    if (!cur || cur.deletedAt) return this.unknownSet();
    const now = new Date().toISOString();
    const tomb = { id: setId, name: cur.name, words: [], updatedAt: now, deletedAt: now };
    const live = (await this.storedSets(childId)).filter((s) => !s.deletedAt && s.id !== setId);
    const summary = this.setSummary(live);
    await this.putMany({ [this.setPrefix(childId) + setId]: tomb, ["child:" + childId]: { ...c, sets: summary, setsSyncedAt: now, updatedAt: now } });
    return json(200, { ok: true, summary });
  }
  // ---- 보호자가 보내는 종합 시험 ----
  // 고른 세트(setIds 가 없으면 전부)의 단어에서 count 문제를 골라 저장하고 아이 기기에 📝 알림. 같은 영어 단어가 여러 세트에 있으면 한 번만 낸다.
  // 문제마다 출처 세트 id(setId)와 기록 전체에서 틀린 횟수(missed)를 붙인다 — 아이 기기는 틀린 단어를 그 세트의 오답 목록에 넣고, 보호자 앱은 횟수를 보여 준다.
  async makeExam(childId, body) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const parsed = parseExamRequest(body);
    if (parsed.error) return json(400, { error: "bad_request", message: parsed.error });
    const { setIds, count, pick } = parsed;
    const misses = await this.missCounts(childId);
    const seen = new Set();
    const groups = (await this.storedSets(childId))
      .filter((s) => !s.deletedAt && (!setIds || setIds.includes(s.id)))
      .map((s) => ({
        words: s.words
          .filter((w) => {
            const k = w.en.toLowerCase();
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          })
          .map((w) => ({ setId: s.id, ...w, missed: misses.get(w.en.toLowerCase())?.n || 0 })),
      }))
      .filter((g) => g.words.length);
    if (!groups.length) return json(400, { error: "no_words", message: "고른 세트에 단어가 없어요. 세트를 먼저 보내거나 다른 세트를 골라 주세요." });
    const words = pickExamWords(groups, count, pick, misses);
    const { date } = kstNow();
    const exam = {
      id: crypto.randomUUID(),
      name: `종합 시험 ${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`,
      pick,
      setCount: groups.length,
      missedWords: words.filter((w) => w.missed > 0).length,
      createdAt: new Date().toISOString(),
      words,
    };
    await this.storage.put(this.examKey(childId), exam);
    this.later("push_exam_failed", () => this.pushToChild(childId, "exam", PUSH_TEXT.exam(exam)));
    return json(200, { ok: true, exam });
  }
  async removeExam(childId) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    await this.storage.delete(this.examKey(childId));
    return json(200, { ok: true });
  }
  // 이 아이의 기록 전체(아이당 5,000개까지)에서 틀린 단어(영어, 소문자) → {n: 틀린 횟수(중단 기록 포함), last: 마지막으로 틀린 시각}
  async missCounts(childId) {
    const out = new Map();
    for (const r of (await this.storage.list({ prefix: this.recordPrefix(childId) })).values())
      for (const m of Array.isArray(r?.missed) ? r.missed : []) {
        const k = String(m?.en || "").toLowerCase();
        if (!k) continue;
        const cur = out.get(k) || { n: 0, last: "" };
        cur.n++;
        if (String(r.completedAt) > cur.last) cur.last = String(r.completedAt);
        out.set(k, cur);
      }
    return out;
  }
  // ---- 오늘의 단어 ----
  async savePlan(childId, body) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 목록을 새로고침해 주세요." });
    const parsed = parsePlan(body, c.plan);
    if (parsed.error) return json(400, { error: "bad_request", message: parsed.error });
    const next = { ...c, plan: parsed.plan, updatedAt: new Date().toISOString() };
    await this.storage.put("child:" + childId, next);
    return json(200, { ok: true, child: this.childView(next), points: await this.pointsOf(next) });
  }
  async getDaily(childId, dateParam) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다." });
    const date = DATE_PATTERN.test(dateParam || "") ? dateParam : kstNow().date;
    const d = await this.storage.get(this.dailyKey(childId, date));
    if (d) return json(200, d);
    if (!this.planOf(c).enabled) return json(409, { error: "plan_disabled", message: "보호자가 아직 오늘의 단어를 켜지 않았어요." });
    return json(404, { error: "no_daily", message: "오늘의 단어가 아직 없어요." });
  }
  // origin: "child"(아이 기기가 앱을 열어 스스로 만듦 → 알림 없음) | "parent"(보호자의 ‘지금 만들기’ → 아이 기기에 📬 알림)
  // remake(보호자의 ‘오늘 것 다시 만들기’, 2026-12-15): 오늘 것이 있어도 새로 만들어 바꾼다(날짜는 언제나 오늘, 완료 표시는 지워지고 기록은 남는다).
  // 새로 만들다 실패하면 있던 것이 그대로 남는다. 바꾼 것에는 remadeAt 이 붙는다(아이 기기는 단어가 달라진 것을 보고 새것으로 바꾼다).
  async generateDaily(childId, dateParam, origin = "child", remake = false) {
    const c = await this.storage.get("child:" + childId);
    if (!c) return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다." });
    const date = !remake && DATE_PATTERN.test(dateParam || "") ? dateParam : kstNow().date;
    const existing = await this.storage.get(this.dailyKey(childId, date));
    if (existing && !remake) return json(200, existing);
    const plan = this.planOf(c);
    if (!plan.enabled) return json(409, { error: "plan_disabled", message: "보호자가 아직 오늘의 단어를 켜지 않았어요." });
    const outcome = await this.ensureDaily(c, plan, date, origin, Boolean(existing));
    if (outcome.failure) return json(outcome.failure.status, outcome.failure.body);
    return json(200, outcome.daily);
  }
  // 같은 날짜의 생성이 겹치면 한 번만 만든다(알림 여부는 먼저 시작한 쪽의 origin 을 따른다).
  ensureDaily(child, plan, date, origin = "child", remade = false) {
    const key = this.dailyKey(child.id, date);
    if (!this.generating.has(key)) this.generating.set(key, this.buildDaily(child, plan, date, origin, remade).finally(() => this.generating.delete(key)));
    return this.generating.get(key);
  }
  // 크론(매시): 계획이 켜져 있고 시각이 지났는데 그날 것이 없는 아이에게 만들고(📬 도착 알림), 공부 리마인더·저녁 요약 알림을 보낸다.
  async cron({ date, hour }) {
    if (!DATE_PATTERN.test(date || "") || !Number.isInteger(hour)) return json(400, { error: "bad_request", message: "date, hour가 필요합니다." });
    const generated = [], failed = [];
    const children = [...(await this.storage.list({ prefix: "child:" })).values()];
    for (const c of children) {
      const plan = this.planOf(c);
      if (!plan.enabled || plan.hour > hour) continue;
      if (await this.storage.get(this.dailyKey(c.id, date))) continue;
      const outcome = await this.ensureDaily(c, plan, date, "cron");
      (outcome.failure ? failed : generated).push(c.id);
      if (outcome.failure) console.error("daily_generate_failed", c.id, outcome.failure.status, outcome.failure.body?.message || "");
    }
    let pushed = { reminder: 0, summary: 0 };
    if (this.pushReady()) {
      try {
        pushed = await this.cronPush(children, date, hour);
      } catch (e) {
        console.error("push_cron_failed", e?.name || "", e?.message || "");
      }
    }
    return json(200, { date, hour, generated, failed, pushed });
  }
  // ---- 알림(Web Push) ----
  pushPrefix(role, childId) {
    return role === "parent" ? "push:parent:" : "push:child:" + childId + ":";
  }
  pushKey(role, childId, deviceId) {
    return this.pushPrefix(role, childId) + deviceId;
  }
  pushReady() {
    return !vapidProblem(this.env);
  }
  // 구독 저장(같은 기기는 덮어씀). 같은 브라우저(endpoint)가 다른 기기 id 로 남아 있으면 지우고(알림이 두 번 오지 않게),
  // 상한(아이 기기 MAX_DEVICES·보호자 MAX_PARENT_PUSH)을 넘으면 가장 오래 소식이 없는 구독부터 지운다.
  async pushSubscribe({ role, childId, device, subscription, kinds, summaryHour }) {
    if (role === "child" && !(await this.storage.get("child:" + childId)))
      return json(404, { error: "unknown_child", message: "그 아이의 기록이 없습니다. 보호자 폰에서 아이를 다시 만들어 주세요." });
    const now = new Date().toISOString();
    const key = this.pushKey(role, childId, device.id);
    const listed = [...(await this.storage.list({ prefix: this.pushPrefix(role, childId) }))];
    const current = listed.find(([k]) => k === key)?.[1];
    const duplicates = listed.filter(([k, s]) => k !== key && s.endpoint === subscription.endpoint).map(([k]) => k);
    const others = listed.filter(([k]) => k !== key && !duplicates.includes(k));
    const max = role === "parent" ? MAX_PARENT_PUSH : MAX_DEVICES;
    const seen = (s) => String(s.lastOkAt || s.updatedAt || s.createdAt || "");
    const stale = others.sort(([, a], [, b]) => seen(a).localeCompare(seen(b))).slice(0, Math.max(0, others.length + 1 - max)).map(([k]) => k);
    if (duplicates.length || stale.length) await this.deleteMany([...duplicates, ...stale]);
    await this.storage.put(key, {
      endpoint: subscription.endpoint,
      keys: subscription.keys,
      label: device.label,
      createdAt: current?.createdAt || now,
      updatedAt: now,
      lastOkAt: current?.endpoint === subscription.endpoint ? current.lastOkAt || null : null,
      failures: 0,
      ...(role === "parent" ? { kinds, summaryHour } : {}),
    });
    return json(200, { ok: true });
  }
  async pushUnsubscribe({ role, childId, device }) {
    await this.storage.delete(this.pushKey(role, childId, device.id));
    return json(200, { ok: true });
  }
  async pushTest({ role, childId, device }) {
    const key = this.pushKey(role, childId, device.id);
    const sub = await this.storage.get(key);
    if (!sub) return json(404, { error: "no_subscription", message: "서버에 이 기기의 알림 등록이 없어요. 알림을 껐다가 다시 켜 주세요." });
    const result = await this.deliver(key, sub, PUSH_TEXT.test(role), { kind: "test", topic: "test" });
    if (!result.ok)
      return json(502, {
        error: "push_failed",
        status: result.status,
        message: result.gone ? "알림 주소가 만료됐어요. 알림을 껐다가 다시 켜 주세요." : `알림을 보내지 못했어요(푸시 서비스 응답 ${result.status || "없음"}). 잠시 뒤 다시 해 보세요.`,
      });
    return json(200, { ok: true, status: result.status });
  }
  // 구독 하나에 보내고 결과를 반영: 성공 → lastOkAt·failures 0, 404·410(만료) → 지움, 그 밖 → failures+1(PUSH_MAX_FAILURES 번 연달아면 지움).
  // 보내는 사이 기기가 다시 구독했으면(endpoint 가 바뀜) 새 구독은 건드리지 않는다.
  async deliver(key, sub, message, options) {
    const result = await sendPush(this.env, sub, message, options);
    const cur = await this.storage.get(key);
    if (!cur || cur.endpoint !== sub.endpoint) return result;
    if (result.gone) await this.storage.delete(key);
    else if (result.ok) await this.storage.put(key, { ...cur, lastOkAt: new Date().toISOString(), failures: 0 });
    else if ((cur.failures || 0) + 1 >= PUSH_MAX_FAILURES) await this.storage.delete(key);
    else await this.storage.put(key, { ...cur, failures: (cur.failures || 0) + 1 });
    return result;
  }
  // 아이의 모든 기기(구독)에 한꺼번에 보낸다(기기마다 10초 제한이 차례로 쌓이지 않게) → 보낸 구독 수.
  async pushToChild(childId, kind, message) {
    if (!this.pushReady()) return 0;
    const subs = await this.storage.list({ prefix: this.pushPrefix("child", childId) });
    await Promise.allSettled([...subs].map(([key, sub]) => this.deliver(key, sub, message, { kind, topic: kind })));
    return subs.size;
  }
  // 시험 마침(보호자 폰): 이번 /sync 로 처음 들어온 기록 중 방금(6시간 안) 끝낸 완료 기록의 가장 최근 1건.
  // 한 번에 FINISH_MAX_BATCH 개보다 많이 오면 밀린 기록을 올리는 것(재연결·오프라인 뒤)으로 보고 알리지 않는다. 같은 아이 것은 Topic 으로 합쳐진다.
  async notifyFinish(child, fresh, total) {
    if (!this.pushReady() || total > FINISH_MAX_BATCH) return;
    const now = Date.now();
    const latest = fresh
      .filter((r) => !r.partial && now - Date.parse(r.completedAt) <= FINISH_MAX_AGE_MS && Date.parse(r.completedAt) - now <= FINISH_MAX_SKEW_MS)
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt))[0];
    if (!latest) return;
    const message = PUSH_TEXT.finish(child.id, child.name || "아이", latest);
    const parents = [...(await this.storage.list({ prefix: this.pushPrefix("parent") }))].filter(([, sub]) => sub.kinds?.finish !== false);
    await Promise.allSettled(parents.map(([key, sub]) => this.deliver(key, sub, message, { kind: "finish", topic: pushTopic("finish", child.id) }))); // 보호자 기기 여러 대에 한꺼번에
  }
  // 크론의 알림: 공부 리마인더(아이 기기)·저녁 요약(보호자 폰)을 하루 1번씩, 그리고 3일 지난 ‘보냄’ 표시 정리. 시각·날짜는 한국 시각.
  async cronPush(children, date, hour) {
    const pushed = { reminder: 0, summary: 0 };
    const dayStart = Date.parse(date + "T00:00:00+09:00");
    // 그날(한국 날짜) 끝낸(중단 아닌) 기록
    const doneOn = async (childId) => {
      const prefix = this.recordPrefix(childId);
      const listed = await this.storage.list({ prefix, start: prefix + new Date(dayStart).toISOString(), end: prefix + new Date(dayStart + 86400000).toISOString() });
      return [...listed.values()].filter((r) => !r.partial);
    };
    const mark = async (key) => {
      if (await this.storage.get(key)) return false;
      await this.storage.put(key, { at: new Date().toISOString() });
      return true;
    };
    // ✏️ 공부 리마인더: 보호자가 정한 시각(remindHour)에 그날 끝낸 시험이 없으면 아이의 모든 기기에 한 번
    for (const c of children) {
      if (this.planOf(c).remindHour !== hour) continue;
      if (!(await this.storage.list({ prefix: this.pushPrefix("child", c.id), limit: 1 })).size) continue;
      if ((await doneOn(c.id)).length) continue;
      if (!(await mark(`sent:${c.id}:${date}:reminder`))) continue;
      pushed.reminder += await this.pushToChild(c.id, "reminder", PUSH_TEXT.reminder());
    }
    // 🌙 저녁 요약: 보호자 기기마다 정한 시각(summaryHour)에 아이별 오늘 한 줄(기기도 기록도 없는 아이는 뺀다). 보낼 아이가 없으면 보내지 않는다.
    const parents = [...(await this.storage.list({ prefix: this.pushPrefix("parent") }))].filter(([, s]) => s.kinds?.summary !== false && (s.summaryHour ?? SUMMARY_HOUR_DEFAULT) === hour);
    if (parents.length) {
      const lines = [];
      for (const c of [...children].sort((a, b) => String(a.name).localeCompare(String(b.name), "ko"))) {
        const done = await doneOn(c.id);
        if (!done.length && !Object.keys(c.devices || {}).length) continue;
        const avg = done.length ? Math.round(done.reduce((s, r) => s + (r.correct / r.total) * 100, 0) / done.length) : 0;
        const daily = done.length ? await this.storage.get(this.dailyKey(c.id, date)) : null;
        // 문구는 영어(사용자 요청 2026-10-20), 아이 이름만 한글 그대로
        lines.push(
          done.length
            ? `${c.name} ✅ ${done.length} ${done.length === 1 ? "test" : "tests"} · avg ${avg}` + (daily?.completed ? " · Daily Words ✓" : "")
            : `${c.name} ⏳ Today's practice still awaits`,
        );
      }
      if (lines.length)
        for (const [key, sub] of parents) {
          if (!(await mark(`sent:${key.slice(this.pushPrefix("parent").length)}:${date}:summary`))) continue;
          await this.deliver(key, sub, PUSH_TEXT.summary(lines), { kind: "summary", topic: "summary" });
          pushed.summary++;
        }
    }
    // 3일 지난 ‘보냄’ 표시(sent:<scope>:<날짜>:<종류>)를 지운다
    const cutoff = new Date(Date.parse(date + "T00:00:00Z") - PUSH_SENT_KEEP_DAYS * 86400000).toISOString().slice(0, 10);
    const old = [...(await this.storage.list({ prefix: "sent:" })).keys()].filter((k) => (k.split(":")[2] || "") < cutoff);
    if (old.length) await this.deleteMany(old);
    return pushed;
  }
  // 복습(다시 낼 때가 된 단어) + 찾아본 단어 + 새 단어(Claude 제안에서 앵커·최근 60일 안에 낸 단어·규칙 위반을 걸러 채움).
  // 구성(2026-12-20): 복습과 찾아본 단어는 각각 하루 단어 수의 4분의 1까지. 복습은 단어별 상태(wordStates)로 고른다 — 틀리면 다음 날, 맞히면 3일·7일 뒤, 세 번 연속 맞히면 졸업.
  // 찾아본 단어(lookup 세트)는 아직 내지 않은 것을 최근 것부터 그대로 내고(kind "lookup"), AI 에게 알려 새 단어의 절반쯤을 그와 비슷한 범주의 단어로 받는다(단어의 from).
  // 하루 단어 수를 채우는 것이 먼저다(2026-12-15): AI 에게 서버가 거르는 단어를 모두 알려 주고(예전에는 최근 200개만 알려 줘 제안이 대부분 버려졌다),
  // 60일이 지난 단어는 새 단어로 다시 나올 수 있으며, 그래도 모자라면 복습으로 채운다 — 최근 60일 틀린 단어 먼저, 그다음 가장 오래전에 낸 단어(뜻은 그날의 오늘의 단어에서).
  // 다시 요청(2·3회차)하다 실패(시간 초과·거부 등)하면, 앞 회차에서 얻은 새 단어가 있으면 그것과 복습으로 만든다.
  // 새 단어를 하나도 얻지 못한 채 실패하면 저장하지 않는다(아이 기기는 다음에 다시 열 때, 크론은 다음 시간에 다시 만든다).
  // origin 이 크론·보호자면 만든 뒤 아이 기기에 📬 도착 알림을 보낸다(아이 기기가 스스로 만든 때는 이미 앱을 보고 있으니 보내지 않는다. 알림은 응답 뒤에).
  async buildDaily(child, plan, date, origin = "child", remade = false) {
    const childId = child.id;
    const prefix = this.recordPrefix(childId);
    const dayStart = Date.parse(date + "T00:00:00+09:00");
    const fillSince = new Date(dayStart - DAILY_FILL_DAYS * 86400000).toISOString();
    const records = [...(await this.storage.list({ prefix, start: prefix + fillSince })).values()]; // 오래된 것부터
    const served = (await this.storage.get("served:" + childId)) || { words: {} };
    const daysBefore = (n) => new Date(Date.parse(date + "T00:00:00Z") - n * 86400000).toISOString().slice(0, 10);
    const reuseFrom = daysBefore(DAILY_REUSE_DAYS);
    const recentServed = Object.entries(served.words)
      .filter(([, d]) => d >= reuseFrom)
      .sort((a, b) => b[1].localeCompare(a[1]));
    const servedSet = new Set(recentServed.map(([w]) => w));
    // 단어별 학습 상태(최근 60일): 틀린 횟수·연속으로 맞힌 횟수·마지막으로 푼 날
    const states = await this.wordStates(childId, records, reuseFrom);
    // 아이가 찾아본 단어(최근에 찾은 것부터). 오늘의 단어로 이미 낸 단어는 한 번 맞혀도 복습 간격을 따라 다시 확인한다
    const lookups = await this.lookupWords(childId);
    const lookedSet = new Set(lookups.map((w) => w.en.toLowerCase()));
    for (const w of lookups) {
      const k = w.en.toLowerCase();
      const st = states.get(k);
      if (st) Object.assign(st, { looked: true, ko: st.ko || w.ko, ipa: w.ipa, aliases: w.aliases });
      else if (servedSet.has(k) && served.words[k] < date) states.set(k, { ...w, misses: 0, streak: 0, day: served.words[k], looked: true }); // 냈지만 아직 안 푼 단어
    }
    // 복습: 다시 낼 때가 된 단어(방금 틀린 단어 먼저, 그다음 최근에 푼 것부터)
    const share = dailyShare(plan.dailyCount);
    const gapDays = (s) => Math.round((Date.parse(date + "T00:00:00Z") - Date.parse(s.day + "T00:00:00Z")) / 86400000);
    const candidates = [...states.entries()]
      .map(([key, s]) => ({ key, ...s }))
      .filter((s) => (s.misses > 0 || s.looked) && s.streak <= DAILY_REVIEW_GAPS.length && WORD_PATTERN.test(s.en));
    const isDue = (s) => s.streak === 0 || gapDays(s) >= DAILY_REVIEW_GAPS[s.streak - 1];
    const order = (a, b) => a.streak - b.streak || String(b.at || b.day).localeCompare(String(a.at || a.day));
    const due = candidates.filter(isDue).sort(order);
    const review = due.slice(0, share); // 오늘 복습으로 내는 단어
    // 새 단어가 모자랄 때 채울 단어: 남은 복습 대상, 그다음 아직 때가 안 된 단어(덜 맞힌 것부터)
    const spare = [...due.slice(share), ...candidates.filter((s) => !isDue(s)).sort(order)].slice(0, DAILY_COUNT_MAX);
    const seen = new Set([...review, ...spare].map((s) => s.key));
    // 찾아본 단어 그대로: 아직 오늘의 단어로 내지 않은 것을 최근에 찾은 것부터(뜻·발음은 세트 것 그대로)
    const unserved = lookups.filter((w) => !servedSet.has(w.en.toLowerCase()) && !states.has(w.en.toLowerCase()));
    const picks = unserved.slice(0, Math.max(0, Math.min(share, plan.dailyCount - review.length - 1)));
    // 비슷한 단어의 기준: 아직 내지 않은 찾아본 단어 + 최근 14일 안에 낸 찾아본 단어
    const hintFrom = daysBefore(DAILY_HINT_DAYS);
    const hints = [...unserved, ...lookups.filter((w) => (served.words[w.en.toLowerCase()] || "") >= hintFrom)].slice(0, DAILY_HINT_MAX).map((w) => w.en);
    const hintOf = new Map(hints.map((w) => [w.toLowerCase(), w]));
    const relatedTo = new Map(); // 새 단어(소문자) → 그 단어가 나온 찾아본 단어
    const anchor = (await this.levelAnchor(child)).words;
    const anchorSet = new Set(anchor.map((w) => w.toLowerCase()));
    const avoid = recentServed.slice(0, DAILY_EXCLUDE_MAX).map(([w]) => w);
    const need = Math.max(1, plan.dailyCount - review.length - picks.length);
    const model = pickDailyModel(this.env);
    const fresh = [];
    const defined = new Map();
    const notes = [];
    const stats = { attempts: 0, proposed: 0, used: 0, anchor: 0, invalid: 0 };
    for (let attempt = 0; attempt < DAILY_ATTEMPTS && fresh.length < need; attempt++) {
      stats.attempts++;
      // 다시 요청할 때는 모자라면 채울 틀린 단어의 뜻·발음도 함께 받아 둔다
      const toDefine = attempt ? [...review, ...spare.slice(0, need - fresh.length)] : review;
      const outcome = await callAnthropic(this.env, model, {
        model,
        max_tokens: 8192,
        system: DAILY_SYSTEM,
        output_config: { effort: "medium", format: { type: "json_schema", schema: DAILY_SCHEMA } },
        messages: [{ role: "user", content: dailyUserMessage(plan.level, anchor, [...avoid, ...fresh.map((w) => w.en)], toDefine, (need - fresh.length) * 2, hints) }],
      });
      const parsed = outcome.failure
        ? null
        : parseJsonMessage(outcome.message, {
            refused: "AI가 오늘의 단어 만들기를 거부했어요. 수준 문구를 확인해 주세요.",
            truncated: "AI 응답이 잘렸어요. 하루 단어 수를 줄여 보세요.",
          });
      if (!parsed?.data) {
        const failure = outcome.failure || { status: parsed.status, body: parsed.body };
        if (!fresh.length) return { failure };
        console.error("daily_partial", childId, attempt + 1, failure.status, fresh.length + "/" + need); // 앞 회차의 새 단어와 복습으로 만든다
        break;
      }
      for (const w of Array.isArray(parsed.data?.words) ? parsed.data.words : []) {
        const from = hintOf.get(clean(w?.related).toLowerCase());
        if (from) relatedTo.set(clean(w?.english).toLowerCase(), from);
      }
      for (const w of sanitizeWords(parsed.data)) {
        const k = w.en.toLowerCase();
        if (seen.has(k)) {
          if (!defined.has(k)) defined.set(k, w);
          continue;
        }
        stats.proposed++;
        if (!WORD_PATTERN.test(w.en)) stats.invalid++;
        else if (servedSet.has(k) || lookedSet.has(k) || states.has(k)) stats.used++; // 최근에 냈거나, 찾아본 단어거나, 최근에 푼 단어
        else if (anchorSet.has(k)) stats.anchor++;
        else if (fresh.length < need && !fresh.some((f) => f.en.toLowerCase() === k)) fresh.push(w);
      }
      const note = clean(parsed.data?.note);
      if (note) notes.push(note);
    }
    // 새 단어가 모자라면 복습으로 채운다: 틀린 단어 먼저, 그다음 가장 오래전에 낸 단어
    const fill = [];
    for (const s of spare) {
      if (fresh.length + fill.length >= need) break;
      const d = defined.get(s.en.toLowerCase());
      if (d?.ko || s.ko) fill.push({ en: s.en, ko: d?.ko || s.ko, ipa: d?.ipa || s.ipa || "", aliases: d?.aliases || s.aliases || [] });
    }
    const taken = new Set([...seen, ...anchorSet, ...lookedSet, ...fresh.map((w) => w.en.toLowerCase())]);
    // 가장 오래전에 낸 단어로 채울 때, 마지막에 맞힌 단어는 뒤로 미룬다(맞힌 단어는 덜 나오게)
    const known = new Set([...states].filter(([, s]) => s.streak > 0).map(([k]) => k));
    const old = fresh.length + fill.length < need ? await this.servedWords(childId, served, need - fresh.length - fill.length, taken, date, known) : [];
    fill.push(...old);
    if (!fresh.length && !review.length && !fill.length && !picks.length)
      return { failure: { status: 422, body: { error: "empty", message: "오늘의 단어를 만들지 못했어요. 잠시 후 다시 시도해 주세요." + (notes.length ? " " + notes.join(" ") : "") } } };
    const words = [
      ...review.map((r) => {
        const d = defined.get(r.en.toLowerCase());
        return { en: r.en, ko: d?.ko || r.ko, ipa: d?.ipa || r.ipa || "", aliases: d?.aliases || r.aliases || [], kind: "review" };
      }),
      ...picks.map((w) => ({ ...w, kind: "lookup" })),
      ...fill.map((w) => ({ ...w, kind: "review" })),
      // from: 이 새 단어가 어느 찾아본 단어와 비슷해서 나왔는지(없으면 항목 없음)
      ...fresh.map((w) => ({ en: w.en, ko: w.ko, ipa: w.ipa, aliases: w.aliases, kind: "new", ...(relatedTo.has(w.en.toLowerCase()) ? { from: relatedTo.get(w.en.toLowerCase()) } : {}) })),
    ].map((w, i) => ({ id: i + 1, ...w }));
    const daily = { childId, date, level: plan.level, model, createdAt: new Date().toISOString(), words, note: notes.join(" ") };
    if (remade) daily.remadeAt = daily.createdAt; // 있던 것을 바꿨다(그 전에 끝낸 기록은 이것의 완료로 치지 않는다 — markDaily)
    // 다시 낸 옛 단어도 오늘 날짜로 바꿔 둔다(내일 같은 단어로 또 채우지 않게)
    for (const w of [...fresh, ...old, ...picks]) served.words[w.en.toLowerCase()] = date;
    const entries = Object.entries(served.words);
    if (entries.length > DAILY_SERVED_MAX) served.words = Object.fromEntries(entries.sort((a, b) => b[1].localeCompare(a[1])).slice(0, DAILY_SERVED_MAX));
    await this.storage.put({ [this.dailyKey(childId, date)]: daily, ["served:" + childId]: served });
    // 단어는 남기지 않고 수만: 제안 수와 버려진 이유별 수(최근에 냄·교재 단어·형식), 새 단어·채운 복습 수
    console.log("daily_built", childId, date, JSON.stringify({ count: words.length, plan: plan.dailyCount, new: fresh.length, review: review.length, lookup: picks.length, related: relatedTo.size, fill: fill.length, avoid: avoid.length, ...stats }));
    if (origin === "cron" || origin === "parent") this.later("push_daily_failed", () => this.pushToChild(childId, "daily", PUSH_TEXT.daily(words)));
    return { daily };
  }
  // 단어별 학습 상태(소문자 영어 → {en, ko, misses, streak, day, at}). 기록(오래된 것부터)의 틀린 단어는 misses+1·streak 0,
  // 끝까지 푼 오늘의 단어 기록은 그날 낸 단어 중 틀리지 않은 것을 맞힌 것으로 보고 streak+1(세트 시험 기록에는 맞힌 단어 목록이 없다).
  // day 는 마지막으로 푼 한국 날짜, at 은 그 시각.
  async wordStates(childId, records, fromDate) {
    const dailies = new Map();
    const prefix = this.dailyKey(childId, "");
    for (const d of (await this.storage.list({ prefix, start: prefix + fromDate })).values()) if (d?.date && Array.isArray(d.words)) dailies.set(d.date, d.words);
    const states = new Map();
    for (const r of records) {
      const at = String(r.completedAt || "");
      const day = kstNow(Date.parse(at) || 0).date;
      const missed = new Set();
      for (const m of r.missed || []) {
        const k = String(m?.en || "").toLowerCase();
        if (!k) continue;
        missed.add(k);
        const st = states.get(k) || { en: m.en, ko: "", misses: 0 };
        states.set(k, { ...st, ko: m.ko || st.ko, misses: st.misses + 1, streak: 0, day, at });
      }
      if (r.partial || !r.daily || !dailies.has(r.daily)) continue;
      for (const w of dailies.get(r.daily)) {
        const k = String(w?.en || "").toLowerCase();
        if (!k || missed.has(k)) continue;
        const st = states.get(k) || { en: w.en, ko: w.ko || "", misses: 0, streak: 0 };
        states.set(k, { ...st, streak: st.streak + 1, day, at });
      }
    }
    return states;
  }
  // 아이가 찾아본 단어(‘찾아본 단어’ 세트, 최근에 찾은 것부터). 뜻이 있고 형식이 맞는 단어만.
  async lookupWords(childId) {
    const set = await this.storage.get(this.setPrefix(childId) + DAILY_LOOKUP_SET);
    if (!set || set.deletedAt || !Array.isArray(set.words)) return [];
    const out = [];
    const has = new Set();
    for (const w of [...set.words].reverse()) {
      const en = clean(w?.en), ko = clean(w?.ko);
      if (!ko || !WORD_PATTERN.test(en) || has.has(en.toLowerCase())) continue;
      has.add(en.toLowerCase());
      out.push({ en, ko, ipa: clean(w?.ipa), aliases: Array.isArray(w?.aliases) ? w.aliases.map(clean).filter(Boolean).slice(0, 12) : [] });
    }
    return out;
  }
  // 수준 기준 { source, sets: [세트 이름], words(최대 60개) }. 서버에 아이의 세트가 있으면 최근에 고친 교재 세트 3개에서 고르게 뽑는다(찾아본 단어·복습·오늘의 단어 세트 제외).
  // 예전에는 아이 기기가 보낸 ‘가장 최근에 고친 세트 하나’(child.anchor)만 써서, 단어를 찾아볼 때마다 갱신되는 ‘찾아본 단어’가 기준이 되거나 한 세트의 주제에 몰렸다.
  // 서버에 쓸 세트가 없으면(세트 동기화 전 앱 등) 전처럼 child.anchor 를 쓴다.
  async levelAnchor(child) {
    const sets = (await this.storedSets(child.id))
      .filter((s) => !s.deletedAt && s.id !== ANCHOR_SKIP_ID && !ANCHOR_SKIP_NAME.test(String(s.name || "")) && Array.isArray(s.words) && s.words.length)
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
      .slice(0, ANCHOR_SETS)
      .map((s) => ({ name: clean(s.name).slice(0, 120), words: [...new Set(s.words.map((w) => clean(w?.en)).filter((w) => WORD_PATTERN.test(w)))] }))
      .filter((s) => s.words.length);
    const out = [];
    const has = new Set();
    // 세트마다 돌아가며 하나씩(세트 안에서는 고르게 건너뛰며) 60개까지
    const share = Math.ceil(MAX_ANCHOR_WORDS / Math.max(1, sets.length));
    for (const { words } of sets) {
      const step = Math.max(1, words.length / share);
      for (let i = 0; i < words.length && Math.floor(i * step) < words.length; i++) {
        const w = words[Math.floor(i * step)];
        if (out.length >= MAX_ANCHOR_WORDS) break;
        if (has.has(w.toLowerCase())) continue;
        has.add(w.toLowerCase());
        out.push(w);
      }
    }
    if (out.length) return { source: "sets", sets: sets.map((s) => s.name), words: out };
    const words = Array.isArray(child.anchor?.words) ? child.anchor.words : [];
    return words.length ? { source: "device", sets: [clean(child.anchor.setName)], words } : { source: "none", sets: [], words: [] };
  }
  // 가장 오래전에 낸 단어부터 limit 개를 뜻·발음과 함께 돌려준다(그 단어를 냈던 날의 오늘의 단어에서 찾는다. 못 찾은 단어는 건너뜀).
  async servedWords(childId, served, limit, taken, today, known = new Set()) {
    const out = [];
    const docs = new Map();
    const oldest = Object.entries(served.words)
      .filter(([w, d]) => !taken.has(w) && d !== today)
      .sort((a, b) => known.has(a[0]) - known.has(b[0]) || a[1].localeCompare(b[1]));
    for (const [word, day] of oldest) {
      if (out.length >= limit) break;
      if (!docs.has(day)) {
        if (docs.size >= DAILY_FILL_SCAN) break;
        docs.set(day, DATE_PATTERN.test(day) ? await this.storage.get(this.dailyKey(childId, day)) : null);
      }
      const found = (docs.get(day)?.words || []).find((w) => String(w.en).toLowerCase() === word);
      if (found?.ko) out.push({ en: found.en, ko: found.ko, ipa: found.ipa || "", aliases: Array.isArray(found.aliases) ? found.aliases : [] });
    }
    return out;
  }
}

// 오늘의 단어 계획(보호자가 아이들 탭에서 저장). 빠진 항목은 기존 값(없으면 기본값)을 유지한다.
function parsePlan(body, current) {
  const plan = { ...DAILY_DEFAULTS, ...(current || {}) };
  if (body?.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return { error: "enabled는 true 또는 false여야 합니다." };
    plan.enabled = body.enabled;
  }
  if (body?.level !== undefined) {
    const level = clean(body.level);
    if (!level || level.length > 40) return { error: "수준은 1~40자로 적어 주세요." };
    plan.level = level;
  }
  if (body?.dailyCount !== undefined) {
    if (!Number.isInteger(body.dailyCount) || body.dailyCount < DAILY_COUNT_MIN || body.dailyCount > DAILY_COUNT_MAX)
      return { error: `하루 단어 수는 ${DAILY_COUNT_MIN}~${DAILY_COUNT_MAX}개여야 합니다.` };
    plan.dailyCount = body.dailyCount;
  }
  if (body?.hour !== undefined) {
    if (!Number.isInteger(body.hour) || body.hour < 0 || body.hour > 23) return { error: "만드는 시각은 0~23시여야 합니다." };
    plan.hour = body.hour;
  }
  if (body?.timeLimitSec !== undefined) {
    const s = body.timeLimitSec;
    if (!Number.isInteger(s) || s < 0 || (s > 0 && s < TIME_LIMIT_MIN) || s > TIME_LIMIT_MAX)
      return { error: `문제당 제한 시간은 0(없음) 또는 ${TIME_LIMIT_MIN}~${TIME_LIMIT_MAX}초여야 합니다.` };
    plan.timeLimitSec = s;
  }
  if (body?.setsLocked !== undefined) {
    // 아이 기기에서 세트 고치기 잠금(UI 잠금: 아이 기기는 GET /settings 로 받아 새 세트·수정·삭제·가져오기를 숨긴다. /sets 업로드는 막지 않는다 — 찾아본 단어·AI가 인정한 답은 계속 올라와야 한다)
    if (typeof body.setsLocked !== "boolean") return { error: "세트 수정 잠금(setsLocked)은 true 또는 false여야 합니다." };
    plan.setsLocked = body.setsLocked;
  }
  if (body?.remindHour !== undefined) {
    // 공부 알림 시각(한국 시각): 그 시각까지 오늘 끝낸 시험이 없으면 아이 기기에 알림 한 번. null 이면 보내지 않는다.
    const h = body.remindHour;
    if (h !== null && (!Number.isInteger(h) || h < 0 || h > 23)) return { error: "공부 알림 시각(remindHour)은 없음(null) 또는 0~23시여야 합니다." };
    plan.remindHour = h;
  }
  if (body?.pointsEnabled !== undefined) {
    // 포인트 사용: 켜는 순간부터 끝낸 시험만 적립한다(켜기 전 기록은 대상이 아니다). 끄면 적립만 멈추고 잔액·내역은 남는다.
    if (typeof body.pointsEnabled !== "boolean") return { error: "포인트 사용(pointsEnabled)은 true 또는 false여야 합니다." };
    if (body.pointsEnabled && !plan.pointsEnabled) plan.pointsSince = new Date().toISOString();
    plan.pointsEnabled = body.pointsEnabled;
  }
  if (body?.pointRate !== undefined) {
    if (!POINT_RATES.includes(body.pointRate)) return { error: `교환 비율(pointRate)은 1P당 ${POINT_RATES.join("·")}원 중 하나여야 합니다.` };
    plan.pointRate = body.pointRate;
  }
  plan.updatedAt = new Date().toISOString();
  return { plan };
}

// 보호자가 보내는 종합 시험(POST /family/<childId>/exam): {setIds?: 세트 id 배열(없거나 null = 모든 세트), count: 5~100, pick?: missed(기본)|random|even}
function parseExamRequest(body) {
  let setIds = null;
  if (body?.setIds !== undefined && body.setIds !== null) {
    const raw = body.setIds;
    if (!Array.isArray(raw) || !raw.length || raw.length > MAX_CHILD_SETS || !raw.every((id) => typeof id === "string" && SET_ID_PATTERN.test(id)))
      return { error: `setIds는 세트 id 배열(1~${MAX_CHILD_SETS}개)이어야 합니다.` };
    setIds = [...new Set(raw)];
  }
  const count = body?.count;
  if (!Number.isInteger(count) || count < EXAM_COUNT_MIN || count > EXAM_COUNT_MAX)
    return { error: `문제 수(count)는 ${EXAM_COUNT_MIN}~${EXAM_COUNT_MAX}개여야 합니다.` };
  const pick = body?.pick === undefined ? "missed" : body.pick;
  if (!EXAM_PICKS.includes(pick)) return { error: "뽑는 방법(pick)은 missed·random·even 중 하나여야 합니다." };
  return { setIds, count, pick };
}
// 종합 시험 문제 고르기(순수 함수). groups: 세트별 [{words:[{…, missed}]}](같은 영어 단어는 이미 한 번만), misses: missCounts 결과.
//  missed: 틀린 횟수가 많은 단어부터(같으면 최근에 틀린 것부터) 고르고, 모자라면 나머지에서 무작위로 채운다.
//  even: 세트를 번갈아 가며 하나씩. random: 무작위. 문제 순서는 아이 기기가 풀 때마다 섞는다.
function pickExamWords(groups, count, pick, misses = new Map(), random = Math.random) {
  const shuffled = (list) => {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const all = groups.flatMap((g) => g.words);
  if (pick === "even") {
    const queues = groups.map((g) => shuffled(g.words));
    const out = [];
    for (let i = 0; out.length < count && queues.some((q) => q.length); i++) {
      const q = queues[i % queues.length];
      if (q.length) out.push(q.shift());
    }
    return out;
  }
  if (pick === "missed") {
    const last = (w) => misses.get(w.en.toLowerCase())?.last || "";
    const often = shuffled(all.filter((w) => w.missed > 0)).sort((a, b) => b.missed - a.missed || last(b).localeCompare(last(a)));
    return [...often, ...shuffled(all.filter((w) => !(w.missed > 0)))].slice(0, count);
  }
  return shuffled(all).slice(0, count);
}

// 아이 기기 정보(선택). 형식이 틀리면 무시한다.
const APP_RELEASE_PATTERN = /^\d{8}-\d{1,4}$/;
function parseDevice(d) {
  if (!d || typeof d !== "object" || !CHILD_ID_PATTERN.test(String(d.id || ""))) return null;
  const app = typeof d.app === "string" && APP_RELEASE_PATTERN.test(d.app) ? d.app : ""; // 앱 버전(선택, 형식이 틀리면 버림)
  return { id: d.id, label: clean(d.label).slice(0, MAX_DEVICE_LABEL) || "기기", ...(app ? { app } : {}) };
}
function registerDevice(devices, device, now) {
  const next = { ...(devices || {}) };
  if (!device) return next;
  const app = device.app || next[device.id]?.app; // 옛 앱은 버전을 보내지 않는다: 알던 값을 둔다
  next[device.id] = { label: device.label, joinedAt: next[device.id]?.joinedAt || now, lastSeenAt: now, ...(app ? { app } : {}) };
  const ids = Object.keys(next);
  if (ids.length > MAX_DEVICES)
    for (const id of ids.sort((a, b) => String(next[a].lastSeenAt).localeCompare(String(next[b].lastSeenAt))).slice(0, ids.length - MAX_DEVICES)) delete next[id];
  return next;
}

function isoDate(value) {
  if (value == null || value === "") return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

// 쿼리의 정수 인자: 없으면 fallback, 정수가 아니거나 min~max 밖이면 undefined(→ 400).
function intParam(params, name, min, max, fallback) {
  const raw = params?.get(name);
  if (raw == null || raw === "") return fallback;
  if (!/^\d{1,6}$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= min && n <= max ? n : undefined;
}

// 아이 기기가 보낸 기록 묶음을 검사·정리한다. 하나라도 틀리면 전체를 거절한다(부분 저장 없음).
function parseSync(body) {
  const id = typeof body?.child?.id === "string" ? body.child.id : "";
  const name = clean(body?.child?.name);
  if (!CHILD_ID_PATTERN.test(id)) return { error: "아이 기기 식별자(child.id)가 올바르지 않습니다." };
  if (!name) return { error: "아이 이름이 필요합니다." };
  if (name.length > MAX_CHILD_NAME) return { error: `아이 이름은 ${MAX_CHILD_NAME}자 이하여야 합니다.` };
  const rawRecords = body.records === undefined ? [] : body.records;
  if (!Array.isArray(rawRecords)) return { error: "records는 배열이어야 합니다." };
  if (rawRecords.length > MAX_SYNC_RECORDS) return { error: `기록은 한 번에 ${MAX_SYNC_RECORDS}개까지 보낼 수 있습니다.` };
  const records = [];
  for (const r of rawRecords) {
    const rid = typeof r?.id === "string" ? r.id : "";
    if (!RECORD_ID_PATTERN.test(rid)) return { error: "기록 id가 올바르지 않습니다." };
    const completedAt = isoDate(r.completedAt);
    const startedAt = isoDate(r.startedAt);
    if (!completedAt || startedAt === undefined) return { error: `기록 ${rid}의 시각이 올바르지 않습니다.` };
    if (!Number.isInteger(r.total) || r.total < 1 || r.total > 2000 || !Number.isInteger(r.correct) || r.correct < 0 || r.correct > r.total)
      return { error: `기록 ${rid}의 점수가 올바르지 않습니다.` };
    if (!FAMILY_MODES.includes(r.mode)) return { error: `기록 ${rid}의 시험 방식이 올바르지 않습니다.` };
    const rawMissed = r.missed === undefined ? [] : r.missed;
    if (!Array.isArray(rawMissed) || rawMissed.length > MAX_MISSED_WORDS) return { error: `기록 ${rid}의 틀린 단어 목록이 올바르지 않습니다.` };
    const missed = rawMissed
      .map((m) => ({ en: clean(m?.en).slice(0, 80), ko: clean(m?.ko).slice(0, 200), ...(m?.unknown === true ? { unknown: true } : {}) }))
      .filter((m) => m.en);
    records.push({
      id: rid,
      setName: clean(r.setName).slice(0, 120) || "(이름 없음)",
      mode: r.mode,
      range: clean(r.range).slice(0, 60),
      startedAt,
      completedAt,
      total: r.total,
      correct: r.correct,
      partial: r.partial === true,
      activeMs: Number.isInteger(r.activeMs) && r.activeMs >= 0 ? Math.min(r.activeMs, 7 * 86400000) : null,
      missed,
      ...(typeof r.daily === "string" && DATE_PATTERN.test(r.daily) ? { daily: r.daily } : {}), // 오늘의 단어로 본 시험
      ...(typeof r.exam === "string" && RECORD_ID_PATTERN.test(r.exam) ? { exam: r.exam } : {}), // 보호자가 보낸 종합 시험(시험 id)으로 본 시험
      // 문제 중 화면 이탈(앱이 가려짐·다른 앱) 횟수·시간: 보호자 폰에 ⚠️로 표시
      ...(Number.isInteger(r.awayCount) && r.awayCount > 0
        ? { awayCount: Math.min(r.awayCount, 10000), awayMs: Number.isInteger(r.awayMs) && r.awayMs >= 0 ? Math.min(r.awayMs, 86400000) : 0 }
        : {}),
      ...(Number.isInteger(r.timeouts) && r.timeouts > 0 ? { timeouts: Math.min(r.timeouts, 2000) } : {}), // 제한 시간 초과로 모름 처리된 문제 수
      ...(Number.isInteger(r.aiPass) && r.aiPass > 0 ? { aiPass: Math.min(r.aiPass, 2000) } : {}), // AI 2차 채점이 정답으로 인정한 문제 수
      ...(r.review === true ? { review: true } : {}), // 오답 복습(틀린 단어 다시 풀기) 시험: 포인트의 행동 적립에 쓴다
    });
  }
  let sets;
  if (body.sets !== undefined) {
    if (!Array.isArray(body.sets) || body.sets.length > MAX_SYNC_SETS) return { error: "세트 목록이 올바르지 않습니다." };
    sets = body.sets
      .map((s) => ({ name: clean(s?.name).slice(0, 120), count: Number.isInteger(s?.count) && s.count >= 0 ? Math.min(s.count, 5000) : 0 }))
      .filter((s) => s.name);
  }
  let anchor; // 교재 앵커(수준 기준). words가 비어 있으면 ‘보낼 세트가 없다’는 뜻이라 저장된 앵커를 지운다. 아예 없으면 그대로 둔다.
  if (body.anchor !== undefined) {
    if (!body.anchor || typeof body.anchor !== "object" || !Array.isArray(body.anchor.words)) return { error: "anchor 형식이 올바르지 않습니다." };
    const words = [...new Set(body.anchor.words.map((w) => clean(w)).filter((w) => WORD_PATTERN.test(w)))].slice(0, MAX_ANCHOR_WORDS);
    anchor = { setName: clean(body.anchor.setName).slice(0, 120), words };
  }
  return { child: { id, name }, records, sets, anchor, device: parseDevice(body.device) };
}

// 세트의 단어 하나. 번호·영어·뜻이 없으면 null.
function parseSetWord(w) {
  if (!w || typeof w !== "object") return null;
  const id = Number.isInteger(w.id) ? w.id : typeof w.id === "string" ? clean(w.id).slice(0, 32) : "";
  if (id === "") return null;
  const en = clean(w.en).slice(0, 80);
  const ko = clean(w.ko).slice(0, 200);
  if (!en || !ko) return null;
  const aliases = [...new Set((Array.isArray(w.aliases) ? w.aliases : []).map((a) => clean(a).slice(0, 60)).filter(Boolean))].slice(0, MAX_WORD_ALIASES);
  return { id, en, ko, ipa: clean(w.ipa).slice(0, 80), hangul: clean(w.hangul).slice(0, 80), aliases };
}
// 세트 하나(앱의 저장 형식과 같다). 아이 기기가 올릴 때는 updatedAt이 필수, 보호자가 보낼 때는 서버가 붙인다.
function parseSet(raw, { requireUpdatedAt }) {
  if (!raw || typeof raw !== "object") return { error: "세트 형식이 올바르지 않습니다." };
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!SET_ID_PATTERN.test(id)) return { error: "세트 id가 올바르지 않습니다." };
  const name = clean(raw.name).slice(0, MAX_SET_NAME);
  if (!name) return { error: "세트 이름이 비어 있습니다." };
  if (!Array.isArray(raw.words) || !raw.words.length || raw.words.length > MAX_SET_WORDS)
    return { error: `세트 ‘${name}’의 단어는 1~${MAX_SET_WORDS}개여야 합니다.` };
  const words = [];
  const ids = new Set();
  for (const w of raw.words) {
    const p = parseSetWord(w);
    if (!p) return { error: `세트 ‘${name}’에 번호·영어·뜻이 빈 단어가 있습니다.` };
    if (ids.has(String(p.id))) return { error: `세트 ‘${name}’에 번호가 겹치는 단어가 있습니다.` };
    ids.add(String(p.id));
    words.push(p);
  }
  let updatedAt;
  if (requireUpdatedAt) {
    updatedAt = isoDate(raw.updatedAt);
    if (!updatedAt) return { error: `세트 ‘${name}’의 수정 시각이 올바르지 않습니다.` };
  }
  return { set: { id, name, words, ...(updatedAt ? { updatedAt } : {}) } };
}
// 아이 기기의 세트 동기화 요청(POST /sets/<childId>). 하나라도 틀리면 전체 거절.
function parseSetsSync(body) {
  if (!body || typeof body !== "object") return { error: "JSON 본문이 필요합니다." };
  const rawKnown = body.known === undefined ? [] : body.known;
  const rawSets = body.sets === undefined ? [] : body.sets;
  const rawDeleted = body.deleted === undefined ? [] : body.deleted;
  if (!Array.isArray(rawKnown) || rawKnown.length > MAX_CHILD_SETS * 2) return { error: "known은 세트 목록 배열이어야 합니다." };
  if (!Array.isArray(rawSets) || rawSets.length > MAX_CHILD_SETS) return { error: `세트는 한 번에 ${MAX_CHILD_SETS}개까지 보낼 수 있습니다.` };
  if (!Array.isArray(rawDeleted) || rawDeleted.length > MAX_SET_TOMBSTONES) return { error: "deleted 형식이 올바르지 않습니다." };
  const known = [];
  for (const k of rawKnown) {
    if (!k || !SET_ID_PATTERN.test(String(k.id || ""))) return { error: "known의 세트 id가 올바르지 않습니다." };
    known.push({ id: k.id, updatedAt: isoDate(k.updatedAt) || "" });
  }
  const sets = [];
  for (const raw of rawSets) {
    const p = parseSet(raw, { requireUpdatedAt: true });
    if (p.error) return p;
    sets.push(p.set);
  }
  const deleted = [];
  for (const d of rawDeleted) {
    if (!d || !SET_ID_PATTERN.test(String(d.id || ""))) return { error: "deleted의 세트 id가 올바르지 않습니다." };
    const t = isoDate(d.deletedAt);
    if (!t) return { error: "deleted의 시각이 올바르지 않습니다." };
    deleted.push({ id: d.id, deletedAt: t });
  }
  return { known, sets, deleted, device: parseDevice(body.device) };
}
// 보호자가 보내는 세트(POST /family/<childId>/sets). id가 없으면 새로 만든다.
function parseSetUpload(body) {
  const raw = body?.set;
  if (!raw || typeof raw !== "object") return { error: "set이 필요합니다." };
  const p = parseSet({ ...raw, id: typeof raw.id === "string" && raw.id ? raw.id : crypto.randomUUID() }, { requireUpdatedAt: false });
  if (p.error) return p;
  return { set: p.set };
}

// ---- 알림 (Web Push: VAPID 서명 + RFC 8291 aes128gcm 암호화, 외부 라이브러리 없이 WebCrypto) ----
const utf8 = (s) => new TextEncoder().encode(s);
function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
function b64urlEncode(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// base64url(패딩 있어도 됨) → 바이트. 형식이 틀리면 null.
function b64urlDecode(text) {
  const s = String(text ?? "").trim().replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
// VAPID 키 검사: 공개 키는 비압축 P-256 점(65바이트, 0x04로 시작), 비밀 키는 32바이트. 문제가 없으면 null.
function vapidProblem(env) {
  const pub = b64urlDecode(env.VAPID_PUBLIC_KEY);
  const priv = b64urlDecode(env.VAPID_PRIVATE_KEY);
  if (!String(env.VAPID_PUBLIC_KEY || "").trim() || !String(env.VAPID_PRIVATE_KEY || "").trim()) return "missing";
  if (!pub || pub.length !== 65 || pub[0] !== 4 || !priv || priv.length !== 32) return "bad_format";
  return null;
}
let vapidCache = null; // {publicKey, privateKey, key}: 같은 isolate 안에서 서명 키를 다시 만들지 않는다
async function vapidSigningKey(env) {
  const publicKey = String(env.VAPID_PUBLIC_KEY).trim();
  const privateKey = String(env.VAPID_PRIVATE_KEY).trim().replace(/=+$/, "");
  if (vapidCache?.publicKey === publicKey && vapidCache.privateKey === privateKey) return vapidCache.key;
  const pub = b64urlDecode(publicKey);
  const jwk = { kty: "EC", crv: "P-256", x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33, 65)), d: privateKey, ext: true };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  vapidCache = { publicKey, privateKey, key };
  return key;
}
// VAPID(RFC 8292): ES256 JWT {aud: 푸시 서비스 origin, exp: 12시간 뒤, sub: 연락처 URL}. WebCrypto ECDSA 서명은 JWT 가 쓰는 raw r||s(64바이트)다.
async function vapidAuthorization(endpoint, env, now = Date.now()) {
  const header = b64urlEncode(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64urlEncode(utf8(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: String(env.VAPID_SUBJECT || "").trim() || VAPID_SUBJECT_DEFAULT })));
  const unsigned = header + "." + claims;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await vapidSigningKey(env), utf8(unsigned)));
  return `vapid t=${unsigned}.${b64urlEncode(signature)}, k=${String(env.VAPID_PUBLIC_KEY).trim()}`;
}
async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}
// 본문 암호화(RFC 8291 + RFC 8188 aes128gcm): 임시 ECDH 키 → 기기 키(p256dh)와 공유 비밀 → auth 로 IKM → 무작위 salt 로 CEK·NONCE → AES-128-GCM.
// 본문 = salt(16) | rs 4096(4) | idlen 65(1) | 임시 공개 키(65) | 암호문(평문 + 0x02 구분자 + 태그 16)
async function encryptPushPayload(keys, plaintext) {
  const uaPublic = b64urlDecode(keys.p256dh);
  const authSecret = b64urlDecode(keys.auth);
  const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concatBytes(utf8("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concatBytes(plaintext, new Uint8Array([2]))));
  const head = new Uint8Array(16 + 4 + 1 + asPublic.length);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPublic.length;
  head.set(asPublic, 21);
  return concatBytes(head, sealed);
}
// 푸시 하나 보내기 → {ok, status, gone}. status 0 = 네트워크 오류·시간 초과. 북미 중계(RELAY)는 쓰지 않는다(푸시 서비스는 지역 제한이 없다).
// endpoint·키는 로그에 남기지 않는다(상태 코드와 종류만).
async function sendPush(env, sub, message, { kind, topic }) {
  let status = 0;
  try {
    const body = await encryptPushPayload(sub.keys, utf8(JSON.stringify(message)));
    const headers = {
      authorization: await vapidAuthorization(sub.endpoint, env),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(PUSH_TTL[kind] ?? 86400),
      urgency: "normal",
      ...(topic ? { topic } : {}),
    };
    const response = await fetch(sub.endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
    status = response.status;
  } catch (e) {
    console.error("push_unreachable", kind, e?.name || "");
  }
  const ok = status >= 200 && status < 300;
  const gone = status === 404 || status === 410; // 구독 만료(앱을 지움·권한을 끔·브라우저가 바꿈)
  if (!ok && status) console.error(gone ? "push_expired" : "push_rejected", kind, status, [400, 401, 403].includes(status) ? "(VAPID 키·서명 문제일 수 있음)" : "");
  return { ok, status, gone };
}
// Topic 헤더는 RFC 8030에 따라 base64url 글자 32자 이하: 종류 첫 글자 + 아이 id(하이픈 뺌) 앞 31자.
const pushTopic = (kind, childId) => (childId ? kind[0] + String(childId).replace(/[^A-Za-z0-9]/g, "").slice(0, 31) : kind);
// 알림 문구(앱은 받은 title·body·url 을 그대로 띄운다). 아이 이름·세트 이름·점수·경고 횟수 외에는 넣지 않는다(단어·틀린 단어·사진 없음).
const PUSH_TEXT = {
  daily(words) {
    const review = words.filter((w) => w.kind === "review").length;
    const lookup = words.filter((w) => w.kind === "lookup").length;
    return {
      title: `📬 오늘의 단어 ${words.length}개가 도착했어요`,
      body: (review ? `복습 ${review}개 + ` : "") + (lookup ? `찾아본 단어 ${lookup}개 + ` : "") + `새 단어 ${words.length - review - lookup}개 · 앱을 열어 풀어 보세요`,
      url: "./",
      tag: "daily",
    };
  },
  exam: (e) => ({
    title: "📝 종합 시험이 도착했어요",
    body: `보호자가 보낸 ${e.words.length}문제` + (e.missedWords ? ` · 자주 틀린 단어 ${e.missedWords}개` : "") + " · 앱을 열어 풀어 보세요",
    url: "./",
    tag: "exam",
  }),
  reminder: () => ({ title: "✏️ 오늘 아직 단어 시험을 안 봤어요", body: "짧게라도 한 번 풀어 볼까요?", url: "./", tag: "reminder" }),
  finish(childId, name, r) {
    const pct = Math.round((r.correct / r.total) * 100);
    const warnings = [r.awayCount ? `⚠️ 화면 이탈 ${r.awayCount}회` : "", r.timeouts ? `⏱ 시간 초과 ${r.timeouts}개` : ""].filter(Boolean).join(" · ");
    return {
      title: `🧒 ${name} · ${String(r.setName).slice(0, 40)} ${r.correct}/${r.total} (${pct}점)`,
      body: [MODE_LABELS[r.mode] || r.mode, r.range].filter(Boolean).join(" · ") + (warnings ? " " + warnings : ""),
      url: `./parent.html#/child/${childId}/records`,
      tag: "finish-" + childId,
    };
  },
  summary: (lines) => ({ title: "🌙 Evening Study Report", body: lines.join("\n"), url: "./parent.html#/", tag: "summary" }), // 저녁 요약만 영어(사용자 요청)
  test: (role) => ({ title: "🔔 알림이 잘 와요", body: "매일 영단어 알림 설정이 끝났어요", url: role === "parent" ? "./parent.html#/settings" : "./", tag: "test" }),
};
// 구독 요청(/push/subscribe·unsubscribe·test) 검사. 하나라도 틀리면 거절한다. 코드 역할(보호자 구독은 보호자 코드만)은 family() 가 본다.
function parsePushRequest(action, body) {
  const role = body?.role;
  if (role !== "child" && role !== "parent") return { error: "role은 child 또는 parent여야 합니다." };
  const deviceId = typeof body?.device?.id === "string" ? body.device.id : "";
  if (!CHILD_ID_PATTERN.test(deviceId)) return { error: "기기 id(device.id)가 올바르지 않습니다." };
  const out = { role, device: { id: deviceId, label: clean(body.device.label).slice(0, MAX_DEVICE_LABEL) || "기기" } };
  if (role === "child") {
    if (typeof body.childId !== "string" || !CHILD_ID_PATTERN.test(body.childId)) return { error: "아이 id(childId)가 필요합니다." };
    out.childId = body.childId;
  }
  if (action !== "subscribe") return out;
  const sub = body.subscription;
  const endpoint = typeof sub?.endpoint === "string" ? sub.endpoint.trim() : "";
  let url = null;
  try {
    url = new URL(endpoint);
  } catch {}
  if (!url || url.protocol !== "https:" || endpoint.length > MAX_PUSH_ENDPOINT) return { error: `알림 주소(endpoint)는 ${MAX_PUSH_ENDPOINT.toLocaleString("en-US")}자 이하의 https 주소여야 합니다.` };
  const p256dh = typeof sub?.keys?.p256dh === "string" ? sub.keys.p256dh.trim() : "";
  const auth = typeof sub?.keys?.auth === "string" ? sub.keys.auth.trim() : "";
  const point = b64urlDecode(p256dh), secret = b64urlDecode(auth);
  if (p256dh.length < 87 || p256dh.length > 88 || point?.length !== 65 || point[0] !== 4 || auth.length < 22 || auth.length > 24 || secret?.length !== 16)
    return { error: "알림 키(keys.p256dh·keys.auth) 형식이 올바르지 않습니다." };
  out.subscription = { endpoint, keys: { p256dh, auth } };
  if (role === "parent") {
    const kinds = body.kinds === undefined ? {} : body.kinds;
    if (!kinds || typeof kinds !== "object" || [kinds.finish, kinds.summary].some((v) => v !== undefined && typeof v !== "boolean"))
      return { error: "kinds의 finish·summary는 true 또는 false여야 합니다." };
    const hour = body.summaryHour === undefined ? SUMMARY_HOUR_DEFAULT : body.summaryHour;
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return { error: "저녁 요약 시각(summaryHour)은 0~23시여야 합니다." };
    out.kinds = { finish: kinds.finish !== false, summary: kinds.summary !== false };
    out.summaryHour = hour;
  }
  return out;
}

// /sync, /join, /sets, /daily…, /family…, /push… 처리. 오늘의 단어 생성 외에는 Anthropic을 부르지 않는다.
// kind: sync·join·sets·daily·settings·records·points(가족 또는 보호자 코드; 포인트 교환·조정은 view) / view(보호자 코드만: 기록 보기·‘더 보기’ 페이지·삭제·아이 만들기·계획·코드·이름·세트·종합 시험)
//       push(알림: 키는 두 코드 모두, 아이 기기 구독은 가족 코드, 보호자 구독은 보호자 코드만. VAPID 키가 없으면 503 push_unconfigured)
async function family(request, env, path, cors) {
  if (!env.APP_PASSCODE)
    return json(500, { error: "misconfigured", message: "AI 서버에 비밀값(APP_PASSCODE)이 설정되지 않았습니다." }, cors);
  const kind =
    path === "/sync" ? "sync" : path === "/join" ? "join" : SETS_PATH.test(path) ? "sets" : DAILY_PATH.test(path) ? "daily" : SETTINGS_PATH.test(path) ? "settings" : RECORDS_PATH.test(path) ? "records" : POINTS_PATH.test(path) ? "points" : PUSH_PATH.test(path) ? "push" : "view";
  const setsRoute = kind === "sets" || (kind === "view" && CHILD_SETS_PATH.test(path)); // 세트 본문은 크다(2MB까지)
  if (kind === "view" && !env.PARENT_PASSCODE)
    return json(500, {
      error: "misconfigured",
      message: "보호자 코드(PARENT_PASSCODE)가 아직 설정되지 않았습니다. 보호자가 worker 폴더에서 npx wrangler secret put PARENT_PASSCODE 로 등록한 뒤 다시 시도해 주세요.",
    }, cors);
  const role = roleOf(request, env);
  if (!role) return json(401, { error: "unauthorized", message: "접속 코드가 맞지 않습니다." }, cors);
  if (kind === "view" && role !== "parent") return json(401, { error: "unauthorized", message: "보호자 코드가 맞지 않습니다." }, cors);
  const limited = await rateLimited(request, env, "/" + (kind === "view" ? "family" : kind), cors);
  if (limited) return limited;
  if (kind === "push") {
    const problem = vapidProblem(env);
    if (problem)
      return json(503, { error: "push_unconfigured", message: PUSH_UNCONFIGURED + (problem === "bad_format" ? " (등록된 키 형식이 올바르지 않아요: npm run vapid 로 다시 만들어 등록)" : "") }, cors);
    if (path === "/push/key") return json(200, { publicKey: String(env.VAPID_PUBLIC_KEY).trim() }, cors);
  }
  if (!env.FAMILY)
    return json(500, { error: "misconfigured", message: "AI 서버에 가족 기록함(FAMILY)이 아직 없습니다. 보호자가 Worker를 새 버전으로 다시 배포해 주세요." }, cors);
  let payload;
  if (request.method === "POST") {
    const text = await request.text();
    if (text.length > (setsRoute ? MAX_SETS_BODY : kind === "sync" ? MAX_SYNC_BODY : MAX_PLAN_BODY))
      return json(413, { error: "too_large", message: "보내는 내용이 너무 큽니다. 앱을 새 버전으로 불러온 뒤 다시 시도해 주세요." }, cors);
    let body = {};
    if (text || kind === "sync" || setsRoute) {
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, { error: "bad_request", message: "JSON 본문이 필요합니다." }, cors);
      }
    }
    if (kind === "sync" || setsRoute) {
      const parsed = kind === "sync" ? parseSync(body) : kind === "sets" ? parseSetsSync(body) : parseSetUpload(body);
      if (parsed.error) return json(400, { error: "bad_request", message: parsed.error }, cors);
      payload = parsed;
    } else if (kind === "push") {
      const parsed = parsePushRequest(path.slice("/push/".length), body);
      if (parsed.error) return json(400, { error: "bad_request", message: parsed.error }, cors);
      if (parsed.role === "parent" && role !== "parent") return json(401, { error: "unauthorized", message: "보호자 코드가 맞지 않습니다." }, cors);
      payload = parsed;
    } else payload = body && typeof body === "object" ? body : {};
    // 오늘의 단어를 누가 만들게 했는지(보호자의 ‘지금 만들기’면 아이 기기에 📬 알림, 아이 기기가 스스로 만들면 알림 없음). 본문의 값은 믿지 않는다.
    if (kind === "daily") payload = { ...payload, origin: role === "parent" ? "parent" : "child" };
  }
  try {
    const stub = env.FAMILY.get(env.FAMILY.idFromName("family"));
    const response = await stub.fetch("https://family.internal" + path + (request.method === "GET" ? new URL(request.url).search : ""), {
      method: request.method,
      headers: { "content-type": "application/json" },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    return json(response.status, await response.json(), cors);
  } catch (e) {
    console.error("family_store_failed", e?.name || "", e?.message || "");
    return json(503, { error: "family_unavailable", message: "가족 기록함에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요." }, cors);
  }
}

async function anthropicPost(env, body, beta) {
  const headers = {
    "content-type": "application/json",
    "x-api-key": String(env.ANTHROPIC_API_KEY || "").trim(),
    "anthropic-version": "2023-06-01",
  };
  if (beta) headers["anthropic-beta"] = beta;
  if (env.ANTHROPIC_WORKSPACE_ID) headers["anthropic-workspace-id"] = env.ANTHROPIC_WORKSPACE_ID;
  const response = await upstreamFetch(env, headers, JSON.stringify(body));
  const text = await response.text().catch(() => "");
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {}
  if (response.status !== 200)
    console.error("anthropic_response", response.status, response.headers.get("content-type") || "", text.slice(0, 300).replace(/\s+/g, " "));
  return { status: response.status, payload };
}

function describeUpstream(status, payload) {
  const message = payload?.error?.message || "";
  const type = payload?.error?.type || "";
  const upstream = ` [Anthropic ${status}${type ? " " + type : ""}${message ? ": " + message : ""}]`;
  if (status === 401)
    return { status: 502, message: "AI 서버에 저장된 Anthropic API 키가 올바르지 않습니다(인증 실패). 보호자가 콘솔에서 키가 살아 있는지 확인하고 다시 등록해 주세요." + upstream };
  if (status === 403 && /not allowed/i.test(message))
    return { status: 503, message: "Anthropic이 이 요청의 출발 지역을 허용하지 않았습니다. 잠시 후 다시 시도해 주세요." + upstream };
  if (status === 403)
    return { status: 502, message: "Anthropic이 이 키의 요청을 허용하지 않습니다(권한 문제). 보호자가 키의 워크스페이스·권한을 확인해 주세요." + upstream };
  if (status === 404)
    return { status: 502, message: "AI 서버에 설정된 모델을 사용할 수 없습니다. 보호자가 CLAUDE_MODEL 설정을 확인해 주세요." + upstream };
  if (status === 413)
    return { status: 413, message: "사진이 너무 커서 보낼 수 없습니다. 한 장씩 다시 시도해 주세요." };
  if (status === 429)
    return { status: 429, message: "AI 사용 한도를 넘었습니다. 잠시 후 다시 시도하거나 보호자가 Anthropic 콘솔의 한도·잔액을 확인해 주세요." };
  if (status === 529 || type === "overloaded_error" || status >= 500)
    return { status: 503, message: "AI 서버가 혼잡합니다. 잠시 후 다시 시도해 주세요." };
  if (/credit balance/i.test(message))
    return { status: 402, message: "Anthropic 크레딧이 부족합니다. 보호자가 Anthropic 콘솔(Settings → Billing)에서 이 키가 속한 조직의 잔액·플랜 크레딧을 확인해 주세요." };
  if (/workspace-id/i.test(message))
    return { status: 502, message: "AI 서버의 Anthropic 키가 워크스페이스에 묶여 있지 않습니다. 보호자가 워크스페이스를 지정한 키를 다시 만들거나 Worker 변수 ANTHROPIC_WORKSPACE_ID를 설정해 주세요." };
  return { status: 502, message: "AI 요청이 실패했습니다 (Anthropic 응답 " + status + ")" + (message ? ": " + message : "") };
}

// Opus/Sonnet: 정책 거부 시 서버가 대체 모델로 이어 주는 fallbacks를 켠다.
// 계정에서 그 베타를 쓸 수 없어 400이 오면 fallbacks 없이 한 번 더 보낸다.
async function callAnthropic(env, model, body) {
  const useFallback = model !== "claude-haiku-5-5";
  let result;
  try {
    result = useFallback
      ? await anthropicPost(env, { ...body, fallbacks: "default" }, "server-side-fallback-2026-07-01")
      : await anthropicPost(env, body);
    if (useFallback && result.status === 400 && /fallback/i.test(result.payload?.error?.message || ""))
      result = await anthropicPost(env, body);
  } catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    console.error("anthropic_unreachable", e?.name || "", e?.message || "");
    return {
      failure: {
        status: 504,
        body: {
          error: timeout ? "upstream_timeout" : "upstream_unreachable",
          message: timeout
            ? "AI 응답이 너무 오래 걸립니다. 잠시 후 다시 시도해 주세요."
            : "AI 서버가 Anthropic에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.",
        },
      },
    };
  }
  if (result.status !== 200 || !result.payload) {
    console.error("anthropic_error", result.status, result.payload?.error?.type || "", result.payload?.error?.message || "(no message)");
    const mapped = describeUpstream(result.status, result.payload);
    return {
      failure: {
        status: mapped.status,
        body: { error: "upstream", upstreamStatus: result.status, message: mapped.message },
      },
    };
  }
  return { message: result.payload };
}

const clean = (s) => String(s ?? "").replace(/[\t\r\n]+/g, " ").trim();

function sanitizeWords(data) {
  return (Array.isArray(data?.words) ? data.words : [])
    .map((w) => ({
      number: Number.isInteger(w?.number) && w.number > 0 ? w.number : 0,
      en: clean(w?.english),
      ko: clean(w?.korean),
      ipa: clean(w?.ipa).replace(/^\[|\]$/g, "").trim().slice(0, 60),
      aliases: [
        ...new Set((Array.isArray(w?.aliases) ? w.aliases : []).map(clean).filter(Boolean)),
      ].slice(0, 12),
      generated: w?.generated === true,
    }))
    .filter((w) => w.en && w.ko)
    .slice(0, 300);
}

// 구조화 출력 응답에서 JSON을 꺼낸다. 거부·잘림·해석 실패는 상태 코드와 본문으로 돌려준다.
function parseJsonMessage(message, hints) {
  if (message.stop_reason === "refusal") return { status: 422, body: { error: "refused", message: hints.refused } };
  if (message.stop_reason === "max_tokens") return { status: 422, body: { error: "truncated", message: hints.truncated } };
  // Opus 5.6부터: 스키마에 맞는 답을 끝내 만들지 못하면 200 + 이 종료 이유로 온다. 내용이 멀쩡해 보여도 버린다(다시 보내면 될 수 있음).
  if (message.stop_reason === "schema_enforcement_failed") {
    console.error("schema_enforcement_failed", message.model || "");
    return { status: 502, body: { error: "bad_upstream", message: "AI가 답을 제대로 정리하지 못했습니다. 다시 시도해 주세요." } };
  }
  const text = (message.content || [])
    .filter((b) => b && b.type === "text")
    .map((b) => b.text)
    .join("");
  try {
    return { data: JSON.parse(text) };
  } catch {
    return { status: 502, body: { error: "bad_upstream", message: "AI 응답을 해석하지 못했습니다. 다시 시도해 주세요." } };
  }
}
function readJsonMessage(message, cors, hints) {
  const parsed = parseJsonMessage(message, hints);
  return parsed.data ? { data: parsed.data } : { response: json(parsed.status, parsed.body, cors) };
}

function usageOf(message) {
  return { input: message.usage?.input_tokens ?? null, output: message.usage?.output_tokens ?? null };
}

async function ping(env, model, cors) {
  const outcome = await callAnthropic(env, model, {
    model,
    max_tokens: 2048,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: "연결 확인입니다. ‘확인’이라고만 답하세요." }],
  });
  if (outcome.failure) return json(outcome.failure.status, outcome.failure.body, cors);
  return json(200, { ok: true, model: outcome.message.model || model }, cors);
}

async function recognize(request, env, model, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "bad_request", message: "JSON 본문이 필요합니다." }, cors);
  }
  const image = typeof body?.image === "string" ? body.image : "";
  const mediaType = MEDIA_TYPES.includes(body?.mediaType) ? body.mediaType : "image/jpeg";
  if (!image || !/^[A-Za-z0-9+/]+={0,2}$/.test(image))
    return json(400, { error: "bad_request", message: "image 필드에 base64 사진이 필요합니다." }, cors);
  if (image.length > MAX_IMAGE_BASE64)
    return json(413, { error: "too_large", message: "사진이 너무 큽니다. 한 장씩, 더 작은 크기로 시도해 주세요." }, cors);

  const outcome = await callAnthropic(env, model, {
    model,
    max_tokens: 8192,
    system: SYSTEM,
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
          {
            type: "text",
            text: "이 사진은 영단어장 페이지이거나 영어 단어 목록입니다. 사진에 있는 모든 단어 항목을 JSON으로 추출하세요. 뜻이 인쇄되어 있지 않은 단어는 사전처럼 뜻과 발음을 채우고 generated를 true로 표시하세요.",
          },
        ],
      },
    ],
  });
  if (outcome.failure) return json(outcome.failure.status, outcome.failure.body, cors);
  const message = outcome.message;
  const read = readJsonMessage(message, cors, {
    refused: "AI가 이 사진의 처리를 거부했습니다. 교재 페이지만 나오도록 다시 찍어 주세요.",
    truncated: "결과가 너무 길어 잘렸습니다. 페이지를 나누어 찍어 주세요.",
  });
  if (read.response) return read.response;
  const words = sanitizeWords(read.data);
  const note = clean(read.data?.note);
  if (!words.length)
    return json(422, {
      error: "empty",
      message: "사진에서 단어 항목을 찾지 못했습니다." + (note ? " " + note : "") + " 더 선명하게 찍어 다시 시도해 주세요.",
    }, cors);
  return json(200, { words, note, model: message.model || model, usage: usageOf(message) }, cors);
}

// AI 사전: 요청한 영어 단어만, 요청한 철자 그대로, 한 번씩 돌려준다.
async function define(request, env, model, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "bad_request", message: "JSON 본문이 필요합니다." }, cors);
  }
  const requested = Array.isArray(body?.words) ? body.words : [];
  if (!requested.length)
    return json(400, { error: "bad_request", message: "words 필드에 영어 단어 목록이 필요합니다." }, cors);
  if (requested.length > MAX_DEFINE_WORDS)
    return json(400, { error: "too_many", message: `한 번에 단어 ${MAX_DEFINE_WORDS}개까지만 찾을 수 있습니다.` }, cors);
  const words = [];
  for (const raw of requested) {
    const word = clean(raw).replace(/\s+/g, " ");
    if (!WORD_PATTERN.test(word))
      return json(400, { error: "bad_request", message: `영어 단어만 찾을 수 있습니다: ‘${clean(raw).slice(0, 40)}’` }, cors);
    if (!words.some((w) => w.toLowerCase() === word.toLowerCase())) words.push(word);
  }

  const outcome = await callAnthropic(env, model, {
    model,
    max_tokens: 8192,
    system: DEFINE_SYSTEM,
    output_config: { effort: "medium", format: { type: "json_schema", schema: DEFINE_SCHEMA } },
    messages: [
      {
        role: "user",
        content: "다음 영어 단어들의 뜻·발음·허용 답안을 JSON으로 만드세요.\n" + words.map((w, i) => `${i + 1}. ${w}`).join("\n"),
      },
    ],
  });
  if (outcome.failure) return json(outcome.failure.status, outcome.failure.body, cors);
  const message = outcome.message;
  const read = readJsonMessage(message, cors, {
    refused: "AI가 이 단어 목록의 처리를 거부했습니다. 단어를 확인해 주세요.",
    truncated: "결과가 너무 길어 잘렸습니다. 단어를 나누어 시도해 주세요.",
  });
  if (read.response) return read.response;
  const wanted = new Map(words.map((w) => [w.toLowerCase(), w]));
  const seen = new Set();
  const found = sanitizeWords(read.data)
    .filter((w) => {
      const key = w.en.toLowerCase();
      if (!wanted.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((w) => ({ en: wanted.get(w.en.toLowerCase()), ko: w.ko, ipa: w.ipa, aliases: w.aliases }));
  const note = clean(read.data?.note);
  if (!found.length)
    return json(422, {
      error: "empty",
      message: "단어의 뜻을 찾지 못했습니다." + (note ? " " + note : "") + " 영어 철자를 확인해 주세요.",
    }, cors);
  return json(200, { words: found, note, model: message.model || model, usage: usageOf(message) }, cors);
}

// 문제 물어보기: POST /tutor {image, mediaType, kind, question?, child?:{id}} → {kind, problem, summary, translation, steps, grammar, answer, checked, words:[{en,ko}], note, model, usage}.
// 연결된 아이 id 가 오면 질문 요약(사진 없음)을 FamilyStore 에 남겨 보호자 상세에 보인다. 저장 실패는 답변에 영향을 주지 않는다.
async function tutorHelp(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "bad_request", message: "JSON 본문이 필요합니다." }, cors);
  }
  const image = typeof body?.image === "string" ? body.image : "";
  const mediaType = MEDIA_TYPES.includes(body?.mediaType) ? body.mediaType : "image/jpeg";
  if (!image || !/^[A-Za-z0-9+/]+={0,2}$/.test(image))
    return json(400, { error: "bad_request", message: "image 필드에 base64 사진이 필요합니다." }, cors);
  if (image.length > MAX_IMAGE_BASE64)
    return json(413, { error: "too_large", message: "사진이 너무 큽니다. 문제 부분만 나오도록 다시 찍어 주세요." }, cors);
  const kind = TUTOR_KINDS.includes(body?.kind) ? body.kind : "explain";
  const question = clean(body?.question).slice(0, MAX_TUTOR_QUESTION);
  const childId = typeof body?.child?.id === "string" && CHILD_ID_PATTERN.test(body.child.id) ? body.child.id : "";
  const model = pickTutorModel(env);
  const outcome = await callAnthropic(env, model, {
    model,
    max_tokens: 4096,
    system: TUTOR_SYSTEM,
    output_config: { effort: "medium", format: { type: "json_schema", schema: TUTOR_SCHEMA } },
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
          { type: "text", text: `도움 종류: ${kind}\n${TUTOR_REQUESTS[kind]}` + (question ? `\n학생의 질문/요청: ${question}` : "") },
        ],
      },
    ],
  });
  if (outcome.failure) return json(outcome.failure.status, outcome.failure.body, cors);
  const read = readJsonMessage(outcome.message, cors, {
    refused: "AI가 이 사진의 처리를 거부했습니다. 문제 부분만 나오도록 다시 찍어 주세요.",
    truncated: "설명이 너무 길어 잘렸습니다. 문제 하나만 나오도록 찍어 주세요.",
  });
  if (read.response) return read.response;
  const d = read.data || {};
  const lines = (list, max, limit) => (Array.isArray(list) ? list : []).map((s) => clean(s).slice(0, limit)).filter(Boolean).slice(0, max);
  const result = {
    kind,
    problem: clean(d.problem).slice(0, 120),
    summary: clean(d.summary).slice(0, 400),
    translation: String(d.translation ?? "").replace(/\r/g, "").trim().slice(0, 3000),
    steps: lines(d.steps, 8, 400),
    grammar: lines(d.grammar, 6, 300),
    answer: clean(d.answer).slice(0, 400),
    checked: clean(d.checked).slice(0, 400),
    words: (Array.isArray(d.words) ? d.words : [])
      .map((w) => ({ en: clean(w?.english).slice(0, 60), ko: clean(w?.korean).slice(0, 100) }))
      .filter((w) => w.en && w.ko)
      .slice(0, 10),
    note: clean(d.note).slice(0, 200),
  };
  if (childId && env.FAMILY) {
    try {
      const stub = env.FAMILY.get(env.FAMILY.idFromName("family"));
      await stub.fetch("https://family.internal/question", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ childId, entry: { id: crypto.randomUUID(), kind, question, problem: result.problem, summary: result.summary, askedAt: new Date().toISOString() } }),
      });
    } catch (e) {
      console.error("tutor_log_failed", e?.name || "", e?.message || "");
    }
  }
  return json(200, { ...result, model: outcome.message.model || model, usage: usageOf(outcome.message) }, cors);
}

// 단어 찾기: POST /lookup {word, of?} → {found, en, suggestion, pos, ko, ipa, aliases, examples:[{en,ko}], forms:[{kind,en}], similar, refs:[{kind,en,ko}], note, of?, model, usage}.
// of = 기본형: 앱이 그 단어 화면의 변화형 칩(went)을 눌렀을 때 보낸다. 그러면 기본형으로 돌리지 않고 그 꼴 자체를 풀이한다(en 은 보낸 글자 그대로, forms·refs 없음, 응답에 of).
// forms 의 kind = past·pp·ing·third·plural·comparative·superlative, refs 의 kind = similar·opposite·family(파생어). similar 는 옛 앱용(비슷한 말의 글자만).
async function lookupWord(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "bad_request", message: "JSON 본문이 필요합니다." }, cors);
  }
  const word = clean(body?.word).replace(/\s+/g, " ");
  if (!word) return json(400, { error: "bad_request", message: "word 필드에 찾을 영어 단어가 필요합니다." }, cors);
  if (!WORD_PATTERN.test(word)) return json(400, { error: "bad_request", message: `영어 단어만 찾을 수 있습니다: ‘${word.slice(0, 40)}’` }, cors);
  let base = body?.of == null ? "" : clean(body.of).replace(/\s+/g, " ");
  if (base && (typeof body.of !== "string" || !WORD_PATTERN.test(base))) return json(400, { error: "bad_request", message: "of 필드에는 기본형 영어 단어가 필요합니다." }, cors);
  if (base.toLowerCase() === word.toLowerCase()) base = ""; // 기본형과 글자가 같은 꼴(put → put)은 보통 찾기
  const model = pickLookupModel(env);
  const outcome = await callAnthropic(env, model, {
    model,
    max_tokens: 2048,
    system: LOOKUP_SYSTEM,
    output_config: { effort: "low", format: { type: "json_schema", schema: LOOKUP_SCHEMA } },
    messages: [{ role: "user", content: `단어: ${word}` + (base ? `\n기본형: ${base}` : "") }],
  });
  if (outcome.failure) return json(outcome.failure.status, outcome.failure.body, cors);
  const read = readJsonMessage(outcome.message, cors, { refused: "AI가 이 단어의 처리를 거부했습니다.", truncated: "AI 응답이 잘렸습니다. 다시 시도해 주세요." });
  if (read.response) return read.response;
  const d = read.data || {};
  const ko = clean(d.korean).slice(0, 200);
  const found = d.found === true && Boolean(ko);
  const strings = (list, max, limit) => [...new Set((Array.isArray(list) ? list : []).map((s) => clean(s).slice(0, limit)).filter(Boolean))].slice(0, max);
  const examples = (Array.isArray(d.examples) ? d.examples : [])
    .map((e) => ({ en: clean(e?.english).slice(0, 200), ko: clean(e?.korean).slice(0, 200) }))
    .filter((e) => e.en && e.ko)
    .slice(0, 3);
  const head = base ? word : clean(d.english).slice(0, 60) || word; // 변화형 풀이는 보낸 글자 그대로(AI가 기본형으로 돌려 적어도)
  // 변화형: 한 칸에 하나(‘learned/learnt’처럼 둘을 적었으면 앞의 것), 단어 형식인 것만
  const forms = [];
  for (const [field, kind] of LOOKUP_FORMS) {
    const en = clean(d.forms?.[field]).split(/[\/,;]/)[0].trim();
    if (found && !base && WORD_PATTERN.test(en)) forms.push({ kind, en });
  }
  // 참고 단어(비슷한 말·반대말·파생어): 단어 형식인 것만, 찾은 단어 자신과 앞에 나온 단어는 빼고, 종류마다 상한까지
  const refs = [], seen = new Set([head.toLowerCase()]);
  for (const [kind, max] of LOOKUP_REFS) {
    let count = 0;
    for (const item of found && !base && Array.isArray(d[kind]) ? d[kind] : []) {
      const en = clean(typeof item === "string" ? item : item?.english), key = en.toLowerCase();
      if (count >= max || !WORD_PATTERN.test(en) || seen.has(key)) continue;
      seen.add(key);
      count++;
      refs.push({ kind, en, ko: clean(typeof item === "string" ? "" : item?.korean).slice(0, 40) });
    }
  }
  return json(200, {
    found,
    en: head,
    suggestion: found ? "" : clean(d.suggestion).slice(0, 60),
    pos: found ? clean(d.pos).slice(0, 20) : "",
    ko: found ? ko : "",
    ipa: found ? clean(d.ipa).replace(/^\[|\]$/g, "").slice(0, 80) : "",
    aliases: found ? strings(d.aliases, 10, 60) : [],
    examples: found ? examples : [],
    forms,
    similar: refs.filter((r) => r.kind === "similar").map((r) => r.en), // 옛 앱은 이 목록(글자만)을 ‘비슷한 말’로 보여 준다
    refs,
    note: clean(d.note).slice(0, 200),
    ...(base ? { of: base } : {}),
    model: outcome.message.model || model,
    usage: usageOf(outcome.message),
  }, cors);
}

// 2차 채점: POST /grade {en, ko, aliases?, answer} → {accept, reason, model, usage}. 앱은 기기 채점이 오답일 때만 부르고, 실패하면 오답으로 둔다.
async function gradeAnswer(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "bad_request", message: "JSON 본문이 필요합니다." }, cors);
  }
  const en = clean(body?.en).slice(0, 80);
  const ko = clean(body?.ko).slice(0, 200);
  const answer = clean(body?.answer).slice(0, MAX_GRADE_ANSWER);
  if (!en || !ko || !answer) return json(400, { error: "bad_request", message: "en, ko, answer가 필요합니다." }, cors);
  const aliases = [...new Set((Array.isArray(body?.aliases) ? body.aliases : []).map((a) => clean(a).slice(0, 60)).filter(Boolean))].slice(0, 30);
  const model = pickGradeModel(env);
  const outcome = await callAnthropic(env, model, {
    model,
    max_tokens: 256,
    system: GRADE_SYSTEM,
    output_config: { format: { type: "json_schema", schema: GRADE_SCHEMA } },
    messages: [
      {
        role: "user",
        content: `영어 단어: ${en}\n교재의 뜻: ${ko}\n이미 정답으로 인정하는 답: ${aliases.join(", ") || "(없음)"}\n학생의 답: ${answer}`,
      },
    ],
  });
  if (outcome.failure) return json(outcome.failure.status, outcome.failure.body, cors);
  const read = readJsonMessage(outcome.message, cors, { refused: "AI가 이 답의 판정을 거부했습니다.", truncated: "AI 응답이 잘렸습니다." });
  if (read.response) return read.response;
  return json(200, {
    accept: read.data?.accept === true,
    reason: clean(read.data?.reason).slice(0, 60),
    model: outcome.message.model || model,
    usage: usageOf(outcome.message),
  }, cors);
}

// 영어 읽기 듣기: POST /hear {en, audio} → {text, model}. audio 는 앱이 녹음한 단어 하나(WAV 16kHz 모노 16비트, base64).
// 앱은 브라우저 음성 인식이 못 알아들었을 때만 부르고, 맞는지는 앱(quiz.js correctEn)이 판단한다.
// Cloudflare Workers AI 의 무료 한도(하루 10,000 뉴런, 이 모델은 1분에 46.63 뉴런) 안에서만 쓰도록 하루 횟수를 센다(FamilyStore.countHearing).
// 한 번을 30초로 넉넉히 쳐도 400번 = 9,326 뉴런이라 유료 요금제에서도 추가 요금이 생기지 않는다. 녹음은 저장하지도 로그에 남기지도 않는다.
const HEAR_MODEL = "@cf/openai/whisper-large-v3-turbo";
const HEAR_DAILY_MAX = 400;
const HEAR_MAX_SECONDS = 8;
const HEAR_TIMEOUT = 10_000;
// 앱이 만드는 WAV 만 받는다(길이를 정확히 알 수 있어야 한도를 지킨다). 맞지 않으면 0.
function wavSeconds(audio) {
  if (typeof audio !== "string" || audio.length > Math.ceil((44 + HEAR_MAX_SECONDS * 32000) / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) return 0;
  let bytes;
  try {
    bytes = Uint8Array.from(atob(audio), (ch) => ch.charCodeAt(0));
  } catch {
    return 0;
  }
  if (bytes.length <= 44) return 0;
  const view = new DataView(bytes.buffer);
  const tag = (at) => String.fromCharCode(...bytes.subarray(at, at + 4));
  const pcm = view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 && view.getUint32(24, true) === 16000 && view.getUint16(34, true) === 16;
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || tag(36) !== "data" || !pcm || view.getUint32(40, true) !== bytes.length - 44) return 0;
  return (bytes.length - 44) / 32000;
}
async function hearReading(request, env, cors) {
  if (!env.AI || !env.FAMILY) return json(503, { error: "hear_unconfigured", message: "음성 인식 서버가 아직 준비되지 않았습니다." }, cors);
  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "bad_request", message: "JSON 본문이 필요합니다." }, cors);
  }
  const en = clean(body?.en).replace(/\s+/g, " ").slice(0, 80);
  if (!/^[A-Za-z][^<>{}\r\n]*$/.test(en)) return json(400, { error: "bad_request", message: "en(읽을 영어 단어)이 필요합니다." }, cors);
  // 읽을 단어는 확인만 하고 인식기에는 알려 주지 않는다: 힌트로 주면 틀린 발음도 그 단어로 고쳐 적는다(docs/DESIGN.md 35절).
  if (wavSeconds(body?.audio) < 0.1) return json(400, { error: "bad_request", message: "audio 는 8초 이하의 WAV(16kHz 모노 16비트) base64 여야 합니다." }, cors);
  const counted = await env.FAMILY.get(env.FAMILY.idFromName("family")).fetch("https://family.internal/hear-count", { method: "POST" });
  if (!counted.ok) return json(429, { error: "hear_limit", message: "오늘 꼼꼼히 듣기를 다 썼습니다. 내일 다시 쓸 수 있어요." }, cors);
  let timer;
  try {
    const result = await Promise.race([
      env.AI.run(HEAR_MODEL, { audio: body.audio, task: "transcribe", language: "en", vad_filter: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error("timeout")), HEAR_TIMEOUT); }),
    ]);
    return json(200, { text: clean(result?.text).slice(0, 200), model: HEAR_MODEL }, cors);
  } catch (e) {
    console.error("hear_failed", e?.name || "", String(e?.message || "").slice(0, 200)); // 무료 요금제의 하루 한도를 넘으면 여기로 온다(요금은 없음)
    return json(502, { error: "hear_failed", message: "음성을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, cors);
  } finally {
    clearTimeout(timer);
  }
}

// 비밀값 없이 Anthropic이 이 Worker의 요청을 받는지 본다. 정상이면 401(invalid x-api-key), 지역 차단이면 403.
async function diag(request, env, cors) {
  const r = await upstreamFetch(
    env,
    { "content-type": "application/json", "x-api-key": "diag-invalid", "anthropic-version": "2023-06-01" },
    JSON.stringify({ model: DEFAULT_MODEL, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  );
  const text = await r.text().catch(() => "");
  return json(200, {
    colo: request.cf?.colo || null,
    relay: Boolean(env.RELAY),
    upstreamStatus: r.status,
    ok: r.status === 401,
    body: text.slice(0, 200),
  }, cors);
}

export default {
  // 크론(매시 0분): 한국 시각 기준 날짜·시를 가족 기록함에 넘겨 계획 시각이 지난 아이의 오늘의 단어를 만든다.
  async scheduled(controller, env, ctx) {
    if (!env.FAMILY) return;
    const run = env.FAMILY.get(env.FAMILY.idFromName("family"))
      .fetch("https://family.internal/cron", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(kstNow(Number.isFinite(controller?.scheduledTime) ? controller.scheduledTime : Date.now())),
      })
      .then(async (r) => console.log("daily_cron", r.status, (await r.text()).slice(0, 300)))
      .catch((e) => console.error("daily_cron_failed", e?.name || "", e?.message || ""));
    if (ctx?.waitUntil) ctx.waitUntil(run);
    else await run;
  },
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (path === "/diag") return diag(request, env, cors);
    const familyRoute =
      (path === "/sync" && request.method === "POST") ||
      (FAMILY_PATH.test(path) && ["GET", "DELETE"].includes(request.method)) ||
      (CHILD_RECORDS_PATH.test(path) && request.method === "GET") ||
      (CHILDREN_PATH.test(path) && request.method === "POST") ||
      (CHILD_ACTION_PATH.test(path) && request.method === "POST") ||
      (EXAM_PATH.test(path) && ["POST", "DELETE"].includes(request.method)) ||
      (POINTS_PATH.test(path) && request.method === "GET") ||
      (CHILD_POINTS_PATH.test(path) && ["GET", "POST"].includes(request.method)) ||
      (path === "/join" && request.method === "POST") ||
      (SETS_PATH.test(path) && request.method === "POST") ||
      (CHILD_SETS_PATH.test(path) && ["GET", "POST", "DELETE"].includes(request.method)) ||
      (DAILY_PATH.test(path) && ["GET", "POST"].includes(request.method)) ||
      (SETTINGS_PATH.test(path) && request.method === "GET") ||
      (RECORDS_PATH.test(path) && request.method === "GET") ||
      (PUSH_PATH.test(path) && request.method === (path === "/push/key" ? "GET" : "POST"));
    const aiRoute = request.method === "POST" && ["/ping", "/recognize", "/define", "/grade", "/lookup", "/tutor", "/hear"].includes(path);
    if (!familyRoute && !aiRoute)
      return json(404, { error: "not_found", message: "지원하지 않는 요청입니다." }, cors);
    const origin = request.headers.get("Origin");
    if (origin && !allowedOrigins(env).includes(origin))
      return json(403, { error: "forbidden_origin", message: "이 주소에서는 AI 서버를 쓸 수 없습니다. 보호자가 ALLOWED_ORIGINS를 확인해 주세요." }, cors);
    if (familyRoute) return family(request, env, path, cors);
    const apiKey = String(env.ANTHROPIC_API_KEY || "").trim();
    if (apiKey && !/^[!-~]+$/.test(apiKey)) {
      const spaces = (apiKey.match(/ /g) || []).length;
      const breaks = [...apiKey].filter((ch) => ch.charCodeAt(0) < 32).length;
      const nonAscii = [...apiKey].filter((ch) => ch.charCodeAt(0) > 126).length;
      const detail = [spaces && `공백 ${spaces}개`, breaks && `줄바꿈 ${breaks}개`, nonAscii && `영문·숫자가 아닌 글자 ${nonAscii}개`].filter(Boolean).join(", ");
      return json(500, { error: "bad_key_format", message: `AI 서버에 등록된 Anthropic API 키가 올바른 형식이 아닙니다(길이 ${apiKey.length}, ${detail || "허용되지 않는 문자"}). 보호자가 키를 한 줄로 정확히 복사해 npx wrangler secret put ANTHROPIC_API_KEY 로 다시 등록해 주세요.` }, cors);
    }
    if (apiKey && !/^sk-ant-/.test(apiKey))
      return json(500, { error: "bad_key_format", message: `AI 서버에 등록된 값이 Anthropic API 키 형식(sk-ant-…)이 아닙니다(길이 ${apiKey.length}). 보호자가 키를 다시 등록해 주세요.` }, cors);
    if (!apiKey || !env.APP_PASSCODE)
      return json(500, { error: "misconfigured", message: "AI 서버에 비밀값(ANTHROPIC_API_KEY, APP_PASSCODE)이 설정되지 않았습니다." }, cors);
    if (!roleOf(request, env))
      return json(401, { error: "unauthorized", message: "접속 코드가 맞지 않습니다." }, cors);
    const limited = await rateLimited(request, env, path, cors);
    if (limited) return limited;
    const model = pickModel(env);
    if (path === "/ping") return ping(env, model, cors);
    if (path === "/define") return define(request, env, model, cors);
    if (path === "/grade") return gradeAnswer(request, env, cors);
    if (path === "/lookup") return lookupWord(request, env, cors);
    if (path === "/tutor") return tutorHelp(request, env, cors);
    if (path === "/hear") return hearReading(request, env, cors);
    return recognize(request, env, model, cors);
  },
};
