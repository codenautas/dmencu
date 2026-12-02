-- Funciones de SIEH 1 que usan las variables calculadas migradas de SIEH 1 (ETOI, EAH). blanco, informado, nsnc y es_par
-- ya están en esquema_comun.sql. Tipos bigint porque las columnas numéricas de dmencu son bigint.
-- Va en prepare, después de esquema_comun.sql, que crea el esquema comun. Las aplicaciones tienen que agregarlas a
-- pgWhiteList para que varcal las acepte: app-dmencu.ts ya lo hace.
-- Para bases existentes: operaciones/2026-12-02-actualizar_funciones_sieh1.sql

create or replace function comun.negado(pboolonull boolean) returns boolean
  language sql immutable as $$ select pboolonull is not true $$;

-- 1 si el valor está en el rango, 0 si no (sirve para contar)
create or replace function comun.enrango(p_valor bigint, p_minimo bigint, p_maximo bigint) returns integer
  language sql immutable as $$ select case when (p_valor >= p_minimo and p_valor <= p_maximo) then 1 else 0 end $$;

-- el valor si está en el rango, 0 si no (sirve para sumar)
create or replace function comun.rango(p_valor bigint, p_minimo bigint, p_maximo bigint) returns bigint
  language sql immutable as $$ select case when (p_valor >= p_minimo and p_valor <= p_maximo) then p_valor else 0 end $$;

create or replace function comun.nulo_a_neutro(bigint) returns bigint
  language sql immutable as $$ select coalesce($1, 0) $$;
create or replace function comun.nulo_a_neutro(numeric) returns numeric
  language sql immutable as $$ select coalesce($1, 0) $$;
create or replace function comun.nulo_a_neutro(text) returns text
  language sql immutable as $$ select coalesce($1, '') $$;

-- Número de una columna de texto con código numérico (por ejemplo tem.nrocomuna, que es text en dmencu y era numérica
-- en SIEH 1). Vacío, null o no entero -> null (como en SIEH 1: el vacío no se toma como 0).
create or replace function comun.texto_a_numero(p_texto text) returns bigint
  language sql immutable as $$
    select case when trim(p_texto) ~ '^-?[0-9]+$' then trim(p_texto)::bigint end
  $$;
