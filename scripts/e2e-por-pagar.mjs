// Lo que debemos: facturas a crédito con vencimiento, cuentas por pagar, abonos (también desde la caja) y avisos.
// → node scripts/e2e-por-pagar.mjs
const B = process.env.E2E_URL ?? 'http://localhost:5051/api';
let ok = 0;
let fail = 0;
const check = (c, m, extra) => {
  if (c) {
    ok++;
    console.log('  ✓', m);
  } else {
    fail++;
    console.log('  ✗', m, extra !== undefined ? JSON.stringify(extra).slice(0, 600) : '');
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
const pad = (n) => String(n).padStart(2, '0');
const iso = (dt) => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
const hoy = iso(new Date());
const masDias = (n) => iso(new Date(Date.now() + n * 86_400_000));
const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
await call('POST', '/usuarios', { nombre: `Caja pp ${sfx}`, usuario: `pp${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `pp${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const turno = (await call('GET', '/pos/turno', null, C)).j;
const debemos = async () => (await call('GET', '/por-pagar', null, D)).j;
const buscar = (x, origen, id) => x.deudas.find((d) => d.origen === origen && d.id === id);
const antes = await debemos();

console.log('\n── Factura de las aguas a crédito, con vencimiento');
const prov = (await call('POST', '/inventario/proveedores', { nombre: `Aguas ${sfx}` }, D)).j;
const compra = await call('POST', '/inventario/compras', { proveedorId: prov.id, factura: `A-${sfx}`, moneda: 'COP', vence: masDias(2), items: [{ nuevo: { nombre: `Agua pp ${sfx}`, categoria: 'Bebidas', moneda: 'COP' }, cantidad: 48, costoUnitario: 2500, precioVenta: 4000 }], pago: null }, D);
check(compra.s === 201 && compra.j.saldo === 120000, 'la compra queda debiendo 120.000', compra.j);
let x = await debemos();
const dc = buscar(x, 'compra', compra.j.id);
check(dc && dc.saldo === 120000 && dc.acreedor === `Aguas ${sfx}` && dc.vence === masDias(2), 'sale en Lo que debemos con su proveedor y vencimiento', dc);
check(dc?.estado === 'vence_pronto' && dc.dias === 2, 'vence en 2 días: aviso de "vence pronto"', dc);
check(Math.round(x.totalRef - antes.totalRef) === 120000, 'el total sube 120.000');

console.log('\n── Cuenta que no es mercancía (alquiler), ya vencida');
const cta = await call('POST', '/por-pagar/cuentas', { acreedor: `Arrendador ${sfx}`, concepto: 'Alquiler de diciembre', categoria: 'Alquiler', moneda: 'COP', monto: 800000, vence: masDias(-1) }, D);
check(cta.s === 201, 'se registra la cuenta del alquiler', cta.j);
x = await debemos();
const dq = buscar(x, 'cuenta', cta.j.id);
check(dq?.estado === 'vencida' && x.deudas.indexOf(dq) < x.deudas.indexOf(buscar(x, 'compra', compra.j.id)), 'sale como vencida y de primera', dq);
check(x.porAcreedor.some((a) => a.acreedor === `Arrendador ${sfx}` && a.vencidas === 1), 'resumen por acreedor');
const al = (await call('GET', '/por-pagar/alertas', null, D)).j;
check(al.some((a) => a.id === cta.j.id && a.origen === 'cuenta') && al.some((a) => a.id === compra.j.id && a.origen === 'compra'), 'las dos salen en los avisos de vencimiento');
check((await call('POST', '/por-pagar/cuentas', { acreedor: 'x', concepto: 'x', categoria: 'Alquiler', moneda: 'COP', monto: 10 }, D)).s === 400, 'valida el concepto');

console.log('\n── Abonos');
const ab1 = await call('POST', `/por-pagar/cuentas/${cta.j.id}/pagos`, { metodo: 'bancolombia', monto: 300000 }, D);
check(ab1.s === 201 && ab1.j.saldo === 500000, 'abono de 300.000 al alquiler: quedan 500.000', ab1.j);
const efeAntes = (await call('GET', `/caja/turnos/${turno.id}`, null, D)).j.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
const ab2 = await call('POST', `/por-pagar/compras/${compra.j.id}/pagos`, { metodo: 'efectivo', monto: 50000, turnoId: turno.id }, D);
check(ab2.s === 201, 'abono de 50.000 a las aguas con el efectivo de la caja', ab2.j);
const efeDespues = (await call('GET', `/caja/turnos/${turno.id}`, null, D)).j.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
check(Math.round((efeAntes?.esperado ?? 0) - efeDespues.esperado) === 50000, 'sale del efectivo esperado de esa caja (lo descuenta su cierre)', { efeAntes, efeDespues });
x = await debemos();
check(buscar(x, 'compra', compra.j.id)?.saldo === 70000 && buscar(x, 'cuenta', cta.j.id)?.saldo === 500000, 'los saldos bajan');
const tot = await call('POST', `/por-pagar/cuentas/${cta.j.id}/pagos`, { metodo: 'bancolombia', monto: 999999999 }, D);
check(tot.j?.saldo === 0, 'si pagan de más, se cobra solo lo que se debe y queda saldada', tot.j);
check(!buscar(await debemos(), 'cuenta', cta.j.id), 'saldada: sale de la lista');
const pagos = (await call('GET', `/por-pagar/pagos?desde=${hoy}&hasta=${hoy}`, null, D)).j;
check(pagos.some((p) => p.origen === 'compra' && p.refId === compra.j.id && p.caja === `Caja pp ${sfx}`) && pagos.filter((p) => p.origen === 'cuenta' && p.refId === cta.j.id).length === 2, 'historial de pagos, con la caja de la que salió');
const gastos = (await call('GET', `/caja/dia?fecha=${hoy}`, null, D)).j.fueraDeCaja;
check(gastos.some((g) => g.categoria === 'Alquiler' && g.monto === 300000), 'el alquiler cuenta como gasto "Alquiler" (pagado por administración)');

console.log('\n── Vencimiento y anular');
check((await call('PUT', `/por-pagar/compras/${compra.j.id}/vence`, { vence: masDias(20) }, D)).s === 200, 'se cambia el vencimiento');
check(buscar(await debemos(), 'compra', compra.j.id)?.estado === 'al_dia', 'ya no está por vencer');
const c2 = (await call('POST', '/por-pagar/cuentas', { acreedor: `Luz ${sfx}`, concepto: 'Recibo de luz', categoria: 'Servicios', moneda: 'COP', monto: 150000 }, D)).j;
await call('POST', `/por-pagar/cuentas/${c2.id}/pagos`, { metodo: 'efectivo', monto: 50000, turnoId: turno.id }, D);
const efeAntesAn = (await call('GET', `/caja/turnos/${turno.id}`, null, D)).j.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
check((await call('POST', `/por-pagar/cuentas/${c2.id}/anular`, { motivo: 'se cargó mal' }, D)).s === 200, 'se anula una cuenta');
const efeTrasAn = (await call('GET', `/caja/turnos/${turno.id}`, null, D)).j.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
check(Math.round(efeTrasAn.esperado - efeAntesAn.esperado) === 50000, 'su abono se anula y vuelve a la caja');

console.log('\n── Avisos y permisos');
const av = (await call('GET', '/avisos', null, D)).j;
check(av.some((a) => a.accion === 'cuenta_pagar.pago' && a.titulo.includes(`Arrendador ${sfx}`)) && av.some((a) => a.accion === 'compra.pago' && a.titulo.includes(`Aguas ${sfx}`)), 'los pagos salen en la campanita');
check((await call('GET', '/por-pagar', null, C)).s === 403, 'la cajera no ve lo que se debe');

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
