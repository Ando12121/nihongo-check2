// Google Apps Script（GAS）でデプロイしたWebアプリのURLを貼り付けてください。
// 例: 'https://script.google.com/macros/s/AKfycb..../exec'
// 空のままでも、画面の「設定」からURLを入力すれば動きます（端末に保存されます）。
window.APP_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbwss9kaaKhwwdOaHTyLlNsgEI7NxqlxKn85RyzlYwRfNwvjFvNqqm9R8JsqoUsYiE38/exec',
  // 録音を送る前に変換するサンプリングレート（Gemini内部は16kHz相当なので16000で十分）
  SAMPLE_RATE: 16000,
  // 読み上げの「もういちど きく」の上限回数
  MAX_REPLAY: 2
};
