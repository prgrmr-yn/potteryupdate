const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { Pool } = require('pg');

const scrypt = promisify(crypto.scrypt);

const PORT = process.env.PORT || 3000;
const OWNER_PASSWORD = process.env.ADMIN_PASSWORD;
const SECRET = process.env.SESSION_SECRET || OWNER_PASSWORD;
const STAGES = ['Drying', 'Bisque fired', 'Glazed', 'Glaze fired', 'Ready for pickup'];
const COLS = 'code, name, email, item, items, eta, batch, stage, problem, note, note_at, updated';
const STUDIO_COLS = 'id, slug, name, email, color, contact, active, created';
const DEFAULT_COLOR = '#B85C38';
const TOKEN_DAYS = 14;

let TZ = process.env.STUDIO_TZ || 'Australia/Melbourne';
try { new Intl.DateTimeFormat('en-AU', { timeZone: TZ }); } catch { TZ = 'Australia/Melbourne'; }

if (!OWNER_PASSWORD || !process.env.DATABASE_URL) {
  console.error('Set the ADMIN_PASSWORD and DATABASE_URL environment variables.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false }
});

async function init() {
  await pool.query(`CREATE TABLE IF NOT EXISTS studios (
    id SERIAL PRIMARY KEY,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    pass_hash TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '${DEFAULT_COLOR}',
    contact TEXT NOT NULL DEFAULT '',
    active BOOLEAN NOT NULL DEFAULT true,
    created TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS orders (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    item TEXT NOT NULL,
    eta TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL,
    updated TIMESTAMPTZ NOT NULL DEFAULT now(),
    created TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS batch TEXT NOT NULL DEFAULT ''");
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS problem BOOLEAN NOT NULL DEFAULT false');
  await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT ''");
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS note_at TIMESTAMPTZ');
  await pool.query("ALTER TABLE studios ADD COLUMN IF NOT EXISTS owner_name TEXT NOT NULL DEFAULT ''");
  await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS items JSONB NOT NULL DEFAULT '[]'::jsonb");
  await pool.query(`UPDATE orders SET items = jsonb_build_array(jsonb_build_object('name', item, 'qty', 1))
    WHERE items = '[]'::jsonb AND item <> ''`);
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS studio_id INTEGER');
  await pool.query('CREATE INDEX IF NOT EXISTS orders_studio ON orders (studio_id)');
  await pool.query(`CREATE TABLE IF NOT EXISTS order_events (
    id BIGSERIAL PRIMARY KEY,
    code TEXT NOT NULL,
    stage TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS order_events_code ON order_events (code)');
  await pool.query(`INSERT INTO order_events (code, stage, at)
    SELECT o.code, o.stage, o.updated FROM orders o
    WHERE NOT EXISTS (SELECT 1 FROM order_events e WHERE e.code = o.code)`);
}

/* ---------- helpers ---------- */
function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = 'PT-';
  for (const b of crypto.randomBytes(6)) c += chars[b % chars.length];
  return c;
}
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e);
  res.status(500).json({ error: 'Server error' });
});
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = (await scrypt(pw, salt, 64)).toString('hex');
  return salt + ':' + h;
}
async function checkPassword(pw, stored) {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const t = (await scrypt(pw, salt, 64)).toString('hex');
  return safeEq(t, h);
}
const hmac = (data, extra) => crypto.createHmac('sha256', SECRET + extra).update(data).digest('hex');
function makeToken(studio) {
  const body = studio.id + '.' + (Date.now() + TOKEN_DAYS * 864e5);
  return body + '.' + hmac(body, studio.pass_hash);
}
async function studioFromToken(token) {
  const [id, exp, sig] = String(token || '').split('.');
  if (!id || !exp || !sig || Number(exp) < Date.now()) return null;
  const { rows } = await pool.query('SELECT * FROM studios WHERE id = $1 AND active = true', [parseInt(id, 10) || 0]);
  if (!rows.length) return null;
  return safeEq(hmac(id + '.' + exp, rows[0].pass_hash), sig) ? rows[0] : null;
}
const publicStudio = s => ({ name: s.name, slug: s.slug, color: s.color, contact: s.contact });
const privateStudio = s => ({ ...publicStudio(s), owner: String(s.owner_name || '').split(' ')[0] });

