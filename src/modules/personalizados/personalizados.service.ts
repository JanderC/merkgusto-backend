/**
 * ENTRENAMIENTO PERSONALIZADO (sin fechas)
 *
 *  Cobro:   en caja, como un renglón más del ticket. La cajera escoge uno de los precios del
 *           entrenador (o el especial del cliente). No hay semanas, meses ni fechas.
 *           Al cobrarlo el cliente queda asignado a ese entrenador (lo ve en su app).
 *  Estado:  pagado (el entrenador todavía no ha cobrado) · debe (pagó una parte) · no ha pagado.
 *           Queda "pagado" hasta que el entrenador cobra su liquidación: ahí se le quita al cliente
 *           y vuelve a "no ha pagado" hasta que pague uno nuevo.
 *  Dinero:  es del entrenador, no del gimnasio. La cajera lo aparta (sobre del entrenador): no entra
 *           al cuadre de la caja ni a los ingresos del gimnasio, y su entrega al entrenador no es
 *           gasto del gimnasio (categoría "Entrega de personalizados").
 *  Entrenador: le corresponde su % de lo cobrado. Entra a su pago una sola vez y solo cuando el
 *           cliente terminó de pagar (si quedó debiendo, se retiene hasta que abone todo).
 */
import { sql } from 'kysely';
import { getConfig } from '../configuracion/config.service.js';
import { db, type Db } from '../../db/index.js';
import type { Moneda } from '../../db/types.js';
import { badRequest, conflict, notFound } from '../../lib/http.js';
import { convertir, fmt, MONEDA_REF, redondear, totalesPorMoneda, type Tasas } from '../../lib/monedas.js';
import { hoy } from '../../lib/util.js';
import { getTasas } from '../tasas/tasas.service.js';

export type PeriodoPersonalizado = 'meses' | 'semanas';

export interface ItemPersonalizado {
  entrenadorId: string;
  /** Uno de los precios del entrenador (o el especial del cliente). Administración puede poner otro. */
  precio?: number;
  /** Compatibilidad con la caja anterior (cobraba por periodo): sin precio se usa su tarifa × cantidad */
  periodo?: PeriodoPersonalizado;
  cantidad?: number;
  precioEspecial?: number | null;
}

/** Categoría del egreso con que se le entregan al entrenador sus personalizados (no es gasto del gimnasio). */
export const CATEGORIA_ENTREGA_PZ = 'Entrega de personalizados';

/** Todos los precios del entrenador: el mensual y semanal principales y los extra (ej. estudiante). */
export function tarifasDe(e: { personalizadoPrecio: unknown; personalizadoSemanal: unknown; personalizadoTarifas?: unknown }) {
  const out: Array<{ periodo: PeriodoPersonalizado; precio: number; nombre: string | null; principal: boolean }> = [];
  if (Number(e.personalizadoPrecio) > 0) out.push({ periodo: 'meses', precio: Number(e.personalizadoPrecio), nombre: null, principal: true });
  if (Number(e.personalizadoSemanal) > 0) out.push({ periodo: 'semanas', precio: Number(e.personalizadoSemanal), nombre: null, principal: true });
  for (const t of (Array.isArray(e.personalizadoTarifas) ? e.personalizadoTarifas : []) as Array<{ periodo: PeriodoPersonalizado; precio: number; nombre?: string | null }>) {
    if ((t.periodo === 'meses' || t.periodo === 'semanas') && Number(t.precio) > 0 && !out.some((x) => x.periodo === t.periodo && x.precio === Number(t.precio))) {
      out.push({ periodo: t.periodo, precio: Number(t.precio), nombre: t.nombre ?? null, principal: false });
    }
  }
  return out.sort((a, b) => (a.periodo === b.periodo ? b.precio - a.precio : a.periodo === 'meses' ? -1 : 1));
}

/** Precios especiales de un cliente (por entrenador y periodo). */
export async function preciosEspeciales(socioId: string) {
  const filas = await db.selectFrom('personalizadoPrecios').select(['entrenadorId', 'periodo', 'precio']).where('socioId', '=', socioId).execute();
  return filas.map((f) => ({ entrenadorId: f.entrenadorId, periodo: f.periodo, precio: Number(f.precio) }));
}

