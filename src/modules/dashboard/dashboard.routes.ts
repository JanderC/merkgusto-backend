import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { ah, parse } from '../../lib/http.js';
import { hoy, round2, sumarDias } from '../../lib/util.js';
import { resumenTurnos } from '../caja/caja.service.js';
import { resumenDia } from './resumen.service.js';
import { rentabilidad } from './rentabilidad.service.js';
import { rendimiento } from './rendimiento.service.js';
import type { Moneda } from '../../db/types.js';
import { convertir, fmt, MONEDA_REF } from '../../lib/monedas.js';
import { describirDuracion } from '../membresias/membresias.service.js';
import { pzCobrado, pzVendido } from '../personalizados/contabilidad.js';
import { getTasas } from '../tasas/tasas.service.js';

/** Panel y reportes: solo dueño (se monta con soloDueno). */
export const dashboardRouter = Router();

/** Rendimiento: crecimiento mes a mes, líneas de negocio, clientes y proyección del mes. */
dashboardRouter.get(
  '/rendimiento',
  ah(async (req, res) => {
    const q = parse(z.object({ meses: z.coerce.number().int().min(2).max(24).default(12) }), req.query);
    res.json(await rendimiento(q.meses));
  }),
);

const finVigente = sql<string | null>`(select max(m.fecha_fin) from membresias m where m.socio_id = s.id and m.estado = 'activa')`;

dashboardRouter.get(
  '/',
  ah(async (_req, res) => {
    const h = hoy();
    const desde = sumarDias(h, -13);
    const [dia, socios, serie, porHora, stockBajo, pendientesRevision, bioErrores] = await Promise.all([
      resumenDia(h),
      db
        .selectFrom('socios as s')
        .select([
          sql<number>`count(*) filter (where s.activo)`.as('total'),
          sql<number>`count(*) filter (where s.activo and ${finVigente} >= ${h})`.as('vigentes'),
          sql<number>`count(*) filter (where s.activo and ${finVigente} between ${h} and ${sumarDias(h, 5)})`.as('porVencer'),
          sql<number>`count(*) filter (where s.activo and ${finVigente} between ${sumarDias(h, -15)} and ${sumarDias(h, -1)})`.as('vencidosRecientes'),
          sql<number>`count(*) filter (where s.activo and s.bio_estado <> 'sincronizado')`.as('sinRostro'),
        ])
        .executeTakeFirstOrThrow(),
      db
        .selectFrom(sql<{ d: string }>`generate_series(${desde}::date, ${h}::date, '1 day')`.as('g'))
        .select([
          sql<string>`to_char(g, 'YYYY-MM-DD')`.as('fecha'),
          // Del gimnasio: sin personalizados ni la parte de los profesores de las clases
          sql<number>`coalesce((select sum(v.total_ref - ${pzVendido}) from ventas v where v.estado = 'pagada' and v.creado_en::date = g::date), 0)`.as('ingresos'),
          sql<number>`(select count(*) from ventas v where v.estado = 'pagada' and v.creado_en::date = g::date)`.as('ventas'),
          sql<number>`(select count(distinct a.socio_id) from asistencias a where a.resultado = 'permitido' and a.fecha_hora::date = g::date)`.as('personas'),
        ])
        .orderBy('fecha')
        .execute(),
      db
        .selectFrom('asistencias')
        .select([sql<number>`extract(hour from fecha_hora)::int`.as('hora'), sql<number>`count(*)`.as('n')])
        .where('resultado', '=', 'permitido')
        .where(sql`fecha_hora::date`, '>=', sumarDias(h, -29))
        .groupBy(sql`1`)
        .orderBy(sql`1`)
        .execute(),
      db
        .selectFrom('productos')
        .select(['id', 'nombre', 'stock', 'stockMinimo'])
        .where('activo', '=', true)
        .where('controlaStock', '=', true)
        .whereRef('stock', '<=', 'stockMinimo')
        .orderBy('stock')
        .limit(8)
        .execute(),
      db.selectFrom('turnos').select('id').where('estado', '=', 'cerrado').execute(),
      db
        .selectFrom('bioCola')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('estado', 'in', ['error', 'descartado'])
        .where('creadoEn', '>', sql<Date>`now() - interval '7 days'`)
        .executeTakeFirstOrThrow(),
    ]);
    const porRevisar = await resumenTurnos({ ids: pendientesRevision.map((t) => t.id) });
    res.json({
      hoy: dia,
      socios: Object.fromEntries(Object.entries(socios).map(([k, v]) => [k, Number(v)])),
      serie: serie.map((s) => ({ ...s, ingresos: round2(Number(s.ingresos)), personas: Number(s.personas) })),
      // Promedio diario de entradas por hora en los últimos 30 días
      porHora: Array.from({ length: 24 }, (_, hora) => ({ hora, promedio: round2(Number(porHora.find((p) => p.hora === hora)?.n ?? 0) / 30) })),
      stockBajo,
      porRevisar: porRevisar.map((t) => ({ id: t.id, numero: t.numero, cajero: t.cajero, cerradoEn: t.cerradoEn, diferencia: t.diferencia, totalVendido: t.totalVendidoRef })),
      bioErrores: Number(bioErrores.n),
    });
  }),
);

