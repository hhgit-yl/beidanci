/* 词光 · 逐词精读背单词
 * 纯前端 + 轻服务端：
 *   - 文字内容：服务端 Edge 神经语音合成 → MP3 + 逐词时间轴（精确）
 *   - 音视频：浏览器端 Whisper（transformers.js）做逐词对齐，或导入 SRT/VTT 字幕
 *   - 导出：Canvas + MediaRecorder，音轨直接混流（不再需要共享屏幕）
 */
(function () {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const state = {
    items: [],
    current: null,
    playing: false,
    curWord: 0,
    speed: 1,
    mode: 'tts',            // 'tts' | 'media'
    mediaEl: null,
    tokens: [],
    wordCount: 0,
    wordSpans: [],
    settings: loadSettings(),
    exportRatio: '1080x1920',
    exportPerWord: 0.9,
    // 播放时间轴
    timeline: null,         // wid -> {s,e} 秒
    timeIndex: [],          // 排序后的 [{wid,s,e}]
    duration: 0,
    position: 0,
    srcNode: null,
    startedAt: 0,
    raf: null,
    engine: 'idle',         // 'buffer' | 'webspeech' | 'media'
    lastWid: -1,
    transcriptItem: null,
    pendingCues: null,
    // 学习增强
    sentences: [],
    curSent: -1,
    sentenceLoop: false,
    pauseAtEnd: false,
    followSent: true,
    abA: -1, abB: -1,
    vocab: loadVocab(),
    wordPopWid: -1,
  };

  const PALETTES = [
    { name: '经典米黄', bg: '#f5f1e8', text: '#2b2b2b', hl: '#e8743b' },
    { name: '豆沙绿',   bg: '#c7edcc', text: '#2f4f2f', hl: '#e0662b' },
    { name: '护眼黄',   bg: '#fdf6c8', text: '#5a4a1a', hl: '#d97706' },
    { name: '夜间黑',   bg: '#1e1e22', text: '#e8e8ea', hl: '#ff8c42' },
    { name: '羊皮纸',   bg: '#efe2c4', text: '#4a3a22', hl: '#a8442a' },
    { name: '天蓝',     bg: '#e3f2fd', text: '#103a5c', hl: '#e65100' },
    { name: '薄荷',     bg: '#e0f7f4', text: '#0f4a44', hl: '#ff6b35' },
  ];

  /* ================= 基础工具 ================= */
  let toastTimer = null;
  function toast(msg, ms = 2800) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), ms);
  }
  function uid() { return 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function norm(s) { return String(s).toLowerCase().replace(/[^a-z0-9']/g, ''); }

  /* ================= 生词本（持久化） ================= */
  function loadVocab() {
    try {
      const v = JSON.parse(localStorage.getItem('cikuang_vocab'));
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  }
  function saveVocab() {
    try { localStorage.setItem('cikuang_vocab', JSON.stringify(state.vocab)); } catch (e) {}
    updateVocabBadge();
  }
  function vocabKey(word, source) { return norm(word) + '|' + norm(source || ''); }
  function hasVocab(word, source) {
    const k = vocabKey(word, source);
    return state.vocab.some((v) => vocabKey(v.word, v.source) === k);
  }
  function toggleVocab(word, source, time) {
    const k = vocabKey(word, source);
    const idx = state.vocab.findIndex((v) => vocabKey(v.word, v.source) === k);
    if (idx >= 0) state.vocab.splice(idx, 1);
    else state.vocab.unshift({ word, source: source || '', time: time || 0, at: Date.now() });
    saveVocab();
    renderVocabList();
    markSavedWords();
    return idx < 0;
  }
  function updateVocabBadge() {
    const b = $('#vocabCount');
    if (!b) return;
    b.textContent = state.vocab.length;
    b.hidden = state.vocab.length === 0;
  }
  function renderVocabList() {
    const box = $('#vocabList');
    if (!box) return;
    $('#vocabTotal').textContent = state.vocab.length;
    if (!state.vocab.length) {
      box.innerHTML = '<div class="vocab-empty">还没有收藏的词。点阅读区任意单词即可加入。</div>';
      return;
    }
    box.innerHTML = '';
    state.vocab.forEach((v, i) => {
      const row = document.createElement('div');
      row.className = 'vocab-row';
      row.innerHTML = `<span class="vocab-word">${esc(v.word)}</span>
        <span class="vocab-meta">${esc(v.source || '未命名')} · ${fmtSec(v.time || 0)}</span>
        <button class="vocab-del" type="button" aria-label="移除" data-vi="${i}">
          <svg class="ico" viewBox="0 0 24 24"><use href="#i-trash" /></svg>
        </button>`;
      row.querySelector('[data-vi]').addEventListener('click', () => {
        state.vocab.splice(i, 1); saveVocab(); renderVocabList(); markSavedWords();
      });
      box.appendChild(row);
    });
  }
  function csvCell(s) { return '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"'; }
  function exportVocabCsv() {
    const rows = [['词语', '来源', '时间秒', '收藏时间'].map(csvCell).join(',')];
    state.vocab.forEach((v) => rows.push([v.word, v.source, (v.time || 0).toFixed(2), new Date(v.at || Date.now()).toLocaleString('zh-CN')].map(csvCell).join(',')));
    downloadBlob(new Blob(['\ufeff' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' }), 'vocabulary.csv');
    toast('已导出 vocabulary.csv');
  }

  /* ================= 分句与对齐质量 ================= */
  function splitSentences(tokens, wordCount) {
    const out = [];
    let startWid = -1, parts = [];
    for (const tok of tokens) {
      if (tok.isWord && startWid < 0) startWid = tok.wid;
      parts.push(tok.text);
      if (tok.isWord && /[.!?]["'”’)\]]*$/.test(tok.text)) {
        const text = parts.join('').trim();
        if (text) out.push({ text, startWid, endWid: tok.wid });
        startWid = -1; parts = [];
      }
    }
    const rest = parts.join('').trim();
    if (rest && startWid >= 0) out.push({ text: rest, startWid, endWid: Math.max(startWid, wordCount - 1) });
    return out;
  }
  const QUALITY = {
    exact:     { label: '精确 · 神经语音', cls: 'q-exact' },
    whisper:   { label: '转写 · 可复核',   cls: 'q-whisper' },
    subtitle:  { label: '字幕对齐',        cls: 'q-subtitle' },
    estimated: { label: '按词长估算',      cls: 'q-estimated' },
    none:      { label: '未对齐',          cls: 'q-none' },
  };
  function renderQuality() {
    const tag = $('#qualityTag');
    if (!tag) return;
    const q = QUALITY[(state.current && state.current.alignQuality) || 'none'] || QUALITY.none;
    tag.textContent = q.label;
    tag.className = 'tag quality ' + q.cls;
    tag.hidden = false;
    tag.title = q.label === '按词长估算'
      ? '当前高亮按词长估算，建议导入 SRT/VTT 字幕或点「智能对齐」获得词级时间轴'
      : q.label;
  }
  function fmtSec(sec) {
    sec = Math.max(0, Number(sec) || 0);
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }
  function srtTime(sec) {
    sec = Math.max(0, Number(sec) || 0);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
    const ms = Math.round((sec - Math.floor(sec)) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  }

  let audioCtx = null;
  function getCtx() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }
  function b64ToBuf(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  /* ================= 分词 ================= */
  function tokenize(text) {
    const raw = String(text || '').match(/(\s+)|(\S+)/g) || [];
    const tokens = [];
    let wordIdx = 0;
    for (const t of raw) {
      if (/^\s+$/.test(t)) tokens.push({ text: t, isSpace: true, isWord: false, wid: -1 });
      else {
        const isWord = /[A-Za-z]/.test(t);
        tokens.push({ text: t, isSpace: false, isWord, wid: isWord ? wordIdx++ : -1 });
      }
    }
    return { tokens, wordCount: wordIdx };
  }

  /* ================= HTML 正文提取 ================= */
  function extractFromHTML(html, fallbackTitle) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const t = doc.querySelector('title');
    const title = (t && t.textContent.trim()) || fallbackTitle || '网页内容';
    const root = doc.body || doc.documentElement;
    root.querySelectorAll('script,style,noscript,nav,header,footer,aside,form,svg,iframe,button').forEach((n) => n.remove());
    const text = (root.textContent || '').replace(/\s+/g, ' ').trim();
    return { title, text };
  }

  /* ================= 字幕解析 ================= */
  function parseTime(s) {
    s = String(s).trim();
    const m = s.match(/(\d+):(\d+):(\d+)[.,](\d+)/);
    if (m) return +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000;
    const m2 = s.match(/(\d+):(\d+)[.,](\d+)/);
    if (m2) return +m2[1] * 60 + +m2[2] + +m2[3] / 1000;
    return NaN;
  }
  function parseSubtitle(str) {
    const clean = String(str).replace(/\r/g, '').replace(/^WEBVTT[^\n]*\n?/i, '');
    const blocks = clean.split(/\n\s*\n/);
    const cues = [];
    for (const b of blocks) {
      const lines = b.split('\n').filter((l) => l.trim() !== '');
      const ti = lines.findIndex((l) => l.includes('-->'));
      if (ti < 0) continue;
      const parts = lines[ti].split('-->');
      const start = parseTime(parts[0]);
      const end = parseTime(parts[1]);
      const text = lines.slice(ti + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\{[^}]+\}/g, '').trim();
      if (text && !isNaN(start) && !isNaN(end)) cues.push({ start, end, text });
    }
    return cues;
  }

  /* ================= 时间轴构建 ================= */
  function buildTimelineFromWords(words, tokens) {
    const tw = tokens.filter((t) => t.isWord);
    const map = {};
    if (!words || !words.length || !tw.length) return map;

    if (words.length === tw.length) {
      tw.forEach((t, i) => { map[t.wid] = { s: words[i].s, e: words[i].e }; });
      return map;
    }
    // 按归一化文本贪心匹配
    let j = 0;
    for (let i = 0; i < tw.length; i++) {
      const n = norm(tw[i].text);
      let k = -1;
      for (let x = j; x < Math.min(words.length, j + 10); x++) {
        if (norm(words[x].w) === n) { k = x; break; }
      }
      if (k >= 0) { map[tw[i].wid] = { s: words[k].s, e: words[k].e }; j = k + 1; }
    }
    // 缺失的按前后插值
    const first = words[0], last = words[words.length - 1];
    const totalS = first.s, totalE = last.e;
    tw.forEach((t, i) => {
      if (map[t.wid]) return;
      const frac = tw.length > 1 ? i / (tw.length - 1) : 0;
      map[t.wid] = { s: totalS + (totalE - totalS) * frac, e: totalS + (totalE - totalS) * frac + 0.05 };
    });
    return map;
  }

  function timelineFromCues(cues, tokens) {
    const tw = tokens.filter((t) => t.isWord);
    const map = {};
    let wi = 0;
    for (const cue of cues) {
      const cw = cue.text.match(/[A-Za-z][A-Za-z'’-]*/g) || [];
      const matched = [];
      for (const w of cw) {
        while (wi < tw.length && norm(tw[wi].text) !== norm(w)) wi++;
        if (wi < tw.length) { matched.push(wi); wi++; }
      }
      if (!matched.length) continue;
      const totalLen = matched.reduce((a, i) => a + tw[i].text.length, 0) || 1;
      let acc = cue.start;
      for (const i of matched) {
        const d = (cue.end - cue.start) * (tw[i].text.length / totalLen);
        map[tw[i].wid] = { s: acc, e: acc + d };
        acc += d;
      }
    }
    return map;
  }

  function computeEvenTimings(tokens, dur) {
    const words = tokens.filter((t) => t.isWord);
    const total = words.reduce((s, t) => s + Math.max(1, t.text.length), 0) || 1;
    let acc = 0; const map = {};
    words.forEach((t) => {
      const w = Math.max(1, t.text.length);
      const d = dur * w / total;
      map[t.wid] = { s: acc, e: acc + d }; acc += d;
    });
    return map;
  }

  function buildTimeIndex() {
    state.timeIndex = state.timeline
      ? Object.keys(state.timeline).map((k) => ({ wid: +k, s: state.timeline[k].s, e: state.timeline[k].e })).sort((a, b) => a.s - b.s)
      : [];
  }

  /* ================= 导入 ================= */
  async function importLink(url) {
    if (!/^https?:\/\//i.test(url)) { toast('请输入合法的 http(s) 链接'); return; }
    toast('正在抓取链接…', 5000);
    let html = null;
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error('status');
      html = await res.text();
    } catch (e) {
      try {
        const res = await fetch('/api/proxy?url=' + encodeURIComponent(url));
        if (!res.ok) throw new Error('proxy');
        html = await res.text();
      } catch (e2) { toast('抓取失败（跨域或被拦截）。请用本地服务器打开后重试。'); return; }
    }
    const { title, text } = extractFromHTML(html, url);
    if (!text) { toast('未能从页面提取到正文文字'); return; }
    addItem({ title, type: 'link', source: 'link', text, mediaURL: null, mediaKind: null });
    toast('链接已导入：' + title);
    closeModal('#importModal');
  }

  function importFiles(files) {
    let n = 0;
    files.forEach((file) => {
      const name = file.name.toLowerCase();
      const isVideo = file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/.test(name);
      const isAudio = file.type.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|aac|flac)$/.test(name);
      const isHtml = file.type === 'text/html' || /\.(html?)$/.test(name);
      const isText = /\.(txt|md)$/.test(name) || file.type === 'text/plain';

      if (isVideo || isAudio) {
        addItem({ title: file.name, type: isVideo ? 'video' : 'audio', source: 'file', text: '', mediaURL: URL.createObjectURL(file), mediaKind: isVideo ? 'video' : 'audio' });
        n++;
      } else if (isHtml) {
        const r = new FileReader();
        r.onload = () => { const { title, text } = extractFromHTML(r.result, file.name); addItem({ title, type: 'html', source: 'file', text, mediaURL: null, mediaKind: null }); toast('已导入网页：' + title); };
        r.readAsText(file); n++;
      } else if (isText) {
        const r = new FileReader();
        r.onload = () => { addItem({ title: file.name, type: 'text', source: 'file', text: r.result, mediaURL: null, mediaKind: null }); toast('已导入文本：' + file.name); };
        r.readAsText(file); n++;
      } else toast('不支持的文件类型：' + file.name);
    });
    if (n) closeModal('#importModal');
  }

  function importText() {
    const val = $('#textInput').value.trim();
    if (!val) { toast('请输入文字内容'); return; }
    const title = $('#textTitle').value.trim() || ('文字 ' + (state.items.length + 1));
    addItem({ title, type: 'text', source: 'text', text: val, mediaURL: null, mediaKind: null });
    $('#textInput').value = ''; $('#textTitle').value = '';
    toast('已添加：' + title);
    closeModal('#importModal');
  }

  function addItem(item) {
    item.id = uid();
    item.wordTimings = null; item.tts = null; item.cues = null;
    state.items.unshift(item);
    renderList();
    if (!state.current) openItem(item);
  }

  /* ================= 列表 ================= */
  function renderList() {
    const list = $('#itemList');
    $('#itemCount').textContent = state.items.length + ' 项';
    if (!state.items.length) {
      list.innerHTML = '<div class="empty"><p>还没有内容。</p><p>点顶部的「导入」，支持网页链接、本地文件或直接粘贴文字。</p></div>';
      return;
    }
    list.innerHTML = '';
    state.items.forEach((it) => {
      const card = document.createElement('div');
      card.className = 'item-card' + (state.current && state.current.id === it.id ? ' active' : '');
      const tag = it.mediaURL ? '<span class="tag media">媒体</span>'
        : it.source === 'link' ? '<span class="tag link">链接</span>' : '<span class="tag">文本</span>';
      const q = QUALITY[it.alignQuality || (it.aligned ? 'whisper' : 'none')] || QUALITY.none;
      const badge = (it.alignQuality || it.aligned) ? `<span class="tag quality ${q.cls}">${q.label}</span>` : '';
      const snip = (it.text || '（仅媒体，可添加文字稿 / 字幕）').slice(0, 90);
      card.innerHTML = `
        <div class="ic-top">
          <div class="ic-title">${esc(it.title)}</div>
          <button class="ic-del" type="button" data-del="${it.id}" aria-label="删除" title="删除">
            <svg class="ico" viewBox="0 0 24 24"><use href="#i-trash" /></svg>
          </button>
        </div>
        <div class="ic-meta">${tag}${badge}</div>
        <div class="ic-snippet">${esc(snip)}</div>`;
      card.addEventListener('click', (e) => {
        const del = e.target.closest('[data-del]');
        if (del) { e.stopPropagation(); deleteItem(del.dataset.del); return; }
        openItem(it);
        if (window.matchMedia('(max-width: 900px)').matches) document.body.classList.remove('nav-open');
      });
      list.appendChild(card);
    });
  }

  function deleteItem(id) {
    const it = state.items.find((x) => x.id === id);
    if (it && it.mediaURL) URL.revokeObjectURL(it.mediaURL);
    state.items = state.items.filter((x) => x.id !== id);
    if (state.current && state.current.id === id) { stopPlay(); state.current = null; showReaderEmpty(); }
    renderList();
  }

  /* ================= 阅读器 ================= */
  function openItem(item) {
    stopPlay();
    state.current = item;
    state.curWord = 0; state.lastWid = -1; state.position = 0;
    state.curSent = -1; state.abA = -1; state.abB = -1;
    updateAbBtn();
    state.timeline = null; state.timeIndex = []; state.duration = 0;
    state.engine = 'idle'; state.srcNode = null;
    hideWordPop();

    $('#readerEmpty').hidden = true;
    $('#readerView').hidden = false;
    $('#stageTitle').textContent = item.title;
    $('#alignStatus').textContent = '';
    if (!item.alignQuality) item.alignQuality = 'none';

    const v = $('#mediaVideo'), a = $('#mediaAudio');
    v.hidden = true; a.hidden = true; v.src = ''; a.src = '';
    v.onloadedmetadata = null; a.onloadedmetadata = null;
    state.mediaEl = null;

    if (item.mediaURL) {
      $('#mediaTools').hidden = false;
      if (item.mediaKind === 'video') { v.src = item.mediaURL; v.hidden = false; state.mediaEl = v; }
      else { a.src = item.mediaURL; a.hidden = false; state.mediaEl = a; }
      state.mode = 'media';
      $('#stageType').textContent = item.mediaKind === 'video' ? '视频' : '音频';
      $('#stageType').className = 'tag media';
      if (state.mediaEl) {
        state.mediaEl.onloadedmetadata = () => {
          state.duration = state.mediaEl.duration || 0;
          if (!state.timeline && item.text) {
            state.timeline = computeEvenTimings(state.tokens, state.duration);
            buildTimeIndex();
            item.alignQuality = 'estimated';
            renderQuality();
          }
          if (!state.timeline && item.wordTimings) {
            state.timeline = item.wordTimings; buildTimeIndex();
          }
          renderSentences();
        };
      }
    } else {
      $('#mediaTools').hidden = true;
      state.mode = 'tts';
      $('#stageType').textContent = '文本';
      $('#stageType').className = 'tag';
    }

    const { tokens, wordCount } = tokenize(item.text || '');
    state.tokens = tokens;
    state.wordCount = wordCount;

    // 已有时间轴
    if (item.wordTimings) { state.timeline = item.wordTimings; buildTimeIndex(); }
    else if (item.cues) { state.timeline = timelineFromCues(item.cues, tokens); buildTimeIndex(); }
    if (item.tts) {
      state.engine = 'buffer';
      if (!state.timeline && item.tts.timings) { state.timeline = item.tts.timings; buildTimeIndex(); }
      state.duration = item.tts.duration || state.duration;
    }
    if (state.timeline && !state.duration) {
      const last = state.timeIndex[state.timeIndex.length - 1];
      if (last) state.duration = last.e;
    }

    if (!item.alignQuality || item.alignQuality === 'none') {
      item.alignQuality = item.tts ? 'exact' : item.cues ? 'subtitle' : item.wordTimings ? 'whisper'
        : item.mediaURL ? 'estimated' : 'none';
    }

    state.sentences = splitSentences(tokens, wordCount);
    renderTextFlow(tokens);
    renderSentences();
    renderQuality();
    state.curWord = 0;
    updateHighlight();
    updateProgress(0);
    renderList();
  }

  function renderTextFlow(tokens) {
    const flow = $('#textFlow');
    flow.innerHTML = '';
    state.wordSpans = [];
    const src = (state.current && state.current.title) || '';
    for (const tok of tokens) {
      if (tok.isSpace) flow.appendChild(document.createTextNode(tok.text));
      else {
        const span = document.createElement('span');
        span.className = 'w';
        span.textContent = tok.text;
        if (tok.isWord) {
          span.dataset.wid = tok.wid;
          if (hasVocab(tok.text, src)) span.classList.add('saved');
          state.wordSpans[tok.wid] = span;
        }
        flow.appendChild(span);
      }
    }
  }
  function markSavedWords() {
    const src = (state.current && state.current.title) || '';
    state.wordSpans.forEach((s) => {
      if (!s) return;
      s.classList.toggle('saved', hasVocab(s.textContent, src));
    });
  }

  function updateHighlight() {
    state.wordSpans.forEach((s) => s && s.classList.remove('active'));
    const s = state.wordSpans[state.curWord];
    if (s) {
      s.classList.add('active');
      if (s.scrollIntoView) s.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    updateSentenceActive(state.curWord);
  }
  function updateProgress(ratio) { $('#progressBar').style.width = clamp(ratio * 100, 0, 100) + '%'; }

  function sentTime(s) {
    const a = state.timeline && state.timeline[s.startWid];
    const b = state.timeline && state.timeline[s.endWid];
    return { s: a ? a.s : 0, e: b ? b.e : (a ? a.e : 0) };
  }
  function renderSentences() {
    const list = $('#sentenceList');
    if (!list) return;
    $('#sentenceCount').textContent = state.sentences.length + ' 句';
    const q = ($('#sentenceSearch').value || '').trim().toLowerCase();
    list.innerHTML = '';
    let shown = 0;
    state.sentences.forEach((s, i) => {
      if (q && !s.text.toLowerCase().includes(q)) return;
      shown++;
      const t = sentTime(s);
      const row = document.createElement('div');
      row.className = 'sentence-row' + (i === state.curSent ? ' active' : '');
      row.dataset.si = i;
      row.innerHTML = `<span class="sr-time">${fmtSec(t.s)}</span><span class="sr-text">${esc(s.text)}</span>`;
      row.addEventListener('click', () => playSentence(i));
      list.appendChild(row);
    });
    if (!shown) list.innerHTML = '<div class="sp-empty">没有匹配的句子</div>';
  }
  function updateSentenceActive(wid) {
    if (wid < 0 || !state.sentences.length) return;
    let idx = -1;
    for (let i = 0; i < state.sentences.length; i++) {
      const s = state.sentences[i];
      if (wid >= s.startWid && wid <= s.endWid) { idx = i; break; }
    }
    if (idx === state.curSent) return;
    state.curSent = idx;
    $$('.sentence-row').forEach((el) => el.classList.toggle('active', +el.dataset.si === idx));
    if (idx >= 0 && state.followSent && !$('#sentencePanel').classList.contains('collapsed')) {
      const el = $(`.sentence-row[data-si="${idx}"]`);
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }
  function playSentence(i) {
    const s = state.sentences[i];
    if (!s) return;
    state.curSent = i;
    $$('.sentence-row').forEach((el) => el.classList.toggle('active', +el.dataset.si === i));
    seekWord(s.startWid);
    if (!state.playing) startPlay();
  }
  function updateAbBtn() {
    const b = $('#btnAB');
    if (!b) return;
    b.textContent = state.abA < 0 ? 'A-B' : state.abB < 0 ? 'A…' : 'A→B';
    b.classList.toggle('active', state.abA >= 0);
    b.title = state.abA < 0 ? 'A-B 循环：点一次设起点'
      : state.abB < 0 ? 'A-B 循环：再点一次设终点'
      : 'A-B 循环已开启，点第三次清除';
  }
  function showWordPop(wid, span) {
    const pop = $('#wordPop');
    if (!pop || !span) return;
    state.wordPopWid = wid;
    $('#wpWord').textContent = span.textContent;
    const src = (state.current && state.current.title) || '';
    const saved = hasVocab(span.textContent, src);
    $('#btnWpSave').textContent = saved ? '移出生词' : '收藏生词';
    pop.hidden = false;
    const r = span.getBoundingClientRect();
    const pw = pop.offsetWidth || 260, ph = pop.offsetHeight || 48;
    const left = clamp(r.left + r.width / 2 - pw / 2, 10, Math.max(10, window.innerWidth - pw - 10));
    const top = r.top - ph - 10 > 8 ? r.top - ph - 10 : Math.min(r.bottom + 10, window.innerHeight - ph - 10);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }
  function hideWordPop() {
    const pop = $('#wordPop');
    if (pop) pop.hidden = true;
    state.wordPopWid = -1;
  }

  function showReaderEmpty() { $('#readerEmpty').hidden = false; $('#readerView').hidden = true; }

  /* ================= 播放：统一入口 ================= */
  function setPlayBtn(playing) {
    const b = $('#btnPlay');
    if (!b) return;
    b.classList.toggle('is-playing', !!playing);
    const label = playing ? '暂停' : '播放';
    b.setAttribute('aria-label', label);
    b.title = label + ' / 暂停';
  }

  async function togglePlay() {
    if (!state.current) return;
    if (state.playing) pausePlay(); else await startPlay();
  }

  async function startPlay() {
    const item = state.current;
    if (!item) return;
    if (state.wordCount === 0 && !state.mediaEl) { toast('该项没有可朗读的文字或媒体'); return; }

    if (state.mode === 'media' && state.mediaEl) {
      state.playing = true; setPlayBtn(true);
      if (state.mediaEl.ended) state.mediaEl.currentTime = 0;
      state.mediaEl.playbackRate = state.speed;
      try { await state.mediaEl.play(); } catch (e) { toast('媒体播放失败：' + e.message); }
      startMediaLoop();
      return;
    }

    state.playing = true; setPlayBtn(true);
    try { getCtx(); } catch (e) {} // 在用户手势内解锁音频
    if (item.tts) { playBuffer(); return; }
    if (state.engine === 'webspeech') { speakWord(state.curWord); return; }

    try {
      await prepareTts(item);
      if (!state.playing) return;
      playBuffer();
    } catch (e) {
      state.engine = 'webspeech';
      toast('语音合成不可用，已回退浏览器朗读');
      speakWord(state.curWord);
    }
  }

  function pausePlay() {
    state.playing = false; setPlayBtn(false);
    if (state.mode === 'media' && state.mediaEl) { state.mediaEl.pause(); stopRaf(); return; }
    if (state.engine === 'buffer') {
      state.position = currentBufferTime();
      stopSource(); stopRaf();
    } else {
      if (window.speechSynthesis) window.speechSynthesis.cancel();
    }
  }

  function stopPlay() {
    state.playing = false; setPlayBtn(false);
    if (state.mediaEl) { try { state.mediaEl.pause(); } catch (e) {} }
    stopRaf(); stopSource();
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  }

  function stopRaf() { if (state.raf) cancelAnimationFrame(state.raf); state.raf = null; }
  function stopSource() {
    if (state.srcNode) {
      try { state.srcNode.onended = null; state.srcNode.stop(); } catch (e) {}
      try { state.srcNode.disconnect(); } catch (e) {}
      state.srcNode = null;
    }
  }
  function currentBufferTime() {
    if (state.engine !== 'buffer' || !state.current || !state.current.tts) return state.position;
    const t = (getCtx().currentTime - state.startedAt) * state.speed;
    return clamp(t, 0, state.current.tts.duration || 0);
  }

  /* ================= TTS 合成 ================= */
  async function prepareTts(item) {
    if (item.tts && item.tts.voice === state.settings.voice) return item.tts;
    if (item.tts) item.tts = null;
    if (location.protocol === 'file:') throw new Error('需要本地服务器');
    toast('正在合成语音…', 8000);
    const res = await fetch('/api/tts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: item.text, voice: state.settings.voice || 'en-US-AriaNeural' }),
    });
    const j = await res.json();
    if (!j.ok) throw new Error(j.error || 'tts failed');
    const ctx = getCtx();
    const segs = [];
    for (const seg of j.segments) {
      const ab = b64ToBuf(seg.audio);
      const buf = await ctx.decodeAudioData(ab);
      segs.push({ buf, words: seg.words });
    }
    if (!segs.length) throw new Error('empty audio');
    const sr = segs[0].buf.sampleRate || ctx.sampleRate;
    const totalSamples = segs.reduce((a, s) => a + s.buf.length, 0);
    const combined = ctx.createBuffer(1, Math.max(1, totalSamples), sr);
    let sampleOffset = 0, cum = 0; const allWords = [];
    for (const s of segs) {
      combined.copyToChannel(s.buf.getChannelData(0), 0, sampleOffset);
      sampleOffset += s.buf.length;
      for (const w of s.words) allWords.push({ w: w.w, s: w.s + cum, e: w.e + cum });
      cum += s.buf.duration;
    }
    const timings = buildTimelineFromWords(allWords, state.tokens);
    item.tts = { buffer: combined, duration: combined.duration, timings, words: allWords, voice: state.settings.voice };
    item.alignQuality = 'exact';
    if (!state.timeline) { state.timeline = timings; buildTimeIndex(); }
    state.duration = combined.duration;
    renderQuality(); renderSentences(); renderList();
    return item.tts;
  }

  function playBuffer() {
    const item = state.current; if (!item || !item.tts) return;
    const ctx = getCtx();
    stopSource();
    const src = ctx.createBufferSource();
    src.buffer = item.tts.buffer;
    src.playbackRate.value = state.speed;
    src.connect(ctx.destination);
    let off = state.position;
    if (off >= item.tts.duration - 0.03) off = 0;
    src.start(0, off);
    state.srcNode = src;
    state.startedAt = ctx.currentTime - off / state.speed;
    state.engine = 'buffer';
    startTextLoop();
  }

  function startTextLoop() {
    stopRaf();
    const loop = () => {
      if (!state.playing || !state.current || !state.current.tts) return;
      const t = currentBufferTime();
      state.position = t;
      if (state.wordCount) setWordByTime(t);
      updateProgress(t / (state.current.tts.duration || 1));
      if (t >= (state.current.tts.duration || 0) - 0.01) { finishPlay(); return; }
      state.raf = requestAnimationFrame(loop);
    };
    state.raf = requestAnimationFrame(loop);
  }

  function setWordByTime(t) {
    if (!state.timeIndex.length) return;
    let wid = -1;
    for (const it of state.timeIndex) { if (t >= it.s && t < it.e) { wid = it.wid; break; } }
    if (wid < 0) wid = t < state.timeIndex[0].s ? state.timeIndex[0].wid : state.timeIndex[state.timeIndex.length - 1].wid;
    if (wid >= 0 && wid !== state.lastWid) {
      const prev = state.lastWid;
      const s = state.sentences[state.curSent];
      if (state.abB >= 0 && wid >= state.abB && prev < state.abB) { seekWord(state.abA); return; }
      if (state.sentenceLoop && s && wid > s.endWid && prev <= s.endWid) { seekWord(s.startWid); return; }
      if (state.pauseAtEnd && !state.sentenceLoop && s && wid > s.endWid && prev <= s.endWid) {
        state.lastWid = s.endWid; state.curWord = s.endWid; updateHighlight();
        pausePlay();
        return;
      }
      state.lastWid = wid; state.curWord = wid; updateHighlight();
    }
  }

  /* ================= 媒体播放 ================= */
  function startMediaLoop() {
    stopRaf();
    const loop = () => {
      if (!state.playing || !state.mediaEl) return;
      const t = state.mediaEl.currentTime;
      if (state.wordCount && state.timeline) setWordByTime(t);
      updateProgress(t / (state.mediaEl.duration || state.duration || 1));
      if (state.mediaEl.ended) { finishPlay(); return; }
      state.raf = requestAnimationFrame(loop);
    };
    state.raf = requestAnimationFrame(loop);
  }

  function finishPlay() {
    state.playing = false; setPlayBtn(false);
    stopRaf(); stopSource();
    if (state.mode === 'media') { /* 保留位置 */ } else state.position = 0;
  }

  /* ================= 浏览器朗读兜底 ================= */
  function speakWord(i) {
    if (!window.speechSynthesis) { toast('当前浏览器不支持语音合成'); return; }
    const tok = state.tokens.find((t) => t.isWord && t.wid === i);
    if (!tok) { finishPlay(); return; }
    const u = new SpeechSynthesisUtterance(tok.text.replace(/[‘’]/g, "'"));
    u.lang = 'en-US'; u.rate = state.speed;
    u.onstart = () => {
      state.curWord = i; state.lastWid = i; updateHighlight();
      updateProgress(state.wordCount > 1 ? i / (state.wordCount - 1) : 0);
    };
    u.onend = () => {
      if (!state.playing) return;
      if (i < state.wordCount - 1) speakWord(i + 1); else finishPlay();
    };
    u.onerror = () => { if (i < state.wordCount - 1) speakWord(i + 1); else finishPlay(); };
    window.speechSynthesis.speak(u);
  }

  /* ================= 跳词 ================= */
  function seekWord(i) {
    if (!state.current) return;
    i = clamp(i, 0, Math.max(0, state.wordCount - 1));
    state.curWord = i; state.lastWid = i;
    const t = state.timeline && state.timeline[i] ? state.timeline[i].s : 0;

    if (state.mode === 'media' && state.mediaEl) {
      state.mediaEl.currentTime = t;
      state.duration = state.mediaEl.duration || state.duration;
      if (!state.playing) updateProgress(t / (state.duration || 1));
    } else if (state.current.tts) {
      state.position = t;
      if (state.playing) { stopSource(); playBuffer(); }
      else { setWordByTime(t); updateProgress(t / (state.current.tts.duration || 1)); }
    } else {
      state.position = t;
      if (state.playing) { if (window.speechSynthesis) window.speechSynthesis.cancel(); speakWord(i); }
    }
    updateHighlight();
  }

  /* ================= 设置 / 主题 ================= */
  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem('cikuang_settings'));
      if (s) return Object.assign({ bg: '#f5f1e8', text: '#2b2b2b', hl: '#e8743b', fontSize: 28, voice: 'en-US-AriaNeural', whisperModel: 'Xenova/whisper-tiny.en' }, s);
    } catch (e) {}
    return { bg: '#f5f1e8', text: '#2b2b2b', hl: '#e8743b', fontSize: 28, voice: 'en-US-AriaNeural', whisperModel: 'Xenova/whisper-tiny.en' };
  }
  function saveSettings() { localStorage.setItem('cikuang_settings', JSON.stringify(state.settings)); }

  function applyTheme() {
    const r = document.documentElement.style;
    r.setProperty('--bg', state.settings.bg);
    r.setProperty('--text', state.settings.text);
    r.setProperty('--hl', state.settings.hl);
    r.setProperty('--font-size', state.settings.fontSize + 'px');
    $('#bgColor').value = state.settings.bg;
    $('#textColor').value = state.settings.text;
    $('#hlColor').value = state.settings.hl;
    $('#fontSize').value = state.settings.fontSize;
    $('#fontSizeVal').textContent = state.settings.fontSize + 'px';
    $('#voiceSel').value = state.settings.voice || 'en-US-AriaNeural';
    $('#whisperModel').value = state.settings.whisperModel || 'Xenova/whisper-tiny.en';
    renderPalettes();
  }
  function renderPalettes() {
    const box = $('#paletteList'); box.innerHTML = '';
    PALETTES.forEach((p) => {
      const el = document.createElement('div');
      const active = p.bg === state.settings.bg && p.text === state.settings.text && p.hl === state.settings.hl;
      el.className = 'palette' + (active ? ' active' : '');
      el.innerHTML = `<div class="swatch" style="background:${p.bg};color:${p.text}">Aa</div><div>${p.name}</div>`;
      el.addEventListener('click', () => { state.settings.bg = p.bg; state.settings.text = p.text; state.settings.hl = p.hl; saveSettings(); applyTheme(); });
      box.appendChild(el);
    });
  }

  /* ================= Whisper 对齐 ================= */
  let tfModule = null, asrPipe = null, asrKey = '';

  async function loadTransformers() {
    if (tfModule) return tfModule;
    const urls = [
      'https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2',
      'https://fastly.jsdelivr.net/npm/@xenova/transformers@2.17.2',
      'https://unpkg.com/@xenova/transformers@2.17.2',
    ];
    let lastErr;
    for (const u of urls) {
      try { tfModule = await import(u); break; } catch (e) { lastErr = e; }
    }
    if (!tfModule) throw new Error('模型库加载失败：' + (lastErr && lastErr.message));
    const env = tfModule.env;
    env.allowLocalModels = false;
    env.remoteHost = 'https://hf-mirror.com';
    env.remotePathTemplate = '{model}/resolve/{revision}/';
    try { env.backends.onnx.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/'; } catch (e) {}
    return tfModule;
  }

  async function getAsrPipe(model, onProgress) {
    const m = await loadTransformers();
    if (asrPipe && asrKey === model) return asrPipe;
    asrKey = model;
    asrPipe = await m.pipeline('automatic-speech-recognition', model, {
      quantized: true,
      progress_callback: (p) => {
        if (!onProgress) return;
        if (p.status === 'progress' && p.progress != null) onProgress('加载模型 ' + Math.round(p.progress) + '%');
        else if (p.status === 'download') onProgress('下载 ' + (p.file || ''));
      },
    });
    return asrPipe;
  }

  async function resample16k(audioBuffer) {
    const target = 16000;
    const len = Math.max(1, Math.ceil(audioBuffer.duration * target));
    const off = new OfflineAudioContext(1, len, target);
    const src = off.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(off.destination);
    src.start();
    const r = await off.startRendering();
    return r.getChannelData(0);
  }

  async function alignItem(item) {
    if (!item.mediaURL) { toast('仅音视频内容可智能对齐'); return; }
    const status = $('#alignStatus');
    const setS = (s) => { status.textContent = s; };
    try {
      setS('读取音频…');
      const ctx = getCtx();
      const ab = await (await fetch(item.mediaURL)).arrayBuffer();
      const audioBuf = await ctx.decodeAudioData(ab);
      setS('重采样…');
      const pcm = await resample16k(audioBuf);
      const model = state.settings.whisperModel || 'Xenova/whisper-tiny.en';
      const asr = await getAsrPipe(model, setS);
      setS('识别中…');

      // 25 秒分段 + 1 秒重叠，手动偏移时间戳
      const SR = 16000, CH = 25, OV = 1;
      const total = pcm.length / SR;
      const words = [];
      let prevEnd = 0;
      for (let start = 0; start < total; start += CH - OV) {
        const s0 = Math.floor(start * SR);
        const s1 = Math.min(pcm.length, Math.floor((start + CH) * SR));
        const seg = pcm.subarray(s0, s1);
        if (seg.length < SR * 0.3) break;
        const out = await asr(seg, { return_timestamps: 'word' });
        for (const c of out.chunks || []) {
          const ws = start + (c.timestamp[0] || 0);
          const we = Math.max(ws + 0.05, start + (c.timestamp[1] || 0));
          if (ws < prevEnd - 0.05) continue; // 去重叠
          const w = (c.text || '').trim();
          if (!w) continue;
          words.push({ w, s: ws, e: we });
        }
        prevEnd = start + (out.chunks && out.chunks.length ? (out.chunks[out.chunks.length - 1].timestamp[1] || 0) : CH);
      }

      if (!words.length) throw new Error('未识别到语音内容');

      if (!item.text || !item.text.trim()) {
        item.text = words.map((w) => w.w).join(' ');
        const t = tokenize(item.text);
        state.tokens = t.tokens; state.wordCount = t.wordCount;
        renderTextFlow(state.tokens);
      }
      const timings = buildTimelineFromWords(words, state.tokens);
      item.wordTimings = timings;
      item.aligned = true;
      item.alignQuality = 'whisper';
      item.tts = null;
      state.timeline = timings; buildTimeIndex();
      state.duration = item.mediaEl ? (state.mediaEl.duration || total) : total;
      state.curWord = 0; state.lastWid = -1;
      updateHighlight();
      renderList();
      setS('');
      toast('对齐完成，共 ' + Object.keys(timings).length + ' 词');
    } catch (e) {
      setS('');
      const msg = e && e.message ? e.message : String(e);
      toast('对齐失败：' + msg + '（视频可改用「文字稿/字幕」导入 SRT/VTT）', 6000);
    }
  }

  /* ================= 文字稿 / 字幕 ================= */
  function openTranscriptModal(item) {
    state.transcriptItem = item;
    state.pendingCues = item.cues || null;
    $('#transcriptText').value = item.text || '';
    $('#whisperModel').value = state.settings.whisperModel || 'Xenova/whisper-tiny.en';
    $('#transcriptFile').value = '';
    openModal('#transcriptModal');
  }

  function applyTranscript() {
    const item = state.transcriptItem;
    if (!item) return false;
    const text = $('#transcriptText').value.trim();
    item.text = text;
    if (state.pendingCues && state.pendingCues.length) {
      item.cues = state.pendingCues;
      const { tokens } = tokenize(text);
      item.wordTimings = timelineFromCues(item.cues, tokens);
      item.aligned = true;
      item.alignQuality = 'subtitle';
    } else {
      item.cues = null;
      // 手动文字稿没有时间轴，交给智能对齐或按词长估算
      item.wordTimings = null;
      item.alignQuality = item.mediaURL ? 'estimated' : 'none';
    }
    // 完整重开，确保时间轴/时长/渲染全部重算
    openItem(item);
    renderList();
    return true;
  }

  /* ================= 离线学习包（ZIP，零依赖） ================= */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function utf8Bytes(str) { return new TextEncoder().encode(str); }
  function zipStore(files) {
    const enc = files.map((f) => {
      const name = utf8Bytes(f.name);
      const data = typeof f.data === 'string' ? utf8Bytes(f.data) : f.data;
      return { name, data, crc: crc32(data), offset: 0 };
    });
    let localSize = 0, cdSize = 0;
    enc.forEach((e) => { localSize += 30 + e.name.length + e.data.length; cdSize += 46 + e.name.length; });
    const out = new Uint8Array(localSize + cdSize + 22);
    const dv = new DataView(out.buffer);
    let p = 0;
    enc.forEach((e) => {
      e.offset = p;
      dv.setUint32(p, 0x04034b50, true);
      dv.setUint16(p + 4, 20, true); dv.setUint16(p + 6, 0x0800, true);
      dv.setUint16(p + 8, 0, true); dv.setUint16(p + 10, 0, true); dv.setUint16(p + 12, 0, true);
      dv.setUint32(p + 14, e.crc, true); dv.setUint32(p + 18, e.data.length, true); dv.setUint32(p + 22, e.data.length, true);
      dv.setUint16(p + 26, e.name.length, true); dv.setUint16(p + 28, 0, true);
      p += 30;
      out.set(e.name, p); p += e.name.length;
      out.set(e.data, p); p += e.data.length;
    });
    const cdStart = p;
    enc.forEach((e) => {
      dv.setUint32(p, 0x02014b50, true);
      dv.setUint16(p + 4, 20, true); dv.setUint16(p + 6, 20, true);
      dv.setUint16(p + 8, 0x0800, true); dv.setUint16(p + 10, 0, true);
      dv.setUint16(p + 12, 0, true); dv.setUint16(p + 14, 0, true);
      dv.setUint32(p + 16, e.crc, true); dv.setUint32(p + 20, e.data.length, true); dv.setUint32(p + 24, e.data.length, true);
      dv.setUint16(p + 28, e.name.length, true); dv.setUint16(p + 30, 0, true); dv.setUint16(p + 32, 0, true);
      dv.setUint16(p + 34, 0, true); dv.setUint16(p + 36, 0, true);
      dv.setUint32(p + 38, 0, true); dv.setUint32(p + 42, e.offset, true);
      p += 46;
      out.set(e.name, p); p += e.name.length;
    });
    dv.setUint32(p, 0x06054b50, true);
    dv.setUint16(p + 4, 0, true); dv.setUint16(p + 6, 0, true);
    dv.setUint16(p + 8, enc.length, true); dv.setUint16(p + 10, enc.length, true);
    dv.setUint32(p + 12, p - cdStart, true); dv.setUint32(p + 16, cdStart, true);
    dv.setUint16(p + 20, 0, true);
    return out;
  }
  function audioBufferToWavDataUri(buf) {
    const ch = buf.numberOfChannels, len = buf.length, sr = buf.sampleRate;
    const bytes = 44 + len * ch * 2;
    const ab = new ArrayBuffer(bytes), dv = new DataView(ab);
    const wr = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    wr(0, 'RIFF'); dv.setUint32(4, bytes - 8, true); wr(8, 'WAVE'); wr(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, ch, true);
    dv.setUint32(24, sr, true); dv.setUint32(28, sr * ch * 2, true);
    dv.setUint16(32, ch * 2, true); dv.setUint16(34, 16, true);
    wr(36, 'data'); dv.setUint32(40, len * ch * 2, true);
    const chans = []; for (let c = 0; c < ch; c++) chans.push(buf.getChannelData(c));
    let off = 44;
    for (let i = 0; i < len; i++) for (let c = 0; c < ch; c++) {
      const v = clamp(chans[c][i], -1, 1);
      dv.setInt16(off, v < 0 ? v * 0x8000 : v * 0x7fff, true); off += 2;
    }
    const u8 = new Uint8Array(ab);
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return 'data:audio/wav;base64,' + btoa(s);
  }
  function buildSrt() {
    return state.sentences.map((s, i) => {
      const t = sentTime(s);
      return `${i + 1}\n${srtTime(t.s)} --> ${srtTime(Math.max(t.e, t.s + 0.1))}\n${s.text}\n`;
    }).join('\n');
  }
  function buildPackNotes(item) {
    const q = QUALITY[item.alignQuality] || QUALITY.none;
    const lines = [`# ${item.title || '未命名'}`, '', `- 时间轴来源：${q.label}`, `- 词数：${state.wordCount}`, `- 句数：${state.sentences.length}`, '', '## 逐句精读'];
    state.sentences.forEach((s, i) => {
      const t = sentTime(s);
      lines.push('', `### ${i + 1}. ${s.text}`, '', `[回听 ${fmtSec(t.s)}](study.html?t=${t.s.toFixed(3)})`);
    });
    lines.push('', '## 使用说明', '', '用浏览器打开 study.html 即可逐词高亮跟读；音视频材料请把原声文件放在同目录并命名为 audio.mp3（或自行在 study.html 中替换音频路径）。', '识别与对齐可能出错，遇到专名、数字、否定词请结合原声复核。');
    return lines.join('\n');
  }
  function buildPackVocabCsv(item) {
    const src = item.title || '';
    const rows = [['词语', '起始秒', '已收藏'].map(csvCell).join(',')];
    state.tokens.filter((t) => t.isWord).forEach((t) => {
      const time = state.timeline && state.timeline[t.wid] ? state.timeline[t.wid].s : 0;
      rows.push([t.text, time.toFixed(2), hasVocab(t.text, src) ? '是' : ''].map(csvCell).join(','));
    });
    return '\ufeff' + rows.join('\r\n');
  }

  /* ================= 导出 ================= */
  function pickMime() {
    const cands = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
    for (const c of cands) if (window.MediaRecorder && MediaRecorder.isTypeSupported(c)) return c;
    return '';
  }

  function layoutTokens(tokens, ctx, maxW, lineH, padX, startY) {
    let x = padX, y = startY, lineStart = padX;
    const placed = [];
    for (const tok of tokens) {
      const w = ctx.measureText(tok.text).width;
      if (!tok.isSpace && x > lineStart && x + w > maxW) { x = lineStart; y += lineH; }
      placed.push({ tok, x, y, w });
      x += w;
    }
    return placed;
  }

  /* ---- 导出文件落盘 / 列表 ---- */
  async function saveExportToServer(blob, fileName) {
    if (location.protocol === 'file:') return null; // 没有服务器
    try {
      const r = await fetch('/api/save-export?name=' + encodeURIComponent(fileName), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.ok ? j : null;
    } catch (e) { return null; }
  }

  function downloadBlob(blob, fileName) {
    const u = URL.createObjectURL(blob);
    const aEl = document.createElement('a');
    aEl.href = u; aEl.download = fileName;
    document.body.appendChild(aEl);
    aEl.click();
    aEl.remove();
    setTimeout(() => URL.revokeObjectURL(u), 5000);
  }

  function buildStudyHtml(item) {
    const st = state.settings;
    let audioUri = null;
    if (item.tts && item.tts.buffer) {
      try {
        const wav = audioBufferToWavDataUri(item.tts.buffer);
        if (wav.length < 9 * 1024 * 1024) audioUri = wav;
      } catch (e) {}
    }
    const data = {
      title: item.title || '未命名',
      bg: st.bg, text: st.text, hl: st.hl, fontSize: st.fontSize,
      tokens: state.tokens.map((t) => ({ t: t.text, w: t.isWord, wid: t.wid })),
      timeline: state.timeline || {},
      sentences: state.sentences,
      audio: audioUri,
      mediaName: item.mediaURL ? 'audio.mp3' : null,
      quality: (QUALITY[item.alignQuality] || QUALITY.none).label
    };
    const json = JSON.stringify(data).replace(/</g, '\\u003c');

    const tpl = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>__TITLE__</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
:root{--bg:#f5f1e8;--text:#2b2b2b;--hl:#e8743b;--fs:28px}
.wrap{max-width:760px;margin:0 auto;padding:24px 20px 130px}
h1{font-size:20px;margin:0 0 4px}
.sub{font-size:12px;opacity:.62;margin:0 0 20px}
.flow{font-family:Georgia,"Times New Roman",serif;font-size:var(--fs);line-height:1.85;letter-spacing:.01em}
.w{cursor:pointer;border-radius:3px;transition:background .12s,color .12s}
.w.active{background:var(--hl);color:#fff}
.w.saved{text-decoration:underline dotted var(--hl);text-underline-offset:.22em}
.bar{position:fixed;left:0;right:0;bottom:0;background:rgba(255,255,255,.94);backdrop-filter:blur(10px);border-top:1px solid #e3e6ee;padding:12px 16px;display:flex;align-items:center;gap:10px;justify-content:center;flex-wrap:wrap}
.bar button{height:36px;padding:0 14px;border:1px solid #d7dce7;border-radius:9px;background:#fff;color:#252b36;font-size:13px;cursor:pointer}
.bar button.main{background:#3b5bdb;border-color:#3b5bdb;color:#fff;font-weight:600}
.bar select{height:36px;border:1px solid #d7dce7;border-radius:9px;background:#fff;color:#252b36;padding:0 8px}
.panel{max-width:760px;margin:28px auto 0;background:#fff;border:1px solid #e6e9ef;border-radius:12px;overflow:hidden;color:#252b36}
.ph{padding:12px 16px;border-bottom:1px solid #e6e9ef;font-size:13px;font-weight:700;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.ph input{flex:1;min-width:120px;height:30px;border:1px solid #dde1ea;border-radius:7px;padding:0 10px;font-size:12px}
.srow{padding:9px 16px;border-bottom:1px solid #f1f3f7;font-size:13px;line-height:1.6;cursor:pointer}
.srow:hover{background:#f6f7f9}
.srow.active{background:#eef1fe;border-left:3px solid #3b5bdb;font-weight:600}
.srow .tm{display:inline-block;width:44px;color:#666e7d;font-size:11px;font-variant-numeric:tabular-nums}
.note{font-size:12px;color:#666e7d;margin:8px 0 0}
</style></head><body>
<div class="wrap"><h1>__TITLE__</h1><p class="sub">逐词精读学习包 · 时间轴：__QUALITY__ · 点词可收藏</p><div class="flow" id="flow"></div><p class="note" id="note"></p></div>
<div class="panel"><div class="ph"><span>逐句精听</span><input id="q" placeholder="搜索句子…"></div><div id="slist"></div></div>
<div class="bar">
<button id="prev" type="button">上一句</button>
<button class="main" id="play" type="button">播放</button>
<button id="next" type="button">下一句</button>
<select id="speed"><option value="0.75">0.75×</option><option value="1" selected>1.0×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option></select>
</div>
<script>
const D=__JSON__;
const VK='studypack_vocab_'+D.title;
let saved={};try{saved=JSON.parse(localStorage.getItem(VK))||{}}catch(e){}
const spans=[],rows=[];
const flow=document.getElementById('flow'),slist=document.getElementById('slist');
document.documentElement.style.setProperty('--bg',D.bg);
document.documentElement.style.setProperty('--text',D.text);
document.documentElement.style.setProperty('--hl',D.hl);
document.documentElement.style.setProperty('--fs',D.fontSize+'px');
D.tokens.forEach(function(tk){
 if(!tk.w){flow.appendChild(document.createTextNode(tk.t));return;}
 const s=document.createElement('span');s.className='w'+(saved[tk.t]?' saved':'');s.textContent=tk.t;s.dataset.wid=tk.wid;
 s.addEventListener('click',function(){if(saved[tk.t]){delete saved[tk.t];s.classList.remove('saved');}else{saved[tk.t]=1;s.classList.add('saved');}try{localStorage.setItem(VK,JSON.stringify(saved));}catch(e){}});
 spans[tk.wid]=s;flow.appendChild(s);
});
const audio=D.audio?new Audio(D.audio):(D.mediaName?new Audio(D.mediaName):null);
if(audio&&D.audio){audio.preload='auto';}
if(!audio){document.getElementById('note').textContent='本材料未内嵌音频：纯文字导出时请先在应用内播放一次以生成语音；媒体材料请把原声命名为 audio.mp3 放在同目录。';}
let cur=0,playing=false,timer=null,t0=0,base=0;
function tOf(wid){const x=D.timeline[wid];return x?x.s:0;}
function totalDur(){const ks=Object.keys(D.timeline);return ks.length?D.timeline[ks[ks.length-1]].e:0;}
function fmt(sec){const m=Math.floor(sec/60),s=Math.floor(sec%60);return ('0'+m).slice(-2)+':'+('0'+s).slice(-2);}
function parseT(s){const m=String(s).trim().match(/(\\d+):(\\d+)(?:\\.(\\d+))?/);return m?(+m[1]*60+ +m[2]+(m[3]?+('0.'+m[3]):0)):0;}
function widAt(t){let best=0;for(const w of D.tokens){if(!w.w)continue;const x=D.timeline[w.wid];if(x&&x.s<=t)best=w.wid;else if(x)break;}return best;}
function highlight(wid){cur=wid;spans.forEach(function(s){if(s)s.classList.remove('active');});if(spans[wid])spans[wid].classList.add('active');
 let si=-1;D.sentences.forEach(function(s,i){if(wid>=s.startWid&&wid<=s.endWid)si=i;});
 rows.forEach(function(r,i){r.classList.toggle('active',i===si);});
 if(si>=0&&rows[si]&&rows[si].scrollIntoView)rows[si].scrollIntoView({block:'nearest'});
}
function renderList(q){slist.innerHTML='';rows.length=0;D.sentences.forEach(function(s,i){
 if(q&&s.text.toLowerCase().indexOf(q.toLowerCase())<0)return;
 const d=document.createElement('div');d.className='srow';d.innerHTML='<span class="tm">'+fmt(tOf(s.startWid))+'</span>'+s.text;
 d.addEventListener('click',function(){seek(s.startWid);if(!playing)play();});slist.appendChild(d);rows[i]=d;
});}
function seek(wid){const t=tOf(wid);if(audio){audio.currentTime=t;base=t;}else{base=t;t0=performance.now();}highlight(wid);}
function step(){if(!playing)return;let t;
 if(audio){t=audio.currentTime;if(audio.ended){stop();return;}}
 else{t=base+(performance.now()-t0)/1000*parseFloat(document.getElementById('speed').value);}
 highlight(widAt(t));timer=requestAnimationFrame(step);
}
function play(){if(playing)return;playing=true;document.getElementById('play').textContent='暂停';
 const sp=parseFloat(document.getElementById('speed').value);
 if(audio){audio.playbackRate=sp;audio.play().catch(function(){});}
 else{base=tOf(cur);t0=performance.now();}
 timer=requestAnimationFrame(step);
}
function stop(){playing=false;document.getElementById('play').textContent='播放';if(timer)cancelAnimationFrame(timer);if(audio)audio.pause();}
document.getElementById('play').addEventListener('click',function(){if(playing)stop();else play();});
document.getElementById('prev').addEventListener('click',function(){let i=-1;D.sentences.forEach(function(s,k){if(cur>=s.startWid&&cur<=s.endWid)i=k;});seek(D.sentences[Math.max(0,i-1)||0].startWid);});
document.getElementById('next').addEventListener('click',function(){let i=-1;D.sentences.forEach(function(s,k){if(cur>=s.startWid&&cur<=s.endWid)i=k;});seek(D.sentences[Math.min(D.sentences.length-1,i+1)].startWid);});
document.getElementById('speed').addEventListener('change',function(){if(audio)audio.playbackRate=parseFloat(this.value);});
document.getElementById('q').addEventListener('input',function(){renderList(this.value);});
renderList('');highlight(0);
const q=parseT(location.search.slice(1).split('t=')[1]||'');if(q>0)seek(widAt(q));
</script></body></html>`;
    return tpl.replace(/__TITLE__/g, esc(data.title)).replace('__QUALITY__', esc(data.quality)).replace('__JSON__', json);
  }

  async function exportStudyPack() {
    const item = state.current;
    if (!item || !item.text) { toast('请先选择有文字的内容'); return; }
    if (state.mode === 'tts' && !state.timeline) {
      try { await prepareTts(item); } catch (e) { toast('语音合成失败，学习包将不含内嵌音频'); }
    }
    const safe = (item.title || '学习包').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const files = [
      { name: 'study.html', data: buildStudyHtml(item) },
      { name: 'captions.srt', data: buildSrt() },
      { name: 'vocabulary.csv', data: buildPackVocabCsv(item) },
      { name: 'notes.md', data: buildPackNotes(item) },
      { name: 'text.txt', data: item.text },
    ];
    try {
      const zip = zipStore(files);
      const blob = new Blob([zip], { type: 'application/zip' });
      const name = safe + '-学习包.zip';
      const saved = await saveExportToServer(blob, name);
      if (saved) {
        toast('学习包已保存到 exports/：' + saved.file);
        loadExports();
      } else {
        downloadBlob(blob, name);
        toast('学习包已导出：' + files.length + ' 个文件');
      }
    } catch (e) {
      toast('学习包导出失败：' + (e && e.message ? e.message : e));
    }
  }

  function fmtSize(n) {
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function fmtTime(ms) {
    const d = new Date(ms);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  async function loadExports() {
    const box = $('#exportList');
    if (!box) return;
    if (location.protocol === 'file:') {
      $('#exportDirPath').textContent = '本地文件模式：无服务器，导出走浏览器下载';
      box.innerHTML = '<div class="export-empty">当前是直接双击打开的 index.html，无法落盘。请用 node server.js 启动后再导出。</div>';
      return;
    }
    box.innerHTML = '<div class="export-empty">读取中…</div>';
    try {
      const r = await fetch('/api/exports', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      $('#exportDirPath').textContent = j.dir || 'exports/';
      const files = j.files || [];
      if (!files.length) {
        box.innerHTML = '<div class="export-empty">还没有导出文件，点上面「开始导出」。</div>';
        return;
      }
      box.innerHTML = files.map((f) => (
        '<div class="export-item">' +
          '<div class="ei-main">' +
            '<div class="ei-name" title="' + esc(f.file) + '">' + esc(f.file) + '</div>' +
            '<div class="ei-meta">' + fmtSize(f.size) + ' · ' + fmtTime(f.mtime) + '</div>' +
          '</div>' +
          '<a class="ei-get" href="' + esc(f.url) + '" download>下载</a>' +
        '</div>'
      )).join('');
    } catch (e) {
      $('#exportDirPath').textContent = 'exports/（服务器未响应）';
      box.innerHTML = '<div class="export-empty">读取失败：' + esc(e && e.message ? e.message : String(e)) + '</div>';
    }
  }

  async function startExport() {
    const item = state.current;
    if (!item) { toast('请先选择要导出的内容'); return; }
    try { getCtx(); } catch (e) {} // 手势内解锁音频，避免 await 后被静音
    const [W, H] = state.exportRatio.split('x').map(Number);
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!window.MediaRecorder || !canvas.captureStream) {
      toast('当前环境不支持视频录制，请用 https 或 localhost 打开'); return;
    }

    stopPlay();

    // 预排版
    const { tokens, wordCount } = tokenize(item.text || '');
    const fontPx = Math.round(W / 22);
    const fontFamily = '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.font = `${fontPx}px ${fontFamily}`;
    ctx.textBaseline = 'alphabetic';
    const pad = Math.round(W * 0.08);
    const maxW = W - pad * 2;
    const lineH = Math.round(fontPx * 1.7);
    const placed = layoutTokens(tokens, ctx, maxW, lineH, pad, Math.round(H * 0.16));

    const drawFrame = (active) => {
      ctx.fillStyle = state.settings.bg; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = state.settings.text; ctx.globalAlpha = 0.55;
      ctx.font = `${Math.round(fontPx * 0.5)}px ${fontFamily}`;
      const title = (item.title || '').slice(0, 40);
      ctx.fillText(title, pad, Math.round(H * 0.1));
      ctx.globalAlpha = 1;
      ctx.font = `${fontPx}px ${fontFamily}`;
      for (const p of placed) {
        if (p.tok.isSpace) continue;
        const isActive = p.tok.isWord && p.tok.wid === active;
        if (isActive) {
          ctx.fillStyle = state.settings.hl;
          ctx.fillRect(p.x - 3, p.y - fontPx, p.w + 6, fontPx + 10);
          ctx.fillStyle = '#ffffff';
        } else ctx.fillStyle = state.settings.text;
        ctx.fillText(p.tok.text, p.x, p.y);
      }
    };

    const progressUI = (p, label) => {
      $('#epFill').style.width = clamp(p * 100, 0, 100) + '%';
      $('#epText').textContent = label + ' ' + Math.round(clamp(p * 100, 0, 100)) + '%';
    };

    // 录制封装
    const beginRecord = (audioTracks) => {
      const canvasStream = canvas.captureStream(30);
      const mixed = new MediaStream([...canvasStream.getVideoTracks(), ...audioTracks]);
      const mime = pickMime();
      let rec;
      try { rec = mime ? new MediaRecorder(mixed, { mimeType: mime }) : new MediaRecorder(mixed); }
      catch (e) { toast('当前浏览器不支持视频录制'); throw e; }
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = async () => {
        const isMp4 = mime && mime.indexOf('mp4') >= 0;
        const blob = new Blob(chunks, { type: isMp4 ? 'video/mp4' : 'video/webm' });
        const fileName = (item.title || 'export').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) + (isMp4 ? '.mp4' : '.webm');
        $('#exportProgress').hidden = true;
        if (!blob.size) { toast('录制结果为空，请重试或换个浏览器'); return; }
        // 优先落盘到项目 exports/ 目录；没有服务器时退回浏览器下载
        const saved = await saveExportToServer(blob, fileName);
        if (saved) {
          toast('已保存到 ' + (saved.path || ('exports\\' + saved.file)), 5000);
          loadExports();
        } else {
          downloadBlob(blob, fileName);
          toast('服务器不可用，已改为浏览器下载');
        }
      };
      rec.start();
      $('#exportProgress').hidden = false;
      progressUI(0, '准备中…');
      return rec;
    };

    // 1) 媒体模式：原声混流
    if (item.mediaURL && state.mediaEl) {
      state.mediaEl.pause();
      const ctxA = getCtx();
      // 每个 media 元素只能创建一次 MediaElementSource，绑定在元素自身上
      if (!state.mediaEl._srcNode) {
        state.mediaEl._srcNode = ctxA.createMediaElementSource(state.mediaEl);
        state.mediaEl._dest = ctxA.createMediaStreamDestination();
        state.mediaEl._srcNode.connect(state.mediaEl._dest);
        state.mediaEl._srcNode.connect(ctxA.destination);
      }
      if (ctxA.state === 'suspended') ctxA.resume();
      const audioTracks = state.mediaEl._dest.stream.getAudioTracks();
      const rec = beginRecord(audioTracks);
      const dur = state.mediaEl.duration || 0;
      const map = item.wordTimings || (item.text ? computeEvenTimings(tokens, dur) : null);
      state.mediaEl.currentTime = 0;
      state.mediaEl.playbackRate = state.speed;
      if (state.mediaEl.readyState >= 2) state.mediaEl.play();
      else state.mediaEl.oncanplay = () => state.mediaEl.play();
      const loop = () => {
        const t = state.mediaEl.currentTime;
        let active = -1;
        if (map) for (let i = 0; i < wordCount; i++) { const m = map[i]; if (m && t >= m.s && t < m.e) { active = i; break; } }
        drawFrame(active);
        progressUI(dur ? t / dur : 0, '录制中…');
        if (state.mediaEl.ended || (dur && t >= dur - 0.05)) { rec.stop(); return; }
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
      return;
    }

    // 2) 文字模式：优先服务端 TTS 混流
    if (wordCount > 0) {
      try { await prepareTts(item); } catch (e) { /* 走兜底 */ }
      if (item.tts) {
        const ctxA = getCtx();
        const dest = ctxA.createMediaStreamDestination();
        const src = ctxA.createBufferSource();
        src.buffer = item.tts.buffer;
        src.playbackRate.value = state.speed;
        src.connect(dest); src.connect(ctxA.destination);
        const rec = beginRecord(dest.stream.getAudioTracks());
        const startAt = ctxA.currentTime + 0.15;
        src.start(startAt);
        const loop = () => {
          const t = clamp((ctxA.currentTime - startAt) * state.speed, 0, item.tts.duration);
          let active = -1;
          for (let i = 0; i < wordCount; i++) { const m = item.tts.timings[i]; if (m && t >= m.s && t < m.e) { active = i; break; } }
          drawFrame(active);
          progressUI(t / item.tts.duration, '录制中（含语音）…');
          if (t >= item.tts.duration - 0.02) { try { src.stop(); } catch (e) {} rec.stop(); return; }
          requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        return;
      }
    }

    // 3) 无声兜底：按每词停留动画
    const rec = beginRecord([]);
    const perWord = state.exportPerWord;
    const durMs = Math.max(1, wordCount) * perWord * 1000;
    const t0 = performance.now();
    const loop = () => {
      const elapsed = performance.now() - t0;
      const active = Math.min(wordCount - 1, Math.floor(elapsed / 1000 / perWord));
      drawFrame(wordCount ? active : -1);
      progressUI(elapsed / durMs, '录制中（无声）…');
      if (elapsed >= durMs + 250) { rec.stop(); return; }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  /* ================= 弹窗 ================= */
  function openModal(sel) { $(sel).hidden = false; }
  function closeModal(sel) { $(sel).hidden = true; }

  /* ================= 事件 ================= */
  function bind() {
    $('#btnImport').addEventListener('click', () => openModal('#importModal'));
    $('#btnEmptyImport').addEventListener('click', () => openModal('#importModal'));
    $('#btnSettings').addEventListener('click', () => { applyTheme(); openModal('#settingsModal'); });

    // 移动端内容抽屉
    const closeNav = () => {
      document.body.classList.remove('nav-open');
      const t = $('#btnToggleList');
      if (t) t.setAttribute('aria-expanded', 'false');
    };
    $('#btnToggleList').setAttribute('aria-expanded', 'false');
    $('#btnToggleList').addEventListener('click', () => {
      const open = document.body.classList.toggle('nav-open');
      $('#btnToggleList').setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    $('#scrim').addEventListener('click', closeNav);
    $('#btnCloseList').addEventListener('click', closeNav);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      closeNav();
      $$('.modal').forEach((m) => { if (!m.hidden) m.hidden = true; });
    });

    $$('[data-close]').forEach((b) => b.addEventListener('click', (e) => { e.target.closest('.modal').hidden = true; }));
    $$('.modal').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m) m.hidden = true; }));

    $$('.tab').forEach((t) => t.addEventListener('click', () => {
      $$('.tab').forEach((x) => x.classList.remove('active'));
      $$('.tab-pane').forEach((x) => x.classList.remove('active'));
      t.classList.add('active');
      $(`.tab-pane[data-pane="${t.dataset.tab}"]`).classList.add('active');
    }));

    $('#btnFetchLink').addEventListener('click', () => importLink($('#linkInput').value.trim()));
    $('#linkInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') importLink($('#linkInput').value.trim()); });
    $('#btnAddText').addEventListener('click', importText);

    const dz = $('#dropzone'), fi = $('#fileInput');
    dz.addEventListener('click', () => fi.click());
    fi.addEventListener('change', () => { if (fi.files.length) importFiles(fi.files); fi.value = ''; });
    ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
    dz.addEventListener('drop', (e) => { if (e.dataTransfer.files.length) importFiles(e.dataTransfer.files); });

    $('#btnPlay').addEventListener('click', togglePlay);
    $('#btnNext').addEventListener('click', () => seekWord(state.curWord + 1));
    $('#btnPrev').addEventListener('click', () => seekWord(state.curWord - 1));
    $('#btnExport').addEventListener('click', () => { updateExportTip(); openModal('#exportModal'); loadExports(); });
    $('#btnRefreshExports').addEventListener('click', () => loadExports());

    $('#speed').addEventListener('input', (e) => {
      const wasBufferPlaying = state.engine === 'buffer' && state.playing;
      const cur = wasBufferPlaying ? currentBufferTime() : state.position;
      state.speed = parseFloat(e.target.value);
      $('#speedVal').textContent = state.speed.toFixed(1) + '×';
      if (state.mediaEl) state.mediaEl.playbackRate = state.speed;
      if (wasBufferPlaying) {
        state.position = clamp(cur, 0, state.current.tts.duration || 0);
        stopSource(); playBuffer();
      }
    });

    // 设置
    $('#bgColor').addEventListener('input', (e) => { state.settings.bg = e.target.value; saveSettings(); applyTheme(); });
    $('#textColor').addEventListener('input', (e) => { state.settings.text = e.target.value; saveSettings(); applyTheme(); });
    $('#hlColor').addEventListener('input', (e) => { state.settings.hl = e.target.value; saveSettings(); applyTheme(); });
    $('#fontSize').addEventListener('input', (e) => { state.settings.fontSize = parseInt(e.target.value, 10); saveSettings(); applyTheme(); });
    $('#voiceSel').addEventListener('change', (e) => { state.settings.voice = e.target.value; saveSettings(); toast('音色已切换（重新播放生效）'); });
    $('#whisperModel').addEventListener('change', (e) => { state.settings.whisperModel = e.target.value; saveSettings(); });
    $('#btnResetTheme').addEventListener('click', () => {
      state.settings = { bg: '#f5f1e8', text: '#2b2b2b', hl: '#e8743b', fontSize: 28, voice: state.settings.voice, whisperModel: state.settings.whisperModel };
      saveSettings(); applyTheme(); toast('已恢复默认配色');
    });

    // 文字稿 / 对齐
    $('#btnTranscript').addEventListener('click', () => { if (state.current) openTranscriptModal(state.current); });
    $('#btnAlign').addEventListener('click', () => { if (state.current) alignItem(state.current); });
    $('#transcriptFile').addEventListener('change', (e) => {
      const f = e.target.files[0]; if (!f) return;
      const r = new FileReader();
      r.onload = () => {
        const name = f.name.toLowerCase();
        if (/\.(srt|vtt)$/.test(name)) {
          const cues = parseSubtitle(r.result);
          if (cues.length) {
            state.pendingCues = cues;
            $('#transcriptText').value = cues.map((c) => c.text).join(' ');
            toast('已解析 ' + cues.length + ' 条字幕');
          } else toast('字幕解析失败');
        } else {
          state.pendingCues = null;
          $('#transcriptText').value = r.result;
        }
      };
      r.readAsText(f);
    });
    $('#btnSaveTranscript').addEventListener('click', () => {
      if (applyTranscript()) { closeModal('#transcriptModal'); toast('文字稿已保存'); }
    });
    $('#btnSaveAlign').addEventListener('click', async () => {
      const item = state.transcriptItem;
      if (!applyTranscript()) return;
      closeModal('#transcriptModal');
      await alignItem(item);
    });

    // 导出
    $$('#ratioSeg .seg-btn').forEach((b) => b.addEventListener('click', () => {
      $$('#ratioSeg .seg-btn').forEach((x) => x.classList.remove('active'));
      b.classList.add('active'); state.exportRatio = b.dataset.ratio;
    }));
    $('#perWord').addEventListener('input', (e) => { state.exportPerWord = parseFloat(e.target.value); $('#perWordVal').textContent = state.exportPerWord.toFixed(1) + 's'; });
    $('#btnStartExport').addEventListener('click', startExport);
    $('#btnExportPack').addEventListener('click', exportStudyPack);

    // 逐句精听
    $('#btnToggleSentences').addEventListener('click', () => {
      const collapsed = $('#sentencePanel').classList.toggle('collapsed');
      $('#btnToggleSentences').setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    });
    $('#sentenceSearch').addEventListener('input', renderSentences);
    const bindToggle = (sel, key) => $(sel).addEventListener('click', () => {
      state[key] = !state[key];
      $(sel).classList.toggle('active', state[key]);
      $(sel).setAttribute('aria-pressed', state[key] ? 'true' : 'false');
    });
    bindToggle('#btnSentenceLoop', 'sentenceLoop');
    bindToggle('#btnPauseAtEnd', 'pauseAtEnd');
    bindToggle('#btnFollowSent', 'followSent');

    // A-B 循环
    $('#btnAB').addEventListener('click', () => {
      if (state.abA < 0) {
        state.abA = state.curWord; state.abB = -1;
        toast('A-B 循环：已设起点');
      } else if (state.abB < 0) {
        if (state.curWord <= state.abA) { state.abA = state.curWord; toast('终点需晚于起点，已重设起点'); }
        else { state.abB = state.curWord; toast('A-B 循环已开启，再点一次清除'); }
      } else {
        state.abA = -1; state.abB = -1; toast('已清除 A-B 循环');
      }
      updateAbBtn();
    });

    // 点词气泡 + 生词本
    $('#textFlow').addEventListener('click', (e) => {
      const span = e.target.closest('.w[data-wid]');
      if (span) showWordPop(+span.dataset.wid, span); else hideWordPop();
    });
    document.addEventListener('click', (e) => {
      if (!$('#wordPop').hidden && !e.target.closest('#wordPop') && !e.target.closest('#textFlow')) hideWordPop();
    });
    $('#btnWpSave').addEventListener('click', () => {
      const span = state.wordSpans[state.wordPopWid];
      if (!span || !state.current) return;
      const t = state.timeline && state.timeline[state.wordPopWid] ? state.timeline[state.wordPopWid].s : 0;
      const added = toggleVocab(span.textContent, state.current.title, t);
      $('#btnWpSave').textContent = added ? '移出生词' : '收藏生词';
      toast(added ? '已收藏：' + span.textContent : '已移出生词本');
    });
    $('#btnWpPlay').addEventListener('click', () => {
      if (state.wordPopWid >= 0) { seekWord(state.wordPopWid); if (!state.playing) startPlay(); }
      hideWordPop();
    });
    $('#btnWpClose').addEventListener('click', hideWordPop);
    window.addEventListener('resize', hideWordPop);

    $('#btnVocab').addEventListener('click', () => { renderVocabList(); openModal('#vocabModal'); });
    $('#btnVocabCsv').addEventListener('click', exportVocabCsv);
    $('#btnVocabClear').addEventListener('click', () => {
      if (!state.vocab.length) return;
      if (confirm('确定清空全部 ' + state.vocab.length + ' 个生词？')) {
        state.vocab = []; saveVocab(); renderVocabList(); markSavedWords(); toast('生词本已清空');
      }
    });
  }

  function updateExportTip() {
    const tip = $('#exportTip');
    const it = state.current;
    if (!it) { tip.textContent = '未选择内容。'; return; }
    let base;
    if (it.mediaURL) base = '媒体模式：把导入的音/视频原声直接混流进视频；若已做逐词对齐，高亮会与语音同步。';
    else if (it.tts) base = '文字模式：将把服务端合成的语音混流进视频，无需共享屏幕。';
    else base = '文字模式：导出时会自动合成语音并混流；若合成失败则导出无声动画。';
    tip.textContent = base + ' 录制完成后自动保存到项目 exports/ 目录。';
  }

  /* ================= 初始化 ================= */
  function init() {
    applyTheme();
    bind();
    if (window.matchMedia('(max-width: 900px)').matches) {
      $('#sentencePanel').classList.add('collapsed');
      $('#btnToggleSentences').setAttribute('aria-expanded', 'false');
    }
    renderList();
    updateVocabBadge();
    renderVocabList();
    $('#perWordVal').textContent = state.exportPerWord.toFixed(1) + 's';
    if (!state.items.length) {
      const demo = 'It was a cold winter. The birds were silent. A stranger came to the small village. He looked at the old clock on the wall. Everyone waited for the new year. But the clock did not move. It was a cold welcome to the new year.';
      addItem({ title: '示例 · A cold welcome（新概念2-9）', type: 'text', source: 'text', text: demo, mediaURL: null, mediaKind: null });
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
