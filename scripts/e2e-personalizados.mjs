// Entrenamiento personalizado SIN FECHAS: se escoge uno de los precios del entrenador, queda "pagado" hasta que
// el entrenador cobra (ahí se le quita al cliente), su dinero se aparta y no entra al cuadre de la caja.
// Corre contra la instancia de PRUEBAS (puerto 5051, BD merkgusto_test) → node scripts/e2e-personalizados.mjs
const B = process.env.E2E_URL ?? 'http://localhost:5051/api';
let ok = 0;
let fail = 0;
const check = (c, m, extra) => {
  if (c) {
    ok++;
    console.log('  ✓', m);
  } else {
    fail++;
    console.log('  ✗', m, extra !== undefined ? JSON.stringify(extra).slice(0, 500) : '');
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
const sumarDias = (f, n) => {
  const [y, m, dd] = f.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, dd));
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const sumarMeses = (f, n) => {
  const [y, m, dd] = f.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  const ny = Math.floor(t / 12);
  const nm = t % 12;
  const ult = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${pad(nm + 1)}-${pad(Math.min(dd, ult))}`;
};
const num = (t) => Number(String(t).replace(/[^\d,-]/g, '').replace(/\./g, '').replace(',', '.'));

const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
await call('POST', '/usuarios', { nombre: `Caja pz ${sfx}`, usuario: `pz${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `pz${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const ced = String(Date.now()).slice(-8);
const nuevoSocio = async (n, i) => (await call('POST', '/socios', { nombre: n, apellido: `Pz ${sfx}`, telefono: '04141112233', cedula: `V${Number(ced) + i}` }, C)).j;

console.log('\n── Tarifa del entrenador');
const ent = (await call('POST', '/entrenadores', { nombre: `Personal ${sfx}`, pin: '4321', pagoTipo: 'ninguno', pagoMoneda: 'COP', personalizadoPrecio: 40, personalizadoSemanal: 12, personalizadoMoneda: 'USD', personalizadoComision: 70 }, D)).j;
const sinTarifa = (await call('POST', '/entrenadores', { nombre: `Sin tarifa ${sfx}`, pin: '4322' }, D)).j;
check(!!ent?.id && !!sinTarifa?.id, 'dueño crea entrenador con tarifa de personalizado ($40 mes, $12 semana, 70% para él)', ent);
check((await call('PUT', `/entrenadores/${ent.id}`, { personalizadoPrecio: 1 }, C)).s === 403, 'la cajera no puede cambiar la tarifa');
const lista = (await call('GET', '/entrenadores', null, D)).j.find((e) => e.id === ent.id);
check(Number(lista.personalizadoPrecio) === 40 && Number(lista.personalizadoComision) === 70, 'la tarifa queda guardada', lista);
const cat = (await call('GET', '/pos/catalogo', null, C)).j;
const ec = cat.entrenadores?.find((e) => e.id === ent.id);
check(ec?.mensual === 40 && ec.semanal === 12 && ec.moneda === 'USD', 'la caja ve al entrenador con su tarifa', ec);
check(!cat.entrenadores.some((e) => e.id === sinTarifa.id), 'el entrenador sin tarifa no aparece para cobrar');
const t = cat.tasas;

console.log('\n── Cobro en caja (sin fechas: uno de sus precios)');
const ana = await nuevoSocio('Ana', 1);
const beto = await nuevoSocio('Beto', 2);
const pz = (precio) => ({ tipo: 'personalizado', entrenadorId: ent.id, precio });
check((await call('POST', '/pos/ventas', { socioId: null, items: [pz(40)], pagos: [{ metodo: 'efectivo', moneda: 'USD', monto: 40 }] }, C)).s === 400, 'sin cliente no se cobra personalizado');
const st = await call('POST', '/pos/ventas', { socioId: ana.id, items: [{ ...pz(40), entrenadorId: sinTarifa.id }], pagos: [{ metodo: 'efectivo', moneda: 'USD', monto: 40 }] }, C);
check(st.s === 400 && /precio de personalizado/.test(st.j?.message), 'entrenador sin precio: no se puede cobrar', st.j);
const trampa = await call('POST', '/pos/ventas', { socioId: ana.id, items: [pz(1)], pagos: [{ metodo: 'efectivo', moneda: 'USD', monto: 1 }] }, C);
check(trampa.s === 400 && /no es uno de los precios/.test(trampa.j?.message), 'la cajera solo puede escoger uno de sus precios ($1 no)', trampa.j);
check((await call('POST', '/pos/ventas', { socioId: ana.id, items: [pz(40), pz(40)], pagos: [{ metodo: 'efectivo', moneda: 'USD', monto: 80 }] }, C)).s === 400, 'no se repite el mismo personalizado en un ticket');
const v1 = await call('POST', '/pos/ventas', { socioId: ana.id, items: [pz(40)], pagos: [{ metodo: 'efectivo', moneda: 'USD', monto: 40 }] }, C);
check(v1.s === 201 && v1.j.personalizados?.[0]?.apartar === true && v1.j.personalizados[0].precioTexto === '$40,00' && !('fechaFin' in v1.j.personalizados[0]), 'Ana paga $40: sin fechas, y el ticket avisa que se aparta', v1.j);
check(v1.j.items[0].descripcion === `Personalizado con Personal ${sfx}`, 'el ticket dice con quién (sin semanas ni meses)', v1.j.items);
const fa = (await call('GET', `/socios/${ana.id}`, null, C)).j;
check(fa.entrenadorId === ent.id, 'Ana queda asignada al entrenador (lo ve en su app)');
check(fa.personalizados?.[0]?.estado === 'pagado' && fa.personalizados[0].pendientes.length === 1 && !('hasta' in fa.personalizados[0]), 'la ficha de Ana muestra su personalizado pagado (sin fecha)', fa.personalizados);
const v2 = await call('POST', '/pos/ventas', { socioId: ana.id, items: [pz(12)], pagos: [{ metodo: 'efectivo', moneda: 'USD', monto: 12 }] }, C);
check(v2.s === 201, 'Ana paga otro con el otro precio del entrenador ($12)', v2.j);
const fichaAna = (await call('GET', `/socios/${ana.id}`, null, C)).j.personalizados[0];
check(fichaAna.pendientes.length === 2 && fichaAna.estadoTexto === 'Pagado (2)' && fichaAna.pendientes[0].precioTexto === undefined, 'la ficha trae los 2 pagados sin cobrar por el entrenador (la cajera sin precios)', fichaAna);
// Beto: paga $10 de $12 → queda debiendo
const v3 = await call('POST', '/pos/ventas', { socioId: beto.id, items: [pz(12)], pagos: [{ metodo: 'efectivo', moneda: 'USD', monto: 10 }], pagoParcial: true }, C);
check(v3.s === 201 && v3.j.deuda, 'Beto paga una parte y queda debiendo', v3.j);
// Carla: asignada al entrenador pero nunca ha pagado personalizado
const carla = await nuevoSocio('Carla', 3);
check((await call('PUT', `/socios/${carla.id}/entrenador`, { entrenadorId: ent.id }, C)).s === 200, 'recepción le asigna entrenador a Carla');

console.log('\n── Su dinero se aparta: no entra al cuadre de la caja');
const vista = (await call('GET', '/pos/turno', null, C)).j;
const sobre = vista.sobres?.find((x) => x.entrenador === `Personal ${sfx}`);
check(sobre && sobre.montos.some((m) => m.metodo === 'efectivo' && m.moneda === 'USD' && m.monto === 62), 'la cajera ve el sobre del entrenador: $40 + $12 + $10 = $62 en efectivo', vista.sobres);
const turnoC = (await call('GET', `/caja/turnos/${vista.id}`, null, D)).j;
const efUsd = (turnoC.metodos ?? turnoC.turno?.metodos).find((f) => f.metodo === 'efectivo' && f.moneda === 'USD');
check(efUsd && efUsd.cobrado === 62 && efUsd.personalizados === 62 && efUsd.esperado === efUsd.fondo, 'el cuadre de su caja no espera ese dinero (esperado = solo el fondo)', efUsd);

console.log('\n── Quién pagó y quién no');
const tc = (await call('GET', `/personalizados?entrenadorId=${ent.id}`, null, C)).j;
const fila = (id) => tc.filas.find((f) => f.socioId === id);
check(fila(ana.id)?.estado === 'pagado' && fila(ana.id).pendientes.length === 2, 'Ana: pagado', fila(ana.id));
check(fila(beto.id)?.estado === 'debe' && /Debe/.test(fila(beto.id).estadoTexto), 'Beto: aparece debiendo', fila(beto.id));
check(fila(carla.id)?.estado === 'sin_pago' && fila(carla.id).estadoTexto === 'Nunca ha pagado personalizado', 'Carla: asignada, nunca ha pagado', fila(carla.id));
const re = tc.entrenadores.find((e) => e.id === ent.id);
check(re?.pagados === 1 && re.deben === 1 && re.sinPago === 1, 'resumen del entrenador: 1 pagado, 1 debe, 1 sin pagar', re);
check(tc.totales === null && !('porPagarTexto' in re) && !('cobradoMesTexto' in re), 'la cajera no ve totales de dinero (caja ciega)', re);
const td = (await call('GET', `/personalizados?entrenadorId=${ent.id}`, null, D)).j;
const rd = td.entrenadores.find((e) => e.id === ent.id);
check(td.totales && rd.cobradoMes > 0, 'el dueño ve lo cobrado en el mes', rd);

console.log('\n── Cuando el entrenador cobra, al cliente se le quita');
const nomina = async () => (await call('GET', `/entrenadores/nomina?desde=${sumarDias(hoy, -30)}&hasta=${hoy}`, null, D)).j.find((n) => n.id === ent.id);
const n1 = await nomina();
const esperado = Math.round((40 + 12) * 0.7 * t.usdCop);
check(n1?.personalizados.cantidad === 2 && n1.personalizados.retenidos === 1, 'entran los 2 de Ana; el de Beto se retiene porque debe', n1?.personalizados);
check(Math.abs(n1.personalizados.monto - esperado) <= 1 && n1.total === n1.personalizados.monto, `70% de $52 → COP ${esperado} (en la moneda de su pago)`, { monto: n1.personalizados.monto, esperado });
const pago = await call('POST', '/entrenadores/pagos', { entrenadorId: ent.id, desde: sumarDias(hoy, -30), hasta: hoy, metodo: 'efectivo' }, D);
check(pago.s === 201 && Math.abs(pago.j.total - esperado) <= 1, 'el entrenador cobra (aunque no tenga sueldo fijo, solo personalizados)', pago.j);
const hp = (await call('GET', `/entrenadores/pagos?entrenadorId=${ent.id}`, null, D)).j;
check(hp[0]?.personalizadosTexto && Math.abs(num(hp[0].personalizadosTexto) - esperado) <= 1, 'el historial muestra la parte de personalizados', hp[0]);
check((await nomina()).personalizados.cantidad === 0, 'ya cobrados: no vuelven a aparecer (nadie cobra dos veces)');
const anaTras = (await call('GET', `/personalizados?entrenadorId=${ent.id}`, null, C)).j.filas.find((f) => f.socioId === ana.id);
check(anaTras?.estado === 'sin_pago' && anaTras.estadoTexto === 'No ha pagado' && anaTras.pendientes.length === 0, 'Ana ya no tiene personalizado: "No ha pagado" hasta que pague uno nuevo', anaTras);
const idV1 = (await call('GET', `/caja/ventas?desde=${hoy}&hasta=${hoy}&buscar=${v1.j.numero}`, null, D)).j.find((v) => v.numero === v1.j.numero)?.id;
const an1 = await call('POST', `/caja/ventas/${idV1}/anular`, { motivo: 'Cliente se arrepintió' }, D);
check(an1.s === 409 && /ya se le pagó/.test(an1.j?.message), 'no se anula un ticket cuyo personalizado ya cobró el entrenador', { an1: an1.j, idV1 });
check((await call('POST', `/entrenadores/pagos/${pago.j.id}/anular`, { motivo: 'monto equivocado' }, D)).s === 200, 'se anula el pago al entrenador');
check((await nomina()).personalizados.cantidad === 2, 'sus personalizados vuelven a quedar por cobrar');
check((await call('GET', `/personalizados?entrenadorId=${ent.id}`, null, C)).j.filas.find((f) => f.socioId === ana.id)?.estado === 'pagado', 'y Ana vuelve a "pagado"');
const an2 = await call('POST', `/caja/ventas/${idV1}/anular`, { motivo: 'Cliente se arrepintió' }, D);
check(an2.s === 200, 'ahora sí se anula el primer ticket de Ana', an2.j);
const n3 = await nomina();
check(n3.personalizados.cantidad === 1 && Math.abs(n3.personalizados.monto - Math.round(12 * 0.7 * t.usdCop)) <= 1, 'el anulado ya no cuenta para el entrenador', n3.personalizados);
// Beto termina de pagar → su comisión se libera
const deudaB = (await call('GET', `/socios/${beto.id}`, null, C)).j.deudas[0];
const ab = await call('POST', '/pos/ventas', { socioId: beto.id, items: [{ tipo: 'abono', deudaId: deudaB.id, monto: Number(deudaB.saldo) }], pagos: [{ metodo: 'efectivo', moneda: deudaB.moneda, monto: Number(deudaB.saldo) }] }, C);
check(ab.s === 201, 'Beto abona lo que debía', ab.j);
const n4 = await nomina();
check(n4.personalizados.cantidad === 2 && n4.personalizados.retenidos === 0, 'al pagar completo, el de Beto entra al pago del entrenador', n4.personalizados);
check((await call('GET', `/personalizados?entrenadorId=${ent.id}`, null, C)).j.filas.find((f) => f.socioId === beto.id)?.estado === 'pagado', 'Beto pasa a "pagado"');
const sobre2 = (await call('GET', '/pos/turno', null, C)).j.sobres.find((x) => x.entrenador === `Personal ${sfx}`);
const usd2 = sobre2?.montos.filter((m) => m.metodo === 'efectivo').reduce((s, m) => s + m.monto, 0);
check(sobre2 && Math.abs(usd2 - (62 - 40) - Math.round(deudaB.saldo)) <= 2, 'el abono de Beto también va al sobre; lo del ticket anulado sale', sobre2);

console.log('\n── App del entrenador');
await call('PUT', `/entrenadores/${ent.id}/acceso`, { usuario: `pz${sfx}e`, password: 'clave123' }, D);
const E = (await call('POST', '/auth/login', { usuario: `pz${sfx}e`, password: 'clave123' })).j.token;
const mis = (await call('GET', '/coach/clientes', null, E)).j;
const anaC = mis.find((c) => c.id === ana.id);
check(anaC?.personalizado?.estado === 'pagado' && anaC.personalizado.pagados === 1 && !('hasta' in anaC.personalizado), 'en su app ve a Ana: pagado (sin fecha)', anaC?.personalizado);
check(mis.find((c) => c.id === carla.id)?.personalizado === null, 'Carla aparece sin personalizado');
const mp = (await call('GET', '/coach/personalizados', null, E)).j;
check(mp.filas.length >= 2 && mp.tarifa.mensual?.includes('40') && mp.tarifa.comision === 70, 've su lista de personalizados y sus precios', mp.tarifa);
check(mp.porCobrar.cantidad === 2 && num(mp.porCobrar.texto) > 0, `ve lo que le toca cuando cobre (${mp.porCobrar.texto})`, mp.porCobrar);
const ini = (await call('GET', '/coach/inicio', null, E)).j;
check(ini.personalizados?.pagados === 2 && ini.personalizados.sinPago >= 1, 'el inicio de su app resume quién pagó', ini.personalizados);
const pago2 = await call('POST', '/entrenadores/pagos', { entrenadorId: ent.id, desde: sumarDias(hoy, -30), hasta: hoy, metodo: 'efectivo' }, D);
check(pago2.s === 201, 'cobra otra vez');
const anaC2 = (await call('GET', '/coach/clientes', null, E)).j.find((c) => c.id === ana.id);
check(anaC2?.personalizado?.estado === 'sin_pago' && anaC2.alertas.some((a) => a.tipo === 'personalizado'), 'en su app Ana pasa a "No ha pagado" (con aviso)', anaC2?.personalizado);

console.log(`\n${ok} OK · ${fail} fallos`);
process.exit(fail ? 1 : 0);