const nombreDe = (e: { nombre: string; apellido: string }) => `${e.nombre} ${e.apellido}`.trim();
/** 2026-12-26 → "26 dic" */
const diaMes = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-VE', { day: 'numeric', month: 'short', timeZone: 'UTC' }).replace('.', '');

/**
 * Prepara el renglón del ticket: precio y lo que le toca al entrenador. Sin fechas.
 * Se llama dentro de la transacción de la venta.
 */
export async function prepararPersonalizado(trx: Db, socioId: string, it: ItemPersonalizado, usuarioId?: string) {
  const e = await trx
    .selectFrom('entrenadores')
    .select(['id', 'nombre', 'apellido', 'activo', 'personalizadoPrecio', 'personalizadoSemanal', 'personalizadoMoneda', 'personalizadoComision', 'personalizadoTarifas'])
    .where('id', '=', it.entrenadorId)
    .executeTakeFirst();
  if (!e || !e.activo) throw badRequest('Ese entrenador no está activo');
  const nombre = nombreDe(e);
  const moneda = e.personalizadoMoneda;
  const tarifas = tarifasDe(e);
  if (!tarifas.length) throw badRequest(`${nombre} no tiene precio de personalizado. Se configura en Panel › Entrenadores.`);
  const especiales = (await trx.selectFrom('personalizadoPrecios').select(['periodo', 'precio']).where('socioId', '=', socioId).where('entrenadorId', '=', it.entrenadorId).execute()).map((x) => ({
    periodo: x.periodo,
    precio: Number(x.precio),
  }));
  let precio: number;
  if (it.precio !== undefined) {
    precio = redondear(it.precio, moneda);
  } else {
    const per = it.periodo ?? tarifas[0]!.periodo;
    const base = it.precioEspecial ?? especiales.find((x) => x.periodo === per)?.precio ?? tarifas.find((t) => t.periodo === per)?.precio ?? tarifas[0]!.precio;
    precio = redondear(base * (it.cantidad ?? 1), moneda);
  }
  if (!(precio > 0)) throw badRequest('El precio del personalizado debe ser mayor a cero');
  const tarifa = tarifas.find((t) => t.precio === precio);
  const especial = especiales.find((x) => x.precio === precio);
  if (it.precio !== undefined && !tarifa && !especial) {
    // La recepción solo usa los precios que el dueño puso al entrenador; un precio libre es de administración
    const u = usuarioId ? await trx.selectFrom('usuarios').select('rol').where('id', '=', usuarioId).executeTakeFirst() : null;
    if (u?.rol !== 'dueno' && u?.rol !== 'admin_caja') {
      throw badRequest(`${fmt(precio, moneda)} no es uno de los precios de ${nombre}. Elige uno de sus precios o pídele a administración que lo agregue en Entrenadores.`);
    }
    await trx
      .insertInto('auditoria')
      .values({ usuarioId: usuarioId ?? null, accion: 'personalizado.precio_especial', detalle: JSON.stringify({ socioId, entrenadorId: it.entrenadorId, ahora: precio, moneda }) })
      .execute();
  }
  const h = hoy();
  const etiqueta = tarifa?.nombre ? ` · ${tarifa.nombre}` : tarifa ? '' : ' · precio especial';
  return {
    entrenador: e,
    nombre,
    moneda,
    comision: Number(e.personalizadoComision),
    precio,
    periodo: (tarifa?.periodo ?? especial?.periodo ?? 'semanas') as PeriodoPersonalizado,
    inicio: h,
    fin: h,
    montoEntrenador: redondear((precio * Number(e.personalizadoComision)) / 100, moneda),
    descripcion: `Personalizado con ${nombre}${etiqueta}`,
  };
}

