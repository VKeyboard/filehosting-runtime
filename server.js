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
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'xfxv-7e51b';
const WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyDEX3Sh95HN3lYpZ4evKr0UIVkckatFXcE';
const MAX_RUNNING = 3;
const MAX_FILE = 2 * 1024 * 1024;

app.use(cors({ origin: true }));
app.use(express.json({ limit: '30mb' }));

fs.mkdirSync(ROOT, { recursive: true });

/* ---------------- auth: verify Firebase ID token ---------------- */
const tokenCache = new Map(); // token -> {uid, exp}

async function verifyToken(req, res, next) {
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

/* ---------------- helpers ---------------- */
const procs = new Map();   // `${uid}/${name}` -> {child, logs:[]}
const safe = s => String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
const userDir = uid => path.join(ROOT, safe(uid));
const projDir = (uid, name) => path.join(userDir(uid), safe(name));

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
  await fsp.mkdir(dir, { recursive: true });
  const names = await fsp.readdir(dir);
  const out = [];
  for (const n of names) {
    const p = path.join(dir, n);
    const st = await fsp.stat(p).catch(() => null);
    if (!st || !st.isDirectory()) continue;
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
app.get('/health', (req, res) => res.json({ ok: true, up: Math.round(process.uptime()), projects: procs.size }));

app.get('/api/projects', verifyToken, async (req, res) => {
  try { res.json({ projects: await listProjects(req.uid), running: runningCount(req.uid), limit: MAX_RUNNING }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// create / replace a project from uploaded files
app.post('/api/projects', verifyToken, async (req, res) => {
  try {
    const { name, kind, entry, files } = req.body || {};
    if (!name || !Array.isArray(files) || !files.length) return res.status(400).json({ error: 'name and files required' });
    const dir = projDir(req.uid, name);
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    for (const f of files) {
      const rel = String(f.path || '').replace(/^\/+/, '');
      if (!rel || rel.includes('..')) continue;
      const buf = Buffer.from(String(f.content || ''), 'base64');
      if (buf.length > MAX_FILE) return res.status(413).json({ error: `file too large: ${rel}` });
      const dest = path.join(dir, rel);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, buf);
    }
    const meta = { name: safe(name), kind: kind === 'node' ? 'node' : 'python', entry: entry || (kind === 'node' ? 'index.js' : 'main.py'), createdAt: Date.now() };
    await fsp.writeFile(path.join(dir, 'fh.json'), JSON.stringify(meta, null, 2));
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

function spawnJob(req, res, cmd, args, opts) {
  const key = safe(req.uid) + '/' + safe(req.params.name);
  const rec = procs.get(key) || { logs: [] };
  procs.set(key, rec);
  rec.logs = [];
  logLine(key, '$ ' + [cmd, ...args].join(' '));
  const child = spawn(cmd, args, opts);
  rec.child = child;
  child.stdout.on('data', d => logLine(key, d.toString()));
  child.stderr.on('data', d => logLine(key, d.toString()));
  child.on('error', e => logLine(key, '[error] ' + e.message));
  child.on('exit', (code, sig) => { logLine(key, `[exit] code=${code} signal=${sig || '-'}`); rec.child = null; });
  res.json({ ok: true, pid: child.pid });
}

app.post('/api/projects/:name/install', verifyToken, async (req, res) => {
  const dir = projDir(req.uid, req.params.name);
  const meta = await fsp.readFile(path.join(dir, 'fh.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const kind = (req.body && req.body.kind) || meta.kind || 'python';
  if (kind === 'node') {
    const cmd = 'if [ -f package.json ]; then npm install --no-audit --no-fund; else echo "no package.json - nothing to install"; fi';
    spawnJob(req, res, 'bash', ['-lc', cmd], { cwd: dir, env: { ...process.env, NPM_CONFIG_CACHE: path.join(dir, '.npm') } });
  } else {
    const cmd = 'test -d .venv || python3 -m venv .venv; ' +
      '.venv/bin/pip install --quiet --upgrade pip; ' +
      'if [ -f requirements.txt ]; then .venv/bin/pip install -r requirements.txt; else echo "no requirements.txt - venv ready"; fi';
    spawnJob(req, res, 'bash', ['-lc', cmd], { cwd: dir });
  }
});

app.post('/api/projects/:name/run', verifyToken, async (req, res) => {
  if (runningCount(req.uid) >= MAX_RUNNING) return res.status(429).json({ error: `الحد ${MAX_RUNNING} مشاريع شغالة في نفس الوقت` });
  const dir = projDir(req.uid, req.params.name);
  if (!fs.existsSync(dir)) return res.status(404).json({ error: 'project not found' });
  const meta = await fsp.readFile(path.join(dir, 'fh.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const entry = (req.body && req.body.entry) || meta.entry || (meta.kind === 'node' ? 'index.js' : 'main.py');
  if (meta.kind === 'node') spawnJob(req, res, 'node', [entry], { cwd: dir });
  else {
    const venvPy = path.join(dir, '.venv', 'bin', 'python');
    const py = fs.existsSync(venvPy) ? venvPy : 'python3';
    spawnJob(req, res, py, ['-u', entry], { cwd: dir });
  }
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
  res.json({ logs: rec ? rec.logs.slice(-400) : [], running: !!(rec && rec.child) });
});

// stop everything for this user
app.post('/api/stop-all', verifyToken, (req, res) => {
  let n = 0;
  for (const [k, v] of procs) {
    if (k.startsWith(safe(req.uid) + '/') && v.child) { try { v.child.kill('SIGTERM'); } catch (_) {} n++; }
  }
  res.json({ ok: true, stopped: n });
});

app.listen(PORT, () => console.log('runtime listening on ' + PORT));
