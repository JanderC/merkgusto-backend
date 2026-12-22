// Rendimiento: crecimiento mes a mes, líneas de negocio, clientes y proyección.
// → node scripts/e2e-rendimiento.mjs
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
const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
await call('POST', '/usuarios', { nombre: `Caja rd ${sfx}`, usuario: `rd${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `rd${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const cat = (await call('GET', '/pos/catalogo', null, C)).j;
const plan = cat.planes.find((p) => p.moneda === 'COP' && Number(p.precio) > 0) ?? cat.planes[0];

console.log('\n── Antes de vender');
const t0 = Date.now();
const a = await call('GET', '/dashboard/rendimiento', null, D);
check(a.s === 200, 'responde', a.j);
console.log(`     (tardó ${Date.now() - t0} ms)`);
const A = a.j;
check(A.meses.length >= 1 && A.meses[A.meses.length - 1].parcial === true, 'el último mes es el actual (va hasta hoy)');
check(A.meses.every((m, i) => i === 0 || m.mes > A.meses[i - 1].mes), 'meses en orden');
const sumaLineas = (m) => m.lineas.planes + m.lineas.productos + m.lineas.clases + m.lineas.abonos + m.lineas.otros + m.lineas.fiado;
check(A.meses.every((m) => Math.abs(sumaLineas(m) - m.entro) <= 1), 'lo que entró es la suma de sus líneas (con lo fiado restando)', A.meses.map((m) => [m.mes, m.entro, sumaLineas(m)]));
check(A.actual.proyeccion.entro >= A.actual.entro, 'la proyección del mes es al menos lo que va');
check(typeof A.actual.vsMesAnterior.entro === 'number' && 'varEntro' in A.actual.vsMesAnterior, 'compara contra el mismo corte del mes anterior');

console.log('\n── Vendo un plan a un cliente nuevo');
const s = (await call('POST', '/socios', { nombre: 'Rend', apellido: `Prueba ${sfx}`, telefono: '04141112255', cedula: `V${String(Date.now()).slice(-8)}` }, C)).j;
const v = await call('POST', '/pos/ventas', { socioId: s.id, items: [{ tipo: 'membresia', id: plan.id }], pagos: [{ metodo: 'efectivo', moneda: plan.moneda, monto: Number(plan.precio) }] }, C);
check(v.s === 201, `vende ${plan.nombre}`, v.j);
const B2 = (await call('GET', '/dashboard/rendimiento', null, D)).j;
const pa = A.actual;
const pb = B2.actual;
const precioRef = v.j.totalRef ?? Number(plan.precio);
check(Math.abs(pb.entro - pa.entro - precioRef) < 2, 'lo que entró este mes sube lo del plan', { antes: pa.entro, despues: pb.entro, precioRef });
check(Math.abs(pb.lineas.planes - pa.lineas.planes - precioRef) < 2, 'y la línea de planes');
check(pb.clientes.nuevos === pa.clientes.nuevos + 1, 'un cliente nuevo más');
check(pb.clientes.activos === pa.clientes.activos + 1, 'un cliente activo más');
check(pb.planesVendidos === pa.planesVendidos + 1, 'un plan vendido más');
check(pb.topPlanes.length > 0, 'planes más vendidos');

console.log('\n── Parámetros y permisos');
check((await call('GET', '/dashboard/rendimiento?meses=3', null, D)).j.meses.length <= 3, 'se puede pedir menos meses');
check((await call('GET', '/dashboard/rendimiento?meses=100', null, D)).s === 400, 'no deja pedir más de 24 meses');
check((await call('GET', '/dashboard/rendimiento', null, C)).s === 403, 'la cajera no lo ve');

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