const attempts = new Map();
function tooMany(key, max = 8, windowMs = 15 * 60e3) {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.reset < now) { attempts.set(key, { n: 0, reset: now + windowMs }); return false; }
  return a.n >= max;
}
function failed(key) { const a = attempts.get(key); if (a) a.n++; }

function requireStudio(req, res, next) {
  studioFromToken(req.get('x-auth')).then(s => {
    if (!s) return res.status(401).json({ error: 'Please sign in again' });
    req.studio = s;
    next();
  }).catch(e => { console.error(e); res.status(500).json({ error: 'Server error' }); });
}
function requireOwner(req, res, next) {
  const key = 'owner|' + req.ip;
  if (tooMany(key)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  if (!safeEq(req.get('x-owner-password') || '', OWNER_PASSWORD)) {
    failed(key);
    return res.status(401).json({ error: 'Wrong password' });
  }
  attempts.delete(key);
  next();
}

async function sendEmail(order, studio, subject, text) {
  const key = process.env.RESEND_API_KEY;
  if (!key || !order.email) return;
  const fromName = String(studio.name).replace(/["<>\r\n]/g, '');
  const address = process.env.EMAIL_FROM_ADDRESS || 'onboarding@resend.dev';
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: `${fromName} <${address}>`,
        reply_to: studio.email,
        to: [order.email],
        subject,
        text
      })
    });
  } catch (e) { console.error('Email failed:', e.message); }
}
const sendReadyEmail = (order, studio) => sendEmail(order, studio, `Your pottery is ready for pickup at ${studio.name}`,
  `Hi ${order.name}, your ${order.item} (${order.code}) is ready for pickup.` + (studio.contact ? `\n\n${studio.contact}` : '') + `\n\n${studio.name}`);
const addEvent = (code, stage) => pool.query('INSERT INTO order_events (code, stage) VALUES ($1, $2)', [code, stage]);

function slugify(name) {
  return String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'studio';
}
function cleanItems(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const r of raw.slice(0, 20)) {
    const name = String((r && r.name) || '').trim().slice(0, 80);
    if (!name) continue;
    out.push({ name, qty: Math.min(99, Math.max(1, parseInt(r && r.qty, 10) || 1)) });
  }
  return out;
}
const itemSummary = items => items.map(i => (i.qty > 1 ? `${i.name} ×${i.qty}` : i.name)).join(', ').slice(0, 200);
const validColor = c => /^#[0-9a-fA-F]{6}$/.test(String(c || ''));
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || ''));

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));
const page = f => (req, res) => res.sendFile(path.join(__dirname, 'public', f));
app.get('/s/:slug', page('index.html'));
app.get('/staff', page('staff.html'));
app.get('/owner', page('owner.html'));
app.get('/signup', page('signup.html'));

/* ----- public ----- */
app.get('/api/store/:slug', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM studios WHERE slug = $1 AND active = true', [req.params.slug]);
  if (!rows.length) return res.status(404).json({ error: 'Studio not found' });
  res.json(publicStudio(rows[0]));
}));

app.get('/api/track/:code', wrap(async (req, res) => {
  const code = String(req.params.code).trim().toUpperCase();
  const { rows } = await pool.query(
    `SELECT o.item, o.items, o.stage, o.eta, o.problem, o.note, o.note_at, o.created,
            s.name AS s_name, s.slug AS s_slug, s.color AS s_color, s.contact AS s_contact, s.active AS s_active
     FROM orders o LEFT JOIN studios s ON s.id = o.studio_id WHERE o.code = $1`, [code]);
  if (!rows.length) return res.status(404).json({ error: 'Order not found' });
  const o = rows[0];
  if (o.s_name && !o.s_active) return res.status(404).json({ error: 'Order not found' });
  if (req.query.store && req.query.store !== o.s_slug) return res.status(404).json({ error: 'Order not found' });
  const ev = await pool.query('SELECT stage, at FROM order_events WHERE code = $1 ORDER BY at ASC, id ASC', [code]);
  res.json({
    item: o.item, items: o.items, stage: o.stage, eta: o.eta,
    problem: o.problem, note: o.problem ? o.note : '', noteAt: o.problem ? o.note_at : null,
    created: o.created, events: ev.rows, stages: STAGES, tz: TZ,
    studio: o.s_name ? { name: o.s_name, slug: o.s_slug, color: o.s_color, contact: o.s_contact } : null
  });
}));

