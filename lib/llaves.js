'use strict';
// Llaves por familia.
//
// Cada cerradura puede decir de qué artículo usa las llaves (products.llave_product_id).
// Por ejemplo, las llaves de la 114 sirven para la 112, 113, 114 y 123: esas cuatro
// apuntan a la 114, y el stock de llaves de toda la familia es la columna "llaves" de la
// 114 en Producción (prod_mp_proceso). Si una cerradura no tiene llave asignada, no se
// controla su llave.
//
// Cada cerradura que entra al local (remito de fábrica) descuenta LLAVES_POR_CERRADURA
// llaves de su familia, una sola vez por remito.

const { db } = require('../db');

const LLAVES_POR_CERRADURA = 2;

db.exec(`
  CREATE TABLE IF NOT EXISTS prod_llaves_remitos (
    remito     TEXT PRIMARY KEY,
    detalle    TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  );
`);
{
  const cols = db.prepare('PRAGMA table_info(products)').all();
  if (!cols.some(c => c.name === 'llave_product_id')) {
    db.exec('ALTER TABLE products ADD COLUMN llave_product_id INTEGER REFERENCES products(id)');
  }
}

function ensureProceso(pid) {
  db.prepare('INSERT INTO prod_mp_proceso (product_id) VALUES (?) ON CONFLICT(product_id) DO NOTHING').run(pid);
}

// Artículo donde se guardan las llaves de este producto (null = no se controla).
function llaveDe(pid) {
  const r = db.prepare('SELECT llave_product_id FROM products WHERE id = ?').get(pid);
  return r && r.llave_product_id ? r.llave_product_id : null;
}

// Para cargas y ajustes de llaves: si el artículo usa llaves de otro, va a ese.
function destinoLlaves(pid) {
  return llaveDe(pid) || pid;
}

// Descuenta las llaves de las cerraduras que entraron con un remito.
// lines: [{ product_id, name, cantidad }]. Debe llamarse dentro de una transacción.
function descontarPorRemito(remito, lines, { fecha = '', userId = null } = {}) {
  if (db.prepare('SELECT 1 FROM prod_llaves_remitos WHERE remito = ?').get(String(remito))) {
    return { estado: 'ya_descontado' };
  }
  const porLlave = new Map();
  const sinFamilia = [];
  for (const l of lines) {
    const k = llaveDe(l.product_id);
    if (!k) { sinFamilia.push(l.name); continue; }
    const g = porLlave.get(k) || { llave_product_id: k, llaves: 0, detalle: [] };
    g.llaves += l.cantidad * LLAVES_POR_CERRADURA;
    g.detalle.push(`${l.name} ×${l.cantidad}`);
    porLlave.set(k, g);
  }
  const fechaTxt = fecha ? ` del ${fecha.slice(8, 10)}/${fecha.slice(5, 7)}` : '';
  for (const g of porLlave.values()) {
    ensureProceso(g.llave_product_id);
    db.prepare(`UPDATE prod_mp_proceso SET llaves = llaves - ?, updated_at = datetime('now','localtime') WHERE product_id = ?`)
      .run(g.llaves, g.llave_product_id);
    db.prepare(`INSERT INTO prod_movimientos (tipo, product_id, pieza, cantidad, notas, created_by) VALUES ('consumo_llaves', ?, 'llaves', ?, ?, ?)`)
      .run(g.llave_product_id, -g.llaves,
        `Remito ${remito}${fechaTxt}: ${g.detalle.join(', ')} (${LLAVES_POR_CERRADURA} llaves por cerradura)`, userId);
  }
  const resumen = [...porLlave.values()].map(g => {
    const n = db.prepare('SELECT name FROM products WHERE id = ?').get(g.llave_product_id)?.name || `#${g.llave_product_id}`;
    return `llaves ${n} -${g.llaves}`;
  });
  if (sinFamilia.length) resumen.push(`sin llave asignada: ${sinFamilia.join(', ')}`);
  db.prepare('INSERT INTO prod_llaves_remitos (remito, detalle) VALUES (?, ?)').run(String(remito), resumen.join('; '));
  return { estado: 'descontado', grupos: [...porLlave.values()], sinFamilia };
}

