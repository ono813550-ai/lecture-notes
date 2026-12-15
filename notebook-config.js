// ノートブック連携の設定（手順は notebook-setup.md）
// CLIENT_ID と PROJECT_ID は「秘密の値」ではないので、ここに書いて公開しても大丈夫（パスワードやAPIキーとは違う）。
window.NOTEBOOK_CONFIG = {
  CLIENT_ID: "976664735980-4v8vbhcecqk87b9ckr3uq9ut9s0ijatn.apps.googleusercontent.com", // 例："123456789-xxxx.apps.googleusercontent.com"（Google Cloud の OAuth クライアント ID）
  PROJECT_ID: "lecture-notes-517807", // 例："lecture-notes-123456"（Google Cloud のプロジェクト ID）
  // 写真・音声のアップロードを代わりに送る GAS の URL（…/exec）。アップロード窓口はブラウザから直接使えないため必要
  UPLOAD_RELAY: "https://script.google.com/macros/s/AKfycbx-GAdGxKJeZECmUHt_dx5L34rJrpd9GNxiKz0mxT_vbtU0DHfIoV14HphBRm9KhvFH5g/exec",
  // ノートブックを開く URL の形。{id} がノートブックの ID に置きかわる（2026-12-15 にサイトのリンクの形から確認）
  OPEN_URL: "https://notebook.google.com/notebook/{id}",
};
