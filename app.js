// 授業ノート（旧名：授業録音ノート）
// ・録音した音声はこのスマホの中（IndexedDB というブラウザの保存場所）にだけ保存する。外には送らない。
// ・文字起こしと講義ノート作りは、スマホの「共有」で Gemini アプリに音声を渡して行う（Google AI Pro）。
// ・設定した日数（はじめは30日）をすぎた音声は自動で消す。ノートの文字は残す。

const DEFAULT_PROMPT = `この音声は大学の授業の録音です（科目：{科目}／日付：{日付}／メモ：{メモ}）。
次の形で、日本語の講義ノートを作ってください。

1. 要点（5〜10行の箇条書き）
2. 重要なキーワードと、その短い説明
3. 試験に出そうな所（先生が「大事」「テストに出る」と言った所を優先）
4. 課題・提出物・次回までの連絡事項
5. 全文の文字起こし（聞き取れない所は［聞き取り不可］と書く）`;

const $ = id => document.getElementById(id);
const state = { urls: [], recorder: null, stream: null, recId: null, startedAt: 0, elapsedBefore: 0, timerId: null, wakeLock: null, audioCtx: null, openId: null, openUrl: null };

// ---------- 保存場所（IndexedDB） ----------
// recordings：録音1件ごとの情報と音声  chunks：録音中に数秒ごとに保存する音声の切れはし（途中で落ちても復元できるように）
let dbPromise;
function db() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open("lecture-recorder", 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore("recordings", { keyPath: "id" });
      d.createObjectStore("chunks", { autoIncrement: true }).createIndex("recId", "recId");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    let result;
    Promise.resolve(fn(t.objectStore(store))).then(r => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
  });
}
const reqP = req => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
const getRec = id => tx("recordings", "readonly", s => reqP(s.get(id)));
const putRec = rec => tx("recordings", "readwrite", s => { s.put(rec); });
const allRecs = () => tx("recordings", "readonly", s => reqP(s.getAll()));
const deleteRec = id => tx("recordings", "readwrite", s => { s.delete(id); });
const addChunk = (recId, blob) => tx("chunks", "readwrite", s => { s.add({ recId, blob }); });
async function takeChunks(recId) {
  // その録音の切れはしを全部取り出して1つの音声にまとめ、切れはしは消す
  return tx("chunks", "readwrite", async s => {
    const idx = s.index("recId");
    const keys = await reqP(idx.getAllKeys(recId));
    const vals = await reqP(idx.getAll(recId));
    keys.forEach(k => s.delete(k));
    return vals.map(v => v.blob);
  });
}

// ---------- 設定 ----------
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const settings = {
  get keepDays() { return Number(localStorage.getItem("keepDays")) || 30; },
  set keepDays(v) { localStorage.setItem("keepDays", String(v)); },
  get prompt() { return localStorage.getItem("prompt") || DEFAULT_PROMPT; },
  get autoSend() { return localStorage.getItem("autoSend") !== "0"; },
  set autoSend(v) { localStorage.setItem("autoSend", v ? "1" : "0"); },
  set prompt(v) { localStorage.setItem("prompt", v); },
  // 録音中に画面をつけたままにするか。iPhone は画面が消えると録音が止まるので最初からオン、Android は電池のためにオフ
  get screenOn() { const v = localStorage.getItem("screenOn"); return v === null ? IS_IOS : v === "1"; },
  set screenOn(v) { localStorage.setItem("screenOn", v ? "1" : "0"); },
};

// ---------- 小物 ----------
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(toast.id); toast.id = setTimeout(() => t.classList.remove("show"), 2500);
}
const pad = n => String(n).padStart(2, "0");
const hms = sec => `${pad(Math.floor(sec / 3600))}:${pad(Math.floor(sec / 60) % 60)}:${pad(Math.floor(sec % 60))}`;
const ymd = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const mb = bytes => (bytes / 1024 / 1024).toFixed(1) + "MB";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const DAY = 86400000;

function pickMime() {
  // Android の Chrome は webm、iPhone の Safari は mp4 になることが多い
  const list = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"];
  return list.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";
}
const extOf = mime => mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";
const fileNameOf = rec => `${ymd(rec.createdAt)}_${(rec.subject || "授業").replace(/[\\/:*?"<>|\s]/g, "_")}.${extOf(rec.mime)}`;

// ---------- 録音 ----------
// ---------- 録音の経過メモ（止まった原因を調べるため） ----------
// 録音中の出来事（開始・一時停止・画面が裏に回った・マイクが止められた など）を時刻つきで残す
const hm = t => new Date(t).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
function recLog(id, ev) {
  if (!id) return;
  const key = "recLog:" + id;
  const log = JSON.parse(localStorage.getItem(key) || "[]");
  log.push([Date.now(), ev]);
  localStorage.setItem(key, JSON.stringify(log.slice(-300)));
}
// 経過メモを記録に移す（録音が終わったとき・復元したとき）
function moveLog(rec) {
  const key = "recLog:" + rec.id;
  const log = JSON.parse(localStorage.getItem(key) || "[]");
  rec.log = [...(rec.log || []), ...log].slice(-500);
  localStorage.removeItem(key);
}
const LOG_LABEL = { start: "録音開始", cont: "続きの録音を開始", pause: "一時停止", resume: "再開", hidden: "画面が裏に回った（画面オフ・ほかのアプリ）", visible: "画面に戻った", mute: "マイクの音が止められた", unmute: "マイクの音が戻った", ended: "マイクが止められた", error: "録音エラー", stop: "停止して保存", lost: "アプリが閉じられた（スマホに止められた可能性）" };
// 改善案を送るときに添える「いちばん新しい録音」の要約（画面に出している一覧から作る）
window.lastRecSummary = () => {
  const r = state.lastRecs?.[0]; if (!r) return "";
  const err = (state.lastRecs || []).find(x => x.sendError && sendSummary(x).unsent);
  return `${ymd(r.createdAt)}・${hms(r.durationSec)}・${(r.more || []).length + 1}回・復元${r.recovered ? "あり" : "なし"}\n` + logText(r)
    + (err ? `\n【送れなかった理由（${err.subject}）】${err.sendError.msg}` : "");
};
function logText(rec) {
  return (rec.log || []).map(([t, ev]) => `${ymd(t).slice(5)} ${hm(t)} ${LOG_LABEL[ev.split(":")[0]] || ev}${ev.includes(":") ? "（" + ev.split(":").slice(1).join(":") + "）" : ""}`).join("\n");
}

