-- Personalizados sin fecha: el cliente queda "pagado" hasta que su entrenador cobra.
-- Su dinero se aparta (sobre del entrenador) y no entra al cuadre de la caja.
-- Solo para los turnos que se abran desde ahora: los cierres anteriores quedan como estaban.
alter table turnos add column if not exists pz_aparte boolean not null default false;
alter table turnos alter column pz_aparte set default true;