dashboardRouter.get(
  '/reporte',
  ah(async (req, res) => {
    const f = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    const q = parse(z.object({ desde: f, hasta: f }), req.query);
    const enRango = sql<boolean>`v.creado_en::date between ${q.desde}::date and ${q.hasta}::date`;
    const [serie, metodos, top, cajeros, turnos, totales, vendido, pzPagados, clasesVendidas] = await Promise.all([
      db
        .selectFrom(sql<{ d: string }>`generate_series(${q.desde}::date, ${q.hasta}::date, '1 day')`.as('g'))
        .select([
          sql<string>`to_char(g, 'YYYY-MM-DD')`.as('fecha'),
          // Del gimnasio: sin personalizados ni la parte de los profesores de las clases
          sql<number>`coalesce((select sum(v.total_ref - ${pzVendido}) from ventas v where v.estado = 'pagada' and v.creado_en::date = g::date), 0)`.as('ingresos'),
          sql<number>`(select count(*) from ventas v where v.estado = 'pagada' and v.creado_en::date = g::date)`.as('ventas'),
          sql<number>`(select count(distinct a.socio_id) from asistencias a where a.resultado = 'permitido' and a.fecha_hora::date = g::date)`.as('personas'),
        ])
        .orderBy('fecha')
        .execute(),
      db
        .selectFrom('ventaPagos as p')
        .innerJoin('ventas as v', 'v.id', 'p.ventaId')
        .innerJoin('metodosPago as m', 'm.codigo', 'p.metodo')
        .select(['m.nombre', 'p.moneda', sql<number>`sum(p.monto_moneda)`.as('montoMoneda'), sql<number>`sum(p.monto_ref)`.as('monto'), sql<number>`count(*) filter (where not p.es_vuelto)`.as('n')])
        .where('v.estado', '=', 'pagada')
        .where(sql`v.creado_en::date`, '>=', q.desde)
        .where(sql`v.creado_en::date`, '<=', q.hasta)
        .groupBy(['m.nombre', 'm.orden', 'p.moneda'])
        .orderBy('m.orden')
        .execute(),
      db
        .selectFrom('ventaItems as i')
        .innerJoin('ventas as v', 'v.id', 'i.ventaId')
        .select(['i.descripcion', 'i.tipo', sql<number>`sum(i.cantidad)`.as('cantidad'), sql<number>`sum(i.subtotal_ref)`.as('monto')])
        .where('v.estado', '=', 'pagada')
        .where(sql`v.creado_en::date`, '>=', q.desde)
        .where(sql`v.creado_en::date`, '<=', q.hasta)
        .groupBy(['i.descripcion', 'i.tipo'])
        .orderBy(sql`sum(i.subtotal_ref)`, 'desc')
        .limit(12)
        .execute(),
      db
        .selectFrom('ventas as v')
        .innerJoin('usuarios as u', 'u.id', 'v.cajeroId')
        .select(['u.nombre', sql<number>`sum(v.total_ref)`.as('monto'), sql<number>`count(*)`.as('n')])
        .where('v.estado', '=', 'pagada')
        .where(sql`v.creado_en::date`, '>=', q.desde)
        .where(sql`v.creado_en::date`, '<=', q.hasta)
        .groupBy('u.nombre')
        .orderBy(sql`sum(v.total_ref)`, 'desc')
        .execute(),
      resumenTurnos({ desde: q.desde, hasta: q.hasta }),
      // Totales del periodo: ventas, lo del gimnasio y lo de los entrenadores
      db
        .selectFrom('ventas as v')
        .select([
          sql<number>`count(*) filter (where v.estado = 'pagada')`.as('ventas'),
          sql<number>`count(*) filter (where v.estado = 'anulada')`.as('anuladas'),
          sql<number>`coalesce(sum(v.total_ref - ${pzVendido}) filter (where v.estado = 'pagada'), 0)`.as('vendidoGym'),
          sql<number>`coalesce(sum(v.pagado_ref - ${pzCobrado}) filter (where v.estado = 'pagada'), 0)`.as('cobradoGym'),
          sql<number>`coalesce(sum(${pzCobrado}) filter (where v.estado = 'pagada'), 0)`.as('entrenadores'),
        ])
        .where(enRango)
        .executeTakeFirstOrThrow(),
      // Todo lo que se vendió (no solo lo más vendido)
      db
        .selectFrom('ventaItems as i')
        .innerJoin('ventas as v', 'v.id', 'i.ventaId')
        .select(['i.tipo', sql<string>`case when i.tipo = 'abono' then 'Abonos a deudas' else regexp_replace(i.descripcion, ' · (sin cliente|precio especial)$', '') end`.as('descripcion'), sql<number>`sum(i.cantidad)`.as('cantidad'), sql<number>`sum(i.subtotal_ref)`.as('monto')])
        .where('v.estado', '=', 'pagada')
        .where(enRango)
        .groupBy(['i.tipo', sql`case when i.tipo = 'abono' then 'Abonos a deudas' else regexp_replace(i.descripcion, ' · (sin cliente|precio especial)$', '') end`])
        .orderBy('i.tipo')
        .orderBy(sql`sum(i.subtotal_ref)`, 'desc')
        .execute(),
      // Personalizados pagados en el periodo (quién, con quién, cuánto y hasta cuándo)
      db
        .selectFrom('personalizados as p')
        .innerJoin('ventas as v', 'v.id', 'p.ventaId')
        .innerJoin('socios as s', 's.id', 'p.socioId')
        .innerJoin('entrenadores as e', 'e.id', 'p.entrenadorId')
        .select([
          'p.id',
          'v.numero as ticket',
          'v.creadoEn as fecha',
          sql<string>`trim(s.nombre || ' ' || s.apellido)`.as('cliente'),
          'p.entrenadorId',
          sql<string>`trim(e.nombre || ' ' || e.apellido)`.as('entrenador'),
          'p.tipoDuracion',
          'p.cantidad',
          'p.precio',
          'p.moneda',
          sql<string>`p.fecha_inicio::text`.as('desde'),
          sql<string>`p.fecha_fin::text`.as('hasta'),
          sql<boolean>`exists (select 1 from deudas d where d.venta_id = p.venta_id and d.estado = 'pendiente')`.as('debe'),
          sql<boolean>`p.entrenador_pago_id is not null`.as('pagadoEntrenador'),
        ])
        .where('v.estado', '=', 'pagada')
        .where('p.estado', '=', 'activa')
        .where(enRango)
        .orderBy('v.creadoEn', 'desc')
        .execute(),
      // Clases vendidas en el periodo (con nombre y sin cliente) y lo que le toca a cada parte
      db
        .selectFrom('ventaItems as i')
        .innerJoin('ventas as v', 'v.id', 'i.ventaId')
        .innerJoin('clases as c', 'c.id', 'i.referenciaId')
        .leftJoin('entrenadores as e', 'e.id', 'c.entrenadorId')
        .select([
          'c.id',
          'c.nombre',
          sql<string>`to_char(c.inicio at time zone 'America/Caracas', 'YYYY-MM-DD HH24:MI')`.as('cuando'),
          sql<string | null>`nullif(trim(coalesce(e.nombre, '') || ' ' || coalesce(e.apellido, '')), '')`.as('profesor'),
          sql<number>`sum(i.cantidad)`.as('personas'),
          sql<number>`sum(i.subtotal_ref)`.as('monto'),
          sql<number>`sum(i.subtotal_ref * coalesce((i.datos->>'pctEntrenador')::numeric, 0) / 100)`.as('profesorMonto'),
        ])
        .where('i.tipo', '=', 'clase')
        .where('v.estado', '=', 'pagada')
        .where(enRango)
        .groupBy(['c.id', 'c.nombre', 'c.inicio', 'e.nombre', 'e.apellido'])
        .orderBy('c.inicio')
        .execute(),
    ]);
    const tPz = await getTasas();
    const rent = await rentabilidad(q.desde, q.hasta);
    const pzRef = (n: number, m: Moneda) => round2(convertir(n, m, MONEDA_REF, tPz));
    const cerrados = turnos.filter((t) => t.estado !== 'abierto');
    res.json({
      serie: serie.map((s) => ({ ...s, ingresos: round2(Number(s.ingresos)), personas: Number(s.personas) })),
      metodos: metodos.map((m) => ({ nombre: m.nombre, moneda: m.moneda, montoMoneda: Number(m.montoMoneda), monto: round2(Number(m.monto)), n: Number(m.n) })),
      top: top.map((t) => ({ ...t, cantidad: Number(t.cantidad), monto: round2(Number(t.monto)) })),
      cajeros: cajeros.map((c) => ({ nombre: c.nombre, monto: round2(Number(c.monto)), n: Number(c.n) })),
      /** ¿Es rentable? Lo que entró al negocio, costos, gastos, utilidad y utilidad por producto */
      rentabilidad: rent,
      totales: {
        ventas: Number(totales.ventas),
        anuladas: Number(totales.anuladas),
        vendidoGym: round2(Number(totales.vendidoGym)),
        cobradoGym: round2(Number(totales.cobradoGym)),
        entrenadores: round2(Number(totales.entrenadores)),
      },
      vendido: vendido.map((x) => ({ tipo: x.tipo, descripcion: x.descripcion, cantidad: Number(x.cantidad), monto: round2(Number(x.monto)) })),
      personalizados: pzPagados.map((p) => ({
        id: p.id,
        ticket: p.ticket,
        fecha: p.fecha,
        cliente: p.cliente,
        entrenadorId: p.entrenadorId,
        entrenador: p.entrenador,
        periodo: describirDuracion({ tipoDuracion: p.tipoDuracion, cantidad: p.cantidad }),
        precio: Number(p.precio),
        moneda: p.moneda,
        precioTexto: fmt(Number(p.precio), p.moneda),
        montoRef: pzRef(Number(p.precio), p.moneda),
        desde: p.desde,
        hasta: p.hasta,
        debe: p.debe,
        pagadoEntrenador: p.pagadoEntrenador,
      })),
      clases: clasesVendidas.map((c) => ({ id: c.id, nombre: c.nombre, cuando: c.cuando, profesor: c.profesor, personas: Number(c.personas), monto: round2(Number(c.monto)), profesorMonto: round2(Number(c.profesorMonto)), gimnasioMonto: round2(Number(c.monto) - Number(c.profesorMonto)) })),
      cierres: {
        cantidad: cerrados.length,
        faltantes: round2(cerrados.filter((t) => t.diferencia < 0).reduce((s, t) => s + t.diferencia, 0)),
        sobrantes: round2(cerrados.filter((t) => t.diferencia > 0).reduce((s, t) => s + t.diferencia, 0)),
      },
    });
  }),
);