// contId を渡すと、その記録に「続きの録音」を足す（アプリを閉じたあとでも再開できる）
async function startRecording(contId) {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    alert("このブラウザは録音に対応していません。Chrome（Android）か Safari（iPhone）で開いてください。"); return;
  }
  let stream;
  try {
    // 教室の後ろからでも声を拾いやすいよう、音量の自動調整は使う
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    alert("マイクを使う許可が必要です。ブラウザの設定でマイクを許可してください。\n" + e.message); return;
  }
  const mime = pickMime();
  // 32kbps のモノラル：90分でおよそ20MB。声の聞き取りには十分な音質
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : { audioBitsPerSecond: 32000 });
  let rec, subject;
  if (contId) {
    // 続きの録音：前の録音はそのまま残し、新しい分は「その2」「その3」…として同じ記録に足す
    rec = await getRec(contId);
    if (!rec) { stream.getTracks().forEach(t => t.stop()); return; }
    Object.assign(rec, { status: "recording", cont: { mime: recorder.mimeType || mime || "audio/webm" } });
    delete rec.recovered;
    subject = rec.subject;
    setSubjectUI(rec.subject); $("memo").value = rec.memo || "";
    await putRec(rec);
  } else {
    subject = currentSubject();
    rec = {
      id: "r" + Date.now(), createdAt: Date.now(), subject, memo: $("memo").value.trim(),
      mime: recorder.mimeType || mime || "audio/webm", status: "recording",
      durationSec: 0, size: 0, audio: null, audioDeletedAt: null, keep: false, note: "", noteUpdatedAt: null,
      photos: [], audioSent: null, more: [],
    };
    await putRec(rec);
  }
  if (subject) rememberSubject(subject);
  hideResume();
  recLog(rec.id, contId ? "cont" : "start");
  // 同じ録音を、別の画面（アプリを2つ開いたときなど）が「途中で止まった録音」とまちがえて片付けないように、鍵をかけておく
  navigator.locks?.request("rec-" + rec.id, () => new Promise(res => { state.releaseLock = res; }));

  // 切れはしの保存は順番に行い、停止したときは全部の保存が終わってからまとめる
  state.saving = Promise.resolve();
  recorder.ondataavailable = e => {
    if (!e.data || !e.data.size) return;
    const sec = Math.round(elapsed()); // アプリが閉じられたときに、どこまで録れたかを覚えておく
    state.saving = state.saving.then(() => addChunk(rec.id, e.data)).then(() => {
      localStorage.setItem("recSec:" + rec.id, String(sec));
      localStorage.setItem("recLast:" + rec.id, String(Date.now())); // 最後に保存できた時刻
    });
  };
  recorder.onstop = () => finishRecording(rec.id);
  // スマホの都合（電話・画面ロックなど）でマイクが止められたら、そこまでの分を保存する
  recorder.onerror = e => { recLog(rec.id, "error:" + (e.error?.name || "")); interrupted("録音中にエラーが起きました"); };
  stream.getAudioTracks().forEach(t => {
    t.addEventListener("ended", () => { recLog(rec.id, "ended"); interrupted("マイクが止められました"); });
    t.addEventListener("mute", () => recLog(rec.id, "mute"));
    t.addEventListener("unmute", () => recLog(rec.id, "unmute"));
  });
  recorder.start(10000); // 10秒ごとに切れはしを保存する（書き込みの回数をへらして電池を節約）

  Object.assign(state, { recorder, stream, recId: rec.id, startedAt: Date.now(), elapsedBefore: 0, baseSec: contId ? rec.durationSec || 0 : 0 });
  startTimer();
  startMeter(stream);
  if (settings.screenOn) await keepScreenOn();
  navigator.storage?.persist?.(); // ブラウザが勝手に保存データを消さないようにお願いする
  setRecUI("recording");
}

function elapsed() {
  return state.elapsedBefore + (state.recorder?.state === "recording" ? (Date.now() - state.startedAt) / 1000 : 0);
}
function tick() { $("timer").textContent = hms((state.baseSec || 0) + elapsed()); }
// 時計の表示は画面が見えているときだけ動かす（裏にいるあいだは止めて電池を節約。録音は続く）
function startTimer() { stopTimer(); if (!document.hidden) { tick(); state.timerId = setInterval(tick, 1000); } }
function stopTimer() { clearInterval(state.timerId); state.timerId = null; }
// 録音が外から止められたとき：そこまでの分を保存して、戻ってきたときに知らせる
function interrupted(reason) {
  if (!state.recorder || state.stopping) return;
  state.stopping = true;
  localStorage.setItem("interruptMsg", `${reason}。そこまでの録音（${hms(elapsed())}）は保存しました。`);
  stopRecording();
  if (!document.hidden) showInterrupt();
}
function showInterrupt() {
  const m = localStorage.getItem("interruptMsg"); if (!m) return;
  localStorage.removeItem("interruptMsg");
  alert(m + (IS_IOS ? "\n\niPhone では、画面を消したりほかのアプリに切りかえたりすると録音が止まります。設定の「録音中は画面をつけたままにする」をオンにしてください。" : ""));
}

function togglePause() {
  const r = state.recorder; if (!r) return;
  if (r.state === "recording") {
    state.elapsedBefore = elapsed();
    recLog(state.recId, "pause");
    r.requestData(); // 一時停止の前に、そこまでの分を保存しておく（このままアプリを閉じても消えない）
    r.pause(); setRecUI("paused");
  } else if (r.state === "paused") {
    state.startedAt = Date.now(); r.resume(); setRecUI("recording"); recLog(state.recId, "resume");
  }
}

function stopRecording() {
  const r = state.recorder; if (!r) return;
  recLog(state.recId, "stop");
  state.elapsedBefore = elapsed();
  if (r.state !== "inactive") r.stop();
  state.stream.getTracks().forEach(t => t.stop());
  stopTimer();
  stopMeter();
  releaseScreen();
  setRecUI("saving");
}

async function finishRecording(recId) {
  // 最後の切れはしの保存が終わるのを待ってからまとめる
  await state.saving;
  const rec = await getRec(recId);
  const parts = await takeChunks(recId);
  const sec = Math.round(state.recId === recId ? state.elapsedBefore : Number(localStorage.getItem("recSec:" + recId)) || 0);
  // 念のため：前の録音が入っているのに「続き」の印がなければ、上書きせずに続きとして足す
  if (rec.audio && !rec.cont) rec.cont = { mime: rec.mime };
  if (parts.length) addSegment(rec, parts, sec); else { delete rec.cont; rec.status = "done"; }
  moveLog(rec);
  await putRec(rec);
  localStorage.removeItem("recSec:" + recId); localStorage.removeItem("recLast:" + recId);
  state.releaseLock?.(); state.releaseLock = null;
  Object.assign(state, { recorder: null, stream: null, recId: null, stopping: false });
  setRecUI("idle");
  $("timer").textContent = hms(0);
  toast(`保存しました（合計 ${hms(rec.durationSec)}）`);
  state.openId = rec.id;
  await render();
  // ログイン中で「自動で送る」がオンなら、そのままノートブックへ送る
  await state.signingIn; // 停止ボタンを押したときに始めたログインが終わるのを待つ
  state.signingIn = null;
  if (settings.autoSend && Notebook.isConfigured() && Notebook.isSignedIn()) sendToNotebook(rec.id, false);
}

// 録音の切れはしを1本の音声にまとめて記録に入れる。続きの録音なら「その2」以降として足す
function addSegment(rec, parts, sec) {
  if (rec.cont) {
    const blob = new Blob(parts, { type: rec.cont.mime });
    (rec.more = rec.more || []).push({ id: "s" + Date.now(), audio: blob, mime: rec.cont.mime, size: blob.size, durationSec: sec, sent: null });
    rec.durationSec = (rec.durationSec || 0) + sec;
    delete rec.cont;
  } else {
    const blob = new Blob(parts, { type: rec.mime });
    Object.assign(rec, { audio: blob, size: blob.size, durationSec: sec });
  }
  rec.noAudio = false;
  rec.status = "done";
}
// 録音画面の「前回の続きを録音」の案内
function showResume(rec) {
  $("resumeText").textContent = `前回の録音が途中で止まっています（${rec.subject || "科目なし"}${rec.memo ? "｜" + rec.memo : ""}・${hms(rec.durationSec)}まで保存済み${rec.lostAt ? "。" + hm(rec.lostAt) + "ごろにアプリが閉じられたようです" : ""}）`;
  // 画面オフのあいだにスマホに止められた可能性が高いときは、画面をつけたままにする設定をすすめる
  $("resumeTip").hidden = settings.screenOn;
  $("resumeBox").dataset.id = rec.id; $("resumeBox").hidden = false;
}
$("resumeScreenOn").addEventListener("click", () => {
  settings.screenOn = true; $("screenOn").checked = true; $("resumeTip").hidden = true;
  toast("録音中は画面をつけたままにします");
});
function hideResume() { $("resumeBox").hidden = true; }
$("resumeBtn").addEventListener("click", () => { if (!state.recorder) startRecording($("resumeBox").dataset.id); });
$("resumeClose").addEventListener("click", hideResume);
// 科目の選択欄に、指定の科目を出す（一覧になければ「その他」に入れる）
function setSubjectUI(s) {
  const sel = $("subjectSelect");
  if (!s) sel.value = "";
  else if (subjects().includes(s)) sel.value = s;
  else { sel.value = OTHER; $("subject").value = s; }
  $("subject").hidden = sel.value !== OTHER;
}

