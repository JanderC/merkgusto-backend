// Pago a entrenador desde la caja: sale del cierre de la cajera y se le descuenta al entrenador.
// → node scripts/e2e-pago-caja.mjs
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
const d = new Date();
const hoy = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
await call('POST', '/usuarios', { nombre: `Caja pe ${sfx}`, usuario: `pe${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `pe${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const turno = (await call('GET', '/pos/turno', null, C)).j;

const ent = (await call('POST', '/entrenadores', { nombre: `Rolando ${sfx}`, pin: '7788', pagoTipo: 'ninguno', pagoMoneda: 'COP', personalizadoPrecio: 80000, personalizadoMoneda: 'COP', personalizadoComision: 100, personalizadoTarifas: [{ periodo: 'meses', precio: 80000 }] }, D)).j;
const socio = (await call('POST', '/socios', { nombre: 'Cli', apellido: `Pe ${sfx}`, telefono: '04141112244', cedula: `V${String(Date.now()).slice(-7)}5` }, C)).j;
const v = await call('POST', '/pos/ventas', { socioId: socio.id, items: [{ tipo: 'personalizado', entrenadorId: ent.id, periodo: 'meses', cantidad: 1 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 80000 }] }, C);
check(v.s === 201, 'se cobra un personalizado de 80.000 a Rolando', v.j);

console.log('\n── La cajera ve cuánto puede pedir');
const saldo = (await call('GET', '/pos/entrenadores/saldo', null, C)).j.find((e) => e.id === ent.id);
check(saldo?.disponible === 80000 && saldo.llevado === 0, 'Rolando tiene 80.000 disponibles', saldo);

console.log('\n── Rolando pide 50 mil');
const p1 = await call('POST', '/pos/entrenadores/pago', { entrenadorId: ent.id, metodo: 'efectivo', moneda: 'COP', monto: 50000, nota: 'pidió parte' }, C);
check(p1.s === 201 && p1.j.queda === 30000, 'se le entregan 50.000 y le quedan 30.000', p1.j);
const saldo2 = (await call('GET', '/pos/entrenadores/saldo', null, C)).j.find((e) => e.id === ent.id);
check(saldo2.llevado === 50000 && saldo2.disponible === 30000, 'su saldo baja a 30.000', saldo2);
const mas = await call('POST', '/pos/entrenadores/pago', { entrenadorId: ent.id, metodo: 'efectivo', moneda: 'COP', monto: 40000 }, C);
check(mas.s === 400 && /30\.000/.test(mas.j?.message), 'la cajera no le puede dar más de lo que tiene (40.000 > 30.000)', mas.j);
const directo = await call('POST', '/pos/movimientos', { tipo: 'egreso', categoria: 'Pago a entrenador', concepto: 'trampa', metodo: 'efectivo', moneda: 'COP', monto: 1000 }, C);
check(directo.s === 400, 'no se puede meter como gasto normal con esa categoría');

console.log('\n── Sale del cierre de la cajera');
const t = (await call('GET', `/caja/turnos/${turno.id}`, null, D)).j;
const efe = (t.metodos ?? t.turno?.metodos ?? []).find((f) => f.metodo === 'efectivo' && f.moneda === 'COP');
check(efe && efe.egresos >= 50000 && efe.esperado === efe.cobrado - efe.vueltos + efe.ingresos - efe.egresos + efe.fondo - (efe.personalizados ?? 0), 'el efectivo esperado de su caja ya descuenta los 50.000', efe);
const movs = t.movimientos ?? [];
check(movs.some((m) => m.categoria === 'Pago a entrenador' && /Rolando/.test(m.concepto)), 'aparece en los movimientos del turno como "Pago a entrenador"', movs.slice(0, 3));

console.log('\n── Se le descuenta al entrenador');
const nom2 = (await call('GET', `/entrenadores/nomina?desde=${hoy}&hasta=${hoy}`, null, D)).j.find((n) => n.id === ent.id);
check(nom2?.adelantos?.monto === 50000 && nom2.total === 30000, 'en Pagos le toca 30.000 (80.000 − 50.000 que ya se llevó)', nom2 && { total: nom2.total, adelantos: nom2.adelantos });

console.log('\n── No es gasto del gimnasio');
const fin = (await call('GET', `/dashboard/reporte?desde=${hoy}&hasta=${hoy}`, null, D)).j;
check(!(fin.rentabilidad?.gastosLista ?? []).some((g) => g.categoria === 'Pago a entrenador'), 'no aparece entre los gastos del negocio', fin.rentabilidad?.gastosLista);

console.log('\n── Al liquidarle se descuenta y queda saldado');
const liq = await call('POST', '/entrenadores/pagos', { entrenadorId: ent.id, desde: hoy, hasta: hoy, bonos: 0, descuentos: 0, metodo: 'efectivo' }, D);
check(liq.s === 201 && liq.j.total === 30000, 'la liquidación paga solo los 30.000 que faltan', liq.j);
const saldo3 = (await call('GET', '/pos/entrenadores/saldo', null, C)).j.find((e) => e.id === ent.id);
check(saldo3.llevado === 0 && saldo3.disponible === 0, 'queda en cero', saldo3);
const movId = p1.j.movimientoId;
const anu = await call('POST', `/caja/movimientos/${movId}/anular`, { motivo: 'prueba de anulación' }, D);
check(anu.s === 409, 'el egreso ya descontado no se anula suelto (primero la liquidación)', anu.j);
check((await call('POST', `/entrenadores/pagos/${liq.j.id}/anular`, { motivo: 'prueba e2e' }, D)).s === 200, 'se anula la liquidación');
const nom3 = (await call('GET', `/entrenadores/nomina?desde=${hoy}&hasta=${hoy}`, null, D)).j.find((n) => n.id === ent.id);
check(nom3.adelantos.monto === 50000 && nom3.total === 30000, 'vuelve a quedar: 80.000 − 50.000 llevado', nom3 && { total: nom3.total, ad: nom3.adelantos?.monto });
check((await call('POST', `/caja/movimientos/${movId}/anular`, { motivo: 'se equivocó la cajera' }, D)).s === 200, 'ahora sí se puede anular el egreso');
const nom4 = (await call('GET', `/entrenadores/nomina?desde=${hoy}&hasta=${hoy}`, null, D)).j.find((n) => n.id === ent.id);
check(nom4.adelantos.monto === 0 && nom4.total === 80000, 'anulado, ya no se le descuenta', nom4 && { total: nom4.total });

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
