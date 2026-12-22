-- Devoluciones sin código de supervisor: queda registrado quién la hizo y le llega un aviso a administración.
-- Cada producto devuelto vuelve al estante o queda como merma (dañado / vencido).
alter table devoluciones alter column autorizado_por drop not null;
-- Administración puede devolver sin caja abierta (el dinero sale de administración)
alter table devoluciones alter column turno_id drop not null;

alter table devolucion_items add column if not exists reingresa boolean;
update devolucion_items di set reingresa = d.reingresa_stock from devoluciones d where d.id = di.devolucion_id and di.reingresa is null;
update devolucion_items set reingresa = true where reingresa is null;
alter table devolucion_items alter column reingresa set default true;
alter table devolucion_items alter column reingresa set not null;

-- Merma: lo dañado, vencido o regalado (separado de los faltantes del conteo)
alter table inventario_movimientos drop constraint if exists inventario_movimientos_tipo_check;
alter table inventario_movimientos add constraint inventario_movimientos_tipo_check
  check (tipo in ('venta', 'anulacion', 'devolucion', 'compra', 'compra_anulada', 'ajuste', 'conteo', 'merma'));

-- Fecha de vencimiento de cada lote que llega (proteínas, bebidas…): aviso antes de que se venza
alter table compra_items add column if not exists vence date;
create index if not exists compra_items_vence_idx on compra_items (vence) where vence is not null;