// アプリが途中で閉じた・落ちた録音を、保存済みの切れはしから復元する
async function recoverUnfinished() {
  const held = new Set(((await navigator.locks?.query?.())?.held || []).map(l => l.name));
  for (const rec of await allRecs()) {
    if (rec.status !== "recording") continue;
    if (held.has("rec-" + rec.id)) continue; // 別の画面でいま録音中のものはさわらない
    const parts = await takeChunks(rec.id);
    const sec = Number(localStorage.getItem("recSec:" + rec.id)) || parts.length * 10;
    const last = Number(localStorage.getItem("recLast:" + rec.id)) || 0;
    localStorage.removeItem("recSec:" + rec.id); localStorage.removeItem("recLast:" + rec.id);
    if (last) { recLog(rec.id, "lost:最後に保存できたのは " + hm(last)); rec.lostAt = last; }
    moveLog(rec);
    if (rec.audio && !rec.cont && parts.length) rec.cont = { mime: rec.mime };
    if (!parts.length) {
      const cont = !!rec.cont; delete rec.cont;
      // 続きの録音で何も残っていなければ、前の分だけの記録に戻す
      if (cont) { rec.status = "done"; await putRec(rec); continue; }
      // 音声が1つも残っていなくても、写真があれば「写真だけの記録」として残す
      if ((rec.photos || []).length) { Object.assign(rec, { status: "done", noAudio: true }); await putRec(rec); }
      else await deleteRec(rec.id);
      continue;
    }
    addSegment(rec, parts, sec);
    rec.recovered = true;
    await putRec(rec);
    showResume(rec);
  }
}

function setRecUI(mode) {
  const btn = $("recBtn"), pause = $("pauseBtn"), st = $("status");
  btn.disabled = mode === "saving";
  btn.classList.toggle("recording", mode === "recording" || mode === "paused");
  btn.textContent = mode === "idle" ? "録音開始" : mode === "saving" ? "保存中…" : "停止して保存";
  pause.disabled = !(mode === "recording" || mode === "paused");
  pause.textContent = mode === "paused" ? "再開" : "一時停止";
  // 科目とメモは録音中でも変えられる（変えた内容は、いま録音中の記録にすぐ反映する）
  $("subject").disabled = $("subjectSelect").disabled = $("memo").disabled = mode === "saving";
  $("photoBtn").textContent = mode === "idle" ? "📷 写真だけ記録" : "📷 板書を撮る";
  if (mode === "idle") $("photoCount").textContent = "";
  st.textContent = {
    idle: "録音してよいか、先生の許可を取ってから使いましょう。",
    recording: settings.screenOn ? "● 録音中：画面はつけたまま、明るさを下げて置いておきましょう。" : "● 録音中：画面を消しても、ほかのアプリを使っても録音は続きます。",
    paused: "一時停止中",
    saving: "保存しています…",
  }[mode];
}

// 設定でオンのときだけ、録音中に画面をつけたままにする（画面は電池をいちばん使うので、Android ではオフがおすすめ）
async function keepScreenOn() {
  try { state.wakeLock = await navigator.wakeLock?.request("screen"); } catch (e) { /* 対応していない端末は何もしない */ }
}
function releaseScreen() { state.wakeLock?.release?.(); state.wakeLock = null; }
// アプリが裏に回ったら、表示のための処理（時計・音量メーター）を止める。録音そのものは続く
document.addEventListener("visibilitychange", () => {
  if (state.recId) recLog(state.recId, document.hidden ? "hidden" : "visible");
  if (document.hidden) {
    stopTimer(); state.audioCtx?.suspend?.();
    // 裏に回ったら、そこまでの分をすぐ保存する（このままアプリを閉じられても、続きから録れる）
    if (state.recorder?.state === "recording") try { state.recorder.requestData(); } catch {}
  } else {
    if (state.recorder) {
      if (state.stream?.getAudioTracks().some(t => t.readyState === "ended")) interrupted("画面が消えている間にマイクが止められました");
      else { startTimer(); state.audioCtx?.resume?.(); if (settings.screenOn) keepScreenOn(); }
    }
    showInterrupt();
  }
});
window.addEventListener("beforeunload", e => { if (state.recorder) { e.preventDefault(); e.returnValue = ""; } });

// 声を拾えているか確かめる音量メーター
function startMeter(stream) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const an = ctx.createAnalyser(); an.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    state.audioCtx = ctx;
    // 1秒に8回だけ更新する（毎フレームより電池にやさしい）。裏にいるあいだは更新しない
    (function loop() {
      if (state.audioCtx !== ctx) return;
      if (!document.hidden) {
        an.getByteTimeDomainData(buf);
        let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        $("level").style.width = Math.min(100, peak / 128 * 250) + "%";
      }
      setTimeout(loop, 125);
    })();
  } catch (e) { /* メーターが出なくても録音はできる */ }
}
function stopMeter() { state.audioCtx?.close(); state.audioCtx = null; $("level").style.width = "0"; }

