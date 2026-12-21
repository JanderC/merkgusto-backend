// Corregir el cobro de un personalizado (marcaron "mes" y pagaron la semana).
// → node scripts/e2e-corregir-pz.mjs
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
await call('POST', '/usuarios', { nombre: `Caja cz ${sfx}`, usuario: `cz${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `cz${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const turno = (await call('GET', '/pos/turno', null, C)).j;
const ent = (await call('POST', '/entrenadores', { nombre: `Yusep ${sfx}`, pin: '6611', pagoTipo: 'ninguno', pagoMoneda: 'COP', personalizadoPrecio: 100000, personalizadoSemanal: 25000, personalizadoMoneda: 'COP', personalizadoComision: 100 }, D)).j;
const nuevoSocio = async (n) => (await call('POST', '/socios', { nombre: n, apellido: `Cz ${sfx}`, telefono: '04141112255', cedula: `V${String(Date.now()).slice(-7)}${n.length}` }, C)).j;
const s1 = await nuevoSocio('Cielo');
const v1 = await call('POST', '/pos/ventas', { socioId: s1.id, items: [{ tipo: 'personalizado', entrenadorId: ent.id, periodo: 'meses', cantidad: 1 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 100000 }] }, C);
check(v1.s === 201, 'la cajera cobra "1 mes" por error (100.000)', v1.j);
const ficha = async (id) => (await call('GET', `/socios/${id}`, null, D)).j.personalizados[0];
const x1 = (await ficha(s1.id)).periodos[0];
const efe = async () => (await call('GET', `/caja/turnos/${turno.id}`, null, D)).j.metodos.find((f) => f.metodo === 'efectivo' && f.moneda === 'COP');
const antes = await efe();

console.log('\n── Solo administración');
const body = { periodo: 'semanas', cantidad: 1, precio: 25000, fechaInicio: '2026-12-21', fechaFin: '2026-12-25', motivo: 'pagó la semana y se marcó el mes' };
check((await call('PUT', `/personalizados/${x1.id}/cobro`, body, C)).s === 403, 'la cajera no puede corregirlo');

console.log('\n── Se corrige a semana');
const r = await call('PUT', `/personalizados/${x1.id}/cobro`, body, D);
check(r.s === 200 && r.j.diferencia === -75000, 'corregido: 75.000 menos', r.j);
const x2 = (await ficha(s1.id)).periodos[0];
check(x2.tipoDuracion === 'semanas' && x2.precio === 25000 && x2.fechaInicio === '2026-12-21' && x2.fechaFin === '2026-12-25', 'el personalizado queda por semana, 25.000, del 21 al 25', x2);
const despues = await efe();
check(antes.cobrado - despues.cobrado === 75000 && antes.esperado - despues.esperado === 75000, 'el cierre de caja espera 75.000 menos en efectivo', { antes, despues });
const tk = (await call('GET', `/caja/turnos/${turno.id}`, null, D)).j.ventas.find((v) => v.numero === v1.j.numero);
check(Number(tk.totalRef) === 25000 && tk.items[0].descripcion.includes('1 semana') && tk.items[0].descripcion.includes('corregido'), 'el ticket queda en 25.000 y dice "1 semana · corregido"', tk);
const nom = (await call('GET', `/entrenadores/nomina?desde=${hoy}&hasta=${hoy}`, null, D)).j.find((n) => n.id === ent.id);
check(nom.personalizados.monto === 25000, 'al entrenador le toca 25.000, no 100.000', nom.personalizados);

console.log('\n── Ya liquidado: no se deja');
const s2 = await nuevoSocio('Leila');
await call('POST', '/pos/ventas', { socioId: s2.id, items: [{ tipo: 'personalizado', entrenadorId: ent.id, periodo: 'meses', cantidad: 1 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 100000 }] }, C);
const liq = await call('POST', '/entrenadores/pagos', { entrenadorId: ent.id, desde: hoy, hasta: hoy, bonos: 0, descuentos: 0, metodo: 'efectivo' }, D);
check(liq.s === 201 && liq.j.total === 125000, 'se liquida al entrenador (25.000 + 100.000)', liq.j);
const xl = (await ficha(s2.id)).periodos[0];
check(xl.liquidado === true, 'la ficha marca que ya se le pagó al entrenador');
const bl = await call('PUT', `/personalizados/${xl.id}/cobro`, body, D);
check(bl.s === 409 && /liquidación/.test(bl.j?.message), 'no se corrige sin anular antes la liquidación', bl.j);
await call('POST', `/entrenadores/pagos/${liq.j.id}/anular`, { motivo: 'prueba e2e' }, D);
const tras = await call('PUT', `/personalizados/${xl.id}/cobro`, body, D);
check(tras.s === 200, 'anulada la liquidación, ya se puede corregir', tras.j);

console.log('\n── Avisos de cambios');
const av = (await call('GET', '/avisos', null, D)).j;
const avCobro = av.find((x) => x.accion === 'personalizado.cobro_corregido' && x.cliente?.includes(`Leila Cz ${sfx}`));
check(avCobro && /Antes: 1 mes por COP 100\.000/.test(avCobro.detalle) && /Ahora: 1 semana por COP 25\.000/.test(avCobro.detalle) && avCobro.motivo === body.motivo, 'administración ve el aviso del cobro corregido (antes, ahora y motivo)', avCobro);
check(av.some((x) => x.accion === 'entrenador.pago_anulado' && x.entrenador === `Yusep ${sfx}` && /125\.000/.test(x.titulo)), 'y el de la liquidación anulada con su monto');
check((await call('GET', '/avisos', null, C)).s === 403, 'la cajera no ve los avisos de administración');
await call('PUT', `/entrenadores/${ent.id}/acceso`, { usuario: `yz${sfx}`, password: 'clave123' }, D);
const E = (await call('POST', '/auth/login', { usuario: `yz${sfx}`, password: 'clave123' })).j.token;
const avE = (await call('GET', '/coach/avisos', null, E)).j;
check(Array.isArray(avE) && avE.filter((x) => x.accion === 'personalizado.cobro_corregido').length === 2 && avE.some((x) => /Se anuló tu pago de COP 125\.000/.test(x.titulo)), 'el entrenador ve los cambios de sus clientes y de su pago', avE.map((x) => x.titulo));
const otro = (await call('POST', '/entrenadores', { nombre: `Otro ${sfx}`, pin: '6612', pagoTipo: 'ninguno' }, D)).j;
await call('PUT', `/entrenadores/${otro.id}/acceso`, { usuario: `oz${sfx}`, password: 'clave123' }, D);
const E2 = (await call('POST', '/auth/login', { usuario: `oz${sfx}`, password: 'clave123' })).j.token;
check((await call('GET', '/coach/avisos', null, E2)).j.every((x) => !x.cliente?.includes(sfx)), 'otro entrenador no ve los avisos ajenos');

console.log('\n── Cambiar el entrenador (la cajera eligió el que no era)');
const rol = (await call('POST', '/entrenadores', { nombre: `Rolando ${sfx}`, pin: '6613', pagoTipo: 'ninguno', pagoMoneda: 'COP', personalizadoPrecio: 100000, personalizadoSemanal: 25000, personalizadoMoneda: 'COP', personalizadoComision: 80 }, D)).j;
await call('PUT', `/entrenadores/${rol.id}/acceso`, { usuario: `rz${sfx}`, password: 'clave123' }, D);
const R = (await call('POST', '/auth/login', { usuario: `rz${sfx}`, password: 'clave123' })).j.token;
const s3 = await nuevoSocio('Lenis');
const v3 = await call('POST', '/pos/ventas', { socioId: s3.id, items: [{ tipo: 'personalizado', entrenadorId: ent.id, periodo: 'semanas', cantidad: 1 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 25000 }] }, C);
const x3 = (await ficha(s3.id)).periodos[0];
check((await call('PUT', `/personalizados/${x3.id}/entrenador`, { entrenadorId: rol.id, motivo: 'era de Rolando' }, C)).s === 403, 'la cajera no puede cambiarlo');
const ce = await call('PUT', `/personalizados/${x3.id}/entrenador`, { entrenadorId: rol.id, motivo: 'era de Rolando' }, D);
check(ce.s === 200 && ce.j.entrenador === `Rolando ${sfx}`, 'el dueño lo pasa a Rolando', ce.j);
const f3 = (await call('GET', `/socios/${s3.id}`, null, D)).j;
check(f3.personalizados[0].entrenadorId === rol.id && f3.personalizados.length === 1, 'la ficha muestra el personalizado con Rolando');
const nomR = (await call('GET', `/entrenadores/nomina?desde=${hoy}&hasta=${hoy}`, null, D)).j.find((n) => n.id === rol.id);
check(nomR.personalizados.monto === 20000, 'a Rolando le toca con su comisión (80% de 25.000)', nomR.personalizados);
const tk3 = (await call('GET', `/caja/turnos/${turno.id}`, null, D)).j.ventas.find((v) => v.numero === v3.j.numero);
check(JSON.stringify(tk3).includes(`Rolando ${sfx}`), 'el ticket dice Rolando');
const pzY = (await call('GET', '/coach/personalizados', null, E)).j;
check(!JSON.stringify(pzY).includes(`Lenis Cz ${sfx}`), 'ya no sale en la lista de Yusep');
const pzR = (await call('GET', '/coach/personalizados', null, R)).j;
check(JSON.stringify(pzR).includes(`Lenis Cz ${sfx}`), 'sale en la lista de Rolando');
check((await call('GET', '/coach/avisos', null, R)).j.some((x) => /Te pasaron el personalizado de Lenis/.test(x.titulo)), 'Rolando recibe el aviso');
check((await call('GET', '/coach/avisos', null, E)).j.some((x) => /Se quitó de tu lista el personalizado de Lenis/.test(x.titulo)), 'Yusep también');
check((await call('PUT', `/personalizados/${xl.id}/entrenador`, { entrenadorId: rol.id, motivo: 'x x x' }, D)).s === 200, 'con la liquidación anulada sí se deja');

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
