/**
 * Pago a entrenadores: el sistema calcula lo que corresponde por periodo según
 * cómo se le paga a cada uno (fijo, por hora marcada o por clase dictada).
 * Al pagar queda un egreso "Entrenadores" en finanzas (sin tocar los cierres de caja).
 */
import { sql } from 'kysely';
import { db } from '../../db/index.js';
import type { Moneda, PagoTipo } from '../../db/types.js';
import { badRequest, conflict, notFound } from '../../lib/http.js';
import { convertir, fmt, redondear } from '../../lib/monedas.js';
import { egresoAdministracion } from '../caja/caja.service.js';
import { CATEGORIA_ENTREGA_PZ, porLiquidar } from '../personalizados/personalizados.service.js';
import { CATEGORIA_ENTREGA_CLASES, clasesPorLiquidar } from '../clases/clases-cobro.js';
import { getTasas } from '../tasas/tasas.service.js';
import { describirDuracion } from '../membresias/membresias.service.js';
import { reportePeriodo } from './entrenadores.service.js';
import { adelantosPendientes } from './adelantos.service.js';

export const CATEGORIA_NOMINA = 'Entrenadores';
export const TIPOS_PAGO: Record<PagoTipo, string> = { ninguno: 'Sin pago configurado', fijo: 'Monto fijo por periodo', por_hora: 'Por hora trabajada', por_clase: 'Por clase dictada' };

async function clasesDictadas(desde: string, hasta: string) {
  const rows = await db
    .selectFrom('clases')
    .select(['entrenadorId', sql<number>`count(*)::int`.as('n')])
    .where('estado', '=', 'programada')
    .where('entrenadorId', 'is not', null)
    .where(sql`inicio::date`, '>=', desde)
    .where(sql`inicio::date`, '<=', hasta)
    .where('inicio', '<=', new Date())
    .groupBy('entrenadorId')
    .execute();
  return new Map(rows.map((r) => [r.entrenadorId!, Number(r.n)]));
}

