# ノートブック連携の準備（1回だけ）

授業録音ノートから Gemini Notebook（旧 NotebookLM）へ録音や写真を送るための準備です。費用はかかりません（2026-12 時点、API は公開プレビューで無料）。
公式ドキュメント：https://developers.google.com/notebook/docs

> ⚠ **個人の Google アカウント（@gmail.com）で行ってください。** 大学のアカウント（Google Workspace）は、いまは API が使えません。

## 0. Gemini Notebook に一度ログインする
- https://notebook.google.com/ を開き、使う Google アカウントで一度ログインしておく（しないと「Account not found」エラーになる）。

## 1. Google Cloud のプロジェクトを作る
1. https://console.cloud.google.com/ を開く（初回は利用規約への同意が必要）。
2. 上の「プロジェクトを選択」→「新しいプロジェクト」→ 名前を `lecture-notes` などにして作成。
3. できたプロジェクトの **プロジェクト ID**（例：`lecture-notes-123456`）を控える。

## 2. Gemini Notebook API を有効にする
- https://console.cloud.google.com/apis/library/notebook.googleapis.com を開き、「有効にする」。

## 3. ログイン画面（OAuth 同意画面）を設定する
1. https://console.cloud.google.com/auth/overview →「開始」。
2. アプリ名：`授業録音ノート`、サポートメール：自分、対象：**外部**、連絡先：自分 → 作成。
3. 「データアクセス」→「スコープを追加または削除」→ `https://www.googleapis.com/auth/notebook` を手入力で追加 → 保存。
4. 「対象」→「テストユーザー」に自分の Gmail アドレスを追加。
   （公開ステータスは「テスト」のままでOK。自分だけが使うので Google の審査は不要。ログイン時に「Google はこのアプリを確認していません」と出たら「続行」）

## 4. OAuth クライアント ID を作る
1. https://console.cloud.google.com/auth/clients →「クライアントを作成」。
2. 種類：**ウェブ アプリケーション**。名前：`授業録音ノート`。
3. 「承認済みの JavaScript 生成元」に、アプリを公開する URL を追加：
   - 例：`https://<GitHubのユーザー名>.github.io`（GitHub Pages の場合。最後の `/` やフォルダ名は付けない）
   - PC で試すなら `http://localhost:8771` も追加
4. 作成 → 表示される **クライアント ID**（`....apps.googleusercontent.com`）を控える。

## 5. アプリに書き込む
`notebook-config.js` を開いて2か所を入れる（この2つは秘密の値ではないので、公開しても大丈夫）：
```js
CLIENT_ID: "123456789-xxxx.apps.googleusercontent.com",
PROJECT_ID: "lecture-notes-123456",
```

## 6. アップロード中継係（GAS）を公開する
Gemini Notebook API のアップロード窓口は、ブラウザから直接送ると CORS で止められる（2026-12-15 に確認）。写真・音声のアップロードだけ GAS が代わりに送る。
1. https://script.google.com/ で新しいプロジェクトを作り、`_共通開発ラボ/gas/notebook-upload-relay/Code.gs` を貼って保存。
2. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」、実行ユーザー「自分」、アクセス「全員」→ デプロイ → 「アクセスを承認」で許可。
3. 表示された URL（…/exec）を `notebook-config.js` の `UPLOAD_RELAY` に入れる。
4. 別の Google Cloud プロジェクトで使うときは、`Code.gs` の `ALLOWED_PROJECTS` にそのプロジェクト ID を足して、デプロイし直す。

## 7. 試す
1. アプリの「設定」→「Google でログイン」。
2. 写真を1枚「写真だけ記録」で追加 →「📤 ノートブックに送る」。
3. Gemini Notebook に科目名のノートブックができ、写真が入っていれば成功。
4. 「📘 ノートブックを開く」で、そのノートブックが開くか確かめる（開く URL の形は公式に書かれていないため。違っていたら `OPEN_URL` を直す）。

## うまくいかないとき
| 表示 | 原因と対処 |
|---|---|
| 403 | 大学のアカウントでログインしている／手順3のスコープ追加漏れ／手順2の API 有効化漏れ |
| 404 Account not found | 手順0（Gemini Notebook に一度ログイン）をしていない |
| 401 | ログインの期限切れ（1時間）。もう一度ログイン |
| ログイン画面で「アクセスをブロック」 | 手順3-4 のテストユーザーに自分を入れていない |
| ログイン画面で origin のエラー | 手順4-3 の「JavaScript 生成元」に、開いている URL が入っていない |
| 「中継係（GAS）につながりませんでした」 | 手順6の URL の貼り間違い、またはデプロイのアクセスが「全員」になっていない |
| 音声が「An audio transcription error occurred.」で失敗 | 話し声が入っていない（無音・機械音だけ）。授業の声が録れているか確認 |
