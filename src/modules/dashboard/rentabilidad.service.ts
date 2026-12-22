/**
 * ¿Es rentable el negocio? Lo que REALMENTE le entró al gimnasio en un periodo y lo que le quedó:
 *  • Entró: planes + productos + su parte de las clases (la otra es del profesor) + abonos + otros ingresos.
 *    Los personalizados son de los entrenadores: no cuentan.
 *  • Se va: el costo de los productos vendidos y los gastos (sin compras de mercancía, que es inventario,
 *    y sin las entregas a entrenadores, que son su dinero).
 *  • Utilidad = lo que entró − costo de lo vendido − gastos; y la utilidad de cada producto.
 *  • Devoluciones: no son gasto. El dinero devuelto resta de lo que entró y de lo vendido del producto;
 *    si volvió al estante también se quita su costo (si quedó como merma, el costo se pierde).
 * Fechas en hora de Venezuela.
 */
import { sql } from 'kysely';
import { db } from '../../db/index.js';
import type { Moneda } from '../../db/types.js';
import { convertir, MONEDA_REF, redondear, type Tasas } from '../../lib/monedas.js';
import { CATEGORIA_DEVOLUCION } from '../caja/devoluciones.service.js';
import { CATEGORIA_ENTREGA_CLASES } from '../clases/clases-cobro.js';
import { CATEGORIA_PAGO_ENTRENADOR } from '../entrenadores/adelantos.service.js';
import { CATEGORIA_COMPRAS } from '../inventario/inventario.service.js';
import { pzCobrado } from '../personalizados/contabilidad.js';
import { CATEGORIA_ENTREGA_PZ } from '../personalizados/personalizados.service.js';
import { getTasas } from '../tasas/tasas.service.js';

const r = (n: number) => redondear(n, MONEDA_REF);

