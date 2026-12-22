/**
 * LO QUE DEBEMOS: todo lo que el gimnasio tiene pendiente de pagar, en un solo lugar.
 *  • Facturas de proveedor a crédito (las aguas, las proteínas…), con su fecha de vencimiento.
 *  • Cuentas que no son mercancía: alquiler, luz, internet, servicios, mantenimiento…
 * Se abona por administración o con el dinero de una caja abierta (sale de ese turno y lo descuenta su cierre).
 * Cada pago es un egreso: la mercancía como "Compra de mercancía" y las cuentas con su categoría de gasto.
 */
import { sql } from 'kysely';
import { db, type Db } from '../../db/index.js';
import type { Moneda } from '../../db/types.js';
import { badRequest, conflict, notFound } from '../../lib/http.js';
import { convertir, fmt, MONEDA_REF, MONEDAS, redondear } from '../../lib/monedas.js';
import { hoy } from '../../lib/util.js';
import { egresoAdministracion } from '../caja/caja.service.js';
import { getTasas } from '../configuracion/config.service.js';

export const CATEGORIAS_CUENTA = ['Alquiler', 'Servicios', 'Internet y teléfono', 'Mantenimiento', 'Préstamo', 'Impuestos', 'Otros'] as const;
/** Cuántos días antes del vencimiento se avisa */
export const DIAS_AVISO = 3;

type Estado = 'vencida' | 'vence_pronto' | 'al_dia' | 'sin_fecha';
const estadoDe = (vence: string | null, hoyStr: string): { estado: Estado; dias: number | null } => {
  if (!vence) return { estado: 'sin_fecha', dias: null };
  const dias = Math.round((Date.parse(`${vence}T12:00:00Z`) - Date.parse(`${hoyStr}T12:00:00Z`)) / 86_400_000);
  return { estado: dias < 0 ? 'vencida' : dias <= DIAS_AVISO ? 'vence_pronto' : 'al_dia', dias };
};

export interface Deuda {
  origen: 'compra' | 'cuenta';
  id: number;
  acreedor: string;
  proveedorId: number | null;
  concepto: string;
  categoria: string;
  moneda: Moneda;
  total: number;
  saldo: number;
  saldoRef: number;
  totalTexto: string;
  saldoTexto: string;
  fecha: string;
  vence: string | null;
  dias: number | null;
  estado: Estado;
  nota: string | null;
}

/** Todo lo pendiente, ordenado: primero lo vencido, luego lo que vence antes. */
export async function deudasPendientes(dbx: Db = db): Promise<Deuda[]> {
  const [compras, cuentas, t] = await Promise.all([
    dbx
      .selectFrom('compras as c')
      .leftJoin('proveedores as p', 'p.id', 'c.proveedorId')
      .select([
        'c.id',
        'c.proveedorId',
        'p.nombre as proveedor',
        'c.factura',
        'c.moneda',
        'c.total',
        'c.saldo',
        'c.fecha',
        'c.vence',
        'c.nota',
        sql<string | null>`(select string_agg(pr.nombre || ' ×' || i.cantidad, ', ' order by i.id) from compra_items i join productos pr on pr.id = i.producto_id where i.compra_id = c.id)`.as('items'),
      ])
      .where('c.estado', '=', 'pendiente')
      .execute(),
    dbx.selectFrom('cuentasPagar').selectAll().where('estado', '=', 'pendiente').execute(),
    getTasas(),
  ]);
  const h = hoy();
  const lista: Deuda[] = [
    ...compras.map((c) => ({
      origen: 'compra' as const,
      id: c.id,
      acreedor: c.proveedor ?? 'Proveedor sin nombre',
      proveedorId: c.proveedorId,
      concepto: `Compra #${c.id}${c.factura ? ` · factura ${c.factura}` : ''}${c.items ? ` · ${c.items}` : ''}`,
      categoria: 'Mercancía',
      moneda: c.moneda,
      total: Number(c.total),
      saldo: Number(c.saldo),
      fecha: c.fecha,
      vence: c.vence,
      nota: c.nota,
    })),
    ...cuentas.map((c) => ({
      origen: 'cuenta' as const,
      id: c.id,
      acreedor: c.acreedor,
      proveedorId: c.proveedorId,
      concepto: c.concepto,
      categoria: c.categoria,
      moneda: c.moneda,
      total: Number(c.monto),
      saldo: Number(c.saldo),
      fecha: c.fecha,
      vence: c.vence,
      nota: c.nota,
    })),
  ].map((d) => ({
    ...d,
    ...estadoDe(d.vence, h),
    saldoRef: redondear(convertir(d.saldo, d.moneda, MONEDA_REF, t), MONEDA_REF),
    totalTexto: fmt(d.total, d.moneda),
    saldoTexto: fmt(d.saldo, d.moneda),
  }));
  const rango: Record<Estado, number> = { vencida: 0, vence_pronto: 1, al_dia: 2, sin_fecha: 3 };
  return lista.sort((a, b) => rango[a.estado] - rango[b.estado] || (a.vence ?? '9999').localeCompare(b.vence ?? '9999') || a.fecha.localeCompare(b.fecha));
}