/* ----- studio login ----- */
app.post('/api/login', wrap(async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const password = String((req.body || {}).password || '');
  const key = 'login|' + req.ip + '|' + email;
  if (tooMany(key)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const { rows } = await pool.query('SELECT * FROM studios WHERE email = $1 AND active = true', [email]);
  const ok = rows.length && await checkPassword(password, rows[0].pass_hash);
  if (!ok) { failed(key); return res.status(401).json({ error: 'Wrong email or password' }); }
  attempts.delete(key);
  res.json({ token: makeToken(rows[0]), studio: privateStudio(rows[0]) });
}));

app.get('/api/me', requireStudio, (req, res) => res.json(privateStudio(req.studio)));

/* ----- studio orders ----- */
app.get('/api/orders', requireStudio, wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT ${COLS} FROM orders WHERE studio_id = $1 ORDER BY created ASC`, [req.studio.id]);
  res.json({ orders: rows, stages: STAGES });
}));

app.post('/api/orders', requireStudio, wrap(async (req, res) => {
  const { name, email, eta } = req.body || {};
  let items = cleanItems(req.body.items);
  if (!items) items = cleanItems([{ name: req.body.item, qty: 1 }]);
  if (!name) return res.status(400).json({ error: 'Customer name is required' });
  if (!items.length) return res.status(400).json({ error: 'Add at least one item' });
  for (let i = 0; i < 5; i++) {
    try {
      const { rows } = await pool.query(
        `INSERT INTO orders (code, name, email, item, items, eta, batch, stage, studio_id) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9) RETURNING ${COLS}`,
        [newCode(), String(name).slice(0, 80), String(email || '').slice(0, 120), itemSummary(items), JSON.stringify(items),
          String(eta || '').slice(0, 20), String(req.body.batch || '').trim().slice(0, 30), STAGES[0], req.studio.id]
      );
      await addEvent(rows[0].code, STAGES[0]);
      return res.json(rows[0]);
    } catch (e) {
      if (e.code !== '23505') throw e;
    }
  }
  res.status(500).json({ error: 'Could not create order' });
}));

app.patch('/api/orders/:code', requireStudio, wrap(async (req, res) => {
  const { stage, eta, batch } = req.body || {};
  if (stage !== undefined && !STAGES.includes(stage)) return res.status(400).json({ error: 'Bad stage' });
  let items = null;
  if (req.body.items !== undefined) {
    items = cleanItems(req.body.items);
    if (!items || !items.length) return res.status(400).json({ error: 'Add at least one item' });
  }
  const before = await pool.query('SELECT stage FROM orders WHERE code = $1 AND studio_id = $2', [req.params.code, req.studio.id]);
  if (!before.rows.length) return res.status(404).json({ error: 'Order not found' });
  const stageChanged = stage !== undefined && stage !== before.rows[0].stage;
  const { rows } = await pool.query(
    `UPDATE orders SET stage = COALESCE($2::text, stage), eta = COALESCE($3::text, eta), batch = COALESCE($4::text, batch),
       items = COALESCE($7::jsonb, items), item = COALESCE($8::text, item),
       problem = CASE WHEN $5::boolean THEN false ELSE problem END,
       note = CASE WHEN $5::boolean THEN '' ELSE note END,
       updated = now()
     WHERE code = $1 AND studio_id = $6 RETURNING ${COLS}`,
    [req.params.code, stage ?? null, eta === undefined ? null : String(eta).slice(0, 20),
      batch === undefined ? null : String(batch).trim().slice(0, 30), stageChanged, req.studio.id,
      items ? JSON.stringify(items) : null, items ? itemSummary(items) : null]
  );
  const o = rows[0];
  if (stageChanged) {
    await addEvent(o.code, o.stage);
    if (o.stage === 'Ready for pickup') await sendReadyEmail(o, req.studio);
  }
  res.json(o);
}));

app.post('/api/orders/:code/problem', requireStudio, wrap(async (req, res) => {
  const message = String((req.body || {}).message || '').trim().slice(0, 1000);
  if (!message) return res.status(400).json({ error: 'Write a message for the customer' });
  const { rows } = await pool.query(
    `UPDATE orders SET problem = true, note = $2, note_at = now(), updated = now() WHERE code = $1 AND studio_id = $3 RETURNING ${COLS}`,
    [req.params.code, message, req.studio.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Order not found' });
  if ((req.body || {}).notify) await sendEmail(rows[0], req.studio, `An update on your pottery from ${req.studio.name}`, message + `\n\n${req.studio.name}`);
  res.json(rows[0]);
}));

app.delete('/api/orders/:code/problem', requireStudio, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE orders SET problem = false, note = '', updated = now() WHERE code = $1 AND studio_id = $2 RETURNING ${COLS}`,
    [req.params.code, req.studio.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Order not found' });
  res.json(rows[0]);
}));

