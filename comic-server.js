// ---------------------------------------------------------------------
// COMIC STUDIO BACKEND  (mounted from server.js with one line)
//
// What it does:
//   • Login: one password, set in Railway's Variables as COMIC_PASSWORD.
//     Logging in gives the browser a cookie that lasts 60 days.
//   • AI: the page never sees an API key. It asks this server, and the
//     server calls OpenAI or Google with the key from Railway's Variables.
//   • Saving: characters, places, pages, pictures and settings are saved on the
//     Railway Volume (DATA_DIR, normally /data) in /data/comic/, so they
//     survive every redeploy. Pictures are saved as image files.
//
// Railway Variables it reads:
//   COMIC_PASSWORD      - REQUIRED. The password for mylucent.co/comic.
//   OPENAI_API_KEY      - your OpenAI key (platform.openai.com/api-keys).
//   GEMINI_API_KEY      - (optional) a Google AI Studio key, if you'd rather
//                         use Google's image model. If both keys are set,
//                         OpenAI is used unless COMIC_AI=gemini.
//   COMIC_AI            - (optional) "openai" or "gemini".
//   COMIC_IMAGE_MODEL   - (optional) image model. Defaults: gpt-image-2 /
//                         gemini-3.1-flash-image.
//   COMIC_TEXT_MODEL    - (optional) model for "AI understood", Polish and
//                         Ideas. Defaults: gpt-6-luna / gemini-flash-latest.
// ---------------------------------------------------------------------
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

