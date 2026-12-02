-- Clases con precio: una parte es del profesor que la da (por defecto la mitad) y el resto del gimnasio.
-- La parte del profesor no es ingreso del gimnasio: se le entrega en Entrenadores › Pagos ("Entrega de clases").
alter table clases add column pct_entrenador numeric(5, 2) not null default 50 check (pct_entrenador between 0 and 100);

-- Lo que le toca al profesor por cada clase cobrada (se fija al cobrar) y si ya se le pagó
alter table clase_inscritos add column entrenador_id uuid references entrenadores(id);
alter table clase_inscritos add column monto_entrenador numeric(14, 2);
alter table clase_inscritos add column moneda varchar(3);
alter table clase_inscritos add column entrenador_pago_id integer references entrenador_pagos(id) on delete set null;
create index clase_inscritos_liquidar_idx on clase_inscritos (entrenador_id) where entrenador_pago_id is null and monto_entrenador > 0;

alter table entrenador_pagos add column clases_monto numeric(18, 2) not null default 0;
alter table entrenador_pagos add column movimiento_clases_id bigint references caja_movimientos(id);
