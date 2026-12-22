// Cierre del día en una sola hoja: todos los turnos juntos, por método, con lo que sobró o faltó.
// → node scripts/e2e-cierre-dia.mjs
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
const cajera = async (n) => {
  await call('POST', '/usuarios', { nombre: `${n} ${sfx}`, usuario: `${n.toLowerCase()}${sfx}`, rol: 'cajero', password: '1234' }, D);
  const t = (await call('POST', '/auth/login', { usuario: `${n.toLowerCase()}${sfx}`, password: '1234' })).j.token;
  await call('POST', '/pos/turno/abrir', {}, t);
  return t;
};
const ent = (await call('POST', '/entrenadores', { nombre: `Pz dia ${sfx}`, pin: '7711', pagoTipo: 'ninguno', pagoMoneda: 'COP', personalizadoPrecio: 100000, personalizadoSemanal: 25000, personalizadoMoneda: 'COP', personalizadoComision: 100 }, D)).j;
const vender = async (t, pagos) => {
  const s = (await call('POST', '/socios', { nombre: 'Dia', apellido: `${sfx} ${Math.random().toString(36).slice(2, 6)}`, telefono: '04141112255', cedula: `V${String(Date.now()).slice(-8)}` }, t)).j;
  return call('POST', '/pos/ventas', { socioId: s.id, items: [{ tipo: 'personalizado', entrenadorId: ent.id, periodo: 'semanas', cantidad: 1 }], pagos }, t);
};

console.log('\n── Dos cajeras en el día');
const A = await cajera('Ana');
const B2 = await cajera('Bea');
check((await vender(A, [{ metodo: 'efectivo', moneda: 'COP', monto: 25000 }])).s === 201, 'Ana cobra 25.000 en efectivo');
await vender(A, [{ metodo: 'bancolombia', moneda: 'COP', monto: 25000, referencia: `bc${sfx}` }]);
await call('POST', '/pos/movimientos', { tipo: 'egreso', categoria: 'Proveedores', concepto: `Botellones ${sfx}`, metodo: 'efectivo', moneda: 'COP', monto: 10000 }, A);
await vender(B2, [{ metodo: 'efectivo', moneda: 'COP', monto: 25000 }]);
await vender(B2, [{ metodo: 'bancolombia', moneda: 'COP', monto: 25000, referencia: `bd${sfx}` }]);

const antes = (await call('GET', `/caja/dia?fecha=${hoy}`, null, D)).j;
check(antes.abiertos.includes(`Ana ${sfx}`) && antes.abiertos.includes(`Bea ${sfx}`), 'con los turnos abiertos la hoja los marca como abiertos');
const efeAntes = antes.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
check(efeAntes && efeAntes.pendiente >= 40000, 'lo de los turnos abiertos queda como pendiente de contar', efeAntes);

// Ana entrega exacto; a Bea le faltan 5.000 en efectivo y entrega 2.000 de más en Bancolombia
const efeDe = async (n) => {
  const t = (await call('GET', `/caja/turnos/${antes.turnos.find((x) => x.cajero === `${n} ${sfx}`).id}`, null, D)).j;
  return t.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
};
const efA = await efeDe('Ana');
check(efA.personalizados === 25000 && efA.esperado === efA.fondo - 10000, 'el personalizado se aparta (no se espera) y el gasto de 10.000 resta del efectivo de Ana', efA);
const efB = await efeDe('Bea');
// Los personalizados no se declaran: van en el sobre del entrenador
await call('POST', '/pos/turno/cerrar', { declaraciones: [{ metodo: 'efectivo', moneda: 'COP', monto: efA.esperado }] }, A);
await call('POST', '/pos/turno/cerrar', { declaraciones: [{ metodo: 'efectivo', moneda: 'COP', monto: efB.esperado - 5000 }, { metodo: 'bancolombia', moneda: 'COP', monto: 2000 }] }, B2);

console.log('\n── La hoja del día');
const c = (await call('GET', `/caja/dia?fecha=${hoy}`, null, D)).j;
const ta = c.turnos.find((t) => t.cajero === `Ana ${sfx}`);
const tb = c.turnos.find((t) => t.cajero === `Bea ${sfx}`);
check(ta?.diferencia === 0 && ta.declaro, 'Ana cuadró', ta);
check(tb?.diferencia === -3000, 'a Bea le faltaron 3.000 en total (−5.000 efectivo, +2.000 Bancolombia)', tb);
const efe = c.metodos.find((m) => m.metodo === 'efectivo' && m.moneda === 'COP');
const bc = c.metodos.find((m) => m.metodo === 'bancolombia' && m.moneda === 'COP');
check(efe.diferencia - efeAntes.diferencia === -5000, 'efectivo pesos: faltaron 5.000 en el día', { efe, efeAntes });
const bcAntes = antes.metodos.find((m) => m.metodo === 'bancolombia' && m.moneda === 'COP') ?? { diferencia: 0 };
check(bc.diferencia - bcAntes.diferencia === 2000, 'Bancolombia: sobraron 2.000', bc);
check(c.gastos.some((g) => g.concepto === `Botellones ${sfx}` && g.monto === 10000 && g.usuario === `Ana ${sfx}`), 'el gasto sale con quién lo hizo');
const sumaTurnos = c.turnos.filter((t) => t.diferencia !== null).reduce((s, t) => s + t.diferencia, 0);
check(Math.abs(sumaTurnos - c.totales.diferenciaRef) < 1, 'el resultado del día es la suma de los turnos', { sumaTurnos, tot: c.totales.diferenciaRef });
const sumaMetodos = c.metodos.reduce((s, m) => s + m.diferenciaRef, 0);
check(Math.abs(sumaMetodos - c.totales.diferenciaRef) < 1, 'y también la suma de los métodos');
check(!c.ventas.lineas.some((l) => l.tipo === 'personalizado'), 'los personalizados no entran a lo vendido del cierre', c.ventas.lineas);
check(c.personalizados.cantidad >= 4 && c.personalizados.apartadoRef >= 100000, 'solo sale el aviso: cuánto de personalizados se apartó', c.personalizados);
const sobre = c.personalizados.sobres.find((x) => x.entrenador === `Pz dia ${sfx}`);
const de = (m) => sobre?.montos.find((x) => x.metodo === m && x.moneda === 'COP')?.monto;
check(de('efectivo') === 50000 && de('bancolombia') === 50000, 'el sobre del entrenador: 50.000 en efectivo y 50.000 en Bancolombia', sobre);
check(!c.abiertos.includes(`Ana ${sfx}`) && !c.abiertos.includes(`Bea ${sfx}`), 'ya no salen como abiertas');
check(c.porMoneda.some((x) => x.moneda === 'COP'), 'totales por moneda');

console.log('\n── Permisos');
check((await call('GET', `/caja/dia?fecha=${hoy}`, null, A)).s === 403, 'la cajera no ve la hoja del día');
const w = await call('POST', '/caja/dia/whatsapp', { fecha: hoy }, D);
check(w.s === 400 && /WhatsApp/.test(w.j?.message), 'sin WhatsApp conectado avisa claro', w.j);

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
