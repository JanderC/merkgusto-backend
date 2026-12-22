/**
 * CIERRE DEL DÍA EN UNA SOLA HOJA: todos los turnos del día juntos, como la hoja del supermercado.
 *  • Una fila por método y moneda (pago móvil, débito, efectivo $, Bancolombia, pesos…):
 *    fondo, cobrado, vueltos, ingresos, gastos, lo esperado, lo que entregaron y si sobró o faltó.
 *  • Lo vendido por línea (membresías, clases, productos, abonos).
 *  • Los personalizados NO entran: su dinero se aparta para los entrenadores; solo sale un aviso de cuánto es.
 *  • Los gastos y entradas de caja del día, y lo que pagó administración por fuera de la caja.
 *  • Cada cajera con su turno y su resultado.
 * Entran los turnos que se cerraron ese día y los que siguen abiertos (como el reporte diario).
 */
import { sql } from 'kysely';
import { db } from '../../db/index.js';
import { fmt, INFO, MONEDA_REF, MONEDAS, redondear } from '../../lib/monedas.js';
import type { Moneda } from '../../db/types.js';
import { fechaLarga, horaCorta } from '../../lib/util.js';
import { getConfig, getTasas } from '../configuracion/config.service.js';
import { resumenTurnos, sobresPersonalizados } from './caja.service.js';
import { CATEGORIA_DEVOLUCION } from './devoluciones.service.js';

const r = (n: unknown) => redondear(Number(n ?? 0), MONEDA_REF);

export interface FilaDia {
  metodo: string;
  nombre: string;
  moneda: Moneda;
  fondo: number;
  cobrado: number;
  vueltos: number;
  ingresos: number;
  egresos: number;
  /** Personalizados apartados (no entran a lo esperado) */
  personalizados: number;
  esperado: number;
  /** Solo de turnos cerrados */
  declarado: number;
  diferencia: number;
  diferenciaRef: number;
  /** Lo esperado de turnos que siguen abiertos (todavía no se cuenta) */
  pendiente: number;
}

const LINEAS: Record<string, string> = {
  membresia: 'Membresías',
  personalizado: 'Personalizados',
  clase: 'Clases',
  producto: 'Productos',
  abono: 'Abonos a deudas',
};

