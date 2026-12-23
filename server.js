/* 词光 · 本地服务器（零依赖 Node + msedge-tts）
 * 功能：
 *   1) 静态托管当前目录（手机/电脑直接访问）
 *   2) /api/proxy?url=xxx  代理抓取网页，解决“链接导入”跨域
 *   3) POST /api/tts       调用 Edge 神经语音合成，返回 MP3 + 逐词时间轴（100ns tick 已转秒）
 *   4) POST /api/save-export?name=xxx.webm  把前端录制好的视频落盘到 ./exports/
 *   5) GET  /api/exports   列出 ./exports/ 里已导出的视频
 *
 * 运行： node server.js    →  http://localhost:8080
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
let MsEdgeTTS, OUTPUT_FORMAT;
try { ({ MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts')); } catch (e) { /* 未安装则 TTS 不可用 */ }

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const EXPORT_DIR = path.join(ROOT, 'exports');
const EXPORT_EXT = ['.webm', '.mp4', '.mkv', '.zip'];
const MAX_EXPORT_BYTES = 2 * 1024 * 1024 * 1024; // 2GB 上限

try { fs.mkdirSync(EXPORT_DIR, { recursive: true }); } catch (e) {}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.zip': 'application/zip',
};

const VOICE_DEFAULT = 'en-US-AriaNeural';

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// 把长文按句子切成若干段，避免单次合成过长
function splitText(text, maxLen = 1200) {
  const sents = String(text).match(/[^.!?\n]+[.!?]?|\n+/g) || [String(text)];
  const chunks = [];
  let buf = '';
  for (const s of sents) {
    if ((buf + s).length > maxLen && buf) { chunks.push(buf); buf = ''; }
    if (s.length > maxLen) {
      // 超长句子硬切
      for (let i = 0; i < s.length; i += maxLen) chunks.push(s.slice(i, i + maxLen));
    } else {
      buf += s;
    }
  }
  if (buf.trim()) chunks.push(buf);
  const out = chunks.filter((c) => c.trim());
  return out.length ? out : [String(text)];
}

function parseMeta(str) {
  // 每个 metadata chunk 形如 {"Metadata":[{Type:"WordBoundary",Data:{Offset,Duration,text:{Text}}}]}
  try {
    const obj = JSON.parse(str);
    const arr = obj.Metadata || [];
    const out = [];
    for (const m of arr) {
      if (m.Type === 'WordBoundary' && m.Data) {
        const d = m.Data;
        out.push({
          w: (d.text && d.text.Text) || '',
          s: d.Offset / 1e7,
          e: (d.Offset + d.Duration) / 1e7,
        });
      }
    }
    return out;
  } catch (e) { return []; }
}

// 合成一段，返回 {buffer, words}
function synthChunk(tts, text) {
  return new Promise((resolve, reject) => {
    let audio, meta;
    try {
      const r = tts.toStream(text, { rate: 1.0 });
      audio = r.audioStream; meta = r.metadataStream;
    } catch (e) { return reject(e); }
    const chunks = [], words = [];
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      resolve({ buffer: Buffer.concat(chunks), words });
    };
    audio.on('data', (d) => chunks.push(d));
    audio.on('error', reject);
    if (meta) meta.on('data', (d) => { words.push(...parseMeta(d.toString())); });
    audio.on('close', () => {
      // 给元数据一点收尾时间
      setTimeout(finish, 400);
    });
    setTimeout(finish, 60000); // 兜底
  });
}

async function handleTTS(req, res) {
  if (!MsEdgeTTS) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: '未安装 msedge-tts，请运行 npm install' }));
  }
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
  req.on('end', async () => {
    let payload;
    try { payload = JSON.parse(body); } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
    }
    const text = String(payload.text || '').trim();
    const voice = String(payload.voice || VOICE_DEFAULT);
    if (!text) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'empty text' }));
    }
    try {
      const chunks = splitText(text, 1200);
      const tts = new MsEdgeTTS();
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, {
        wordBoundaryEnabled: true,
        sentenceBoundaryEnabled: false,
      });
      const segments = [];
      for (const ch of chunks) {
        if (!ch.trim()) continue;
        // 逐段合成，保证时间轴与音频一一对应
        const seg = await synthChunk(tts, escapeXml(ch));
        segments.push({
          audio: seg.buffer.toString('base64'),
          words: seg.words,
        });
      }
      try { tts.close(); } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: true, mime: 'audio/mpeg', voice, segments }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });
}

