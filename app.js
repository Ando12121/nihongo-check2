/* 日本語会話レベル診断 フロントエンド
 * 流れ：受付 → マイク確認 → ステップ1(N5) → ステップ2(発表) → ステップ3(N4・スキップ可) → 送信・AI採点 → 結果
 * 録音は課題ごとに 16kHz/モノラルWAV に変換し、GAS経由で Google Drive と Gemini Files API に送る。
 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const CFG = window.APP_CONFIG || {};
  const TASKS = window.TASKS;
  const SCREENS = ['scrSettings', 'scrStart', 'scrMic', 'scrStage', 'scrTask', 'scrSend', 'scrResult'];
  const STAGE_INFO = {
    1: { title: 'ステップ1　きほん', body: 'これから にほんごで しつもんを します。きいて、こたえて ください。\nI will ask questions in Japanese. / Saya akan bertanya dalam bahasa Jepang.' },
    2: { title: 'ステップ2　はっぴょう', body: 'テーマを みて、1ぷん じゅんびを して から はなします。\nPrepare for 1 minute, then speak. / Siapkan 1 menit, lalu bicara.' },
    3: { title: 'ステップ3　チャレンジ', body: 'ここから すこし むずかしく なります。むずかしかったら「スキップ」を おして ください。\nIt gets harder. You may skip. / Lebih sulit. Boleh dilewati.' }
  };

  // ---------- 設定の保存（この端末のみ） ----------
  const store = {
    get(k) { try { return localStorage.getItem('jpcheck.' + k) || ''; } catch (e) { return ''; } },
    set(k, v) { try { localStorage.setItem('jpcheck.' + k, v); } catch (e) { /* 保存できない環境では無視 */ } }
  };
  const qs = new URLSearchParams(location.search);
  if (qs.get('api')) store.set('url', qs.get('api'));
  const apiUrl = () => store.get('url') || CFG.API_URL || '';
  const accessCode = () => store.get('code');

  // ---------- 状態 ----------
  let S = null;          // 受験セッション
  let stream = null;     // マイク
  let actx = null;       // AudioContext
  let recorder = null, chunks = [], recTimer = null, recStart = 0;
  let prepTimer = null;
  let inTest = false;

  function show(id) {
    SCREENS.forEach((s) => $(s).classList.toggle('hidden', s !== id));
    window.scrollTo(0, 0);
  }
  const resolve = (v) => (v && typeof v === 'object' ? v[S.meta.scene] : v) || '';
  const i18nFill = (root) => root.querySelectorAll('[data-i]').forEach((el) => {
    const t = window.I18N[el.dataset.i]; if (t) el.innerHTML = `${t.ja}<span class="ml">${t.en} / ${t.id}</span>`;
  });

  // ---------- 通信 ----------
  async function api(payload, timeoutMs = 120000) {
    const url = apiUrl();
    if (!url) throw new Error('GASのURLが設定されていません（右上の「設定」）');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      // Content-Typeを付けない＝text/plain の単純リクエスト（GASでCORSプリフライトを避ける）
      const res = await fetch(url, { method: 'POST', body: JSON.stringify({ ...payload, code: accessCode() }), signal: ctrl.signal });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || 'サーバーエラー');
      return json;
    } finally { clearTimeout(t); }
  }

  // ---------- 読み上げ（Web Speech API） ----------
  let jaVoice = null;
  function pickVoice() {
    if (!('speechSynthesis' in window)) return;
    const vs = speechSynthesis.getVoices().filter((v) => /^ja/i.test(v.lang));
    jaVoice = vs.find((v) => /google|kyoko|o-ren|haruka|nanami/i.test(v.name)) || vs[0] || null;
  }
  if ('speechSynthesis' in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
  const ttsAvailable = () => 'speechSynthesis' in window && !!jaVoice;

  function speak(text, rate) {
    return new Promise((done) => {
      if (!ttsAvailable() || !text) return done(false);
      speechSynthesis.cancel();
      // 長文が途中で切れるブラウザ対策として、文ごとに読み上げる
      const parts = text.split(/(?<=[。？！])/).map((s) => s.trim()).filter(Boolean);
      parts.forEach((p, i) => {
        const u = new SpeechSynthesisUtterance(p);
        u.lang = 'ja-JP'; u.voice = jaVoice; u.rate = rate || 0.8;
        if (i === parts.length - 1) { u.onend = () => done(true); u.onerror = () => done(false); }
        speechSynthesis.speak(u);
      });
    });
  }
  const stopSpeak = () => { if ('speechSynthesis' in window) speechSynthesis.cancel(); };

  // ---------- 音声 → 16kHz モノラル WAV ----------
  function ctx() { if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)(); return actx; }
  async function toWav(blob) {
    const buf = await ctx().decodeAudioData(await blob.arrayBuffer());
    const sr = CFG.SAMPLE_RATE || 16000;
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(buf.duration * sr)), sr);
    const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
    const pcm = (await off.startRendering()).getChannelData(0);
    const dv = new DataView(new ArrayBuffer(44 + pcm.length * 2));
    const w = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    w(36, 'data'); dv.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) { const s = Math.max(-1, Math.min(1, pcm[i])); dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
    return { bytes: new Uint8Array(dv.buffer), seconds: buf.duration };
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
  function startRecording(maxSec, onTick, onDone) {
    chunks = [];
    const mime = recMime();
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = () => { clearInterval(recTimer); onDone(new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' }), (Date.now() - recStart) / 1000); };
    recStart = Date.now();
    recorder.start(1000);
    recTimer = setInterval(() => {
      const sec = (Date.now() - recStart) / 1000;
      onTick(sec);
      if (sec >= maxSec) stopRecording();
    }, 200);
  }
  function stopRecording() { if (recorder && recorder.state !== 'inactive') recorder.stop(); }

  // ---------- 受付画面 ----------
  function fillPatternSelects() {
    const scene = $('fScene').value;
    [['fP5', 'N5'], ['fP4', 'N4']].forEach(([id, lv]) => {
      const sel = $(id);
      sel.innerHTML = '<option value="">ランダム</option>' +
        window.PASSAGES[lv][scene].map((p) => `<option value="${p.no}">${p.no}. ${p.title}</option>`).join('');
    });
  }
  $('fScene').addEventListener('change', fillPatternSelects);
  fillPatternSelects();

  function pickPassage(lv, scene, fixed) {
    const list = window.PASSAGES[lv][scene];
    return fixed ? list.find((p) => p.no === Number(fixed)) : list[Math.floor(Math.random() * list.length)];
  }

  $('btnStart').addEventListener('click', async () => {
    const msg = $('startMsg'); msg.textContent = '';
    const name = $('fName').value.trim();
    if (!name) { msg.textContent = '氏名を入力してください。'; return; }
    if (!$('fConsent').checked) { msg.textContent = '録音・AI採点の同意を確認してください。'; return; }
    if (!apiUrl() || !accessCode()) { msg.textContent = '右上の「設定」でGASのURLとアクセスコードを入力してください。'; return; }
    const scene = $('fScene').value;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    S = {
      session: `JP${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`,
      meta: {
        name, examineeId: $('fId').value.trim(), org: $('fOrg').value.trim(),
        selfLevel: $('fSelf').value, scene,
        n5Passage: pickPassage('N5', scene, $('fP5').value),
        n4Passage: pickPassage('N4', scene, $('fP4').value),
        userAgent: navigator.userAgent, tts: false
      },
      idx: 0, results: {}, endedEarly: false
    };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      msg.textContent = 'マイクを使えません。ブラウザのマイク許可を確認してください。\n' + e.message; return;
    }
    ctx().resume();
    pickVoice();
    S.meta.tts = ttsAvailable();
    inTest = true;
    startMeter();
    show('scrMic');
  });

  // ---------- マイク確認 ----------
  let meterRaf = null;
  function startMeter() {
    const an = ctx().createAnalyser(); an.fftSize = 512;
    ctx().createMediaStreamSource(stream).connect(an);
    const data = new Uint8Array(an.fftSize);
    const loop = () => {
      an.getByteTimeDomainData(data);
      let peak = 0; for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
      $('micLevel').style.width = Math.min(100, peak / 128 * 250) + '%';
      meterRaf = requestAnimationFrame(loop);
    };
    loop();
  }
  $('btnMicRec').addEventListener('click', () => {
    $('btnMicRec').disabled = true; $('micMsg').textContent = 'ろくおん ちゅう…';
    startRecording(3, () => {}, (blob) => {
      const a = new Audio(URL.createObjectURL(blob));
      $('micMsg').textContent = 'さいせい ちゅう… きこえましたか？';
      a.onended = () => { $('btnMicOk').disabled = false; $('btnMicRec').disabled = false; $('micMsg').textContent = ttsAvailable() ? '' : '※この端末では日本語の読み上げが使えません。質問文を表示しますので、試験官が読み上げてください。'; };
      a.play().catch(() => { $('btnMicOk').disabled = false; $('btnMicRec').disabled = false; });
    });
  });
  $('btnMicOk').addEventListener('click', () => { cancelAnimationFrame(meterRaf); $('progress').classList.remove('hidden'); enterTask(0); });

  // ---------- ステップ切り替え ----------
  let pendingIdx = 0;
  function showStage(stage, idx) {
    pendingIdx = idx;
    $('stageTitle').textContent = STAGE_INFO[stage].title;
    $('stageBody').innerHTML = STAGE_INFO[stage].body.replace(/\n/g, '<br><span class="ml">') + '</span>';
    $('btnStageEnd').classList.toggle('hidden', stage !== 3);
    show('scrStage');
  }
  $('btnStageGo').addEventListener('click', () => renderTask(pendingIdx));
  $('btnStageEnd').addEventListener('click', () => {
    for (let i = pendingIdx; i < TASKS.length; i++) S.results[TASKS[i].id] = { status: 'skipped' };
    S.endedEarly = true;
    finish();
  });

  function enterTask(idx) {
    if (idx >= TASKS.length) return finish();
    const prev = TASKS[idx - 1];
    if (!prev || prev.stage !== TASKS[idx].stage) return showStage(TASKS[idx].stage, idx);
    renderTask(idx);
  }

  // ---------- 課題画面 ----------
  let cur = null; // { task, heard, take: {blob, sec}, redoUsed, replays, textShown }
  function renderTask(idx) {
    S.idx = idx;
    const t = TASKS[idx];
    const passage = t.reading === 'N5' ? S.meta.n5Passage : t.reading === 'N4' ? S.meta.n4Passage : null;
    const heard = [resolve(t.heard), resolve(t.question)].filter(Boolean).join('\n');
    const shown = passage ? passage.text : resolve(t.shown);
    cur = { task: t, heard, shown, take: null, redoUsed: false, replays: 0, textShown: false, played: false };

    $('progressFill').style.width = (idx / TASKS.length * 100) + '%';
    $('tStep').textContent = `${idx + 1} / ${TASKS.length}`;
    $('tTitle').textContent = t.title;
    $('tGuide').textContent = t.guide;
    $('tShown').textContent = shown; $('tShown').classList.toggle('hidden', !shown || !!t.prepSec);
    $('tHeardText').textContent = heard;
    $('tHeardText').classList.toggle('hidden', ttsAvailable());          // 読み上げ不可なら最初から表示（試験官が読む）
    $('btnShowText').classList.toggle('hidden', !ttsAvailable() || !!t.reading);
    $('btnPlay').classList.toggle('hidden', !ttsAvailable());
    $('btnSkip').classList.toggle('hidden', t.stage !== 3);
    $('tPrep').classList.add('hidden');
    setRecUI('ready');
    show('scrTask');

    if (t.prepSec) { playThen(() => startPrep(t)); }
    else playThen(null);
  }

  function playThen(after) {
    $('btnPlay').disabled = true;
    speak(cur.heard, cur.task.rate).then(() => {
      cur.played = true;
      $('btnPlay').disabled = !ttsAvailable();
      updatePlayLabel();
      if (after) after();
    });
  }
  function updatePlayLabel() {
    const left = (CFG.MAX_REPLAY ?? 2) - cur.replays;
    const t = window.I18N.again;
    $('btnPlay').innerHTML = `▶ ${t.ja}（あと${Math.max(0, left)}かい）<span class="ml">${t.en} / ${t.id}</span>`;
    if (left <= 0) $('btnPlay').disabled = true;
  }
  $('btnPlay').addEventListener('click', () => {
    if (!cur || (recorder && recorder.state === 'recording')) return;
    if (cur.played) cur.replays++;
    playThen(null);
  });
  $('btnShowText').addEventListener('click', () => { cur.textShown = true; $('tHeardText').classList.remove('hidden'); $('btnShowText').classList.add('hidden'); });

  function startPrep(t) {
    $('tShown').classList.remove('hidden');
    $('tPrep').classList.remove('hidden');
    $('btnRec').disabled = true;
    let left = t.prepSec;
    $('tPrepSec').textContent = left;
    prepTimer = setInterval(() => { left--; $('tPrepSec').textContent = left; if (left <= 0) endPrep(); }, 1000);
  }
  function endPrep() {
    clearInterval(prepTimer); prepTimer = null;
    $('tPrep').classList.add('hidden'); $('btnRec').disabled = false;
    $('btnRec').click();
  }
  $('btnPrepSkip').addEventListener('click', endPrep);

  function setRecUI(state, sec) {
    const t = cur.task;
    $('btnRec').classList.toggle('hidden', state !== 'ready');
    $('btnRec').disabled = false;
    $('btnStop').classList.toggle('hidden', state !== 'rec');
    $('btnNext').classList.toggle('hidden', state !== 'done');
    $('btnRedo').classList.toggle('hidden', state !== 'done' || cur.redoUsed);
    $('btnSkip').classList.toggle('hidden', t.stage !== 3 || state === 'rec');
    $('recState').classList.toggle('on', state === 'rec');
    $('recFill').style.width = state === 'rec' ? Math.min(100, (sec || 0) / t.maxSec * 100) + '%' : state === 'done' ? '100%' : '0';
    $('recState').textContent = state === 'rec' ? `● ろくおん ちゅう  ${Math.floor(sec || 0)} / ${t.maxSec} びょう`
      : state === 'done' ? `ろくおん できました（${Math.round(cur.take.sec)}びょう）` : '';
  }

  $('btnRec').addEventListener('click', () => {
    stopSpeak();
    if (prepTimer) { clearInterval(prepTimer); prepTimer = null; $('tPrep').classList.add('hidden'); }
    $('btnPlay').disabled = true;
    setRecUI('rec', 0);
    startRecording(cur.task.maxSec, (sec) => setRecUI('rec', sec), (blob, sec) => {
      cur.take = { blob, sec };
      setRecUI('done');
      $('btnPlay').disabled = !ttsAvailable() || cur.replays >= (CFG.MAX_REPLAY ?? 2);
      if (sec < 1.5) $('recState').textContent = 'みじかすぎます。もう いちど ろくおん して ください。';
    });
  });
  $('btnStop').addEventListener('click', stopRecording);
  $('btnRedo').addEventListener('click', () => { cur.redoUsed = true; cur.take = null; setRecUI('ready'); });
  $('btnSkip').addEventListener('click', () => {
    stopSpeak(); stopRecording();
    S.results[cur.task.id] = { status: 'skipped', replays: cur.replays, textShown: cur.textShown };
    enterTask(S.idx + 1);
  });
  $('btnNext').addEventListener('click', () => {
    const t = cur.task, take = cur.take;
    const r = S.results[t.id] = { status: 'uploading', blob: take.blob, replays: cur.replays, textShown: cur.textShown, durationSec: Math.round(take.sec), redo: cur.redoUsed };
    r.promise = uploadTake(t.id, take.blob, r);   // 裏で送信しながら次の課題へ進む
    enterTask(S.idx + 1);
  });

  async function uploadTake(taskId, blob, r, attempt = 1) {
    try {
      if (!r.wav) r.wav = await toWav(blob);
      const res = await api({ action: 'upload', session: S.session, taskId, mime: 'audio/wav', data: b64(r.wav.bytes) }, 90000);
      Object.assign(r, { status: 'uploaded', fileUri: res.fileUri, fileName: res.fileName, mime: res.mimeType || 'audio/wav', driveId: res.driveId, driveUrl: res.driveUrl });
    } catch (e) {
      if (attempt < 3) { await new Promise((ok) => setTimeout(ok, 2000 * attempt)); return uploadTake(taskId, blob, r, attempt + 1); }
      r.status = 'error'; r.error = e.message;
    }
  }

  // ---------- 送信・採点 ----------
  async function finish() {
    $('progressFill').style.width = '100%';
    show('scrSend');
    $('sendErr').textContent = ''; $('btnRetry').classList.add('hidden');
    $('sendMsg').textContent = '録音を送信しています…';
    await Promise.all(Object.values(S.results).map((r) => r.promise).filter(Boolean));
    const failed = Object.entries(S.results).filter(([, r]) => r.status === 'error');
    if (failed.length) {
      $('sendErr').textContent = `送信できなかった録音があります（${failed.map(([id]) => id).join(', ')}）。通信を確認して「もう一度送る」を押してください。`;
      $('btnRetry').classList.remove('hidden');
      return;
    }
    $('sendMsg').textContent = 'AIが採点しています（1〜3分かかります）…';
    try {
      const payload = {
        action: 'score', session: S.session, meta: { ...S.meta }, endedEarly: S.endedEarly,
        tasks: TASKS.map((t) => {
          const r = S.results[t.id] || { status: 'skipped' };
          const passage = t.reading === 'N5' ? S.meta.n5Passage : t.reading === 'N4' ? S.meta.n4Passage : null;
          return {
            id: t.id, stage: t.stage, title: t.title,
            heard: [resolve(t.heard), resolve(t.question)].filter(Boolean).join(' '),
            shown: passage ? passage.text : resolve(t.shown),
            status: r.status === 'uploaded' ? 'answered' : 'skipped',
            fileUri: r.fileUri || '', fileName: r.fileName || '', mime: r.mime || '', driveId: r.driveId || '', driveUrl: r.driveUrl || '',
            durationSec: r.durationSec || 0, replays: r.replays || 0, textShown: !!r.textShown
          };
        })
      };
      const res = await api(payload, 330000);
      inTest = false;
      renderResult(res.result);
    } catch (e) {
      $('sendErr').textContent = '採点でエラーが発生しました：' + e.message + '\n録音はDriveに保存済みです。「もう一度送る」で再採点できます。';
      $('btnRetry').classList.remove('hidden');
    }
  }
  $('btnRetry').addEventListener('click', () => {
    Object.entries(S.results).forEach(([id, r]) => {
      if (r.status === 'error') { r.status = 'uploading'; r.promise = uploadTake(id, r.blob, r); }
    });
    finish();
  });

  // ---------- 結果 ----------
  function renderResult(R) {
    const cls = R.level === 'N4' ? 'n4' : R.level === 'N5' ? 'n5' : 'pre';
    $('resLevel').className = 'levelBadge ' + cls;
    $('resLevel').textContent = R.levelLabel;
    $('resSelf').textContent = `自己申告：${R.selfLevel}　／　判定：${R.levelLabel}`;
    const table = (name, x) => `<table><caption>${name}　<span class="${x.pass ? 'pass' : 'fail'}">${x.pass ? '合格' : '不合格'}</span></caption>
      ${x.domains.map((d) => `<tr><td>${d.name}</td><td class="n">${d.score} / ${d.max}</td></tr>`).join('')}
      <tr class="total"><td>合計（合格70）</td><td class="n">${x.total} / 100</td></tr></table>`;
    $('resTables').innerHTML = table('A1（N5）評価', R.n5) + table('A2（N4）評価', R.n4);
    const esc = (s) => String(s || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    $('resComments').innerHTML = `<h3>よくできた点</h3><p>${esc(R.strengths)}</p><h3>課題</h3><p>${esc(R.weaknesses)}</p><h3>指導のポイント</h3><p>${esc(R.advice)}</p>`;
    $('resAudio').textContent = R.audio_quality_issue ? '音声の問題：' + R.audio_quality_issue : '';
    show('scrResult');
  }
  $('btnNextPerson').addEventListener('click', () => location.reload());

  // ---------- 設定画面 ----------
  $('btnSettings').addEventListener('click', () => {
    if (inTest && !confirm('試験中です。設定を開きますか？')) return;
    $('cfgUrl').value = apiUrl(); $('cfgCode').value = accessCode(); $('cfgMsg').textContent = '';
    show($('scrSettings').classList.contains('hidden') ? 'scrSettings' : 'scrStart');
  });
  $('btnCfgSave').addEventListener('click', () => { store.set('url', $('cfgUrl').value.trim()); store.set('code', $('cfgCode').value.trim()); show('scrStart'); });
  $('btnCfgTest').addEventListener('click', async () => {
    store.set('url', $('cfgUrl').value.trim()); store.set('code', $('cfgCode').value.trim());
    $('cfgMsg').textContent = '接続中…';
    try { const r = await api({ action: 'ping' }, 20000); $('cfgMsg').textContent = `接続OK（モデル：${r.model}、保存先：${r.sheet}）`; }
    catch (e) { $('cfgMsg').textContent = '接続できません：' + e.message; }
  });

  window.addEventListener('beforeunload', (e) => { if (inTest) { e.preventDefault(); e.returnValue = ''; } });
  i18nFill(document);
  if (!apiUrl() || !accessCode()) $('btnSettings').click();
})();
