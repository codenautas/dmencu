-- Actualizar: da de alta en tabla_datos y variables (clase interna) la tem y las tablas de cada unidad de análisis
-- (mismo contenido que install/tabla_datos_unidades.sql, para bases ya instaladas). sql2tabla_datos solo agrega lo
-- que falta: se puede correr más de una vez.
-- Correr con el owner de la base; reemplazar los nombres ficticios por los de la instalación.
--set role dmencu_owner;
set search_path = base, comun;

select sql2tabla_datos('base', x.tabla, x.operativo)
  from (select distinct ua.operativo, 'tem' as tabla, 0 as orden from unidad_analisis ua
        union all
        select ua.operativo, ua.unidad_analisis, ua.orden::integer from unidad_analisis ua) x
  where exists (select 1 from information_schema.tables t where t.table_schema = 'base' and t.table_name = x.tabla)
  order by x.operativo, x.orden;
