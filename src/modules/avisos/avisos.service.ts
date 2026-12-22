/**
 * AVISOS DE CAMBIOS: cada vez que alguien corrige algo que ya pasó (un cobro, unas fechas,
 * un ticket, una liquidación…) se avisa en el sistema.
 *  • Administración (dueño y administrador de caja) ve todos los cambios.
 *  • Cada entrenador ve los que tocan a sus clientes o a su dinero.
 * Se arman desde la auditoría: no hace falta registrarlos aparte.
 */
import { sql } from 'kysely';
import { db } from '../../db/index.js';
import type { Moneda } from '../../db/types.js';
import { fmt } from '../../lib/monedas.js';

/** Acciones que son "cambios" sobre algo ya hecho. */
export const ACCIONES_AVISO = [
  'personalizado.cobro_corregido',
  'personalizado.editado',
  'personalizado.entrenador_cambiado',
  'personalizado.sin_cobro',
  'personalizado.quitado',
  'entrenador.pago',
  'entrenador.pago_anulado',
  'entrenador.pago_ajustado',
  'entrenador.pago_caja',
  'venta.anulada',
  'venta.pago_corregido',
  'membresia.editada',
  'membresia.dias_corridos',
  'membresia.cortesia',
  'movimiento.anulado',
  'devolucion.registrada',
  'producto.costo_subio',
  'compra.pago',
  'compra.anulada',
  'cuenta_pagar.creada',
  'cuenta_pagar.pago',
  'cuenta_pagar.anulada',
] as const;

type Det = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const dinero = (n: unknown, m: unknown) => (n === null || n === undefined || n === '' ? '' : fmt(Number(n), (s(m) || 'COP') as Moneda));
const dia = (iso: unknown) => {
  if (!iso) return '';
  const [y, m, d] = s(iso).slice(0, 10).split('-').map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString('es-VE', { day: 'numeric', month: 'short' });
};
const periodo = (p: unknown, c: unknown) => (p === 'semanas' ? `${s(c)} semana${Number(c) === 1 ? '' : 's'}` : `${s(c)} mes${Number(c) === 1 ? '' : 'es'}`);

interface Fila {
  id: number;
  accion: string;
  detalle: unknown;
  creadoEn: Date;
  usuario: string | null;
  entrenadorId: string | null;
  entrenador: string | null;
  cliente: string | null;
  pagoTotal: string | null;
  pagoMoneda: string | null;
}

