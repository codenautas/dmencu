-- Actualizar: agrega a consistencias los campos que vienen de la migración de sieh1 (encu.consistencias):
--   enlace_var  (con_ultima_variable)
--   gravedad    (con_gravedad): Error o Advertencia
--   origen      (con_origen: operativo en el que se creó la consistencia)
-- Se puede correr más de una vez.
-- Correr con el owner de la base; reemplazar los nombres ficticios por los de la instalación.
--set role dmencu_owner;
set search_path = base;

alter table consistencias add column if not exists enlace_var text;
alter table consistencias add column if not exists gravedad text;
alter table consistencias add column if not exists origen text;

-- gravedad: solo Error o Advertencia (o sin valor)
alter table consistencias drop constraint if exists "gravedad en (Error, Advertencia)";
alter table consistencias add constraint "gravedad en (Error, Advertencia)"
  check (gravedad in ('Error', 'Advertencia'));

-- campos de texto: no admiten cadena vacía (como en el dump de backend-plus)
alter table consistencias drop constraint if exists "enlace_var<>''";
alter table consistencias add constraint "enlace_var<>''" check ("enlace_var"<>'');
alter table consistencias drop constraint if exists "gravedad<>''";
alter table consistencias add constraint "gravedad<>''" check ("gravedad"<>'');
alter table consistencias drop constraint if exists "origen<>''";
alter table consistencias add constraint "origen<>''" check ("origen"<>'');

--grant select, insert, update, delete on consistencias to dmencu_admin;
