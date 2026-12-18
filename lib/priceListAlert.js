'use strict';
// Aviso cuando ciertos usuarios cargan un pedido con una lista de precios
// anterior a la vigente.
//
// Deja una línea en el log del servidor que empieza con [ALERTA-LISTA], para
// que quien revise los logs (por ejemplo, una tarea programada) pueda avisar.
//
// Variables de entorno:
//   ALERTA_LISTA_USUARIOS  usuarios a vigilar, separados por coma (por defecto "marce").
//                          Con "*" se vigila a todos. Vacío ("-") desactiva el aviso.

const { db } = require('../db');

const TAG = '[ALERTA-LISTA]';

function watchedUsers() {
  const raw = process.env.ALERTA_LISTA_USUARIOS;
  const val = (raw === undefined ? 'marce' : raw).trim();
  if (!val || val === '-') return [];
  return val.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function isWatched(username) {
  const list = watchedUsers();
  if (list.includes('*')) return true;
  return !!username && list.includes(String(username).trim().toLowerCase());
}

// Devuelve el texto del aviso si el pedido quedó con una lista que no es la
// vigente y lo cargó un usuario vigilado; si no, null.
function buildAlert({ orderId, userId, priceListId, action }) {
  if (!priceListId) return null; // sin lista propia = usa la vigente
  const user = db.prepare('SELECT username, full_name FROM users WHERE id = ?').get(userId);
  if (!user || !isWatched(user.username)) return null;
  const active = db.prepare('SELECT id, nombre FROM price_lists WHERE active=1 ORDER BY id DESC LIMIT 1').get();
  if (!active || Number(priceListId) === Number(active.id)) return null;
  const list = db.prepare('SELECT nombre FROM price_lists WHERE id = ?').get(Number(priceListId));
  const order = db.prepare(`SELECT printf('%03d', order_sequence) AS num, customer_name FROM orders WHERE id = ?`).get(orderId);
  if (!order) return null;
  const quien = user.full_name ? `${user.username} (${user.full_name})` : user.username;
  const verbo = action === 'edit' ? 'cambió a' : 'cargó con';
  return `${TAG} Pedido #${order.num} · cliente ${order.customer_name} · ${quien} lo ${verbo} la lista "${list ? list.nombre : '¿?'}" · vigente: "${active.nombre}"`;
}

// Nunca hace fallar el guardado del pedido.
function checkAndLog(args) {
  try {
    const msg = buildAlert(args);
    if (msg) console.log(msg);
    return msg;
  } catch (err) {
    console.error(`${TAG} no se pudo revisar el pedido ${args && args.orderId}:`, err.message);
    return null;
  }
}

module.exports = { checkAndLog, buildAlert, isWatched, TAG };
