// Clases: la mitad (o el % de la clase) es del profesor y la otra del gimnasio. → node scripts/e2e-clases-reparto.mjs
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
const manana = (() => {
  const x = new Date(d.getTime() + 86_400_000);
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
})();
const cerca = (a, b, tol = 2) => Math.abs(Number(a) - Number(b)) <= tol;

const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
await call('POST', '/usuarios', { nombre: `Caja cr ${sfx}`, usuario: `cr${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `cr${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const ced = String(Date.now()).slice(-8);
const nuevoSocio = async (n, i) => (await call('POST', '/socios', { nombre: n, apellido: `Cr ${sfx}`, telefono: '04141112233', cedula: `V${Number(ced) + i}` }, C)).j;
const fin = async () => (await call('GET', `/finanzas/resumen?desde=${hoy}&hasta=${hoy}`, null, D)).j;
const prof = (await call('POST', '/entrenadores', { nombre: `Profe ${sfx}`, pin: '7711', pagoTipo: 'ninguno', pagoMoneda: 'COP' }, D)).j;
const cobrar = (socioId, claseId, monto) => call('POST', '/pos/ventas', { socioId, items: [{ tipo: 'clase', claseId }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto }] }, C);

console.log('\n── Mitad para el profesor');
const cl = (await call('POST', '/clases', { nombre: `Bailoterapia ${sfx}`, fecha: manana, hora: '19:00', precio: 10000, moneda: 'COP', entrenadorId: prof.id }, C)).j;
check(Number(cl.pctEntrenador) === 50, 'por defecto el 50% es del profesor', cl.pctEntrenador);
const f0 = await fin();
const v1 = await cobrar((await nuevoSocio('Ana', 1)).id, cl.id, 10000);
check(v1.s === 201, 'se cobra la clase a 10.000');
const f1 = await fin();
check(cerca(f1.totales.cobrado - f0.totales.cobrado, 5000), 'al gimnasio solo le entran 5.000', [f0.totales.cobrado, f1.totales.cobrado]);
check(cerca(f1.entrenadores.cobrado - f0.entrenadores.cobrado, 5000), 'los otros 5.000 son del profesor', [f0.entrenadores, f1.entrenadores]);

const cl70 = (await call('POST', '/clases', { nombre: `Spinning ${sfx}`, fecha: manana, hora: '20:00', precio: 10000, moneda: 'COP', entrenadorId: prof.id, pctEntrenador: 70 }, C)).j;
await cobrar((await nuevoSocio('Beto', 2)).id, cl70.id, 10000);
const f2 = await fin();
check(cerca(f2.totales.cobrado - f1.totales.cobrado, 3000) && cerca(f2.entrenadores.cobrado - f1.entrenadores.cobrado, 7000), 'con 70% para el profesor: 3.000 gimnasio, 7.000 profesor');

const sinProfe = (await call('POST', '/clases', { nombre: `Libre ${sfx}`, fecha: manana, hora: '21:00', precio: 10000, moneda: 'COP' }, C)).j;
await cobrar((await nuevoSocio('Caro', 3)).id, sinProfe.id, 10000);
const f3 = await fin();
check(cerca(f3.totales.cobrado - f2.totales.cobrado, 10000), 'sin profesor asignado, todo es del gimnasio');

console.log('\n── Pago al profesor');
const nom = (await call('GET', `/entrenadores/nomina?desde=${hoy}&hasta=${hoy}`, null, D)).j;
const filaP = (Array.isArray(nom) ? nom : nom.filas ?? []).find((n) => n.id === prof.id);
check(filaP?.clasesCobradas?.cantidad === 2 && cerca(filaP.clasesCobradas.monto, 12000) && cerca(filaP.total, 12000), 'en Pagos le salen 2 clases: 5.000 + 7.000 = 12.000', filaP?.clasesCobradas);
const fa = await fin();
const pago = await call('POST', '/entrenadores/pagos', { entrenadorId: prof.id, desde: hoy, hasta: hoy, metodo: 'efectivo' }, D);
check(pago.s === 201 || pago.s === 200, 'se le paga al profesor', pago.j);
const fb = await fin();
check(cerca(fb.totales.egresos, fa.totales.egresos), 'la entrega de clases no es gasto del gimnasio', [fa.totales.egresos, fb.totales.egresos]);
check(fb.categorias.some((c) => c.categoria === 'Entrega de clases' && c.deEntrenadores), 'queda como "Entrega de clases"');
check(cerca(fb.totales.utilidad, fa.totales.utilidad), 'la utilidad del gimnasio no cambia');
const vent = (await call('GET', `/caja/ventas?desde=${hoy}&hasta=${hoy}`, null, D)).j;
const lista = Array.isArray(vent) ? vent : (vent.ventas ?? vent.filas ?? []);
const vAna = lista.find((v) => v.numero === v1.j.numero);
check((await call('POST', `/caja/ventas/${vAna.id}/anular`, { motivo: 'prueba' }, D)).s === 409, 'no se anula un ticket cuya clase ya se le pagó al profesor');
check((await call('POST', `/entrenadores/pagos/${pago.j.id}/anular`, { motivo: 'prueba' }, D)).s === 200, 'se anula el pago');
const nom2 = (await call('GET', `/entrenadores/nomina?desde=${hoy}&hasta=${hoy}`, null, D)).j;
check((Array.isArray(nom2) ? nom2 : nom2.filas ?? []).find((n) => n.id === prof.id)?.clasesCobradas?.cantidad === 2, 'y sus clases vuelven a quedar por pagar');
check((await call('POST', `/caja/ventas/${vAna.id}/anular`, { motivo: 'prueba' }, D)).s === 200, 'ahora sí se puede anular el ticket');

console.log('\n── Vendida sin cliente (como un producto)');
const sueltaCl = (await call('POST', '/clases', { nombre: `Zumba ${sfx}`, fecha: manana, hora: '18:00', precio: 8000, moneda: 'COP', entrenadorId: prof.id, cupo: 5 }, C)).j;
const fs0 = await fin();
const vs = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'clase', claseId: sueltaCl.id, cantidad: 3 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 24000 }] }, C);
check(vs.s === 201 && vs.j.clases?.[0]?.personas === 3, 'se venden 3 cupos de Zumba sin cliente (24.000)', vs.j);
const fs1 = await fin();
check(cerca(fs1.totales.cobrado - fs0.totales.cobrado, 12000) && cerca(fs1.entrenadores.cobrado - fs0.entrenadores.cobrado, 12000), 'también se reparte: 12.000 gimnasio y 12.000 profesor');
let detZ = (await call('GET', `/clases/${sueltaCl.id}`, null, C)).j;
check(detZ.ventasClase?.vendidas === 3 && detZ.ventasClase.sinNombre === 3 && detZ.ventasClase.personas === 3, 'en la clase sale: 3 vendidas, 3 personas, 3 sin nombre', detZ.ventasClase);
await cobrar((await nuevoSocio('Dani', 4)).id, sueltaCl.id, 8000);
detZ = (await call('GET', `/clases/${sueltaCl.id}`, null, C)).j;
check(detZ.ventasClase.vendidas === 4 && detZ.ventasClase.conNombre === 1 && detZ.ventasClase.personas === 4, 'con una más a nombre de Dani: 4 vendidas, 4 personas', detZ.ventasClase);
const lleno = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'clase', claseId: sueltaCl.id, cantidad: 2 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 16000 }] }, C);
check(lleno.s === 409 && /solo quedan 1/.test(lleno.j?.message), 'el cupo se respeta (quedaba 1, no deja vender 2)', lleno.j);
const nomZ = (await call('GET', `/entrenadores/nomina?desde=${hoy}&hasta=${hoy}`, null, D)).j;
const fz = (Array.isArray(nomZ) ? nomZ : nomZ.filas ?? []).find((n) => n.id === prof.id);
check(fz.clasesCobradas.detalle.filter((x) => x.cliente === 'Sin nombre').length === 3, 'al profesor le salen las 3 sin nombre en su pago', fz.clasesCobradas.detalle);
const vent2 = (await call('GET', `/caja/ventas?desde=${hoy}&hasta=${hoy}`, null, D)).j;
const vS = (Array.isArray(vent2) ? vent2 : (vent2.ventas ?? vent2.filas ?? [])).find((v) => v.numero === vs.j.numero);
check((await call('POST', `/caja/ventas/${vS.id}/anular`, { motivo: 'prueba' }, D)).s === 200, 'se anula la venta sin cliente');
detZ = (await call('GET', `/clases/${sueltaCl.id}`, null, C)).j;
check(detZ.ventasClase.sinNombre === 0 && detZ.ventasClase.personas === 1, 'y se liberan los 3 cupos', detZ.ventasClase);

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
