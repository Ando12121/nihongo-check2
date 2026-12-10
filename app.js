/* 日本語会話レベル診断 フロントエンド
 * 受験の始め方：①個人別の受験コード（URL ?c=コード）で受験者がひとりで受ける ②試験官が管理者コードで受付して受ける
 * 流れ：受付 → 音とマイクの確認 → ステップ1(N5) → ステップ2(発表) → ステップ3(N4・スキップ可) → 送信・AI採点 → 結果
 *
 * 音声まわりの方針
 *  - 質問の音声は GAS 経由で Gemini TTS が作った WAV を <audio> で再生する（Driveにキャッシュ）。
 *    取得できないときだけブラウザの読み上げ（speechSynthesis）、それも無ければ文字表示。
 *  - マイクは「録音中だけ」開く。開いたままだと iPhone は受話口から小さく鳴り、
 *    Windows は通話中とみなして他の音量を自動で下げるため、質問が聞こえなくなる。
 *  - 録音は 16kHz モノラル WAV に変換して Drive に保存する。変換に失敗した端末は元の形式のまま送る。
 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const CFG = window.APP_CONFIG || {};
  const TASKS = window.TASKS;
  const MAX_REPLAY = CFG.MAX_REPLAY ?? 2;
  const SCREENS = ['scrSettings', 'scrCode', 'scrWelcome', 'scrStart', 'scrMic', 'scrStage', 'scrTask', 'scrSend', 'scrResult', 'scrDone'];
  const STAGE_INFO = {
    1: { title: 'ステップ1　きほん', body: 'これから にほんごで しつもんを します。きいて、こたえて ください。\nI will ask questions in Japanese. / Saya akan bertanya dalam bahasa Jepang.' },
    2: { title: 'ステップ2　はっぴょう', body: 'テーマを みて、1ぷん じゅんびを して から はなします。\nPrepare for 1 minute, then speak. / Siapkan 1 menit, lalu bicara.' },
    3: { title: 'ステップ3　チャレンジ', body: 'ここから すこし むずかしく なります。むずかしかったら「スキップ」を おして ください。\nIt gets harder. You may skip. / Lebih sulit. Boleh dilewati.' }
  };
  const SOUND_TEST = 'おとの テストです。この こえが きこえますか。';

  // ---------- 設定の保存（この端末のみ） ----------
  const store = {
    get(k) { try { return localStorage.getItem('jpcheck.' + k) || ''; } catch (e) { return ''; } },
    set(k, v) { try { localStorage.setItem('jpcheck.' + k, v); } catch (e) { /* 保存できない環境では無視 */ } }
  };
  const qs = new URLSearchParams(location.search);
  if (qs.get('api')) store.set('url', qs.get('api'));
  const apiUrl = () => store.get('url') || CFG.API_URL || '';
  const accessCode = () => store.get('code');
  let MODE = 'admin';        // 'admin'＝試験官が受付／'examinee'＝個人別コードで受験者がひとりで受ける
  let examCode = '';
  let profile = null;        // 名簿の情報（個人別コードのとき）
  const cred = () => (MODE === 'examinee' ? examCode : accessCode());

  // ---------- 状態 ----------
  let S = null;            // 受験セッション
  let stream = null;       // マイク（録音中だけ開く）
  let actx = null;
  let recorder = null, chunks = [], recTimer = null, recStart = 0;
  let prepTimer = null, inTest = false;

  function show(id) { SCREENS.forEach((s) => $(s).classList.toggle('hidden', s !== id)); window.scrollTo(0, 0); }
  const resolve = (v) => (v && typeof v === 'object' ? v[S.meta.scene] : v) || '';
  const heardOf = (t) => [resolve(t.heard), resolve(t.question)].filter(Boolean).join('\n');
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const i18nFill = (root) => root.querySelectorAll('[data-i]').forEach((el) => {
    const t = window.I18N[el.dataset.i]; if (t) el.innerHTML = `${t.ja}<span class="ml">${t.en} / ${t.id}</span>`;
  });

  // ---------- 通信 ----------
  async function api(payload, timeoutMs = 120000) {
    const url = apiUrl();
    if (!url) throw new Error(MODE === 'examinee' ? 'テストの準備ができていません。担当者に連絡してください。/ The test is not set up yet.' : 'GASのURLが設定されていません（右上の「設定」）');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let text;
    try {
      // Content-Type を付けない＝text/plain の単純リクエスト（GASでCORSプリフライトを避ける）
      const res = await fetch(url, { method: 'POST', body: JSON.stringify({ ...payload, code: cred() }), signal: ctrl.signal, redirect: 'follow' });
      text = await res.text();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('時間切れ（GASの応答がありません）');
      throw new Error('GASに接続できません。URL、デプロイの「アクセスできるユーザー：全員」、Workspaceの外部公開設定を確認してください。');
    } finally { clearTimeout(timer); }
    let json;
    try { json = JSON.parse(text); } catch (e) {
      throw new Error('GASから想定外の応答（ログイン画面かエラー画面）です。「アクセスできるユーザー：全員」でデプロイしたか、コード変更後に「新しいバージョン」で再デプロイしたか確認してください。');
    }
    if (!json.ok) throw new Error(json.error || 'サーバーエラー');
    return json;
  }

  // ---------- マイク（録音中だけ開く） ----------
  async function openMic() {
    if (stream) return stream;
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    return stream;
  }
  function closeMic() { if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; } }

  // ---------- 質問の音声 ----------
  const player = $('player');
  const SILENT = (() => { // 0.2秒の無音WAV（再生の許可を取るため）
    const n = 1600, dv = new DataView(new ArrayBuffer(44 + n * 2));
    const w = (o, str) => [...str].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, 8000, true); dv.setUint32(28, 16000, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 2, true);
    return URL.createObjectURL(new Blob([dv.buffer], { type: 'audio/wav' }));
  })();
  function unlockPlayer() { // ユーザー操作の中で一度鳴らしておくと、以降の自動再生が許可される
    player.src = SILENT; player.play().catch(() => {});
    if (actx === null) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); actx.resume(); } catch (e) { /* なくても動く */ } }
  }
  const pace = (rate) => (rate <= 0.8 ? 'slow' : 'normal');
  const promptCache = {};
  let ttsError = '';
  function loadPrompt(text, rate) {
    const key = pace(rate) + '|' + text;
    if (!promptCache[key]) {
      promptCache[key] = api({ action: 'tts', text, pace: pace(rate) }, 90000)
        .then((r) => URL.createObjectURL(new Blob([Uint8Array.from(atob(r.audio), (c) => c.charCodeAt(0))], { type: r.mimeType || 'audio/wav' })))
        .catch((e) => { ttsError = e.message; delete promptCache[key]; return null; });
    }
    return promptCache[key];
  }
  async function preloadPrompts() {
    const items = [[SOUND_TEST, 0.8], ...TASKS.map((t) => [heardOf(t), t.rate])].filter(([t]) => t);
    let done = 0, i = 0;
    const msg = () => { $('ttsMsg').textContent = `しつもんの おとを じゅんび ちゅう… ${done} / ${items.length}`; };
    msg();
    const worker = async () => { while (i < items.length) { const [t, r] = items[i++]; await loadPrompt(t, r); done++; msg(); } };
    await Promise.all([worker(), worker()]);           // 同時に頼みすぎると混雑エラー(429/503)になりやすい
    $('ttsMsg').textContent = ttsError ? `※質問音声の作成に失敗したものがあります（${ttsError}）。その課題はブラウザの読み上げを使います。` : '';
  }

  // 予備：ブラウザの読み上げ
  let jaVoice = null;
  function pickVoice() {
    if (!('speechSynthesis' in window)) return;
    const vs = speechSynthesis.getVoices().filter((v) => /^ja/i.test(v.lang));
    jaVoice = vs.find((v) => /kyoko|o-ren|haruka|nanami|google/i.test(v.name)) || vs[0] || null;
  }
  if ('speechSynthesis' in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
  function speakBrowser(text, rate) {
    return new Promise((done) => {
      if (!('speechSynthesis' in window) || !jaVoice) return done(false);
      const parts = text.split(/(?<=[。？！\n])/).map((s) => s.trim()).filter(Boolean);
      let left = parts.length;
      const guard = setTimeout(() => done(true), 4000 + text.length * 400); // onend が来ないブラウザ対策
      parts.forEach((p) => {
        const u = new SpeechSynthesisUtterance(p);
        u.lang = 'ja-JP'; u.voice = jaVoice; u.rate = rate || 0.8; u.volume = 1;
        u.onend = u.onerror = () => { if (--left === 0) { clearTimeout(guard); done(true); } };
        speechSynthesis.speak(u);
      });
    });
  }

  let playing = false;
  async function playPrompt(text, rate) {
    stopPrompt();
    playing = true;
    const url = await loadPrompt(text, rate);
    if (!playing) return 'stopped';
    if (url) {
      const ok = await new Promise((done) => {
        player.onended = () => done(true);
        player.onerror = () => done(false);
        player.src = url; player.volume = 1;
        player.play().catch(() => done(false));
      });
      playing = false;
      if (ok) return 'audio';
    }
    const ok2 = await speakBrowser(text, rate);
    playing = false;
    return ok2 ? 'browser' : 'none';
  }
  function stopPrompt() {
    playing = false;
    try { player.pause(); } catch (e) { /* */ }
    if ('speechSynthesis' in window) speechSynthesis.cancel();
  }

  // ---------- 音声 → 16kHz モノラル WAV（失敗したら元の形式） ----------
  async function encodeTake(blob) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const dec = actx || new AC();
      const buf = await dec.decodeAudioData(await blob.arrayBuffer());
      const sr = CFG.SAMPLE_RATE || 16000;
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const off = new OAC(1, Math.max(1, Math.ceil(buf.duration * sr)), sr);
      const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
      const pcm = (await off.startRendering()).getChannelData(0);
      const dv = new DataView(new ArrayBuffer(44 + pcm.length * 2));
      const w = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
      w(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
      dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
      dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
      w(36, 'data'); dv.setUint32(40, pcm.length * 2, true);
      for (let i = 0; i < pcm.length; i++) { const s = Math.max(-1, Math.min(1, pcm[i])); dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
      return { bytes: new Uint8Array(dv.buffer), mime: 'audio/wav' };
    } catch (e) {
      return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: (blob.type || 'audio/webm').split(';')[0], note: 'WAV変換不可：' + e.message };
    }
  }
  function b64(bytes) {
    let s = ''; const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return btoa(s);
  }

  // ---------- 録音 ----------
  function recMime() {
    const c = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
    return (window.MediaRecorder && c.find((m) => MediaRecorder.isTypeSupported(m))) || '';
  }
  let meterRaf = null;
  async function startRecording(maxSec, onTick, onDone, meterEl) {
    const st = await openMic();
    chunks = [];
    const mime = recMime();
    recorder = new MediaRecorder(st, mime ? { mimeType: mime } : undefined);
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      clearInterval(recTimer); cancelAnimationFrame(meterRaf);
      const sec = (Date.now() - recStart) / 1000;
      const blob = new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' });
      closeMic();                       // 録音が終わったらすぐマイクを閉じる
      onDone(blob, sec);
    };
    if (meterEl && actx) {
      try {
        const an = actx.createAnalyser(); an.fftSize = 512;
        actx.createMediaStreamSource(st).connect(an);
        const data = new Uint8Array(an.fftSize);
        const loop = () => { an.getByteTimeDomainData(data); let pk = 0; for (const v of data) pk = Math.max(pk, Math.abs(v - 128)); meterEl.style.width = Math.min(100, pk / 128 * 250) + '%'; meterRaf = requestAnimationFrame(loop); };
        loop();
      } catch (e) { /* メーターは無くてもよい */ }
    }
    recStart = Date.now();
    recorder.start(1000);
    recTimer = setInterval(() => { const sec = (Date.now() - recStart) / 1000; onTick(sec); if (sec >= maxSec) stopRecording(); }, 200);
  }
  function stopRecording() { if (recorder && recorder.state !== 'inactive') recorder.stop(); }

  // ---------- 受付 ----------
  function fillPatternSelects() {
    const scene = $('fScene').value;
    [['fP5', 'N5'], ['fP4', 'N4']].forEach(([id, lv]) => {
      $(id).innerHTML = '<option value="">ランダム</option>' + window.PASSAGES[lv][scene].map((p) => `<option value="${p.no}">${p.no}. ${esc(p.title)}</option>`).join('');
    });
  }
  $('fScene').addEventListener('change', fillPatternSelects);
  fillPatternSelects();
  const pickPassage = (lv, scene, fixed) => {
    const list = window.PASSAGES[lv][scene];
    return fixed ? list.find((p) => p.no === Number(fixed)) : list[Math.floor(Math.random() * list.length)];
  };

  function newSession(meta) {
    const now = new Date(), pad = (n) => String(n).padStart(2, '0');
    return {
      session: `JP${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`,
      meta: { ...meta, userAgent: navigator.userAgent, promptAudio: {} },
      idx: 0, results: {}, endedEarly: false
    };
  }
  // 受付が済んだら共通：マイク許可 → 音とマイクの確認
  async function beginTest(meta, msg) {
    if (!window.isSecureContext || !navigator.mediaDevices) { msg.textContent = 'https のページで開いてください（マイクが使えません）。'; return; }
    try { await openMic(); closeMic(); }            // 許可だけ先に取り、すぐ閉じる
    catch (e) { msg.textContent = 'マイクを つかえません。ブラウザの マイクの きょかを かくにん して ください。/ Please allow the microphone.\n' + e.message; return; }
    S = newSession(meta);
    pickVoice();
    inTest = true;
    $('btnSettings').classList.add('hidden');
    show('scrMic');
    preloadPrompts();                                  // 音とマイクの確認中に質問音声を準備
  }

  // ① 試験官が受付する
  $('btnStart').addEventListener('click', () => {
    unlockPlayer();                                   // クリックの中で実行する必要がある
    const msg = $('startMsg'); msg.textContent = '';
    const name = $('fName').value.trim();
    if (!name) { msg.textContent = '氏名を入力してください。'; return; }
    if (!$('fConsent').checked) { msg.textContent = '録音・AI採点の同意を確認してください。'; return; }
    if (!apiUrl() || !accessCode()) { msg.textContent = '右上の「設定」でGASのURLとアクセスコードを入力してください。'; return; }
    const scene = $('fScene').value;
    beginTest({
      name, examineeId: $('fId').value.trim(), org: $('fOrg').value.trim(), period: $('fPeriod').value.trim(),
      selfLevel: $('fSelf').value, scene,
      n5Passage: pickPassage('N5', scene, $('fP5').value), n4Passage: pickPassage('N4', scene, $('fP4').value)
    }, msg);
  });

  // ② 受験者が個人別コードで受ける
  async function loginWithCode(code) {
    $('codeMsg').textContent = 'かくにん ちゅう… / Checking…';
    MODE = 'examinee'; examCode = code.trim();
    try {
      const r = await api({ action: 'login' }, 30000);
      if (r.role === 'admin') {                       // 管理者コードが入力されたときは試験官モードへ
        MODE = 'admin'; store.set('code', examCode); examCode = ''; $('codeMsg').textContent = '';
        $('btnSettings').classList.remove('hidden'); show('scrStart'); return;
      }
      profile = r.profile;
      $('codeMsg').textContent = '';
      $('wName').textContent = `${profile.name} さん、こんにちは。`;
      $('btnSettings').classList.add('hidden');
      show('scrWelcome');
    } catch (e) {
      MODE = 'admin'; examCode = '';
      $('codeMsg').textContent = e.message;
      show('scrCode');
    }
  }
  $('btnCode').addEventListener('click', () => { const c = $('fCode').value.trim(); if (c) loginWithCode(c); });
  $('fCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnCode').click(); });
  $('lnkAdmin').addEventListener('click', (e) => { e.preventDefault(); $('btnSettings').classList.remove('hidden'); $('btnSettings').click(); });
  $('btnWelcome').addEventListener('click', () => {
    unlockPlayer();
    const msg = $('welcomeMsg'); msg.textContent = '';
    if (!$('wConsent').checked) { msg.textContent = 'チェックを いれて ください。/ Please check the box. / Silakan centang kotak.'; return; }
    const scene = profile.scene;
    beginTest({ ...profile, n5Passage: pickPassage('N5', scene), n4Passage: pickPassage('N4', scene) }, msg);
  });

  // ---------- 音とマイクの確認 ----------
  $('btnSoundTest').addEventListener('click', async () => {
    $('btnSoundTest').disabled = true;
    const how = await playPrompt(SOUND_TEST, 0.8);
    $('btnSoundTest').disabled = false;
    $('micMsg').textContent = how === 'none' ? '音を出せません。端末の音量・マナーモード・Bluetooth接続を確認してください。' : '';
  });
  $('btnMicRec').addEventListener('click', async () => {
    stopPrompt();
    $('btnMicRec').disabled = true; $('micMsg').textContent = 'ろくおん ちゅう…';
    try {
      await startRecording(3, () => {}, (blob) => {
        $('micLevel').style.width = '0';
        const a = new Audio(URL.createObjectURL(blob));
        $('micMsg').textContent = 'さいせい ちゅう… きこえましたか？';
        const fin = () => { $('btnMicOk').disabled = false; $('btnMicRec').disabled = false; $('micMsg').textContent = ''; };
        a.onended = fin; a.play().catch(fin);
      }, $('micLevel'));
    } catch (e) { $('btnMicRec').disabled = false; $('micMsg').textContent = 'マイクを開けません：' + e.message; }
  });
  $('btnMicOk').addEventListener('click', () => { $('progress').classList.remove('hidden'); enterTask(0); });

  // ---------- ステップ切り替え ----------
  let pendingIdx = 0;
  function showStage(stage, idx) {
    pendingIdx = idx;
    $('stageTitle').textContent = STAGE_INFO[stage].title;
    const [ja, ml] = STAGE_INFO[stage].body.split('\n');
    $('stageBody').innerHTML = `${esc(ja)}<span class="ml">${esc(ml)}</span>`;
    $('btnStageEnd').classList.toggle('hidden', stage !== 3);
    show('scrStage');
  }
  $('btnStageGo').addEventListener('click', () => renderTask(pendingIdx));
  $('btnStageEnd').addEventListener('click', () => {
    for (let i = pendingIdx; i < TASKS.length; i++) S.results[TASKS[i].id] = { status: 'skipped' };
    S.endedEarly = true; finish();
  });
  function enterTask(idx) {
    if (idx >= TASKS.length) return finish();
    const prev = TASKS[idx - 1];
    if (!prev || prev.stage !== TASKS[idx].stage) return showStage(TASKS[idx].stage, idx);
    renderTask(idx);
  }

  // ---------- 課題画面 ----------
  let cur = null;
  function renderTask(idx) {
    S.idx = idx;
    const t = TASKS[idx];
    const passage = t.reading === 'N5' ? S.meta.n5Passage : t.reading === 'N4' ? S.meta.n4Passage : null;
    const shown = passage ? passage.text : resolve(t.shown);
    cur = { task: t, heard: heardOf(t), shown, take: null, redoUsed: false, replays: 0, textShown: false, played: false };
    $('progressFill').style.width = (idx / TASKS.length * 100) + '%';
    $('tStep').textContent = `${idx + 1} / ${TASKS.length}`;
    $('tTitle').textContent = t.title;
    $('tGuide').textContent = t.guide;
    $('tShown').textContent = shown; $('tShown').classList.toggle('hidden', !shown || !!t.prepSec);
    $('tHeardText').textContent = cur.heard; $('tHeardText').classList.add('hidden');
    $('btnShowText').classList.toggle('hidden', !!t.reading);
    $('tPrep').classList.add('hidden');
    updateUpState();
    setRecUI('ready');
    show('scrTask');
    playThen(t.prepSec ? () => startPrep(t) : null);
  }

  async function playThen(after) {
    $('btnPlay').disabled = true; $('btnRec').disabled = true;
    $('btnPlay').innerHTML = '🔊 きいて ください…<span class="ml">Listen / Dengar</span>';
    const how = await playPrompt(cur.heard, cur.task.rate);
    if (how === 'stopped' || !cur) return;
    S.meta.promptAudio[cur.task.id] = how;
    cur.played = true;
    if (how === 'none') { $('tHeardText').classList.remove('hidden'); $('btnShowText').classList.add('hidden'); } // 音が出ない端末は試験官が読む
    $('btnRec').disabled = false;
    updatePlayLabel();
    if (after) after();
  }
  function updatePlayLabel() {
    const left = MAX_REPLAY - cur.replays, t = window.I18N.again;
    $('btnPlay').innerHTML = `▶ ${t.ja}（あと${Math.max(0, left)}かい）<span class="ml">${t.en} / ${t.id}</span>`;
    $('btnPlay').disabled = left <= 0 || (recorder && recorder.state === 'recording');
  }
  $('btnPlay').addEventListener('click', () => {
    if (!cur || (recorder && recorder.state === 'recording')) return;
    if (cur.played) cur.replays++;
    playThen(null);
  });
  $('btnShowText').addEventListener('click', () => { cur.textShown = true; $('tHeardText').classList.remove('hidden'); $('btnShowText').classList.add('hidden'); });

  function startPrep(t) {
    $('tShown').classList.remove('hidden'); $('tPrep').classList.remove('hidden');
    $('btnRec').disabled = true;
    let left = t.prepSec; $('tPrepSec').textContent = left;
    prepTimer = setInterval(() => { left--; $('tPrepSec').textContent = left; if (left <= 0) endPrep(); }, 1000);
  }
  function endPrep() {
    clearInterval(prepTimer); prepTimer = null;
    $('tPrep').classList.add('hidden'); $('btnRec').disabled = false; $('btnRec').click();
  }
  $('btnPrepSkip').addEventListener('click', endPrep);

  function setRecUI(state, sec) {
    const t = cur.task;
    $('btnRec').classList.toggle('hidden', state !== 'ready');
    $('btnStop').classList.toggle('hidden', state !== 'rec');
    $('btnNext').classList.toggle('hidden', state !== 'done');
    $('btnRedo').classList.toggle('hidden', state !== 'done' || cur.redoUsed);
    $('btnSkip').classList.toggle('hidden', t.stage !== 3 || state === 'rec');
    $('recState').classList.toggle('on', state === 'rec');
    $('recFill').style.width = state === 'rec' ? Math.min(100, (sec || 0) / t.maxSec * 100) + '%' : state === 'done' ? '100%' : '0';
    $('recState').textContent = state === 'rec' ? `● ろくおん ちゅう  ${Math.floor(sec || 0)} / ${t.maxSec} びょう`
      : state === 'done' ? `ろくおん できました（${Math.round(cur.take.sec)}びょう）` : '';
  }
  $('btnRec').addEventListener('click', async () => {
    stopPrompt();
    if (prepTimer) { clearInterval(prepTimer); prepTimer = null; $('tPrep').classList.add('hidden'); }
    $('btnPlay').disabled = true;
    setRecUI('rec', 0);
    try {
      await startRecording(cur.task.maxSec, (sec) => setRecUI('rec', sec), (blob, sec) => {
        cur.take = { blob, sec };
        setRecUI('done');
        updatePlayLabel();
        if (sec < 1.5) $('recState').textContent = 'みじかすぎます。もう いちど ろくおん して ください。';
      });
    } catch (e) { setRecUI('ready'); $('recState').textContent = 'マイクを開けません：' + e.message; }
  });
  $('btnStop').addEventListener('click', stopRecording);
  $('btnRedo').addEventListener('click', () => { cur.redoUsed = true; cur.take = null; setRecUI('ready'); updatePlayLabel(); });
  $('btnSkip').addEventListener('click', () => {
    stopPrompt(); stopRecording();
    S.results[cur.task.id] = { status: 'skipped', replays: cur.replays, textShown: cur.textShown };
    enterTask(S.idx + 1);
  });
  $('btnNext').addEventListener('click', () => {
    stopPrompt();
    const t = cur.task, take = cur.take;
    const r = S.results[t.id] = { status: 'uploading', blob: take.blob, replays: cur.replays, textShown: cur.textShown, durationSec: Math.round(take.sec), redo: cur.redoUsed };
    r.promise = uploadTake(t.id, r);   // 裏で送信しながら次の課題へ進む
    enterTask(S.idx + 1);
  });

  // ---------- 送信 ----------
  async function uploadTake(taskId, r) {
    r.status = 'uploading'; r.error = ''; updateUpState();
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (!r.enc) r.enc = await encodeTake(r.blob);
        const res = await api({ action: 'upload', session: S.session, taskId, mime: r.enc.mime, data: b64(r.enc.bytes), note: r.enc.note || '' }, 120000);
        Object.assign(r, { status: 'uploaded', mime: r.enc.mime, driveId: res.driveId, driveUrl: res.driveUrl });
        updateUpState(); return;
      } catch (e) {
        r.error = e.message;
        if (attempt < 3) await new Promise((ok) => setTimeout(ok, 2500 * attempt));
      }
    }
    r.status = 'error'; updateUpState();
  }
  function updateUpState() {
    if (!S) return;
    const rs = Object.values(S.results).filter((r) => r.status !== 'skipped');
    const ok = rs.filter((r) => r.status === 'uploaded').length;
    const ng = rs.filter((r) => r.status === 'error').length;
    const wait = rs.length - ok - ng;
    $('upState').textContent = rs.length ? `送信 ✓${ok}${wait ? ` …${wait}` : ''}${ng ? ` ✕${ng}` : ''}` : '';
    if (!$('scrSend').classList.contains('hidden')) renderSendList();
  }
  function renderSendList() {
    $('sendList').innerHTML = TASKS.map((t) => {
      const r = S.results[t.id];
      if (!r || r.status === 'skipped') return '';
      const cls = r.status === 'uploaded' ? 'ok' : r.status === 'error' ? 'ng' : 'wait';
      const st = r.status === 'uploaded' ? '保存済み' : r.status === 'error' ? '失敗：' + r.error : '送信中…';
      return `<li class="${cls}">${t.id} ${esc(t.title)}　${esc(st)}</li>`;
    }).join('');
  }

  // ---------- 採点 ----------
  async function finish() {
    stopPrompt(); closeMic();
    $('progressFill').style.width = '100%';
    show('scrSend');
    $('sendErr').textContent = ''; $('btnRetry').classList.add('hidden');
    $('sendMsg').textContent = '録音を送信しています…';
    renderSendList();
    await Promise.all(Object.values(S.results).map((r) => r.promise).filter(Boolean));
    renderSendList();
    const failed = Object.values(S.results).filter((r) => r.status === 'error');
    if (failed.length) {
      $('sendMsg').textContent = '';
      $('sendErr').textContent = `送信できなかった録音が ${failed.length} 件あります。理由を確認して「もう一度送る」を押してください。`;
      $('btnRetry').classList.remove('hidden');
      return;
    }
    $('sendMsg').textContent = 'AIが採点しています（2〜4分かかります。画面を閉じないでください）…';
    try {
      const res = await api({
        action: 'score', session: S.session, meta: S.meta, endedEarly: S.endedEarly,
        tasks: TASKS.map((t) => {
          const r = S.results[t.id] || { status: 'skipped' };
          const passage = t.reading === 'N5' ? S.meta.n5Passage : t.reading === 'N4' ? S.meta.n4Passage : null;
          return {
            id: t.id, stage: t.stage, title: t.title, heard: heardOf(t).replace(/\n/g, ' '),
            shown: passage ? passage.text : resolve(t.shown),
            status: r.status === 'uploaded' ? 'answered' : 'skipped',
            driveId: r.driveId || '', mime: r.mime || '',
            durationSec: r.durationSec || 0, replays: r.replays || 0, textShown: !!r.textShown,
            promptAudio: S.meta.promptAudio[t.id] || ''
          };
        })
      }, 360000);
      renderResult(res.result);
    } catch (e) {
      // Gemini の混雑は一時的なので、自動で最大3回やり直す（録音はDriveにあるので送り直し不要）
      if (/混雑|時間切れ/.test(e.message) && (S.autoRetry = (S.autoRetry || 0) + 1) <= 3) {
        let left = 60 * S.autoRetry;
        $('sendErr').textContent = '';
        const tick = () => { $('sendMsg').textContent = `AIが混雑しています。${left}秒後に自動でやり直します（${S.autoRetry}/3回目）…`; };
        tick();
        const iv = setInterval(() => { left--; tick(); if (left <= 0) { clearInterval(iv); finish(); } }, 1000);
        return;
      }
      $('sendMsg').textContent = '';
      $('sendErr').textContent = '採点でエラーが発生しました：' + e.message + '\n録音はDriveに保存済みです。時間をおいて「もう一度送る」を押すと再採点できます。';
      $('btnRetry').classList.remove('hidden');
    }
  }
  $('btnRetry').addEventListener('click', () => {
    S.autoRetry = 0;
    Object.entries(S.results).forEach(([id, r]) => { if (r.status === 'error') r.promise = uploadTake(id, r); });
    finish();
  });

  // ---------- 結果 ----------
  function renderResult(R) {
    inTest = false;
    if (R.showResult === 'none') { show('scrDone'); return; }   // 受験者には結果を見せない設定
    const full = R.showResult === 'full';
    $('resLevel').className = 'levelBadge ' + (R.level === 'N4' ? 'n4' : R.level === 'N5' ? 'n5' : 'pre');
    $('resLevel').textContent = R.levelLabel;
    $('resScore').innerHTML = scoreCard(R);
    $('resSelf').textContent = full ? `自己申告：${R.selfLevel}　／　判定：${R.levelLabel}` : '';
    const table = (name, x) => `<table><caption>${name}　<span class="${x.pass ? 'pass' : 'fail'}">${x.pass ? '合格' : '不合格'}</span></caption>
      ${x.domains.map((d) => `<tr><td>${esc(d.name)}</td><td class="n">${d.score} / ${d.max}</td></tr>`).join('')}
      <tr class="total"><td>合計（合格70）</td><td class="n">${x.total} / 100</td></tr></table>`;
    $('resTables').innerHTML = full ? table('A1（N5）評価', R.n5) + table('A2（N4）評価', R.n4) : '';
    $('resComments').innerHTML = full ? `<h3>よくできた点</h3><p>${esc(R.strengths)}</p><h3>課題</h3><p>${esc(R.weaknesses)}</p><h3>指導のポイント</h3><p>${esc(R.advice)}</p>` : '';
    $('resAudio').textContent = full && R.audio_quality_issue ? '音声の問題：' + R.audio_quality_issue : '';
    $('resNote').textContent = full ? '結果はスプレッドシートに保存しました。AI採点は目安です。最終判定は試験官が確認してください。'
      : 'この けっかは めやすです。/ This result is a guide. / Hasil ini hanya perkiraan.';
    $('btnNextPerson').classList.toggle('hidden', !full);
    show('scrResult');
  }

  /** 会話力スコア（200点満点）、前回との差、領域別の棒（黒い線＝前回） */
  function scoreCard(R) {
    const sc = R.score, prev = R.prev;
    let delta = '';
    if (prev) {
      const d = sc.total - prev.score;
      delta = `<span class="delta ${d > 0 ? 'up' : d < 0 ? 'down' : 'same'}">前回 ${prev.score} → ${d > 0 ? '+' : ''}${d}</span>`;
    }
    const rows = sc.domains.map((d, i) => {
      const pv = prev && prev.domains ? prev.domains[i] : null;
      return `<div class="dRow"><span>${esc(d.name)}</span>
        <span class="dBar"><i style="width:${d.score / d.max * 100}%"></i>${pv != null ? `<b style="left:${pv / d.max * 100}%"></b>` : ''}</span>
        <span class="dNum">${d.score} / ${d.max}${pv != null ? `（${d.score - pv >= 0 ? '+' : ''}${d.score - pv}）` : ''}</span></div>`;
    }).join('');
    return `<div class="scoreTop"><span>会話力スコア</span><span class="scoreNum">${sc.total}</span><span class="scoreMax">/ ${sc.max}</span>${delta}</div>
      <div class="nextGoal">${esc(R.nextText)}</div>${rows}
      <div class="legend">N5評価とN4評価の合計です。${prev ? `黒い線は前回（${esc(prev.date)}${prev.period ? '・' + esc(prev.period) : ''}）。` : ''}</div>`;
  }
  $('btnNextPerson').addEventListener('click', () => location.reload());

  // ---------- 設定・診断 ----------
  $('btnSettings').addEventListener('click', () => {
    if (inTest && !confirm('試験中です。設定を開きますか？')) return;
    $('cfgUrl').value = apiUrl(); $('cfgCode').value = accessCode(); $('cfgMsg').textContent = ''; $('cfgChecks').innerHTML = '';
    show($('scrSettings').classList.contains('hidden') ? 'scrSettings' : (accessCode() ? 'scrStart' : 'scrCode'));
  });
  $('btnCfgSave').addEventListener('click', () => { store.set('url', $('cfgUrl').value.trim()); store.set('code', $('cfgCode').value.trim()); show('scrStart'); });
  $('btnCfgTest').addEventListener('click', async () => {
    unlockPlayer();
    store.set('url', $('cfgUrl').value.trim()); store.set('code', $('cfgCode').value.trim());
    $('cfgMsg').textContent = '診断中…（30秒ほどかかります）'; $('cfgChecks').innerHTML = '';
    const local = [
      { name: 'このページが https で開かれている', ok: window.isSecureContext },
      { name: 'ブラウザが録音に対応している', ok: !!(navigator.mediaDevices && window.MediaRecorder), detail: recMime() || '形式不明' }
    ];
    let remote = [];
    try { remote = (await api({ action: 'diagnose' }, 90000)).checks; $('cfgMsg').textContent = ''; }
    catch (e) { remote = [{ name: 'GASに接続・アクセスコード', ok: false, detail: e.message }]; $('cfgMsg').textContent = ''; }
    $('cfgChecks').innerHTML = local.concat(remote).map((c) => `<li class="${c.ok ? 'ok' : 'ng'}">${esc(c.name)}${c.detail ? `<br><span class="note">${esc(c.detail)}</span>` : ''}</li>`).join('');
  });

  window.addEventListener('beforeunload', (e) => { if (inTest) { e.preventDefault(); e.returnValue = ''; } });
  i18nFill(document);
  // 起動時の画面：URLに ?c=コード があれば受験者として開始。試験官の設定がある端末は受付画面。それ以外はコード入力
  const urlCode = qs.get('c');
  if (urlCode) { $('fCode').value = urlCode; show('scrCode'); loginWithCode(urlCode); }
  else if (accessCode() && apiUrl()) show('scrStart');
  else { $('btnSettings').classList.add('hidden'); show('scrCode'); }
})();