export async function rentabilidad(desde: string, hasta: string) {
  const enRango = (col: string) => sql<boolean>`(${sql.ref(col)} at time zone 'America/Caracas')::date between ${desde}::date and ${hasta}::date`;
  const [cobro, items, movs, tHoy, devueltos] = await Promise.all([
    db
      .selectFrom('ventas as v')
      .select([sql<number>`coalesce(sum(v.pagado_ref - ${pzCobrado}), 0)`.as('gym'), sql<number>`count(*)::int`.as('ventas')])
      .where('v.estado', '=', 'pagada')
      .where(enRango('v.creado_en'))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('ventaItems as i')
      .innerJoin('ventas as v', 'v.id', 'i.ventaId')
      .leftJoin('productos as p', (j) => j.onRef('p.id', '=', 'i.referenciaId').on('i.tipo', '=', 'producto'))
      .select(['i.tipo', 'i.descripcion', 'i.referenciaId', 'i.cantidad', 'i.subtotalRef', 'i.datos', 'p.costo', 'p.moneda as monedaProducto', 'v.tasas'])
      .where('v.estado', '=', 'pagada')
      .where(enRango('v.creado_en'))
      .execute(),
    db
      .selectFrom('cajaMovimientos')
      .select(['tipo', 'categoria', sql<number>`sum(monto_ref)`.as('monto')])
      .where('anulado', '=', false)
      .where(enRango('creado_en'))
      .groupBy(['tipo', 'categoria'])
      .execute(),
    getTasas(),
    // Lo devuelto en el periodo (fecha de la devolución), con el costo de cada producto
    db
      .selectFrom('devolucionItems as di')
      .innerJoin('devoluciones as d', 'd.id', 'di.devolucionId')
      .innerJoin('ventaItems as i', 'i.id', 'di.ventaItemId')
      .innerJoin('ventas as v', 'v.id', 'i.ventaId')
      .leftJoin('productos as p', 'p.id', 'di.productoId')
      .select(['di.productoId', 'di.descripcion', 'di.cantidad', 'di.reingresa', 'i.subtotalRef', 'i.cantidad as vendidas', 'p.costo', 'p.moneda as monedaProducto', 'v.tasas'])
      .where('v.estado', '=', 'pagada')
      .where('di.tipo', '=', 'producto')
      .where('di.productoId', 'is not', null)
      .where(enRango('d.creado_en'))
      .execute(),
  ]);

  // Productos: vendido, costo y ganancia de cada uno
  const productos = new Map<number, { nombre: string; cantidad: number; vendido: number; costo: number }>();
  const planes = new Map<string, { cantidad: number; monto: number }>();
  let clasesTotal = 0;
  let clasesGym = 0;
  let clasesPersonas = 0;
  for (const it of items) {
    const sub = Number(it.subtotalRef);
    if (it.tipo === 'producto') {
      const x = productos.get(it.referenciaId) ?? { nombre: it.descripcion, cantidad: 0, vendido: 0, costo: 0 };
      x.cantidad += it.cantidad;
      x.vendido += sub;
      x.costo += convertir(Number(it.costo ?? 0) * it.cantidad, (it.monedaProducto ?? MONEDA_REF) as Moneda, MONEDA_REF, ((it.tasas as Tasas | null) ?? tHoy));
      productos.set(it.referenciaId, x);
    } else if (it.tipo === 'membresia') {
      const nombre = it.descripcion.replace(/^Plan /, '').replace(/ · sin cliente$/, '');
      const x = planes.get(nombre) ?? { cantidad: 0, monto: 0 };
      x.cantidad += 1;
      x.monto += sub;
      planes.set(nombre, x);
    } else if (it.tipo === 'clase') {
      const pct = Number((it.datos as { pctEntrenador?: number } | null)?.pctEntrenador ?? 0);
      clasesTotal += sub;
      clasesGym += sub * (1 - pct / 100);
      clasesPersonas += it.cantidad;
    }
  }
  // Devoluciones: restan unidades y lo vendido; el costo solo si volvió al estante
  for (const dv of devueltos) {
    const pid = dv.productoId!;
    const x = productos.get(pid) ?? { nombre: dv.descripcion, cantidad: 0, vendido: 0, costo: 0 };
    x.cantidad -= dv.cantidad;
    x.vendido -= (Number(dv.subtotalRef) / Math.max(dv.vendidas, 1)) * dv.cantidad;
    if (dv.reingresa) x.costo -= convertir(Number(dv.costo ?? 0) * dv.cantidad, (dv.monedaProducto ?? MONEDA_REF) as Moneda, MONEDA_REF, (dv.tasas as Tasas | null) ?? tHoy);
    productos.set(pid, x);
  }
  const listaProductos = [...productos.values()]
    .map((p) => {
      const ganancia = p.vendido - p.costo;
      return { nombre: p.nombre, cantidad: p.cantidad, vendido: r(p.vendido), costo: r(p.costo), ganancia: r(ganancia), pct: p.vendido > 0 ? Math.round((ganancia / p.vendido) * 100) : 0, sinCosto: p.costo <= 0 };
    })
    .sort((a, b) => b.ganancia - a.ganancia);
  const costoProductos = listaProductos.reduce((s, p) => s + p.costo, 0);
  const vendidoProductos = listaProductos.reduce((s, p) => s + p.vendido, 0);

  const esEntrega = (c: string) => c === CATEGORIA_ENTREGA_PZ || c === CATEGORIA_ENTREGA_CLASES || c === CATEGORIA_PAGO_ENTRENADOR;
  const otrosIngresos = movs.filter((m) => m.tipo === 'ingreso').reduce((s, m) => s + Number(m.monto), 0);
  const compras = movs.filter((m) => m.tipo === 'egreso' && m.categoria === CATEGORIA_COMPRAS).reduce((s, m) => s + Number(m.monto), 0);
  const devuelto = movs.filter((m) => m.tipo === 'egreso' && m.categoria === CATEGORIA_DEVOLUCION).reduce((s, m) => s + Number(m.monto), 0);
  const gastosLista = movs
    .filter((m) => m.tipo === 'egreso' && !esEntrega(m.categoria) && m.categoria !== CATEGORIA_COMPRAS && m.categoria !== CATEGORIA_DEVOLUCION)
    .map((m) => ({ categoria: m.categoria, monto: r(Number(m.monto)) }))
    .sort((a, b) => b.monto - a.monto);
  const gastos = gastosLista.reduce((s, g) => s + g.monto, 0);

  const entro = Number(cobro.gym) + otrosIngresos - devuelto;
  const utilidad = entro - costoProductos - gastos;
  return {
    desde,
    hasta,
    ventas: Number(cobro.ventas),
    /** Lo que realmente le entró al gimnasio (sin personalizados ni la parte de los profesores) */
    entro: r(entro),
    cobradoGym: r(Number(cobro.gym)),
    otrosIngresos: r(otrosIngresos),
    costoProductos: r(costoProductos),
    gastos: r(gastos),
    gastosLista,
    /** Compras de mercancía: es inventario, no gasto (entra como costo cuando se vende) */
    comprasMercancia: r(compras),
    /** Dinero devuelto a clientes (ya restado de lo que entró) */
    devuelto: r(devuelto),
    utilidad: r(utilidad),
    margen: entro > 0 ? Math.round((utilidad / entro) * 100) : 0,
    planes: [...planes.entries()].map(([nombre, x]) => ({ nombre, cantidad: x.cantidad, monto: r(x.monto) })).sort((a, b) => b.monto - a.monto),
    productos: listaProductos,
    productosResumen: { vendido: r(vendidoProductos), costo: r(costoProductos), ganancia: r(vendidoProductos - costoProductos), pct: vendidoProductos > 0 ? Math.round(((vendidoProductos - costoProductos) / vendidoProductos) * 100) : 0 },
    clases: { personas: clasesPersonas, total: r(clasesTotal), gimnasio: r(clasesGym), profesores: r(clasesTotal - clasesGym) },
  };
}
