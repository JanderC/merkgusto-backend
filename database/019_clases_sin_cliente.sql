-- Clases vendidas sin cliente (como un producto): cada persona es una inscripción sin nombre,
-- así ocupa cupo, se cuenta en "personas que van" y le da su parte al profesor.
alter table clase_inscritos alter column socio_id drop not null;
