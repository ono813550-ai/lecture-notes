# 授業録音ノート（lecture-recorder）

授業の録音と板書の写真を、科目ごとの **Gemini Notebook（旧 NotebookLM）** のノートブックへ送り、講義ノートやテスト対策づくりに使うための PWA。
依頼元：07_学術・資格推進室（2026-12-15）

**アプリの URL：https://ono813550-ai.github.io/lecture-notes/** （GitHub Pages：ono813550-ai/lecture-notes）

## できること
- **録音**：一時停止・再開あり。科目とメモ（回・単元）を付けて保存。音量メーターで声を拾えているか確認できる。
- **写真**：録音中は「📷 板書を撮る」でその授業に添付。録音していないときは「📷 写真だけ記録」。あとから「写真を追加」もできる。写真は長い辺2000pxの JPEG に縮めて保存。
- **ノートブックへ送る**：科目名のノートブックを探し（なければ作り）、録音と写真を資料として追加する。送信済み・処理中・失敗が1件ずつわかる。失敗したものは送り直せる。
  - ログイン中なら、録音の停止・写真の追加のあと自動で送る（設定でオフにできる）。
  - 「📘 ノートブックを開く」で、その科目のノートブックへ移る。まとめ・クイズ・単語カード・質問は NotebookLM 側で行う。
- **端末での保存と自動削除**：音声・写真はスマホの中（IndexedDB）に保存し、設定日数（はじめは30日）で自動削除。「残す」にした記録は消えない。
  ※ ノートブックに送ったものは、API でまだ消せないため残る（消すなら NotebookLM 側で手動）。
- **落ちても消えない**：録音中は5秒ごとに保存し、アプリが落ちても次に開いたときに復元する。録音中は画面が消えないようにする。
- **その他**：音声ファイルの保存、Gemini アプリへの共有（指示文コピーつき）、自分のメモ（端末内のみ）と Markdown 書き出し。

## ファイル
| ファイル | 役割 |
|---|---|
| `index.html` | 画面 |
| `app.js` | 録音・写真・一覧・自動削除などの処理 |
| `notebook.js` | Google ログインと Gemini Notebook API（ノートブック作成・資料アップロード・状態確認）。他のアプリでも使い回せる |
| `../../gas/notebook-upload-relay/Code.gs` | 写真・音声のアップロード中継係（GAS）。公開済みの URL は `notebook-config.js` の `UPLOAD_RELAY` |
| `notebook-config.js` | CLIENT_ID・PROJECT_ID（秘密ではない値） |
| `notebook-setup.md` | ノートブック連携の準備手順（1回だけ） |
| `sw.js` / `manifest.webmanifest` | オフライン対応・ホーム画面に追加 |

## 使い方
1. `notebook-setup.md` の手順でノートブック連携を準備する。
2. HTTPS で公開し（GitHub Pages など）、スマホで開いて「ホーム画面に追加」。
3. 科目を入れて録音 → 板書を撮る → 停止 → 自動で（または「📤 ノートブックに送る」で）送信。
4. 「📘 ノートブックを開く」→ NotebookLM でまとめ・クイズ・単語カードを作る。

## 技術メモ
- API：`https://notebook.googleapis.com/v1`（公開プレビュー、個人アカウントのみ、OAuth スコープ `https://www.googleapis.com/auth/notebook`、アップロード200MiBまで、ユーザーあたり20件/分）。
- ログインは Google Identity Services のトークン方式（1時間有効、タブを閉じると忘れる）。
- 音質：モノラル 32kbps（90分でおよそ20MB）。Android は webm（opus）、iPhone は m4a になることが多い。
- 手元で確認：`_共通開発ラボ` で `python -m http.server 8771 -d web/lecture-recorder` → http://localhost:8771

## 確認状況（2026-12-15）
- **本物の API で確認済み**（PC のブラウザ、http://localhost:8771）：
  - Google ログイン → 科目名のノートブックを作成 → 写真（JPEG）と音声（webm、日本語の読み上げ22秒）を送信 → どちらも ACTIVE（使える状態）になった。
  - 「ノートブックを開く」の URL（`https://notebook.google.com/notebook/{id}`）で正しく開けた。
  - NotebookLM が写真と音声の中身を読み取って要約した。
- わかったこと：アップロード窓口はブラウザから直接送れない（CORS）→ GAS の中継係（`_共通開発ラボ/gas/notebook-upload-relay/`）を通す。ノートブックの作成・一覧・状態確認はブラウザから直接できる。
- 話し声のない音声（機械音だけ）は「audio transcription error」で FAILED になる。
- 2026-12-15 に GitHub Pages で公開した。
- **未確認**：スマホの実機、iPhone の m4a、90分の長い音声、スマホで画面をつけたまま録音し続けられるか。
- テスト用のノートブック「授業録音ノート（テスト）」が残っている（API では消せないので、NotebookLM の画面から削除する）。
