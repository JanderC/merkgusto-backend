-- Varios precios de personalizado por entrenador (ej. Mensual 100.000, Mensual estudiante 80.000,
-- Semanal 25.000, Semanal 20.000). En caja se elige uno; la recepción solo puede usar estos.
-- [{ "periodo": "meses" | "semanas", "precio": 80000, "nombre": "Estudiante" }]
alter table entrenadores add column personalizado_tarifas jsonb not null default '[]';