// ---------- 科目の候補 ----------
// 設定で登録した科目の一覧（並び順はそのまま、選ぶ画面の順番になる）
const OTHER = "__other__";
function subjects() { try { return JSON.parse(localStorage.getItem("subjects")) || []; } catch { return []; } }
function saveSubjects(list) { localStorage.setItem("subjects", JSON.stringify([...new Set(list.map(s => s.trim()).filter(Boolean))])); fillSubjects(); }
// 「その他」で入力した科目や、あとから直した科目は、一覧の最後に自動で登録する
function rememberSubject(s) {
  if (!s || subjects().includes(s)) return;
  // 「その他」で入力していた科目なら、登録したあとはその科目を選んだ状態にする
  if ($("subjectSelect").value === OTHER && $("subject").value.trim() === s) {
    localStorage.setItem("lastSubject", s); $("subjectSelect").value = ""; $("subject").value = "";
  }
  saveSubjects([...subjects(), s]);
}
// 録音画面で選ばれている科目
function currentSubject() {
  const v = $("subjectSelect").value;
  return v === OTHER ? $("subject").value.trim() : v;
}
function fillSubjects() {
  const list = subjects();
  $("subjectList").innerHTML = list.map(s => `<option value="${esc(s)}">`).join("");
  const sel = $("subjectSelect");
  const keep = sel.value || localStorage.getItem("lastSubject") || "";
  sel.innerHTML = `<option value="">（科目を選ぶ）</option>` + list.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join("") + `<option value="${OTHER}">＋ その他（入力する）</option>`;
  sel.value = list.includes(keep) || keep === OTHER ? keep : "";
  $("subject").hidden = sel.value !== OTHER;
  renderSubjectManager();
}
$("subjectSelect").addEventListener("change", () => {
  const v = $("subjectSelect").value;
  localStorage.setItem("lastSubject", v);
  $("subject").hidden = v !== OTHER;
  if (v === OTHER) $("subject").focus(); else updateCurrentRec();
});
// 録音中（または一時停止中）に科目・メモを変えたら、その録音の記録を書きかえる
async function updateCurrentRec() {
  if (!state.recId) return;
  const subject = currentSubject(), memo = $("memo").value.trim(); // 先に読んでおく（このあと画面が変わることがある）
  const rec = await getRec(state.recId); if (!rec) return;
  if (rec.subject === subject && rec.memo === memo) return;
  if (rec.subject !== subject) { rec.subject = subject; delete rec.notebook; } // 送り先のノートブックも新しい科目のものにする
  rec.memo = memo;
  await putRec(rec);
  render();
}
$("memo").addEventListener("change", updateCurrentRec);
$("subject").addEventListener("change", () => {
  const v = $("subject").value.trim();
  updateCurrentRec().then(() => { if (state.recId && v) rememberSubject(v); });
});
function renderSubjectManager() {
  const list = subjects();
  $("subjectManager").innerHTML = list.length
    ? list.map((s, i) => `<div class="subj-row"><span>${esc(s)}</span>
        <button data-sact="up" data-i="${i}" ${i ? "" : "disabled"} title="上へ">↑</button>
        <button data-sact="del" data-i="${i}" class="danger" title="削除">✕</button></div>`).join("")
    : `<p class="hint">まだ登録されていません。</p>`;
}
$("subjectManager").addEventListener("click", e => {
  const b = e.target.closest("[data-sact]"); if (!b) return;
  const list = subjects(), i = Number(b.dataset.i);
  if (b.dataset.sact === "up" && i > 0) [list[i - 1], list[i]] = [list[i], list[i - 1]];
  if (b.dataset.sact === "del") {
    if (!confirm(`「${list[i]}」を科目の一覧から外します（記録やノートブックは消えません）。よろしいですか？`)) return;
    list.splice(i, 1);
  }
  saveSubjects(list);
});
function addSubjectFromInput() {
  const v = $("newSubject").value.trim(); if (!v) return;
  if (subjects().includes(v)) { toast("もう登録されています"); return; }
  saveSubjects([...subjects(), v]); $("newSubject").value = ""; toast(`「${v}」を登録しました`);
}
$("addSubject").addEventListener("click", addSubjectFromInput);
$("newSubject").addEventListener("keydown", e => { if (e.key === "Enter") addSubjectFromInput(); });
// NotebookLM にあるノートブックの名前を、科目として取り込む
$("importNotebooks").addEventListener("click", async () => {
  try {
    if (!Notebook.isConfigured()) return alert("ノートブック連携の準備がまだです。");
    if (!Notebook.isSignedIn()) { await Notebook.signIn(); renderAccount(); }
    const nbs = await Notebook.listNotebooks();
    const map = JSON.parse(localStorage.getItem("notebooks") || "{}");
    nbs.forEach(n => { if (n.displayName && !map[n.displayName]) map[n.displayName] = n.name; });
    localStorage.setItem("notebooks", JSON.stringify(map));
    const names = nbs.map(n => (n.displayName || "").trim())
      .filter(t => t && !/^無題|^Untitled|（テスト）$/.test(t) && !subjects().includes(t));
    if (!names.length) return toast("新しく取り込めるノートブックはありません");
    if (!confirm(`次の${names.length}件を科目として登録します。\n\n・${names.join("\n・")}\n\n（いらないものは、あとで ✕ で外せます）`)) return;
    saveSubjects([...subjects(), ...names]);
    toast(`${names.length}件の科目を登録しました`);
  } catch (e) { alert("取り込めませんでした。\n" + e.message); }
});

// ---------- 自動削除 ----------
async function autoDelete() {
  const limit = Date.now() - settings.keepDays * DAY;
  let n = 0;
  for (const rec of await allRecs()) {
    if (rec.keep || rec.status !== "done" || rec.createdAt >= limit) continue;
    const photos = (rec.photos || []).filter(p => p.blob);
    const more = (rec.more || []).filter(m => m.audio);
    if (!rec.audio && !photos.length && !more.length) continue;
    if (rec.audio || more.length) { rec.audio = null; rec.audioDeletedAt = Date.now(); }
    more.forEach(m => { m.audio = null; });
    photos.forEach(p => { p.blob = null; p.deletedAt = Date.now(); });
    await putRec(rec); n++;
  }
  if (n) toast(`${settings.keepDays}日をすぎた音声・写真を${n}件分消しました（メモは残っています）`);
}

// ---------- Gemini へ渡す ----------
function promptFor(rec) {
  return settings.prompt.replaceAll("{科目}", rec.subject || "未入力").replaceAll("{日付}", ymd(rec.createdAt)).replaceAll("{メモ}", rec.memo || "なし");
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy"); ta.remove(); return ok;
  }
}
async function shareToGemini(rec) {
  // 指示文は共有で一緒に渡らないことがあるので、先にコピーしておく（Gemini の入力欄に貼り付ける）
  await copyText(promptFor(rec));
  const file = new File([rec.audio], fileNameOf(rec), { type: rec.mime.split(";")[0] });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: fileNameOf(rec) });
      toast("指示文をコピー済み：Gemini の入力欄に貼り付けて送ってください");
    } catch (e) {
      if (e.name !== "AbortError") alert("共有できませんでした：" + e.message);
    }
  } else {
    // 共有に対応していない場合（PCなど）：音声ファイルを保存して Gemini を開く
    downloadBlob(rec.audio, fileNameOf(rec));
    window.open("https://gemini.google.com/app", "_blank");
    toast("音声を保存し、指示文をコピーしました。Gemini に音声を添付して貼り付けてください");
  }
}
function downloadBlob(blob, name) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// ---------- 写真 ----------
// スマホの写真は大きい（3〜5MB）ので、長い辺を2000pxまでに縮めて JPEG にする（板書の文字は十分読める）
async function shrinkImage(file) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.85));
    return blob || file;
  } catch { return file; }
}
async function addPhotos(recId, files) {
  if (!files.length) return;
  const rec = await getRec(recId);
  rec.photos = rec.photos || [];
  for (const f of files) {
    const blob = await shrinkImage(f);
    rec.photos.push({ id: "p" + Date.now() + Math.random().toString(36).slice(2, 6), blob, mime: blob.type || "image/jpeg", size: blob.size, addedAt: Date.now(), sent: null });
  }
  await putRec(rec);
  toast(`写真を${files.length}枚追加しました`);
  if (rec.status === "done") {
    await render();
    if (settings.autoSend && Notebook.isConfigured() && Notebook.isSignedIn()) sendToNotebook(recId, false);
  } else await updateRecPhotoCount();
}
async function updateRecPhotoCount() {
  const rec = state.recId && await getRec(state.recId);
  $("photoCount").textContent = rec?.photos?.length ? `この授業の写真：${rec.photos.length}枚` : "";
}
// 「📷 写真」ボタン：録音中ならその授業に、録音していないときは「写真だけの記録」を作って追加する
let photoTarget = null;
$("photoBtn").addEventListener("click", () => { photoTarget = null; $("photoInput").click(); });
$("photoInput").addEventListener("change", async e => {
  const files = [...e.target.files]; e.target.value = "";
  if (!files.length) return;
  let id = photoTarget || state.recId;
  if (!id) {
    const subject = currentSubject();
    const rec = { id: "r" + Date.now(), createdAt: Date.now(), subject, memo: $("memo").value.trim(), mime: "", status: "done", noAudio: true,
      durationSec: 0, size: 0, audio: null, audioDeletedAt: null, keep: false, note: "", noteUpdatedAt: null, photos: [], audioSent: null };
    await putRec(rec);
    if (subject) rememberSubject(subject);
    id = rec.id; state.openId = id;
  }
  addPhotos(id, files);
});

