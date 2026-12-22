/**
 * ANÁLISIS DE INVENTARIO: lo que el supermercado mira y nosotros no teníamos.
 *  • Margen por producto: cuánto le ganas a cada unidad y cuánto te dejó en el periodo.
 *  • Sugerencia de pedido: según lo que se vende por semana, cuánto pedir para cubrir SEMANAS_PEDIDO semanas.
 *  • Capital parado: productos con unidades que no se han vendido en el periodo.
 *  • Costos que subieron: última compra contra la anterior, con precio sugerido para mantener el margen.
 *  • Vencimientos: lotes con fecha de vencimiento que se vencen pronto (o ya se vencieron) y todavía hay unidades.
 *  • Merma (dañado, vencido, regalado, devuelto dañado) separada de los faltantes del conteo.
 */
import { sql } from 'kysely';
import { db } from '../../db/index.js';
import type { Moneda } from '../../db/types.js';
import { convertir, fmt, MONEDA_REF, redondear } from '../../lib/monedas.js';
import { diasEntre, hoy, sumarDias } from '../../lib/util.js';
import { getTasas } from '../tasas/tasas.service.js';
import { precioSugerido, UMBRAL_COSTO } from './inventario.service.js';

export const SEMANAS_PEDIDO = 2;
export const DIAS_VENCE = 30;
const r = (n: number) => redondear(n, MONEDA_REF);
const fechaTxt = (d: string | Date | null) => (d ? (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10)) : null);

/** Lotes que se vencen en los próximos `dias` días (o ya vencidos) de productos que todavía tienen unidades. */
export async function vencimientos(dias = DIAS_VENCE) {
  const h = hoy();
  const rows = await db
    .selectFrom('compraItems as ci')
    .innerJoin('compras as c', 'c.id', 'ci.compraId')
    .innerJoin('productos as p', 'p.id', 'ci.productoId')
    .leftJoin('proveedores as pr', 'pr.id', 'c.proveedorId')
    .select(['ci.id', 'ci.productoId', 'p.nombre as producto', 'p.stock', 'ci.cantidad', 'ci.vence', 'c.fecha as llego', 'c.id as compraId', 'pr.nombre as proveedor'])
    .where('ci.vence', 'is not', null)
    .where('c.estado', '!=', 'anulada')
    .where('p.activo', '=', true)
    .where('p.stock', '>', 0)
    .where(sql<boolean>`ci.vence <= ${sumarDias(h, dias)}::date`)
    // Lotes vencidos hace más de 60 días ya no se muestran (seguro se vendieron o se sacaron)
    .where(sql<boolean>`ci.vence >= ${sumarDias(h, -60)}::date`)
    .orderBy('ci.vence')
    .execute();
  return rows.map((x) => {
    const vence = fechaTxt(x.vence)!;
    const d = diasEntre(h, vence);
    return {
      id: Number(x.id),
      productoId: x.productoId,
      producto: x.producto,
      stock: x.stock,
      lote: x.cantidad,
      llego: fechaTxt(x.llego),
      vence,
      dias: d,
      vencido: d < 0,
      compraId: x.compraId,
      proveedor: x.proveedor,
    };
  });
}

