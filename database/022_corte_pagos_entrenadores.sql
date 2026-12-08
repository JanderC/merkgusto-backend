-- Lo cobrado de personalizados y clases antes del 07/12/2026 ya se les pagó a los entrenadores por fuera:
-- lo que se les debe se acumula desde esa fecha (las ventas y los cierres no cambian).
insert into configuracion (clave, valor)
values ('entrenadores', '{"pagosDesde": "2026-12-07"}'::jsonb)
on conflict (clave) do update set valor = configuracion.valor || excluded.valor;
