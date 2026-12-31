/**
 * DEVOLUCIONES SIN TICKET (la caja es ciega: la cajera nunca ve tickets ni ventas)
 *
 *  • Productos: la cajera escanea el código o busca el producto, dice cuántos y si cada uno
 *    vuelve al estante o está dañado/vencido. El sistema busca solo las ventas recientes de ese
 *    producto (las más nuevas primero) y devuelve lo que se pagó por ellas.
 *  • Planes y clases: busca al cliente y ve sus planes y clases pagados que se pueden devolver.
 *    El plan se devuelve completo o solo los días que no ha usado (y se anula, el lector lo saca).
 *    La clase se devuelve si no ha asistido y al profesor no se le ha pagado (libera el cupo).
 *
 *  • El dinero sale de su caja como egreso "Devolución" (concepto "Dinero devuelto…"); su cierre lo
 *    descuenta. Administración puede hacerla sin caja (sale de administración).
 *  • Inventario: lo bueno vuelve al estante; lo dañado entra y sale como MERMA.
 *  • Nunca se devuelve más de lo vendido (suma de devoluciones previas por ítem).
 *  • Control: queda quién la hizo y a administración le llega un aviso. La cajera solo alcanza
 *    ventas de los últimos DIAS_DEVOLUCION días; administración, de DIAS_ADMIN.
 *  • En la rentabilidad no es gasto: resta de lo que entró (y de lo vendido del producto).
 */
import bcrypt from 'bcryptjs';
import { sql } from 'kysely';
import { db, type Db } from '../../db/index.js';
import type { Moneda } from '../../db/types.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/http.js';
import { convertir, fmt, INFO, MONEDA_REF, redondear } from '../../lib/monedas.js';
import { diasEntre, hoy } from '../../lib/util.js';
import { encolarSocio } from '../biometric/biometric-sync.service.js';
import { moverStock } from '../inventario/kardex.js';
import { getTasas } from '../tasas/tasas.service.js';
import { exigirTurnoDelDia, turnoAbierto } from './caja.service.js';

export const METODOS_DEVOLUCION = ['efectivo', 'pago_movil', 'nequi', 'bancolombia'];
export const PIN_REGEX = /^\d{4,8}$/;
export const CATEGORIA_DEVOLUCION = 'Devolución';
export const DIAS_DEVOLUCION = 30;
export const DIAS_ADMIN = 120;

// Freno a adivinar códigos: 5 fallos por cajera cada 10 minutos
const fallos = new Map<string, { n: number; t: number }>();
const VENTANA = 10 * 60_000;

/** Código de supervisor (ya no se pide en devoluciones; se conserva para otros usos). */
export async function validarSupervisor(pin: string, solicitante: { id: string; rol: string }) {
  const f = fallos.get(solicitante.id);
  if (f && f.n >= 5 && Date.now() - f.t < VENTANA) throw forbidden('Demasiados códigos equivocados. Espera unos minutos y llama al supervisor.');
  const supervisores = await db
    .selectFrom('usuarios')
    .select(['id', 'nombre', 'rol', 'pinHash'])
    .where('rol', 'in', ['dueno', 'admin_caja'])
    .where('activo', '=', true)
    .where('pinHash', 'is not', null)
    .execute();
  if (!supervisores.length) throw conflict('Ningún supervisor tiene código de autorización. El dueño lo configura en Equipo.');
  for (const s of supervisores) {
    if (PIN_REGEX.test(pin) && (await bcrypt.compare(pin, s.pinHash!))) {
      // Quien pide no se autoriza a sí mismo (salvo el dueño)
      if (s.id === solicitante.id && s.rol !== 'dueno') throw forbidden('No puedes autorizar tu propia devolución: pide el código a otro supervisor');
      fallos.delete(solicitante.id);
      return { id: s.id, nombre: s.nombre };
    }
  }
  fallos.set(solicitante.id, { n: (f && Date.now() - f.t < VENTANA ? f.n : 0) + 1, t: Date.now() });
  await db.insertInto('auditoria').values({ usuarioId: solicitante.id, accion: 'devolucion.codigo_incorrecto', detalle: JSON.stringify({}) }).execute();
  throw forbidden('Código de autorización incorrecto');
}

