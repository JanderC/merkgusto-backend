-- Personalizados: el dinero es del entrenador (no es ingreso ni gasto del gimnasio) y precio especial por cliente.

-- Precio acordado con un cliente (ej. la tarifa es 25.000 la semana, a este cliente se le deja en 20.000).
-- Se usa solo en cada renovación de ese cliente con ese entrenador.
create table personalizado_precios (
  socio_id        uuid          not null references socios(id) on delete cascade,
  entrenador_id   uuid          not null references entrenadores(id) on delete cascade,
  periodo         varchar(10)   not null check (periodo in ('meses', 'semanas')),
  precio          numeric(12, 2) not null check (precio > 0),
  actualizado_por uuid references usuarios(id),
  actualizado_en  timestamptz   not null default now(),
  primary key (socio_id, entrenador_id, periodo)
);

-- Al pagarle al entrenador, la entrega de sus personalizados es un movimiento aparte del sueldo
-- (categoría "Entrega de personalizados"): no cuenta como gasto del gimnasio.
alter table entrenador_pagos add column movimiento_pz_id bigint references caja_movimientos(id);
