// Análisis de inventario: costo que sube (con precio sugerido), vencimientos, merma aparte de faltantes,
// margen por producto y sugerencia de pedido. → node scripts/e2e-analisis-inventario.mjs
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
const sfx = Date.now().toString(36).slice(-5);
const D = (await call('POST', '/auth/login', { usuario: 'dueno', password: 'Merkgusto2026*' })).j.token;
const hoyD = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
const enDias = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });

console.log('\n── Factura con vencimiento');
const c1 = await call('POST', '/inventario/compras', { moneda: 'COP', items: [{ nuevo: { nombre: `Proteína ${sfx}`, categoria: 'Suplementos', moneda: 'COP' }, cantidad: 10, costoUnitario: 10000, precioVenta: 15000, vence: enDias(10) }], pago: { metodo: 'efectivo' } }, D);
check(c1.s === 201 && c1.j.subieron.length === 0, 'carga la proteína con vencimiento en 10 días', c1.j);
const pid = c1.j.productos[0].id;
const al = (await call('GET', '/inventario/alertas', null, D)).j;
check(al.some((a) => a.productoId === pid && a.dias === 10 && /Vence en 10/.test(a.texto)), 'la campanita avisa que vence en 10 días', al.filter((a) => a.productoId === pid));

console.log('\n── El proveedor sube el costo');
const c2 = await call('POST', '/inventario/compras', { moneda: 'COP', items: [{ productoId: pid, cantidad: 5, costoUnitario: 12000 }], pago: { metodo: 'efectivo' } }, D);
const sub = c2.j.subieron?.[0];
check(c2.s === 201 && sub?.pct === 20 && sub.sugerido === 18000, 'avisa +20% y sugiere COP 18.000 para mantener el margen (33%)', c2.j);
const av = (await call('GET', '/avisos', null, D)).j;
check(av.some((a) => a.titulo.includes(`Proteína ${sfx}`) && /Subió el costo/.test(a.titulo)), 'queda el aviso en la campanita', av.slice(0, 2));

console.log('\n── Ventas, merma y conteo');
await call('POST', '/pos/turno/abrir', {}, D);
const v = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'producto', id: pid, cantidad: 8 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 120000 }] }, D);
check(v.s === 201, 'vende 8', v.j);
const sal = await call('POST', `/productos/${pid}/entrada`, { cantidad: -1, motivo: 'Se rompió el tarro' }, D);
check(sal.s === 200 && sal.j.stock === 6, 'salida por rotura (merma): quedan 6', sal.j?.stock);
const aj = await call('POST', `/productos/${pid}/ajuste`, { contado: 5, motivo: 'Conteo de fin de mes' }, D);
check(aj.s === 200, 'conteo: en el estante hay 5 (falta 1)', aj.j);

console.log('\n── Análisis');
const a = (await call('GET', '/inventario/analisis', null, D)).j;
const p = a.productos.find((x) => x.id === pid);
check(p && p.vendidas === 8 && p.margen !== null && p.costoSubio?.pct === 20 && p.costoSubio.precioBajo === true, 'margen por producto y costo que subió con precio bajo', p);
check(p.porSemana === 2 && p.pedir === 4, `sugerencia de pedido: vende 2/semana, hay 5 (mínimo 5) → pedir 4 (2 semanas + mínimo)`, p);
check(a.merma.lista.some((m) => m.productoId === pid && m.cantidad === -1 && /rompió/.test(m.motivo)), 'la rotura cuenta como merma', a.merma.lista.slice(0, 2));
check(a.faltantes.lista.some((m) => m.productoId === pid && m.cantidad === -1), 'lo que faltó en el conteo va aparte (faltantes)', a.faltantes.lista.slice(0, 2));
check(a.vencimientos.some((x) => x.productoId === pid && x.lote === 10), 'el lote aparece en vencimientos', a.vencimientos.slice(0, 2));
check(a.resumen.costoSubio >= 1 && a.resumen.vencen >= 1, 'el resumen cuenta costos que subieron y lotes por vencer', a.resumen);

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
