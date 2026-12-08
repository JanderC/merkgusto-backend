// La puerta solo se abre cuando alguien pagó (día / rutina / clase), y por motivo solo administración.
// → node scripts/e2e-puerta.mjs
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
const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
await call('POST', '/usuarios', { nombre: `Caja pu ${sfx}`, usuario: `pu${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `pu${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const cat = (await call('GET', '/pos/catalogo', null, C)).j;
const dia = cat.planes.find((p) => !p.accesoLector && p.personas === 1 && p.tipoDuracion === 'dias' && p.cantidad === 1);
const mensual = cat.planes.find((p) => p.accesoLector && p.personas === 1 && p.tipoDuracion === 'meses');

console.log('\n── Sin cobro no se abre');
const m1 = await call('POST', '/lector/abrir-puerta', { motivo: 'Rutina' }, C);
check(m1.s === 400 && /se abre al cobrar/.test(m1.j?.message), 'la recepción ya no puede abrir "por rutina" sin cobrar', m1.j);
check((await call('POST', '/lector/abrir-puerta', { motivo: 'Técnico del aire' }, D)).s === 200, 'el dueño sí puede abrir por motivo (queda en auditoría)');

console.log('\n── Con un día pagado');
const vDia = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'membresia', id: dia.id }], pagos: [{ metodo: 'efectivo', moneda: dia.moneda, monto: Number(dia.precio) }] }, C);
check(vDia.s === 201 && vDia.j.id, 'se cobra un día sin cliente', vDia.j);
const t1 = (await call('GET', '/lector/puerta/tickets', null, C)).j.find((t) => t.id === vDia.j.id);
check(t1?.personas === 1 && t1.quedan === 1, 'aparece en los tickets que abren la puerta (1 persona)', t1);
check((await call('POST', '/lector/abrir-puerta', { ventaId: vDia.j.id }, C)).s === 200, 'con ese ticket la recepción abre la puerta');
const otra = await call('POST', '/lector/abrir-puerta', { ventaId: vDia.j.id }, C);
check(otra.s === 400 && /ya se abrió/.test(otra.j?.message), 'no se puede abrir dos veces con el mismo día', otra.j);

console.log('\n── Con clases pagadas');
const cl = (await call('POST', '/clases', { nombre: `Baile ${sfx}`, fecha: hoy, hora: '23:30', precio: 10000, moneda: 'COP' }, C)).j;
const vCl = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'clase', claseId: cl.id, cantidad: 2 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 20000 }] }, C);
check(vCl.s === 201, 'se cobran 2 personas de una clase');
check((await call('POST', '/lector/abrir-puerta', { ventaId: vCl.j.id }, C)).s === 200 && (await call('POST', '/lector/abrir-puerta', { ventaId: vCl.j.id }, C)).s === 200, 'abre 2 veces (una por persona)');
check((await call('POST', '/lector/abrir-puerta', { ventaId: vCl.j.id }, C)).s === 400, 'la tercera no');

console.log('\n── Clase "con rostro" no abre por ticket; personalizado sí');
const clR = (await call('POST', '/clases', { nombre: `Rostro ${sfx}`, fecha: hoy, hora: '23:45', precio: 10000, moneda: 'COP', abrePuerta: false }, C)).j;
check(clR.abrePuerta === false, 'una clase se puede marcar "entra con rostro"', clR.abrePuerta);
const vR = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'clase', claseId: clR.id }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 10000 }] }, C);
check((await call('POST', '/lector/abrir-puerta', { ventaId: vR.j.id }, C)).s === 400, 'esa clase no abre por ticket');
const ent = cat.entrenadores?.[0];
if (ent) {
  const sp = (await call('POST', '/socios', { nombre: 'Pz', apellido: `Pu ${sfx}`, telefono: '04141112233', cedula: `V${String(Date.now()).slice(-7)}9` }, C)).j;
  const t = ent.tarifas?.find((x) => x.periodo === 'meses') ?? { precio: ent.mensual };
  const vP = await call('POST', '/pos/ventas', { socioId: sp.id, items: [{ tipo: 'personalizado', entrenadorId: ent.id, periodo: 'meses', cantidad: 1 }], pagos: [{ metodo: 'efectivo', moneda: ent.moneda, monto: t.precio }] }, C);
  check(vP.s === 201 && (await call('POST', '/lector/abrir-puerta', { ventaId: vP.j.id }, C)).s === 200, 'el personalizado pagado abre la puerta (no necesita rostro)', vP.j);
}

console.log('\n── Una mensualidad no abre por ticket (entra con su rostro)');
const soc = (await call('POST', '/socios', { nombre: 'Lu', apellido: `Pu ${sfx}`, telefono: '04141112233', cedula: `V${String(Date.now()).slice(-8)}` }, C)).j;
const vM = await call('POST', '/pos/ventas', { socioId: soc.id, items: [{ tipo: 'membresia', id: mensual.id }], pagos: [{ metodo: 'efectivo', moneda: mensual.moneda, monto: Number(mensual.precio) }] }, C);
check((await call('POST', '/lector/abrir-puerta', { ventaId: vM.j.id }, C)).s === 400, 'el ticket de una mensualidad no abre la puerta');

const aud = (await call('GET', '/auditoria?grupo=&buscar=puerta&porPagina=20', null, D)).j;
check(aud.filas.some((f) => f.accion === 'puerta.abierta' && f.detalle.ventaId === vDia.j.id), 'cada apertura queda en la auditoría con su ticket');

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