/** Lo que corresponde pagarle a cada entrenador en el periodo (y si ya se le pagó). */
export async function nomina(desde: string, hasta: string) {
  if (hasta < desde) throw badRequest('El periodo está al revés');
  const [lista, reporte, clases, pagos, tasas] = await Promise.all([
    db.selectFrom('entrenadores').select(['id', 'nombre', 'apellido', 'activo', 'pagoTipo', 'pagoTarifa', 'pagoMoneda']).orderBy('nombre').execute(),
    reportePeriodo(desde, hasta),
    clasesDictadas(desde, hasta),
    db
      .selectFrom('entrenadorPagos')
      .select(['id', 'entrenadorId', 'desde', 'hasta', 'total', 'moneda', 'creadoEn'])
      .where('anulado', '=', false)
      .where('hasta', '>=', desde)
      .where('desde', '<=', hasta)
      .execute(),
    getTasas(),
  ]);
  // Personalizados cobrados (y aún no pagados al entrenador) hasta el corte
  const pz = await porLiquidar(db, lista.map((e) => e.id), hasta, (id) => lista.find((e) => e.id === id)!.pagoMoneda, tasas);
  // Su parte de las clases cobradas (la otra parte es del gimnasio)
  const cl = await clasesPorLiquidar(db, lista.map((e) => e.id), hasta, (id) => lista.find((e) => e.id === id)!.pagoMoneda, tasas);
  // Lo que ya se llevó desde la caja (se le descuenta)
  const ad = await adelantosPendientes(db, lista.map((e) => e.id), (id) => lista.find((e) => e.id === id)!.pagoMoneda, tasas);
  // Clases con precio que dio en el periodo: cuántas, cuántos estudiantes pagaron y su parte
  const dadas = await db
    .selectFrom('clases as c')
    .innerJoin('claseInscritos as i', 'i.claseId', 'c.id')
    .innerJoin('ventas as v', 'v.id', 'i.ventaId')
    .select(['c.entrenadorId', sql<number>`count(distinct c.id)::int`.as('clases'), sql<number>`count(*)::int`.as('estudiantes'), 'i.moneda', sql<number>`sum(coalesce(i.monto_entrenador, 0))`.as('parte')])
    .where('c.entrenadorId', 'is not', null)
    .where('v.estado', '=', 'pagada')
    .where(sql`(c.inicio at time zone 'America/Caracas')::date`, '>=', desde)
    .where(sql`(c.inicio at time zone 'America/Caracas')::date`, '<=', hasta)
    .groupBy(['c.entrenadorId', 'i.moneda'])
    .execute();
  return lista
    .filter((e) => e.activo || pagos.some((p) => p.entrenadorId === e.id) || (pz.get(e.id)?.listos.length ?? 0) > 0 || (cl.get(e.id)?.listos.length ?? 0) > 0 || (ad.get(e.id)?.detalle.length ?? 0) > 0)
    .map((e) => {
      const rep = reporte.find((r) => r.id === e.id);
      const horas = rep?.horas ?? 0;
      const nClases = clases.get(e.id) ?? 0;
      const tarifa = Number(e.pagoTarifa);
      const base = e.pagoTipo === 'fijo' ? tarifa : e.pagoTipo === 'por_hora' ? tarifa * horas : e.pagoTipo === 'por_clase' ? tarifa * nClases : 0;
      const pagado = pagos.filter((p) => p.entrenadorId === e.id);
      const p = pz.get(e.id)!;
      const c = cl.get(e.id)!;
      const a = ad.get(e.id)!;
      const misDadas = dadas.filter((d) => d.entrenadorId === e.id);
      const parteDadas = redondear(misDadas.reduce((s2, d) => s2 + convertir(Number(d.parte), (d.moneda ?? e.pagoMoneda) as Moneda, e.pagoMoneda, tasas), 0), e.pagoMoneda);
      const montoBase = redondear(base, e.pagoMoneda);
      const total = redondear(montoBase + p.monto + c.monto - a.monto, e.pagoMoneda);
      return {
        id: e.id,
        nombre: `${e.nombre} ${e.apellido}`.trim(),
        pagoTipo: e.pagoTipo,
        tipoTexto: TIPOS_PAGO[e.pagoTipo],
        tarifa,
        moneda: e.pagoMoneda,
        tarifaTexto: fmt(tarifa, e.pagoMoneda),
        horas,
        clases: nClases,
        diasTrabajados: rep?.diasTrabajados ?? 0,
        tardanzas: rep?.tardanzas ?? 0,
        ausencias: rep?.ausencias ?? 0,
        montoBase,
        montoTexto: fmt(montoBase, e.pagoMoneda),
        personalizados: {
          monto: p.monto,
          montoTexto: p.montoTexto,
          cantidad: p.listos.length,
          retenido: p.retenido,
          retenidoTexto: p.retenidoTexto,
          retenidos: p.retenidos.length,
          detalle: [...p.listos.map((d) => ({ ...d, retenido: false })), ...p.retenidos.map((d) => ({ ...d, retenido: true }))],
        },
        /** Clases con precio que dio en el periodo (por fecha de la clase) */
        clasesDadas: {
          clases: misDadas.reduce((s2, d) => s2 + Number(d.clases), 0),
          estudiantes: misDadas.reduce((s2, d) => s2 + Number(d.estudiantes), 0),
          parte: parteDadas,
          parteTexto: fmt(parteDadas, e.pagoMoneda),
        },
        /** Su parte de las clases cobradas */
        clasesCobradas: {
          monto: c.monto,
          montoTexto: c.montoTexto,
          cantidad: c.listos.length,
          retenido: c.retenido,
          retenidoTexto: c.retenidoTexto,
          retenidos: c.retenidos.length,
          detalle: [...c.listos.map((d) => ({ ...d, retenido: false })), ...c.retenidos.map((d) => ({ ...d, retenido: true }))],
        },
        /** Lo que ya se llevó desde la caja: se le descuenta */
        adelantos: { monto: a.monto, montoTexto: a.montoTexto, cantidad: a.detalle.length, detalle: a.detalle },
        total,
        totalTexto: fmt(total, e.pagoMoneda),
        pagos: pagado.map((p) => ({ id: p.id, desde: p.desde, hasta: p.hasta, totalTexto: fmt(Number(p.total), p.moneda), creadoEn: p.creadoEn })),
      };
    });
}