export async function cierreDelDia(fecha: string) {
  const ids = await db
    .selectFrom('turnos')
    .select('id')
    .where((eb) => eb.or([eb(sql`cerrado_en::date`, '=', fecha), eb.and([eb('estado', '=', 'abierto'), eb(sql`abierto_en::date`, '<=', fecha)])]))
    .execute();
  const turnos = (await resumenTurnos({ ids: ids.map((t) => t.id) })).sort((a, b) => +a.abiertoEn - +b.abiertoEn);
  const tIds = turnos.map((t) => t.id);
  const vacio = ['00000000-0000-0000-0000-000000000000'];

  const [lineas, movs, fuera, metodos, tasas] = await Promise.all([
    db
      .selectFrom('ventaItems as i')
      .innerJoin('ventas as v', 'v.id', 'i.ventaId')
      .select(['i.tipo', sql<number>`sum(i.subtotal_ref)`.as('monto'), sql<number>`sum(i.cantidad)`.as('cantidad')])
      .where('v.turnoId', 'in', tIds.length ? tIds : vacio)
      .where('v.estado', '=', 'pagada')
      .groupBy('i.tipo')
      .execute(),
    db
      .selectFrom('cajaMovimientos as c')
      .innerJoin('turnos as t', 't.id', 'c.turnoId')
      .innerJoin('usuarios as u', 'u.id', 'c.usuarioId')
      .leftJoin('metodosPago as m', 'm.codigo', 'c.metodo')
      .select(['c.id', 'c.tipo', 'c.categoria', 'c.concepto', 'c.moneda', 'c.monto', 'c.montoRef', 'c.creadoEn', 't.numero as turno', 'u.nombre as usuario', sql<string>`coalesce(m.nombre, c.metodo)`.as('metodo')])
      .where('c.turnoId', 'in', tIds.length ? tIds : vacio)
      .where('c.anulado', '=', false)
      .orderBy('c.creadoEn')
      .execute(),
    // Lo que administración pagó ese día por fuera de la caja (entrenadores, proveedores…)
    db
      .selectFrom('cajaMovimientos as c')
      .innerJoin('usuarios as u', 'u.id', 'c.usuarioId')
      .leftJoin('metodosPago as m', 'm.codigo', 'c.metodo')
      .select(['c.id', 'c.tipo', 'c.categoria', 'c.concepto', 'c.moneda', 'c.monto', 'c.montoRef', 'c.creadoEn', 'u.nombre as usuario', sql<string>`coalesce(m.nombre, c.metodo)`.as('metodo')])
      .where('c.turnoId', 'is', null)
      .where('c.anulado', '=', false)
      .where(sql`c.creado_en::date`, '=', fecha)
      .orderBy('c.creadoEn')
      .execute(),
    db.selectFrom('metodosPago').select(['codigo', 'orden']).execute(),
    getTasas(),
  ]);

  // ── Una fila por método y moneda, sumando todos los turnos
  const filas = new Map<string, FilaDia>();
  for (const t of turnos) {
    const cerrado = t.estado !== 'abierto';
    for (const m of t.metodos) {
      const k = `${m.metodo}|${m.moneda}`;
      const f =
        filas.get(k) ??
        ({ metodo: m.metodo, nombre: m.nombre, moneda: m.moneda, fondo: 0, cobrado: 0, vueltos: 0, ingresos: 0, egresos: 0, personalizados: 0, esperado: 0, declarado: 0, diferencia: 0, diferenciaRef: 0, pendiente: 0 } as FilaDia);
      f.fondo += m.fondo;
      f.cobrado += m.cobrado;
      f.vueltos += m.vueltos;
      f.ingresos += Number(m.ingresos);
      f.egresos += Number(m.egresos);
      f.personalizados += m.personalizados;
      f.esperado += m.esperado;
      if (cerrado) {
        f.declarado += m.declarado;
        f.diferencia += m.diferencia;
        f.diferenciaRef += m.diferenciaRef;
      } else f.pendiente += m.esperado;
      filas.set(k, f);
    }
  }
  const orden = new Map(metodos.map((m) => [m.codigo, m.orden]));
  const metodosDia = [...filas.values()]
    .map((f) => {
      const red = (n: number) => redondear(n, f.moneda);
      return { ...f, fondo: red(f.fondo), cobrado: red(f.cobrado), vueltos: red(f.vueltos), ingresos: red(f.ingresos), egresos: red(f.egresos), personalizados: red(f.personalizados), esperado: red(f.esperado), declarado: red(f.declarado), diferencia: red(f.diferencia), diferenciaRef: r(f.diferenciaRef), pendiente: red(f.pendiente) };
    })
    .sort((a, b) => (orden.get(a.metodo) ?? 99) - (orden.get(b.metodo) ?? 99) || MONEDAS.indexOf(a.moneda) - MONEDAS.indexOf(b.moneda));

  // Totales por moneda (lo que debe haber de cada moneda al final del día)
  const porMoneda = MONEDAS.map((moneda) => {
    const fs = metodosDia.filter((f) => f.moneda === moneda);
    const s = (k: keyof FilaDia) => redondear(fs.reduce((a, f) => a + Number(f[k]), 0), moneda);
    return { moneda, esperado: s('esperado'), declarado: s('declarado'), diferencia: s('diferencia'), pendiente: s('pendiente') };
  }).filter((x) => x.esperado || x.declarado || x.pendiente);

  const cerrados = turnos.filter((t) => t.estado !== 'abierto');
  const abiertos = turnos.filter((t) => t.estado === 'abierto');
  const declaradoRef = r(cerrados.reduce((s, t) => s + t.totalDeclaradoRef, 0));
  // Personalizados: aparte, solo como aviso (su dinero es de los entrenadores)
  const lineaPz = lineas.find((l) => l.tipo === 'personalizado');
  const pzVendidoRef = r(lineaPz?.monto);
  const pzApartadoRef = r(turnos.reduce((s, t) => s + t.personalizadosRef, 0));
  const personalizados = {
    cantidad: Number(lineaPz?.cantidad ?? 0),
    vendidoRef: pzVendidoRef,
    apartadoRef: pzApartadoRef,
    porMetodo: metodosDia.filter((f) => f.personalizados).map((f) => ({ nombre: f.nombre, moneda: f.moneda, monto: f.personalizados })),
    /** Lo apartado para cada entrenador (sobres) */
    sobres: await sobresPersonalizados(turnos.filter((t) => t.pzAparte).map((t) => t.id)),
  };
  const diferenciaRef = r(cerrados.reduce((s, t) => s + t.diferencia, 0));
  const mov = (m: (typeof movs)[number] | (typeof fuera)[number]) => ({
    id: m.id,
    tipo: m.tipo,
    categoria: m.categoria,
    concepto: m.concepto,
    metodo: m.metodo,
    moneda: m.moneda as Moneda,
    monto: Number(m.monto),
    montoRef: r(m.montoRef),
    hora: m.creadoEn,
    usuario: m.usuario,
    turno: 'turno' in m ? m.turno : null,
  });

  return {
    fecha,
    monedaRef: MONEDA_REF,
    tasas,
    turnos: turnos.map((t) => ({
      id: t.id,
      numero: t.numero,
      cajero: t.cajero,
      estado: t.estado,
      abiertoEn: t.abiertoEn,
      cerradoEn: t.cerradoEn,
      operaciones: t.operaciones,
      anuladas: t.anuladas,
      vendidoRef: t.totalVendidoRef,
      gastosRef: t.egresosRef,
      entregoRef: t.estado === 'abierto' ? null : t.totalDeclaradoRef,
      diferencia: t.estado === 'abierto' ? null : t.diferencia,
      declaro: t.declaro,
      notaCajero: t.notaCajero,
    })),
    metodos: metodosDia,
    porMoneda,
    ventas: {
      vendidoRef: r(turnos.reduce((s, t) => s + t.totalVendidoRef, 0) - pzVendidoRef),
      cobradoRef: r(turnos.reduce((s, t) => s + t.cobradoRef - t.personalizadosRef, 0)),
      fiadoRef: r(turnos.reduce((s, t) => s + t.fiadoRef, 0)),
      operaciones: turnos.reduce((s, t) => s + t.operaciones, 0),
      anuladas: turnos.reduce((s, t) => s + t.anuladas, 0),
      lineas: lineas
        .filter((l) => l.tipo !== 'personalizado')
        .map((l) => ({ tipo: l.tipo, nombre: LINEAS[l.tipo] ?? l.tipo, cantidad: Number(l.cantidad), monto: r(l.monto) }))
        .sort((a, b) => b.monto - a.monto),
    },
    personalizados,
    gastos: movs.filter((m) => m.tipo === 'egreso' && m.categoria !== CATEGORIA_DEVOLUCION).map(mov),
    /** Dinero devuelto a clientes (sale de la caja, pero no es un gasto) */
    devoluciones: movs.filter((m) => m.tipo === 'egreso' && m.categoria === CATEGORIA_DEVOLUCION).map(mov),
    ingresos: movs.filter((m) => m.tipo === 'ingreso').map(mov),
    fueraDeCaja: fuera.map(mov),
    totales: {
      gastosRef: r(movs.filter((m) => m.tipo === 'egreso' && m.categoria !== CATEGORIA_DEVOLUCION).reduce((s, m) => s + Number(m.montoRef), 0)),
      devueltoRef: r(movs.filter((m) => m.tipo === 'egreso' && m.categoria === CATEGORIA_DEVOLUCION).reduce((s, m) => s + Number(m.montoRef), 0)),
      ingresosRef: r(movs.filter((m) => m.tipo === 'ingreso').reduce((s, m) => s + Number(m.montoRef), 0)),
      fueraDeCajaRef: r(fuera.filter((m) => m.tipo === 'egreso').reduce((s, m) => s + Number(m.montoRef), 0)),
      declaradoRef,
      esperadoRef: r(declaradoRef - diferenciaRef),
      diferenciaRef,
    },
    cerrados: cerrados.length,
    abiertos: abiertos.map((t) => t.cajero),
    sinDeclarar: cerrados.filter((t) => !t.declaro).map((t) => t.cajero),
  };
}