// ---------- 録音ファイルの取り込み（スマホの録音アプリで録ったもの） ----------
const AUDIO_TYPES = { m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", mp3: "audio/mpeg", amr: "audio/amr", "3gp": "audio/3gpp", "3ga": "audio/3gpp", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", webm: "audio/webm", flac: "audio/flac" };
const extOfName = n => (n.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
// 音声ファイルの長さ（秒）を調べる。わからなければ 0
function audioLength(file) {
  return new Promise(res => {
    const a = new Audio(), u = URL.createObjectURL(file);
    const done = v => { URL.revokeObjectURL(u); res(Number.isFinite(v) ? Math.round(v) : 0); };
    a.preload = "metadata";
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 8000);
    a.src = u;
  });
}
// targetId を渡すと、新しい記録は作らず、その授業の記録に「その2」「その3」…として足す
async function importAudio(files, targetId) {
  if (targetId) return addAudioTo(targetId, files);
  let last = null, big = 0;
  for (const f of files) {
    const ext = extOfName(f.name);
    const mime = mimeOfFile(f);
    if (!mime) { alert(`「${f.name}」は音声ファイルではないようです。`); continue; }
    const subject = currentSubject();
    const rec = {
      id: "r" + Date.now() + Math.floor(Math.random() * 1000), createdAt: f.lastModified || Date.now(), subject, memo: $("memo").value.trim(),
      mime, status: "done", imported: f.name, durationSec: await audioLength(f), size: f.size,
      audio: new Blob([f], { type: mime }), audioDeletedAt: null, keep: false, note: "", noteUpdatedAt: null,
      photos: [], audioSent: null, more: [],
    };
    if (f.size > Notebook.MAX_RELAY) big++;
    await putRec(rec);
    if (subject) rememberSubject(subject);
    last = rec;
  }
  if (!last) return;
  state.openId = last.id;
  await render();
  toast(`${files.length}件の録音を取り込みました`);
  if (big) alert(`${big}件のファイルが大きいため（35MBより大きい）、ノートブックに送れません。録音アプリの音質を「標準」や「低」にして録ると送れるようになります。`);
  if (!last.subject) alert("科目が決まっていません。取り込んだ記録を開いて「科目」を選ぶと、ノートブックに送れます。");
  else if (settings.autoSend && Notebook.isConfigured() && Notebook.isSignedIn()) for (const f of [last]) sendToNotebook(f.id, false);
}
function mimeOfFile(f) {
  return (f.type && f.type.startsWith("audio/") ? f.type : AUDIO_TYPES[extOfName(f.name)]) || (f.type === "video/mp4" ? "audio/mp4" : "");
}
// すでにある授業の記録に、録音ファイルを足す（録音した時刻の順に並べる）
async function addAudioTo(recId, files) {
  const list = [];
  for (const f of [...files].sort((a, b) => (a.lastModified || 0) - (b.lastModified || 0))) {
    const mime = mimeOfFile(f);
    if (!mime) { alert(`「${f.name}」は音声ファイルではないようです。`); continue; }
    list.push({ f, mime, sec: await audioLength(f) });
  }
  if (!list.length) return;
  const rec = await getRec(recId); if (!rec) return;
  let big = 0;
  for (const { f, mime, sec } of list) {
    if (f.size > Notebook.MAX_RELAY) big++;
    const blob = new Blob([f], { type: mime });
    // まだ音声が1つもない記録（写真だけの記録など）なら、1本目として入れる
    if (!rec.audio && !rec.audioSent && !rec.audioDeletedAt) {
      Object.assign(rec, { audio: blob, mime, size: f.size, imported: f.name, noAudio: false });
      rec.durationSec = (rec.durationSec || 0) + sec;
    } else {
      (rec.more = rec.more || []).push({ id: "s" + Date.now() + Math.floor(Math.random() * 1000), audio: blob, mime, size: f.size, durationSec: sec, sent: null, imported: f.name });
      rec.durationSec = (rec.durationSec || 0) + sec;
    }
  }
  await putRec(rec);
  state.openId = recId;
  await render();
  toast(`${list.length}件の録音をこの授業に追加しました`);
  if (big) alert(`${big}件のファイルが大きいため（35MBより大きい）、ノートブックに送れません。録音アプリの音質を「標準」や「低」にして録ると送れるようになります。`);
  if (rec.subject && settings.autoSend && Notebook.isConfigured() && Notebook.isSignedIn()) sendToNotebook(recId, false);
}
let audioTarget = null;
$("importBtn").addEventListener("click", () => { audioTarget = null; $("audioInput").click(); });
$("audioInput").addEventListener("change", e => {
  const files = [...e.target.files]; e.target.value = "";
  const target = audioTarget; audioTarget = null;
  if (files.length) importAudio(files, target);
});
// 録音アプリの「共有」から届いたファイルを取り込む
async function takeShared() {
  if (!new URLSearchParams(location.search).has("shared") || !window.caches) return;
  history.replaceState(null, "", location.pathname);
  const box = await caches.open("shared-files");
  const files = [];
  for (const req of await box.keys()) {
    const res = await box.match(req);
    const blob = await res.blob();
    files.push(new File([blob], decodeURIComponent(res.headers.get("X-File-Name") || "録音"), { type: res.headers.get("Content-Type") || "", lastModified: Number(res.headers.get("X-Last-Modified")) || Date.now() }));
    await box.delete(req);
  }
  if (files.length) await importAudio(files);
}

// 取り込んだ録音は、ノートブックで読み込みが終わったら（ACTIVE）この端末のコピーを消す。元のファイルは録音アプリに残っている
async function dropImportedCopy(rec) {
  let changed = false;
  if (rec.keep) return false;
  if (rec.imported && rec.audio && rec.audioSent?.state === "ACTIVE") {
    rec.audio = null; rec.audioDeletedAt = Date.now(); changed = true;
  }
  // あとから足した録音ファイルも同じように消す
  for (const m of rec.more || []) {
    if (m.imported && m.audio && m.sent?.state === "ACTIVE") { m.audio = null; changed = true; }
  }
  return changed;
}

// ---------- ノートブックへ送る ----------
const displayBase = rec => `${ymd(rec.createdAt)} ${rec.memo || rec.subject || "授業"}`.slice(0, 200);
const sending = new Set();

