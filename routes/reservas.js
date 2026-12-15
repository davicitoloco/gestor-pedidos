'use strict';
// Reservas de stock por pedido (ver lib/reservas.js).
const express = require('express');
const router  = express.Router();
const { withTransaction } = require('../db');
const R = require('../lib/reservas');

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'No autenticado' });
  next();
}
// Preparan pedidos: administración y depósito.
function requirePrepara(req, res, next) {
  if (!['admin', 'subadmin', 'deposito'].includes(req.session.role)) return res.status(403).json({ error: 'Acceso denegado' });
  next();
}
router.use(requireAuth, requirePrepara);

function fail(res, err) {
  res.status(err.status || 500).json({ error: err.message });
}

// GET /api/reservas/pedido/:orderId — ítems del pedido con pendiente, reservado y disponible
router.get('/pedido/:orderId', (req, res) => {
  try {
    const data = R.reservasDePedido(Number(req.params.orderId));
    if (!data) return res.status(404).json({ error: 'Pedido no encontrado' });
    res.json(data);
  } catch (err) { fail(res, err); }
});

// PUT /api/reservas/pedido/:orderId — { items: [{ order_item_id, reservado }] }
router.put('/pedido/:orderId', (req, res) => {
  try {
    const orderId = Number(req.params.orderId);
    withTransaction(() => R.reservar(orderId, req.body.items || [], req.session.userId));
    res.json(R.reservasDePedido(orderId));
  } catch (err) { fail(res, err); }
});

// GET /api/reservas/producto/:productId — pedidos que tienen reservado ese artículo
router.get('/producto/:productId', (req, res) => {
  try {
    const pid = Number(req.params.productId);
    res.json({ ...R.totales(pid), reservas: R.reservasDeProducto(pid) });
  } catch (err) { fail(res, err); }
});

// POST /api/reservas/pasar — { from_order_item_id, to_order_item_id, quantity, notes }
router.post('/pasar', (req, res) => {
  try {
    const { from_order_item_id, to_order_item_id, quantity, notes } = req.body;
    const r = withTransaction(() => R.pasar(from_order_item_id, to_order_item_id, quantity, req.session.userId, (notes || '').trim()));
    res.json(r);
  } catch (err) { fail(res, err); }
});

// GET /api/reservas/movimientos?product_id=&order_id= — historial de reservas
router.get('/movimientos', (req, res) => {
  try { res.json(R.movimientos(req.query)); }
  catch (err) { fail(res, err); }
});

module.exports = router;