app.delete('/api/orders/:code', requireStudio, wrap(async (req, res) => {
  const r = await pool.query('DELETE FROM orders WHERE code = $1 AND studio_id = $2', [req.params.code, req.studio.id]);
  if (!r.rowCount) return res.status(404).json({ error: 'Order not found' });
  await pool.query('DELETE FROM order_events WHERE code = $1', [req.params.code]);
  res.json({ deleted: true });
}));

app.patch('/api/batches/:batch', requireStudio, wrap(async (req, res) => {
  const { stage, eta } = req.body || {};
  const b = String(req.params.batch).trim();
  if (!b) return res.status(400).json({ error: 'Batch number is required' });
  if (!STAGES.includes(stage)) return res.status(400).json({ error: 'Bad stage' });
  const before = await pool.query('SELECT code, stage FROM orders WHERE batch = $1 AND studio_id = $2', [b, req.studio.id]);
  if (!before.rows.length) return res.status(404).json({ error: 'No orders in that batch' });
  const changed = new Set(before.rows.filter(r => r.stage !== stage).map(r => r.code));
  const { rows } = await pool.query(
    `UPDATE orders SET
       problem = CASE WHEN stage <> $2 THEN false ELSE problem END,
       note = CASE WHEN stage <> $2 THEN '' ELSE note END,
       stage = $2, eta = COALESCE($3::text, eta), updated = now()
     WHERE batch = $1 AND studio_id = $4 RETURNING ${COLS}`,
    [b, stage, eta === undefined ? null : String(eta).slice(0, 20), req.studio.id]
  );
  for (const o of rows) {
    if (!changed.has(o.code)) continue;
    await addEvent(o.code, stage);
    if (stage === 'Ready for pickup') await sendReadyEmail(o, req.studio);
  }
  res.json({ updated: rows.length });
}));

/* ----- studio self sign-up ----- */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const signupOn = () => process.env.SIGNUP_ENABLED !== 'false';

app.get('/api/signup/config', (req, res) => res.json({
  enabled: signupOn(),
  planTitle: process.env.PLAN_TITLE || 'Studio plan',
  planPrice: process.env.PLAN_PRICE || 'Free for now',
  planNote: process.env.PLAN_NOTE || 'Unlimited orders, batches and customer tracking pages.'
}));

app.get('/api/signup/check', wrap(async (req, res) => {
  const slug = String(req.query.slug || '').toLowerCase();
  if (!SLUG_RE.test(slug)) return res.json({ available: false, reason: 'Use 3 to 40 letters, numbers or hyphens.' });
  const { rows } = await pool.query('SELECT 1 FROM studios WHERE slug = $1', [slug]);
  res.json({ available: !rows.length, reason: rows.length ? 'That address is already taken.' : '' });
}));

