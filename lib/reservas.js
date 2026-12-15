'use strict';
// Reservas de stock por pedido.
//
// El stock de un artículo (products.stock) es lo que hay físicamente en el
// depósito. Cuando el depósito prepara un pedido, esa mercadería queda
// RESERVADA para el ítem del pedido (tabla stock_reservas), sin mover el stock.
//   - en depósito  = products.stock
//   - reservado    = suma de stock_reservas del artículo
//   - disponible   = en depósito − reservado  (lo que se puede prometer)
// Pasar mercadería preparada de un pedido a otro solo mueve la reserva.
// El stock baja recién al registrar la entrega (como siempre), y la entrega
// consume la reserva de ese ítem. Si una entrega o un ajuste deja menos
// mercadería que la reservada, se liberan reservas de otros pedidos (las más
// nuevas primero) y queda anotado en el historial de reservas.
//
// Todas las funciones que escriben asumen que se llaman DENTRO de una
// transacción (withTransaction no es anidable).

const { db } = require('../db');

db.exec(`
  CREATE TABLE IF NOT EXISTS stock_reservas (
    order_item_id INTEGER PRIMARY KEY REFERENCES order_items(id) ON DELETE CASCADE,
    order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id    INTEGER NOT NULL REFERENCES products(id),
    quantity      REAL NOT NULL DEFAULT 0,
    updated_by    INTEGER REFERENCES users(id),
    created_at    TEXT DEFAULT (datetime('now', 'localtime')),
    updated_at    TEXT DEFAULT (datetime('now', 'localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_stock_reservas_product ON stock_reservas(product_id);
  CREATE INDEX IF NOT EXISTS idx_stock_reservas_order   ON stock_reservas(order_id);
  CREATE TABLE IF NOT EXISTS stock_reserva_movs (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id         INTEGER NOT NULL,
    order_id           INTEGER,
    order_number       TEXT,
    tipo               TEXT NOT NULL,   -- reserva | libera | pasa | recibe | entrega | tomada
    quantity           REAL NOT NULL,
    other_order_number TEXT,
    notes              TEXT DEFAULT '',
    created_by         INTEGER,
    created_at         TEXT DEFAULT (datetime('now', 'localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_stock_reserva_movs_product ON stock_reserva_movs(product_id);
`);

const EPS = 0.0001;
const CLOSED_STATUSES = ['Cancelado', 'Entregado y cerrado'];

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function orderNumber(orderId) {
  const o = db.prepare('SELECT order_sequence FROM orders WHERE id = ?').get(orderId);
  return o ? String(o.order_sequence).padStart(3, '0') : String(orderId);
}

function productIdOf(item) {
  if (item.product_id) return item.product_id;
  const prod = db.prepare('SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))').get(item.product_name);
  return prod ? prod.id : null;
}

// Ítem con lo pedido, entregado, cancelado, pendiente y reservado.
function itemInfo(orderItemId) {
  const it = db.prepare(`
    SELECT oi.id, oi.order_id, oi.product_id, oi.product_name, oi.quantity,
      COALESCE((SELECT SUM(di.quantity_delivered) FROM delivery_items di WHERE di.order_item_id = oi.id), 0) AS delivered,
      COALESCE((SELECT SUM(ci.quantity_cancelled) FROM order_cancellation_items ci WHERE ci.order_item_id = oi.id), 0) AS cancelled,
      COALESCE((SELECT r.quantity FROM stock_reservas r WHERE r.order_item_id = oi.id), 0) AS reservado
    FROM order_items oi WHERE oi.id = ?
  `).get(orderItemId);
  if (!it) return null;
  it.product_id = productIdOf(it);
  it.pendiente = Math.max(0, it.quantity - it.delivered - it.cancelled);
  return it;
}

function totales(productId) {
  const p = db.prepare('SELECT id, name, stock FROM products WHERE id = ?').get(productId);
  const r = db.prepare('SELECT COALESCE(SUM(quantity), 0) AS t FROM stock_reservas WHERE product_id = ?').get(productId);
  const en_deposito = p ? p.stock : 0;
  const reservado   = r.t;
  return { product_id: productId, name: p ? p.name : '', en_deposito, reservado, disponible: en_deposito - reservado };
}

