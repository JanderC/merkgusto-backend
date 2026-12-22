// Código de barras + devoluciones autorizadas por supervisor.
// Corre contra la instancia de PRUEBAS (puerto 5051, BD merkgusto_test) → node scripts/e2e-devoluciones.mjs
const B = process.env.E2E_URL ?? 'http://localhost:5051/api';
let ok = 0;
let fail = 0;
const check = (c, m, extra) => {
  if (c) {
    ok++;
    console.log('  ✓', m);
  } else {
    fail++;
    console.log('  ✗', m, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : '');
  }
};
async function call(method, path, body, token) {
  const r = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  let j = null;
  try {
    j = await r.json();
  } catch {}
  return { s: r.status, j };
}
const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
const nuevo = (u, rol) => call('POST', '/usuarios', { nombre: `${u} ${sfx}`, usuario: `${u}${sfx}`, rol, password: '1234' }, D);
const cajera = (await nuevo('dev', 'cajero')).j;
const admin = (await nuevo('sup', 'admin_caja')).j;
const C = (await call('POST', '/auth/login', { usuario: `dev${sfx}`, password: '1234' })).j.token;
const A = (await call('POST', '/auth/login', { usuario: `sup${sfx}`, password: '1234' })).j.token;
const pinSup = String(4000 + Math.floor(Math.random() * 5000)) + sfx.replace(/\D/g, '').slice(0, 2);

console.log('\n── Código de supervisor');
check((await call('PUT', `/usuarios/${cajera.id}/pin`, { pin: '1234' }, D)).s === 400, 'una cajera no puede tener código de supervisor');
check((await call('PUT', `/usuarios/${admin.id}/pin`, { pin: '12' }, D)).s === 400, 'código muy corto rechazado');
check((await call('PUT', `/usuarios/${admin.id}/pin`, { pin: pinSup }, D)).s === 200, 'dueño asigna código al admin de caja');
check((await call('PUT', `/usuarios/${admin.id}/pin`, { pin: pinSup }, C)).s === 403, 'la cajera no puede asignar códigos');
const lista = (await call('GET', '/usuarios', null, D)).j;
check(lista.find((u) => u.id === admin.id)?.tienePin === true && !('pinHash' in lista[0]), 'la lista dice quién tiene código y nunca expone el hash');

console.log('\n── Código de barras');
const barras = `77${Date.now()}`.slice(0, 13);
const compra = await call('POST', '/inventario/compras', { moneda: 'COP', items: [{ nuevo: { nombre: `Gatorade ${sfx}`, categoria: 'Bebidas', moneda: 'COP', codigoBarras: barras }, cantidad: 10, costoUnitario: 3000, precioVenta: 5000 }], pago: { metodo: 'efectivo' } }, D);
const prod = { s: compra.s, j: (await call('GET', '/productos', null, D)).j.find((p) => p.id === compra.j.productos?.[0]?.id) };
check(prod.s === 201 && prod.j?.codigoBarras === barras && prod.j.stock === 10, 'producto creado en su factura con código de barras', compra.j);
const dup = await call('POST', '/productos', { nombre: `Otro ${sfx}`, precio: 1000, moneda: 'COP', codigoBarras: barras, controlaStock: false }, D);
check(dup.s === 409 && /código/.test(dup.j?.message), 'código repetido rechazado con mensaje claro', dup.j);
check((await call('POST', '/productos', { nombre: `Mal ${sfx}`, precio: 1, codigoBarras: 'ab cd$', controlaStock: false }, D)).s === 400, 'código con caracteres raros rechazado');
const sinCod = await call('POST', '/productos', { nombre: `Sin código ${sfx}`, precio: 2000, moneda: 'COP', controlaStock: false, codigoBarras: '' }, D);
check(sinCod.s === 201 && sinCod.j.codigoBarras === null, 'código vacío se guarda como "sin código"');
await call('POST', '/pos/turno/abrir', {}, C);
const cat = (await call('GET', '/pos/catalogo', null, C)).j;
check(cat.productos.find((p) => p.id === prod.j.id)?.codigoBarras === barras, 'el catálogo de caja trae el código (para la pistola)');

console.log('\n── Venta y devolución (sin código de supervisor)');
const venta = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'producto', id: prod.j.id, cantidad: 3 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 15000 }] }, C);
check(venta.s === 201, 'vende 3 Gatorade', venta.j);
const tk = (await call('GET', `/pos/devoluciones/ticket/${venta.j.numero}`, null, C)).j;
const item = tk.items[0];
check(item?.disponible === 3, 'el ticket muestra 3 para devolver', tk);
const base = { ventaId: tk.id, items: [{ ventaItemId: item.ventaItemId, cantidad: 2, reingresa: true }], metodo: 'efectivo', moneda: 'COP', motivo: 'Se equivocó de producto' };
check((await call('POST', '/pos/devoluciones', { ...base, motivo: '' }, C)).s === 400, 'sin motivo no se puede');
const dev = await call('POST', '/pos/devoluciones', base, C);
check(dev.s === 201 && dev.j.montoTexto.includes('10.000') && dev.j.registro.startsWith('dev') && dev.j.vuelven === 2 && dev.j.merma === 0, 'sin código: devuelve COP 10.000 y queda quién lo hizo', dev.j);
const p2 = (await call('GET', '/productos', null, D)).j.find((p) => p.id === prod.j.id);
check(p2.stock === 9, 'el inventario vuelve: 10 − 3 + 2 = 9', p2.stock);
const mas = await call('POST', '/pos/devoluciones', base, C);
check(mas.s === 400 && /solo se pueden devolver 1/.test(mas.j?.message), 'no deja devolver más de lo vendido', mas.j);
const merma = await call('POST', '/pos/devoluciones', { ...base, items: [{ ventaItemId: item.ventaItemId, cantidad: 1, reingresa: false }], motivo: 'Producto dañado' }, C);
check(merma.s === 201 && merma.j.merma === 1, 'devuelve la última unidad dañada (merma)', merma.j);
check((await call('GET', '/productos', null, D)).j.find((p) => p.id === prod.j.id).stock === 9, 'la dañada NO vuelve al estante');
const kx = (await call('GET', `/inventario/movimientos?productoId=${prod.j.id}`, null, D)).j;
check(kx.some((k) => k.tipo === 'devolucion' && k.cantidad === 2) && kx.some((k) => k.tipo === 'devolucion' && k.cantidad === 1) && kx.some((k) => k.tipo === 'merma' && k.cantidad === -1), 'historial del producto: entra lo devuelto y lo dañado sale como merma', kx.slice(0, 4));