// Lista de familias: cada artículo llave, sus cerraduras y el stock de llaves.
function familias() {
  const prods = db.prepare(`
    SELECT p.id, p.name, p.llave_product_id, COALESCE(c.llaves, 0) AS llaves
    FROM products p LEFT JOIN prod_mp_proceso c ON c.product_id = p.id
    WHERE p.active = 1 ORDER BY p.name
  `).all();
  const byId = new Map(prods.map(p => [p.id, p]));
  const fams = new Map();
  for (const p of prods) {
    if (!p.llave_product_id) continue;
    const k = byId.get(p.llave_product_id)
      || db.prepare('SELECT p.id, p.name, COALESCE(c.llaves,0) AS llaves FROM products p LEFT JOIN prod_mp_proceso c ON c.product_id = p.id WHERE p.id = ?').get(p.llave_product_id);
    if (!k) continue;
    const f = fams.get(k.id) || { llave_product_id: k.id, llave_name: k.name, llaves: k.llaves, cerraduras: [] };
    f.cerraduras.push({ product_id: p.id, name: p.name });
    fams.set(k.id, f);
  }
  return {
    llaves_por_cerradura: LLAVES_POR_CERRADURA,
    familias: [...fams.values()].sort((a, b) => a.llave_name.localeCompare(b.llave_name)),
    articulos: prods.map(p => ({ product_id: p.id, name: p.name, llave_product_id: p.llave_product_id }))
  };
}

// Guarda qué llave usa cada artículo. asignaciones: [{ product_id, llave_product_id|null }]
function guardarAsignaciones(asignaciones) {
  const map = new Map();
  for (const a of asignaciones || []) {
    const pid = Number(a.product_id);
    if (!pid) continue;
    map.set(pid, a.llave_product_id ? Number(a.llave_product_id) : null);
  }
  // Un artículo llave siempre usa sus propias llaves.
  for (const k of new Set([...map.values()].filter(Boolean))) {
    const own = map.has(k) ? map.get(k) : llaveDe(k);
    if (own && own !== k) {
      const name = id => db.prepare('SELECT name FROM products WHERE id = ?').get(id)?.name || `#${id}`;
      throw Object.assign(new Error(`${name(k)} usa las llaves de ${name(own)}: elegí ${name(own)} como llave de la familia`), { status: 400 });
    }
    map.set(k, k);
  }
  const exists = db.prepare('SELECT 1 FROM products WHERE id = ?');
  const upd = db.prepare('UPDATE products SET llave_product_id = ? WHERE id = ?');
  for (const [pid, k] of map) {
    if (!exists.get(pid) || (k && !exists.get(k))) throw Object.assign(new Error('Artículo inexistente'), { status: 400 });
    upd.run(k, pid);
  }
  // Nadie puede quedar apuntando a un artículo que a su vez usa otra llave.
  const malo = db.prepare(`
    SELECT p.name AS cerr, k.name AS llave FROM products p JOIN products k ON k.id = p.llave_product_id
    WHERE k.llave_product_id IS NOT NULL AND k.llave_product_id != k.id LIMIT 1
  `).get();
  if (malo) throw Object.assign(new Error(`${malo.cerr} usa llaves de ${malo.llave}, pero ${malo.llave} usa llaves de otro artículo`), { status: 400 });
  juntarLlavesEnFamilia();
}

// ── Familias iniciales ─────────────────────────────────────────
// Lista que pasó David el 29/12/2026 (foto "Mod. de Cerrad."; la primera es llaves 111, corregido por él). Se aplica una sola vez,
// solo si todavía no hay ninguna familia armada; después se cambian desde Producción.
const FAMILIAS_INICIALES = [
  { llave: '111', cerraduras: ['100', '101', '111', '118', '108', '128', '109'] },
  { llave: '110', cerraduras: ['110'] },
  { llave: '115', cerraduras: ['115', '116', '121', '127'] },   // 127 incluye 127 Ø
  { llave: '114', cerraduras: ['112', '113', '114', '120', '123'] },
  { llave: '117', cerraduras: ['117', '122'] },                 // 117 incluye 117 Ø
  { llave: '119', cerraduras: ['119'] },                        // todos los modelos de 119
  { llave: '124', cerraduras: ['124', '125'] },
  { llave: '126', cerraduras: ['126', 'DUE'] },
];

// Código de modelo de un artículo: el primer número de 3 o 4 cifras, o DUE.
function codigoModelo(name) {
  const n = String(name || '').toUpperCase();
  if (/PASADOR/.test(n)) return null;   // "Pasadores 100 mm" no es una cerradura
  if (/\bDUE\b/.test(n)) return 'DUE';
  const m = n.match(/\b(\d{3,4})\b/);
  return m ? m[1] : null;
}

