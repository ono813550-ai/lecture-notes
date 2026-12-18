// Gemini Notebook（旧 NotebookLM）へ送るための部品
// 公式ドキュメント：https://developers.google.com/notebook/docs （2026-12 時点で公開プレビュー・無料・個人の Google アカウントのみ）
// ・ログインは Google の「Google Identity Services」で行い、1時間使える通行証（アクセストークン）をもらう。
// ・科目ごとにノートブックを1つ作り、録音や写真を「資料（ソース）」として追加する。
// ・API でできるのは「ノートブックを作る・資料を追加する」まで。資料の削除や質問への回答は、まだ API ではできない。

(function () {
  const API = "https://notebook.googleapis.com/v1";
  const UPLOAD = "https://notebook.googleapis.com/upload/v1";
  const SCOPE = "https://www.googleapis.com/auth/notebook";
  const cfg = () => window.NOTEBOOK_CONFIG || {};

  const auth = { token: null, exp: 0, client: null, waiting: null };
  try {
    // アプリを閉じて開き直しても1時間以内ならログインし直さなくてよいように、通行証を端末に覚えておく（1時間で使えなくなる）
    const saved = JSON.parse(localStorage.getItem("nbToken") || sessionStorage.getItem("nbToken") || "null");
    if (saved && saved.exp > Date.now()) Object.assign(auth, saved);
  } catch { /* 何もしない */ }

  const isConfigured = () => !!(cfg().CLIENT_ID && cfg().PROJECT_ID);
  const isSignedIn = () => !!auth.token && auth.exp > Date.now() + 60000;

  // Google のログイン部品を必要になったときだけ読み込む
  let gisPromise;
  function loadGis() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (!gisPromise) gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client"; s.async = true;
      s.onload = resolve; s.onerror = () => { gisPromise = null; reject(new Error("Google のログイン部品を読み込めませんでした（ネット接続を確認）")); };
      document.head.appendChild(s);
    });
    return gisPromise;
  }

  // ログイン（ボタンを押したときに呼ぶ。ポップアップが開く）
  async function signIn() {
    if (!isConfigured()) throw new Error("ノートブック連携の準備（notebook-config.js）がまだです");
    if (isSignedIn()) return auth.token;
    await loadGis();
    return new Promise((resolve, reject) => {
      auth.client = google.accounts.oauth2.initTokenClient({
        client_id: cfg().CLIENT_ID,
        scope: SCOPE,
        callback: res => {
          if (res.error) return reject(new Error("ログインできませんでした：" + res.error));
          auth.token = res.access_token;
          auth.exp = Date.now() + (Number(res.expires_in) || 3600) * 1000;
          localStorage.setItem("nbToken", JSON.stringify({ token: auth.token, exp: auth.exp }));
          resolve(auth.token);
        },
        error_callback: err => reject(new Error("ログインが中断されました：" + (err?.type || ""))),
      });
      auth.client.requestAccessToken({ prompt: "" });
    });
  }
  function signOut() {
    if (auth.token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(auth.token, () => {});
    auth.token = null; auth.exp = 0; sessionStorage.removeItem("nbToken"); localStorage.removeItem("nbToken");
  }

  // API を呼ぶ共通の関数。エラーのときは、わかりやすい日本語にして投げる
  async function call(url, opts = {}) {
    if (!isSignedIn()) throw new Error("Google にログインしてください");
    const res = await fetch(url, {
      ...opts,
      headers: { Authorization: `Bearer ${auth.token}`, "x-goog-user-project": cfg().PROJECT_ID, ...(opts.headers || {}) },
    });
    const text = await res.text();
    let json = {}; try { json = text ? JSON.parse(text) : {}; } catch { /* JSON でない返事 */ }
    if (!res.ok) {
      const msg = json.error?.message || text || res.statusText;
      const hint = res.status === 401 ? "（ログインし直してください）"
        : res.status === 403 ? "（権限がありません。個人の Google アカウントか、スコープの設定を確認）"
        : res.status === 404 && /Account not found/i.test(msg) ? "（一度 Gemini Notebook のサイトにログインしてください）"
        : res.status === 429 ? "（送りすぎです。少し待ってからもう一度）" : "";
      if (res.status === 401) signOut();
      const e = new Error(`ノートブックの API エラー ${res.status}：${msg}${hint}`); e.status = res.status; throw e;
    }
    return json;
  }

  // 自分のノートブックの一覧（名前と ID）。科目の取り込みに使う
  async function listNotebooks() {
    const all = []; let pageToken = "";
    do {
      const q = new URLSearchParams({ pageSize: "100", filter: "notebook.is_owner = true" });
      if (pageToken) q.set("pageToken", pageToken);
      const r = await call(`${API}/notebooks?${q}`);
      all.push(...(r.notebooks || []));
      pageToken = r.nextPageToken || "";
    } while (pageToken);
    return all;
  }

  // 科目名のノートブックを探し、なければ作る。見つけた結果はこの端末に覚えておく
  async function notebookFor(subject) {
    const title = subject || "授業ノート";
    const map = JSON.parse(localStorage.getItem("notebooks") || "{}");
    if (map[title]) return map[title];
    let found = null, pageToken = "";
    do {
      const q = new URLSearchParams({ pageSize: "100", filter: "notebook.is_owner = true" });
      if (pageToken) q.set("pageToken", pageToken);
      const r = await call(`${API}/notebooks?${q}`);
      found = (r.notebooks || []).find(n => n.displayName === title);
      pageToken = r.nextPageToken || "";
    } while (!found && pageToken);
    if (!found) {
      found = await call(`${API}/notebooks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ display_name: title }) });
    }
    map[title] = found.name; // 例：notebooks/xxxxxxxx-....
    localStorage.setItem("notebooks", JSON.stringify(map));
    return found.name;
  }

  // ファイル（音声・写真）を資料として追加する
  // アップロード用の窓口はブラウザから直接送れない（CORS で止められる）ので、GAS の中継係（UPLOAD_RELAY）を通す
  const MAX_RELAY = 35 * 1024 * 1024;
  async function upload(notebookName, blob, mime, displayName) {
    if (!cfg().UPLOAD_RELAY) {
      const q = new URLSearchParams({ uploadType: "media", "source.displayName": displayName });
      const r = await call(`${UPLOAD}/${notebookName}/sources:upload?${q}`, { method: "POST", headers: { "Content-Type": mime }, body: blob });
      return r.source || r;
    }
    if (!isSignedIn()) throw new Error("Google にログインしてください");
    // 中継係（GAS）が一度に運べるのは約35MBまで（送るときに3割ほど大きくなるため）
    if (blob.size > MAX_RELAY) throw new Error(`ファイルが大きすぎて送れません（${(blob.size / 1048576).toFixed(0)}MB、送れるのは約35MBまで）。録音アプリの音質を「標準」や「低」にすると小さくなります。`);
    const data = await toBase64(blob);
    let res;
    try {
      // text/plain で送ると、ブラウザの事前確認（プリフライト）が起きず GAS に届く
      res = await fetch(cfg().UPLOAD_RELAY, {
        method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ notebook: notebookName, project: cfg().PROJECT_ID, token: auth.token, mimeType: mime, displayName, data }),
      });
    } catch (e) { throw new Error("中継係（GAS）につながりませんでした：" + e.message); }
    const out = await res.json().catch(() => ({}));
    if (out.error) throw new Error("中継係（GAS）のエラー：" + out.error);
    let body = {}; try { body = JSON.parse(out.body || "{}"); } catch { /* JSON でない返事 */ }
    if (out.status < 200 || out.status >= 300) {
      if (out.status === 401) signOut();
      const e = new Error(`ノートブックの API エラー ${out.status}：${body.error?.message || out.body || ""}`); e.status = out.status; throw e;
    }
    return body.source || body; // { name, displayName, mimeType, state: "PROCESSING", ... }
  }
  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",")[1] || "");
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  // 資料の読み込みが終わったか（ACTIVE＝使える／FAILED＝失敗／PROCESSING＝処理中）
  async function sourceState(sourceName) {
    const s = await call(`${API}/${sourceName}`);
    return { state: s.state, error: s.error?.message || "" };
  }

  // NotebookLM の画面で開くための URL（形は設定で変えられる。公式ドキュメントには書かれていない）
  function openUrl(notebookName) {
    const id = String(notebookName || "").split("/").pop();
    const tpl = cfg().OPEN_URL || "https://notebook.google.com/notebook/{id}";
    return id ? tpl.replace("{id}", id) : (cfg().HOME_URL || "https://notebook.google.com/");
  }
  const notebookNameOf = subject => JSON.parse(localStorage.getItem("notebooks") || "{}")[subject || "授業ノート"] || null;

  window.Notebook = { MAX_RELAY, isConfigured, isSignedIn, signIn, signOut, listNotebooks, notebookFor, upload, sourceState, openUrl, notebookNameOf, _auth: auth };
})();
