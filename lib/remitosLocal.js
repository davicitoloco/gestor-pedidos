'use strict';
// Carga automática de los envíos al local (remitos de fábrica) en el stock.
//
// La fábrica deja cada día un Word ("Email DD.docx") en la carpeta de Drive
// ENVÍOS A LOCAL / <MES>, con una tabla: Fecha | Remito | Artículo | ... | Cantidad.
// Este módulo lee esos archivos con una cuenta de servicio de Google (solo lectura),
// y suma cada remito al stock como 'ingreso', una sola vez por número de remito.
//
// Variables de entorno:
//   GOOGLE_SERVICE_ACCOUNT_JSON  JSON completo de la cuenta de servicio (o en base64)
//   REMITOS_FOLDER_ID            id de la carpeta ENVÍOS A LOCAL en Drive
//   REMITOS_DESDE                fecha mínima de remito a cargar (YYYY-MM-DD), por defecto 2026-12-12
//   REMITOS_USUARIO              usuario de candex.pro a nombre de quien quedan los movimientos (opcional)
//   REMITOS_INTERVALO_MIN        cada cuántos minutos revisar Drive (por defecto 30)

const crypto = require('crypto');
const zlib   = require('zlib');
const { db, withTransaction } = require('../db');
const llaves = require('./llaves');

db.exec(`
  CREATE TABLE IF NOT EXISTS stock_remitos_local (
    remito      TEXT PRIMARY KEY,
    fecha       TEXT,
    estado      TEXT NOT NULL,            -- 'cargado' | 'pendiente'
    detalle     TEXT DEFAULT '',          -- motivo si quedó pendiente
    items_json  TEXT DEFAULT '[]',
    total       REAL DEFAULT 0,
    archivo     TEXT DEFAULT '',
    file_id     TEXT DEFAULT '',
    origen      TEXT DEFAULT 'drive',
    created_at  TEXT DEFAULT (datetime('now', 'localtime')),
    updated_at  TEXT DEFAULT (datetime('now', 'localtime'))
  );
  CREATE TABLE IF NOT EXISTS stock_remitos_archivos (
    file_id       TEXT PRIMARY KEY,
    modified_time TEXT NOT NULL,
    nombre        TEXT DEFAULT '',
    processed_at  TEXT DEFAULT (datetime('now', 'localtime'))
  );
`);

const DESDE_DEFAULT = '2026-12-12';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const GDOC_MIME = 'application/vnd.google-apps.document';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// ─────────────────────────────────────────── lectura de .docx (zip + XML)

function unzipEntry(buf, wanted) {
  // Busca el directorio central del zip y extrae una entrada por nombre.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('El archivo no es un .docx válido');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method  = buf.readUInt16LE(p + 10);
    const csize   = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra   = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const local   = buf.readUInt32LE(p + 42);
    const name    = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (name === wanted) {
      const lNameLen = buf.readUInt16LE(local + 26);
      const lExtra   = buf.readUInt16LE(local + 28);
      const start    = local + 30 + lNameLen + lExtra;
      const data     = buf.subarray(start, start + csize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error('Compresión no soportada en el .docx');
    }
    p += 46 + nameLen + extra + comment;
  }
  throw new Error(`No se encontró ${wanted} en el .docx`);
}

function xmlText(s) {
  const parts = [];
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let m;
  while ((m = re.exec(s))) parts.push(m[1]);
  return parts.join('')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/ /g, ' ').trim();
}

function docxTables(buf) {
  const xml = unzipEntry(buf, 'word/document.xml').toString('utf8');
  const tables = [];
  const tblRe = /<w:tbl>([\s\S]*?)<\/w:tbl>/g;
  let t;
  while ((t = tblRe.exec(xml))) {
    const rows = [];
    const trRe = /<w:tr[\s>][\s\S]*?<\/w:tr>/g;
    let r;
    while ((r = trRe.exec(t[1]))) {
      const cells = [];
      const tcRe = /<w:tc>([\s\S]*?)<\/w:tc>/g;
      let c;
      while ((c = tcRe.exec(r[0]))) cells.push(xmlText(c[1]));
      rows.push(cells);
    }
    tables.push(rows);
  }
  return tables;
}