// まだ送っていない録音・写真を、その科目のノートブックへ送る。interactive=true のときは必要ならログイン画面を出す
async function sendToNotebook(recId, interactive) {
  if (sending.has(recId)) return;
  // 科目ごとのノートブックに振り分けるので、科目が決まっていない記録は送らない（別の科目に混ざるのを防ぐ）
  const target = await getRec(recId);
  if (!target?.subject?.trim()) {
    if (interactive) { alert("科目が決まっていません。この記録の「科目」を選んでから送ってください。"); state.openId = recId; render(); }
    return;
  }
  if (!Notebook.isConfigured()) { alert("ノートブック連携の準備がまだです。設定の説明を見てください。"); return; }
  sending.add(recId); render();
  let sentCount = 0;
  try {
    if (!Notebook.isSignedIn()) {
      if (!interactive) return;
      await Notebook.signIn();
      renderAccount();
    }
    let rec = await getRec(recId);
    const nbName = await Notebook.notebookFor(rec.subject);
    rec.notebook = nbName; await putRec(rec);
    // 1つ送れなくても（大きすぎるファイルなど）、ほかのものは送る。送れなかった理由は記録に残す
    const errors = [];
    const tryUpload = async (label, blob, mime, name, setSent) => {
      try {
        const src = await Notebook.upload(nbName, blob, mime, name);
        rec = await getRec(recId); setSent(rec, { name: src.name, state: src.state || "PROCESSING", at: Date.now() }); await putRec(rec); sentCount++;
      } catch (e) {
        errors.push(`${label}：${e.message}`);
        if (e.status === 401 || /ログイン/.test(e.message)) throw e; // ログインが切れたら、残りも送れないのでやめる
      }
    };
    if (rec.audio && !rec.audioSent) {
      await tryUpload("録音", rec.audio, rec.mime.split(";")[0], `${displayBase(rec)} 録音.${(rec.imported && extOfName(rec.imported)) || extOf(rec.mime)}`, (r, s) => { r.audioSent = s; });
    }
    // 続きの録音・追加した録音（その2、その3…）
    for (const m of (rec.more || []).filter(m => m.audio && !m.sent)) {
      const no = rec.more.findIndex(x => x.id === m.id) + 2;
      await tryUpload(`録音その${no}`, m.audio, m.mime.split(";")[0], `${displayBase(rec)} 録音その${no}.${(m.imported && extOfName(m.imported)) || extOf(m.mime)}`, (r, s) => { const t = r.more.find(x => x.id === m.id); if (t) t.sent = s; });
    }
    for (const p of (rec.photos || []).filter(p => p.blob && !p.sent)) {
      const no = rec.photos.findIndex(x => x.id === p.id) + 1;
      await tryUpload(`写真${no}`, p.blob, p.mime, `${displayBase(rec)} 写真${no}.jpg`, (r, s) => { const t = r.photos.find(x => x.id === p.id); if (t) t.sent = s; });
    }
    rec = await getRec(recId);
    rec.sendError = errors.length ? { msg: errors.join("\n"), at: Date.now() } : null;
    await putRec(rec);
    if (errors.length) alert(`ノートブック「${rec.subject}」に${sentCount}件送りましたが、送れなかったものがあります。\n\n${errors.join("\n")}`);
    else toast(sentCount ? `ノートブック「${rec.subject}」に${sentCount}件送りました` : "送るものはありません（全部送信済み）");
  } catch (e) {
    const r = await getRec(recId);
    if (r) { r.sendError = { msg: e.message, at: Date.now() }; await putRec(r); }
    if (interactive) alert("ノートブックに送れませんでした。\n" + e.message);
    else toast("ノートブックに送れませんでした（記録を開くと理由が見られます）");
  } finally {
    sending.delete(recId);
    await render();
  }
  if (sentCount) {
    const r = await getRec(recId);
    if (r && await dropImportedCopy(r)) { await putRec(r); render(); toast("ノートブックに入ったので、取り込んだ録音のコピーをこの端末から消しました"); }
    watchProcessing(recId);
  }
}

// 送った資料の読み込み（PROCESSING）が終わるまで、ときどき確かめる
async function watchProcessing(recId) {
  for (let wait = 2000, total = 0; total < 180000; total += wait, wait = Math.min(wait * 1.5, 10000)) {
    await new Promise(r => setTimeout(r, wait));
    // アプリが裏にいるあいだは確かめない（戻ってきたら再開）
    if (document.hidden) await new Promise(r => document.addEventListener("visibilitychange", r, { once: true }));
    const rec = await getRec(recId); if (!rec) return;
    const items = [rec.audioSent, ...(rec.more || []).map(m => m.sent), ...(rec.photos || []).map(p => p.sent)].filter(s => s && s.state === "PROCESSING");
    if (!items.length) return;
    for (const s of items) {
      try { const r = await Notebook.sourceState(s.name); s.state = r.state || s.state; s.error = r.error; } catch { return; }
    }
    if (await dropImportedCopy(rec)) toast("ノートブックに入ったので、取り込んだ録音のコピーをこの端末から消しました");
    await putRec(rec); render();
  }
}

function sendSummary(rec) {
  const items = [];
  if (rec.audio || rec.audioSent) items.push(rec.audioSent);
  (rec.more || []).forEach(m => { if (m.audio || m.sent) items.push(m.sent); });
  (rec.photos || []).forEach(p => { if (p.blob || p.sent) items.push(p.sent); });
  const total = items.length, sent = items.filter(Boolean);
  return { total, sent: sent.length, unsent: total - sent.length,
    processing: sent.filter(s => s.state === "PROCESSING").length, failed: sent.filter(s => s.state === "FAILED").length };
}

// ---------- 一覧の表示 ----------
async function render() {
  updatePending();
  const recs = (await allRecs()).filter(r => r.status === "done").sort((a, b) => b.createdAt - a.createdAt);
  state.lastRecs = recs;
  const list = $("list");
  state.urls = state.urls || [];
  state.urls.forEach(u => URL.revokeObjectURL(u)); state.urls = [];
  if (!recs.length) { list.innerHTML = `<p class="empty">まだ記録はありません。</p>`; return; }
  list.innerHTML = recs.map(rec => {
    const left = Math.ceil((rec.createdAt + settings.keepDays * DAY - Date.now()) / DAY);
    const photos = rec.photos || [];
    const hasMedia = rec.audio || photos.some(p => p.blob) || (rec.more || []).some(m => m.audio);
    const sum = sendSummary(rec);
    const tags = [
      sending.has(rec.id) ? `<span class="tag">送信中…</span>`
        : sum.unsent && !rec.subject?.trim() ? `<span class="tag warn">科目を選んでください</span>`
        : sum.unsent && rec.sendError ? `<span class="tag warn">送れませんでした</span>`
        : !sum.total ? "" : sum.failed ? `<span class="tag warn">送信失敗${sum.failed}</span>`
        : sum.unsent ? `<span class="tag">未送信${sum.unsent}</span>`
        : sum.processing ? `<span class="tag">ノートブック処理中</span>` : `<span class="tag done">ノートブック送信済み</span>`,
      photos.length ? `<span class="tag">写真${photos.length}枚</span>` : "",
      !hasMedia ? (rec.audioDeletedAt || photos.some(p => p.deletedAt) ? `<span class="tag gone">音声・写真削除済み</span>` : "")
        : rec.keep ? `<span class="tag">残す</span>` : `<span class="tag ${left <= 3 ? "warn" : ""}">あと${Math.max(left, 0)}日で削除</span>`,
      rec.recovered ? `<span class="tag warn">復元</span>` : "",
      rec.imported ? `<span class="tag">取り込み</span>` : "",
    ].join("");
    return `<div class="item" data-id="${rec.id}">
      <div class="item-head" data-act="toggle">
        <div>
          <div class="item-title">${esc(rec.subject || "（科目なし）")}${rec.memo ? "｜" + esc(rec.memo) : ""}</div>
          <div class="item-meta">${ymd(rec.createdAt)}${rec.noAudio ? "・写真のみ" : "・" + hms(rec.durationSec)}${rec.audio ? "・" + mb(rec.size + (rec.more || []).reduce((a, m) => a + (m.audio ? m.size : 0), 0)) : ""}${rec.more?.length ? `・${rec.more.length + 1}回に分けて録音` : ""}</div>
        </div>
        <div style="text-align:right">${tags}</div>
      </div>
      ${state.openId === rec.id ? detailHtml(rec) : ""}
    </div>`;
  }).join("");
  const rec = state.openId && recs.find(r => r.id === state.openId);
  if (!rec) return;
  const audioEl = list.querySelector(".detail audio:not([data-seg])");
  if (rec.audio && audioEl) {
    const u = URL.createObjectURL(rec.audio); state.urls.push(u);
    audioEl.src = u; fixDuration(audioEl);
  }
  list.querySelectorAll(".detail audio[data-seg]").forEach(a => {
    const m = (rec.more || []).find(x => x.id === a.dataset.seg);
    if (m?.audio) { const u = URL.createObjectURL(m.audio); state.urls.push(u); a.src = u; fixDuration(a); }
  });
  list.querySelectorAll(".detail img[data-photo]").forEach(img => {
    const p = rec.photos.find(x => x.id === img.dataset.photo);
    if (p?.blob) { const u = URL.createObjectURL(p.blob); state.urls.push(u); img.src = u; }
  });
}