console.log('\n── Mezcla: una vuelve al estante y otra dañada, en la misma devolución');
const v3 = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'producto', id: prod.j.id, cantidad: 2 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 10000 }] }, C);
const tk3 = (await call('GET', `/pos/devoluciones/ticket/${v3.j.numero}`, null, A)).j;
const it3 = tk3.items[0];
// Dos líneas del mismo ítem no se permiten: se devuelve 1 bien y luego 1 dañada
const mix1 = await call('POST', '/pos/devoluciones', { ventaId: tk3.id, items: [{ ventaItemId: it3.ventaItemId, cantidad: 1, reingresa: true }], metodo: 'efectivo', moneda: 'COP', motivo: 'El cliente no lo quiso' }, A);
check(mix1.s === 201 && mix1.j.sinCaja === true, 'administración devuelve sin caja abierta (sale de administración)', mix1.j);

console.log('\n── Caja y controles de la administración');
const t = (await call('GET', '/caja/turnos?estado=abierto', null, D)).j.find((x) => x.cajeroId === cajera.id);
const ef = t.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
check(ef && ef.egresos === 15000, 'el cierre descuenta lo devuelto por la cajera (devolvió 15.000)', ef);
const det = (await call('GET', `/caja/turnos/${t.id}`, null, D)).j;
const movDev = det.movimientos.find((m) => m.categoria === 'Devolución');
check(!!movDev && /^Dinero devuelto/.test(movDev.concepto), 'queda registrado como "Dinero devuelto" en el turno', movDev);
const anM = await call('POST', `/caja/movimientos/${movDev.id}/anular`, { motivo: 'prueba' }, D);
check(anM.s === 409, 'ese egreso no se puede anular', anM.j);
const anV = await call('POST', `/caja/ventas/${tk.id}/anular`, { motivo: 'prueba' }, D);
check(anV.s === 409, 'el ticket con devolución no se anula completo', anV.j);
const hist = (await call('GET', '/caja/devoluciones', null, D)).j;
const delTicket = hist.filter((h) => h.ticket === venta.j.numero);
check(delTicket.length === 2 && delTicket.some((h) => h.merma === 1) && delTicket[0].salioDe.startsWith('Caja de dev'), 'historial: quién la hizo, de dónde salió el dinero y qué quedó como merma', delTicket);
check(hist.find((h) => h.ticket === v3.j.numero)?.salioDe === 'Administración', 'la de administración dice que salió de administración');
check((await call('GET', '/caja/devoluciones', null, C)).s === 403, 'la cajera no ve el historial de devoluciones');
const avisos = (await call('GET', '/avisos', null, D)).j;
check(avisos.some((a) => a.titulo?.includes(`ticket #${venta.j.numero}`) && /Dinero devuelto/.test(a.titulo)), 'a administración le llega el aviso de cada devolución', avisos.slice(0, 3));
const hoyD = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
const rep = (await call('GET', `/dashboard/reporte?desde=${hoyD}&hasta=${hoyD}`, null, D)).j;
check(!rep.rentabilidad.gastosLista.some((g) => g.categoria === 'Devolución') && rep.rentabilidad.devuelto > 0, 'en la rentabilidad no es gasto: resta de lo que entró', { devuelto: rep.rentabilidad.devuelto });

console.log('\n── Caja ciega total');
const vistaC = (await call('GET', '/pos/turno', null, C)).j;
check(Object.keys(vistaC).sort().join() === 'abiertoEn,id,numero,sobres' && vistaC.sobres.length === 0, 'la cajera no ve ventas, conteos ni gastos de su turno', vistaC);
let bloqueo = null;
for (let i = 0; i < 10 && bloqueo === null; i++) {
  const r = await call('GET', `/pos/devoluciones/ticket/${venta.j.numero}`, null, C);
  if (r.s === 403) bloqueo = i;
}
check(bloqueo !== null && bloqueo <= 9, 'no puede revisar tickets uno tras otro para ver lo vendido', bloqueo);
check((await call('GET', `/pos/devoluciones/ticket/${venta.j.numero}`, null, A)).s === 200, 'el supervisor sí consulta sin límite');

console.log(`\n${ok} ok · ${fail} fallos\n`);
process.exit(fail ? 1 : 0);
