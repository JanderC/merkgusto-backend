-- LO QUE DEBEMOS: fecha de vencimiento en las facturas de proveedor a crédito y
-- cuentas por pagar que no son mercancía (alquiler, luz, internet, servicios…), con sus abonos.

alter table compras add column if not exists vence date;

create table if not exists cuentas_pagar (
  id               integer generated always as identity primary key,
  acreedor         varchar(100) not null,                 -- a quién se le debe
  proveedor_id     integer references proveedores(id),
  concepto         varchar(200) not null,
  categoria        varchar(40) not null default 'Servicios',  -- categoría del gasto cuando se paga
  moneda           varchar(3) not null check (moneda in ('USD', 'VES', 'COP')),
  monto            numeric(18,2) not null check (monto > 0),
  saldo            numeric(18,2) not null check (saldo >= 0),
  fecha            date not null default current_date,
  vence            date,
  estado           varchar(10) not null default 'pendiente' check (estado in ('pendiente', 'pagada', 'anulada')),
  nota             varchar(300),
  registrado_por   uuid not null references usuarios(id),
  creado_en        timestamptz not null default now(),
  anulada_por      uuid references usuarios(id),
  anulada_en       timestamptz,
  motivo_anulacion varchar(200)
);
create index if not exists cuentas_pagar_estado_idx on cuentas_pagar (estado, vence);

create table if not exists cuenta_pagar_pagos (
  id             integer generated always as identity primary key,
  cuenta_id      integer not null references cuentas_pagar(id),
  movimiento_id  bigint references caja_movimientos(id),
  metodo         varchar(20) not null references metodos_pago(codigo),
  moneda         varchar(3) not null,
  monto          numeric(18,2) not null check (monto > 0),
  registrado_por uuid not null references usuarios(id),
  creado_en      timestamptz not null default now()
);
create index if not exists cuenta_pagar_pagos_cuenta_idx on cuenta_pagar_pagos (cuenta_id);
