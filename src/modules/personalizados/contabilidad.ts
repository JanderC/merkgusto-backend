/**
 * El dinero de los personalizados (y la parte del profesor de las clases) es de los entrenadores, no del gimnasio.
 * Estas fórmulas (sobre una venta con alias `v`) dicen qué parte de cada ticket es de personalizado,
 * para restarla de los ingresos del gimnasio en finanzas, el panel y los reportes.
 *  • Vendido: el subtotal de los renglones de personalizado.
 *  • Cobrado: la misma proporción de lo que se pagó del ticket, más la parte de personalizado
 *    de los abonos a deudas que venían de un ticket con personalizado.
 * Desde los turnos con `pz_aparte` el dinero de personalizado se aparta (sobre del entrenador) y no
 * entra al cuadre de la caja; se le entrega al entrenador cuando cobra, con la categoría
 * "Entrega de personalizados", que tampoco es gasto del gimnasio.
 */
import { sql } from 'kysely';

// Personalizado: todo es del entrenador. Clase: la parte del profesor (% guardado al cobrar).
const pzDe = (alias: string) =>
  sql<number>`coalesce((select sum(case when pi.tipo = 'personalizado' then pi.subtotal_ref else pi.subtotal_ref * coalesce((pi.datos->>'pctEntrenador')::numeric, 0) / 100 end) from venta_items pi where pi.venta_id = ${sql.ref(`${alias}.id`)} and pi.tipo in ('personalizado', 'clase')), 0)`;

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

// Solo personalizados (sin la parte de los profesores de clases) de la venta con ese alias
const pzSoloDe = (alias: string) =>
  sql<number>`coalesce((select sum(pi.subtotal_ref) from venta_items pi where pi.venta_id = ${sql.ref(`${alias}.id`)} and pi.tipo = 'personalizado'), 0)`;

/**
 * Parte del ticket `v` que se APARTA para los entrenadores (sobre del personalizado), de 0 a 1.
 * Cuenta los personalizados del ticket y la parte de personalizado de sus abonos a deudas.
 * Multiplicada por cada pago del ticket da lo que de ese pago no entra al cuadre de la caja.
 */
export const pzParteApartada = sql<number>`coalesce((
  ${pzSoloDe('v')}
  + coalesce((
      select sum(ai.subtotal_ref * ${pzSoloDe('o')} / nullif(o.total_ref, 0))
      from venta_items ai
      join deudas d on d.id = ai.referencia_id
      join ventas o on o.id = d.venta_id
      where ai.venta_id = v.id and ai.tipo = 'abono'
    ), 0)
) / nullif(v.total_ref, 0), 0)`;
