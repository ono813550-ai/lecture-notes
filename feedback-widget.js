/**
 * 改善要望ボタン（どのアプリにも付けられる共通部品）
 * ------------------------------------------------------------------
 * 「💬 改善要望」ボタンを押すと入力画面が開き、書いた要望を GAS（gas/feedback-receiver）に送る。
 * 届いた要望は、あとで pull_feedback.py が担当部署の inbox.md に書き込み、Claude が読む。
 *
 * 使い方：index.html の </body> の直前に、この2つを書く
 *
 *   <script>
 *     window.FEEDBACK = {
 *       url: "https://script.google.com/macros/s/……/exec",  // GAS ウェブアプリの URL
 *       app: "kintore",               // アプリID（英小文字。部署の振り分けに使う）
 *       appName: "筋トレログ",          // 表示名
 *       version: "1.5",               // アプリのバージョン
 *       floating: true,               // 画面の端に丸いボタンを出す（false なら自分で置く）
 *       bottom: "84px",               // 丸いボタンの下からの位置（下のタブと重ならないように）
 *       getSettings: () => ({ … }),   // （任意）一緒に送る「設定の中身」を返す関数
 *       getScreen: () => location.hash, // （任意）いまの画面の名前を返す関数
 *       placeholder: "例：…"          // （任意）入力欄に薄く出す例文
 *     };
 *   </script>
 *   <script src="feedback-widget.js"></script>
 *
 * 自分の好きな場所（設定画面など）にボタンを置きたいとき：
 *   someElement.appendChild(FeedbackWidget.button());   または   FeedbackWidget.open();
 *
 * ネットにつながらないときは端末に一時保存し、次にアプリを開いたときに自動で送り直す。
 */