function aplicarFamiliasIniciales() {
  db.exec(`CREATE TABLE IF NOT EXISTS prod_llaves_seed (id INTEGER PRIMARY KEY CHECK (id = 1), detalle TEXT, created_at TEXT DEFAULT (datetime('now','localtime')))`);
  if (db.prepare('SELECT 1 FROM prod_llaves_seed WHERE id = 1').get()) return null;
  if (db.prepare('SELECT 1 FROM products WHERE llave_product_id IS NOT NULL LIMIT 1').get()) {
    db.prepare('INSERT INTO prod_llaves_seed (id, detalle) VALUES (1, ?)').run('Ya había familias armadas; no se tocaron');
    return null;
  }
  const prods = db.prepare('SELECT id, name FROM products WHERE active = 1 ORDER BY length(name), name').all()
    .map(p => ({ ...p, cod: codigoModelo(p.name) }));
  const asign = [];
  const faltan = [];
  const usados = new Set();
  for (const f of FAMILIAS_INICIALES) {
    const miembros = prods.filter(p => f.cerraduras.includes(p.cod));
    // La llave es el artículo de ese número con el nombre más corto (ej. "117" antes que "117 Ø").
    const exacto = p => String(p.name).toUpperCase().replace(/^CERRADURA\s+/, '').trim() === f.llave;
    const llave = prods.find(p => p.cod === f.llave && exacto(p)) || prods.find(p => p.cod === f.llave) || miembros[0];
    for (const c of f.cerraduras) if (!prods.some(p => p.cod === c)) faltan.push(c);
    if (!llave) continue;
    for (const m of miembros) { asign.push({ product_id: m.id, llave_product_id: llave.id }); usados.add(m.id); }
  }
  const sinFamilia = prods.filter(p => !usados.has(p.id)).map(p => p.name);
  const detalle = `Familias cargadas: ${asign.length} artículos. Sin familia: ${sinFamilia.join(', ') || 'ninguno'}. De la lista y no están en la app: ${faltan.join(', ') || 'ninguno'}.`;
  const { withTransaction } = require('../db');
  withTransaction(() => {
    guardarAsignaciones(asign);
    db.prepare('INSERT INTO prod_llaves_seed (id, detalle) VALUES (1, ?)').run(detalle);
  });
  console.log(`Llaves por familia → ${detalle}`);
  return detalle;
}

// Junta en el artículo llave las llaves que quedaron cargadas en otras cerraduras de la familia
// (antes cada cerradura tenía su propia columna). Deja un movimiento en cada una. Es idempotente.
function juntarLlavesEnFamilia() {
  const sueltas = db.prepare(`
    SELECT p.id, p.name, p.llave_product_id AS k, kp.name AS kname, c.llaves
    FROM products p
    JOIN prod_mp_proceso c ON c.product_id = p.id
    JOIN products kp ON kp.id = p.llave_product_id
    WHERE p.llave_product_id IS NOT NULL AND p.llave_product_id != p.id AND c.llaves != 0
  `).all();
  const ins = db.prepare(`INSERT INTO prod_movimientos (tipo, product_id, pieza, cantidad, etapa, notas, created_by) VALUES ('ajuste_manual', ?, 'llaves', ?, 'proceso', ?, NULL)`);
  for (const r of sueltas) {
    ensureProceso(r.k);
    db.prepare(`UPDATE prod_mp_proceso SET llaves = 0, updated_at = datetime('now','localtime') WHERE product_id = ?`).run(r.id);
    db.prepare(`UPDATE prod_mp_proceso SET llaves = llaves + ?, updated_at = datetime('now','localtime') WHERE product_id = ?`).run(r.llaves, r.k);
    ins.run(r.id, -r.llaves, `Pasan a la familia de llaves ${r.kname}`);
    ins.run(r.k, r.llaves, `Llaves que estaban en ${r.name} (misma familia)`);
  }
  return sueltas;
}

try {
  aplicarFamiliasIniciales();
  const { withTransaction } = require('../db');
  const movidas = withTransaction(() => juntarLlavesEnFamilia());
  if (movidas.length) console.log(`Llaves por familia → juntadas: ${movidas.map(m => `${m.name} ${m.llaves} → ${m.kname}`).join(', ')}`);
}
catch (err) { console.error('Llaves por familia: no se pudieron cargar las familias iniciales:', err.message); }

module.exports = { LLAVES_POR_CERRADURA, llaveDe, destinoLlaves, descontarPorRemito, familias, guardarAsignaciones };