/** La pantalla "Lo que debemos": totales, por acreedor y cada deuda. */
export async function loQueDebemos() {
  const deudas = await deudasPendientes();
  const r = (n: number) => redondear(n, MONEDA_REF);
  const suma = (xs: Deuda[]) => r(xs.reduce((s, d) => s + d.saldoRef, 0));
  const porMoneda = MONEDAS.map((m) => ({ moneda: m, saldo: redondear(deudas.filter((d) => d.moneda === m).reduce((s, d) => s + d.saldo, 0), m) }))
    .filter((x) => x.saldo > 0)
    .map((x) => ({ ...x, texto: fmt(x.saldo, x.moneda) }));
  const acreedores = new Map<string, Deuda[]>();
  for (const d of deudas) acreedores.set(d.acreedor, [...(acreedores.get(d.acreedor) ?? []), d]);
  const vencidas = deudas.filter((d) => d.estado === 'vencida');
  const pronto = deudas.filter((d) => d.estado === 'vence_pronto');
  return {
    monedaRef: MONEDA_REF,
    totalRef: suma(deudas),
    porMoneda,
    vencidas: { cantidad: vencidas.length, ref: suma(vencidas) },
    vencePronto: { cantidad: pronto.length, ref: suma(pronto), dias: DIAS_AVISO },
    mercanciaRef: suma(deudas.filter((d) => d.origen === 'compra')),
    cuentasRef: suma(deudas.filter((d) => d.origen === 'cuenta')),
    porAcreedor: [...acreedores.entries()]
      .map(([acreedor, ds]) => ({
        acreedor,
        cantidad: ds.length,
        saldoRef: suma(ds),
        texto: MONEDAS.map((m) => ds.filter((d) => d.moneda === m).reduce((s, d) => s + d.saldo, 0) && fmt(redondear(ds.filter((d) => d.moneda === m).reduce((s, d) => s + d.saldo, 0), m), m))
          .filter(Boolean)
          .join(' + '),
        vencidas: ds.filter((d) => d.estado === 'vencida').length,
        proximoVence: ds.map((d) => d.vence).filter(Boolean).sort()[0] ?? null,
      }))
      .sort((a, b) => b.saldoRef - a.saldoRef),
    deudas,
    categorias: CATEGORIAS_CUENTA,
  };
}

/** Lo vencido o por vencer, para los avisos (campanita y WhatsApp). */
export async function alertasPorPagar() {
  return (await deudasPendientes()).filter((d) => d.estado === 'vencida' || d.estado === 'vence_pronto');
}

// ═════════════ Cuentas que no son mercancía ═════════════

