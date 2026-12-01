// Candado de la caja: un vuelto absurdo (monto mal escrito) no se cobra; un billete grande sí.
// Caso real: ticket #510 → 76.451.520 Bs escritos en vez de 25.806,46. → node scripts/e2e-candado.mjs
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
await call('POST', '/usuarios', { nombre: `Caja ca ${sfx}`, usuario: `ca${sfx}`, rol: 'cajero', password: '1234' }, D);
const C = (await call('POST', '/auth/login', { usuario: `ca${sfx}`, password: '1234' })).j.token;
await call('POST', '/pos/turno/abrir', {}, C);
const cat = (await call('GET', '/pos/catalogo', null, C)).j;
const t = cat.tasas;
const socio = (await call('POST', '/socios', { nombre: 'Corrado', apellido: `Ca ${sfx}`, telefono: '04141112233', cedula: `V${String(Date.now()).slice(-8)}` }, C)).j;
const plan = cat.planes.find((p) => p.personas === 1 && p.accesoLector && p.moneda === 'COP');
const precio = Number(plan.precio);
const enBs = Math.round((precio / t.vesCop) * 100) / 100;
const vuelto = (pagado, moneda) => ({ metodo: 'efectivo', moneda: 'COP', monto: Math.round(moneda === 'VES' ? pagado * t.vesCop - precio : pagado - precio) });

console.log('\n── Monto mal escrito');
const mal = await call('POST', '/pos/ventas', { socioId: socio.id, items: [{ tipo: 'membresia', id: plan.id }], pagos: [{ metodo: 'efectivo', moneda: 'VES', monto: 76451520 }], vuelto: vuelto(76451520, 'VES') }, C);
check(mal.s === 400 && /Revisa el monto recibido/.test(mal.j?.message), 'el caso del #510 (76.451.520 Bs) ya no se puede cobrar', mal.j);
const bien = await call('POST', '/pos/ventas', { socioId: socio.id, items: [{ tipo: 'membresia', id: plan.id }], pagos: [{ metodo: 'efectivo', moneda: 'VES', monto: enBs }] }, C);
check(bien.s === 201, `con el monto correcto (${enBs} Bs) cobra normal`, bien.j);

console.log('\n── Billete grande (vuelto real)');
const prod = cat.productos.find((p) => p.moneda === 'COP' && Number(p.precio) <= 10000 && (!p.controlaStock || p.stock > 0));
if (prod) {
  const vb = await call('POST', '/pos/ventas', { socioId: null, items: [{ tipo: 'producto', id: prod.id, cantidad: 1 }], pagos: [{ metodo: 'efectivo', moneda: 'COP', monto: 100000 }], vuelto: { metodo: 'efectivo', moneda: 'COP', monto: 100000 - Number(prod.precio) } }, C);
  check(vb.s === 201, `un ${prod.nombre} pagado con un billete de 100.000 sí se cobra (vuelto real)`, vb.j);
}

console.log(`\n${ok} OK · ${fail} fallas`);
process.exit(fail ? 1 : 0);
