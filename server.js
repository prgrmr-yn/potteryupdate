const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const STAGES = ['Drying', 'Bisque fired', 'Glazed', 'Glaze fired', 'Ready for pickup'];
const COLS = 'code, name, email, item, eta, batch, stage, problem, note, note_at, updated';

let TZ = process.env.STUDIO_TZ || 'Australia/Melbourne';
try { new Intl.DateTimeFormat('en-AU', { timeZone: TZ }); } catch { TZ = 'Australia/Melbourne'; }

if (!ADMIN_PASSWORD || !process.env.DATABASE_URL) {
  console.error('Set the ADMIN_PASSWORD and DATABASE_URL environment variables.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false }
});

async function init() {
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
function isAdmin(req) {
  const given = Buffer.from(String(req.get('x-admin-password') || ''));
  const real = Buffer.from(ADMIN_PASSWORD);
  return given.length === real.length && crypto.timingSafeEqual(given, real);
}
function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Wrong password' });
  next();
}
async function sendEmail(order, subject, text) {
  const key = process.env.RESEND_API_KEY;
  if (!key || !order.email) return;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || 'Studio <onboarding@resend.dev>',
        to: [order.email],
        subject,
        text
      })
    });
  } catch (e) { console.error('Email failed:', e.message); }
}
const sendReadyEmail = order => sendEmail(order, 'Your pottery is ready for pickup',
  `Hi ${order.name}, your ${order.item} (${order.code}) is ready for pickup.`);
const addEvent = (code, stage) => pool.query('INSERT INTO order_events (code, stage) VALUES ($1, $2)', [code, stage]);

const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/track/:code', wrap(async (req, res) => {
  const code = String(req.params.code).trim().toUpperCase();
  const { rows } = await pool.query(
    'SELECT item, stage, eta, problem, note, note_at, created FROM orders WHERE code = $1', [code]);
  if (!rows.length) return res.status(404).json({ error: 'Order not found' });
  const ev = await pool.query('SELECT stage, at FROM order_events WHERE code = $1 ORDER BY at ASC, id ASC', [code]);
  const o = rows[0];
  res.json({
    item: o.item, stage: o.stage, eta: o.eta,
    problem: o.problem, note: o.problem ? o.note : '', noteAt: o.problem ? o.note_at : null,
    created: o.created, events: ev.rows, stages: STAGES, tz: TZ
  });
}));

app.get('/api/orders', requireAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT ${COLS} FROM orders ORDER BY created ASC`);
  res.json({ orders: rows, stages: STAGES });
}));

app.post('/api/orders', requireAdmin, wrap(async (req, res) => {
  const { name, email, item, eta } = req.body || {};
  if (!name || !item) return res.status(400).json({ error: 'Name and item are required' });
  for (let i = 0; i < 5; i++) {
    try {
      const { rows } = await pool.query(
        `INSERT INTO orders (code, name, email, item, eta, batch, stage) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${COLS}`,
        [newCode(), String(name).slice(0, 80), String(email || '').slice(0, 120), String(item).slice(0, 80), String(eta || '').slice(0, 20), String(req.body.batch || '').trim().slice(0, 30), STAGES[0]]
      );
      await addEvent(rows[0].code, STAGES[0]);
      return res.json(rows[0]);
    } catch (e) {
      if (e.code !== '23505') throw e;
    }
  }
  res.status(500).json({ error: 'Could not create order' });
}));

app.patch('/api/orders/:code', requireAdmin, wrap(async (req, res) => {
  const { stage, eta, batch } = req.body || {};
  if (stage !== undefined && !STAGES.includes(stage)) return res.status(400).json({ error: 'Bad stage' });
  const before = await pool.query('SELECT stage FROM orders WHERE code = $1', [req.params.code]);
  if (!before.rows.length) return res.status(404).json({ error: 'Order not found' });
  const stageChanged = stage !== undefined && stage !== before.rows[0].stage;
  const { rows } = await pool.query(
    `UPDATE orders SET stage = COALESCE($2::text, stage), eta = COALESCE($3::text, eta), batch = COALESCE($4::text, batch),
       problem = CASE WHEN $5::boolean THEN false ELSE problem END,
       note = CASE WHEN $5::boolean THEN '' ELSE note END,
       updated = now()
     WHERE code = $1 RETURNING ${COLS}`,
    [req.params.code, stage ?? null, eta === undefined ? null : String(eta).slice(0, 20),
      batch === undefined ? null : String(batch).trim().slice(0, 30), stageChanged]
  );
  const o = rows[0];
  if (stageChanged) {
    await addEvent(o.code, o.stage);
    if (o.stage === 'Ready for pickup') await sendReadyEmail(o);
  }
  res.json(o);
}));

app.post('/api/orders/:code/problem', requireAdmin, wrap(async (req, res) => {
  const message = String((req.body || {}).message || '').trim().slice(0, 1000);
  if (!message) return res.status(400).json({ error: 'Write a message for the customer' });
  const { rows } = await pool.query(
    `UPDATE orders SET problem = true, note = $2, note_at = now(), updated = now() WHERE code = $1 RETURNING ${COLS}`,
    [req.params.code, message]
  );
  if (!rows.length) return res.status(404).json({ error: 'Order not found' });
  if ((req.body || {}).notify) await sendEmail(rows[0], 'An update on your pottery', message);
  res.json(rows[0]);
}));

app.delete('/api/orders/:code/problem', requireAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE orders SET problem = false, note = '', updated = now() WHERE code = $1 RETURNING ${COLS}`,
    [req.params.code]
  );
  if (!rows.length) return res.status(404).json({ error: 'Order not found' });
  res.json(rows[0]);
}));

app.delete('/api/orders/:code', requireAdmin, wrap(async (req, res) => {
  const r = await pool.query('DELETE FROM orders WHERE code = $1', [req.params.code]);
  if (!r.rowCount) return res.status(404).json({ error: 'Order not found' });
  await pool.query('DELETE FROM order_events WHERE code = $1', [req.params.code]);
  res.json({ deleted: true });
}));

app.patch('/api/batches/:batch', requireAdmin, wrap(async (req, res) => {
  const { stage, eta } = req.body || {};
  const b = String(req.params.batch).trim();
  if (!b) return res.status(400).json({ error: 'Batch number is required' });
  if (!STAGES.includes(stage)) return res.status(400).json({ error: 'Bad stage' });
  const before = await pool.query('SELECT code, stage FROM orders WHERE batch = $1', [b]);
  if (!before.rows.length) return res.status(404).json({ error: 'No orders in that batch' });
  const changed = new Set(before.rows.filter(r => r.stage !== stage).map(r => r.code));
  const { rows } = await pool.query(
    `UPDATE orders SET
       problem = CASE WHEN stage <> $2 THEN false ELSE problem END,
       note = CASE WHEN stage <> $2 THEN '' ELSE note END,
       stage = $2, eta = COALESCE($3::text, eta), updated = now()
     WHERE batch = $1 RETURNING ${COLS}`,
    [b, stage, eta === undefined ? null : String(eta).slice(0, 20)]
  );
  for (const o of rows) {
    if (!changed.has(o.code)) continue;
    await addEvent(o.code, stage);
    if (stage === 'Ready for pickup') await sendReadyEmail(o);
  }
  res.json({ updated: rows.length });
}));

init().then(() => app.listen(PORT, '0.0.0.0', () => console.log('Listening on ' + PORT)))
  .catch(e => { console.error('Database setup failed:', e.message); process.exit(1); });