const stateLabel = s => !s ? "未送信" : s.state === "ACTIVE" ? "送信済み" : s.state === "FAILED" ? "失敗" : "処理中";

function detailHtml(rec) {
  const photos = rec.photos || [];
  const sum = sendSummary(rec);
  const nbName = rec.notebook || Notebook.notebookNameOf(rec.subject);
  const audioPart = rec.audio ? `
    <audio controls preload="metadata"></audio>
    <div class="item-meta">録音：${stateLabel(rec.audioSent)}${rec.audioSent?.error ? "（" + esc(rec.audioSent.error) + "）" : ""}</div>`
    : rec.noAudio ? "" : `<p class="hint">音声は${rec.audioDeletedAt ? ymd(rec.audioDeletedAt) + "に" : ""}この端末から削除済みです${rec.audioSent ? "（ノートブックには送ってあります）" : ""}${rec.imported ? "。元のファイル（" + esc(rec.imported) + "）は録音アプリに残っています" : ""}。</p>`;
  const morePart = (rec.more || []).map((m, i) => {
    const title = `${m.imported ? "追加した録音" : "続きの録音"}（その${i + 2}${m.imported ? "・" + esc(m.imported) : ""}・${hms(m.durationSec)}）`;
    return m.audio ? `
    <div class="item-meta" style="margin-top:8px">${title}：${stateLabel(m.sent)}${m.sent?.error ? "（" + esc(m.sent.error) + "）" : ""}</div>
    <audio controls preload="metadata" data-seg="${m.id}"></audio>`
      : `<div class="item-meta" style="margin-top:8px">${title}：この端末から消しました${m.sent ? "（ノートブックには送ってあります）" : ""}</div>`;
  }).join("");
  const photoPart = `<div class="photos">${photos.map((p, i) => p.blob
      ? `<figure><img data-photo="${p.id}" alt="写真${i + 1}"><figcaption>${stateLabel(p.sent)}<button class="mini" data-act="delPhoto" data-photo="${p.id}" title="この写真を削除">✕</button></figcaption></figure>`
      : `<figure class="gone"><div>削除済み</div><figcaption>${p.sent ? "送信済み" : ""}</figcaption></figure>`).join("")}
    <button class="addphoto" data-act="addPhoto">📷<br>写真を追加</button></div>`;
  const busy = sending.has(rec.id);
  return `<div class="detail">
    <div class="row">
      <div><label>科目（＝送り先のノートブック）</label><input data-field="subject" value="${esc(rec.subject)}" list="subjectList"></div>
      <div><label>メモ</label><input data-field="memo" value="${esc(rec.memo)}"></div>
    </div>
    ${audioPart}
    ${morePart}
    <div class="btns"><button data-act="resume">⏺ この授業の続きを録音</button><button data-act="addAudio">🎵 録音ファイルを追加</button></div>
    ${photoPart}
    <div class="btns">
      <button class="primary" data-act="send" ${busy || !sum.unsent ? "disabled" : ""}>${busy ? "送信中…" : sum.unsent ? `📤 ノートブックに送る（${sum.unsent}件）` : "📤 送信済み"}</button>
      ${nbName ? `<button data-act="openNb">📘 ノートブックを開く</button>` : ""}
    </div>
    ${rec.sendError && sum.unsent ? `<p class="hint" style="color:var(--rec);white-space:pre-wrap">前回送れなかった理由（${ymd(rec.sendError.at).slice(5)} ${hm(rec.sendError.at)}）：\n${esc(rec.sendError.msg)}</p>` : ""}
    ${sum.failed ? `<p class="hint" style="color:var(--rec)">送信に失敗したものがあります。「送り直す」で、もう一度送れます。</p><div class="btns"><button data-act="resendFailed">失敗したものを送り直す</button></div>` : ""}
    <details class="more">
      <summary>その他</summary>
      <div class="btns">
        ${rec.audio ? `<button data-act="download">音声を保存</button><button data-act="gemini">✨ Gemini アプリで開く</button>` : ""}
        ${rec.audio || photos.some(p => p.blob) || (rec.more || []).some(m => m.audio) ? `<button data-act="keep">${rec.keep ? "自動削除に戻す" : "音声・写真を残す"}</button>` : ""}
        <button class="danger" data-act="delete">この記録を削除</button>
      </div>
      ${rec.log?.length ? `<details style="margin-top:10px"><summary class="hint">録音の経過（止まったときの確認用）</summary><pre class="hint" style="white-space:pre-wrap;margin:6px 0">${esc(logText(rec))}</pre></details>` : ""}
      <label style="margin-top:10px">自分のメモ（この端末だけに保存）</label>
      <textarea data-field="note" placeholder="気づいたこと、先生の言葉、Gemini の結果など">${esc(rec.note)}</textarea>
      <div class="btns"><button data-act="copyNote">メモをコピー</button></div>
    </details>
  </div>`;
}

// MediaRecorder で作った webm は長さの情報が入っておらず、シークできないことがある。その対策
function fixDuration(audio) {
  audio.addEventListener("loadedmetadata", function once() {
    audio.removeEventListener("loadedmetadata", once);
    if (audio.duration === Infinity || isNaN(audio.duration)) {
      audio.currentTime = 1e101;
      audio.addEventListener("timeupdate", function back() { audio.removeEventListener("timeupdate", back); audio.currentTime = 0; });
    }
  });
}

// 一覧の中のボタン操作
$("list").addEventListener("click", async e => {
  const el = e.target.closest("[data-act]"); if (!el) return;
  const id = el.closest(".item").dataset.id;
  const act = el.dataset.act;
  if (act === "toggle") { state.openId = state.openId === id ? null : id; return render(); }
  // ファイルを選ぶ画面は、押した直後に開く（待ってから開くと、ブラウザに止められることがある）
  if (act === "addPhoto") { photoTarget = id; return $("photoInput").click(); }
  if (act === "addAudio") { audioTarget = id; return $("audioInput").click(); }
  const rec = await getRec(id);
  if (act === "send") sendToNotebook(id, true);
  if (act === "resume") {
    if (state.recorder) return toast("いまの録音を止めてから続きを録ってください");
    window.scrollTo({ top: 0, behavior: "smooth" }); startRecording(id);
  }
  if (act === "openNb") window.open(Notebook.openUrl(rec.notebook || Notebook.notebookNameOf(rec.subject)), "_blank");
  if (act === "delPhoto") {
    if (!confirm("この写真をこの端末から削除します（ノートブックに送ったものは消えません）。よろしいですか？")) return;
    rec.photos = rec.photos.filter(p => p.id !== el.dataset.photo); await putRec(rec); render();
  }
  if (act === "resendFailed") {
    if (rec.audioSent?.state === "FAILED") rec.audioSent = null;
    (rec.more || []).forEach(m => { if (m.sent?.state === "FAILED") m.sent = null; });
    (rec.photos || []).forEach(p => { if (p.sent?.state === "FAILED") p.sent = null; });
    await putRec(rec); sendToNotebook(id, true);
  }
  if (act === "gemini") shareToGemini(rec);
  if (act === "download") downloadBlob(rec.audio, fileNameOf(rec));
  if (act === "keep") { rec.keep = !rec.keep; await putRec(rec); render(); }
  if (act === "copyNote") { await copyText(rec.note || ""); toast("メモをコピーしました"); }
  if (act === "delete") {
    if (!confirm("この記録（音声・写真・メモ）をこの端末から削除します。元に戻せません（ノートブックに送ったものは残ります）。よろしいですか？")) return;
    await deleteRec(id); state.openId = null; render(); toast("削除しました");
  }
});
// 科目・メモの書きかえは自動で保存する
let saveTimer;
$("list").addEventListener("input", e => {
  const field = e.target.dataset.field; if (!field) return;
  const id = e.target.closest(".item").dataset.id, value = e.target.value;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const rec = await getRec(id); rec[field] = value;
    if (field === "note") rec.noteUpdatedAt = Date.now();
    if (field === "subject") rec.notebook = null; // 科目を変えたら、次に送るときは新しい科目のノートブックへ
    await putRec(rec);
    if (field === "subject" && value.trim()) rememberSubject(value.trim());
  }, 400);
});
$("list").addEventListener("change", e => { if (e.target.dataset.field && e.target.dataset.field !== "note") setTimeout(render, 500); });

