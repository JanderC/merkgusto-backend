/**
 * El dinero de los personalizados es de los entrenadores, no del gimnasio.
 * Estas fórmulas (sobre una venta con alias `v`) dicen qué parte de cada ticket es de personalizado,
 * para restarla de los ingresos del gimnasio en finanzas, el panel y los reportes.
 *  • Vendido: el subtotal de los renglones de personalizado.
 *  • Cobrado: la misma proporción de lo que se pagó del ticket, más la parte de personalizado
 *    de los abonos a deudas que venían de un ticket con personalizado.
 * El efectivo sí pasa por la caja (la cajera lo entrega en su cierre) y luego se le entrega al
 * entrenador con la categoría "Entrega de personalizados", que tampoco es gasto del gimnasio.
 */
import { sql } from 'kysely';

const pzDe = (alias: string) => sql<number>`coalesce((select sum(pi.subtotal_ref) from venta_items pi where pi.venta_id = ${sql.ref(`${alias}.id`)} and pi.tipo = 'personalizado'), 0)`;

/** Parte de personalizado de lo vendido en la venta `v` (moneda de referencia). */
export const pzVendido = pzDe('v');

/** Parte de personalizado de lo cobrado en la venta `v` (moneda de referencia). */
export const pzCobrado = sql<number>`(
  coalesce(${pzDe('v')} * v.pagado_ref / nullif(v.total_ref, 0), 0)
  + coalesce((
      select sum(ai.subtotal_ref * ${pzDe('o')} / nullif(o.total_ref, 0))
      from venta_items ai
      join deudas d on d.id = ai.referencia_id
      join ventas o on o.id = d.venta_id
      where ai.venta_id = v.id and ai.tipo = 'abono'
    ), 0)
)`;