/** ¿Ese PIN ya lo usa otro supervisor? (el código identifica a quien autoriza) */
export async function pinEnUso(pin: string, exceptoId: string) {
  const otros = await db.selectFrom('usuarios').select(['id', 'pinHash']).where('pinHash', 'is not', null).where('id', '!=', exceptoId).execute();
  for (const o of otros) if (await bcrypt.compare(pin, o.pinHash!)) return true;
  return false;
}

type Quien = { id: string; rol: string };
type Trx = Db;
const diasPara = (u: Quien) => (u.rol === 'cajero' ? DIAS_DEVOLUCION : DIAS_ADMIN);

/** Una línea de la devolución, ya amarrada a su venta */
interface Linea {
  tipo: 'producto' | 'membresia' | 'clase';
  ventaId: string;
  ticket: number;
  ventaItemId: number;
  productoId: number | null;
  descripcion: string;
  cantidad: number;
  moneda: Moneda;
  subtotal: number;
  reingresa: boolean;
  referencia: string | null;
}

// ═════════════ Productos: se escanean, el sistema busca la venta ═════════════

export interface ItemProducto {
  productoId: number;
  cantidad: number;
  /** true: vuelve al estante · false: dañado o vencido (merma) */
  reingresa?: boolean;
}

/** Reparte cada producto entre sus ventas recientes (las más nuevas primero) y devuelve lo que se pagó. */
async function lineasDeProductos(dbx: Trx, items: ItemProducto[], u: Quien, bloquear: boolean): Promise<Linea[]> {
  const out: Linea[] = [];
  for (const it of items.filter((x) => x.cantidad > 0)) {
    const p = await dbx.selectFrom('productos').select(['id', 'nombre']).where('id', '=', it.productoId).executeTakeFirst();
    if (!p) throw notFound('Producto no encontrado');
    let q = dbx
      .selectFrom('ventaItems as i')
      .innerJoin('ventas as v', 'v.id', 'i.ventaId')
      .select([
        'i.id',
        'i.ventaId',
        'v.numero',
        'i.descripcion',
        'i.moneda',
        'i.precioUnitario',
        sql<number>`i.cantidad - coalesce((select sum(d.cantidad) from devolucion_items d where d.venta_item_id = i.id), 0)`.as('disponible'),
      ])
      .where('i.tipo', '=', 'producto')
      .where('i.referenciaId', '=', p.id)
      .where('v.estado', '=', 'pagada')
      .where(sql<boolean>`v.creado_en >= now() - (${diasPara(u)} || ' days')::interval`)
      .where(sql<boolean>`not exists (select 1 from deudas x where x.venta_id = v.id and x.estado = 'pendiente')`)
      .orderBy('v.creadoEn', 'desc');
    if (bloquear) q = q.forUpdate(['i']) as typeof q;
    let falta = it.cantidad;
    for (const vi of await q.execute()) {
      const n = Math.min(falta, Number(vi.disponible));
      if (n <= 0) continue;
      out.push({
        tipo: 'producto',
        ventaId: vi.ventaId,
        ticket: vi.numero,
        ventaItemId: Number(vi.id),
        productoId: p.id,
        descripcion: p.nombre,
        cantidad: n,
        moneda: vi.moneda,
        subtotal: redondear(Number(vi.precioUnitario) * n, vi.moneda),
        reingresa: it.reingresa ?? true,
        referencia: null,
      });
      falta -= n;
      if (!falta) break;
    }
    if (falta > 0) {
      const vendidas = it.cantidad - falta;
      throw badRequest(
        vendidas > 0
          ? `De «${p.nombre}» solo se pueden devolver ${vendidas} (lo vendido en los últimos ${diasPara(u)} días que no se ha devuelto)`
          : `«${p.nombre}» no se ha vendido en los últimos ${diasPara(u)} días (o ya se devolvió): no se puede devolver${u.rol === 'cajero' ? '. Si es de antes, la devolución la hace administración' : ''}`,
      );
    }
  }
  if (!out.length) throw badRequest('Escanea o busca al menos un producto para devolver');
  return out;
}