module.exports = function mountComicStudio(app, { express, dataDir }) {
  const ROOT = path.join(dataDir, 'comic');
  const IMG_DIR = path.join(ROOT, 'img');
  const STORES = ['chars', 'places', 'pages', 'meta', 'obooks'];   // obooks = Occasion Books
  fs.mkdirSync(IMG_DIR, { recursive: true });
  STORES.forEach((s) => fs.mkdirSync(path.join(ROOT, s), { recursive: true }));

  const env = (k) => (process.env[k] || '').trim();
  const provider = () => {
    const pick = env('COMIC_AI').toLowerCase();
    if (pick === 'gemini' && geminiKey()) return 'gemini';
    if (pick === 'openai' && env('OPENAI_API_KEY')) return 'openai';
    if (env('OPENAI_API_KEY')) return 'openai';
    if (geminiKey()) return 'gemini';
    return null;
  };
  const geminiKey = () => env('GEMINI_API_KEY') || env('GOOGLE_API_KEY');
  // ---------- usage: every AI answer reports exactly how many tokens it used; we keep a log and work out the cost ----------
  const USAGE_FILE = () => path.join(ROOT, 'usage.jsonl');
  const price = (k, d) => { const v = parseFloat(env(k)); return isFinite(v) ? v : d; };   // US$ per million tokens
  const RATES = () => ({
    image: { textIn: price('PRICE_IMAGE_TEXT_IN', 5), imageIn: price('PRICE_IMAGE_IMAGE_IN', 8), out: price('PRICE_IMAGE_OUT', 30), textOut: price('PRICE_IMAGE_TEXT_OUT', 10) },
    text: { textIn: price('PRICE_TEXT_IN', 0), imageIn: 0, out: price('PRICE_TEXT_OUT', 0), textOut: price('PRICE_TEXT_OUT', 0) } });
  function logUsage(kind, prov, model, type, u) {
    try {
      u = u || {}; let ti = 0, ii = 0, to = 0, io = 0;
      if (prov === 'openai') {
        const d = u.input_tokens_details || {}, od = u.output_tokens_details || {};
        ii = d.image_tokens || 0; ti = d.text_tokens != null ? d.text_tokens : Math.max(0, (u.input_tokens || 0) - ii);
        if (type === 'image') { io = od.image_tokens != null ? od.image_tokens : (u.output_tokens || 0); to = od.text_tokens || 0; } else to = u.output_tokens || 0;
      } else { ti = u.promptTokenCount || 0; if (type === 'image') io = u.candidatesTokenCount || 0; else to = u.candidatesTokenCount || 0; }
      const r = RATES()[type], cost = prov === 'openai' ? (ti * r.textIn + ii * r.imageIn + io * r.out + to * r.textOut) / 1e6 : 0;
      fs.appendFileSync(USAGE_FILE(), JSON.stringify({ t: Date.now(), kind: String(kind).slice(0, 40), p: prov, m: model, type, ti, ii, to, io, cost: Math.round(cost * 1e6) / 1e6, known: prov === 'openai' && (type === 'image' || r.textIn > 0) }) + '\n');
    } catch (e) { console.error('Comic: could not log usage', e.message); }
  }
  const imageModel = () => env('COMIC_IMAGE_MODEL') || (provider() === 'gemini' ? 'gemini-3.1-flash-image' : 'gpt-image-2');
  const textModel = () => env('COMIC_TEXT_MODEL') || (provider() === 'gemini' ? 'gemini-flash-latest' : 'gpt-6-luna');

  // ---------- login ----------
  const COOKIE = 'comic_session';
  const sign = (v) => crypto.createHmac('sha256', 'comic-studio:' + env('COMIC_PASSWORD')).update(v).digest('hex');
  function makeToken() { const exp = String(Date.now() + 60 * 24 * 3600 * 1000); return exp + '.' + sign(exp); }
  function readCookie(req) {
    const raw = req.headers.cookie || '';
    const m = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
    return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : '';
  }
  function loggedIn(req) {
    if (!env('COMIC_PASSWORD')) return false;
    const [exp, sig] = readCookie(req).split('.');
    if (!exp || !sig || Number(exp) < Date.now()) return false;
    const good = sign(exp);
    return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
  }
  const needLogin = (req, res, next) => (loggedIn(req) ? next() : res.status(401).json({ error: 'Please log in.', login: true }));

  // slow down password guessing: 10 wrong tries per 15 minutes per address
  const tries = new Map();
  const small = express.json({ limit: '50kb' });
  app.post('/api/comic/login', small, (req, res) => {
    if (!env('COMIC_PASSWORD')) return res.status(503).json({ error: 'No password is set yet. Add COMIC_PASSWORD in Railway → Variables, then redeploy.' });
    const ip = req.ip || 'x', now = Date.now(), t = (tries.get(ip) || []).filter((x) => now - x < 15 * 60 * 1000);
    if (t.length >= 10) return res.status(429).json({ error: 'Too many wrong tries. Wait 15 minutes and try again.' });
    const given = String((req.body && req.body.password) || '');
    const a = crypto.createHash('sha256').update(given).digest(), b = crypto.createHash('sha256').update(env('COMIC_PASSWORD')).digest();
    if (!crypto.timingSafeEqual(a, b)) { t.push(now); tries.set(ip, t); return res.status(401).json({ error: 'Wrong password.' }); }
    tries.delete(ip);
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeToken())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 24 * 3600}${secure ? '; Secure' : ''}`);
    res.json({ ok: true });
  });
  app.post('/api/comic/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ ok: true });
  });
  app.get('/api/comic/status', (req, res) => {
    const p = provider();
    res.json({ loggedIn: loggedIn(req), passwordSet: !!env('COMIC_PASSWORD'), ready: !!p, provider: p || 'openai',
      imageModel: p ? imageModel() : null, textModel: p ? textModel() : null });
  });

  // Nice address: mylucent.co/comic
  app.get(['/comic', '/comic/'], (req, res) => res.sendFile(path.join(__dirname, 'comic-studio.html')));
  // Occasion Books (team only, same login): mylucent.co/comic/books
  app.get(['/comic/books', '/comic/books/'], (req, res) => res.sendFile(path.join(__dirname, 'occasion-books.html')));
  // Cut-out & Place (team only for the AI part, same login): mylucent.co/cutout
  app.get(['/cutout', '/cutout/'], (req, res) => res.sendFile(path.join(__dirname, 'cutout.html')));

  // ---------- pictures on the volume ----------
  const IMG_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/;
  function saveImageBuffer(buf, ext) {
    const name = crypto.createHash('sha1').update(buf).digest('hex') + '.' + (ext === 'jpeg' ? 'jpg' : ext);
    const file = path.join(IMG_DIR, name);
    if (!fs.existsSync(file)) { const tmp = file + '.tmp'; fs.writeFileSync(tmp, buf); fs.renameSync(tmp, file); }
    return '/api/comic/img/' + name;
  }
  function saveDataUrl(dataUrl) {
    const m = IMG_RE.exec(String(dataUrl || ''));
    if (!m) throw new Error('That is not a picture this app can save.');
    return saveImageBuffer(Buffer.from(m[2], 'base64'), m[1]);
  }
  // Turns a saved-picture address or a data: picture into {mime, buf}
  function readPicture(ref) {
    ref = String(ref || '');
    const m = IMG_RE.exec(ref);
    if (m) return { mime: 'image/' + (m[1] === 'jpg' ? 'jpeg' : m[1]), buf: Buffer.from(m[2], 'base64') };
    const n = /^\/api\/comic\/img\/([a-f0-9]{40}\.(png|jpg|webp|gif))$/.exec(ref.split('?')[0]);
    if (!n) throw new Error('A reference picture could not be found.');
    const file = path.join(IMG_DIR, n[1]);
    if (!fs.existsSync(file)) throw new Error('A reference picture is missing on the server.');
    return { mime: 'image/' + (n[2] === 'jpg' ? 'jpeg' : n[2]), buf: fs.readFileSync(file) };
  }
  app.get('/api/comic/img/:name', needLogin, (req, res) => {
    if (!/^[a-f0-9]{40}\.(png|jpg|webp|gif)$/.test(req.params.name)) return res.status(404).end();
    const file = path.join(IMG_DIR, req.params.name);
    if (!fs.existsSync(file)) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.sendFile(file);
  });
  // delete a picture file, but only when no saved document still uses it
  app.delete('/api/comic/img/:name', needLogin, (req, res) => {
    const name = req.params.name;
    if (!/^[a-f0-9]{40}\.(png|jpg|webp|gif)$/.test(name)) return res.status(404).end();
    for (const s of STORES) {
      for (const f of fs.readdirSync(path.join(ROOT, s))) {
        if (!f.endsWith('.json')) continue;
        try { if (fs.readFileSync(path.join(ROOT, s, f), 'utf8').includes(name)) return res.json({ ok: true, kept: true }); } catch {}
      }
    }
    try { fs.unlinkSync(path.join(IMG_DIR, name)); } catch {}
    res.json({ ok: true, deleted: true });
  });
  const big = express.json({ limit: '60mb' });
  app.post('/api/comic/img', needLogin, big, (req, res) => {
    try { res.json({ url: saveDataUrl(req.body && req.body.data) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  // ---------- saved documents (characters, pages, book settings) ----------
  const okId = (id) => /^[\w-]{1,80}$/.test(String(id || ''));
  function docFile(store, id) { return path.join(ROOT, store, id + '.json'); }
  app.get('/api/comic/all', needLogin, (req, res) => {
    const out = {};
    // Comic Studio asks for its own stores; Occasion Books asks with ?stores=obooks
    const want = req.query.stores ? String(req.query.stores).split(',').filter((s) => STORES.includes(s)) : STORES.filter((s) => s !== 'obooks');
    for (const s of want) {
      out[s] = [];
      for (const f of fs.readdirSync(path.join(ROOT, s))) {
        if (!f.endsWith('.json')) continue;
        try { out[s].push(JSON.parse(fs.readFileSync(path.join(ROOT, s, f), 'utf8'))); } catch (e) { console.error('Comic: could not read', s, f, e.message); }
      }
    }
    out._sync = { boot: BOOT, seq };
    res.json(out);
  });
/* ---------- shared change engine (the same code runs in the browser and on the server) ----------
     A change is a small instruction on one spot of a saved document, e.g. "set panels[p1].img.cx to 120" or
     "add this bubble after bubble b3". The server applies each instruction to its own latest copy, so two people
     editing different things never overwrite each other. Lists of things with an id (panels, bubbles, pages' items)
     are matched by id; lists of plain values (a panel's takes) are merged so nobody's pictures are dropped. */
  const SYNC = (() => {
    const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
    const keyOf = v => isObj(v) ? (v.id != null ? 'i:' + v.id : v.src != null ? 's:' + v.src : null) : null;
    const keyed = a => a.length > 0 && a.every(x => keyOf(x) != null);
    const prim = a => a.every(x => x === null || typeof x !== 'object');
    const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
    const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    function diff(a, b, path = [], out = []){
      if (same(a, b)) return out;
      if (isObj(a) && isObj(b)){
        for (const k of Object.keys(b)){ if (k === '_v') continue; if (!(k in a)) out.push({op: 'set', p: [...path, k], v: clone(b[k])}); else diff(a[k], b[k], [...path, k], out); }
        for (const k of Object.keys(a)) if (k !== '_v' && !(k in b)) out.push({op: 'del', p: [...path, k]});
        return out;
      }
      if (Array.isArray(a) && Array.isArray(b)){
        if ((keyed(a) || !a.length) && (keyed(b) || !b.length)){
          const ka = new Map(a.map(x => [keyOf(x), x])), kb = b.map(keyOf);
          for (const k of ka.keys()) if (!kb.includes(k)) out.push({op: 'rem', p: path, k});
          b.forEach((x, i) => { const k = kb[i]; if (!ka.has(k)) out.push({op: 'ins', p: path, v: clone(x), after: i ? kb[i - 1] : null}); else diff(ka.get(k), x, [...path, {k}], out); });
          const oa = a.map(keyOf).filter(k => kb.includes(k)), ob = kb.filter(k => ka.has(k));
          if (!same(oa, ob)) out.push({op: 'ord', p: path, v: kb});
          return out;
        }
        if (prim(a) && prim(b)){ out.push({op: 'arr', p: path, v: clone(b), rem: a.filter(x => !b.includes(x))}); return out; }
      }
      out.push({op: 'set', p: path, v: clone(b)}); return out;
    }
    function walk(doc, path){
      let cur = doc;
      for (const seg of path){
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = isObj(seg) ? (Array.isArray(cur) ? cur.find(x => keyOf(x) === seg.k) : undefined) : cur[seg];
      }
      return cur;
    }
    function apply(doc, ops){
      for (const o of ops || []){
        const p = Array.isArray(o.p) ? o.p : [];
        if (o.op === 'set' || o.op === 'del'){
          if (!p.length) continue;
          const parent = walk(doc, p.slice(0, -1)), last = p[p.length - 1];
          if (parent == null || typeof parent !== 'object') continue;
          if (isObj(last)){ if (!Array.isArray(parent)) continue; const i = parent.findIndex(x => keyOf(x) === last.k); if (i < 0) continue; if (o.op === 'del') parent.splice(i, 1); else parent[i] = clone(o.v); continue; }
          if (typeof last !== 'string' && typeof last !== 'number') continue;
          if (last === '__proto__' || last === 'constructor' || last === 'prototype') continue;
          if (o.op === 'del') delete parent[last]; else parent[last] = clone(o.v);
          continue;
        }
        let arr = walk(doc, p);
        if (!Array.isArray(arr)){
          if (o.op !== 'ins' && o.op !== 'arr') continue;
          const parent = walk(doc, p.slice(0, -1)), last = p[p.length - 1];
          if (!parent || typeof parent !== 'object' || isObj(last) || last === '__proto__' || last === 'constructor' || last === 'prototype') continue;
          arr = parent[last] = [];
        }
        if (o.op === 'rem'){ const i = arr.findIndex(x => keyOf(x) === o.k); if (i >= 0) arr.splice(i, 1); }
        else if (o.op === 'ins'){
          const k = keyOf(o.v); if (k == null) continue;
          const j = arr.findIndex(x => keyOf(x) === k); if (j >= 0){ arr[j] = clone(o.v); continue; }
          const a = o.after == null ? -1 : arr.findIndex(x => keyOf(x) === o.after);
          arr.splice(o.after == null ? 0 : a < 0 ? arr.length : a + 1, 0, clone(o.v));
        }
        else if (o.op === 'ord'){
          const pos = new Map((o.v || []).map((k, i) => [k, i]));
          const listed = arr.filter(x => pos.has(keyOf(x))).sort((x, y) => pos.get(keyOf(x)) - pos.get(keyOf(y))), rest = arr.filter(x => !pos.has(keyOf(x)));
          arr.splice(0, arr.length, ...listed, ...rest);
        }
        else if (o.op === 'arr'){
          const full = Array.isArray(o.v) ? o.v : [], rem = Array.isArray(o.rem) ? o.rem : [];
          const extra = arr.filter(x => !full.includes(x) && !rem.includes(x));
          arr.splice(0, arr.length, ...clone(full), ...extra);
        }
      }
      return doc;
    }
    // a panel's picture is remembered by its address (src) as well as its place in the takes list, so merged lists stay right
    function fixup(store, doc, trust){
      if (store !== 'pages' || !doc || !Array.isArray(doc.panels)) return doc;
      for (const pn of doc.panels){
        if (!pn || typeof pn !== 'object') continue;
        if (!Array.isArray(pn.takes)) pn.takes = [];
        const im = pn.img;
        if (im && typeof im === 'object' && !im.upload){
          if (trust === 'take'){ if (pn.takes[im.take]) im.src = pn.takes[im.take]; }
          else if (im.src){ let i = pn.takes.indexOf(im.src); if (i < 0){ pn.takes.push(im.src); i = pn.takes.length - 1; } im.take = i; }
        }
        if (!(pn.pick >= 0 && pn.pick < pn.takes.length)) pn.pick = Math.max(0, pn.takes.length - 1);
      }
      return doc;
    }
    return {diff, apply, fixup, clone, same};
  })();
  

  // ---------- the server holds the real copy: browsers send small changes, the server applies them ----------
  const BOOT = crypto.randomBytes(6).toString('hex');   // a new id after every restart, so browsers know to reload
  let seq = 0; const changes = [];                       // recent changes: {seq, store, id, v, deleted, by}
  function logChange(store, id, v, deleted, by) { changes.push({ seq: ++seq, store, id, v, deleted: !!deleted, by: String(by || '').slice(0, 40) }); if (changes.length > 3000) changes.splice(0, changes.length - 3000); }
  const busy = new Map();                                // panel id -> {by, until}: someone is drawing it
  const embedPics = (o) => { for (const k of Object.keys(o)) { const v = o[k];
    if (typeof v === 'string' && v.startsWith('data:image/')) { try { o[k] = saveDataUrl(v); } catch (e) {} }
    else if (v && typeof v === 'object') embedPics(v); } };
  function readDoc(store, id) { try { return JSON.parse(fs.readFileSync(docFile(store, id), 'utf8')); } catch (e) { return null; } }
  function writeDoc(store, id, doc) { const file = docFile(store, id), tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(doc)); fs.renameSync(tmp, file); }

  app.get('/api/comic/doc/:store/:id', needLogin, (req, res) => {
    const { store, id } = req.params;
    if (!STORES.includes(store) || !okId(id)) return res.status(400).json({ error: 'Bad request.' });
    const doc = readDoc(store, id); if (!doc) return res.status(404).json({ error: 'Not found.', gone: true });
    res.json({ doc });
  });
  // apply a list of changes to the server's latest copy (Node runs one request at a time here, so nothing interleaves)
  app.post('/api/comic/ops/:store/:id', needLogin, big, (req, res) => {
    const { store, id } = req.params, ops = req.body && req.body.ops, by = req.body && req.body.by;
    if (!STORES.includes(store) || !okId(id) || !Array.isArray(ops) || ops.length > 5000) return res.status(400).json({ error: 'Bad save request.' });
    try {
      let doc = readDoc(store, id);
      const put = ops.find((o) => o && o.op === 'put');
      if (put) { if (!put.v || typeof put.v !== 'object' || String(put.v.id) !== id) return res.status(400).json({ error: 'Bad save request.' });
        doc = doc ? SYNC.apply(doc, SYNC.diff(doc, put.v).filter((o) => o.op !== 'del' && o.op !== 'rem')) : SYNC.clone(put.v); }
      if (!doc) return res.status(404).json({ error: 'That item was deleted by someone else.', gone: true });
      SYNC.apply(doc, ops.filter((o) => o && o.op !== 'put'));
      doc.id = id; SYNC.fixup(store, doc, 'src'); embedPics(doc);
      doc._v = (doc._v || 0) + 1;
      writeDoc(store, id, doc); logChange(store, id, doc._v, false, by);
      res.json({ ok: true, doc, seq });
    } catch (e) { console.error('Comic: save failed', e.message); res.status(500).json({ error: 'The server could not save. ' + e.message }); }
  });
  // whole-document save (backups being restored); pictures are moved into their own files
  app.put('/api/comic/doc/:store/:id', needLogin, big, (req, res) => {
    const { store, id } = req.params, doc = req.body;
    if (!STORES.includes(store) || !okId(id) || !doc || typeof doc !== 'object' || String(doc.id) !== id) return res.status(400).json({ error: 'Bad save request.' });
    try {
      embedPics(doc); const old = readDoc(store, id); doc._v = ((old && old._v) || 0) + 1;
      writeDoc(store, id, doc); logChange(store, id, doc._v, false, req.query.by);
      res.json({ ok: true, doc });
    } catch (e) { console.error('Comic: save failed', e.message); res.status(500).json({ error: 'The server could not save. ' + e.message }); }
  });
  app.delete('/api/comic/doc/:store/:id', needLogin, (req, res) => {
    const { store, id } = req.params;
    if (!STORES.includes(store) || !okId(id)) return res.status(400).json({ error: 'Bad request.' });
    try { fs.rmSync(docFile(store, id), { force: true }); logChange(store, id, 0, true, req.query.by); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  // usage report for the AI window: today, this month, all time, by kind (tz = the browser's minutes from UTC)
  app.get('/api/comic/usage', needLogin, async (req, res) => {
    const tz = Number(req.query.tz) || 0, local = (t) => new Date(t - tz * 60000);
    const now = local(Date.now()), day = now.toISOString().slice(0, 10), month = day.slice(0, 7);
    const sum = () => ({ pictures: 0, writing: 0, cost: 0, tokensIn: 0, tokensOut: 0, unknown: 0 });
    const out = { today: sum(), month: sum(), all: sum(), byKind: {}, recent: [], since: null };
    let lines = [];
    try { lines = fs.readFileSync(USAGE_FILE(), 'utf8').split('\n').filter(Boolean); } catch (e) {}
    for (const ln of lines) {
      let e; try { e = JSON.parse(ln); } catch (x) { continue; }
      if (!out.since) out.since = e.t;
      const d = local(e.t).toISOString().slice(0, 10), add = (s) => { if (e.type === 'image') s.pictures++; else s.writing++; s.cost += e.cost || 0; s.tokensIn += (e.ti || 0) + (e.ii || 0); s.tokensOut += (e.to || 0) + (e.io || 0); if (!e.known) s.unknown++; };
      add(out.all); if (d.slice(0, 7) === month) { add(out.month); const k = out.byKind[e.kind] = out.byKind[e.kind] || sum(); add(k); } if (d === day) add(out.today);
    }
    out.recent = lines.slice(-25).reverse().map((ln) => { try { const e = JSON.parse(ln); return { t: e.t, kind: e.kind, type: e.type, cost: e.cost, known: e.known, tokensIn: (e.ti || 0) + (e.ii || 0), tokensOut: (e.to || 0) + (e.io || 0) }; } catch (x) { return null; } }).filter(Boolean);
    // OpenAI's own bill, if an admin key is set (Railway variable OPENAI_ADMIN_KEY)
    if (env('OPENAI_ADMIN_KEY')) {
      try {
        const start = Math.floor(new Date(month + '-01T00:00:00Z').getTime() / 1000) + tz * 60;
        const r = await fetch(`https://api.openai.com/v1/organization/costs?start_time=${start}&bucket_width=1d&limit=31`, { headers: { Authorization: 'Bearer ' + env('OPENAI_ADMIN_KEY') } });
        const j = await readJson(r);
        if (r.ok) { let m = 0, t = 0; const todayStart = Math.floor((Date.parse(day + 'T00:00:00Z') / 1000)) + tz * 60;
          for (const b of j.data || []) for (const x of b.results || []) { const v = Number(x.amount && x.amount.value) || 0; m += v; if (b.start_time >= todayStart) t += v; }
          out.billed = { month: m, today: t }; }
        else out.billedError = (j.error && j.error.message) || ('OpenAI said ' + r.status);
      } catch (e) { out.billedError = e.message; }
    }
    res.json(out);
  });
  // "what changed since I last looked?" - asked every few seconds by each open browser
  app.get('/api/comic/changes', needLogin, (req, res) => {
    const since = Number(req.query.since) || 0, now = Date.now();
    for (const [k, b] of busy) if (b.until < now) busy.delete(k);
    const reset = req.query.boot !== BOOT || since > seq || (changes.length && since < changes[0].seq - 1);
    const list = reset ? [] : changes.filter((c) => c.seq > since);
    // only the newest change per item matters
    const last = new Map(); for (const c of list) last.set(c.store + '/' + c.id, c);
    res.json({ boot: BOOT, seq, reset, changes: [...last.values()], busy: Object.fromEntries([...busy].map(([k, b]) => [k, b.by])) });
  });
  // someone started / finished drawing a panel
  app.post('/api/comic/busy', needLogin, express.json(), (req, res) => {
    const { id, on, by } = req.body || {};
    if (!okId(id)) return res.status(400).json({ error: 'Bad request.' });
    if (on) busy.set(String(id), { by: String(by || '').slice(0, 40), until: Date.now() + 4 * 60 * 1000 }); else busy.delete(String(id));
    res.json({ ok: true });
  });

  // ---------- AI ----------
  const noKey = () => ({ status: 503, error: 'No AI key on the server yet. Add OPENAI_API_KEY (or GEMINI_API_KEY) in Railway → Variables, then redeploy.' });
  async function readJson(r) { try { return await r.json(); } catch (e) { return {}; } }

  app.post('/api/comic/ai/image', needLogin, big, async (req, res) => {
    const p = provider(); if (!p) { const e = noKey(); return res.status(e.status).json({ error: e.error }); }
    try {
      const { text, aspect } = req.body || {};
      if (!text) return res.status(400).json({ error: 'Nothing to draw.' });
      const refs = (Array.isArray(req.body.refs) ? req.body.refs : []).slice(0, 13).map((r) => Object.assign({ label: String(r.label || '') }, readPicture(r.data)));
      // "Keep the room exactly": a fixed background picture, plus a mask of where the AI may paint
      const base = req.body.base ? readPicture(req.body.base) : null;
      const mask = base && req.body.mask ? readPicture(req.body.mask) : null;
      const hint = base && req.body.hint ? readPicture(req.body.hint) : null;
      if (base) refs.unshift(Object.assign({ label: String(req.body.baseLabel || 'THE PICTURE to edit (only the masked area may change)').slice(0, 200) }, base));
      const [aw, ah] = String(aspect || '1:1').split(':').map(Number), ratio = aw / ah || 1;
      let buf, ext = 'png';
      if (p === 'openai') {
        const size = ratio > 1.05 ? '1536x1024' : ratio < 0.95 ? '1024x1536' : '1024x1024';
        let r;
        // cut-outs (cast pictures for the cover) ask for a see-through background; if the model can't, the page removes the plain background itself
        const send = (clear) => {
          if (refs.length) {
            const fd = new FormData();
            refs.forEach((x, i) => fd.append('image[]', new Blob([x.buf], { type: x.mime }), `ref${i + 1}.${x.mime.split('/')[1]}`));
            if (mask) fd.append('mask', new Blob([mask.buf], { type: 'image/png' }), 'mask.png');
            fd.append('model', imageModel());
            fd.append('prompt', text + '\n\nThe attached images, in order: ' + refs.map((x, i) => `image ${i + 1} = ${x.label}`).join('; '));
            fd.append('size', size); fd.append('n', '1');
            if (quality) fd.append('quality', quality);
            if (fid) fd.append('input_fidelity', 'high');   // keep the given picture (a real face) as close as possible
            if (clear) { fd.append('background', 'transparent'); fd.append('output_format', 'png'); }
            return fetch('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { Authorization: 'Bearer ' + env('OPENAI_API_KEY') }, body: fd });
          }
          return fetch('https://api.openai.com/v1/images/generations', { method: 'POST', headers: { Authorization: 'Bearer ' + env('OPENAI_API_KEY'), 'Content-Type': 'application/json' },
            body: JSON.stringify(Object.assign({ model: imageModel(), prompt: text, size, n: 1 }, quality ? { quality } : {}, clear ? { background: 'transparent', output_format: 'png' } : {})) });
        };
        const clear = !!req.body.transparent;
        let fid = req.body.fidelity === 'high';
        const quality = ['low', 'medium', 'high', 'auto'].includes(req.body.quality) ? req.body.quality : '';
        r = await send(clear);
        let j = await readJson(r);
        if (clear && !r.ok && /background|transparen|output_format/i.test(JSON.stringify(j))) { r = await send(false); j = await readJson(r); }
        if (fid && !r.ok && /input_fidelity/i.test(JSON.stringify(j))) { fid = false; r = await send(clear); j = await readJson(r); }
        if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || 'OpenAI returned error ' + r.status });
        const d = j.data && j.data[0];
        if (!d || !d.b64_json) return res.status(502).json({ error: 'No image came back. Try rewording.' });
        buf = Buffer.from(d.b64_json, 'base64');
        logUsage(req.body.kind || 'Picture', 'openai', imageModel(), 'image', j.usage);
      } else {
        const parts = [{ text }];
        refs.forEach((x, i) => { parts.push({ text: x.label }); parts.push({ inline_data: { mime_type: x.mime, data: x.buf.toString('base64') } });
          if (i === 0 && hint) { parts.push({ text: 'The same background with the area to paint into marked in red. Paint only there; keep everything else identical.' }); parts.push({ inline_data: { mime_type: hint.mime, data: hint.buf.toString('base64') } }); } });
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(imageModel())}:generateContent`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey() },
          body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: aspect || '1:1' } } }) });
        const j = await readJson(r);
        if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || 'Google returned error ' + r.status });
        const ps = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
        const out = ps.find((x) => x.inlineData || x.inline_data);
        if (!out) { const why = (j.candidates && j.candidates[0] && j.candidates[0].finishReason) || (j.promptFeedback && j.promptFeedback.blockReason);
          return res.status(502).json({ error: 'No image came back' + (why ? ' (' + why + ')' : '') + '. Try rewording.' }); }
        const d = out.inlineData || out.inline_data;
        logUsage(req.body.kind || 'Picture', 'gemini', imageModel(), 'image', j.usageMetadata);
        buf = Buffer.from(d.data, 'base64'); ext = /jpe?g/.test(d.mimeType || d.mime_type || '') ? 'jpg' : 'png';
      }
      res.json({ url: saveImageBuffer(buf, ext) });
    } catch (e) { console.error('Comic image error:', e.message); res.status(500).json({ error: e.message }); }
  });

  app.post('/api/comic/ai/text', needLogin, small, async (req, res) => {
    const p = provider(); if (!p) { const e = noKey(); return res.status(e.status).json({ error: e.error }); }
    try {
      const { system, user, json } = req.body || {};
      let text = '';
      if (p === 'openai') {
        const r = await fetch('https://api.openai.com/v1/responses', { method: 'POST', headers: { Authorization: 'Bearer ' + env('OPENAI_API_KEY'), 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: textModel(), instructions: String(system || ''), input: json ? String(user || '') + '\n\nReply with a JSON object only.' : String(user || ''), ...(json ? { text: { format: { type: 'json_object' } } } : {}) }) });
        const j = await readJson(r);
        if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || 'OpenAI returned error ' + r.status });
        text = j.output_text || (j.output || []).flatMap((o) => o.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('');
        logUsage(req.body.kind || 'Writing help', 'openai', textModel(), 'text', j.usage);
      } else {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(textModel())}:generateContent`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey() },
          body: JSON.stringify({ systemInstruction: { parts: [{ text: String(system || '') }] }, contents: [{ role: 'user', parts: [{ text: String(user || '') }] }], generationConfig: json ? { responseMimeType: 'application/json' } : {} }) });
        const j = await readJson(r);
        if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || 'Google returned error ' + r.status });
        text = ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).map((x) => x.text || '').join('');
        logUsage(req.body.kind || 'Writing help', 'gemini', textModel(), 'text', j.usageMetadata);
      }
      res.json({ text });
    } catch (e) { console.error('Comic text error:', e.message); res.status(500).json({ error: e.message }); }
  });

  console.log('Comic Studio: saving to', ROOT, '| AI:', provider() || 'no key set', '| password', env('COMIC_PASSWORD') ? 'set' : 'NOT set');
};