(function () {
  "use strict";
  var QUEUE_KEY = "feedbackWidget.queue";
  var CATEGORIES = ["こうしてほしい", "使いにくい", "不具合", "その他"];

  function cfg() { return window.FEEDBACK || {}; }

  // ---------- 見た目（このファイルだけで完結させる） ----------
  var CSS = "" +
    ".fbw-fab{position:fixed;right:16px;z-index:9998;border:none;border-radius:999px;padding:10px 14px;" +
    "background:#2f6fed;color:#fff;font-size:14px;font-weight:600;box-shadow:0 4px 12px rgba(0,0,0,.25);cursor:pointer}" +
    ".fbw-btn{border:1px solid currentColor;border-radius:10px;padding:10px 14px;background:transparent;color:inherit;font-size:15px;cursor:pointer;width:100%}" +
    ".fbw-back{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center}" +
    ".fbw-box{background:#fff;color:#222;width:100%;max-width:520px;border-radius:16px 16px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom));" +
    "box-sizing:border-box;max-height:90vh;overflow:auto;font-family:system-ui,-apple-system,'Hiragino Sans','Noto Sans JP',sans-serif}" +
    ".fbw-box h3{margin:0 0 4px;font-size:17px}.fbw-muted{color:#666;font-size:13px;margin:0 0 10px}" +
    ".fbw-chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}" +
    ".fbw-chip{border:1px solid #bbb;background:#f4f4f4;color:#222;border-radius:999px;padding:6px 12px;font-size:14px;cursor:pointer}" +
    ".fbw-chip[aria-pressed=true]{background:#2f6fed;border-color:#2f6fed;color:#fff}" +
    ".fbw-box textarea{width:100%;box-sizing:border-box;min-height:120px;font-size:16px;padding:10px;border:1px solid #bbb;border-radius:10px;resize:vertical}" +
    ".fbw-check{display:flex;gap:8px;align-items:flex-start;font-size:14px;margin:10px 0}" +
    ".fbw-row{display:flex;gap:8px;margin-top:8px}.fbw-row button{flex:1;padding:12px;border-radius:10px;font-size:15px;cursor:pointer}" +
    ".fbw-send{background:#2f6fed;color:#fff;border:none;font-weight:600}.fbw-send:disabled{opacity:.5}" +
    ".fbw-cancel{background:#eee;color:#222;border:none}" +
    ".fbw-msg{font-size:14px;margin-top:8px;min-height:1em}" +
    "@media (prefers-color-scheme:dark){.fbw-box{background:#1c1f26;color:#eee}.fbw-muted{color:#aaa}" +
    ".fbw-chip{background:#2a2e37;color:#eee;border-color:#444}.fbw-box textarea{background:#12141a;color:#eee;border-color:#444}" +
    ".fbw-cancel{background:#2a2e37;color:#eee}}";

  function injectCss() {
    if (document.getElementById("fbw-css")) return;
    var s = document.createElement("style");
    s.id = "fbw-css";
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;   // textContent なので、入力された文字がHTMLとして動くことはない
    return e;
  }

  // ---------- 送る中身を組み立てる ----------
  function safeCall(fn) {
    try { return typeof fn === "function" ? fn() : undefined; } catch (e) { return "（取得できませんでした：" + e.message + "）"; }
  }

  function buildPayload(category, text, withSettings) {
    var c = cfg();
    return {
      app: c.app || "unknown",
      appName: c.appName || document.title,
      version: c.version || "",
      screen: safeCall(c.getScreen) || location.hash || location.pathname,
      category: category,
      text: text,
      settings: withSettings ? safeCall(c.getSettings) : null,
      ua: navigator.userAgent,
      sentAt: new Date().toISOString()
    };
  }

  // ---------- GAS に送る（送れなければ端末にためておく） ----------
  function post(payload) {
    var url = cfg().url;
    if (!url) return Promise.reject(new Error("送り先（FEEDBACK.url）が設定されていません"));
    // text/plain にすると、GAS に送るときの余計な確認（CORS のプリフライト）が起きない
    return fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(payload) })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (!j.ok) throw new Error(j.error || "送信に失敗しました"); return j; });
  }

  function readQueue() {
    try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch (e) { return []; }
  }
  function writeQueue(q) {
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q.slice(-20))); } catch (e) { /* 保存できない端末では諦める */ }
  }

  function flushQueue() {
    var q = readQueue();
    if (!q.length || !navigator.onLine || !cfg().url) return;
    var rest = [];
    var chain = Promise.resolve();
    q.forEach(function (p) {
      chain = chain.then(function () { return post(p).catch(function () { rest.push(p); }); });
    });
    chain.then(function () { writeQueue(rest); });
  }

  // ---------- 入力画面 ----------
  function open() {
    injectCss();
    if (document.querySelector(".fbw-back")) return;
    var c = cfg();
    var category = CATEGORIES[0];

    var back = el("div", "fbw-back");
    var box = el("div", "fbw-box");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "改善要望を送る");
    back.appendChild(box);

    box.appendChild(el("h3", null, "💬 改善要望を送る"));
    box.appendChild(el("p", "fbw-muted", "「もっとこうしてほしい」を気軽にどうぞ。届いた要望は、あとで Claude が読んで直し方を考えます。"));

    var chips = el("div", "fbw-chips");
    CATEGORIES.forEach(function (name) {
      var b = el("button", "fbw-chip", name);
      b.type = "button";
      b.setAttribute("aria-pressed", String(name === category));
      b.onclick = function () {
        category = name;
        Array.prototype.forEach.call(chips.children, function (x) { x.setAttribute("aria-pressed", String(x === b)); });
      };
      chips.appendChild(b);
    });
    box.appendChild(chips);

    var ta = el("textarea");
    ta.maxLength = 2000;
    ta.placeholder = c.placeholder || "例：設定画面で、〇〇を自分で変えられるようにしてほしい";
    box.appendChild(ta);

    var check = null;
    if (typeof c.getSettings === "function") {
      var label = el("label", "fbw-check");
      check = el("input");
      check.type = "checkbox";
      check.checked = true;
      label.appendChild(check);
      label.appendChild(el("span", null, "いまの設定の中身も一緒に送る（直すときの手がかりになります）"));
      box.appendChild(label);
    }

    var msg = el("div", "fbw-msg");
    var row = el("div", "fbw-row");
    var cancel = el("button", "fbw-cancel", "閉じる");
    var send = el("button", "fbw-send", "送る");
    cancel.type = send.type = "button";
    row.appendChild(cancel);
    row.appendChild(send);
    box.appendChild(row);
    box.appendChild(msg);

    function close() { back.remove(); }
    cancel.onclick = close;
    back.addEventListener("click", function (e) { if (e.target === back) close(); });

    send.onclick = function () {
      var text = ta.value.trim();
      if (!text) { msg.textContent = "要望を書いてから送ってください"; ta.focus(); return; }
      var payload = buildPayload(category, text, check ? check.checked : false);
      send.disabled = true;
      msg.textContent = "送っています…";
      post(payload).then(function () {
        msg.textContent = "✅ 送りました。ありがとうございます！";
        setTimeout(close, 1200);
      }).catch(function (err) {
        if (!navigator.onLine || err instanceof TypeError) {
          // ネットの問題なら端末にためて、次回送る
          var q = readQueue(); q.push(payload); writeQueue(q);
          msg.textContent = "📦 いまは送れなかったので端末に保存しました。次にアプリを開いたとき自動で送ります。";
          setTimeout(close, 2000);
        } else {
          msg.textContent = "⚠ " + err.message;
          send.disabled = false;
        }
      });
    };

    document.body.appendChild(back);
    setTimeout(function () { ta.focus(); }, 50);
  }

  // ---------- ボタン ----------
  function button(label) {
    injectCss();
    var b = el("button", "fbw-btn", label || "💬 改善要望を送る");
    b.type = "button";
    b.onclick = open;
    return b;
  }

  function addFloating() {
    var c = cfg();
    if (!c.floating || document.querySelector(".fbw-fab")) return;
    injectCss();
    var b = el("button", "fbw-fab", "💬 要望");
    b.type = "button";
    b.setAttribute("aria-label", "改善要望を送る");
    b.style.bottom = c.bottom || "16px";
    b.onclick = open;
    document.body.appendChild(b);
  }

  window.FeedbackWidget = { open: open, button: button, flush: flushQueue };

  function start() { addFloating(); flushQueue(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
  window.addEventListener("online", flushQueue);
})();