function norm(s) {
  return String(s || '').toUpperCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
}

function parseFecha(s) {
  const m = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return null;
  const y = m[3].length === 2 ? '20' + m[3] : m[3];
  return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

// Devuelve [{ remito, fecha, items: [{ articulo, cantidad }] }]
function parseRemitoDocx(buf) {
  const byRemito = new Map();
  for (const rows of docxTables(buf)) {
    if (!rows.length) continue;
    const header = rows[0].map(norm);
    const iFecha = header.indexOf('FECHA');
    const iRem   = header.indexOf('REMITO');
    const iArt   = header.indexOf('ARTICULO');
    const iCant  = header.indexOf('CANTIDAD');
    if (iRem < 0 || iArt < 0 || iCant < 0) continue;
    for (const row of rows.slice(1)) {
      const remito = String(row[iRem] || '').replace(/\D/g, '');
      const art    = (row[iArt] || '').trim();
      const cant   = parseFloat(String(row[iCant] || '').replace(/\./g, '').replace(',', '.'));
      if (!remito || !art || !(cant > 0)) continue;
      if (!byRemito.has(remito)) byRemito.set(remito, { remito, fecha: parseFecha(row[iFecha]), items: [] });
      byRemito.get(remito).items.push({ articulo: art, cantidad: cant });
    }
  }
  return [...byRemito.values()];
}

// ─────────────────────────────────────────── artículos del remito → productos

// "119 ARR.DER." y "119 ARR.IZQ." son la misma "Cerradura 119 ARR": la mano no es un producto aparte.
function articuloKey(s) {
  return norm(s).replace(/^CERRADURA /, '').replace(/ (DER|IZQ)$/, '').trim();
}

function productIndex() {
  const idx = new Map();
  for (const p of db.prepare('SELECT id, name FROM products WHERE active = 1').all()) {
    const k = articuloKey(p.name);
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(p);
  }
  return idx;
}

function matchItems(items) {
  const idx = productIndex();
  const sums = new Map();
  const faltan = [];
  for (const it of items) {
    const found = idx.get(articuloKey(it.articulo)) || [];
    if (found.length !== 1) {
      faltan.push(found.length ? `${it.articulo} (coincide con varios artículos)` : it.articulo);
      continue;
    }
    const p = found[0];
    const prev = sums.get(p.id) || { product_id: p.id, name: p.name, cantidad: 0, origen: [] };
    prev.cantidad += it.cantidad;
    prev.origen.push(`${it.articulo}: ${it.cantidad}`);
    sums.set(p.id, prev);
  }
  return { lines: [...sums.values()], faltan };
}

// ─────────────────────────────────────────── carga en el stock

function userIdFor(username) {
  if (!username) return null;
  const u = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  return u ? u.id : null;
}

function fechaCorta(f) {
  return f ? `${f.slice(8, 10)}/${f.slice(5, 7)}` : '';
}

// Carga un remito ya leído. Nunca lo suma dos veces.
function importRemito(rem, { archivo = '', fileId = '', origen = 'drive', userId = null } = {}) {
  const existing = db.prepare('SELECT * FROM stock_remitos_local WHERE remito = ?').get(rem.remito);
  if (existing && existing.estado === 'cargado') return { remito: rem.remito, estado: 'ya_cargado' };

  const total = rem.items.reduce((s, i) => s + i.cantidad, 0);

  // Si alguien ya lo cargó a mano (nota con "remito N"), no se vuelve a sumar.
  const manual = db.prepare(`
    SELECT COUNT(*) c FROM stock_movements
    WHERE type = 'ingreso' AND (reference = ? OR notes LIKE ? OR notes LIKE ?)
  `).get(`remito_local:${rem.remito}`, `%remito ${rem.remito}%`, `%Remito ${rem.remito}%`).c;
  if (manual) {
    // Las cerraduras ya se sumaron a mano, pero las llaves de su familia se descuentan igual (una sola vez).
    const { lines: mLines } = matchItems(rem.items);
    withTransaction(() => llaves.descontarPorRemito(rem.remito, mLines, { fecha: rem.fecha, userId }));
    db.prepare(`
      INSERT INTO stock_remitos_local (remito, fecha, estado, detalle, items_json, total, archivo, file_id, origen)
      VALUES (?, ?, 'cargado', 'Ya estaba cargado a mano', ?, ?, ?, ?, 'manual')
      ON CONFLICT(remito) DO UPDATE SET estado='cargado', detalle='Ya estaba cargado a mano', origen='manual',
        updated_at=datetime('now','localtime')
    `).run(rem.remito, rem.fecha, JSON.stringify(rem.items), total, archivo, fileId);
    return { remito: rem.remito, estado: 'ya_cargado_a_mano' };
  }

  const { lines, faltan } = matchItems(rem.items);

  const save = (estado, detalle) => db.prepare(`
    INSERT INTO stock_remitos_local (remito, fecha, estado, detalle, items_json, total, archivo, file_id, origen)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(remito) DO UPDATE SET fecha=excluded.fecha, estado=excluded.estado, detalle=excluded.detalle,
      items_json=excluded.items_json, total=excluded.total, archivo=excluded.archivo, file_id=excluded.file_id,
      origen=excluded.origen, updated_at=datetime('now','localtime')
  `).run(rem.remito, rem.fecha, estado, detalle, JSON.stringify(rem.items), total, archivo, fileId, origen);

  if (faltan.length) {
    // No se carga a medias: el remito entero queda pendiente hasta que todos sus artículos coincidan.
    save('pendiente', `Artículos sin coincidencia en candex.pro: ${faltan.join(', ')}`);
    return { remito: rem.remito, estado: 'pendiente', faltan };
  }

  const nota = `Envío al local ${fechaCorta(rem.fecha)}, remito ${rem.remito}`;
  withTransaction(() => {
    for (const l of lines) {
      const prev = db.prepare('SELECT stock FROM products WHERE id = ?').get(l.product_id).stock;
      db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(l.cantidad, l.product_id);
      db.prepare(`
        INSERT INTO stock_movements (product_id, type, quantity, reference, notes, previous_qty, new_qty, created_by, sucursal_id)
        VALUES (?, 'ingreso', ?, ?, ?, ?, ?, ?, NULL)
      `).run(l.product_id, l.cantidad, `remito_local:${rem.remito}`, nota, prev, prev + l.cantidad, userId);
    }
    const ll = llaves.descontarPorRemito(rem.remito, lines, { fecha: rem.fecha, userId });
    const extra = ll.grupos && ll.grupos.length
      ? ` · llaves: ${ll.grupos.map(g => `-${g.llaves}`).join(', ')}` : '';
    save('cargado', lines.map(l => `${l.name} +${l.cantidad}`).join(', ') + extra);
  });
  return { remito: rem.remito, estado: 'cargado', lines: lines.map(l => ({ articulo: l.name, cantidad: l.cantidad })) };
}

// ─────────────────────────────────────────── Google Drive (solo lectura)

function serviceAccount() {
  let raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  raw = raw.trim();
  if (!raw.startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8');
  return JSON.parse(raw);
}

let tokenCache = null;
async function accessToken(sa) {
  if (tokenCache && tokenCache.exp > Date.now() + 60000) return tokenCache.token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  })}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` })
  });
  if (!res.ok) throw new Error(`Google no aceptó la cuenta de servicio (${res.status})`);
  const j = await res.json();
  tokenCache = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return tokenCache.token;
}

async function driveGet(token, url, asBuffer = false) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Drive respondió ${res.status}`);
  return asBuffer ? Buffer.from(await res.arrayBuffer()) : res.json();
}