export async function registrarPago(
  usuarioId: string,
  input: { entrenadorId: string; desde: string; hasta: string; bonos: number; descuentos: number; metodo: string; nota?: string | null },
) {
  const fila = (await nomina(input.desde, input.hasta)).find((n) => n.id === input.entrenadorId);
  if (!fila) throw notFound('Entrenador no encontrado');
  if (fila.pagoTipo === 'ninguno' && fila.personalizados.cantidad === 0 && fila.clasesCobradas.cantidad === 0 && fila.adelantos.cantidad === 0) throw badRequest('Primero configura cómo se le paga a este entrenador (o espera a que tenga personalizados o clases cobradas)');
  if (fila.pagos.length) throw conflict(`Ya tiene un pago registrado que cubre parte de ese periodo (${fila.pagos.map((p) => `${p.desde} → ${p.hasta}`).join(', ')})`);
  const m: Moneda = fila.moneda;
  const bonos = redondear(input.bonos, m);
  const descuentos = redondear(input.descuentos, m);

  return db.transaction().execute(async (trx) => {
    // Se bloquean los personalizados que entran en este pago: nadie los paga dos veces
    const tasas = await getTasas();
    const pz = (await porLiquidar(trx, [input.entrenadorId], input.hasta, () => m, tasas, true)).get(input.entrenadorId)!;
    const cl = (await clasesPorLiquidar(trx, [input.entrenadorId], input.hasta, () => m, tasas, true)).get(input.entrenadorId)!;
    const ad = (await adelantosPendientes(trx, [input.entrenadorId], () => m, tasas, true)).get(input.entrenadorId)!;
    const total = redondear(fila.montoBase + pz.monto + cl.monto + bonos - descuentos - ad.monto, m);
    if (total < 0) {
      throw badRequest(
        ad.monto > 0
          ? `Ya se llevó ${ad.montoTexto} desde la caja y eso supera lo que le corresponde: espera a que acumule más para liquidarle`
          : 'Los descuentos no pueden superar lo que le corresponde',
      );
    }
    // Lo que ya se llevó desde la caja se descuenta primero de su dinero (clases y personalizados), luego del sueldo
    const deSuDinero = Math.min(ad.monto, cl.monto + pz.monto);
    const adClases = Math.min(deSuDinero, cl.monto);
    const clNeto = cl.monto - adClases;
    const pzNeto = pz.monto - (deSuDinero - adClases);
    // Sueldo (gasto del gimnasio) y entrega de sus personalizados (dinero del entrenador) van por separado
    const sueldo = redondear(fila.montoBase + bonos - descuentos - (ad.monto - deSuDinero), m);
    // Si los descuentos superan el sueldo, se descuentan primero de las clases y luego de los personalizados
    const faltante = Math.min(0, sueldo);
    const entregaCl = redondear(Math.max(0, clNeto + faltante), m);
    const entregaPz = redondear(pzNeto + Math.min(0, clNeto + faltante), m);
    const mov =
      sueldo > 0
        ? await egresoAdministracion(trx, { usuarioId, categoria: CATEGORIA_NOMINA, concepto: `Pago a ${fila.nombre} (${input.desde} → ${input.hasta})`, metodo: input.metodo, moneda: m, monto: sueldo })
        : null;
    const movPz =
      entregaPz > 0
        ? await egresoAdministracion(trx, { usuarioId, categoria: CATEGORIA_ENTREGA_PZ, concepto: `Personalizados de ${fila.nombre} (${pz.listos.length} cliente(s))`, metodo: input.metodo, moneda: m, monto: entregaPz })
        : null;
    const movCl =
      entregaCl > 0
        ? await egresoAdministracion(trx, { usuarioId, categoria: CATEGORIA_ENTREGA_CLASES, concepto: `Clases de ${fila.nombre} (${cl.listos.length} cobrada(s))`, metodo: input.metodo, moneda: m, monto: entregaCl })
        : null;
    const p = await trx
      .insertInto('entrenadorPagos')
      .values({
        entrenadorId: input.entrenadorId,
        desde: input.desde,
        hasta: input.hasta,
        pagoTipo: fila.pagoTipo,
        tarifa: fila.tarifa,
        horas: fila.horas,
        clases: fila.clases,
        montoBase: fila.montoBase,
        bonos,
        descuentos,
        personalizados: pz.monto,
        total,
        moneda: m,
        metodo: input.metodo,
        movimientoId: mov?.id ?? null,
        movimientoPzId: movPz?.id ?? null,
        movimientoClasesId: movCl?.id ?? null,
        clasesMonto: cl.monto,
        adelantos: ad.monto,
        nota: input.nota?.trim() || null,
        registradoPor: usuarioId,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    if (cl.listos.length) {
      await trx
        .updateTable('claseInscritos')
        .set({ entrenadorPagoId: p.id })
        .where('id', 'in', cl.listos.map((d) => d.id))
        .execute();
    }
    if (ad.detalle.length) {
      await trx
        .updateTable('entrenadorAdelantos')
        .set({ entrenadorPagoId: p.id })
        .where('id', 'in', ad.detalle.map((d) => d.id))
        .execute();
    }
    if (pz.listos.length) {
      await trx
        .updateTable('personalizados')
        .set({ entrenadorPagoId: p.id })
        .where('id', 'in', pz.listos.map((d) => d.id))
        .execute();
    }
    await trx
      .insertInto('auditoria')
      .values({ usuarioId, accion: 'entrenador.pago', detalle: JSON.stringify({ pagoId: p.id, entrenadorId: input.entrenadorId, total, personalizados: pz.monto, personalizadoIds: pz.listos.map((d) => d.id), moneda: m }) })
      .execute();
    return { id: p.id, total, totalTexto: fmt(total, m) };
  });
}

export async function anularPago(id: number, usuarioId: string, motivo: string) {
  return db.transaction().execute(async (trx) => {
    const p = await trx.selectFrom('entrenadorPagos').select(['id', 'anulado', 'movimientoId', 'movimientoPzId', 'movimientoClasesId']).where('id', '=', id).forUpdate().executeTakeFirst();
    if (!p) throw notFound('Pago no encontrado');
    if (p.anulado) throw conflict('El pago ya estaba anulado');
    await trx.updateTable('entrenadorPagos').set({ anulado: true }).where('id', '=', id).execute();
    // Sus personalizados vuelven a quedar pendientes de pago
    await trx.updateTable('personalizados').set({ entrenadorPagoId: null }).where('entrenadorPagoId', '=', id).execute();
    await trx.updateTable('claseInscritos').set({ entrenadorPagoId: null }).where('entrenadorPagoId', '=', id).execute();
    await trx.updateTable('entrenadorAdelantos').set({ entrenadorPagoId: null }).where('entrenadorPagoId', '=', id).execute();
    const movs = [p.movimientoId, p.movimientoPzId, p.movimientoClasesId].filter((x): x is number => !!x);
    if (movs.length) await trx.updateTable('cajaMovimientos').set({ anulado: true, anuladoPor: usuarioId, motivoAnulacion: `Pago a entrenador anulado: ${motivo}` }).where('id', 'in', movs).execute();
    await trx.insertInto('auditoria').values({ usuarioId, accion: 'entrenador.pago_anulado', detalle: JSON.stringify({ pagoId: id, motivo }) }).execute();
    return { ok: true };
  });
}

export async function historialPagos(f: { entrenadorId?: string; desde?: string; hasta?: string }) {
  let q = db
    .selectFrom('entrenadorPagos as p')
    .innerJoin('entrenadores as e', 'e.id', 'p.entrenadorId')
    .innerJoin('usuarios as u', 'u.id', 'p.registradoPor')
    .innerJoin('metodosPago as m', 'm.codigo', 'p.metodo')
    .select([
      'p.id',
      'p.desde',
      'p.hasta',
      'p.pagoTipo',
      'p.tarifa',
      'p.horas',
      'p.clases',
      'p.montoBase',
      'p.bonos',
      'p.descuentos',
      'p.personalizados',
      'p.total',
      'p.moneda',
      'p.nota',
      'p.creadoEn',
      'p.anulado',
      'm.nombre as metodo',
      'u.nombre as registro',
      'e.id as entrenadorId',
      sql<string>`trim(e.nombre || ' ' || e.apellido)`.as('entrenador'),
    ])
    .orderBy('p.creadoEn', 'desc')
    .limit(300);
  if (f.entrenadorId) q = q.where('p.entrenadorId', '=', f.entrenadorId);
  if (f.desde) q = q.where('p.hasta', '>=', f.desde);
  if (f.hasta) q = q.where('p.desde', '<=', f.hasta);
  const rows = await q.execute();
  return rows.map((p) => ({ ...p, totalTexto: fmt(Number(p.total), p.moneda), baseTexto: fmt(Number(p.montoBase), p.moneda), bonosTexto: fmt(Number(p.bonos), p.moneda), descuentosTexto: fmt(Number(p.descuentos), p.moneda), personalizadosTexto: Number(p.personalizados) > 0 ? fmt(Number(p.personalizados), p.moneda) : null, horas: Number(p.horas) }));
}

/**
 * Detalle de un entrenador en el periodo: las clases que dio (con estudiantes y su parte) y cada cobro
 * fila por fila (clases y personalizados) con si ya se le pagó.
 */
export async function detallePagos(entrenadorId: string, desde: string, hasta: string) {
  const local = (col: string) => sql<string>`(${sql.ref(col)} at time zone 'America/Caracas')::date`;
  const [clases, cobrosClases, cobrosPz] = await Promise.all([
    db
      .selectFrom('clases as c')
      .leftJoin('claseInscritos as i', (j) => j.onRef('i.claseId', '=', 'c.id').on('i.ventaId', 'is not', null))
      .leftJoin('ventas as v', (j) => j.onRef('v.id', '=', 'i.ventaId').on('v.estado', '=', 'pagada'))
      .select([
        'c.id',
        'c.nombre',
        sql<string>`to_char(c.inicio at time zone 'America/Caracas', 'YYYY-MM-DD HH24:MI')`.as('cuando'),
        'c.precio',
        'c.moneda',
        'c.pctEntrenador',
        sql<number>`count(v.id)::int`.as('estudiantes'),
        sql<number>`coalesce(sum(i.monto_entrenador) filter (where v.id is not null), 0)`.as('parte'),
      ])
      .where('c.entrenadorId', '=', entrenadorId)
      .where('c.estado', '=', 'programada')
      .where(local('c.inicio'), '>=', desde)
      .where(local('c.inicio'), '<=', hasta)
      .groupBy(['c.id', 'c.nombre', 'c.inicio', 'c.precio', 'c.moneda', 'c.pctEntrenador'])
      .orderBy('c.inicio')
      .execute(),
    db
      .selectFrom('claseInscritos as i')
      .innerJoin('clases as c', 'c.id', 'i.claseId')
      .innerJoin('ventas as v', 'v.id', 'i.ventaId')
      .leftJoin('socios as s', 's.id', 'i.socioId')
      .select([
        'i.id',
        'v.creadoEn as fecha',
        'v.numero as ticket',
        'c.nombre as clase',
        sql<string>`to_char(c.inicio at time zone 'America/Caracas', 'YYYY-MM-DD HH24:MI')`.as('cuando'),
        sql<string>`coalesce(trim(s.nombre || ' ' || s.apellido), 'Sin nombre')`.as('cliente'),
        'c.precio',
        'i.montoEntrenador',
        'i.moneda',
        sql<boolean>`i.entrenador_pago_id is not null`.as('pagado'),
      ])
      .where('i.entrenadorId', '=', entrenadorId)
      .where('v.estado', '=', 'pagada')
      .where(local('v.creado_en'), '>=', desde)
      .where(local('v.creado_en'), '<=', hasta)
      .orderBy('v.creadoEn', 'desc')
      .execute(),
    db
      .selectFrom('personalizados as p')
      .innerJoin('ventas as v', 'v.id', 'p.ventaId')
      .innerJoin('socios as s', 's.id', 'p.socioId')
      .select([
        'p.id',
        'v.creadoEn as fecha',
        'v.numero as ticket',
        sql<string>`trim(s.nombre || ' ' || s.apellido)`.as('cliente'),
        'p.tipoDuracion',
        'p.cantidad',
        'p.precio',
        'p.montoEntrenador',
        'p.moneda',
        sql<string>`p.fecha_inicio::text`.as('desde'),
        sql<string>`p.fecha_fin::text`.as('hasta'),
        sql<boolean>`p.entrenador_pago_id is not null`.as('pagado'),
        sql<boolean>`exists (select 1 from deudas d where d.venta_id = p.venta_id and d.estado = 'pendiente')`.as('debe'),
      ])
      .where('p.entrenadorId', '=', entrenadorId)
      .where('p.estado', '=', 'activa')
      .where('v.estado', '=', 'pagada')
      .where(local('v.creado_en'), '>=', desde)
      .where(local('v.creado_en'), '<=', hasta)
      .orderBy('v.creadoEn', 'desc')
      .execute(),
  ]);
  const m = (n: unknown, mon: unknown) => fmt(Number(n ?? 0), ((mon as Moneda) ?? 'COP') as Moneda);
  const cobros = [
    ...cobrosClases.map((c) => ({
      tipo: 'clase' as const,
      id: `c${c.id}`,
      fecha: c.fecha,
      ticket: c.ticket,
      detalle: `${c.clase} (${c.cuando.slice(8, 10)}/${c.cuando.slice(5, 7)} ${c.cuando.slice(11)})`,
      cliente: c.cliente,
      cobradoTexto: m(c.precio, c.moneda),
      leTocaTexto: m(c.montoEntrenador, c.moneda),
      pagado: c.pagado,
      debe: false,
    })),
    ...cobrosPz.map((p) => ({
      tipo: 'personalizado' as const,
      id: `p${p.id}`,
      fecha: p.fecha,
      ticket: p.ticket,
      detalle: `Personalizado ${describirDuracion({ tipoDuracion: p.tipoDuracion, cantidad: p.cantidad })} (${p.desde.slice(8, 10)}/${p.desde.slice(5, 7)} → ${p.hasta.slice(8, 10)}/${p.hasta.slice(5, 7)})`,
      cliente: p.cliente,
      cobradoTexto: m(p.precio, p.moneda),
      leTocaTexto: m(p.montoEntrenador, p.moneda),
      pagado: p.pagado,
      debe: p.debe,
    })),
  ].sort((a, b) => +new Date(b.fecha) - +new Date(a.fecha));
  return {
    clases: clases.map((c) => ({
      id: c.id,
      nombre: c.nombre,
      cuando: c.cuando,
      precioTexto: Number(c.precio ?? 0) > 0 ? m(c.precio, c.moneda) : null,
      pct: Number(c.pctEntrenador),
      estudiantes: Number(c.estudiantes),
      parteTexto: m(c.parte, c.moneda),
    })),
    cobros,
  };
}
