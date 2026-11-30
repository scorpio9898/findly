// Lost & Found Hub – Express backend (JSON-file storage, Server-Sent Events for live notifications)
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'data.json');
const CATEGORIES = ['ID Cards', 'Books and Notebooks', 'Mobile Phones', 'Wallets', 'Earphones', 'Water Bottles', 'Keys', 'Watches', 'Others'];

let db = { items: [], notifications: [] };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db));
const uid = () => crypto.randomUUID();

const app = express();
app.use((req, res, next) => { // CORS so the page also works when opened from another port (e.g. Live Server)
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS' });
  req.method === 'OPTIONS' ? res.sendStatus(204) : next();
});
app.use(express.json({ limit: '8mb' }));
app.use(express.static(path.join(__dirname, 'public')));
// also works if index.html sits next to server.js instead of inside /public
app.get('/', (req, res, next) => { const f = path.join(__dirname, 'index.html'); fs.existsSync(f) ? res.sendFile(f) : next(); });

// ---- live notifications (SSE) ----
const clients = new Map(); // userId -> Set(res)
function notify(userId, data) {
  const n = { id: uid(), userId, read: false, createdAt: new Date().toISOString(), ...data };
  db.notifications.push(n); save();
  (clients.get(userId) || []).forEach(res => res.write(`data: ${JSON.stringify(n)}\n\n`));
}
app.get('/api/events', (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.sendStatus(400);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': connected\n\n');
  if (!clients.has(userId)) clients.set(userId, new Set());
  clients.get(userId).add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.get(userId)?.delete(res); });
});

// ---- helpers ----
const clean = s => String(s || '').trim();
const publicItem = ({ ownerId, ...i }) => i; // never leak owner ids
const words = s => clean(s).toLowerCase().split(/\W+/).filter(w => w.length > 2);

// ---- items ----
app.get('/api/categories', (_, res) => res.json(CATEGORIES));

app.get('/api/items', (req, res) => {
  const { type, category, q, status } = req.query;
  let list = db.items.filter(i => (!type || i.type === type) && (!category || i.category === category) && (!status || i.status === status));
  if (q) { const t = q.toLowerCase(); list = list.filter(i => [i.name, i.description, i.location, i.category].join(' ').toLowerCase().includes(t)); }
  res.json(list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicItem));
});

app.post('/api/items', (req, res) => {
  const b = req.body || {};
  const item = {
    id: uid(), type: b.type === 'found' ? 'found' : 'lost', status: 'open',
    name: clean(b.name), category: CATEGORIES.includes(b.category) ? b.category : 'Others',
    description: clean(b.description), date: clean(b.date), location: clean(b.location),
    contact: clean(b.contact), image: null, ownerId: clean(b.userId), createdAt: new Date().toISOString()
  };
  if (!item.name || !item.description || !item.date || !item.ownerId) return res.status(400).json({ error: 'Name, description, date are required.' });
  if (item.type === 'found' && (!item.location || !item.contact)) return res.status(400).json({ error: 'Location and contact are required for found items.' });
  if (b.image) {
    if (!/^data:image\/(png|jpe?g|gif|webp|heic);base64,/.test(b.image) || b.image.length > 7e6) return res.status(400).json({ error: 'Image must be JPG/PNG/GIF/HEIC under 5 MB.' });
    item.image = b.image;
  }
  db.items.push(item); save();

  // Auto-match: a new FOUND item pings owners of open LOST items with same category + shared keyword.
  if (item.type === 'found') {
    const w = new Set(words(item.name + ' ' + item.description));
    db.items.filter(l => l.type === 'lost' && l.status === 'open' && l.category === item.category && l.ownerId !== item.ownerId &&
      words(l.name).some(x => w.has(x))).forEach(l =>
      notify(l.ownerId, { itemId: l.id, kind: 'match', title: 'Possible match found',
        message: `Someone reported "${item.name}" found at ${item.location}. It might be your "${l.name}".`, contact: item.contact }));
  }
  res.status(201).json(publicItem(item));
});

// A peer says "I found it" (on a lost item) or "this is mine" (on a found item) -> owner gets a pop-up.
app.post('/api/items/:id/respond', (req, res) => {
  const item = db.items.find(i => i.id === req.params.id);
  const { userId, contact, message } = req.body || {};
  if (!item || item.status !== 'open') return res.status(404).json({ error: 'Item not found or already resolved.' });
  if (!clean(contact)) return res.status(400).json({ error: 'Add your contact details so they can reach you.' });
  if (item.ownerId === userId) return res.status(400).json({ error: "That's your own report." });
  const lost = item.type === 'lost';
  notify(item.ownerId, {
    itemId: item.id, kind: lost ? 'found' : 'claim',
    title: lost ? 'Yes, it has been found!' : 'Someone claims your found item',
    message: lost ? `A peer found your "${item.name}". Please contact them.` : `A peer says "${item.name}" belongs to them. Please contact them to verify.`,
    contact: clean(contact), note: clean(message)
  });
  res.json({ ok: true });
});

app.patch('/api/items/:id/resolve', (req, res) => {
  const item = db.items.find(i => i.id === req.params.id);
  if (!item) return res.sendStatus(404);
  if (item.ownerId !== req.body?.userId) return res.status(403).json({ error: 'Only the reporter can resolve this.' });
  item.status = 'resolved'; save();
  res.json(publicItem(item));
});

app.get('/api/mine', (req, res) => res.json(db.items.filter(i => i.ownerId === req.query.userId).map(publicItem)));

// ---- notifications ----
app.get('/api/notifications', (req, res) =>
  res.json(db.notifications.filter(n => n.userId === req.query.userId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))));
app.post('/api/notifications/read', (req, res) => {
  db.notifications.forEach(n => { if (n.userId === req.body?.userId) n.read = true; });
  save(); res.json({ ok: true });
});

app.listen(PORT, () => console.log(`Lost & Found Hub running on http://localhost:${PORT}`));
