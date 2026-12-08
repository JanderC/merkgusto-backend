-- Pagos a entrenadores hechos desde la caja (salen del cierre de la cajera)
-- y se descuentan de lo que el entrenador tiene acumulado al liquidarle.
create table entrenador_adelantos (
  id serial primary key,
  entrenador_id uuid not null references entrenadores (id),
  movimiento_id integer not null unique references caja_movimientos (id),
  monto numeric(18, 2) not null check (monto > 0), -- en la moneda de pago del entrenador
  moneda varchar(3) not null,
  entrenador_pago_id integer references entrenador_pagos (id),
  creado_en timestamptz not null default now()
);
create index ent_adelantos_pend_idx on entrenador_adelantos (entrenador_id) where entrenador_pago_id is null;
alter table entrenador_pagos add column adelantos numeric(18, 2) not null default 0;