/** Cuánto se le devuelve (antes de confirmar): la cajera ve el monto, nunca los tickets. */
export async function cotizarProductos(items: ItemProducto[], u: Quien, moneda: Moneda) {
  const lineas = await lineasDeProductos(db, items, u, false);
  const t = await getTasas();
  const monto = redondear(lineas.reduce((s, l) => s + convertir(l.subtotal, l.moneda, moneda, t), 0), moneda);
  const porProducto = new Map<number, { productoId: number; descripcion: string; cantidad: number; ref: number }>();
  for (const l of lineas) {
    const x = porProducto.get(l.productoId!) ?? { productoId: l.productoId!, descripcion: l.descripcion, cantidad: 0, ref: 0 };
    x.cantidad += l.cantidad;
    x.ref += convertir(l.subtotal, l.moneda, moneda, t);
    porProducto.set(l.productoId!, x);
  }
  return { moneda, monto, montoTexto: fmt(monto, moneda), productos: [...porProducto.values()].map((x) => ({ ...x, texto: fmt(redondear(x.ref, moneda), moneda) })) };
}

// ═════════════ Planes y clases: se busca al cliente ═════════════

interface PlanDevolvible {
  ventaItemId: number;
  membresiaId: string;
  plan: string;
  desde: string;
  hasta: string;
  estado: string;
  moneda: Moneda;
  precio: number;
  diasTotal: number;
  diasUsados: number;
  proporcional: number;
  precioTexto: string;
  proporcionalTexto: string;
  personas: number;
}

const iso = (d: string | Date) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

function prorrateo(precio: number, moneda: Moneda, desde: string, hasta: string) {
  const h = hoy();
  const total = Math.max(diasEntre(desde, hasta) + 1, 1);
  const usados = h < desde ? 0 : Math.min(total, diasEntre(desde, h) + 1);
  return { total, usados, proporcional: redondear((precio * (total - usados)) / total, moneda) };
}

async function planesDevolvibles(dbx: Trx, socioId: string, u: Quien, ventaItemId?: number) {
  const filas = await sql<{
    ventaItemId: string;
    membresiaId: string;
    ventaId: string;
    numero: number;
    plan: string;
    planId: number;
    fechaInicio: string | Date;
    fechaFin: string | Date;
    estado: string;
    moneda: Moneda;
    precioUnitario: string;
    personas: number;
  }>`
    select i.id as "ventaItemId", m.id as "membresiaId", v.id as "ventaId", v.numero, p.nombre as plan, p.id as "planId",
           m.fecha_inicio as "fechaInicio", m.fecha_fin as "fechaFin", m.estado, i.moneda, i.precio_unitario as "precioUnitario", p.personas
    from membresias m
    join ventas v on v.id = m.venta_id
    join planes p on p.id = m.plan_id
    join lateral (select * from venta_items x where x.venta_id = v.id and x.tipo = 'membresia' and x.referencia_id = m.plan_id order by x.id limit 1) i on true
    where m.socio_id = ${socioId}
      and m.estado in ('activa', 'congelada')
      and v.estado = 'pagada'
      and v.creado_en >= now() - (${diasPara(u)} || ' days')::interval
      and not exists (select 1 from deudas x where x.venta_id = v.id and x.estado = 'pendiente')
      and not exists (select 1 from devolucion_items d where d.venta_item_id = i.id)
      ${ventaItemId ? sql`and i.id = ${ventaItemId}` : sql``}
    order by m.fecha_inicio desc`.execute(dbx);
  return filas.rows.map((f) => {
    const desde = iso(f.fechaInicio);
    const hasta = iso(f.fechaFin);
    const precio = Number(f.precioUnitario);
    const pr = prorrateo(precio, f.moneda, desde, hasta);
    return {
      ventaItemId: Number(f.ventaItemId),
      membresiaId: f.membresiaId,
      ventaId: f.ventaId,
      ticket: f.numero,
      planId: f.planId,
      plan: f.plan,
      desde,
      hasta,
      estado: f.estado,
      moneda: f.moneda,
      precio,
      diasTotal: pr.total,
      diasUsados: pr.usados,
      proporcional: pr.proporcional,
      precioTexto: fmt(precio, f.moneda),
      proporcionalTexto: fmt(pr.proporcional, f.moneda),
      personas: f.personas,
    };
  });
}