function texto(f: Fila, quien?: string) {
  const paraEntrenador = !!quien;
  const d = (f.detalle ?? {}) as Det;
  const a = (d.antes ?? {}) as Det;
  const b = (d.despues ?? {}) as Det;
  const cli = f.cliente ? ` de ${f.cliente}` : '';
  const con = !paraEntrenador && f.entrenador ? ` con ${f.entrenador}` : '';
  const motivo = d.motivo ? s(d.motivo) : null;
  switch (f.accion) {
    case 'personalizado.cobro_corregido':
      return {
        titulo: `Se corrigió el cobro del personalizado${cli}${con}`,
        detalle: b.periodo
          ? `Antes: ${periodo(a.periodo, a.cantidad)} por ${dinero(a.precio, d.moneda)}. Ahora: ${periodo(b.periodo, b.cantidad)} por ${dinero(b.precio, d.moneda)}, del ${dia(b.fechaInicio)} al ${dia(b.fechaFin)}${d.ticket ? ` · ticket #${s(d.ticket)}` : ''}`
          : `Antes: ${dinero(a.precio, d.moneda)}. Ahora: ${dinero(b.precio, d.moneda)}${d.ticket ? ` · ticket #${s(d.ticket)}` : ''}`,
        motivo,
      };
    case 'personalizado.editado':
      return { titulo: `Cambiaron las fechas del personalizado${cli}${con}`, detalle: `${dia(a.fechaInicio)}–${dia(a.fechaFin)} → ${dia(b.fechaInicio)}–${dia(b.fechaFin)}`, motivo };
    case 'personalizado.entrenador_cambiado':
      return paraEntrenador
        ? quien === d.entrenadorId
          ? { titulo: `Te pasaron el personalizado${cli}`, detalle: `Estaba a nombre de ${s(d.antes)}; ahora es tuyo`, motivo }
          : { titulo: `Se quitó de tu lista el personalizado${cli}`, detalle: `Era de ${s(d.despues)}`, motivo }
        : { titulo: `Se cambió el entrenador del personalizado${cli}`, detalle: `${s(d.antes)} → ${s(d.despues)}`, motivo };
    case 'personalizado.sin_cobro':
      return { titulo: `Se registró un personalizado sin cobro${cli}${con}`, detalle: d.fechaInicio ? `Del ${dia(d.fechaInicio)} al ${dia(d.fechaFin)}` : 'Queda como pagado hasta tu próximo cobro', motivo };
    case 'personalizado.quitado':
      return { titulo: `Se quitó un personalizado sin cobro${cli}${con}`, detalle: 'Se había registrado por error', motivo };
    case 'entrenador.pago':
      return { titulo: paraEntrenador ? 'Se registró tu pago' : `Se le pagó a ${f.entrenador ?? 'un entrenador'}`, detalle: dinero(d.total, d.moneda), motivo: null };
    case 'entrenador.pago_anulado':
      return {
        titulo: paraEntrenador ? `Se anuló tu pago${f.pagoTotal ? ` de ${dinero(f.pagoTotal, f.pagoMoneda)}` : ''}` : `Se anuló el pago a ${f.entrenador ?? 'un entrenador'}${f.pagoTotal ? ` de ${dinero(f.pagoTotal, f.pagoMoneda)}` : ''}`,
        detalle: 'Lo que incluía vuelve a quedar pendiente y se le vuelve a liquidar',
        motivo,
      };
    case 'entrenador.pago_ajustado':
      return {
        titulo: paraEntrenador ? 'Se ajustó tu pago' : `Se ajustó el pago a ${f.entrenador ?? 'un entrenador'}`,
        detalle: `${dinero(d.antes, d.moneda)} → ${dinero(d.ahora, d.moneda)}${f.cliente ? ` · el personalizado de ${f.cliente} queda para el próximo pago` : ''}`,
        motivo,
      };
    case 'entrenador.pago_caja':
      return { titulo: paraEntrenador ? 'Te entregaron dinero desde la caja' : `Le entregaron dinero a ${f.entrenador ?? s(d.entrenador)} desde la caja`, detalle: `${dinero(d.monto, d.moneda)} · se descuenta de lo acumulado`, motivo: null };
    case 'venta.anulada':
      return { titulo: `Se anuló el ticket #${s(d.numero)}`, detalle: dinero(d.totalRef, 'COP'), motivo };
    case 'venta.pago_corregido':
      return { titulo: `Se corrigió el pago del ticket #${s(d.numero)}`, detalle: `${s(d.antes)} → ${s(d.ahora)}`, motivo };
    case 'membresia.editada':
      return { titulo: `Se editó la membresía${cli}`, detalle: a.fechaFin !== b.fechaFin || a.fechaInicio !== b.fechaInicio ? `${dia(a.fechaInicio)}–${dia(a.fechaFin)} → ${dia(b.fechaInicio)}–${dia(b.fechaFin)}` : 'Cambió el plan', motivo };
    case 'membresia.dias_corridos':
      return { titulo: `Se corrieron ${s(d.dias)} día(s) la membresía${cli}`, detalle: '', motivo };
    case 'membresia.cortesia':
      return { titulo: `Cortesía de ${s(d.dias)} día(s)${cli}`, detalle: '', motivo };
    case 'compra.pago':
      return { titulo: `Se abonó ${d.moneda ? dinero(d.monto, d.moneda) : ''} a ${s(d.proveedor) || 'un proveedor'}`.replace('  ', ' '), detalle: `Compra #${s(d.compraId)}${d.desdeCaja ? ' · salió de una caja abierta' : ''}`, motivo: null };
    case 'compra.anulada':
      return { titulo: `Se anuló la compra #${s(d.compraId)}`, detalle: 'La mercancía salió del inventario', motivo };
    case 'cuenta_pagar.creada':
      return { titulo: `Nueva cuenta por pagar: ${s(d.acreedor)}`, detalle: `${s(d.concepto)} · ${dinero(d.monto, d.moneda)}${d.vence ? ` · vence ${dia(d.vence)}` : ''}`, motivo: null };
    case 'cuenta_pagar.pago':
      return { titulo: `Se pagó ${dinero(d.monto, d.moneda)} a ${s(d.acreedor)}`, detalle: `${Number(d.saldo) > 0 ? `Queda debiendo ${dinero(d.saldo, d.moneda)}` : 'Quedó saldada'}${d.desdeCaja ? ' · salió de una caja abierta' : ''}`, motivo: null };
    case 'cuenta_pagar.anulada':
      return { titulo: `Se anuló la cuenta por pagar a ${s(d.acreedor)}`, detalle: '', motivo };
    case 'movimiento.anulado':
      return { titulo: `Se anuló un movimiento de caja (#${s(d.id)})`, detalle: '', motivo };
    case 'producto.costo_subio':
      return {
        titulo: `Subió el costo de ${s(d.producto)}: ${dinero(d.antes, d.moneda)} → ${dinero(d.ahora, d.moneda)} (+${s(d.pct)}%)`,
        detalle: `Se vende a ${dinero(d.precio, d.moneda)} · para mantener el margen: ${dinero(d.sugerido, d.moneda)}`,
        motivo: null,
      };
    case 'devolucion.registrada':
      return {
        titulo: `Dinero devuelto${d.cliente ? ` a ${s(d.cliente)}` : ''}${d.monto !== undefined ? `: ${dinero(d.monto, d.moneda)}` : ''}`,
        detalle: [
          s(d.items),
          d.metodo ? `por ${s(d.metodo)}` : '',
          Array.isArray(d.tickets) && d.tickets.length ? `ticket ${(d.tickets as unknown[]).map((x) => `#${s(x)}`).join(', ')}` : d.numero ? `ticket #${s(d.numero)}` : '',
          Number(d.merma) > 0 ? `${s(d.merma)} dañado(s) a merma` : '',
          d.tipo === 'plan' ? 'el plan quedó anulado' : d.tipo === 'clase' ? 'se quitó de la clase' : '',
          d.sinCaja ? 'salió de administración' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        motivo,
      };
    default:
      return { titulo: f.accion, detalle: '', motivo };
  }
}

/** Avisos de los últimos días. Con entrenadorId: solo los que le tocan a él. */
export async function listarAvisos(o: { entrenadorId?: string; dias?: number; limite?: number } = {}) {
  const dias = o.dias ?? 30;
  let q = db
    .selectFrom('auditoria as a')
    .leftJoin('usuarios as u', 'u.id', 'a.usuarioId')
    .leftJoin('personalizados as p', (j) => j.on(sql<boolean>`p.id = case when a.detalle->>'personalizadoId' ~ '^[0-9]+$' then (a.detalle->>'personalizadoId')::int end`))
    .leftJoin('entrenadorPagos as ep', (j) => j.on(sql<boolean>`ep.id = case when a.detalle->>'pagoId' ~ '^[0-9]+$' then (a.detalle->>'pagoId')::int end`))
    .leftJoin('membresias as m', (j) => j.on(sql<boolean>`m.id::text = a.detalle->>'membresiaId'`))
    .select([
      'a.id',
      'a.accion',
      'a.detalle',
      'a.creadoEn',
      'u.nombre as usuario',
      sql<string | null>`coalesce(a.detalle->>'entrenadorId', p.entrenador_id::text, ep.entrenador_id::text)`.as('entrenadorId'),
      sql<string | null>`(select trim(e.nombre || ' ' || e.apellido) from entrenadores e where e.id::text = coalesce(a.detalle->>'entrenadorId', p.entrenador_id::text, ep.entrenador_id::text))`.as('entrenador'),
      sql<string | null>`(select trim(x.nombre || ' ' || x.apellido) from socios x where x.id::text = coalesce(a.detalle->>'socioId', p.socio_id::text, m.socio_id::text))`.as('cliente'),
      sql<string | null>`ep.total::text`.as('pagoTotal'),
      sql<string | null>`ep.moneda`.as('pagoMoneda'),
    ])
    .where('a.accion', 'in', [...ACCIONES_AVISO])
    .where('a.creadoEn', '>', sql<Date>`now() - (${dias} || ' days')::interval`)
    .orderBy('a.creadoEn', 'desc')
    .orderBy('a.id', 'desc')
    .limit(o.limite ?? 60);
  if (o.entrenadorId) {
    q = q.where(sql<boolean>`(coalesce(a.detalle->>'entrenadorId', p.entrenador_id::text, ep.entrenador_id::text) = ${o.entrenadorId} or a.detalle->>'entrenadorAnteriorId' = ${o.entrenadorId})`);
  }
  const filas = (await q.execute()) as Fila[];
  return filas.map((f) => ({ id: f.id, fecha: f.creadoEn, accion: f.accion, quien: f.usuario ?? 'Sistema', entrenador: f.entrenador, cliente: f.cliente, ...texto(f, o.entrenadorId) }));
}
