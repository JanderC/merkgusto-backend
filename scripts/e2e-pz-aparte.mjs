// Personalizados aparte de la contabilidad del gimnasio, precio especial por cliente y semana del periodo.
// Corre contra PRUEBAS (puerto 5051, BD merkgusto_test) → node scripts/e2e-pz-aparte.mjs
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
const cerca = (a, b, tol = 2) => Math.abs(Number(a) - Number(b)) <= tol;

const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
await call('POST', '/usuarios', { nombre: `Caja pa ${sfx}`, usuario: `pa${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `pa${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const ced = String(Date.now()).slice(-8);
const nuevoSocio = async (n, i) => (await call('POST', '/socios', { nombre: n, apellido: `Pa ${sfx}`, telefono: '04141112233', cedula: `V${Number(ced) + i}` }, C)).j;
const fin = async () => (await call('GET', `/finanzas/resumen?desde=${hoy}&hasta=${hoy}`, null, D)).j;
const ent = (await call('POST', '/entrenadores', { nombre: `Yusep ${sfx}`, pin: '5511', pagoTipo: 'ninguno', pagoMoneda: 'COP', personalizadoPrecio: 100000, personalizadoSemanal: 25000, personalizadoMoneda: 'COP', personalizadoComision: 100, personalizadoTarifas: [{ periodo: 'semanas', precio: 20000, nombre: 'Estudiante' }, { periodo: 'meses', precio: 80000 }] }, D)).j;
const pz = (extra = {}) => ({ tipo: 'personalizado', entrenadorId: ent.id, periodo: 'semanas', cantidad: 1, ...extra });
const vender = (socioId, items, monto, parcial = false) => call('POST', '/pos/ventas', { socioId, items, pagos: [{ metodo: 'efectivo', moneda: 'COP', monto }], ...(parcial && { pagoParcial: true }) }, C);

console.log('\n── Varios precios del entrenador');
const catE = (await call('GET', '/pos/catalogo', null, C)).j.entrenadores.find((e) => e.id === ent.id);
check(catE?.tarifas?.length === 4 && catE.tarifas.some((t) => t.periodo === 'semanas' && t.precio === 20000 && t.nombre === 'Estudiante'), 'en caja salen sus 4 precios (mes 100.000 y 80.000, semana 25.000 y 20.000)', catE?.tarifas);
const libreC = await vender((await nuevoSocio('Libre', 9)).id, [pz({ precioEspecial: 18000 })], 18000);
check(libreC.s === 400 && /no es uno de los precios/.test(libreC.j?.message), 'la recepción no puede inventar un precio (18.000 no está en la lista)', libreC.j);
await call('POST', '/pos/turno/abrir', {}, D);
const vD = await call('POST', '/pos/ventas', { socioId: (await nuevoSocio('Libre2', 10)).id, items: [pz({ precioEspecial: 18000 })], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 18000 }] }, D);
check(vD.s === 201, 'administración sí puede poner un precio libre', vD.j);

console.log('\n── Precio especial por cliente');
const ana = await nuevoSocio('Ana', 1);
const f0 = await fin();
check((await vender(ana.id, [pz({ precioEspecial: 20000 })], 25000)).s === 400, 'con precio especial de 20.000 no cobra 25.000 (pagó de más sin vuelto)');
const v1 = await vender(ana.id, [pz({ precioEspecial: 20000 })], 20000);
check(v1.s === 201 && /precio especial/.test(v1.j.items[0].descripcion), 'a Ana se le cobra 20.000 la semana (tarifa 25.000)', v1.j);
let det = (await call('GET', `/socios/${ana.id}`, null, C)).j;
check(det.preciosPersonalizado?.some((p) => p.entrenadorId === ent.id && p.periodo === 'semanas' && p.precio === 20000), 'queda guardado en su ficha', det.preciosPersonalizado);
const v2 = await vender(ana.id, [pz()], 20000);
check(v2.s === 201, 'la siguiente semana sale sola a 20.000 (sin volver a ponerlo)', v2.j);
check((await vender(ana.id, [pz()], 25000)).s === 400, 'y no se le cobra la tarifa completa por error');
const v3 = await vender(ana.id, [pz({ precioEspecial: null })], 25000);
check(v3.s === 201, '"Usar tarifa" la regresa a 25.000', v3.j);
det = (await call('GET', `/socios/${ana.id}`, null, C)).j;
check(!det.preciosPersonalizado?.length, 'y se borra su precio especial');
const aud = (await call('GET', '/auditoria?limite=30', null, D)).j;
const auds = Array.isArray(aud) ? aud : (aud?.filas ?? []);
if (auds.length) check(auds.some((a) => a.accion === 'personalizado.precio_especial'), 'el cambio de precio queda en la auditoría');

console.log('\n── Fuera de las cuentas del gimnasio');
const f1 = await fin();
check(cerca(f1.totales.cobrado, f0.totales.cobrado), 'lo cobrado del gimnasio no cambia con personalizados', [f0.totales.cobrado, f1.totales.cobrado]);
check(cerca(f1.entrenadores.cobrado - f0.entrenadores.cobrado, 65000), 'va a "dinero de los entrenadores": 20.000 + 20.000 + 25.000', [f0.entrenadores, f1.entrenadores]);
check(cerca(f1.totales.utilidad, f0.totales.utilidad), 'no cambia la utilidad del gimnasio');

const cat = (await call('GET', '/pos/catalogo', null, C)).j;
const plan = cat.planes.find((p) => p.personas === 1 && p.accesoLector && p.moneda === 'COP') ?? cat.planes.find((p) => p.personas === 1 && p.accesoLector);
const beto = await nuevoSocio('Beto', 2);
const precioPlanCop = plan.moneda === 'COP' ? Number(plan.precio) : null;
if (precioPlanCop) {
  const vm = await vender(beto.id, [{ tipo: 'membresia', id: plan.id }, pz()], precioPlanCop + 25000);
  check(vm.s === 201, 'ticket mixto: plan + personalizado', vm.j);
  const f2 = await fin();
  check(cerca(f2.totales.cobrado - f1.totales.cobrado, precioPlanCop), 'al gimnasio solo le suma el plan', [f1.totales.cobrado, f2.totales.cobrado, precioPlanCop]);
  check(cerca(f2.entrenadores.cobrado - f1.entrenadores.cobrado, 25000), 'el personalizado va a los entrenadores');
}

console.log('\n── Pago parcial y abono');
const caro = await nuevoSocio('Caro', 3);
const fa = await fin();
const vp = await vender(caro.id, [pz()], 10000, true);
check(vp.s === 201 && vp.j.deuda, 'Caro paga 10.000 de 25.000 y queda debiendo', vp.j);
const fb = await fin();
check(cerca(fb.entrenadores.cobrado - fa.entrenadores.cobrado, 10000) && cerca(fb.totales.cobrado, fa.totales.cobrado), 'solo entran 10.000 a los entrenadores, nada al gimnasio', [fa.entrenadores.cobrado, fb.entrenadores.cobrado]);
const ab = await vender(caro.id, [{ tipo: 'abono', deudaId: vp.j.deuda.id, monto: 15000 }], 15000);
check(ab.s === 201, 'Caro abona los 15.000');
const fc = await fin();
check(cerca(fc.entrenadores.cobrado - fb.entrenadores.cobrado, 15000) && cerca(fc.totales.cobrado, fb.totales.cobrado), 'el abono también es del entrenador, no del gimnasio', [fb, fc].map((x) => [x.totales.cobrado, x.entrenadores.cobrado]));

console.log('\n── Entrega al entrenador');
const fd = await fin();
const pago = await call('POST', '/entrenadores/pagos', { entrenadorId: ent.id, desde: hoy, hasta: hoy, metodo: 'efectivo' }, D);
check(pago.s === 201 || pago.s === 200, 'se le entregan sus personalizados', pago.j);
const fe = await fin();
check(cerca(fe.totales.egresos, fd.totales.egresos), 'la entrega no es gasto del gimnasio', [fd.totales.egresos, fe.totales.egresos]);
check(fe.entrenadores.entregado - fd.entrenadores.entregado > 0 && fe.categorias.some((c) => c.categoria === 'Entrega de personalizados' && c.deEntrenadores), 'queda como "Entrega de personalizados"', fe.entrenadores);
check(cerca(fe.totales.utilidad, fd.totales.utilidad), 'la utilidad del gimnasio sigue igual');
const an = await call('POST', `/entrenadores/pagos/${pago.j.id}/anular`, { motivo: 'prueba' }, D);
check(an.s === 200 && cerca((await fin()).entrenadores.entregado, fd.entrenadores.entregado), 'anular el pago anula también la entrega');

console.log('\n── Semana del periodo (app del entrenador)');
await call('PUT', `/entrenadores/${ent.id}/acceso`, { usuario: `pa${sfx}e`, password: 'clave123' }, D);
const E = (await call('POST', '/auth/login', { usuario: `pa${sfx}e`, password: 'clave123' })).j.token;
const mp = (await call('GET', '/coach/personalizados', null, E)).j;
const fAna = mp.filas.find((f) => f.socioId === ana.id);
check(fAna?.semana?.semana === 1 && fAna.semana.de === 3 && fAna.ultimoPago?.fecha, 'Ana pagó 3 semanas seguidas: va en la semana 1 de 3', fAna);
const mis = (await call('GET', '/coach/clientes', null, E)).j;
const cBeto = mis.find((c) => c.id === beto.id);
check(!precioPlanCop || (cBeto?.semana?.semana === 1 && cBeto.semana.de >= 4 && cBeto.pagoEl), 'Beto (mensualidad): pagó hoy, semana 1 de 4', cBeto && { semana: cBeto.semana, pagoEl: cBeto.pagoEl });

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