export async function crearPersonalizado(trx: Db, p: Awaited<ReturnType<typeof prepararPersonalizado>> & { socioId: string; ventaId: string; usuarioId: string }) {
  const fila = await trx
    .insertInto('personalizados')
    .values({
      socioId: p.socioId,
      entrenadorId: p.entrenador.id,
      ventaId: p.ventaId,
      // Sin fechas: se guarda el día del cobro solo como registro
      fechaInicio: p.inicio,
      fechaFin: p.fin,
      tipoDuracion: p.periodo,
      cantidad: 1,
      precio: p.precio,
      moneda: p.moneda,
      comisionPct: p.comision,
      montoEntrenador: p.montoEntrenador,
      creadoPor: p.usuarioId,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  // Queda como cliente de ese entrenador: lo ve en su app
  await trx.updateTable('socios').set({ entrenadorId: p.entrenador.id }).where('id', '=', p.socioId).execute();
  return fila.id;
}

/** Al anular el ticket: el personalizado se anula, salvo que ya se le haya pagado al entrenador. */
export async function anularPersonalizadosDeVenta(trx: Db, ventaId: string) {
  const pagados = await trx
    .selectFrom('personalizados as p')
    .innerJoin('entrenadores as e', 'e.id', 'p.entrenadorId')
    .select(['e.nombre', 'e.apellido'])
    .where('p.ventaId', '=', ventaId)
    .where('p.estado', '=', 'activa')
    .where('p.entrenadorPagoId', 'is not', null)
    .executeTakeFirst();
  if (pagados) throw conflict(`Este ticket tiene un personalizado que ya se le pagó a ${nombreDe(pagados)}. Anula primero ese pago en Entrenadores › Pagos.`);
  await trx.updateTable('personalizados').set({ estado: 'anulada' }).where('ventaId', '=', ventaId).execute();
}

// ═════════════ Estado: quién pagó y quién no ═════════════

/** pagado: el entrenador todavía no ha cobrado · debe: pagó una parte · sin_pago: no ha pagado */
export type EstadoPersonalizado = 'pagado' | 'debe' | 'sin_pago';

export interface PzPagado {
  id: number;
  fecha: Date;
  ticket: number | null;
  precio: number;
  moneda: Moneda;
  precioTexto: string;
  /** Lo registró la administración sin pasar por caja */
  sinCobro: boolean;
  /** Ya entró en la liquidación del entrenador (él ya cobró) */
  liquidado: boolean;
}

export interface FilaPersonalizado {
  socioId: string;
  codigo: number;
  nombre: string;
  telefono: string | null;
  tieneFoto: boolean;
  entrenadorId: string;
  entrenador: string;
  estado: EstadoPersonalizado;
  estadoTexto: string;
  /** Lo pagado que el entrenador todavía no ha cobrado (el más reciente primero) */
  pendientes: PzPagado[];
  pendienteTexto: string | null;
  deudaTexto: string | null;
  /** Último personalizado pagado con ese entrenador (cobrado o no) */
  ultimoPago: { fecha: Date; precioTexto: string; sinCobro: boolean } | null;
  /** Historial con ese entrenador (solo al pedir un cliente) */
  historial?: PzPagado[];
}

/** Primero lo que requiere acción. */
const ORDEN: Record<EstadoPersonalizado, number> = { debe: 0, sin_pago: 1, pagado: 2 };

const sumaTexto = (xs: Array<{ precio: number; moneda: Moneda }>) => {
  const por = new Map<Moneda, number>();
  for (const x of xs) por.set(x.moneda, (por.get(x.moneda) ?? 0) + x.precio);
  return [...por].map(([m, n]) => fmt(n, m)).join(' + ');
};

/**
 * Tablero de personalizados: cada cliente con su entrenador y si pagó o no.
 * "Pagado" dura hasta que el entrenador cobra; luego vuelve a "no ha pagado" hasta que pague otro.
 * Incluye a los clientes asignados al entrenador que no tienen uno pagado.
 */
export async function tableroPersonalizados(f: { entrenadorId?: string; socioId?: string } = {}): Promise<FilaPersonalizado[]> {
  const { pagosDesde } = await getConfig('entrenadores');
  // Pendientes = activos que el entrenador no ha cobrado (lo de antes de la fecha de corte ya se pagó por fuera)
  const pendienteSql = sql<boolean>`(p.entrenador_pago_id is null and ${pagosDesde ? sql`(p.creado_en at time zone 'America/Caracas')::date >= ${pagosDesde}::date` : sql`true`})`;
  let q = db
    .selectFrom('personalizados as p')
    .innerJoin('socios as s', 's.id', 'p.socioId')
    .innerJoin('entrenadores as e', 'e.id', 'p.entrenadorId')
    .leftJoin('ventas as v', 'v.id', 'p.ventaId')
    .select([
      'p.id',
      'p.socioId',
      'p.entrenadorId',
      'p.precio',
      'p.moneda',
      'p.creadoEn',
      'p.ventaId',
      'p.entrenadorPagoId',
      'v.numero as ticket',
      's.codigo',
      's.telefono',
      sql<string>`trim(s.nombre || ' ' || s.apellido)`.as('nombre'),
      sql<boolean>`s.foto is not null`.as('tieneFoto'),
      sql<string>`trim(e.nombre || ' ' || e.apellido)`.as('entrenador'),
      pendienteSql.as('pendiente'),
    ])
    .where('p.estado', '=', 'activa')
    .where('s.activo', '=', true)
    .orderBy('p.creadoEn', 'desc');
  if (f.entrenadorId) q = q.where('p.entrenadorId', '=', f.entrenadorId);
  if (f.socioId) q = q.where('p.socioId', '=', f.socioId);
  // Sin un cliente, solo lo pendiente (el historial completo se pide por cliente)
  else q = q.where(pendienteSql);
  const filas = await q.execute();

  const ventaIds = [...new Set(filas.filter((x) => x.pendiente).map((x) => x.ventaId).filter((x): x is string => !!x))];
  const deudas = ventaIds.length ? await db.selectFrom('deudas').select(['ventaId', 'saldo', 'moneda']).where('ventaId', 'in', ventaIds).where('estado', '=', 'pendiente').execute() : [];

  const grupos = new Map<string, typeof filas>();
  for (const x of filas) {
    const k = `${x.socioId}|${x.entrenadorId}`;
    grupos.set(k, [...(grupos.get(k) ?? []), x]);
  }
  const aPz = (r: (typeof filas)[number]): PzPagado => ({
    id: r.id,
    fecha: r.creadoEn,
    ticket: r.ticket,
    precio: Number(r.precio),
    moneda: r.moneda,
    precioTexto: r.ventaId ? fmt(Number(r.precio), r.moneda) : 'Sin cobro',
    sinCobro: !r.ventaId,
    liquidado: !!r.entrenadorPagoId,
  });

  const out: FilaPersonalizado[] = [];
  const conFila = new Set<string>();
  for (const [k, rows] of grupos) {
    const r0 = rows[0]!;
    const pend = rows.filter((r) => r.pendiente);
    const debe = pend
      .map((r) => deudas.find((d) => d.ventaId === r.ventaId))
      .filter((d): d is NonNullable<typeof d> => !!d)
      .filter((d, i, arr) => arr.findIndex((x) => x.ventaId === d.ventaId) === i);
    const deudaTexto = debe.length ? debe.map((d) => fmt(Number(d.saldo), d.moneda)).join(' + ') : null;
    const pendientes = pend.map(aPz);
    const estado: EstadoPersonalizado = deudaTexto ? 'debe' : pendientes.length ? 'pagado' : 'sin_pago';
    // Sin nada pendiente con ese entrenador: solo cuenta si sigue siendo su cliente (se agrega abajo)
    if (estado === 'sin_pago' && !f.socioId) continue;
    conFila.add(k);
    out.push({
      socioId: r0.socioId,
      codigo: r0.codigo,
      nombre: r0.nombre,
      telefono: r0.telefono,
      tieneFoto: r0.tieneFoto,
      entrenadorId: r0.entrenadorId,
      entrenador: r0.entrenador,
      estado,
      estadoTexto: estado === 'debe' ? `Debe ${deudaTexto}` : estado === 'pagado' ? (pendientes.length > 1 ? `Pagado (${pendientes.length})` : 'Pagado') : 'No ha pagado',
      pendientes,
      pendienteTexto: pendientes.length ? sumaTexto(pendientes.filter((x) => !x.sinCobro)) || 'Sin cobro' : null,
      deudaTexto,
      ultimoPago: { fecha: r0.creadoEn, precioTexto: aPz(r0).precioTexto, sinCobro: !r0.ventaId },
      historial: f.socioId ? rows.map(aPz) : undefined,
    });
  }

  // Clientes asignados al entrenador sin un personalizado pagado con él
  let qa = db
    .selectFrom('socios as s')
    .innerJoin('entrenadores as e', 'e.id', 's.entrenadorId')
    .select([
      's.id',
      's.codigo',
      's.telefono',
      's.entrenadorId',
      sql<string>`trim(s.nombre || ' ' || s.apellido)`.as('nombre'),
      sql<boolean>`s.foto is not null`.as('tieneFoto'),
      sql<string>`trim(e.nombre || ' ' || e.apellido)`.as('entrenador'),
      sql<Date | null>`(select max(r.creado_en) from personalizados r where r.socio_id = s.id and r.entrenador_id = s.entrenador_id and r.estado = 'activa')`.as('ultimo'),
    ])
    .where('s.activo', '=', true)
    .where('e.activo', '=', true)
    // Solo entrenadores que dan personalizado: los demás clientes asignados no "deben" nada
    .where((eb) => eb.or([eb('e.personalizadoPrecio', '>', 0 as never), eb('e.personalizadoSemanal', '>', 0 as never)]));
  if (f.entrenadorId) qa = qa.where('s.entrenadorId', '=', f.entrenadorId);
  if (f.socioId) qa = qa.where('s.id', '=', f.socioId);
  for (const s of await qa.execute()) {
    if (conFila.has(`${s.id}|${s.entrenadorId}`)) continue;
    out.push({
      socioId: s.id,
      codigo: s.codigo,
      nombre: s.nombre,
      telefono: s.telefono,
      tieneFoto: s.tieneFoto,
      entrenadorId: s.entrenadorId!,
      entrenador: s.entrenador,
      estado: 'sin_pago',
      estadoTexto: s.ultimo ? 'No ha pagado' : 'Nunca ha pagado personalizado',
      pendientes: [],
      pendienteTexto: null,
      deudaTexto: null,
      ultimoPago: s.ultimo ? { fecha: s.ultimo, precioTexto: '', sinCobro: false } : null,
    });
  }
  return out.sort((a, b) => ORDEN[a.estado] - ORDEN[b.estado] || a.nombre.localeCompare(b.nombre, 'es'));
}

/** Personalizados del cliente (para la caja y su ficha): pagado / debe, con su historial. */
export async function personalizadosDeSocio(socioId: string) {
  const filas = (await tableroPersonalizados({ socioId })).filter((f) => f.estado !== 'sin_pago' || (f.historial?.length ?? 0) > 0);
  return filas.map((f) => ({
    entrenadorId: f.entrenadorId,
    entrenador: f.entrenador,
    estado: f.estado,
    estadoTexto: f.estadoTexto,
    deudaTexto: f.deudaTexto,
    pendientes: f.pendientes,
    pendienteTexto: f.pendienteTexto,
    pagoEl: f.pendientes[0]?.fecha ?? null,
    periodos: f.historial ?? [],
  }));
}

// ═════════════ Ajustes de la administración (no pasan por caja) ═════════════

/**
 * Registrar un personalizado SIN cobro (ya lo había pagado antes del sistema, cortesía…).
 * No crea venta, no suma a caja y no le genera dinero al entrenador (monto 0).
 * Queda "pagado" hasta que el entrenador cobre su próxima liquidación.
 */
export async function personalizadoSinCobro(a: { socioId: string; entrenadorId: string; usuarioId: string }) {
  return db.transaction().execute(async (trx) => {
    const e = await trx.selectFrom('entrenadores').select(['id', 'activo', 'personalizadoMoneda', 'personalizadoComision']).where('id', '=', a.entrenadorId).executeTakeFirst();
    if (!e?.activo) throw badRequest('Ese entrenador no está activo');
    const s = await trx.selectFrom('socios').select(['id', 'activo']).where('id', '=', a.socioId).executeTakeFirst();
    if (!s?.activo) throw badRequest('Cliente no encontrado o desactivado');
    const h = hoy();
    const fila = await trx
      .insertInto('personalizados')
      .values({
        socioId: a.socioId,
        entrenadorId: a.entrenadorId,
        ventaId: null,
        fechaInicio: h,
        fechaFin: h,
        tipoDuracion: 'semanas',
        cantidad: 1,
        precio: 0,
        moneda: e.personalizadoMoneda,
        comisionPct: Number(e.personalizadoComision),
        montoEntrenador: 0,
        creadoPor: a.usuarioId,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await trx.updateTable('socios').set({ entrenadorId: a.entrenadorId }).where('id', '=', a.socioId).execute();
    return fila.id;
  });
}

/** Quitarle un personalizado registrado SIN cobro (se puso por error). Los cobrados se anulan con su ticket. */
export async function quitarSinCobro(id: number) {
  const p = await db.selectFrom('personalizados').select(['id', 'socioId', 'entrenadorId', 'ventaId', 'estado', 'entrenadorPagoId']).where('id', '=', id).executeTakeFirst();
  if (!p || p.estado !== 'activa') throw notFound('Personalizado no encontrado');
  if (p.ventaId) throw badRequest('Ese personalizado se cobró en caja: para quitarlo anula su ticket');
  if (p.entrenadorPagoId) throw badRequest('Ese personalizado ya entró en la liquidación del entrenador');
  await db.updateTable('personalizados').set({ estado: 'anulada' }).where('id', '=', id).execute();
  return { socioId: p.socioId, entrenadorId: p.entrenadorId };
}

/**
 * Cambiar el entrenador de un personalizado (la cajera eligió el que no era).
 * Lo que le toca pasa al nuevo entrenador con su comisión; el cliente queda como suyo.
 * El cobro no cambia. Solo si todavía no se le pagó al entrenador anterior.
 */
export async function cambiarEntrenadorPersonalizado(a: { id: number; entrenadorId: string; usuarioId: string; motivo: string }) {
  return db.transaction().execute(async (trx) => {
    const p = await trx
      .selectFrom('personalizados as p')
      .innerJoin('entrenadores as e', 'e.id', 'p.entrenadorId')
      .select(['p.id', 'p.socioId', 'p.ventaId', 'p.estado', 'p.entrenadorId', 'p.entrenadorPagoId', 'p.precio', 'p.moneda', sql<string>`trim(e.nombre || ' ' || e.apellido)`.as('entrenador')])
      .where('p.id', '=', a.id)
      .forUpdate(['p'])
      .executeTakeFirst();
    if (!p) throw notFound('Personalizado no encontrado');
    if (p.estado !== 'activa') throw badRequest('Ese personalizado está anulado');
    if (p.entrenadorId === a.entrenadorId) throw badRequest('Ya está con ese entrenador');
    if (p.entrenadorPagoId) {
      throw conflict(`Ese personalizado ya entró en la liquidación #${p.entrenadorPagoId} a ${p.entrenador}. Anula primero esa liquidación en Pagos, cambia el entrenador y vuelve a liquidar.`);
    }
    const e = await trx.selectFrom('entrenadores').select(['id', 'nombre', 'apellido', 'activo', 'personalizadoComision']).where('id', '=', a.entrenadorId).executeTakeFirst();
    if (!e || !e.activo) throw badRequest('Ese entrenador no existe o está inactivo');
    const nombre = `${e.nombre} ${e.apellido}`.trim();
    const comision = Number(e.personalizadoComision);
    const montoEntrenador = redondear((Number(p.precio) * comision) / 100, p.moneda);
    await trx.updateTable('personalizados').set({ entrenadorId: e.id, comisionPct: comision, montoEntrenador }).where('id', '=', p.id).execute();
    if (p.ventaId) {
      await trx
        .updateTable('ventaItems')
        .set({ descripcion: sql`replace(descripcion, ${`con ${p.entrenador}`}, ${`con ${nombre}`})` })
        .where('ventaId', '=', p.ventaId)
        .where('tipo', '=', 'personalizado')
        .where('referenciaId', '=', p.id)
        .execute();
    }
    // El cliente queda con el nuevo entrenador (lo ve en su app), si estaba con el anterior
    await trx.updateTable('socios').set({ entrenadorId: e.id }).where('id', '=', p.socioId).where('entrenadorId', '=', p.entrenadorId).execute();
    await trx
      .insertInto('auditoria')
      .values({
        usuarioId: a.usuarioId,
        accion: 'personalizado.entrenador_cambiado',
        detalle: JSON.stringify({ personalizadoId: p.id, socioId: p.socioId, entrenadorId: e.id, entrenadorAnteriorId: p.entrenadorId, antes: p.entrenador, despues: nombre, motivo: a.motivo }),
      })
      .execute();
    return { entrenador: nombre, anterior: p.entrenador };
  });
}

/**
 * Corregir lo que se cobró de un personalizado (ej. la cajera marcó el precio que no era).
 * Cambia el precio y ajusta el ticket y su pago para que lo apartado y lo que le toca
 * al entrenador queden con lo que de verdad se cobró.
 * Solo si todavía no se le pagó al entrenador y el ticket se pagó con un solo pago, sin vuelto.
 */
export async function corregirCobroPersonalizado(a: { id: number; precio: number; usuarioId: string; motivo: string }) {
  return db.transaction().execute(async (trx) => {
    const p = await trx
      .selectFrom('personalizados as p')
      .innerJoin('entrenadores as e', 'e.id', 'p.entrenadorId')
      .select(['p.id', 'p.ventaId', 'p.estado', 'p.entrenadorPagoId', 'p.moneda', 'p.precio', 'p.comisionPct', 'p.tipoDuracion', 'p.cantidad', 'p.fechaInicio', 'p.fechaFin', 'p.montoEntrenador', sql<string>`trim(e.nombre || ' ' || e.apellido)`.as('entrenador')])
      .where('p.id', '=', a.id)
      .forUpdate(['p'])
      .executeTakeFirst();
    if (!p) throw notFound('Personalizado no encontrado');
    if (p.estado !== 'activa') throw badRequest('Ese personalizado está anulado');
    if (!p.ventaId) throw badRequest('Ese personalizado se registró sin cobro: no tiene precio que corregir');
    if (p.entrenadorPagoId) {
      throw conflict(`Ese personalizado ya entró en la liquidación #${p.entrenadorPagoId} a ${p.entrenador}. Anula primero esa liquidación en Pagos, corrige el cobro y vuelve a liquidar.`);
    }
    const v = await trx.selectFrom('ventas').select(['id', 'numero', 'estado', 'tasas']).where('id', '=', p.ventaId).forUpdate().executeTakeFirstOrThrow();
    if (v.estado !== 'pagada') throw badRequest('Ese ticket está anulado');
    const deuda = await trx.selectFrom('deudas').select('id').where('ventaId', '=', v.id).where('estado', '=', 'pendiente').executeTakeFirst();
    if (deuda) throw badRequest('Ese ticket tiene una deuda pendiente: corrígelo anulando el ticket y cobrándolo de nuevo');
    const pagos = await trx.selectFrom('ventaPagos').selectAll().where('ventaId', '=', v.id).execute();
    if (pagos.length !== 1 || pagos[0]!.esVuelto || pagos[0]!.moneda !== p.moneda) {
      throw badRequest(`El ticket #${v.numero} se pagó con varios pagos, con vuelto o en otra moneda: corrígelo anulando el ticket y cobrándolo de nuevo`);
    }
    const pago = pagos[0]!;
    const items = await trx.selectFrom('ventaItems').selectAll().where('ventaId', '=', v.id).execute();
    const item = items.find((i) => i.tipo === 'personalizado' && i.referenciaId === p.id);
    if (!item) throw badRequest('No encontré ese personalizado en su ticket');
    const precio = redondear(a.precio, p.moneda);
    const diferencia = redondear(precio - Number(item.subtotal), p.moneda);
    const nuevoPago = redondear(Number(pago.montoMoneda) + diferencia, p.moneda);
    if (nuevoPago <= 0) throw badRequest('Con ese precio el ticket quedaría en cero: mejor anúlalo');
    const t = (v.tasas as Tasas | null) ?? (await getTasas());
    const descripcion = `${item.descripcion}${item.descripcion.includes('corregido') ? '' : ' · corregido'}`;
    await trx
      .updateTable('ventaItems')
      .set({ descripcion, cantidad: 1, precioUnitario: precio, subtotal: precio, subtotalRef: redondear(convertir(precio, p.moneda, MONEDA_REF, t), MONEDA_REF) })
      .where('id', '=', item.id)
      .execute();
    const totales = totalesPorMoneda(
      items.map((i) => ({ monto: i.id === item.id ? precio : Number(i.subtotal), moneda: i.moneda })),
      t,
    );
    const totalRef = totales[MONEDA_REF];
    await trx
      .updateTable('ventas')
      .set({ totalRef, pagadoRef: totalRef, totales: JSON.stringify(totales), total: redondear(convertir(totalRef, MONEDA_REF, 'USD', t), 'USD') })
      .where('id', '=', v.id)
      .execute();
    await trx
      .updateTable('ventaPagos')
      .set({ montoMoneda: nuevoPago, montoRef: totalRef, fraccion: 1, monto: redondear(convertir(nuevoPago, p.moneda, 'USD', t), 'USD') })
      .where('id', '=', pago.id)
      .execute();
    const montoEntrenador = redondear((precio * Number(p.comisionPct)) / 100, p.moneda);
    await trx
      .updateTable('personalizados')
      .set({ precio, montoEntrenador })
      .where('id', '=', p.id)
      .execute();
    await trx
      .insertInto('auditoria')
      .values({
        usuarioId: a.usuarioId,
        accion: 'personalizado.cobro_corregido',
        detalle: JSON.stringify({
          personalizadoId: p.id,
          ticket: v.numero,
          motivo: a.motivo,
          antes: { precio: Number(p.precio), pago: Number(pago.montoMoneda) },
          despues: { precio, pago: nuevoPago },
          moneda: p.moneda,
        }),
      })
      .execute();
    return { ticket: v.numero, precioTexto: fmt(precio, p.moneda), diferenciaTexto: fmt(diferencia, p.moneda), diferencia };
  });
}

// ═════════════ Lo que le toca al entrenador ═════════════

/**
 * Personalizados del entrenador aún no liquidados hasta la fecha de corte.
 *  • listos: el cliente pagó completo → entran a su pago (y al cliente se le quita el personalizado).
 *  • retenidos: el cliente quedó debiendo → entran cuando termine de pagar.
 * Los registrados sin cobro entran con 0: así también se cierran cuando el entrenador cobra.
 */
export async function porLiquidar(dbx: Db, entrenadorIds: string[], hasta: string, monedaPago: (id: string) => Moneda, t: Tasas, bloquear = false) {
  if (!entrenadorIds.length) return new Map<string, ReturnType<typeof vacio>>();
  const { pagosDesde } = await getConfig('entrenadores');
  let q = dbx
    .selectFrom('personalizados as p')
    .innerJoin('socios as s', 's.id', 'p.socioId')
    .leftJoin('ventas as v', 'v.id', 'p.ventaId')
    .select([
      'p.id',
      'p.entrenadorId',
      'p.precio',
      'p.moneda',
      'p.comisionPct',
      'p.montoEntrenador',
      'p.fechaInicio',
      'p.fechaFin',
      'p.creadoEn',
      'v.numero as ticket',
      sql<string>`trim(s.nombre || ' ' || s.apellido)`.as('cliente'),
      sql<boolean>`exists (select 1 from deudas d where d.venta_id = p.venta_id and d.estado = 'pendiente')`.as('debe'),
    ])
    .where('p.entrenadorId', 'in', entrenadorIds)
    .where('p.estado', '=', 'activa')
    .where('p.entrenadorPagoId', 'is', null)
    .where(sql`p.creado_en::date`, '<=', hasta)
    // Lo cobrado antes de la fecha de corte ya se les pagó por fuera
    .$if(!!pagosDesde, (qb) => qb.where(sql`(p.creado_en at time zone 'America/Caracas')::date`, '>=', pagosDesde))
    .orderBy('p.creadoEn');
  if (bloquear) q = q.forUpdate(['p']) as typeof q;
  const filas = await q.execute();
  const out = new Map<string, ReturnType<typeof vacio>>();
  for (const id of entrenadorIds) out.set(id, vacio());
  for (const p of filas) {
    const r = out.get(p.entrenadorId)!;
    const m = monedaPago(p.entrenadorId);
    const enPago = convertir(Number(p.montoEntrenador), p.moneda, m, t);
    const det = {
      id: p.id,
      cliente: p.cliente,
      ticket: p.ticket,
      fecha: p.creadoEn,
      periodo: diaMes(new Date(p.creadoEn).toISOString().slice(0, 10)),
      cobradoTexto: p.ticket === null ? 'Sin cobro' : fmt(Number(p.precio), p.moneda),
      comision: Number(p.comisionPct),
      leTocaTexto: fmt(Number(p.montoEntrenador), p.moneda),
      enPago: redondear(enPago, m),
    };
    if (p.debe) {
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
  type Det = { id: number; cliente: string; ticket: number | null; fecha: Date; periodo: string; cobradoTexto: string; comision: number; leTocaTexto: string; enPago: number };
  return { monto: 0, montoTexto: '', retenido: 0, retenidoTexto: '', listos: [] as Det[], retenidos: [] as Det[] };
}