async function clasesDevolvibles(dbx: Trx, socioId: string, u: Quien, inscripcionId?: number) {
  const filas = await sql<{ inscripcionId: number; ventaItemId: string; ventaId: string; numero: number; clase: string; inicio: Date; moneda: Moneda; precioUnitario: string; disponible: number }>`
    select ci.id as "inscripcionId", i.id as "ventaItemId", v.id as "ventaId", v.numero, c.nombre as clase, c.inicio, i.moneda, i.precio_unitario as "precioUnitario",
           i.cantidad - coalesce((select sum(d.cantidad) from devolucion_items d where d.venta_item_id = i.id), 0) as disponible
    from clase_inscritos ci
    join clases c on c.id = ci.clase_id
    join ventas v on v.id = ci.venta_id
    join lateral (select * from venta_items x where x.venta_id = v.id and x.tipo = 'clase' and x.referencia_id = c.id order by x.id limit 1) i on true
    where ci.socio_id = ${socioId}
      and ci.asistio_en is null
      and ci.entrenador_pago_id is null
      and v.estado = 'pagada'
      and v.creado_en >= now() - (${diasPara(u)} || ' days')::interval
      and not exists (select 1 from deudas x where x.venta_id = v.id and x.estado = 'pendiente')
      ${inscripcionId ? sql`and ci.id = ${inscripcionId}` : sql``}
    order by c.inicio desc`.execute(dbx);
  return filas.rows
    .filter((f) => Number(f.disponible) > 0)
    .map((f) => ({
      inscripcionId: Number(f.inscripcionId),
      ventaItemId: Number(f.ventaItemId),
      ventaId: f.ventaId,
      ticket: f.numero,
      clase: f.clase,
      inicio: f.inicio,
      moneda: f.moneda,
      precio: Number(f.precioUnitario),
      precioTexto: fmt(Number(f.precioUnitario), f.moneda),
    }));
}

/** Lo que un cliente tiene pagado y se le puede devolver (para la cajera: sin tickets). */
export async function devolviblesDeCliente(socioId: string, u: Quien) {
  const s = await db.selectFrom('socios').select(['id', 'nombre', 'apellido']).where('id', '=', socioId).executeTakeFirst();
  if (!s) throw notFound('Cliente no encontrado');
  const [planes, clases] = await Promise.all([planesDevolvibles(db, socioId, u), clasesDevolvibles(db, socioId, u)]);
  const sinTicket = <T extends { ventaId: string; ticket: number }>(x: T) => {
    const { ventaId: _v, ticket: _t, ...resto } = x;
    return resto;
  };
  return {
    cliente: `${s.nombre} ${s.apellido}`.trim(),
    dias: diasPara(u),
    planes: planes.map(({ planId: _p, ...x }) => sinTicket(x)) as Array<Omit<PlanDevolvible, never>>,
    clases: clases.map(sinTicket),
  };
}

// ═════════════ Registrar ═════════════

export type PedidoDevolucion =
  | { tipo: 'productos'; items: ItemProducto[] }
  | { tipo: 'plan'; socioId: string; ventaItemId: number; modo: 'completo' | 'proporcional' }
  | { tipo: 'clase'; socioId: string; inscripcionId: number };

