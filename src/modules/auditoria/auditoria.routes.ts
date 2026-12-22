/**
 * AUDITORÍA (solo el dueño): quién hizo cada cambio importante, cuándo y por qué.
 * Cada acción se cuenta en palabras ("María editó la membresía de Ana: fechas … · motivo …")
 * y se puede filtrar por fecha, persona, tipo o buscar un nombre.
 */
import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { ah, parse } from '../../lib/http.js';
import { fmt } from '../../lib/monedas.js';
import type { Moneda } from '../../db/types.js';

export const auditoriaRouter = Router();
const fechaISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const TZ = 'America/Caracas';

/** Grupos para filtrar (prefijo de la acción). */
export const GRUPOS: Record<string, string> = {
  membresia: 'Membresías',
  venta: 'Ventas',
  movimiento: 'Caja',
  devolucion: 'Devoluciones',
  producto: 'Productos e inventario',
  compra: 'Productos e inventario',
  cuenta_pagar: 'Lo que debemos',
  conteo: 'Productos e inventario',
  personalizado: 'Personalizados',
  entrenador: 'Entrenadores',
  socio: 'Clientes',
  clase: 'Clases',
  plan: 'Planes',
  tasas: 'Tasas',
  respaldo: 'Respaldos',
};

type Det = Record<string, unknown>;
type Nombres = { socios: Map<string, string>; productos: Map<number, string>; entrenadores: Map<string, string>; membresias: Map<string, string> };

const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const dinero = (n: unknown, m: unknown) => (typeof n === 'number' || (typeof n === 'string' && n !== '') ? fmt(Number(n), (s(m) || 'COP') as Moneda) : '');
const fecha = (iso: unknown) => (iso ? s(iso).slice(0, 10).split('-').reverse().join('/') : '');

