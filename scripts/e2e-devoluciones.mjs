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

const dev = (body, tok = C) => call('POST', '/pos/devoluciones', { metodo: 'efectivo', moneda: 'COP', motivo: 'Se equivocó de producto', ...body }, tok);

console.log('\n── Productos: se escanean, sin ticket (caja ciega)');
const venta = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'producto', id: prod.j.id, cantidad: 3 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 15000 }] }, C);
check(venta.s === 201, 'vende 3 Gatorade', venta.j);
check((await call('GET', `/pos/devoluciones/ticket/${venta.j.numero}`, null, C)).s === 404, 'ya no existe buscar por ticket');
const cot = await call('POST', '/pos/devoluciones/cotizar', { items: [{ productoId: prod.j.id, cantidad: 2 }], moneda: 'COP' }, C);
check(cot.s === 200 && cot.j.montoTexto.includes('10.000') && !JSON.stringify(cot.j).includes(String(venta.j.numero)), 'cotiza COP 10.000 sin mostrar el ticket', cot.j);
check((await dev({ tipo: 'productos', items: [{ productoId: prod.j.id, cantidad: 2 }], motivo: '' })).s === 400, 'sin motivo no se puede');
const d1 = await dev({ tipo: 'productos', items: [{ productoId: prod.j.id, cantidad: 2, reingresa: true }] });
check(d1.s === 201 && d1.j.montoTexto.includes('10.000') && d1.j.registro.startsWith('dev') && d1.j.vuelven === 2 && !('ticket' in d1.j), 'devuelve COP 10.000 y queda quién lo hizo (sin ticket a la vista)', d1.j);
check((await call('GET', '/productos', null, D)).j.find((p) => p.id === prod.j.id).stock === 9, 'el inventario vuelve: 10 − 3 + 2 = 9');
const mas = await dev({ tipo: 'productos', items: [{ productoId: prod.j.id, cantidad: 2 }] });
check(mas.s === 400 && /solo se pueden devolver 1/.test(mas.j?.message), 'no deja devolver más de lo vendido', mas.j);
const d2 = await dev({ tipo: 'productos', items: [{ productoId: prod.j.id, cantidad: 1, reingresa: false }], motivo: 'Producto dañado' });
check(d2.s === 201 && d2.j.merma === 1, 'la última, dañada, va a merma', d2.j);
check((await call('GET', '/productos', null, D)).j.find((p) => p.id === prod.j.id).stock === 9, 'la dañada NO vuelve al estante');
const kx = (await call('GET', `/inventario/movimientos?productoId=${prod.j.id}`, null, D)).j;
check(kx.some((k) => k.tipo === 'merma' && k.cantidad === -1) && kx.filter((k) => k.tipo === 'devolucion').length === 2, 'historial: devoluciones y la merma', kx.slice(0, 4));
const nunca = await call('POST', '/productos', { nombre: `Nunca vendido ${sfx}`, precio: 1000, moneda: 'COP', controlaStock: false }, D);
const nv = await dev({ tipo: 'productos', items: [{ productoId: nunca.j.id, cantidad: 1 }] });
check(nv.s === 400 && /no se ha vendido/.test(nv.j?.message), 'un producto que no se vendió no se puede devolver', nv.j);

console.log('\n── Dos ventas: se reparte entre ellas (las más nuevas primero)');
await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'producto', id: prod.j.id, cantidad: 1 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 5000 }] }, C);
await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'producto', id: prod.j.id, cantidad: 1 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 5000 }] }, C);
const d3 = await dev({ tipo: 'productos', items: [{ productoId: prod.j.id, cantidad: 2 }] }, A);
check(d3.s === 201 && d3.j.sinCaja === true && d3.j.montoTexto.includes('10.000'), 'administración devuelve 2 de dos ventas distintas, sin caja abierta', d3.j);

