/**
 * Pago a entrenadores desde la caja: la cajera le entrega dinero (ej. Rolando pide 50 mil).
 *  • Sale de la caja de la cajera: es un egreso de su turno y su cierre lo descuenta.
 *  • Se le descuenta de lo que tiene acumulado (personalizados y clases): al liquidarle en
 *    Pagos se resta lo que ya se llevó.
 *  • No es gasto del gimnasio: es dinero del entrenador que se le adelanta.
 */
import { sql } from 'kysely';
import { db, type Db } from '../../db/index.js';
import type { Moneda } from '../../db/types.js';
import { badRequest, conflict, notFound } from '../../lib/http.js';
import { convertir, fmt, redondear, type Tasas } from '../../lib/monedas.js';
import { egresoAdministracion, exigirTurnoDelDia, turnoAbierto } from '../caja/caja.service.js';
import { porLiquidar } from '../personalizados/personalizados.service.js';
import { clasesPorLiquidar } from '../clases/clases-cobro.js';
import { getTasas } from '../tasas/tasas.service.js';
import { hoy } from '../../lib/util.js';

export const CATEGORIA_PAGO_ENTRENADOR = 'Pago a entrenador';

type DetAdelanto = { id: number; fecha: Date; montoTexto: string; entregadoTexto: string; metodo: string; cajera: string; enPago: number };

/** Lo que cada entrenador ya se llevó de la caja y todavía no se ha descontado en una liquidación. */
export async function adelantosPendientes(dbx: Db, entrenadorIds: string[], monedaPago: (id: string) => Moneda, t: Tasas, bloquear = false) {
  const out = new Map<string, { monto: number; montoTexto: string; detalle: DetAdelanto[] }>();
  for (const id of entrenadorIds) out.set(id, { monto: 0, montoTexto: fmt(0, monedaPago(id)), detalle: [] });
  if (!entrenadorIds.length) return out;
  let q = dbx
    .selectFrom('entrenadorAdelantos as a')
    .innerJoin('cajaMovimientos as m', 'm.id', 'a.movimientoId')
    .innerJoin('usuarios as u', 'u.id', 'm.usuarioId')
    .innerJoin('metodosPago as mp', 'mp.codigo', 'm.metodo')
    .select(['a.id', 'a.entrenadorId', 'a.monto', 'a.moneda', 'a.creadoEn', 'm.monto as entregado', 'm.moneda as monedaEntregada', 'mp.nombre as metodo', 'u.nombre as cajera'])
    .where('a.entrenadorId', 'in', entrenadorIds)
    .where('a.entrenadorPagoId', 'is', null)
    .where('m.anulado', '=', false)
    .orderBy('a.creadoEn');
  if (bloquear) q = q.forUpdate(['a']) as typeof q;
  for (const a of await q.execute()) {
    const r = out.get(a.entrenadorId)!;
    const m = monedaPago(a.entrenadorId);
    const enPago = redondear(convertir(Number(a.monto), a.moneda, m, t), m);
    r.monto += enPago;
    r.detalle.push({ id: a.id, fecha: a.creadoEn, montoTexto: fmt(enPago, m), entregadoTexto: fmt(Number(a.entregado), a.monedaEntregada), metodo: a.metodo, cajera: a.cajera, enPago });
  }
  for (const [id, r] of out) {
    r.monto = redondear(r.monto, monedaPago(id));
    r.montoTexto = fmt(r.monto, monedaPago(id));
  }
  return out;
}

/** Cuánto tiene cada entrenador disponible para pedir en caja: lo acumulado (personalizados + clases) menos lo que ya se llevó. */
export async function saldosEntrenadores(dbx: Db = db) {
  const lista = await dbx.selectFrom('entrenadores').select(['id', 'nombre', 'apellido', 'pagoMoneda']).where('activo', '=', true).orderBy('nombre').execute();
  const ids = lista.map((e) => e.id);
  const mon = (id: string) => lista.find((e) => e.id === id)!.pagoMoneda;
  const t = await getTasas();
  const h = hoy();
  const [pz, cl, ad] = await Promise.all([porLiquidar(dbx, ids, h, mon, t), clasesPorLiquidar(dbx, ids, h, mon, t), adelantosPendientes(dbx, ids, mon, t)]);
  return lista.map((e) => {
    const m = e.pagoMoneda;
    const acumulado = redondear(pz.get(e.id)!.monto + cl.get(e.id)!.monto, m);
    const llevado = ad.get(e.id)!.monto;
    const disponible = redondear(acumulado - llevado, m);
    return {
      id: e.id,
      nombre: `${e.nombre} ${e.apellido}`.trim(),
      moneda: m,
      acumulado,
      acumuladoTexto: fmt(acumulado, m),
      llevado,
      llevadoTexto: fmt(llevado, m),
      disponible,
      disponibleTexto: fmt(disponible, m),
    };
  });
}

