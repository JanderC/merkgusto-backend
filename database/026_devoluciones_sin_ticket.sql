-- Devoluciones sin ticket (caja ciega): la cajera escanea el producto o busca al cliente;
-- el sistema encuentra solo la venta. Una devolución puede tocar varias ventas.
alter table devoluciones alter column venta_id drop not null;
-- Ítems de planes y clases (no son productos)
alter table devolucion_items alter column producto_id drop not null;
alter table devolucion_items add column if not exists tipo varchar(12) not null default 'producto';
-- Qué se anuló: id de la membresía o de la inscripción a la clase
alter table devolucion_items add column if not exists referencia varchar(60);