export async function analisisInventario(f: { dias?: number; desde?: string; hasta?: string } = {}) {
  const h = hoy();
  const dias = f.dias ?? 28;
  const inicioVentana = sumarDias(h, -(dias - 1));
  const desde = f.desde ?? `${h.slice(0, 8)}01`;
  const hasta = f.hasta ?? h;
  const t = await getTasas();
  const enFechas = (col: string, a: string, b: string) => sql<boolean>`(${sql.ref(col)} at time zone 'America/Caracas')::date between ${a}::date and ${b}::date`;

  const [productos, vendidas, devueltas, compras, movs, venc] = await Promise.all([
    db
      .selectFrom('productos')
      .select(['id', 'nombre', 'categoria', 'stock', 'stockMinimo', 'costo', 'precio', 'moneda'])
      .where('controlaStock', '=', true)
      .where('activo', '=', true)
      .execute(),
    db
      .selectFrom('ventaItems as i')
      .innerJoin('ventas as v', 'v.id', 'i.ventaId')
      .select(['i.referenciaId as productoId', sql<number>`sum(i.cantidad)::int`.as('n'), sql<string>`max(v.creado_en)`.as('ultima')])
      .where('i.tipo', '=', 'producto')
      .where('v.estado', '=', 'pagada')
      .where(enFechas('v.creado_en', inicioVentana, h))
      .groupBy('i.referenciaId')
      .execute(),
    db
      .selectFrom('devolucionItems as di')
      .innerJoin('devoluciones as d', 'd.id', 'di.devolucionId')
      .select(['di.productoId', sql<number>`sum(di.cantidad)::int`.as('n')])
      .where('di.tipo', '=', 'producto')
      .where(enFechas('d.creado_en', inicioVentana, h))
      .groupBy('di.productoId')
      .execute(),
    // Las dos últimas compras de cada producto (para ver si subió el costo) y su proveedor
    db
      .selectFrom('compraItems as ci')
      .innerJoin('compras as c', 'c.id', 'ci.compraId')
      .leftJoin('proveedores as pr', 'pr.id', 'c.proveedorId')
      .select(['ci.productoId', 'ci.costoConvertido', 'c.fecha', 'pr.nombre as proveedor', sql<number>`row_number() over (partition by ci.producto_id order by ci.id desc)`.as('n')])
      .where('c.estado', '!=', 'anulada')
      .where('ci.costoConvertido', 'is not', null)
      .execute(),
    // Merma y conteos del periodo
    db
      .selectFrom('inventarioMovimientos as k')
      .innerJoin('productos as p', 'p.id', 'k.productoId')
      .leftJoin('usuarios as u', 'u.id', 'k.usuarioId')
      .select(['k.id', 'k.tipo', 'k.cantidad', 'k.referencia', 'k.creadoEn', 'p.id as productoId', 'p.nombre as producto', 'p.costo', 'p.moneda', 'u.nombre as usuario'])
      .where((eb) => eb.or([eb('k.tipo', '=', 'merma'), eb.and([eb('k.tipo', '=', 'ajuste'), eb('k.referencia', 'like', 'Salida:%')]), eb('k.tipo', '=', 'conteo')]))
      .where(enFechas('k.creado_en', desde, hasta))
      .orderBy('k.id', 'desc')
      .execute(),
    vencimientos(),
  ]);

  const ref = (n: number, m: Moneda) => convertir(n, m, MONEDA_REF, t);
  const semanas = dias / 7;
  const lista = productos.map((p) => {
    const costo = Number(p.costo);
    const precio = Number(p.precio);
    const vend = Number(vendidas.find((v) => v.productoId === p.id)?.n ?? 0) - Number(devueltas.find((d) => d.productoId === p.id)?.n ?? 0);
    const porSemana = Math.round((Math.max(vend, 0) / semanas) * 10) / 10;
    const porDia = porSemana / 7;
    const alcanza = porDia > 0 ? Math.floor(Math.max(p.stock, 0) / porDia) : null;
    // Punto de pedido: cuando lo que hay no cubre SEMANAS_PEDIDO semanas o llegó al mínimo.
    // Se pide para cubrir esas semanas y dejar el mínimo de reserva.
    const objetivo = Math.ceil(porSemana * SEMANAS_PEDIDO);
    const stock = Math.max(p.stock, 0);
    const pedir = porSemana > 0 && stock <= Math.max(objetivo, p.stockMinimo) ? Math.max(0, objetivo + p.stockMinimo - stock) : 0;
    const cs = compras.filter((c) => c.productoId === p.id).sort((a, b) => Number(a.n) - Number(b.n));
    const ultimo = cs[0] ? Number(cs[0].costoConvertido) : null;
    const anterior = cs[1] ? Number(cs[1].costoConvertido) : null;
    const subio = ultimo != null && anterior != null && anterior > 0 && ultimo > anterior * (1 + UMBRAL_COSTO / 100);
    const gananciaUnidad = precio - costo;
    const margen = precio > 0 && costo > 0 ? Math.round((gananciaUnidad / precio) * 100) : null;
    const estado = p.stock <= 0 ? 'agotado' : pedir > 0 ? 'pedir' : vend <= 0 ? 'quieto' : 'ok';
    return {
      id: p.id,
      nombre: p.nombre,
      categoria: p.categoria,
      moneda: p.moneda,
      stock: p.stock,
      minimo: p.stockMinimo,
      costo,
      precio,
      costoTexto: fmt(costo, p.moneda),
      precioTexto: fmt(precio, p.moneda),
      gananciaUnidadTexto: fmt(gananciaUnidad, p.moneda),
      margen,
      sinCosto: costo <= 0,
      vendidas: Math.max(vend, 0),
      porSemana,
      alcanzaDias: alcanza,
      pedir,
      proveedor: cs[0]?.proveedor ?? null,
      gananciaRef: r(ref(gananciaUnidad * Math.max(vend, 0), p.moneda)),
      vendidoRef: r(ref(precio * Math.max(vend, 0), p.moneda)),
      valorCostoRef: r(ref(costo * Math.max(p.stock, 0), p.moneda)),
      ultimaVenta: vendidas.find((v) => v.productoId === p.id)?.ultima ?? null,
      costoSubio: subio
        ? {
            antes: anterior!,
            ahora: ultimo!,
            pct: Math.round(((ultimo! - anterior!) / anterior!) * 1000) / 10,
            antesTexto: fmt(anterior!, p.moneda),
            ahoraTexto: fmt(ultimo!, p.moneda),
            sugerido: precioSugerido(ultimo!, anterior!, precio, p.moneda),
            sugeridoTexto: fmt(precioSugerido(ultimo!, anterior!, precio, p.moneda), p.moneda),
            precioBajo: precio < precioSugerido(ultimo!, anterior!, precio, p.moneda),
          }
        : null,
      estado,
    };
  });

  // Merma y faltantes valorados al costo actual
  const fila = (k: (typeof movs)[number]) => ({
    id: Number(k.id),
    fecha: k.creadoEn,
    producto: k.producto,
    productoId: k.productoId,
    cantidad: k.cantidad,
    motivo: (k.referencia ?? '').replace(/^Salida:\s*/, '').replace(/^Merma:\s*/, ''),
    usuario: k.usuario,
    valorRef: r(ref(Math.abs(k.cantidad) * Number(k.costo), k.moneda)),
  });
  const merma = movs.filter((k) => (k.tipo === 'merma' || k.tipo === 'ajuste') && k.cantidad < 0).map(fila);
  const faltantes = movs.filter((k) => k.tipo === 'conteo' && k.cantidad < 0).map(fila);
  const sobrantes = movs.filter((k) => k.tipo === 'conteo' && k.cantidad > 0).map(fila);
  const sumar = (xs: Array<{ valorRef: number; cantidad: number }>) => ({ unidades: xs.reduce((s, x) => s + Math.abs(x.cantidad), 0), ref: r(xs.reduce((s, x) => s + x.valorRef, 0)) });

  const pedido = lista.filter((p) => p.pedir > 0).sort((a, b) => (a.alcanzaDias ?? 999) - (b.alcanzaDias ?? 999));
  const quietos = lista.filter((p) => p.estado === 'quieto').sort((a, b) => b.valorCostoRef - a.valorCostoRef);
  const conVentas = lista.filter((p) => p.vendidas > 0);
  return {
    monedaRef: MONEDA_REF,
    dias,
    desde,
    hasta,
    semanasPedido: SEMANAS_PEDIDO,
    productos: lista.sort((a, b) => b.gananciaRef - a.gananciaRef),
    resumen: {
      productos: lista.length,
      gananciaRef: r(conVentas.reduce((s, p) => s + p.gananciaRef, 0)),
      vendidoRef: r(conVentas.reduce((s, p) => s + p.vendidoRef, 0)),
      margenPromedio: (() => {
        const v = conVentas.reduce((s, p) => s + p.vendidoRef, 0);
        return v > 0 ? Math.round((conVentas.reduce((s, p) => s + p.gananciaRef, 0) / v) * 100) : null;
      })(),
      agotados: lista.filter((p) => p.estado === 'agotado').length,
      porPedir: pedido.length,
      quietos: quietos.length,
      capitalParadoRef: r(quietos.reduce((s, p) => s + p.valorCostoRef, 0)),
      costoSubio: lista.filter((p) => p.costoSubio).length,
      precioBajo: lista.filter((p) => p.costoSubio?.precioBajo).length,
      sinCosto: lista.filter((p) => p.sinCosto).length,
      vencen: venc.filter((v) => !v.vencido).length,
      vencidos: venc.filter((v) => v.vencido).length,
    },
    pedido,
    quietos: quietos.slice(0, 15),
    vencimientos: venc,
    merma: { ...sumar(merma), lista: merma.slice(0, 50) },
    faltantes: { ...sumar(faltantes), lista: faltantes.slice(0, 50) },
    sobrantes: { ...sumar(sobrantes), lista: sobrantes.slice(0, 50) },
  };
}

/** Avisos fijos de la campanita: lotes vencidos o que se vencen en 15 días. */
export async function alertasInventario() {
  return (await vencimientos(15)).map((v) => ({
    ...v,
    texto: v.vencido ? `Vencido: ${v.producto}` : v.dias === 0 ? `Vence hoy: ${v.producto}` : `Vence en ${v.dias} día(s): ${v.producto}`,
  }));
}