async function listChildren(token, folderId, desde) {
  const out = [];
  let pageToken = '';
  const q = `'${folderId}' in parents and trashed = false and (mimeType = '${FOLDER_MIME}' or modifiedTime >= '${desde}T00:00:00')`;
  do {
    const url = 'https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({
      q, fields: 'nextPageToken, files(id, name, mimeType, modifiedTime)', pageSize: '200',
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', ...(pageToken ? { pageToken } : {})
    });
    const j = await driveGet(token, url);
    out.push(...j.files);
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  return out;
}

let lastRun = null;
let running = false;

async function syncFromDrive() {
  if (running) return lastRun;
  running = true;
  const run = { started_at: new Date().toISOString(), archivos: 0, resultados: [], error: null };
  try {
    const sa = serviceAccount();
    const folderId = process.env.REMITOS_FOLDER_ID;
    if (!sa || !folderId) throw new Error('Falta configurar GOOGLE_SERVICE_ACCOUNT_JSON y REMITOS_FOLDER_ID');
    const desde = process.env.REMITOS_DESDE || DESDE_DEFAULT;
    const userId = userIdFor(process.env.REMITOS_USUARIO);
    const token = await accessToken(sa);

    const queue = [folderId];
    const seen = new Set();
    while (queue.length) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      for (const f of await listChildren(token, id, desde)) {
        if (f.mimeType === FOLDER_MIME) { queue.push(f.id); continue; }
        if (f.mimeType !== DOCX_MIME && f.mimeType !== GDOC_MIME) continue;
        if (f.modifiedTime < desde) continue;
        const done = db.prepare('SELECT modified_time FROM stock_remitos_archivos WHERE file_id = ?').get(f.id);
        const pendientes = db.prepare("SELECT COUNT(*) c FROM stock_remitos_local WHERE file_id = ? AND estado = 'pendiente'").get(f.id).c;
        if (done && done.modified_time === f.modifiedTime && !pendientes) continue;

        const buf = f.mimeType === GDOC_MIME
          ? await driveGet(token, `https://www.googleapis.com/drive/v3/files/${f.id}/export?mimeType=${encodeURIComponent(DOCX_MIME)}`, true)
          : await driveGet(token, `https://www.googleapis.com/drive/v3/files/${f.id}?alt=media&supportsAllDrives=true`, true);
        run.archivos++;
        for (const rem of parseRemitoDocx(buf)) {
          if (!rem.fecha || rem.fecha < desde) continue;
          run.resultados.push({ archivo: f.name, ...importRemito(rem, { archivo: f.name, fileId: f.id, userId }) });
        }
        db.prepare(`
          INSERT INTO stock_remitos_archivos (file_id, modified_time, nombre) VALUES (?, ?, ?)
          ON CONFLICT(file_id) DO UPDATE SET modified_time=excluded.modified_time, nombre=excluded.nombre, processed_at=datetime('now','localtime')
        `).run(f.id, f.modifiedTime, f.name);
      }
    }
  } catch (err) {
    run.error = err.message;
    console.error('[remitos-local]', err.message);
  } finally {
    run.finished_at = new Date().toISOString();
    lastRun = run;
    running = false;
  }
  return run;
}

function startScheduler() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON || !process.env.REMITOS_FOLDER_ID) {
    console.log('  Remitos al local → desactivado (falta configurar Drive)');
    return;
  }
  const min = Math.max(5, parseInt(process.env.REMITOS_INTERVALO_MIN, 10) || 30);
  console.log(`  Remitos al local → revisa Drive cada ${min} min`);
  setTimeout(syncFromDrive, 60 * 1000);
  setInterval(syncFromDrive, min * 60 * 1000);
}

function status() {
  return {
    configurado: !!(process.env.GOOGLE_SERVICE_ACCOUNT_JSON && process.env.REMITOS_FOLDER_ID),
    desde: process.env.REMITOS_DESDE || DESDE_DEFAULT,
    ultima_revision: lastRun,
    remitos: db.prepare('SELECT remito, fecha, estado, detalle, total, archivo, origen, updated_at FROM stock_remitos_local ORDER BY fecha DESC, remito DESC LIMIT 100').all()
  };
}

module.exports = { parseRemitoDocx, importRemito, matchItems, syncFromDrive, startScheduler, status };