console.log('\n── Planes y clases: se busca al cliente');
const socio = (await call('POST', '/socios', { nombre: 'Devo', apellido: `Plan ${sfx}`, telefono: '04141112233', cedula: `V${String(Date.now()).slice(-8)}` }, C)).j;
const plan = cat.planes.find((p) => p.personas === 1 && p.moneda === 'COP' && Number(p.precio) > 0 && p.accesoLector);
const vp = await call('POST', '/pos/ventas', { socioId: socio.id, items: [{ tipo: 'membresia', id: plan.id }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: Number(plan.precio) }] }, C);
check(vp.s === 201, `vende el plan ${plan.nombre}`, vp.j);
const manana = new Date(Date.now() + 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
const clase = (await call('POST', '/clases', { nombre: `Baile dev ${sfx}`, fecha: manana, hora: '19:00', duracionMin: 60, cupo: 5, precio: 8000, moneda: 'COP' }, C)).j;
const vc = await call('POST', '/pos/ventas', { socioId: socio.id, items: [{ tipo: 'clase', claseId: clase.id }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 8000 }] }, C);
check(vc.s === 201, 'le vende una clase de baile', vc.j);
const dv = (await call('GET', `/devoluciones/cliente/${socio.id}`.replace('/devoluciones', '/pos/devoluciones'), null, C)).j;
check(dv.planes?.length === 1 && dv.clases?.length === 1 && !JSON.stringify(dv).includes('ticket') && !JSON.stringify(dv).includes('ventaId'), 'la cajera ve el plan y la clase del cliente, sin tickets', dv);
const pl = dv.planes[0];
check(pl.proporcional <= pl.precio && pl.diasUsados >= 1, `el plan ofrece devolver completo (${pl.precioTexto}) o lo no usado (${pl.proporcionalTexto})`, pl);
const dc = await dev({ tipo: 'clase', socioId: socio.id, inscripcionId: dv.clases[0].inscripcionId, motivo: 'No puede venir' });
check(dc.s === 201 && dc.j.montoTexto.includes('8.000') && dc.j.claseQuitada, 'devuelve la clase: COP 8.000 y lo quita de la lista', dc.j);
const ins = (await call('GET', `/clases/${clase.id}`, null, D)).j;
check(!(ins.inscritos ?? []).some((i) => i.socioId === socio.id), 'el cupo queda libre', ins.inscritos);
const dp = await dev({ tipo: 'plan', socioId: socio.id, ventaItemId: pl.ventaItemId, modo: 'proporcional', motivo: 'Se mudó de ciudad' });
check(dp.s === 201 && dp.j.planAnulado && dp.j.monto === pl.proporcional, `devuelve lo no usado del plan (${pl.proporcionalTexto}) y lo anula`, dp.j);
const ficha = (await call('GET', `/socios/${socio.id}`, null, D)).j;
check(!(ficha.membresias ?? []).some((m) => m.estado === 'activa'), 'el cliente ya no tiene el plan activo (el lector no lo deja entrar)', (ficha.membresias ?? []).map((m) => m.estado));
check((await dev({ tipo: 'plan', socioId: socio.id, ventaItemId: pl.ventaItemId, modo: 'completo' })).s === 409, 'no se devuelve dos veces');
check((await call('GET', `/pos/devoluciones/cliente/${socio.id}`, null, C)).j.planes.length === 0, 'ya no aparece para devolver');

console.log('\n── Caja y controles de la administración');
const t = (await call('GET', '/caja/turnos?estado=abierto', null, D)).j.find((x) => x.cajeroId === cajera.id);
const ef = t.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
const esperadoDevuelto = 15000 + 8000 + pl.proporcional;
check(ef && ef.egresos === esperadoDevuelto, `el cierre descuenta todo lo devuelto por la cajera (${esperadoDevuelto})`, ef);
const det = (await call('GET', `/caja/turnos/${t.id}`, null, D)).j;
const movDev = det.movimientos.find((m) => m.categoria === 'Devolución');
check(!!movDev && /^Dinero devuelto/.test(movDev.concepto), 'queda registrado como "Dinero devuelto"', movDev);
check((await call('POST', `/caja/movimientos/${movDev.id}/anular`, { motivo: 'prueba' }, D)).s === 409, 'ese egreso no se puede anular');
check((await call('POST', `/caja/ventas/${venta.j.id}/anular`, { motivo: 'prueba' }, D)).s === 409, 'el ticket con devolución no se anula completo');
const hist = (await call('GET', '/caja/devoluciones', null, D)).j;
check(hist.some((h) => h.tickets?.includes(`#${venta.j.numero}`) && h.merma === 1) && hist.some((h) => h.tipos.includes('membresia') && h.cliente?.startsWith('Devo')), 'administración sí ve tickets, cliente, merma y de dónde salió', hist.slice(0, 3));
check((await call('GET', '/caja/devoluciones', null, C)).s === 403, 'la cajera no ve el historial');
const avisos = (await call('GET', '/avisos', null, D)).j;
check(avisos.some((a) => /Dinero devuelto a Devo/.test(a.titulo) && /plan quedó anulado/.test(a.detalle)), 'llega el aviso de cada devolución', avisos.slice(0, 3));
const hoyD = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
const rep = (await call('GET', `/dashboard/reporte?desde=${hoyD}&hasta=${hoyD}`, null, D)).j;
check(!rep.rentabilidad.gastosLista.some((g) => g.categoria === 'Devolución') && rep.rentabilidad.devuelto > 0, 'en la rentabilidad no es gasto: resta de lo que entró');
const vistaC = (await call('GET', '/pos/turno', null, C)).j;
check(Object.keys(vistaC).sort().join() === 'abiertoEn,id,numero,sobres', 'la cajera sigue sin ver ventas ni gastos de su turno', vistaC);

console.log(`\n${ok} ok · ${fail} fallos\n`);
process.exit(fail ? 1 : 0);
