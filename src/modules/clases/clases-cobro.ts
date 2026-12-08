/**
 * CLASES CON PRECIO (bailoterapia, funcional…)
 *
 *  • Cada clase puede tener precio. Se vende aparte, como un producto: la paga cualquiera,
 *    tenga o no mensualidad, en caja como un renglón del ticket, y queda inscrito con su pago.
 *  • Al darle entrada, si pagó, queda "pagó su pase" con su ticket. Si la clase tiene precio,
 *    "pagó su pase" ya no se puede marcar sin cobro real: se cobra en caja o es cortesía.
 *  • Anular el ticket deja la inscripción sin pago.
 *  • Reparto: una parte es del profesor que la da (por defecto la mitad, "% para el profesor").
 *    Esa parte no es ingreso del gimnasio: se le entrega en Entrenadores › Pagos ("Entrega de clases").
 *    Si la clase no tiene profesor asignado, todo es del gimnasio.
 */
import { sql } from 'kysely';
import { getConfig } from '../configuracion/config.service.js';
import type { Db } from '../../db/index.js';
import { badRequest, conflict, notFound } from '../../lib/http.js';
import type { Moneda } from '../../db/types.js';
import { convertir, fmt, redondear, type Tasas } from '../../lib/monedas.js';
import { hoy } from '../../lib/util.js';
import { baseClases } from './clases.routes.js';

/** Revisa la clase y arma el renglón del ticket (dentro de la transacción de la venta). */
export async function prepararClase(trx: Db, socioId: string | null, claseId: number, cantidad = 1) {
  const c = await baseClases().where('c.id', '=', claseId).executeTakeFirst();
  if (!c) throw notFound('Clase no encontrada');
  if (c.estado === 'cancelada') throw badRequest(`La clase ${c.nombre} está cancelada`);
  if (c.dia < hoy()) throw badRequest(`La clase ${c.nombre} ya pasó`);
  const fila = await trx.selectFrom('clases').select(['precio', 'moneda', 'cupo', 'pctEntrenador', 'entrenadorId']).where('id', '=', c.id).forUpdate().executeTakeFirstOrThrow();
  const precio = Number(fila.precio ?? 0);
  if (!(precio > 0)) throw badRequest(`La clase ${c.nombre} no tiene precio: ponle precio en Clases › editar, o déjalo pasar desde la clase`);
  // Con cliente: una persona (queda inscrita a su nombre). Sin cliente: N personas sin nombre (como un producto).
  const personas = socioId ? 1 : cantidad;
  const ins = socioId ? await trx.selectFrom('claseInscritos').select(['id', 'ventaId']).where('claseId', '=', c.id).where('socioId', '=', socioId).executeTakeFirst() : undefined;
  if (ins?.ventaId) throw conflict(`Ya pagó la clase ${c.nombre}`);
  const nuevas = ins ? 0 : personas;
  if (nuevas && fila.cupo) {
    const n = await trx.selectFrom('claseInscritos').select(sql<number>`count(*)::int`.as('n')).where('claseId', '=', c.id).executeTakeFirstOrThrow();
    if (n.n + nuevas > fila.cupo) throw conflict(n.n >= fila.cupo ? `Cupo lleno en ${c.nombre}: ${n.n} de ${fila.cupo}` : `En ${c.nombre} solo quedan ${fila.cupo - n.n} cupo(s)`);
  }
  const dia = c.dia.split('-').reverse().slice(0, 2).join('/');
  // Parte del profesor (si la clase no tiene profesor, todo es del gimnasio)
  const pctEntrenador = fila.entrenadorId ? Number(fila.pctEntrenador) : 0;
  return {
    clase: c,
    precio,
    moneda: fila.moneda,
    descripcion: `Clase ${c.nombre} (${dia} ${c.hora})`,
    inscripcionId: ins?.id ?? null,
    personas,
    entrenadorId: fila.entrenadorId,
    pctEntrenador,
    montoEntrenador: Math.round(((precio * pctEntrenador) / 100) * 100) / 100,
  };
}

/** Lo inscribe (o marca su inscripción) como pagado con este ticket. */
export async function inscribirPagado(
  trx: Db,
  a: { claseId: number; socioId: string | null; ventaId: string; usuarioId: string; inscripcionId: number | null; entrenadorId: string | null; montoEntrenador: number; moneda: Moneda; personas?: number },
) {
  const pago = { ventaId: a.ventaId, entrenadorId: a.montoEntrenador > 0 ? a.entrenadorId : null, montoEntrenador: a.montoEntrenador, moneda: a.moneda, entrenadorPagoId: null };
  if (!a.socioId) {
    // Sin cliente: una inscripción sin nombre por persona (ocupa cupo y le da su parte al profesor)
    await trx
      .insertInto('claseInscritos')
      .values(Array.from({ length: a.personas ?? 1 }, () => ({ claseId: a.claseId, socioId: null, inscritoPor: a.usuarioId, ...pago })))
      .execute();
    return;
  }
  if (a.inscripcionId) {
    await trx.updateTable('claseInscritos').set(pago).where('id', '=', a.inscripcionId).execute();
  } else {
    await trx.insertInto('claseInscritos').values({ claseId: a.claseId, socioId: a.socioId, inscritoPor: a.usuarioId, ...pago }).execute();
  }
}