// ---------- 設定 ----------
function renderAccount() {
  const box = $("nbAccount");
  if (!Notebook.isConfigured()) {
    box.innerHTML = `<p class="hint">準備がまだです。notebook-config.js に CLIENT_ID と PROJECT_ID を入れてください（手順書：notebook-setup.md）。</p>`;
    return;
  }
  box.innerHTML = Notebook.isSignedIn()
    ? `<p class="hint">✅ Google にログイン中（1時間ごとにログインし直しが必要です）</p><div class="btns"><button id="nbOut">ログアウト</button></div>`
    : `<p class="hint">未ログイン。送るときにログイン画面が出ます。</p><div class="btns"><button class="primary" id="nbIn">Google でログイン</button></div>`;
  $("nbIn")?.addEventListener("click", async () => {
    try { await Notebook.signIn(); toast("ログインしました"); } catch (e) { alert(e.message); }
    renderAccount();
  });
  $("nbOut")?.addEventListener("click", () => { Notebook.signOut(); renderAccount(); });
}

function initSettings() {
  $("keepDays").value = settings.keepDays;
  $("prompt").value = settings.prompt;
  $("autoSend").checked = settings.autoSend;
  $("autoSend").addEventListener("change", () => { settings.autoSend = $("autoSend").checked; });
  $("screenOn").checked = settings.screenOn;
  $("screenOn").addEventListener("change", () => {
    settings.screenOn = $("screenOn").checked;
    if (state.recorder) { settings.screenOn ? keepScreenOn() : releaseScreen(); setRecUI(state.recorder.state === "paused" ? "paused" : "recording"); }
  });
  $("screenOnHint").textContent = IS_IOS
    ? "iPhone は、画面を消したりほかのアプリに切りかえたりすると録音が止まります（ブラウザのアプリの仕組みのため）。オンのままにしてください。"
    : "オフなら、画面を消しても・ほかのアプリを使っても録音は続きます。画面は電池をいちばん使うので、オフがおすすめです。";
  $("keepDays").addEventListener("change", () => {
    const v = Math.min(365, Math.max(1, Number($("keepDays").value) || 30));
    $("keepDays").value = v; settings.keepDays = v; autoDelete().then(render);
  });
  $("prompt").addEventListener("input", () => { settings.prompt = $("prompt").value; });
  $("resetPrompt").addEventListener("click", () => { localStorage.removeItem("prompt"); $("prompt").value = DEFAULT_PROMPT; toast("元に戻しました"); });
  $("exportNotes").addEventListener("click", async () => {
    const recs = (await allRecs()).filter(r => r.note).sort((a, b) => a.createdAt - b.createdAt);
    if (!recs.length) return toast("書き出すメモがありません");
    const md = recs.map(r => `# ${ymd(r.createdAt)}｜${r.subject || "（科目なし）"}${r.memo ? "｜" + r.memo : ""}\n\n${r.note}\n`).join("\n---\n\n");
    downloadBlob(new Blob([md], { type: "text/markdown" }), `授業メモ_${ymd(Date.now())}.md`);
  });
  navigator.storage?.estimate?.().then(({ usage, quota }) => {
    $("storageInfo").textContent = `このアプリが使っている容量：${mb(usage)}（使える上限の目安：${mb(quota)}）`;
  });
  renderAccount();
  // 改善案を送るボタン（feedback-widget.js が読み込めていれば置く）
  if (window.FeedbackWidget) $("feedbackSlot").appendChild(FeedbackWidget.button("💬 改善案を書いて送る"));
}

// ---------- はじめに ----------
$("recBtn").addEventListener("click", () => {
  if (!state.recorder) return startRecording();
  // 保存したらすぐ送れるように、ログインが切れていたら停止ボタンを押したこの時にログインする（あとからだとログイン画面が出せない）
  if (settings.autoSend && Notebook.isConfigured() && !Notebook.isSignedIn()) {
    state.signingIn = Notebook.signIn().then(renderAccount).catch(() => {});
  }
  stopRecording();
});
// ---------- まだ送っていない記録 ----------
// 送る対象：科目が決まっていて、まだ送っていないものがある記録
async function pendingRecs() {
  return (await allRecs()).filter(r => r.status === "done" && r.subject?.trim() && sendSummary(r).unsent > 0);
}
async function updatePending() {
  const list = await pendingRecs();
  const busy = sending.size > 0;
  $("pendingBox").hidden = !list.length || busy;
  if (!list.length) return;
  $("pendingText").textContent = `ノートブックにまだ送っていない授業の記録が${list.length}件あります。`;
  $("pendingBtn").textContent = Notebook.isSignedIn() ? "📤 まとめて送る" : "📤 ログインしてまとめて送る";
}
// auto=true（開いたとき・戻ってきたとき）は、前に送れなかった記録は飛ばす（同じエラーを何度も出さないため）
async function sendAllPending(interactive, auto) {
  for (const r of await pendingRecs()) {
    if (auto && r.sendError) continue;
    await sendToNotebook(r.id, interactive);
  }
  updatePending();
}
$("pendingBtn").addEventListener("click", async () => {
  try { if (!Notebook.isSignedIn()) { await Notebook.signIn(); renderAccount(); } }
  catch (e) { return alert(e.message); }
  sendAllPending(false);
});
$("pauseBtn").addEventListener("click", togglePause);

// ---------- 自動更新 ----------
// 新しい版が公開されたら、自動で切りかえる。録音中・送信中は待って、終わってから切りかえる
let updateReady = false;
function busyNow() { return !!state.recorder || sending.size > 0; }
function applyUpdate() {
  if (!updateReady) return;
  if (busyNow()) return setTimeout(applyUpdate, 5000);
  sessionStorage.setItem("justUpdated", "1");
  location.reload();
}
async function setupAutoUpdate() {
  const hadController = !!navigator.serviceWorker.controller; // はじめて開いたときは切りかえ不要
  const reg = await navigator.serviceWorker.register("sw.js").catch(() => null);
  if (!reg) return;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) return;
    updateReady = true; applyUpdate();
  });
  // アプリに戻ってきたとき・1時間ごとに、新しい版がないか確かめる
  const check = () => reg.update().catch(() => {});
  document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
  setInterval(check, 3600e3);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && settings.autoSend && Notebook.isSignedIn() && !state.recorder) sendAllPending(false, true);
  });
  if (sessionStorage.getItem("justUpdated")) { sessionStorage.removeItem("justUpdated"); toast("新しい版に更新しました"); }
}

(async function init() {
  fillSubjects();
  initSettings();
  setRecUI("idle");
  await recoverUnfinished();
  await takeShared();
  await autoDelete();
  await render();
  // ログイン中なら、まだ送っていない記録をそのつど送る
  if (settings.autoSend && Notebook.isSignedIn()) sendAllPending(false, true);
  // 前回の続き：処理中のまま残っている資料の状態を確かめる
  if (Notebook.isSignedIn()) for (const r of await allRecs()) {
    if ([r.audioSent, ...(r.photos || []).map(p => p.sent)].some(s => s?.state === "PROCESSING")) watchProcessing(r.id);
  }
  if ("serviceWorker" in navigator && location.protocol !== "file:") setupAutoUpdate();
})();
