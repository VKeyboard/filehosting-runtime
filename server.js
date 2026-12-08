const express = require('express');
const cors = require('cors');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 8080;
const ROOT = process.env.DATA_DIR || path.join(os.tmpdir(), 'fh-data');
const WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || ''; // set in the Render dashboard, never in the repo
const MAX_RUNNING = 3;
const MAX_FILE = 20 * 1024 * 1024;   // 20 MB per file
const MAX_PROJECT = 60 * 1024 * 1024; // 60 MB total after unzip

/* ------------------------------------------------------------------
   SECURITY SWITCH
   Running and installing user code needs real OS isolation (separate
   container / namespace per project). This service runs user code as
   plain child processes of the same container, so RUN and INSTALL are
   OFF until that isolation exists. Upload, download and static preview
   stay available.
   ------------------------------------------------------------------ */
const RUN_ENABLED = String(process.env.RUN_ENABLED || 'false').toLowerCase() === 'true';
const RUN_OFF_MSG = 'التشغيل والتثبيت متوقفين مؤقتًا على السيرفر لأسباب أمنية. الرفع والتحميل ومعاينة الملفات شغالة عادي.';

app.use(cors({ origin: true }));
app.use(express.json({ limit: '80mb' }));

fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });

/* ---------------- auth: verify Firebase ID token ---------------- */
const tokenCache = new Map(); // token -> {uid, exp}

async function verifyToken(req, res, next) {
  if (!WEB_API_KEY) return res.status(500).json({ error: 'server misconfigured: FIREBASE_WEB_API_KEY is not set' });
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'missing token' });
  const cached = tokenCache.get(token);
  if (cached && cached.exp > Date.now()) { req.uid = cached.uid; return next(); }
  try {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + WEB_API_KEY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token })
    });
    if (!r.ok) return res.status(401).json({ error: 'invalid token' });
    const info = await r.json();
    const u = (info.users || [])[0];
    if (!u || !u.localId) return res.status(401).json({ error: 'invalid token' });
    const exp = Date.now() + 10 * 60 * 1000;
    tokenCache.set(token, { uid: u.localId, exp });
    req.uid = u.localId;
    return next();
  } catch (e) {
    res.status(401).json({ error: 'auth failed' });
  }
}

/* ---------------- names and paths ---------------- */
const procs = new Map();   // `${uid}/${name}` -> {child, logs:[]}

// Strict name: no dots-only, no slashes, no unicode tricks, max 60 chars.
function safeName(s) {
  const v = String(s || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(v)) return null;
  if (v === '.' || v === '..') return null;
  return v;
}
const safe = s => safeName(s) || String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);

function userDir(uid) { return path.join(ROOT, safe(uid)); }
function projDir(uid, name) { return path.join(userDir(uid), safe(name)); }

// Every write/read path must resolve inside its own project folder.
function inside(base, target) {
  const b = path.resolve(base);
  const t = path.resolve(target);
  return t === b || t.startsWith(b + path.sep);
}

async function ensurePrivateDir(dir) {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700).catch(() => {});
}