function log({ product_id, order_id, tipo, quantity, other_order_number = null, notes = '', userId = null }) {
  db.prepare(`
    INSERT INTO stock_reserva_movs (product_id, order_id, order_number, tipo, quantity, other_order_number, notes, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(product_id, order_id, order_id ? orderNumber(order_id) : null, tipo, quantity, other_order_number, notes, userId);
}

function setQty(item, qty, userId) {
  if (qty <= EPS) {
    db.prepare('DELETE FROM stock_reservas WHERE order_item_id = ?').run(item.id);
    return;
  }
  db.prepare(`
    INSERT INTO stock_reservas (order_item_id, order_id, product_id, quantity, updated_by)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(order_item_id) DO UPDATE SET
      quantity = excluded.quantity, product_id = excluded.product_id,
      updated_by = excluded.updated_by, updated_at = datetime('now', 'localtime')
  `).run(item.id, item.order_id, item.product_id, qty, userId);
}

// ── Lecturas ───────────────────────────────────────────────────────────────

function reservasDePedido(orderId) {
  const order = db.prepare('SELECT id, order_sequence, customer_name, status FROM orders WHERE id = ?').get(orderId);
  if (!order) return null;
  const ids = db.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(orderId);
  const items = ids.map(r => {
    const it = itemInfo(r.id);
    const t  = it.product_id ? totales(it.product_id) : { en_deposito: null, reservado: null, disponible: null };
    return {
      order_item_id: it.id, product_id: it.product_id, product_name: it.product_name,
      quantity: it.quantity, delivered: it.delivered, cancelled: it.cancelled,
      pendiente: it.pendiente, reservado: it.reservado, falta: Math.max(0, it.pendiente - it.reservado),
      en_deposito: t.en_deposito, reservado_total: t.reservado, disponible: t.disponible,
    };
  });
  return {
    order_id: order.id, order_number: String(order.order_sequence).padStart(3, '0'),
    customer_name: order.customer_name, status: order.status,
    editable: !CLOSED_STATUSES.includes(order.status), items,
  };
}

function reservasDeProducto(productId) {
  return db.prepare(`
    SELECT r.order_item_id, r.order_id, r.quantity AS reservado, r.updated_at,
      printf('%03d', o.order_sequence) AS order_number, o.customer_name, o.status, o.delivery_date
    FROM stock_reservas r JOIN orders o ON o.id = r.order_id
    WHERE r.product_id = ?
    ORDER BY o.delivery_date IS NULL, o.delivery_date, o.order_sequence
  `).all(productId);
}

function reservadoPorProducto() {
  const map = {};
  for (const r of db.prepare('SELECT product_id, SUM(quantity) AS t FROM stock_reservas GROUP BY product_id').all()) map[r.product_id] = r.t;
  return map;
}

function movimientos({ product_id, order_id, limit = 200 } = {}) {
  let where = '1=1';
  const params = [];
  if (product_id) { where += ' AND m.product_id = ?'; params.push(Number(product_id)); }
  if (order_id)   { where += ' AND m.order_id = ?';   params.push(Number(order_id)); }
  return db.prepare(`
    SELECT m.*, p.name AS product_name, COALESCE(u.full_name, u.username) AS user_name
    FROM stock_reserva_movs m
    LEFT JOIN products p ON p.id = m.product_id
    LEFT JOIN users u ON u.id = m.created_by
    WHERE ${where}
    ORDER BY m.id DESC LIMIT ?
  `).all(...params, Number(limit) || 200);
}

// ── Escrituras (dentro de una transacción) ─────────────────────────────────

// Fija cuánto queda reservado para cada ítem del pedido (preparar / despreparar).
function reservar(orderId, items, userId) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order) throw httpError(404, 'Pedido no encontrado');
  if (CLOSED_STATUSES.includes(order.status))
    throw httpError(400, `El pedido está "${order.status}", no se puede reservar mercadería`);

  for (const req of items || []) {
    const target = parseFloat(req.reservado);
    if (isNaN(target) || target < 0) throw httpError(400, 'Cantidad a reservar inválida');
    const it = itemInfo(Number(req.order_item_id));
    if (!it || it.order_id !== order.id) throw httpError(400, 'Ítem que no pertenece al pedido');
    if (Math.abs(target - it.reservado) < EPS) continue;
    if (!it.product_id) throw httpError(400, `"${it.product_name}" no está en el catálogo, no se puede reservar`);
    if (target > it.pendiente + EPS)
      throw httpError(400, `${it.product_name}: no se puede reservar más de lo que falta entregar (${it.pendiente})`);

    const delta = target - it.reservado;
    if (delta > 0) {
      const t = totales(it.product_id);
      if (delta > t.disponible + EPS) {
        throw httpError(400,
          `${it.product_name}: hay ${Math.max(0, t.disponible)} disponible${t.reservado > 0 ? ` (en depósito ${t.en_deposito}, reservado ${t.reservado})` : ''}. ` +
          (t.reservado > 0 ? 'Si la mercadería está preparada para otro pedido, usá "Traer de otro pedido".' : 'Cargá el ingreso o ajustá el stock primero.'));
      }
      setQty(it, target, userId);
      log({ product_id: it.product_id, order_id: order.id, tipo: 'reserva', quantity: delta, userId });
    } else {
      setQty(it, target, userId);
      log({ product_id: it.product_id, order_id: order.id, tipo: 'libera', quantity: -delta, userId });
    }
  }
}

// Pasa mercadería reservada de un ítem de otro pedido a un ítem de este pedido.
function pasar(fromItemId, toItemId, qty, userId, notes = '') {
  qty = parseFloat(qty);
  if (!qty || qty <= 0) throw httpError(400, 'La cantidad debe ser mayor a 0');
  const from = itemInfo(Number(fromItemId));
  const to   = itemInfo(Number(toItemId));
  if (!from || !to) throw httpError(404, 'Ítem no encontrado');
  if (from.order_id === to.order_id) throw httpError(400, 'Los dos ítems son del mismo pedido');
  if (!from.product_id || from.product_id !== to.product_id) throw httpError(400, 'Los dos ítems tienen que ser del mismo artículo');
  const toOrder = db.prepare('SELECT status FROM orders WHERE id = ?').get(to.order_id);
  if (CLOSED_STATUSES.includes(toOrder.status)) throw httpError(400, `El pedido destino está "${toOrder.status}"`);
  if (qty > from.reservado + EPS)
    throw httpError(400, `El pedido #${orderNumber(from.order_id)} tiene solo ${from.reservado} reservado`);
  if (to.reservado + qty > to.pendiente + EPS)
    throw httpError(400, `Al pedido #${orderNumber(to.order_id)} le faltan solo ${Math.max(0, to.pendiente - to.reservado)} por reservar`);

  setQty(from, from.reservado - qty, userId);
  setQty(to, to.reservado + qty, userId);
  const nFrom = orderNumber(from.order_id), nTo = orderNumber(to.order_id);
  log({ product_id: from.product_id, order_id: from.order_id, tipo: 'pasa',   quantity: qty, other_order_number: nTo,   notes, userId });
  log({ product_id: to.product_id,   order_id: to.order_id,   tipo: 'recibe', quantity: qty, other_order_number: nFrom, notes, userId });
  return { from_order_number: nFrom, to_order_number: nTo, quantity: qty };
}

// Si el stock en depósito quedó por debajo de lo reservado, libera reservas
// (las más nuevas primero). Devuelve lo liberado para avisar.
function ajustarProducto(productId, userId, motivo = '', exceptOrderId = null) {
  if (!productId) return [];
  const t = totales(productId);
  let exceso = t.reservado - Math.max(0, t.en_deposito);
  if (exceso <= EPS) return [];
  const rows = db.prepare(`
    SELECT r.order_item_id, r.order_id, r.quantity FROM stock_reservas r
    WHERE r.product_id = ?
    ORDER BY (r.order_id = ?) ASC, r.updated_at DESC, r.order_item_id DESC
  `).all(productId, exceptOrderId || 0);
  const liberado = [];
  for (const r of rows) {
    if (exceso <= EPS) break;
    const q = Math.min(r.quantity, exceso);
    const it = itemInfo(r.order_item_id);
    setQty(it, r.quantity - q, userId);
    log({ product_id: productId, order_id: r.order_id, tipo: 'tomada', quantity: q, notes: motivo, userId });
    liberado.push({ order_id: r.order_id, order_number: orderNumber(r.order_id), product_name: t.name, quantity: q });
    exceso -= q;
  }
  return liberado;
}

// Entrega: consume la reserva del propio ítem y, si hace falta, toma reservas
// de otros pedidos. Se llama DESPUÉS de descontar el stock.
function alEntregar(orderItemId, qty, userId, orderNum) {
  const it = itemInfo(orderItemId);
  if (!it || !it.product_id) return [];
  // itemInfo ya cuenta esta entrega en "delivered": la reserva no puede superar lo pendiente.
  const usado = Math.min(it.reservado, qty);
  if (usado > EPS) {
    setQty(it, it.reservado - usado, userId);
    log({ product_id: it.product_id, order_id: it.order_id, tipo: 'entrega', quantity: usado, userId });
  }
  const it2 = itemInfo(orderItemId);
  if (it2.reservado > it2.pendiente + EPS) {
    const sobra = it2.reservado - it2.pendiente;
    setQty(it2, it2.pendiente, userId);
    log({ product_id: it2.product_id, order_id: it2.order_id, tipo: 'libera', quantity: sobra, userId });
  }
  return ajustarProducto(it.product_id, userId, `Usada en la entrega del pedido #${orderNum}`, it.order_id)
    .filter(l => l.order_id !== it.order_id);
}

// Deja las reservas del pedido dentro de lo pendiente; si el pedido se canceló
// o se cerró, libera todo.
function ajustarPedido(orderId, userId, motivo = '') {
  const order = db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
  const rows = db.prepare('SELECT order_item_id FROM stock_reservas WHERE order_id = ?').all(orderId);
  for (const r of rows) {
    const it = itemInfo(r.order_item_id);
    const max = !order || CLOSED_STATUSES.includes(order.status) ? 0 : it.pendiente;
    if (it.reservado > max + EPS) {
      setQty(it, max, userId);
      log({ product_id: it.product_id, order_id: orderId, tipo: 'libera', quantity: it.reservado - max, notes: motivo, userId });
    }
  }
}

// Antes de reemplazar los ítems de un pedido (edición), guarda lo reservado
// por artículo; después lo vuelve a asignar a los ítems nuevos del mismo artículo.
function snapshotPedido(orderId) {
  const snap = {};
  for (const r of db.prepare('SELECT product_id, SUM(quantity) AS q FROM stock_reservas WHERE order_id = ? GROUP BY product_id').all(orderId))
    snap[r.product_id] = r.q;
  return snap;
}

function restaurarPedido(orderId, snap, userId) {
  const items = db.prepare('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(orderId).map(r => itemInfo(r.id));
  for (const pid of Object.keys(snap)) {
    let resto = snap[pid];
    for (const it of items) {
      if (resto <= EPS) break;
      if (String(it.product_id) !== String(pid)) continue;
      const q = Math.min(resto, Math.max(0, it.pendiente - it.reservado));
      if (q > EPS) { setQty(it, it.reservado + q, userId); it.reservado += q; resto -= q; }
    }
    if (resto > EPS) log({ product_id: Number(pid), order_id: orderId, tipo: 'libera', quantity: resto, notes: 'Se modificó el pedido', userId });
  }
}

function liberarPedidoCompleto(orderId, userId, motivo) {
  for (const r of db.prepare('SELECT product_id, quantity FROM stock_reservas WHERE order_id = ?').all(orderId))
    log({ product_id: r.product_id, order_id: orderId, tipo: 'libera', quantity: r.quantity, notes: motivo, userId });
  db.prepare('DELETE FROM stock_reservas WHERE order_id = ?').run(orderId);
}

module.exports = {
  CLOSED_STATUSES, httpError,
  reservasDePedido, reservasDeProducto, reservadoPorProducto, movimientos, totales,
  reservar, pasar, ajustarProducto, alEntregar, ajustarPedido,
  snapshotPedido, restaurarPedido, liberarPedidoCompleto,
};