/** La acción contada en palabras. */
function describir(accion: string, d: Det, n: Nombres): string {
  const socio = n.socios.get(s(d.socioId)) ?? n.membresias.get(s(d.membresiaId)) ?? '';
  const prod = n.productos.get(Number(d.productoId)) ?? '';
  const ent = n.entrenadores.get(s(d.entrenadorId)) ?? '';
  const motivo = d.motivo ? ` · motivo: ${s(d.motivo)}` : '';
  const a = (d.antes ?? {}) as Det;
  const b = (d.despues ?? {}) as Det;
  switch (accion) {
    case 'membresia.editada': {
      const cambios = [];
      if (a.fechaInicio !== b.fechaInicio || a.fechaFin !== b.fechaFin) cambios.push(`fechas ${fecha(a.fechaInicio)}–${fecha(a.fechaFin)} → ${fecha(b.fechaInicio)}–${fecha(b.fechaFin)}`);
      if (a.planId !== b.planId) cambios.push('cambió el plan');
      return `Editó la membresía de ${socio}: ${cambios.join(', ')}${motivo}`;
    }
    case 'membresia.dias_corridos':
      return `Corrió ${Number(d.dias) > 0 ? '+' : ''}${s(d.dias)} día(s) la membresía de ${socio}${motivo}`;
    case 'membresia.cortesia':
      return `Regaló ${s(d.dias)} día(s) a ${socio}${motivo}`;
    case 'membresia.congelada':
      return `Congeló la membresía de ${socio}${motivo}`;
    case 'membresia.reanudada':
      return `Reanudó la membresía de ${socio}: +${s(d.dias)} día(s) devueltos`;
    case 'membresia.anulada':
      return `Anuló una cortesía de ${socio}`;
    case 'venta.anulada':
      return `Anuló el ticket #${s(d.numero)} (${dinero(d.totalRef, 'COP')})${motivo}`;
    case 'puerta.abierta':
      return `Abrió la puerta · ${s(d.motivo)}`;
    case 'puerta.apertura_fallida':
      return `Intentó abrir la puerta y el lector no respondió · ${s(d.motivo)}`;
    case 'venta.pago_corregido':
      return `Corrigió el pago del ticket #${s(d.numero)}: ${s(d.antes)} → ${s(d.ahora)}${motivo}`;
    case 'movimiento.anulado':
      return `Anuló un movimiento de caja (#${s(d.id)})${motivo}`;
    case 'devolucion.registrada':
      return `Devolvió dinero${d.cliente ? ` a ${s(d.cliente)}` : ''}${d.numero ? ` del ticket #${s(d.numero)}` : Array.isArray(d.tickets) && d.tickets.length ? ` (ticket ${(d.tickets as unknown[]).map((x) => `#${s(x)}`).join(', ')})` : ''}${d.monto !== undefined ? `: ${dinero(d.monto, d.moneda)}` : ''}${d.items ? ` · ${s(d.items)}` : ''}${motivo}`;
    case 'producto.costo_subio':
      return `El proveedor subió el costo de ${s(d.producto)}: ${dinero(d.antes, d.moneda)} → ${dinero(d.ahora, d.moneda)} (+${s(d.pct)}%) · precio sugerido ${dinero(d.sugerido, d.moneda)}`;
    case 'devolucion.codigo_incorrecto':
      return 'Intentó una devolución con el código del supervisor incorrecto';
    case 'devolucion.consulta_ticket':
      return `Consultó el ticket #${s(d.numero)} para devolución`;
    case 'producto.precio':
      return `Cambió el precio de ${prod}: ${dinero(d.antes, d.moneda)} → ${dinero(d.ahora, d.moneda)}`;
    case 'producto.creado':
      return `Creó el producto ${s(d.nombre)} con ${s(d.stockInicial)} unidad(es) a ${dinero(d.precio, d.moneda)}`;
    case 'producto.ajuste':
      return `Ajustó ${prod}: el sistema decía ${s(d.antes)}, contó ${s(d.contado)} (${Number(d.diferencia) > 0 ? '+' : ''}${s(d.diferencia)})${motivo}`;
    case 'compra.registrada':
      return `Registró una compra${d.factura ? ` (factura ${s(d.factura)})` : ''} por ${dinero(d.total, d.moneda)}${(d.creados as unknown[] | undefined)?.length ? ` · nuevos: ${(d.creados as string[]).join(', ')}` : ''}`;
    case 'compra.pago':
      return `Pagó una compra a proveedor (${dinero(d.monto, d.moneda)})`;
    case 'cuenta_pagar.creada':
      return `Registró una cuenta por pagar a ${s(d.acreedor)}: ${s(d.concepto)} (${dinero(d.monto, d.moneda)})${d.vence ? ` · vence ${fecha(d.vence)}` : ''}`;
    case 'cuenta_pagar.pago':
      return `Pagó ${dinero(d.monto, d.moneda)} a ${s(d.acreedor)}${d.desdeCaja ? ' con dinero de una caja' : ''}`;
    case 'cuenta_pagar.anulada':
      return `Anuló la cuenta por pagar a ${s(d.acreedor)}${motivo}`;
    case 'cuenta_pagar.vence':
      return `Cambió el vencimiento de ${d.origen === 'compra' ? `la compra #${s(d.id)}` : `una cuenta por pagar`} a ${d.vence ? fecha(d.vence) : 'sin fecha'}`;
    case 'compra.anulada':
      return `Anuló la compra #${s(d.compraId)}${motivo}`;
    case 'conteo.cerrado':
      return `Cerró un conteo físico de inventario`;
    case 'personalizado.precio_especial':
      return d.tarifa !== undefined
        ? `Puso precio especial de personalizado a ${socio} con ${ent}: ${dinero(d.antes, d.moneda)} → ${dinero(d.ahora, d.moneda)} (${d.periodo === 'semanas' ? 'semana' : 'mes'}; tarifa ${dinero(d.tarifa, d.moneda)})`
        : `Cobró personalizado a ${socio} con ${ent} con un precio fuera de sus tarifas: ${dinero(d.ahora, d.moneda)}`;
    case 'personalizado.sin_cobro':
      return d.fechaInicio ? `Registró personalizado SIN COBRO a ${socio} con ${ent}: ${fecha(d.fechaInicio)}–${fecha(d.fechaFin)}${motivo}` : `Registró personalizado SIN COBRO a ${socio} con ${ent}${motivo}`;
    case 'personalizado.quitado':
      return `Quitó un personalizado sin cobro de ${socio} con ${ent}${motivo}`;
    case 'personalizado.editado':
      return `Cambió las fechas de un personalizado: ${fecha(a.fechaInicio)}–${fecha(a.fechaFin)} → ${fecha(b.fechaInicio)}–${fecha(b.fechaFin)}${motivo}`;
    case 'entrenador.pago':
      return `Le pagó a ${ent} (personalizados incluidos)`;
    case 'entrenador.pago_ajustado':
      return `Ajustó un pago a ${ent}: ${dinero(d.antes, d.moneda)} → ${dinero(d.ahora, d.moneda)}${motivo}`;
    case 'entrenador.pago_anulado':
      return `Anuló un pago a entrenador${motivo}`;
    case 'entrenador.tarifa_personalizado':
      return `Cambió la tarifa de personalizado de ${ent}`;
    case 'entrenador.acceso':
      return `Dio acceso a la app a ${ent}`;
    case 'entrenador.acceso_quitado':
      return `Quitó el acceso a la app a ${ent}`;
    case 'entrenador.marcacion.anulada':
      return `Anuló una marcación de ${ent}${motivo}`;
    case 'socio.entrenador':
      return `Asignó a ${socio} ${ent ? `con ${ent}` : 'sin entrenador'}`;
    case 'socio.editado':
      return `Editó los datos de ${socio}: ${((d.campos as string[]) ?? []).join(', ')}`;
    case 'socio.desactivado':
      return `Desactivó a ${socio} (se borra del lector)`;
    case 'socio.reactivado':
      return `Reactivó a ${socio}`;
    case 'socio.app_clave':
    case 'socio.app_clave_quitada':
    case 'socio.portal_enlace':
      return `${accion === 'socio.app_clave_quitada' ? 'Quitó la clave de la app' : accion === 'socio.portal_enlace' ? 'Generó enlace de la app' : 'Puso clave de la app'} de ${socio}`;
    case 'clase.cortesia':
      return `Dejó pasar a ${socio} a una clase como cortesía`;
    case 'clase.creada_entrenador':
      return `Un entrenador creó ${s(d.creadas)} clase(s)`;
    case 'plan.eliminado':
      return `Eliminó un plan`;
    case 'tasas.actualizadas':
      return `Actualizó las tasas del día`;
    case 'respaldo.creado':
      return 'Creó un respaldo de la base de datos';
    case 'respaldo.descargado':
      return 'Descargó un respaldo de la base de datos';
    default:
      return accion.replace(/[._]/g, ' ');
  }
}

