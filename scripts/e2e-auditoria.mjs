// Correr días de una membresía y módulo de Auditoría (quién hizo qué).
// Corre contra PRUEBAS (puerto 5051, BD merkgusto_test) → node scripts/e2e-auditoria.mjs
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
const sumarDias = (f, n) => {
  const [y, m, dd] = f.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, dd));
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
await call('POST', '/usuarios', { nombre: `Recepción Au ${sfx}`, usuario: `au${sfx}`, rol: 'cajero', password: '1234' }, D);
await call('POST', '/usuarios', { nombre: `Admin Au ${sfx}`, usuario: `aa${sfx}`, rol: 'admin_caja', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `au${sfx}`, password: '1234' })).j.token;
const A = (await call('POST', '/auth/login', { usuario: `aa${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const ced = String(Date.now()).slice(-8);
const socio = (await call('POST', '/socios', { nombre: 'Marta', apellido: `Au ${sfx}`, telefono: '04141112233', cedula: `V${ced}` }, C)).j;
const cat = (await call('GET', '/pos/catalogo', null, C)).j;
const plan = cat.planes.find((p) => p.personas === 1 && p.tipoDuracion === 'meses');
const pagar = (desde) => call('POST', '/pos/ventas', { socioId: socio.id, items: [{ tipo: 'membresia', id: plan.id, ...(desde && { desde }) }], pagos: [{ metodo: 'efectivo', moneda: plan.moneda, monto: Number(plan.precio) }] }, C);
await pagar();
await pagar('continuar'); // renovación ya pagada (empieza cuando vence la primera)
let det = (await call('GET', `/socios/${socio.id}`, null, D)).j;
const [m2, m1] = det.membresias; // ordenadas por vencimiento desc
check(m1 && m2 && m2.fechaInicio > m1.fechaFin, 'Marta tiene su mes y la renovación ya pagada', det.membresias.map((m) => [m.fechaInicio, m.fechaFin]));

console.log('\n── Correr días');
check((await call('POST', `/socios/${socio.id}/membresias/${m1.id}/correr`, { dias: 3, motivo: 'cerramos 3 días' }, C)).s === 403, 'la recepción no puede correr días');
check((await call('POST', `/socios/${socio.id}/membresias/${m1.id}/correr`, { dias: 3, motivo: '' }, A)).s === 400, 'pide motivo');
const c1 = await call('POST', `/socios/${socio.id}/membresias/${m1.id}/correr`, { dias: 3, soloFin: true, motivo: 'cerramos 3 días por mantenimiento' }, A);
check(c1.s === 200 && c1.j.fechaFin === sumarDias(m1.fechaFin, 3) && c1.j.fechaInicio === m1.fechaInicio, '+3 días al vencimiento', c1.j);
check(c1.j.renovacionesCorridas === 1, 'la renovación ya pagada también se corre 3 días (no se encima)', c1.j);
det = (await call('GET', `/socios/${socio.id}`, null, D)).j;
const r2 = det.membresias.find((m) => m.id === m2.id);
check(r2.fechaInicio === sumarDias(m2.fechaInicio, 3) && r2.fechaFin === sumarDias(m2.fechaFin, 3), 'la renovación quedó corrida', r2);
check(det.vigencia.hasta === r2.fechaFin, 'la vigencia (y el lector) usan las fechas nuevas', det.vigencia);
const c2 = await call('POST', `/socios/${socio.id}/membresias/${m1.id}/correr`, { dias: -1, soloFin: false, motivo: 'empezó un día antes' }, D);
check(c2.s === 200 && c2.j.fechaInicio === sumarDias(m1.fechaInicio, -1), 'el dueño corre toda la membresía −1 día', c2.j);
check((await call('POST', `/socios/${socio.id}/membresias/${m1.id}/correr`, { dias: -60, soloFin: true, motivo: 'error' }, D)).s === 400, 'no deja que termine antes de empezar');

console.log('\n── Auditoría');
check((await call('GET', '/auditoria', null, C)).s === 403 && (await call('GET', '/auditoria', null, A)).s === 403, 'solo el dueño ve la auditoría');
await call('PUT', `/socios/${socio.id}`, { telefono: '04249998877' }, C);
const au = (await call('GET', `/auditoria?socioId=${socio.id}`, null, D)).j;
check(au.total >= 3, 'del cliente aparecen sus cambios', au.total);
const corr = au.filas.find((f) => f.accion === 'membresia.dias_corridos' && f.detalle.dias === 3);
check(corr && corr.usuario === `Admin Au ${sfx}` && /Corrió \+3 día\(s\) la membresía de Marta/.test(corr.texto) && /mantenimiento/.test(corr.texto), 'dice quién corrió los días, a quién y por qué', corr);
const edit = au.filas.find((f) => f.accion === 'socio.editado');
check(edit && edit.usuario === `Recepción Au ${sfx}` && /teléfono/.test(edit.texto), 'también quién editó el teléfono', edit);
const porUsuario = (await call('GET', `/auditoria?usuarioId=${encodeURIComponent((await call('GET', '/auditoria', null, D)).j.usuarios.find((u) => u.nombre === `Admin Au ${sfx}`).id)}`, null, D)).j;
check(porUsuario.filas.length >= 1 && porUsuario.filas.every((f) => f.usuario === `Admin Au ${sfx}`), 'filtra por persona');
const porGrupo = (await call('GET', '/auditoria?grupo=Membresías&porPagina=20', null, D)).j;
check(porGrupo.filas.every((f) => f.grupo === 'Membresías'), 'filtra por tipo');
const busca = (await call('GET', `/auditoria?buscar=${encodeURIComponent('marta au ' + sfx)}`, null, D)).j;
check(busca.total >= 3, 'busca por nombre del cliente', busca.total);

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