app.post('/api/signup', wrap(async (req, res) => {
  if (!signupOn()) return res.status(403).json({ error: 'Sign-up is closed right now.' });
  const b = req.body || {};
  if (b.hp) return res.status(400).json({ error: 'Something went wrong. Try again.' });
  const key = 'signup|' + req.ip;
  if (tooMany(key, 5, 60 * 60e3)) return res.status(429).json({ error: 'Too many sign-ups from this connection. Try again later.' });
  const name = String(b.studioName || '').trim().slice(0, 60);
  const slug = String(b.slug || '').trim().toLowerCase();
  const first = String(b.firstName || '').trim().slice(0, 40);
  const last = String(b.lastName || '').trim().slice(0, 40);
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!name) return res.status(400).json({ error: 'Enter your studio name' });
  if (!SLUG_RE.test(slug)) return res.status(400).json({ error: 'Your web address needs 3 to 40 letters, numbers or hyphens' });
  if (!first) return res.status(400).json({ error: 'Enter your first name' });
  if (!validEmail(email)) return res.status(400).json({ error: 'Enter a valid email' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO studios (slug, name, email, pass_hash, color, contact, owner_name) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [slug, name, email, await hashPassword(password), validColor(b.color) ? b.color : DEFAULT_COLOR,
        String(b.contact || '').trim().slice(0, 200), (first + ' ' + last).trim()]
    );
    failed(key);
    res.json({ token: makeToken(rows[0]), studio: privateStudio(rows[0]) });
  } catch (e) {
    if (e.code !== '23505') throw e;
    if (String(e.constraint || '').includes('email')) return res.status(409).json({ error: 'An account with that email already exists. Try signing in instead.' });
    return res.status(409).json({ error: 'That web address is already taken. Pick another.' });
  }
}));

/* ----- owner ----- */
app.get('/api/owner/studios', requireOwner, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ${STUDIO_COLS.split(', ').map(c => 's.' + c).join(', ')},
            (SELECT count(*)::int FROM orders o WHERE o.studio_id = s.id) AS orders
     FROM studios s ORDER BY s.created ASC`);
  res.json({ studios: rows });
}));

app.post('/api/owner/studios', requireOwner, wrap(async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 60);
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!name) return res.status(400).json({ error: 'Studio name is required' });
  if (!validEmail(email)) return res.status(400).json({ error: 'Enter a valid login email' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const color = validColor(b.color) ? b.color : DEFAULT_COLOR;
  const hash = await hashPassword(password);
  const base = slugify(name);
  for (let i = 0; i < 20; i++) {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    try {
      const { rows } = await pool.query(
        `INSERT INTO studios (slug, name, email, pass_hash, color, contact) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${STUDIO_COLS}`,
        [slug, name, email, hash, color, String(b.contact || '').trim().slice(0, 200)]
      );
      return res.json(rows[0]);
    } catch (e) {
      if (e.code !== '23505') throw e;
      if (String(e.constraint || '').includes('email')) return res.status(400).json({ error: 'That login email is already used by another studio' });
    }
  }
  res.status(500).json({ error: 'Could not create studio' });
}));

app.patch('/api/owner/studios/:id', requireOwner, wrap(async (req, res) => {
  const b = req.body || {};
  const sets = [], vals = [];
  const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 60); if (!n) return res.status(400).json({ error: 'Studio name is required' }); add('name', n); }
  if (b.email !== undefined) { const e = String(b.email).trim().toLowerCase(); if (!validEmail(e)) return res.status(400).json({ error: 'Enter a valid login email' }); add('email', e); }
  if (b.color !== undefined) { if (!validColor(b.color)) return res.status(400).json({ error: 'Bad colour' }); add('color', b.color); }
  if (b.contact !== undefined) add('contact', String(b.contact).trim().slice(0, 200));
  if (b.active !== undefined) add('active', !!b.active);
  if (b.password) {
    if (String(b.password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    add('pass_hash', await hashPassword(String(b.password)));
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to change' });
  vals.push(parseInt(req.params.id, 10) || 0);
  try {
    const { rows } = await pool.query(`UPDATE studios SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING ${STUDIO_COLS}`, vals);
    if (!rows.length) return res.status(404).json({ error: 'Studio not found' });
    res.json(rows[0]);
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: 'That login email is already used by another studio' });
    throw e;
  }
}));

init().then(() => app.listen(PORT, '0.0.0.0', () => console.log('Listening on ' + PORT)))
  .catch(e => { console.error('Database setup failed:', e.message); process.exit(1); });