/** Categoría del egreso con que se le entrega al profesor su parte de las clases (no es gasto del gimnasio). */
export const CATEGORIA_ENTREGA_CLASES = 'Entrega de clases';

/**
 * Parte de las clases cobradas que se le debe a cada profesor (aún no pagada) hasta la fecha de corte.
 *  • listos: el cliente pagó completo. • retenidos: quedó debiendo (entra cuando termine de pagar).
 */
export async function clasesPorLiquidar(dbx: Db, entrenadorIds: string[], hasta: string, monedaPago: (id: string) => Moneda, t: Tasas, bloquear = false) {
  const out = new Map<string, ReturnType<typeof vacio>>();
  for (const id of entrenadorIds) out.set(id, vacio());
  if (!entrenadorIds.length) return out;
  const { pagosDesde } = await getConfig('entrenadores');
  let q = dbx
    .selectFrom('claseInscritos as i')
    .innerJoin('clases as c', 'c.id', 'i.claseId')
    .leftJoin('socios as s', 's.id', 'i.socioId')
    .innerJoin('ventas as v', 'v.id', 'i.ventaId')
    .select([
      'i.id',
      'i.entrenadorId',
      'i.montoEntrenador',
      'i.moneda',
      'c.nombre as clase',
      'c.pctEntrenador',
      'v.numero as ticket',
      'v.creadoEn',
      sql<string>`coalesce(trim(s.nombre || ' ' || s.apellido), 'Sin nombre')`.as('cliente'),
      sql<boolean>`exists (select 1 from deudas d where d.venta_id = i.venta_id and d.estado = 'pendiente')`.as('debe'),
    ])
    .where('i.entrenadorId', 'in', entrenadorIds)
    .where('i.entrenadorPagoId', 'is', null)
    .where('i.montoEntrenador', '>', 0 as never)
    .where('v.estado', '=', 'pagada')
    .where(sql`v.creado_en::date`, '<=', hasta)
    // Lo cobrado antes de la fecha de corte ya se les pagó por fuera
    .$if(!!pagosDesde, (qb) => qb.where(sql`(v.creado_en at time zone 'America/Caracas')::date`, '>=', pagosDesde))
    .orderBy('v.creadoEn');
  if (bloquear) q = q.forUpdate(['i']) as typeof q;
  for (const f of await q.execute()) {
    const r = out.get(f.entrenadorId!)!;
    const m = monedaPago(f.entrenadorId!);
    const enPago = convertir(Number(f.montoEntrenador), (f.moneda ?? 'COP') as Moneda, m, t);
    const det = { id: f.id, cliente: f.cliente, clase: f.clase, ticket: f.ticket, fecha: f.creadoEn, pct: Number(f.pctEntrenador), leTocaTexto: fmt(Number(f.montoEntrenador), (f.moneda ?? 'COP') as Moneda), enPago: redondear(enPago, m) };
    if (f.debe) {
      r.retenidos.push(det);
      r.retenido += enPago;
    } else {
      r.listos.push(det);
      r.monto += enPago;
    }
  }
  for (const [id, r] of out) {
    const m = monedaPago(id);
    r.monto = redondear(r.monto, m);
    r.retenido = redondear(r.retenido, m);
    r.montoTexto = fmt(r.monto, m);
    r.retenidoTexto = fmt(r.retenido, m);
  }
  return out;
}
function vacio() {
  type Det = { id: number; cliente: string; clase: string; ticket: number | null; fecha: Date; pct: number; leTocaTexto: string; enPago: number };
  return { monto: 0, montoTexto: '', retenido: 0, retenidoTexto: '', listos: [] as Det[], retenidos: [] as Det[] };
}

/** Al anular el ticket: la inscripción queda sin pago (si ya entró como "pagó su pase", pasa a cortesía para no inventar dinero). */
export async function anularClasesDeVenta(trx: Db, ventaId: string) {
  const pagada = await trx.selectFrom('claseInscritos').select('id').where('ventaId', '=', ventaId).where('entrenadorPagoId', 'is not', null).executeTakeFirst();
  if (pagada) throw conflict('Este ticket tiene una clase cuya parte ya se le pagó al profesor. Anula primero ese pago en Entrenadores › Pagos.');
  // Las vendidas sin cliente se quitan (liberan el cupo); las de un cliente quedan inscritas sin pago
  await trx.deleteFrom('claseInscritos').where('ventaId', '=', ventaId).where('socioId', 'is', null).where('asistioEn', 'is', null).execute();
  await trx
    .updateTable('claseInscritos')
    .set({ cobertura: sql`case when cobertura = 'pase' then 'cortesia' else cobertura end` as never, ventaId: null, montoEntrenador: null, entrenadorId: null })
    .where('ventaId', '=', ventaId)
    .execute();
}