export async function crearCuenta(
  usuarioId: string,
  a: { acreedor?: string | null; proveedorId?: number | null; concepto: string; categoria: string; moneda: Moneda; monto: number; fecha?: string | null; vence?: string | null; nota?: string | null },
) {
  const prov = a.proveedorId ? await db.selectFrom('proveedores').select(['id', 'nombre']).where('id', '=', a.proveedorId).executeTakeFirst() : null;
  if (a.proveedorId && !prov) throw badRequest('Proveedor no encontrado');
  const acreedor = prov?.nombre ?? a.acreedor?.trim();
  if (!acreedor) throw badRequest('Escribe a quién se le debe');
  const monto = redondear(a.monto, a.moneda);
  if (a.vence && a.fecha && a.vence < a.fecha) throw badRequest('El vencimiento no puede ser antes de la fecha de la cuenta');
  return db.transaction().execute(async (trx) => {
    const c = await trx
      .insertInto('cuentasPagar')
      .values({
        acreedor,
        proveedorId: prov?.id ?? null,
        concepto: a.concepto.trim(),
        categoria: a.categoria,
        moneda: a.moneda,
        monto,
        saldo: monto,
        fecha: a.fecha ?? hoy(),
        vence: a.vence ?? null,
        nota: a.nota?.trim() || null,
        registradoPor: usuarioId,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('auditoria')
      .values({ usuarioId, accion: 'cuenta_pagar.creada', detalle: JSON.stringify({ cuentaId: c.id, acreedor, concepto: a.concepto, monto, moneda: a.moneda, vence: a.vence ?? null }) })
      .execute();
    return { id: c.id };
  });
}

export async function pagarCuenta(usuarioId: string, cuentaId: number, p: { metodo: string; monto: number; turnoId?: string | null }) {
  return db.transaction().execute(async (trx) => {
    const c = await trx.selectFrom('cuentasPagar').selectAll().where('id', '=', cuentaId).forUpdate().executeTakeFirst();
    if (!c) throw notFound('Cuenta no encontrada');
    if (c.estado !== 'pendiente') throw conflict(c.estado === 'anulada' ? 'La cuenta está anulada' : 'La cuenta ya está pagada');
    const monto = redondear(Math.min(p.monto, Number(c.saldo)), c.moneda);
    if (monto <= 0) throw badRequest('Monto inválido');
    const mov = await egresoAdministracion(trx, { usuarioId, categoria: c.categoria, concepto: `${c.concepto} · ${c.acreedor}`, metodo: p.metodo, moneda: c.moneda, monto, turnoId: p.turnoId ?? null });
    await trx.insertInto('cuentaPagarPagos').values({ cuentaId, movimientoId: mov.id, metodo: p.metodo, moneda: c.moneda, monto, registradoPor: usuarioId }).execute();
    const saldo = redondear(Number(c.saldo) - monto, c.moneda);
    await trx.updateTable('cuentasPagar').set({ saldo, estado: saldo <= 0 ? 'pagada' : 'pendiente' }).where('id', '=', cuentaId).execute();
    await trx.insertInto('auditoria').values({ usuarioId, accion: 'cuenta_pagar.pago', detalle: JSON.stringify({ cuentaId, acreedor: c.acreedor, monto, moneda: c.moneda, saldo, desdeCaja: !!p.turnoId }) }).execute();
    return { pagado: fmt(monto, c.moneda), saldo, saldoTexto: fmt(saldo, c.moneda) };
  });
}

export async function anularCuenta(usuarioId: string, cuentaId: number, motivo: string) {
  return db.transaction().execute(async (trx) => {
    const c = await trx.selectFrom('cuentasPagar').select(['id', 'estado', 'acreedor']).where('id', '=', cuentaId).forUpdate().executeTakeFirst();
    if (!c) throw notFound('Cuenta no encontrada');
    if (c.estado === 'anulada') throw conflict('La cuenta ya estaba anulada');
    const pagos = await trx.selectFrom('cuentaPagarPagos').select('movimientoId').where('cuentaId', '=', cuentaId).execute();
    const movs = pagos.map((x) => x.movimientoId).filter((x): x is number => x != null);
    if (movs.length) await trx.updateTable('cajaMovimientos').set({ anulado: true, anuladoPor: usuarioId, motivoAnulacion: `Cuenta por pagar #${cuentaId} anulada` }).where('id', 'in', movs).execute();
    await trx.updateTable('cuentasPagar').set({ estado: 'anulada', anuladaPor: usuarioId, anuladaEn: new Date(), motivoAnulacion: motivo }).where('id', '=', cuentaId).execute();
    await trx.insertInto('auditoria').values({ usuarioId, accion: 'cuenta_pagar.anulada', detalle: JSON.stringify({ cuentaId, acreedor: c.acreedor, motivo }) }).execute();
    return { ok: true };
  });
}

/** Poner o cambiar la fecha de vencimiento (de una factura o de una cuenta). */
export async function cambiarVence(usuarioId: string, origen: 'compra' | 'cuenta', id: number, vence: string | null) {
  const tabla = origen === 'compra' ? 'compras' : 'cuentasPagar';
  const r = await db.updateTable(tabla).set({ vence }).where('id', '=', id).where('estado', '=', 'pendiente').executeTakeFirst();
  if (!Number(r.numUpdatedRows)) throw notFound('No está pendiente o no existe');
  await db.insertInto('auditoria').values({ usuarioId, accion: 'cuenta_pagar.vence', detalle: JSON.stringify({ origen, id, vence }) }).execute();
  return { ok: true };
}

/** Historial de lo pagado (facturas y cuentas) en un rango. */
export async function pagosHechos(desde: string, hasta: string) {
  const enRango = (col: string) => sql<boolean>`(${sql.ref(col)} at time zone 'America/Caracas')::date between ${desde}::date and ${hasta}::date`;
  const [compras, cuentas] = await Promise.all([
    db
      .selectFrom('compraPagos as p')
      .innerJoin('compras as c', 'c.id', 'p.compraId')
      .leftJoin('proveedores as pr', 'pr.id', 'c.proveedorId')
      .innerJoin('usuarios as u', 'u.id', 'p.registradoPor')
      .leftJoin('cajaMovimientos as m', 'm.id', 'p.movimientoId')
      .leftJoin('turnos as t', 't.id', 'm.turnoId')
      .leftJoin('usuarios as ct', 'ct.id', 't.cajeroId')
      .select(['p.id', 'p.monto', 'p.moneda', 'p.metodo', 'p.creadoEn', 'c.id as refId', sql<string>`coalesce(pr.nombre, 'Proveedor')`.as('acreedor'), sql<string>`'Compra #' || c.id`.as('concepto'), 'u.nombre as usuario', 'ct.nombre as caja', 'm.anulado'])
      .where(enRango('p.creado_en'))
      .execute(),
    db
      .selectFrom('cuentaPagarPagos as p')
      .innerJoin('cuentasPagar as c', 'c.id', 'p.cuentaId')
      .innerJoin('usuarios as u', 'u.id', 'p.registradoPor')
      .leftJoin('cajaMovimientos as m', 'm.id', 'p.movimientoId')
      .leftJoin('turnos as t', 't.id', 'm.turnoId')
      .leftJoin('usuarios as ct', 'ct.id', 't.cajeroId')
      .select(['p.id', 'p.monto', 'p.moneda', 'p.metodo', 'p.creadoEn', 'c.id as refId', 'c.acreedor', 'c.concepto', 'u.nombre as usuario', 'ct.nombre as caja', 'm.anulado'])
      .where(enRango('p.creado_en'))
      .execute(),
  ]);
  return [...compras.map((x) => ({ ...x, origen: 'compra' as const })), ...cuentas.map((x) => ({ ...x, origen: 'cuenta' as const }))]
    .filter((x) => !x.anulado)
    .map((x) => ({ origen: x.origen, id: x.id, refId: x.refId, acreedor: x.acreedor, concepto: x.concepto, metodo: x.metodo, montoTexto: fmt(Number(x.monto), x.moneda), fecha: x.creadoEn, usuario: x.usuario, caja: x.caja }))
    .sort((a, b) => +new Date(b.fecha) - +new Date(a.fecha));
}

/** Texto corto para el reporte diario de WhatsApp. */
export async function lineasWhatsApp() {
  const d = await loQueDebemos();
  if (!d.deudas.length) return [];
  const f = (n: number) => fmt(n, MONEDA_REF);
  const urgentes = d.deudas.filter((x) => x.estado === 'vencida' || x.estado === 'vence_pronto').slice(0, 5);
  return [
    `🧾 *Lo que debemos: ${f(d.totalRef)}*${d.porMoneda.length > 1 ? ` (${d.porMoneda.map((m) => m.texto).join(' + ')})` : ''}`,
    d.vencidas.cantidad ? `   🔴 ${d.vencidas.cantidad} vencida(s): ${f(d.vencidas.ref)}` : null,
    d.vencePronto.cantidad ? `   🟠 ${d.vencePronto.cantidad} vence(n) en ${DIAS_AVISO} días: ${f(d.vencePronto.ref)}` : null,
    ...urgentes.map((x) => `   – ${x.acreedor}: ${x.saldoTexto}${x.vence ? ` · vence ${x.vence.split('-').reverse().slice(0, 2).join('/')}` : ''}`),
  ].filter((x): x is string => !!x);
}