/* ---------- 导出文件落盘 ---------- */
function safeExportName(raw) {
  let name = String(raw || '').split(/[\\/]/).pop();
  name = name.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  if (!name) name = 'cikuang-export';
  let ext = path.extname(name).toLowerCase();
  if (!EXPORT_EXT.includes(ext)) {
    if (!ext) name += '.webm';
    else name = name.slice(0, name.length - ext.length) + '.webm';
    ext = '.webm';
  }
  const base = name.slice(0, name.length - ext.length).slice(0, 80) || 'cikuang-export';
  return base + ext;
}

function uniqueExportPath(name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let p = path.join(EXPORT_DIR, name);
  let i = 2;
  while (fs.existsSync(p) && i < 1000) {
    p = path.join(EXPORT_DIR, `${base}(${i})${ext}`);
    i++;
  }
  return p;
}

function jsonRes(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}

function handleSaveExport(req, res, query) {
  const name = safeExportName(query.name);
  const target = uniqueExportPath(name);
  const fileName = path.basename(target);
  let size = 0;
  let settled = false;

  const cleanup = () => { try { fs.unlinkSync(target); } catch (e) {} };
  const fail = (code, msg) => {
    if (settled) return; settled = true;
    cleanup();
    jsonRes(res, code, { ok: false, error: msg });
  };

  const out = fs.createWriteStream(target);
  out.on('error', (e) => fail(500, e.message));

  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_EXPORT_BYTES) fail(413, '文件超过 2GB 上限');
  });
  req.on('aborted', () => { if (!settled) { settled = true; cleanup(); } });
  req.on('error', (e) => fail(400, e.message));

  out.on('finish', () => {
    if (settled) return; settled = true;
    if (!size) return fail(400, '空文件');
    jsonRes(res, 200, {
      ok: true,
      file: fileName,
      path: target,
      dir: EXPORT_DIR,
      size,
      url: '/exports/' + encodeURIComponent(fileName),
    });
  });

  req.pipe(out);
}

function listExports() {
  let names = [];
  try { names = fs.readdirSync(EXPORT_DIR); } catch (e) { return []; }
  const out = [];
  for (const n of names) {
    // 跳过 .gitkeep / 临时文件
    if (n.startsWith('.') || n.endsWith('.part') || n.endsWith('.tmp')) continue;
    const full = path.join(EXPORT_DIR, n);
    let st;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (!st.isFile()) continue;
    if (!EXPORT_EXT.includes(path.extname(n).toLowerCase())) continue;
    out.push({
      file: n,
      size: st.size,
      mtime: st.mtimeMs,
      url: '/exports/' + encodeURIComponent(n),
    });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);

  if (parsed.pathname === '/api/tts' && req.method === 'POST') {
    return handleTTS(req, res);
  }

  // 导出视频落盘
  if (parsed.pathname === '/api/save-export' && req.method === 'POST') {
    return handleSaveExport(req, res, parsed.query);
  }

  // 已导出文件列表
  if (parsed.pathname === '/api/exports' && req.method === 'GET') {
    const files = listExports();
    return jsonRes(res, 200, { ok: true, dir: EXPORT_DIR, files });
  }

  // 代理接口
  if (parsed.pathname === '/api/proxy') {
    const target = parsed.query.url;
    if (!target || !/^https?:\/\//i.test(target)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('missing or invalid url');
    }
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const r = await fetch(target, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CikuangBot/1.0)' },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': r.headers.get('content-type') || 'text/html; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(buf);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('proxy error: ' + e.message);
    }
  }

  // 静态文件
  let pathname = decodeURIComponent(parsed.pathname);
  if (pathname === '/') pathname = '/index.html';
  const filePath = path.join(ROOT, pathname);
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // 避免改完代码后浏览器还用旧缓存
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`词光已启动： http://localhost:${PORT}`);
  console.log(`手机访问：同一 WiFi 下打开 http://<本机IP>:${PORT}`);
  console.log(`TTS: ${MsEdgeTTS ? '已启用 (msedge-tts)' : '未安装依赖，纯文字将回退浏览器语音'}`);
  console.log(`导出目录：${EXPORT_DIR}`);
});