auditoriaRouter.get(
  '/',
  ah(async (req, res) => {
    const q = parse(
      z.object({
        desde: fechaISO.optional(),
        hasta: fechaISO.optional(),
        usuarioId: z.string().max(40).optional(),
        grupo: z.string().max(30).optional(),
        buscar: z.string().trim().max(80).optional(),
        socioId: z.string().uuid().optional(),
        pagina: z.coerce.number().int().min(1).default(1),
        porPagina: z.coerce.number().int().min(10).max(500).default(50),
      }),
      req.query,
    );
    const local = sql<string>`(a.creado_en at time zone ${sql.lit(TZ)})::date`;
    let base = db.selectFrom('auditoria as a').leftJoin('usuarios as u', 'u.id', 'a.usuarioId');
    if (q.desde) base = base.where(local, '>=', q.desde);
    if (q.hasta) base = base.where(local, '<=', q.hasta);
    if (q.usuarioId === 'sistema') base = base.where('a.usuarioId', 'is', null);
    else if (q.usuarioId) base = base.where('a.usuarioId', '=', q.usuarioId);
    if (q.grupo) {
      const prefijos = Object.entries(GRUPOS).filter(([, g]) => g === q.grupo).map(([p]) => p);
      base = base.where((eb) => eb.or(prefijos.map((p) => eb('a.accion', 'like', `${p}.%`))));
    }
    if (q.socioId) base = base.where(sql<boolean>`a.detalle->>'socioId' = ${q.socioId} or a.detalle->>'membresiaId' in (select m.id::text from membresias m where m.socio_id = ${q.socioId})`);
    if (q.buscar) {
      // Por nombre de cliente/entrenador/producto (dentro del detalle) o por texto
      const like = `%${q.buscar.toLowerCase()}%`;
      base = base.where(
        sql<boolean>`(lower(a.accion) like ${like} or lower(a.detalle::text) like ${like}
          or a.detalle->>'socioId' in (select s.id::text from socios s where lower(s.nombre || ' ' || s.apellido) like ${like} or s.cedula ilike ${like})
          or a.detalle->>'entrenadorId' in (select e.id::text from entrenadores e where lower(e.nombre || ' ' || e.apellido) like ${like})
          or a.detalle->>'productoId' in (select p.id::text from productos p where lower(p.nombre) like ${like})
          or lower(coalesce(u.nombre, '')) like ${like})`,
      );
    }
    const [filas, total, usuarios] = await Promise.all([
      base
        .select(['a.id', 'a.accion', 'a.detalle', 'a.creadoEn', 'a.usuarioId', 'u.nombre as usuario', 'u.rol'])
        .orderBy('a.creadoEn', 'desc')
        .orderBy('a.id', 'desc')
        .limit(q.porPagina)
        .offset((q.pagina - 1) * q.porPagina)
        .execute(),
      base.select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow(),
      db.selectFrom('usuarios').select(['id', 'nombre', 'rol']).orderBy('nombre').execute(),
    ]);

    // Nombres de lo que se menciona (clientes, productos, entrenadores, membresías)
    const det = filas.map((f) => (f.detalle ?? {}) as Det);
    const ids = (k: string) => [...new Set(det.map((d) => s(d[k])).filter(Boolean))];
    const socioIds = ids('socioId').filter((x) => /^[0-9a-f-]{36}$/.test(x));
    const entIds = ids('entrenadorId').filter((x) => /^[0-9a-f-]{36}$/.test(x));
    const memIds = ids('membresiaId').filter((x) => /^[0-9a-f-]{36}$/.test(x));
    const prodIds = ids('productoId').map(Number).filter((x) => Number.isInteger(x) && x > 0);
    const [ss, ee, mm, pp] = await Promise.all([
      socioIds.length ? db.selectFrom('socios').select(['id', sql<string>`trim(nombre || ' ' || apellido)`.as('n')]).where('id', 'in', socioIds).execute() : [],
      entIds.length ? db.selectFrom('entrenadores').select(['id', sql<string>`trim(nombre || ' ' || apellido)`.as('n')]).where('id', 'in', entIds).execute() : [],
      memIds.length ? db.selectFrom('membresias as m').innerJoin('socios as s', 's.id', 'm.socioId').select(['m.id', 's.id as socioId', sql<string>`trim(s.nombre || ' ' || s.apellido)`.as('n')]).where('m.id', 'in', memIds).execute() : [],
      prodIds.length ? db.selectFrom('productos').select(['id', 'nombre as n']).where('id', 'in', prodIds).execute() : [],
    ]);
    const nombres: Nombres = {
      socios: new Map(ss.map((x) => [x.id, x.n])),
      entrenadores: new Map(ee.map((x) => [x.id, x.n])),
      membresias: new Map(mm.map((x) => [x.id, x.n])),
      productos: new Map(pp.map((x) => [x.id, x.n])),
    };
    const socioDe = new Map(mm.map((x) => [x.id, x.socioId]));

    res.json({
      total: total.n,
      pagina: q.pagina,
      porPagina: q.porPagina,
      filas: filas.map((f, i) => {
        const d = det[i]!;
        const prefijo = f.accion.split('.')[0]!;
        return {
          id: f.id,
          fecha: f.creadoEn,
          accion: f.accion,
          grupo: GRUPOS[prefijo] ?? 'Otros',
          usuario: f.usuario ?? (f.accion.startsWith('clase.creada_entrenador') ? 'Entrenador (app)' : 'Sistema'),
          rol: f.rol,
          texto: describir(f.accion, d, nombres),
          socioId: s(d.socioId) || socioDe.get(s(d.membresiaId)) || null,
          detalle: d,
        };
      }),
      usuarios,
      grupos: [...new Set(Object.values(GRUPOS))],
    });
  }),
);
