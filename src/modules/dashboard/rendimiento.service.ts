/**
 * RENDIMIENTO: cómo va creciendo el negocio (el "cuadro aparte" que hacen a mano en el supermercado).
 *  • Mes a mes: lo que le entró al gimnasio, lo que le quedó (utilidad) y el margen.
 *  • Por línea: planes, productos, clases (parte del gym) y abonos; los personalizados aparte (son de los entrenadores).
 *  • Clientes: nuevos, activos, cuántos siguen del mes anterior (retención) y cuántos entraron.
 *  • El mes en curso contra el mismo corte del mes anterior y del año anterior, y la proyección del mes.
 * Usa la misma cuenta que la rentabilidad (sin personalizados, sin la parte de los profesores,
 * sin compras de mercancía: el costo entra cuando se vende). Fechas en hora de Venezuela.
 */
import { sql } from 'kysely';
import { db } from '../../db/index.js';
import { convertir, fmt, MONEDA_REF, MONEDAS, redondear } from '../../lib/monedas.js';
import { hoy } from '../../lib/util.js';
import { loQueDebemos } from '../por-pagar/por-pagar.service.js';
import { getTasas } from '../tasas/tasas.service.js';
import { rentabilidad } from './rentabilidad.service.js';

const r = (n: number) => redondear(n, MONEDA_REF);
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const pad = (n: number) => String(n).padStart(2, '0');
const diasDelMes = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m: 1-12
/** Mes desplazado: (2026, 12, -1) → 2026-11 */
const mover = (y: number, m: number, d: number) => {
  const t = y * 12 + (m - 1) + d;
  return { y: Math.floor(t / 12), m: (t % 12) + 1 };
};
const fechaDe = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(Math.min(d, diasDelMes(y, m)))}`;
/** Variación en %, null si no hay base para comparar */
const variacion = (actual: number, antes: number) => (antes > 0 ? Math.round(((actual - antes) / antes) * 1000) / 10 : null);

async function clientesPorMes(desde: string, hasta: string) {
  const enRango = (col: string) => sql<boolean>`(${sql.ref(col)} at time zone 'America/Caracas')::date between ${desde}::date and ${hasta}::date`;
  const vigente = (fecha: string) => sql<boolean>`m.estado in ('activa', 'congelada') and m.fecha_inicio <= ${fecha}::date and m.fecha_fin >= ${fecha}::date`;
  const [nuevos, entraron, inicio, fin, siguen] = await Promise.all([
    db.selectFrom('socios').select(sql<number>`count(*)::int`.as('n')).where(enRango('creado_en')).executeTakeFirstOrThrow(),
    db.selectFrom('asistencias').select(sql<number>`count(distinct socio_id)::int`.as('n')).where('resultado', '=', 'permitido').where(enRango('fecha_hora')).executeTakeFirstOrThrow(),
    db.selectFrom('membresias as m').select(sql<number>`count(distinct m.socio_id)::int`.as('n')).where(vigente(desde)).executeTakeFirstOrThrow(),
    db.selectFrom('membresias as m').select(sql<number>`count(distinct m.socio_id)::int`.as('n')).where(vigente(hasta)).executeTakeFirstOrThrow(),
    // De los que estaban al día al empezar el mes, cuántos siguen al día al final (renovaron o no se les ha vencido)
    db
      .selectFrom('membresias as m')
      .select(sql<number>`count(distinct m.socio_id)::int`.as('n'))
      .where(vigente(desde))
      .where(sql<boolean>`exists (select 1 from membresias m2 where m2.socio_id = m.socio_id and m2.estado in ('activa', 'congelada') and m2.fecha_inicio <= ${hasta}::date and m2.fecha_fin >= ${hasta}::date)`)
      .executeTakeFirstOrThrow(),
  ]);
  return {
    nuevos: nuevos.n,
    entraron: entraron.n,
    activosInicio: inicio.n,
    activos: fin.n,
    siguen: siguen.n,
    perdidos: inicio.n - siguen.n,
    retencion: inicio.n > 0 ? Math.round((siguen.n / inicio.n) * 100) : null,
  };
}

async function lineasPorPeriodo(desde: string, hasta: string) {
  const filas = await db
    .selectFrom('ventaItems as i')
    .innerJoin('ventas as v', 'v.id', 'i.ventaId')
    .select(['i.tipo', sql<number>`sum(i.subtotal_ref)`.as('monto'), sql<number>`sum(i.cantidad)::int`.as('cantidad')])
    .where('v.estado', '=', 'pagada')
    .where(sql<boolean>`(v.creado_en at time zone 'America/Caracas')::date between ${desde}::date and ${hasta}::date`)
    .groupBy('i.tipo')
    .execute();
  const de = (t: string) => filas.find((f) => f.tipo === t);
  return { personalizados: r(Number(de('personalizado')?.monto ?? 0)), abonos: r(Number(de('abono')?.monto ?? 0)), planesVendidos: Number(de('membresia')?.cantidad ?? 0) };
}

/**
 * Cuánto debo y cuánto me deben, hoy:
 *  • Debo: facturas de proveedor a crédito y cuentas por pagar (lo de "Lo que debemos").
 *  • Me deben: lo que los clientes quedaron debiendo (fiado), con los que más deben y lo que lleva más de 30 días.
 */
async function cuentas() {
  const [debemos, deudas, t] = await Promise.all([
    loQueDebemos(),
    db
      .selectFrom('deudas as d')
      .innerJoin('socios as s', 's.id', 'd.socioId')
      .select(['d.socioId', 'd.moneda', 'd.saldo', 'd.creadoEn', sql<string>`trim(s.nombre || ' ' || s.apellido)`.as('cliente')])
      .where('d.estado', '=', 'pendiente')
      .where('d.saldo', '>', 0)
      .execute(),
    getTasas(),
  ]);
  const ref = (n: number, m: (typeof deudas)[number]['moneda']) => convertir(n, m, MONEDA_REF, t);
  const totalRef = r(deudas.reduce((s, d) => s + ref(Number(d.saldo), d.moneda), 0));
  const hace30 = Date.now() - 30 * 86_400_000;
  const viejas = deudas.filter((d) => new Date(d.creadoEn).getTime() < hace30);
  const porCliente = new Map<string, { cliente: string; ref: number; desde: Date }>();
  for (const d of deudas) {
    const x = porCliente.get(d.socioId) ?? { cliente: d.cliente, ref: 0, desde: d.creadoEn };
    x.ref += ref(Number(d.saldo), d.moneda);
    if (d.creadoEn < x.desde) x.desde = d.creadoEn;
    porCliente.set(d.socioId, x);
  }
  const porMoneda = (xs: Array<{ moneda: (typeof deudas)[number]['moneda']; saldo: number }>) =>
    MONEDAS.map((m) => ({ moneda: m, saldo: redondear(xs.filter((x) => x.moneda === m).reduce((s, x) => s + x.saldo, 0), m) }))
      .filter((x) => x.saldo > 0)
      .map((x) => fmt(x.saldo, x.moneda))
      .join(' + ');
  const meDeben = {
    totalRef,
    texto: porMoneda(deudas.map((d) => ({ moneda: d.moneda, saldo: Number(d.saldo) }))),
    clientes: porCliente.size,
    viejasRef: r(viejas.reduce((s, d) => s + ref(Number(d.saldo), d.moneda), 0)),
    viejas: new Set(viejas.map((d) => d.socioId)).size,
    top: [...porCliente.values()]
      .sort((a, b) => b.ref - a.ref)
      .slice(0, 5)
      .map((x) => ({ cliente: x.cliente, ref: r(x.ref), desde: x.desde })),
  };
  const debo = {
    totalRef: debemos.totalRef,
    texto: debemos.porMoneda.map((x) => x.texto).join(' + '),
    mercanciaRef: debemos.mercanciaRef,
    cuentasRef: debemos.cuentasRef,
    vencidoRef: debemos.vencidas.ref,
    vencidas: debemos.vencidas.cantidad,
    vencePronto: debemos.vencePronto,
    acreedores: debemos.porAcreedor.length,
    top: debemos.porAcreedor.slice(0, 5).map((a) => ({ acreedor: a.acreedor, ref: a.saldoRef, vencidas: a.vencidas })),
  };
  return { debo, meDeben, balance: r(meDeben.totalRef - debo.totalRef) };
}

/** Un periodo completo: dinero, líneas y clientes */
async function periodo(desde: string, hasta: string) {
  const [rent, lin, cli] = await Promise.all([rentabilidad(desde, hasta), lineasPorPeriodo(desde, hasta), clientesPorMes(desde, hasta)]);
  const planes = rent.planes.reduce((s, p) => s + p.monto, 0);
  const vendido = planes + rent.productosResumen.vendido + rent.clases.gimnasio + lin.abonos + rent.otrosIngresos;
  return {
    desde,
    hasta,
    entro: rent.entro,
    utilidad: rent.utilidad,
    margen: rent.margen,
    gastos: rent.gastos,
    costoProductos: rent.costoProductos,
    ventas: rent.ventas,
    lineas: {
      planes: r(planes),
      productos: rent.productosResumen.vendido,
      clases: rent.clases.gimnasio,
      abonos: lin.abonos,
      otros: rent.otrosIngresos,
      /** Lo vendido que no se cobró (fiado): resta para que las líneas sumen lo que entró */
      fiado: r(rent.entro - vendido),
    },
    gananciaProductos: rent.productosResumen.ganancia,
    devuelto: rent.devuelto,
    personalizados: lin.personalizados,
    planesVendidos: lin.planesVendidos,
    clientes: cli,
    porCliente: cli.activos > 0 ? r(rent.entro / cli.activos) : 0,
    topPlanes: rent.planes.slice(0, 6),
    topProductos: rent.productos.slice(0, 6).map((p) => ({ nombre: p.nombre, cantidad: p.cantidad, vendido: p.vendido, ganancia: p.ganancia, pct: p.pct, sinCosto: p.sinCosto })),
    gastosLista: rent.gastosLista.slice(0, 8),
  };
}

export async function rendimiento(meses = 12) {
  const h = hoy();
  const [y, m, d] = h.split('-').map(Number) as [number, number, number];
  const nDias = diasDelMes(y, m);

  // Mes a mes (el actual va hasta hoy)
  const lista = await Promise.all(
    Array.from({ length: meses }, (_, i) => mover(y, m, i - (meses - 1))).map(async (x) => {
      const actual = x.y === y && x.m === m;
      const p = await periodo(fechaDe(x.y, x.m, 1), actual ? h : fechaDe(x.y, x.m, 31));
      return { mes: `${x.y}-${pad(x.m)}`, etiqueta: `${MESES[x.m - 1]} ${x.y}`, parcial: actual, ...p };
    }),
  );
  // Desde el primer mes con movimiento (no mostrar meses vacíos antes de que abriera el sistema)
  const primero = lista.findIndex((x) => x.ventas > 0 || x.clientes.activos > 0);
  const mesesConDatos = primero < 0 ? lista.slice(-1) : lista.slice(primero);

  // El mes en curso contra el mismo corte (mismos días) del mes anterior y del año anterior
  const ant = mover(y, m, -1);
  const [mesAnterior, anioAnterior, cxc] = await Promise.all([periodo(fechaDe(ant.y, ant.m, 1), fechaDe(ant.y, ant.m, d)), periodo(fechaDe(y - 1, m, 1), fechaDe(y - 1, m, d)), cuentas()]);
  const actual = mesesConDatos[mesesConDatos.length - 1]!;
  const comparar = (b: Awaited<ReturnType<typeof periodo>>) => ({
    desde: b.desde,
    hasta: b.hasta,
    entro: b.entro,
    utilidad: b.utilidad,
    clientesNuevos: b.clientes.nuevos,
    planesVendidos: b.planesVendidos,
    varEntro: variacion(actual.entro, b.entro),
    varUtilidad: b.utilidad > 0 ? variacion(actual.utilidad, b.utilidad) : null,
    varNuevos: variacion(actual.clientes.nuevos, b.clientes.nuevos),
    varPlanes: variacion(actual.planesVendidos, b.planesVendidos),
    hayDatos: b.ventas > 0,
  });
  // Proyección: a este ritmo diario, cómo cierra el mes (los gastos se cuentan como van; es una guía)
  const ritmo = d > 0 ? nDias / d : 1;
  const proyeccion = { entro: r(actual.entro * ritmo), utilidad: r(actual.entro * ritmo - actual.costoProductos * ritmo - actual.gastos), dias: d, diasMes: nDias };
  // El mejor mes completo hasta ahora
  const completos = mesesConDatos.filter((x) => !x.parcial);
  const mejor = completos.length ? completos.reduce((a, b) => (b.entro > a.entro ? b : a)) : null;

  return {
    hoy: h,
    monedaRef: MONEDA_REF,
    meses: mesesConDatos,
    actual: { ...actual, proyeccion, vsMesAnterior: comparar(mesAnterior), vsAnioAnterior: comparar(anioAnterior) },
    mejorMes: mejor ? { mes: mejor.mes, etiqueta: mejor.etiqueta, entro: mejor.entro } : null,
    /** Hoy: cuánto debo y cuánto me deben */
    cuentas: cxc,
  };
}