export async function registrarDevolucion(usuario: Quien, input: PedidoDevolucion & { metodo: string; moneda: Moneda; motivo: string }) {
  if (!METODOS_DEVOLUCION.includes(input.metodo)) throw badRequest('La devolución se entrega en efectivo o por transferencia');
  const turno = await turnoAbierto(usuario.id);
  if (!turno && usuario.rol === 'cajero') throw conflict('Abre tu turno para hacer devoluciones: el dinero sale de tu caja');
  if (turno) exigirTurnoDelDia(turno);
  const met = await db.selectFrom('metodosPago').select(['nombre', 'monedas']).where('codigo', '=', input.metodo).where('activo', '=', true).executeTakeFirst();
  if (!met || !met.monedas.includes(input.moneda)) throw badRequest(`Ese método no entrega ${INFO[input.moneda].nombre.toLowerCase()}`);
  const quien = await db.selectFrom('usuarios').select('nombre').where('id', '=', usuario.id).executeTakeFirstOrThrow();
  const t = await getTasas();
  const motivo = input.motivo.trim();

  const r = await db.transaction().execute(async (trx) => {
    let lineas: Linea[] = [];
    let cliente: string | null = null;
    const sociosLector: string[] = [];

    if (input.tipo === 'productos') {
      lineas = await lineasDeProductos(trx, input.items, usuario, true);
    } else if (input.tipo === 'plan') {
      await sql`select pg_advisory_xact_lock(hashtext(${'dev-plan-' + input.ventaItemId}))`.execute(trx);
      const [pl] = await planesDevolvibles(trx, input.socioId, usuario, input.ventaItemId);
      if (!pl) throw conflict(`Ese plan ya no se puede devolver (ya se devolvió, se anuló, tiene saldo pendiente o se pagó hace más de ${diasPara(usuario)} días)`);
      const monto = input.modo === 'proporcional' ? pl.proporcional : pl.precio;
      if (monto <= 0) throw badRequest('Ya usó todos los días del plan: no queda nada por devolver');
      lineas = [
        {
          tipo: 'membresia',
          ventaId: pl.ventaId,
          ticket: pl.ticket,
          ventaItemId: pl.ventaItemId,
          productoId: null,
          descripcion: `Plan ${pl.plan}${input.modo === 'proporcional' ? ` (${pl.diasTotal - pl.diasUsados} de ${pl.diasTotal} días sin usar)` : ''}`,
          cantidad: 1,
          moneda: pl.moneda,
          subtotal: monto,
          reingresa: true,
          referencia: pl.membresiaId,
        },
      ];
      // Se anula el plan (y el de sus acompañantes, si era de varias personas): el lector deja de dejarlos entrar
      const anuladas = await trx
        .updateTable('membresias')
        .set({ estado: 'anulada', notas: sql`concat_ws(' · ', notas, ${`Devuelto: ${motivo}`}::text)` as never })
        .where('ventaId', '=', pl.ventaId)
        .where('planId', '=', pl.planId)
        .where('estado', 'in', ['activa', 'congelada'])
        .returning('socioId')
        .execute();
      sociosLector.push(...anuladas.map((a) => a.socioId));
    } else {
      const [cl] = await clasesDevolvibles(trx, input.socioId, usuario, input.inscripcionId);
      if (!cl) throw conflict('Esa clase ya no se puede devolver (ya asistió, ya se le pagó al profesor o ya se devolvió)');
      lineas = [
        {
          tipo: 'clase',
          ventaId: cl.ventaId,
          ticket: cl.ticket,
          ventaItemId: cl.ventaItemId,
          productoId: null,
          descripcion: `Clase ${cl.clase}`,
          cantidad: 1,
          moneda: cl.moneda,
          subtotal: cl.precio,
          reingresa: true,
          referencia: String(cl.inscripcionId),
        },
      ];
      // Se quita la inscripción: libera el cupo y al profesor ya no le toca esa parte
      await trx.deleteFrom('claseInscritos').where('id', '=', cl.inscripcionId).execute();
    }
    if (input.tipo !== 'productos') {
      const s = await trx.selectFrom('socios').select(['nombre', 'apellido']).where('id', '=', input.socioId).executeTakeFirst();
      cliente = s ? `${s.nombre} ${s.apellido}`.trim() : null;
    }

    // Se devuelve lo que se pagó, en su moneda, llevado a la moneda en que se entrega
    const monto = redondear(lineas.reduce((s, l) => s + convertir(l.subtotal, l.moneda, input.moneda, t), 0), input.moneda);
    const montoRef = redondear(convertir(monto, input.moneda, MONEDA_REF, t), MONEDA_REF);
    const agrupado = new Map<string, { descripcion: string; cantidad: number; reingresa: boolean }>();
    for (const l of lineas) {
      const k = `${l.descripcion}|${l.reingresa}`;
      const x = agrupado.get(k) ?? { descripcion: l.descripcion, cantidad: 0, reingresa: l.reingresa };
      x.cantidad += l.cantidad;
      agrupado.set(k, x);
    }
    const detalle = [...agrupado.values()].map((l) => `${l.descripcion}${l.cantidad > 1 ? ` ×${l.cantidad}` : ''}${l.reingresa ? '' : ' (dañado)'}`).join(', ');
    const ventas = [...new Set(lineas.map((l) => l.ventaId))];

    const mov = await trx
      .insertInto('cajaMovimientos')
      .values({
        turnoId: turno?.id ?? null,
        usuarioId: usuario.id,
        tipo: 'egreso',
        categoria: CATEGORIA_DEVOLUCION,
        concepto: `Dinero devuelto${cliente ? ` a ${cliente}` : ''}: ${detalle} · ${motivo}`.slice(0, 200),
        metodo: input.metodo,
        moneda: input.moneda,
        monto,
        montoRef,
        tasas: JSON.stringify(t),
        referencia: 'devolución',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const dev = await trx
      .insertInto('devoluciones')
      .values({
        ventaId: ventas.length === 1 ? ventas[0]! : null,
        turnoId: turno?.id ?? null,
        cajeroId: usuario.id,
        autorizadoPor: null,
        motivo,
        reingresaStock: lineas.every((l) => l.reingresa),
        metodo: input.metodo,
        moneda: input.moneda,
        monto,
        montoRef,
        movimientoId: Number(mov.id),
      })
      .returning(['id', 'creadoEn'])
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('devolucionItems')
      .values(
        lineas.map((l) => ({
          devolucionId: dev.id,
          ventaItemId: l.ventaItemId,
          productoId: l.productoId,
          descripcion: l.descripcion.slice(0, 150),
          cantidad: l.cantidad,
          moneda: l.moneda,
          subtotal: l.subtotal,
          reingresa: l.reingresa,
          tipo: l.tipo,
          referencia: l.referencia,
        })),
      )
      .execute();

    // Inventario: entra lo devuelto; lo dañado sale de una vez como merma (queda en el historial)
    for (const l of lineas) {
      if (l.tipo !== 'producto' || !l.productoId) continue;
      await moverStock(trx, { productoId: l.productoId, cantidad: l.cantidad, tipo: 'devolucion', referencia: `Devolución #${dev.id}: ${motivo}`, usuarioId: usuario.id });
      if (!l.reingresa) {
        await moverStock(trx, { productoId: l.productoId, cantidad: -l.cantidad, tipo: 'merma', referencia: `Merma: devuelto dañado/vencido (devolución #${dev.id}) · ${motivo}`, usuarioId: usuario.id });
      }
    }
    await trx
      .insertInto('auditoria')
      .values({
        usuarioId: usuario.id,
        accion: 'devolucion.registrada',
        detalle: JSON.stringify({
          devolucionId: dev.id,
          tipo: input.tipo,
          tickets: [...new Set(lineas.map((l) => l.ticket))],
          cliente,
          socioId: input.tipo === 'productos' ? undefined : input.socioId,
          monto,
          moneda: input.moneda,
          metodo: met.nombre,
          motivo,
          items: detalle,
          merma: lineas.filter((l) => !l.reingresa).reduce((s, l) => s + l.cantidad, 0),
          sinCaja: !turno,
        }),
      })
      .execute();
    return { id: dev.id, creadoEn: dev.creadoEn, monto, agrupado: [...agrupado.values()], lineas, cliente, sociosLector };
  });

  for (const s of new Set(r.sociosLector)) await encolarSocio(s).catch(() => undefined);
  const enProducto = r.lineas.filter((l) => l.tipo === 'producto');
  return {
    id: r.id,
    tipo: input.tipo,
    fecha: r.creadoEn,
    registro: quien.nombre,
    cliente: r.cliente,
    metodo: met.nombre,
    moneda: input.moneda,
    monto: r.monto,
    montoTexto: fmt(r.monto, input.moneda),
    sinCaja: !turno,
    motivo,
    items: r.agrupado.map((l) => ({ descripcion: l.descripcion, cantidad: l.cantidad, reingresa: l.reingresa })),
    vuelven: enProducto.filter((l) => l.reingresa).reduce((s, l) => s + l.cantidad, 0),
    merma: enProducto.filter((l) => !l.reingresa).reduce((s, l) => s + l.cantidad, 0),
    planAnulado: input.tipo === 'plan',
    claseQuitada: input.tipo === 'clase',
  };
}

/** Historial para la administración: quién devolvió, cuánto, por qué, de qué ventas y qué pasó con la mercancía. */
export async function listarDevoluciones(f: { desde?: string; hasta?: string }) {
  let q = db
    .selectFrom('devoluciones as d')
    .innerJoin('usuarios as c', 'c.id', 'd.cajeroId')
    .leftJoin('usuarios as a', 'a.id', 'd.autorizadoPor')
    .leftJoin('turnos as t', 't.id', 'd.turnoId')
    .innerJoin('metodosPago as m', 'm.codigo', 'd.metodo')
    .select([
      'd.id',
      'd.creadoEn',
      'd.motivo',
      'd.reingresaStock',
      'd.moneda',
      'd.monto',
      'd.montoRef',
      'd.movimientoId',
      'c.nombre as cajero',
      'a.nombre as autorizo',
      't.numero as turno',
      'm.nombre as metodo',
      sql<string>`(select string_agg(distinct '#' || v.numero::text, ', ') from devolucion_items i join venta_items vi on vi.id = i.venta_item_id join ventas v on v.id = vi.venta_id where i.devolucion_id = d.id)`.as('tickets'),
      sql<number | null>`(select min(v.numero) from devolucion_items i join venta_items vi on vi.id = i.venta_item_id join ventas v on v.id = vi.venta_id where i.devolucion_id = d.id)`.as('ticket'),
      sql<string | null>`(select trim(s.nombre || ' ' || s.apellido) from devolucion_items i join venta_items vi on vi.id = i.venta_item_id join ventas v on v.id = vi.venta_id join socios s on s.id = v.socio_id where i.devolucion_id = d.id limit 1)`.as('cliente'),
      sql<string>`(select string_agg(i.descripcion || case when i.cantidad > 1 then ' ×' || i.cantidad else '' end || case when i.reingresa then '' else ' (dañado)' end, ', ' order by i.id) from devolucion_items i where i.devolucion_id = d.id)`.as('items'),
      sql<string>`(select string_agg(distinct i.tipo, ',') from devolucion_items i where i.devolucion_id = d.id)`.as('tipos'),
      sql<number>`(select coalesce(sum(i.cantidad), 0)::int from devolucion_items i where i.devolucion_id = d.id and i.tipo = 'producto' and i.reingresa)`.as('vuelven'),
      sql<number>`(select coalesce(sum(i.cantidad), 0)::int from devolucion_items i where i.devolucion_id = d.id and i.tipo = 'producto' and not i.reingresa)`.as('merma'),
    ])
    .orderBy('d.creadoEn', 'desc');
  if (f.desde) q = q.where(sql`(d.creado_en at time zone 'America/Caracas')::date`, '>=', f.desde);
  if (f.hasta) q = q.where(sql`(d.creado_en at time zone 'America/Caracas')::date`, '<=', f.hasta);
  const rows = await q.limit(500).execute();
  return rows.map((d) => ({
    ...d,
    ticket: d.ticket === null ? null : Number(d.ticket),
    monto: Number(d.monto),
    montoRef: Number(d.montoRef),
    montoTexto: fmt(Number(d.monto), d.moneda),
    vuelven: Number(d.vuelven),
    merma: Number(d.merma),
    tipos: (d.tipos ?? 'producto').split(','),
    /** De dónde salió el dinero */
    salioDe: d.turno ? `Caja de ${d.cajero} (turno #${d.turno})` : 'Administración',
  }));
}