/** La cajera le entrega dinero de su caja a un entrenador (queda en su cierre y se le descuenta al entrenador). */
export async function pagarDesdeCaja(
  usuario: { id: string; rol: string },
  input: { entrenadorId: string; metodo: string; moneda: Moneda; monto: number; nota?: string | null },
) {
  const turno = await turnoAbierto(usuario.id);
  if (!turno) throw conflict('Abre tu turno de caja para entregarle dinero a un entrenador');
  exigirTurnoDelDia(turno);
  return db.transaction().execute(async (trx) => {
    // Bloquea al entrenador: dos cajas no le pueden dar el mismo saldo a la vez
    const e = await trx.selectFrom('entrenadores').select(['id', 'nombre', 'apellido', 'pagoMoneda', 'activo']).where('id', '=', input.entrenadorId).forUpdate().executeTakeFirst();
    if (!e) throw notFound('Entrenador no encontrado');
    if (!e.activo) throw badRequest('Ese entrenador está inactivo');
    const nombre = `${e.nombre} ${e.apellido}`.trim();
    const t = await getTasas();
    const monto = redondear(input.monto, input.moneda);
    if (monto <= 0) throw badRequest('Escribe cuánto le entregas');
    const enPago = redondear(convertir(monto, input.moneda, e.pagoMoneda, t), e.pagoMoneda);
    // Candado: la cajera no le puede dar más de lo que tiene acumulado
    const saldo = (await saldosEntrenadores(trx)).find((s) => s.id === e.id)!;
    if (usuario.rol === 'cajero' && enPago > saldo.disponible + 0.01) {
      throw badRequest(
        saldo.disponible > 0
          ? `${nombre} solo tiene ${saldo.disponibleTexto} disponible (acumulado ${saldo.acumuladoTexto}, ya se llevó ${saldo.llevadoTexto}). Para darle más, que lo autorice administración.`
          : `${nombre} no tiene dinero acumulado por cobrar${saldo.llevado > 0 ? ` (ya se llevó ${saldo.llevadoTexto})` : ''}. Para darle un adelanto, que lo autorice administración.`,
      );
    }
    const nota = input.nota?.trim();
    const mov = await egresoAdministracion(trx, {
      usuarioId: usuario.id,
      categoria: CATEGORIA_PAGO_ENTRENADOR,
      concepto: `Pago a ${nombre}${nota ? ` · ${nota}` : ''} (se descuenta de lo que tiene acumulado)`,
      metodo: input.metodo,
      moneda: input.moneda,
      monto,
      tasas: t,
      turnoId: turno.id,
    });
    const a = await trx
      .insertInto('entrenadorAdelantos')
      .values({ entrenadorId: e.id, movimientoId: mov.id, monto: enPago, moneda: e.pagoMoneda })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('auditoria')
      .values({ usuarioId: usuario.id, accion: 'entrenador.pago_caja', detalle: JSON.stringify({ adelantoId: a.id, movimientoId: mov.id, entrenadorId: e.id, entrenador: nombre, monto, moneda: input.moneda, enPago, monedaPago: e.pagoMoneda }) })
      .execute();
    const quedan = redondear(saldo.disponible - enPago, e.pagoMoneda);
    return { id: a.id, movimientoId: mov.id, entrenador: nombre, entregadoTexto: fmt(monto, input.moneda), descontadoTexto: fmt(enPago, e.pagoMoneda), quedaTexto: fmt(quedan, e.pagoMoneda), queda: quedan };
  });
}

/** Al anular el egreso: si ya se descontó en una liquidación, no se puede. */
export async function adelantoDeMovimiento(dbx: Db, movimientoId: number) {
  return dbx
    .selectFrom('entrenadorAdelantos as a')
    .leftJoin('entrenadorPagos as p', 'p.id', 'a.entrenadorPagoId')
    .select(['a.id', 'a.entrenadorPagoId', sql<boolean>`coalesce(p.anulado, true)`.as('pagoAnulado')])
    .where('a.movimientoId', '=', movimientoId)
    .executeTakeFirst();
}
