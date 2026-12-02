-- Da de alta en tabla_datos y variables (clase interna) la tem y las tablas de cada unidad de análisis de cada operativo
-- que tiene unidades de análisis,
-- para que varcal, consistencias y tabulados encuentren las variables. sql2tabla_datos solo agrega lo que falta.
-- Va en post-adapt: las tablas ya existen y unidad_analisis ya está cargada (los .tab de table-data-dir se cargan antes).
-- Orden: tem, después las unidades de la principal hacia sus hijas (unidad_analisis.orden). Salta las que no tienen tabla.
-- Para bases existentes: operaciones/2026-12-02-actualizar_tabla_datos_unidades.sql
select sql2tabla_datos('base', x.tabla, x.operativo)
  from (select distinct ua.operativo, 'tem' as tabla, 0 as orden from unidad_analisis ua
        union all
        select ua.operativo, ua.unidad_analisis, ua.orden::integer from unidad_analisis ua) x
  where exists (select 1 from information_schema.tables t where t.table_schema = 'base' and t.table_name = x.tabla)
  order by x.operativo, x.orden;
