-- La clase pagada abre la puerta desde caja (sin rostro). Se puede apagar por clase.
alter table clases add column abre_puerta boolean not null default true;
