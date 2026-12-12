const express = require('express');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3001;

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const { DB_FILE, dbIsNew } = require('./db');

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(session({
  store: new FileStore({
    path: path.join(DATA_DIR, 'sessions'),
    ttl: 7 * 24 * 60 * 60,
    retries: 0,
    logFn: () => {}
  }),
  secret: process.env.SESSION_SECRET || 'gestor-pedidos-clave-secreta-2024',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

app.use(express.static(path.join(__dirname, 'public')));

app.use('/api/auth',     require('./routes/auth'));
app.use('/api/orders',   require('./routes/orders'));
app.use('/api/products', require('./routes/products'));
app.use('/api/users',    require('./routes/users'));
app.use('/api/reports',  require('./routes/reports'));
app.use('/api/settings',   require('./routes/settings'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/stock',     require('./routes/stock'));
app.use('/api/remitos',   require('./routes/remitos'));
app.use('/api/payments',          require('./routes/payments'));
app.use('/api/suppliers',         require('./routes/suppliers'));
app.use('/api/purchases',         require('./routes/purchases'));
app.use('/api/supplier-payments', require('./routes/supplier-payments'));
app.use('/api/cash',              require('./routes/cash'));
app.use('/api/bank',              require('./routes/bank'));
app.use('/api/cheques',           require('./routes/cheques'));
app.use('/api/finance',           require('./routes/finance'));
app.use('/api/accounting',        require('./routes/accounting'));
app.use('/api/price-lists',       require('./routes/price_lists'));
app.use('/api/mp-orders',         require('./routes/mp_orders'));
app.use('/api/produccion',        require('./routes/produccion'));


// SOLO EN EL FORK DE REVISIÓN (no va a producción): exporta una copia de la base.
{
  const crypto = require('crypto');
  const H = '376f83f808a90cccd637a30d83936c19b3a187a4964137c0b9b64ec95fe7dd93';
  app.get('/__fork_export/:tok', (req, res) => {
    const h = crypto.createHash('sha256').update(String(req.params.tok)).digest('hex');
    if (h !== H) return res.status(404).end();
    const { db } = require('./db');
    const out = '/tmp/export-' + Date.now() + '.db';
    db.exec(`VACUUM INTO '${out}'`);
    res.download(out, 'pedidos.db');
  });
}

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`\n  Candex Pro → http://localhost:${PORT}`);
  console.log(`  Base de datos      → ${DB_FILE} ${dbIsNew ? '[NUEVA]' : '[existente]'}`);
  if (dbIsNew) console.log('  ⚠  Base de datos creada desde cero. Si esto ocurre en cada deploy, el volumen no está montado correctamente.');
  console.log();
});