/* ---------------- white environment for any future spawn ---------------- */
// Never pass process.env to a child: it holds FIREBASE_WEB_API_KEY.
const SAFE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TERM'];
function whiteEnv(extra) {
  const env = {};
  for (const k of SAFE_ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  return Object.assign(env, extra || {});
}

function logLine(key, line) {
  const rec = procs.get(key);
  if (!rec) return;
  const text = String(line).replace(/\r/g, '');
  rec.logs.push(text);
  if (rec.logs.length > 800) rec.logs.splice(0, rec.logs.length - 800);
}

function runningCount(uid) {
  let n = 0;
  for (const [k, v] of procs) if (k.startsWith(safe(uid) + '/') && v.child && !v.child.killed) n++;
  return n;
}

async function listProjects(uid) {
  const dir = userDir(uid);
  await ensurePrivateDir(dir);
  const names = await fsp.readdir(dir);
  const out = [];
  for (const n of names) {
    if (!safeName(n)) continue;
    const p = path.join(dir, n);
    const st = await fsp.lstat(p).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    const meta = await fsp.readFile(path.join(p, 'fh.json'), 'utf8').then(JSON.parse).catch(() => ({}));
    const rec = procs.get(safe(uid) + '/' + n);
    out.push({
      name: n,
      kind: meta.kind || 'python',
      entry: meta.entry || '',
      running: !!(rec && rec.child && !rec.child.killed),
      createdAt: meta.createdAt || st.birthtimeMs
    });
  }
  return out;
}

/* ---------------- routes ---------------- */
app.get('/', (req, res) => res.type('text').send('File Hosting runtime OK'));
app.get('/health', (req, res) => res.json({ ok: true, up: Math.round(process.uptime()), projects: procs.size, runEnabled: RUN_ENABLED }));

app.get('/api/projects', verifyToken, async (req, res) => {
  try { res.json({ projects: await listProjects(req.uid), running: runningCount(req.uid), limit: MAX_RUNNING, runEnabled: RUN_ENABLED }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// create / replace a project from uploaded files (no execution)
app.post('/api/projects', verifyToken, async (req, res) => {
  try {
    const { name, kind, entry, files } = req.body || {};
    if (!name || !Array.isArray(files) || !files.length) return res.status(400).json({ error: 'name and files required' });
    if (!safeName(name)) return res.status(400).json({ error: 'اسم المشروع لازم يكون حروف وأرقام و . _ - بس' });
    const dir = projDir(req.uid, name);
    await fsp.rm(dir, { recursive: true, force: true });
    await ensurePrivateDir(dir);
    let totalBytes = 0;
    for (const f of files) {
      const raw = String(f.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!raw || raw.split('/').includes('..') || path.isAbsolute(raw)) continue;
      const dest = path.resolve(dir, raw);
      if (!inside(dir, dest)) continue;
      const buf = Buffer.from(String(f.content || ''), 'base64');
      if (buf.length > MAX_FILE) return res.status(413).json({ error: `الملف ${raw} أكبر من 20 ميجا` });
      totalBytes += buf.length;
      if (totalBytes > MAX_PROJECT) return res.status(413).json({ error: 'حجم المشروع أكبر من 60 ميجا' });
      await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      // refuse to write through a symlink planted inside the project
      const parentReal = await fsp.realpath(path.dirname(dest)).catch(() => null);
      if (!parentReal || !inside(await fsp.realpath(dir), parentReal)) return res.status(400).json({ error: 'مسار ملف غير مسموح' });
      await fsp.writeFile(dest, buf, { mode: 0o600, flag: 'w' });
    }
    const KINDS = ['node', 'python', 'html', 'static']; // php removed: cannot run on this image
    const k = KINDS.includes(kind) ? kind : 'python';
    const defaultEntry = { node: 'index.js', python: 'main.py', html: 'index.html', static: 'index.html' }[k];
    const meta = { name: safe(name), kind: k, entry: entry || defaultEntry, createdAt: Date.now() };
    await fsp.writeFile(path.join(dir, 'fh.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });
    res.json({ ok: true, project: meta });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/projects/:name', verifyToken, async (req, res) => {
  const key = safe(req.uid) + '/' + safe(req.params.name);
  const rec = procs.get(key);
  if (rec && rec.child) { try { rec.child.kill('SIGKILL'); } catch (_) {} }
  procs.delete(key);
  await fsp.rm(projDir(req.uid, req.params.name), { recursive: true, force: true });
  res.json({ ok: true });
});

/* ---------------- execution (disabled until isolated) ---------------- */
function runGate(req, res, next) {
  if (!RUN_ENABLED) return res.status(503).json({ error: RUN_OFF_MSG, code: 'run_disabled' });
  next();
}

function spawnJob(req, res, cmd, args, opts) {
  const key = safe(req.uid) + '/' + safe(req.params.name);
  const rec = procs.get(key) || { logs: [] };
  procs.set(key, rec);
  rec.logs = [];
  logLine(key, '$ ' + [cmd, ...args].join(' '));
  const dir = projDir(req.uid, req.params.name);
  const child = spawn(cmd, args, {
    cwd: dir,
    env: whiteEnv(opts && opts.extraEnv),   // never the server environment
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false
  });
  rec.child = child;
  child.stdout.on('data', d => logLine(key, d.toString()));
  child.stderr.on('data', d => logLine(key, d.toString()));
  child.on('error', e => logLine(key, '[error] ' + e.message));
  child.on('exit', (code, sig) => { logLine(key, `[exit] code=${code} signal=${sig || '-'}`); rec.child = null; });
  res.json({ ok: true, pid: child.pid });
}

app.post('/api/projects/:name/install', verifyToken, runGate, async (req, res) => {
  const dir = projDir(req.uid, req.params.name);
  const meta = await fsp.readFile(path.join(dir, 'fh.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const kind = (req.body && req.body.kind) || meta.kind || 'python';
  if (kind === 'node') {
    const cmd = 'if [ -f package.json ]; then npm install --no-audit --no-fund; else echo "no package.json - nothing to install"; fi';
    spawnJob(req, res, 'bash', ['-lc', cmd], { extraEnv: { NPM_CONFIG_CACHE: path.join(dir, '.npm') } });
  } else {
    const cmd = 'test -d .venv || python3 -m venv .venv; ' +
      '.venv/bin/pip install --quiet --upgrade pip; ' +
      'if [ -f requirements.txt ]; then .venv/bin/pip install -r requirements.txt; else echo "no requirements.txt - venv ready"; fi';
    spawnJob(req, res, 'bash', ['-lc', cmd], {});
  }
});

app.post('/api/projects/:name/run', verifyToken, runGate, async (req, res) => {
  if (runningCount(req.uid) >= MAX_RUNNING) return res.status(429).json({ error: `الحد ${MAX_RUNNING} مشاريع شغالة في نفس الوقت` });
  const dir = projDir(req.uid, req.params.name);
  if (!fs.existsSync(dir)) return res.status(404).json({ error: 'project not found' });
  const meta = await fsp.readFile(path.join(dir, 'fh.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const entry = (req.body && req.body.entry) || meta.entry || (meta.kind === 'node' ? 'index.js' : 'main.py');
  if (!inside(dir, path.resolve(dir, String(entry)))) return res.status(400).json({ error: 'مسار ملف غير مسموح' });
  if (meta.kind === 'html' || meta.kind === 'static') {
    return res.status(400).json({ error: 'مشروع HTML بيتعرض في المتصفح من صفحة ملفاتي، مش بيتشغّل على السيرفر' });
  }
  if (meta.kind === 'node') return spawnJob(req, res, 'node', [entry], {});
  const venvPy = path.join(dir, '.venv', 'bin', 'python');
  const py = fs.existsSync(venvPy) ? venvPy : 'python3';
  spawnJob(req, res, py, ['-u', entry], {});
});

app.post('/api/projects/:name/stop', verifyToken, (req, res) => {
  const key = safe(req.uid) + '/' + safe(req.params.name);
  const rec = procs.get(key);
  if (rec && rec.child) { try { rec.child.kill('SIGTERM'); } catch (_) {} logLine(key, '[stopped]'); return res.json({ ok: true, stopped: true }); }
  res.json({ ok: true, stopped: false });
});

app.get('/api/projects/:name/logs', verifyToken, (req, res) => {
  const key = safe(req.uid) + '/' + safe(req.params.name);
  const rec = procs.get(key);
  res.json({ logs: rec ? rec.logs.slice(-400) : [], running: !!(rec && rec.child), runEnabled: RUN_ENABLED });
});

// stop everything for this user
app.post('/api/stop-all', verifyToken, (req, res) => {
  let n = 0;
  for (const [k, v] of procs) {
    if (k.startsWith(safe(req.uid) + '/') && v.child) { try { v.child.kill('SIGTERM'); } catch (_) {} n++; }
  }
  res.json({ ok: true, stopped: n });
});

app.get('/api/env', (req, res) => {
  const has = c => { try { require('child_process').execSync('command -v ' + c, { stdio: 'ignore' }); return true; } catch (_) { return false; } };
  res.json({ node: process.version, python: has('python3'), php: false, npm: has('npm'), maxFileMB: 20, maxProjectMB: 60, runEnabled: RUN_ENABLED });
});

app.listen(PORT, () => console.log('runtime listening on ' + PORT + ' runEnabled=' + RUN_ENABLED));