export type CierreDia = Awaited<ReturnType<typeof cierreDelDia>>;

/** La hoja del día en texto para WhatsApp. */
export async function textoCierreDia(fecha: string) {
  const [c, gym] = await Promise.all([cierreDelDia(fecha), getConfig('gym')]);
  const f = (n: number) => fmt(n, MONEDA_REF);
  const dif = (n: number, m: Moneda) => (n === 0 ? '✅' : n > 0 ? `🟢 +${fmt(n, m)}` : `🔴 −${fmt(Math.abs(n), m)}`);
  const partes: Array<string | null> = [
    `🧾 *CIERRE DEL DÍA* — ${gym.nombre}`,
    `📅 ${fechaLarga(fecha)} · ${c.turnos.length} turno(s)`,
    '',
    `💰 Vendido: *${f(c.ventas.vendidoRef)}* en ${c.ventas.operaciones} venta(s)${c.ventas.fiadoRef > 0 ? ` · fiado ${f(c.ventas.fiadoRef)}` : ''}`,
    ...c.ventas.lineas.map((l) => `   • ${l.nombre}: ${f(l.monto)}`),
    c.personalizados.cantidad ? `🤝 Personalizados: ${f(c.personalizados.vendidoRef)} (${c.personalizados.cantidad}) · apartados para los entrenadores, *no entran en el cierre*` : null,
    '',
    '💳 *Por método* (esperado → entregado)',
    ...c.metodos.map((m) => `   • ${m.nombre} ${INFO[m.moneda].simbolo}: ${fmt(m.esperado - m.pendiente, m.moneda)} → ${fmt(m.declarado, m.moneda)} ${dif(m.diferencia, m.moneda)}${m.pendiente ? ` · abierto ${fmt(m.pendiente, m.moneda)}` : ''}`),
    '',
    c.totales.gastosRef ? `💸 Gastos de caja: ${f(c.totales.gastosRef)}` : null,
    ...c.gastos.slice(0, 8).map((g) => `   – ${g.concepto} (${fmt(g.monto, g.moneda)})`),
    c.totales.devueltoRef ? `↩️ Dinero devuelto a clientes: ${f(c.totales.devueltoRef)} (${c.devoluciones.length})` : null,
    c.totales.fueraDeCajaRef ? `🏦 Pagado por administración: ${f(c.totales.fueraDeCajaRef)}` : null,
    '',
    ...c.turnos.map((t) => `👤 #${t.numero} ${t.cajero} ${horaCorta(t.abiertoEn)}→${t.cerradoEn ? horaCorta(t.cerradoEn) : 'abierto'}: ${t.diferencia === null ? 'abierto' : !t.declaro ? '⚠️ sin declarar' : dif(t.diferencia, MONEDA_REF)}`),
    '',
    c.cerrados ? `*RESULTADO DEL DÍA: ${c.totales.diferenciaRef === 0 ? '✅ Cuadrado' : c.totales.diferenciaRef > 0 ? `🟢 SOBRÓ ${f(c.totales.diferenciaRef)}` : `🔴 FALTÓ ${f(Math.abs(c.totales.diferenciaRef))}`}*` : 'Sin cierres todavía',
    c.abiertos.length ? `⚠️ Siguen abiertos: ${c.abiertos.join(', ')}` : null,
  ];
  return partes.filter((p) => p !== null).join('\n').replace(/\n{3,}/g, '\n\n');
}
