"use strict";

import { ProcedureDef, TableDefinition, Client, TableDefinitions, AppBackend } from "./types-dmencu";
import { ProcedureContext, CoreFunctionParameters, ForeignKey } from "meta-enc";
import likeAr = require("like-ar");
export * from "./types-dmencu";
import { IdUnidadAnalisis, UnidadAnalisis, EstadoAccion, IdEnc, IdTarea, RespuestasRaiz, IdOperativo, IdCarga, ModoDM, Rea, NoRea, NoReaSup, ReaSup, ResultadoResumen } from "../unlogged/tipos";

import { OperativoGenerator } from "procesamiento";

import { json, jsono, ResultRows } from "pg-promise-strict";

import { changing, date, coalesce } from 'best-globals';
import { promises as fs } from "fs";

import * as ExpresionParser from 'expre-parser';
import { tareas } from "./table-tareas";
import { prependListener } from "process";
import { getDiasAPasarQuery } from "./table-tareas_tem";
import { sqlDesverificables } from "./table-desverificables";
import { error } from "console";
import { Context } from "vm";
import { expected, unexpected } from "cast-error";
import { getModoByPolicy, quienConsultaAyuda, quienConsultaTablero } from "./app-dmencu";
import { menuConAyuda, temasVisibles } from "./ayuda";
import type { AyudaParaUsuario } from "../unlogged/tipos";
import { armarSecciones, ClienteEscribible, ClienteTablero, texto } from "./tablero";
import type { ContenidoTablero, TableroParaUsuario } from "../unlogged/tipos-tablero";
import { getSettersAndParametersForReaNoReaResumenEstado, ParametroSql } from "./setters-rea-no-rea";

var Path = require('path');
var sqlTools = require('sql-tools');

var discrepances = require('discrepances');

const formPrincipal = 'F:F1';

const ESTADO_POSTERIOR_CARGA = 'C';
const ESTADO_POSTERIOR_DESCARGA = 'D';
const OPERACION_PREPARAR_CARGA = 'cargar';
const OPERACION_PREPARAR_DESCARGA = 'descargar';
const DEFAULT_DOMINIO = 3;

export type generarIdEncFun = (area: number, index: number) => IdEnc

var generarIdEncFun: generarIdEncFun;
var maxAEncPorArea = 999

export const setGenerarIdEncFun = (fun: generarIdEncFun) =>
    generarIdEncFun = fun;

export const setMaxEncPorArea = (max: number) =>
    maxAEncPorArea = max;

setGenerarIdEncFun((area: number, numEnc: number) => area.toString() + numEnc.toString().padStart(maxAEncPorArea.toString().length, '0') as unknown as IdEnc);

setMaxEncPorArea(999);

async function generarNuevoIdEnc(context: ProcedureContext, operativo: IdOperativo, area: number, maxAEncPorArea: number) {
    const siguienteNumeroEncuesta = (await context.client.query(`
        SELECT obtener_siguiente_contador_area($1,$2,$3) AS next_counter;
    `, [operativo, area, maxAEncPorArea]).fetchUniqueValue()).value;
    return generarIdEncFun(area, siguienteNumeroEncuesta);
}

export const getOperativoActual = async (context: ProcedureContext) => {
    var be = context.be;
    var operativo = (await context.client.query(
        `select operativo
            from parametros
            where unico_registro`
        , []
    ).fetchUniqueValue()).value
    if (operativo) {
        return operativo
    } else {
        throw Error('no se configuró un operativo en la tabla parámetros');
    }
};

async function getDefaultTarea(context: ProcedureContext, operativo: IdOperativo) {
    return (await context.client.query(`
        select * 
            from tareas 
            where es_inicial and operativo = $1
    `, [operativo]).fetchUniqueRow()).row;
}

async function getOperativoPermiteGenerarMuestra(client: Client, operativo: IdOperativo): Promise<boolean> {
    return (await client.query(`
        select permite_generar_muestra 
            from operativos 
            where operativo = $1
    `, [operativo]).fetchUniqueValue()).value;
}

async function persistirEncuestaAutogeneradaEnDM(context: ProcedureContext, OPERATIVO: IdOperativo, area: number, encAutogeneradoDm: string, token: string, respuestasRaiz: RespuestasRaiz, recepcionista: string, asignado: string, modo_dm: ModoDM, cambia_modo_dm: boolean): Promise<IdEnc> {
    let idEnc = null;
    var permite_generar_muestra = await getOperativoPermiteGenerarMuestra(context.client, OPERATIVO);
    if (permite_generar_muestra) {
        const autogeneradoField = modo_dm == 'produc' ? 'enc_autogenerado_dm' : 'enc_autogenerado_dm_capa';
        const resultUpdate = await context.client.query(`
            UPDATE tem 
                set (json_backup, json_encuesta, fecha_backup) = 
                    ($4, $5, current_timestamp)
                where (operativo = $1 and ${context.be.db.quoteIdent(autogeneradoField)} = $2 and token_autogenerado_dm = $3)
                returning *
        `, [OPERATIVO, encAutogeneradoDm, token, respuestasRaiz, respuestasRaiz]).fetchOneRowIfExists();
        // hago insert porque no existe en tem
        const defaultTarea = await getDefaultTarea(context, OPERATIVO);
        if (resultUpdate.rowCount == 0) {
            idEnc = await generarNuevoIdEnc(context, OPERATIVO, area, maxAEncPorArea)
            await context.client.query(`
                INSERT into tem (
                    operativo,
                    enc,
                    area,
                    dominio,
                    habilitada,
                    ${context.be.db.quoteIdent(autogeneradoField)},
                    token_autogenerado_dm,
                    tarea_actual,
                    json_backup,
                    json_encuesta, 
                    fecha_backup
                ) 
                    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, current_timestamp)
                    returning *
            `, [
                OPERATIVO,
                idEnc,
                area,
                DEFAULT_DOMINIO,
                true,
                encAutogeneradoDm,
                token,
                defaultTarea.tarea,
                respuestasRaiz,
                respuestasRaiz,
            ]).fetchUniqueRow();
        } else {
            idEnc = resultUpdate.row.enc
        }
        await generarTareasTemFaltantes(context, OPERATIVO);
        await context.client.query(`
            update tareas_tem
                set recepcionista = $4, asignado = $5
                where operativo= $1 and enc = $2 and tarea = $3
            returning *
        `, [OPERATIVO, idEnc, defaultTarea.tarea, recepcionista, asignado]).fetchUniqueRow();
        await context.client.query(`
            update tareas_tem
                set cargado_dm = $4, estado = $5, operacion = $6
                where operativo= $1 and enc = $2 and tarea = $3
            returning *
        `, [OPERATIVO, idEnc, defaultTarea.tarea, token, ESTADO_POSTERIOR_CARGA, cambia_modo_dm ? null : OPERACION_PREPARAR_CARGA]
        ).fetchUniqueRow();
    }
    return idEnc
}

// las definiciones de tabla de las apps leen context.user (por ejemplo user.rol para decidir si es editable);
// los procedimientos unlogged (como dm_forpkraiz_descargar) pueden llegar con la sesión vencida y sin usuario.
// La estructura (claves y tablas hijas) no depende de la persona, por eso se pide con el contexto que backend-plus
// usa para el dump y el menú, y no con el de la sesión.
function contextParaEstructura(be: AppBackend) {
    return be.getContextForDump();
}

/*definición de estructura completa, cuando exista ing-enc hay que ponerlo ahí*/
type EstructuraTabla = { tableName: string, pkFields: { fieldName: string }[], childTables: EstructuraTabla[] };
function createStructure(context: ProcedureContext, tableName: string) {
    var be = context.be;
    var contextEstructura = contextParaEstructura(be);
    var mainTableDef: TableDefinition = be.tableStructures[tableName](contextEstructura);
    var getPkFromTableDef = function getPkFromTableDef(tableDef: TableDefinition) {
        return tableDef.primaryKey.map(function (pk) {
            return { fieldName: pk };
        })
    };
    var getFkFromTableDef = function getFkFromTableDef(tableDef: TableDefinition, parentTableName: string) {
        let parentFk = (<ForeignKey[]>tableDef.foreignKeys).find(fk => fk.references == parentTableName);
        return parentFk ? parentFk.fields : [];
    }
    var struct: EstructuraTabla = {
        tableName: mainTableDef.name,
        pkFields: getPkFromTableDef(mainTableDef),
        childTables: []
    };
    if (mainTableDef.detailTables && mainTableDef.detailTables.length) {
        mainTableDef.detailTables.forEach(function (detailTable) {
            if (detailTable.table) {
                struct.childTables.push(
                    changing(
                        createStructure(context, detailTable.table),
                        { fkFields: getFkFromTableDef(be.tableStructures[detailTable.table](contextEstructura), tableName) }
                    )
                );
            }
        })
    }
    return struct;
}
/* fin definicion estructura completa */

type AnyObject = { [k: string]: any }


export type ConsultaSql = { sql: string, params: ParametroSql[] };

// graba en la TEM la encuesta y el resultado calculado (resumen, rea y no rea; o sus versiones _sup si la tarea es supe)
export function consultaUpdateTem<R extends ResultadoResumen>(operativo: IdOperativo, idEnc: string, respuestasUAPrincipal: R, tarea: IdTarea): ConsultaSql {
    var { params, setters } = getSettersAndParametersForReaNoReaResumenEstado({
        tarea,
        respuestasUAPrincipal,
        setters: [`json_encuesta = $3`, `fecha_modif_encuesta = current_timestamp`],
        params: [operativo, idEnc, respuestasUAPrincipal],
        destino: 'tem'
    })
    return {
        sql: `update tem
            set ${setters.join(',')}
            where operativo= $1 and enc = $2
            returning 'ok'`,
        params
    };
}

// cuando el dispositivo devuelve la encuesta: pasa la tarea a descargada y guarda el resultado calculado en el dispositivo (dm_*);
// sólo si la encuesta sigue cargada con el token del dispositivo
export function consultaUpdateTareasTemPorDescarga<R extends ResultadoResumen>(opts: {
    operativo: IdOperativo, idEnc: string, tarea: IdTarea, token: string,
    respuestasUAPrincipal: R, pasaADescargar: boolean
}): ConsultaSql {
    var { params, setters } = getSettersAndParametersForReaNoReaResumenEstado({
        tarea: opts.tarea,
        respuestasUAPrincipal: opts.respuestasUAPrincipal,
        setters: [
            `estado = '${ESTADO_POSTERIOR_DESCARGA}'`,
            `cargado_dm=null`
        ],
        params: [opts.operativo, opts.idEnc, opts.tarea, opts.token],
        destino: 'tareas_tem'
    })
    if (opts.pasaADescargar) {
        setters.push(`operacion = '${OPERACION_PREPARAR_DESCARGA}'`);
    }
    return {
        sql: `update tareas_tem
                set ${setters.join(',')}
                where operativo= $1 and enc = $2 and tarea = $3 and cargado_dm = $4
                returning 'ok'`,
        params
    };
}

// lo que guardarEncuestaEnTem usa del cliente de base (el Client de pg-promise-strict lo cumple)
export type ClienteParaTem = {
    query(sql: string, params: ParametroSql[]): { fetchUniqueRow(): Promise<{ rowCount: number | null }> }
}

export var guardarEncuestaEnTem = async <R extends ResultadoResumen>(context: { client: ClienteParaTem }, operativo: IdOperativo, idEnc: string, respuestasUAPrincipal: R, tarea: IdTarea) => {
    var { sql, params } = consultaUpdateTem(operativo, idEnc, respuestasUAPrincipal, tarea);
    return await context.client.query(sql, params).fetchUniqueRow();
}

async function registrarPaseTabla(
    context: ProcedureContext,
    operativo: IdOperativo,
    idEnc: string | number,
    respuestasUAPrincipal: any,
    origen: string = 'dm_forpkraiz_descargar'
) {
    var be = context.be;
    var procedureGuardar = be.procedure.caso_guardar;
    let resultado = `id enc ${idEnc}: `;
    let param_guardar = { operativo: operativo, id_caso: idEnc, datos_caso: respuestasUAPrincipal };
    let savepointName = `sp_guardar_${idEnc}`.replace(/[^a-zA-Z0-9_]/g, '_');

    try {
        await context.client.query(`SAVEPOINT ${savepointName}`).execute();
        resultado += await procedureGuardar.coreFunction(context, param_guardar);
        await context.client.query(`RELEASE SAVEPOINT ${savepointName}`).execute();
    } catch (err) {
        await context.client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`).execute();
        var error = expected(err);
        let errMessage = resultado + origen + ". " + error.message;
        resultado = errMessage;
        console.error(errMessage, error);
    }

    await context.client.query(
        `update tem
            set pase_tabla = $3
            where operativo = $1 and enc = $2
            returning 'ok'`,
        [operativo, idEnc, resultado]
    ).fetchUniqueRow();
    return resultado;
}

var simularGuardadoDeEncuestaDesdeAppEscritorio = async (context: ProcedureContext, operativo: IdOperativo, enc: IdEnc, tarea: IdTarea, json_encuesta: any) => {
    var be = context.be;
    const UA_PRINCIPAL = (await getUAPrincipal(context.client, operativo)).unidad_analisis;
    return await be.procedure.dm_forpkraiz_descargar.coreFunction(
        context,
        {
            operativo: operativo,
            persistentes: {
                respuestas: {
                    [UA_PRINCIPAL]: {
                        [enc]: json_encuesta
                    }
                },
                informacionHdr: {
                    [enc]: {
                        tarea: {
                            tarea
                        }
                    }
                }
            }
        }
    )
}

// lo que recepcionistaDeAutogenerada usa del cliente de base (el Client de pg-promise-strict lo cumple)
export type ClienteParaRecepcionista = {
    query(sql: string, params: ParametroSql[]): { fetchUniqueValue(): Promise<{ value: string | null }> }
}

// El recepcionista sólo hace falta para dar de alta las encuestas generadas en el dispositivo (id negativo):
// las demás ya lo tienen en tareas_tem (no se pueden asignar sin él) y la descarga no lo modifica.
// Devuelve null si la encuesta no fue generada en el dispositivo.
export async function recepcionistaDeAutogenerada(context: { client: ClienteParaRecepcionista }, opts: {
    operativo: IdOperativo, idEnc: string, tarea: IdTarea, carga: { carga: number, recepcionista?: string | null }
}): Promise<string | null> {
    if (Number(opts.idEnc) >= 0) {
        return null;
    }
    const cargaTareasAreas = (await context.client.query(
        `select recepcionista
            from tareas_areas
            where operativo= $1 and tarea = $2 and area = $3 --pk verificada
        `,
        [opts.operativo, opts.tarea, opts.carga.carga]
    ).fetchUniqueValue()).value;
    const recepcionista = opts.carga.recepcionista || cargaTareasAreas;
    if (!recepcionista) {
        throw Error(`no se definió un recepcionista para el operativo ${opts.operativo}, tarea ${opts.tarea}, área ${opts.carga.carga}, por favor comuniquesé con GABINETE para que carguen un recepcionista`)
    }
    return recepcionista;
}

// cada elemento de "cargas" que arma getHdrQuery (fecha llega como texto iso desde el json)
type CargaHdrDb = {
    carga: number // area
    observaciones: string | null
    fecha: string | null
    recepcionista: string | null
    puede_autogenerar: boolean
}

function cargasHdrConFechaDmy(cargas: CargaHdrDb[]) {
    return cargas.map(carga => ({ ...carga, fecha: carga.fecha ? date.iso(carga.fecha).toDmy() : null }));
}

var getHdrQuery = function getHdrQuery(quotedCondViv: string, context: ProcedureContext, unidadAnalisisPrincipal: IdUnidadAnalisis, permiteGenerarMuestra: boolean, idper:string) {
    return `
    with ${context.be.db.quoteIdent(unidadAnalisisPrincipal)} as 
        (select t.operativo, t.enc, t.json_encuesta as respuestas, t.resumen_estado as "resumenEstado", 
            jsonb_build_object(
                'dominio'       , dominio       ,
                'nomcalle'      , nomcalle      ,
                'sector'        , sector        ,
                'edificio'      , edificio      ,
                'entrada'       , entrada       ,
                'nrocatastral'  , nrocatastral  ,
                'piso'          , piso          ,
                'departamento'  , departamento  ,
                'habitacion'    , habitacion    ,
                'casa'          , casa          ,
                'prioridad'     , reserva+1     ,
                'observaciones' , tt.carga_observaciones ,
                'cita'          , cita ,
                'carga'         , t.area        ,
                'semana'        , t.semana
            ) as tem, t.area,
            --TODO: GENERALIZAR
            jsonb_build_object(
                'tarea', tt.tarea,
                'fecha_asignacion', fecha_asignacion,
                'asignado', asignado,
                'main_form', main_form
            ) as tarea,
            min(fecha_asignacion) as fecha_asignacion
            from tem t left join tareas_tem tt on (t.operativo = tt.operativo and t.enc = tt.enc and t.tarea_actual = tt.tarea)
                       left join tareas ta on t.tarea_actual = ta.tarea
            where t.habilitada and ${quotedCondViv}
            group by t.operativo, t.enc, t.json_encuesta, t.resumen_estado, dominio, nomcalle,sector,edificio, entrada, nrocatastral, piso,departamento,habitacion,casa,reserva,tt.carga_observaciones, cita, t.area, tt.tarea, fecha_asignacion, asignado, main_form, t.semana
        )
        select jsonb_build_object(
                ${context.be.db.quoteLiteral(unidadAnalisisPrincipal)}, ${jsono(
        `select enc, respuestas, jsonb_build_object('resumenEstado',"resumenEstado") as otras from ${context.be.db.quoteIdent(unidadAnalisisPrincipal)}`,
        'enc',
        `otras || coalesce(respuestas,'{}'::jsonb)`
    )}
            ) as respuestas,
            ${json(`
                -- una sola fila por área (el dispositivo las indexa por área); el recepcionista es el de la tarea inicial, que es la de las encuestas autogeneradas
                select carga, max(observaciones) as observaciones, min(fecha_asignacion) as fecha,
                    coalesce(max(recepcionista) filter (where es_inicial), max(recepcionista)) as recepcionista,
                    bool_or(puede_autogenerar) as puede_autogenerar
                    from (
                        select a.area as carga, observaciones_hdr as observaciones, fecha_asignacion, ta.recepcionista, t.es_inicial,
                        ${permiteGenerarMuestra ? `case
                                when ta.asignado = ${context.be.db.quoteLiteral(idper)}
                                then true
                                else false
                            end`: `false`} as puede_autogenerar
                            from ${context.be.db.quoteIdent(unidadAnalisisPrincipal)} aux inner join areas a using (operativo, area)
                                inner join tareas_areas ta on (a.operativo = ta.operativo and a.area = ta.area and aux.tarea->>'tarea' = ta.tarea)
                                inner join tareas t on (ta.operativo = t.operativo and ta.tarea = t.tarea)
                        ${permiteGenerarMuestra ? `
                            union all -- este union permite visualizar areas asignadas sin encuestas generadas
                            select area as carga, null as observaciones, null as fecha_asignacion, recepcionista, true as es_inicial, true as puede_autogenerar
                                from tareas_areas where operativo = $1 and asignado = ${context.be.db.quoteLiteral(idper)} and tarea = 'encu'` : ''}
                    ) cargas_por_tarea
                    group by carga
                `, 'fecha')} as cargas,
            ${jsono(
        `select enc, jsonb_build_object('tem', tem, 'tarea', tarea) as otras from ${context.be.db.quoteIdent(unidadAnalisisPrincipal)}`,
        'enc',
        `otras ||'{}'::jsonb`
    )}
            as "informacionHdr"
`
}

export var setHdrQuery = (myFun: (quotedCondViv: string, context: ProcedureContext, unidadAnalisisPrincipal: IdUnidadAnalisis, permiteGenerarMuestra: boolean, idper: string) => string) => getHdrQuery = myFun

const getUAPrincipal = async (client: Client, operativo: IdOperativo) =>
    (await client.query(
        `select *
            from unidad_analisis
            where operativo= $1 and principal
        `
        ,
        [operativo]
    ).fetchUniqueRow()).row

var funcionesConocidas: { [k in string]: boolean } = {}

var compiler = new ExpresionParser.Compiler({
    language: 'js',
    varWrapper: (var_name: string) => `helpers.null2zero(valores.${var_name})`,
    funWrapper: (functionName: string) => {
        if (!funcionesConocidas[functionName]) {
            console.log(functionName)
            funcionesConocidas[functionName] = true;
        }
        return `helpers.funs.${functionName}`
    }
})

type CasilleroDeAca = {
    childs: CasilleroDeAca[],
    data: {
        expresion_habilitar: string
        expresion_habilitar_js: string
        especial: any
        expresion_autoingresar_js: string
    }
}

function compilarExpresion(expresion: string) {
    return compiler.toCode(ExpresionParser.parse(
        expresion
            .replace(/\bis distinct from\b/gi, ' <> ')
            .replace(/!!/gi, ' ')
    )).replace(/helpers\.funs\.blanco\(helpers.null2zero\(/g, 'helpers.funs.blanco((')
        .replace(/helpers\.funs\.informado\(helpers.null2zero\(/g, 'helpers.funs.informado((');
}

// rea/no rea (y sus versiones _sup) del operativo, tomadas de las caches, para la estructura que se manda al dispositivo.
// Las condiciones de rea se compilan a js (condicion_js) para evaluarlas en el dispositivo.
export function reasNoReasDelOperativo(tableContent: AppBackend['caches']['tableContent'], operativo: IdOperativo) {
    var noReasCache: NoRea[] = tableContent.no_rea || [];
    var noReasSupCache: NoReaSup[] = tableContent.no_rea_sup || [];
    var reasCache: Omit<Rea, 'condicion_js'>[] = tableContent.rea || [];
    var reasSupCache: Omit<ReaSup, 'condicion_js'>[] = tableContent.rea_sup || [];
    return {
        noReas: noReasCache.filter(noRea => noRea.operativo == operativo),
        noReasSup: noReasSupCache.filter(noReaSup => noReaSup.operativo == operativo),
        reas: reasCache.filter(rea => rea.operativo == operativo)
            .map((rea): Rea => ({ ...rea, condicion_js: compilarExpresion(rea.condicion) })),
        reasSup: reasSupCache.filter(reaSup => reaSup.operativo == operativo)
            .map((reaSup): ReaSup => ({ ...reaSup, condicion_js: compilarExpresion(reaSup.condicion) })),
    };
}

function compilarExpresiones(casillero: CasilleroDeAca) {
    if (!casillero) { return }
    if (casillero.data.expresion_habilitar) {
        casillero.data.expresion_habilitar_js = compilarExpresion(casillero.data.expresion_habilitar);
    }
    if (casillero.data.especial?.autoing) {
        var partes = casillero.data.especial?.autoing.split('=>');
        if (partes.length > 1) {
            var precondicion = partes[0];
            var valor = partes.slice(1).join('=>');
            casillero.data.expresion_autoingresar_js = `(${compilarExpresion(precondicion)})?(${compilarExpresion(valor)}):null`;
        } else {
            casillero.data.expresion_autoingresar_js = compilarExpresion(partes[0]);
        }
    }
    for (var casilleroInterno of casillero.childs) compilarExpresiones(casilleroInterno);
}

const generarEncuestaTem = async (context: ProcedureContext, operativo: IdOperativo, idEnc: IdEnc, area: number, dominio: number, tarea_actual: IdTarea) => {
    await context.client.query(`
        INSERT into tem (operativo, enc, area, dominio, habilitada, tarea_actual) values ($1, $2, $3, $4, $5, $6)`,
        [operativo, idEnc, area, dominio, true, tarea_actual]).execute();
}

const generarTareasTemFaltantes = async (context: ProcedureContext, operativo: IdOperativo) => {
    await context.client.query(`
        insert into tareas_tem (operativo, enc, tarea)
            select ta.operativo, ta.enc, ta.tarea
            from (select ta.*, t.enc,t.area from tareas ta, tem t where ta.operativo=t.operativo) ta 
            where ta.operativo = $1 
                and not (ta.operativo, ta.enc, ta.tarea) in (select operativo, enc, tarea from tareas_tem)
            order by 1,3,2;
    `, [operativo]).execute();
}

const buscarEncuestaEnTem = async (context: ProcedureContext, params: CoreFunctionParameters<any>) => {
    try {
        var result = await context.client.query(`
            select *
                from tem
                where operativo = $1 and enc = $2 --pk verificada
        `, [params.operativo, params.enc]).fetchUniqueRow();
    } catch (err) {
        throw Error(`No se encontró la encuesta ${params.enc} para el operativo ${params.operativo}. ${expected(err).message}`)
    }
    return { casoTem: result.row };
}

export async function pasarEncuestasAProie(client: Client) {
    let parametros = (await client.query(`
                select * from parametros where unico_registro`,
        []).fetchUniqueRow()).row;
    var select = `select t.operativo, t.enc, t.tarea_actual, tt.ts_entrada
        from tareas_tem tt join tem t using (operativo,enc)
        where tt.operativo=$1 and tt.tarea= $2 and (${getDiasAPasarQuery('tt')} <= 0 or coalesce(tt.adelantar,false)) and tt.tarea = t.tarea_actual
    `;
    await client.query(`
        UPDATE tareas_tem tt
            set estado = 'V'
            from (${select}) aux
            where tt.operativo = aux.operativo and tt.enc = aux.enc and tt.tarea = $3
            returning *`,
        [parametros.operativo, 'finc', 'finc'])
        .fetchAll();
    //TODO asignar en procesamiento
    await client.query(`
        UPDATE tareas_tem tt
            set estado = 'A'
            from (${select}) aux
            where tt.operativo = aux.operativo and tt.enc = aux.enc and tt.tarea = $3
            returning *`,
        [parametros.operativo, 'finc', 'proc'])
        .fetchAll();
    await client.query(`
        update tem t
            set tarea_actual = 'proc'
            from (${select}) aux
            where t.operativo = aux.operativo and t.enc = aux.enc
            returning *`,
        [parametros.operativo, 'finc']).fetchAll();
    return 'ok';
}

// el tablero de inicio del modo GABINETE según el rol y los permisos del usuario (ver docs/tablero.md).
// Está acá y no en la app para poder usarlo desde otro frontend
export async function tableroParaUsuario(context: ProcedureContext): Promise<TableroParaUsuario> {
    const { be } = context;
    var client: ClienteTablero = context.client;
    var usuario = context.user?.usuario ?? '';
    var [datos] = (await client.query(`
        select p.operativo, u.nombre, u.apellido, r.nombre as nombre_rol, current_timestamp as generado,
                    (select count(*) > 1 from operativos) as varios_operativos
            from parametros p
                left join usuarios u on u.usuario = $1
                left join roles r on r.rol = u.rol
            where p.unico_registro`, [usuario]).fetchAll()).rows;
    var quien = quienConsultaTablero(context);
    var operativo = texto(datos, 'operativo');
    var nombre = [texto(datos, 'nombre'), texto(datos, 'apellido')].filter(parte => parte != null).join(' ');
    var { secciones, errores } = await armarSecciones(be.getSeccionesTablero(), {
        client,
        quien,
        operativo: operativo ?? '',
        menu: be.getMenu(context).menu,
        variosOperativos: datos?.varios_operativos === true,
        aislar: async (obtener: () => Promise<ContenidoTablero | null>): Promise<ContenidoTablero | null> => {
            var escribible: ClienteEscribible = context.client;
            await escribible.query(`savepoint tablero_seccion`).execute();
            try {
                var contenido = await obtener();
                await escribible.query(`release savepoint tablero_seccion`).execute();
                return contenido;
            } catch (err) {
                await escribible.query(`rollback to savepoint tablero_seccion`).execute();
                throw err;
            }
        },
        tabla: (nombreTabla: string) => {
            var definicion = be.tableStructures[nombreTabla];
            if (definicion == null) {
                throw new Error(`tablero: no existe la tabla ${nombreTabla}`);
            }
            return definicion(context);
        },
    });
    errores.forEach(error => console.error(`tablero: la sección ${error.seccion} falló para ${usuario}: ${error.mensaje}`));
    var generado = datos?.generado;
    return {
        operativo,
        modo: quien.modo,
        usuario,
        nombre: nombre || null,
        rol: quien.rol,
        nombreRol: texto(datos, 'nombre_rol'),
        generado: (generado instanceof Date ? generado : new Date()).toISOString(),
        secciones,
        errores,
    };
}

// Vuelve la encuesta a la última tarea verificada aunque la tarea actual ya esté asignada (por ejemplo la que se asigna sola al pasar a fin de campo).
// No saltea los triggers: primero deja la tarea actual sin asignar, después mueve tem.tarea_actual (el trigger guarda la foto en historial_tem)
// y recién entonces desverifica, con lo cual desverificar_tarea_trg ve a la tarea desverificada como la actual.
export async function encuestaDesverificarExcepcional(context: ProcedureContext, params: { operativo: IdOperativo, enc: string, motivo: string }): Promise<'ok'> {
    var be = context.be;
    var { operativo, enc } = params;
    var motivo = (params.motivo ?? '').trim();
    if (!motivo) {
        throw new Error('hay que indicar el motivo de la desverificación');
    }
    var desverificable = (await context.client.query(
        `select * from (${sqlDesverificables}) d where operativo = $1 and enc = $2`,
        [operativo, enc]
    ).fetchOneRowIfExists()).row;
    if (!desverificable) {
        throw new Error(`la encuesta ${enc} no se puede desverificar: su última tarea no está verificada o la tarea actual ya está verificada`);
    }
    if (!desverificable.estado_destino) {
        throw new Error('no hay una acción en estados_acciones que ejecute encuesta_no_verificar desde el estado de la tarea verificada');
    }
    var tareaActual: { [key: string]: string | null } = (await context.client.query(
        `select estado, asignado from tareas_tem where operativo = $1 and enc = $2 and tarea = $3`,
        [operativo, enc, desverificable.tarea_actual]
    ).fetchUniqueRow()).row;
    await context.client.query(
        `update tareas_tem
            set estado = '0D', asignado = null
            where operativo = $1 and enc = $2 and tarea = $3
            returning *`,
        [operativo, enc, desverificable.tarea_actual]
    ).fetchUniqueRow();
    await context.client.query(
        `update tem
            set tarea_actual = $4
            where operativo = $1 and enc = $2 and tarea_actual = $3
            returning *`,
        [operativo, enc, desverificable.tarea_actual, desverificable.tarea]
    ).fetchUniqueRow();
    // la foto de historial_tem se sacó con la tarea ya sin asignar: se restituye lo que tenía y se deja quién lo hizo y por qué
    await context.client.query(
        `update historial_tem
            set estado = $4, asignado = $5, usuario_accion = $6, motivo = $7
            where operativo = $1 and enc = $2 and tarea = $3
                and orden = (select max(orden) from historial_tem where operativo = $1 and enc = $2)
            returning *`,
        [operativo, enc, desverificable.tarea_actual, tareaActual.estado, tareaActual.asignado, context.user.usuario, motivo]
    ).fetchUniqueRow();
    await be.procedure.encuesta_no_verificar.coreFunction(context, { operativo, tarea: desverificable.tarea, enc });
    await context.client.query(
        `update tareas_tem
            set estado = $4
            where operativo = $1 and enc = $2 and tarea = $3
            returning *`,
        [operativo, enc, desverificable.tarea, desverificable.estado_destino]
    ).fetchUniqueRow();
    return 'ok';
}

// lo que operativoMigrarSql usa del cliente y del motor de base (el Client y pg-promise-strict lo cumplen)
export type ContextoParaMigrar = {
    client: { query(sql: string, params: ParametroSql[]): { fetchAll(): Promise<ResultRows> } },
    be: { db: { quoteIdent(name: string): string, quoteNullable(valor: string | number | boolean | Date | null | undefined | object): string } },
}

// arma el sql que copia la definición de un operativo (con su rea / no rea) a otro, para empezar un operativo nuevo
export async function operativoMigrarSql(context: ContextoParaMigrar, params: { operativo_origen: string, operativo_destino: string, schema_name: string }): Promise<string> {
    // 1. Consultamos las tablas base del origen (siempre tienen operativo)
    const baseTablesResult = await Promise.all(
        ['operativos', 'tareas', 'unidad_analisis', 'casilleros'].map(async tableName => ({
            name: tableName,
            hasOperativo: true,
            result: await context.client.query(`select * from ${context.be.db.quoteIdent(tableName)} where operativo = $1`, [params.operativo_origen]).fetchAll()
        }))
    );

    baseTablesResult.forEach((_, i) => baseTablesResult[i].result.rows.forEach(row => row.operativo = params.operativo_destino));

    //Chequeo y consulta de tablas reas (rea, no_rea, rea_sup, no_rea_sup)
    // no_rea_grupo0 va antes que no_rea, que lo referencia
    const optionalTables = ['rea', 'no_rea_grupo0', 'no_rea', 'rea_sup', 'no_rea_sup'];
    const tablesExistResult = await context.client.query(
        `select table_name 
         from information_schema.tables 
         where table_schema = current_schema() 
           and table_name = any($1)`,
        [optionalTables]
    ).fetchAll();

    const existingOptionalTables = optionalTables.filter(t => tablesExistResult.rows.some(r => r.table_name === t));
    const missingOptionalTables = optionalTables.filter(t => !existingOptionalTables.includes(t));

    const optionalTablesResult = await Promise.all(
        existingOptionalTables.map(async tableName => {
            const colsResult = await context.client.query(
                `select column_name 
                 from information_schema.columns 
                 where table_schema = current_schema() 
                   and table_name = $1`,
                [tableName]
            ).fetchAll();

            const hasOperativo = colsResult.rows.some(c => c.column_name === 'operativo');

            const queryStr = hasOperativo
                ? `select * from ${context.be.db.quoteIdent(tableName)} where operativo = $1`
                : `select * from ${context.be.db.quoteIdent(tableName)}`;

            const queryParams = hasOperativo ? [params.operativo_origen] : [];
            const result = await context.client.query(queryStr, queryParams).fetchAll();

            return {
                name: tableName,
                hasOperativo,
                result
            };
        })
    );

    optionalTablesResult.forEach(t => {
        if (t.hasOperativo) {
            t.result.rows.forEach(row => row.operativo = params.operativo_destino);
        }
    });

    // Combinamos base y opcionales encontradas
    const tablesResult = [...baseTablesResult, ...optionalTablesResult];

    const disableCasillerosFK = `
        ALTER TABLE ${context.be.db.quoteIdent(params.schema_name)}.casilleros DISABLE TRIGGER ALL;
    `;
    const enableCasillerosFK = `
        ALTER TABLE ${context.be.db.quoteIdent(params.schema_name)}.casilleros ENABLE TRIGGER ALL;
    `;

    const buildInserts = (query: { name: string, hasOperativo?: boolean, result: ResultRows }) => {
        let fields = [...query.result.fields];

        // Si la tabla de rea no tenía la columna operativo, la agregamos al insert
        if (query.hasOperativo === false && !fields.some((f: { name: string }) => f.name === 'operativo')) {
            fields.push({ name: 'operativo' });
        }

        return query.result.rows.map(row => {
            if (query.hasOperativo === false) {
                row.operativo = params.operativo_destino;
            }

            return 'insert into ' + context.be.db.quoteIdent(params.schema_name) + '.' + context.be.db.quoteIdent(query.name) +
                ' (' + fields.map((f: { name: string }) => context.be.db.quoteIdent(f.name)).join(', ') + ')' +
                ' values (' + fields.map((f: { name: string }) => context.be.db.quoteNullable(row[f.name])).join(', ') + ');';
        }).join('\n');
    };

    const opOrigenQ = context.be.db.quoteNullable(params.operativo_origen);
    const opDestinoQ = context.be.db.quoteNullable(params.operativo_destino);

    const defaultAreas = [
        1, 1400, 1410, 1420, 1430, 1440, 1450, 1460, 1470, 1480, 1490,
        1500, 1510, 1520, 1530, 1540, 7400, 7410, 7420, 7430, 7440,
        7450, 7460, 7470, 7480, 7490, 7500, 7510, 7520, 7530, 7540
    ];

    // Avisos si alguna tabla opcional no existe en absoluto
    const noticesSql = missingOptionalTables.length > 0
        ? "DO \$\$\nBEGIN\n" + missingOptionalTables.map(t => `    RAISE NOTICE 'La tabla "%" no existe en el origen, se omite.', '${t}';`).join("\n") + "\nEND \$\$;"
        : '';

    // 2. Bloque PL/pgSQL con validación y limpieza exclusiva en el camino por defecto
    const conditionalAreasTemSql = `
        DO $$
        DECLARE
            v_tiene_onda boolean;
        BEGIN
            -- Verificar si las 3 tablas tienen registros simultáneamente en el destino
            SELECT 
                COALESCE((SELECT count(1) FROM areas WHERE operativo = ${opOrigenQ}), 0) > 0 AND
                COALESCE((SELECT count(1) FROM tareas_areas WHERE operativo = ${opOrigenQ}), 0) > 0 AND
                COALESCE((SELECT count(1) FROM tem WHERE operativo = ${opOrigenQ}), 0) > 0
            INTO v_tiene_onda;

            IF v_tiene_onda THEN
                -- --- CAMINO A: El destino TIENE onda anterior completa ---
                INSERT INTO areas (operativo, area)
                    SELECT ${opDestinoQ} AS operativo, area
                    FROM areas WHERE operativo = ${opOrigenQ};

                INSERT INTO tareas_areas (operativo, tarea, area)
                    SELECT ${opDestinoQ} AS operativo, tarea, area
                    FROM tareas_areas WHERE operativo = ${opOrigenQ};

                INSERT INTO tem (operativo, area, enc, dominio, habilitada)
                SELECT ${opDestinoQ} AS operativo, area, (area || enc::text) enc, 
                       CASE WHEN encs.enc < 106 THEN 3 ELSE 5 END AS dominio, TRUE AS habilitada
                FROM areas 
                JOIN (SELECT generate_series(100, 110) enc) encs ON true
                WHERE areas.operativo = ${opOrigenQ};
            ELSE
                -- --- CAMINO B: Alguna tabla está vacía o incompleta (Limpiamos e insertamos por defecto) ---
                DELETE FROM tem WHERE operativo = ${opDestinoQ};
                DELETE FROM tareas_areas WHERE operativo = ${opDestinoQ};
                DELETE FROM areas WHERE operativo = ${opDestinoQ};

                INSERT INTO areas (operativo, area) VALUES 
                ${defaultAreas.map(a => `(${opDestinoQ},${context.be.db.quoteNullable(a)})`).join(', ')};

                INSERT INTO tareas_areas(operativo, tarea, area)
                SELECT * 
                FROM (
                    SELECT ${opDestinoQ} AS operativo, t.tarea, area
                    FROM areas a, (
                        SELECT t.operativo, t.tarea 
                        FROM tareas t
                    ) t
                    WHERE a.operativo = ${opDestinoQ}
                      AND t.operativo = ${opDestinoQ}
                ) n
                ORDER BY 1, 2, 3;
                INSERT INTO tem (operativo, area, enc, dominio, habilitada)
                SELECT ${opDestinoQ} AS operativo, area, (area || enc::text) enc, 
                       CASE WHEN encs.enc < 106 THEN 3 ELSE 5 END AS dominio, TRUE AS habilitada
                FROM areas 
                JOIN (SELECT generate_series(100, 110) enc) encs ON true
                WHERE areas.operativo = ${opDestinoQ};
            END IF;
        END $$;
    `;

    const deletes = `
    --deletes if necessary
    --delete from tareas_areas where operativo = ${opDestinoQ};
    --delete from casilleros where operativo = ${opDestinoQ};
    --delete from unidad_analisis where operativo = ${opDestinoQ};
    --delete from tareas_tem where operativo = ${opDestinoQ};
    --delete from tem where operativo = ${opDestinoQ};
    --delete from areas where operativo = ${opDestinoQ};
    --delete from tareas where operativo = ${opDestinoQ};
    --delete from operativos where operativo = ${opDestinoQ};
    --delete from rea where operativo = ${opDestinoQ};
    --delete from no_rea where operativo = ${opDestinoQ};
            --delete from no_rea_grupo0 where operativo = ${opDestinoQ};
    --delete from rea_sup where operativo = ${opDestinoQ};
    --delete from no_rea_sup where operativo = ${opDestinoQ};
    `;

    const sql = `set search_path = "${params.schema_name}";` + `\n\n`
        + disableCasillerosFK
        + noticesSql
        + '\n\n'
        + tablesResult.map(query => buildInserts(query)).join('\n\n')
        + '\n\n' + conditionalAreasTemSql
        + '\n\n' + enableCasillerosFK
        + '\n\n' + deletes;

    return sql;
}


export const ProceduresDmEncu: ProcedureDef[] = [
    {
        action: 'operativo_estructura_completa',
        parameters: [
            { name: 'operativo', typeName: 'text', references: 'operativos' },
            { name: 'idper_logueado_tablet', typeName: 'text', defaultValue:null },

        ],
        resultOk:'desplegarFormulario',
        unlogged: true, 
        coreFunction:async function(context:ProcedureContext, parameters:CoreFunctionParameters<{operativo: IdOperativo, idper_logueado_tablet: string|null}>){
            var be = context.be;
            var result = await context.client.query(
                `select casilleros_jerarquizados($1) as formularios, 
                    ${jsono(`select unidad_analisis, padre, pk_agregada, '{}'::jsonb as hijas from unidad_analisis where operativo = $2`, 'unidad_analisis')} as unidades_analisis
                `,
                [parameters.operativo, parameters.operativo]
            ).fetchUniqueRow();
            likeAr(result.row.formularios).forEach(f => compilarExpresiones(f));
            // Hermanos son los formularios que están implantados en otro formulario de la misma UA. Por ejemplo el A1 en el S1
            var resultHermanos = await context.client.query(`
select o.id_casillero as id_formulario, o.unidad_analisis, 'BF_'||o.casillero boton, bf.casillero, bf.padre, fp.casillero, fp.unidad_analisis
  from casilleros o left join casilleros bf
    on bf.tipoc='BF'
	and bf.casillero = 'BF_'||o.casillero
	and bf.operativo = o.operativo
	left join casilleros fp
	  on fp.id_casillero = bf.padre
	  and fp.operativo = bf.operativo
  where o.tipoc = 'F'
    and o.unidad_analisis = fp.unidad_analisis
	and o.operativo = $1`,
                [parameters.operativo]
            ).fetchAll();
            resultHermanos.rows.forEach(row => {
                result.row.formularios[row.id_formulario].data.hermano = true;
            })
            function completarUA(ua: UnidadAnalisis, idUa: IdUnidadAnalisis, uAs: { [k in IdUnidadAnalisis]: UnidadAnalisis }) {
                if (ua.padre) {
                    uAs[ua.padre].hijas[idUa] = ua;
                } else {
                    ua.principal = true;
                }
            }
            likeAr(result.row.unidades_analisis).forEach((ua, idUa) =>
                completarUA(ua, idUa as IdUnidadAnalisis, result.row.unidades_analisis)
            )
            var {
                con_rea_hogar: conReaHogar,
                config_sorteo: configSorteo,
                habilitacion_boton_formulario: habilitacionBotonFormulario,
            } = (await context.client.query(`
                select config_sorteo, con_rea_hogar, habilitacion_boton_formulario, permite_generar_muestra 
                    from operativos 
                    where operativo = $1
            `, [parameters.operativo]).fetchUniqueRow()).row;

            var semanas = (await context.client.query(
                `select  
                    ${jsono(`select * from semanas where operativo = $1`, 'semana')} as semanas
                `,
                [parameters.operativo]
            ).fetchUniqueRow()).row.semanas;
            let compilarExpresionesDominios = (expresionesDominio: any) =>
                likeAr(expresionesDominio)
                    .map((expr, dominio) => ({ dominio, expr: compilarExpresion(expr.expr) }))
                    .plain();
            if (configSorteo) {
                likeAr(configSorteo).forEach((configSorteoFormulario) => {
                    configSorteoFormulario.expr_incompletitud_js = compilarExpresionesDominios(configSorteoFormulario.expr_incompletitud)
                    configSorteoFormulario.filtro_js = compilarExpresionesDominios(configSorteoFormulario.filtro)
                })
            }
            if (habilitacionBotonFormulario) {
                likeAr(habilitacionBotonFormulario).forEach((form) => {
                    form.expr_habilitar_boton_js = compilarExpresion(form.expr_habilitar_boton)
                })
            }
            var defaultTarea = await getDefaultTarea(context, parameters.operativo);
            var defaultInformacionHdr = (await context.client.query(
                `select  
                    jsonb_build_object(
                    'dominio'       , ${context.be.db.quoteLiteral(DEFAULT_DOMINIO)},
                    'nomcalle'      , null          ,
                    'sector'        , null          ,
                    'edificio'      , null          ,
                    'entrada'       , null          ,
                    'nrocatastral'  , null          ,
                    'piso'          , null          ,
                    'departamento'  , null          ,
                    'habitacion'    , null          ,
                    'casa'          , null          ,
                    'prioridad'     , null          ,
                    'observaciones' , null          ,
                    'cita'          , null          ,
                    'carga'         , null          ,
                    'semana'        , null
                ) as tem,
                jsonb_build_object(
                    'tarea', ${context.be.db.quoteLiteral(defaultTarea.tarea)},
                    'fecha_asignacion', null,
                    'asignado', ${context.be.db.quoteLiteral(parameters.idper_logueado_tablet || context.user.idper)},
                    'main_form', ${context.be.db.quoteLiteral(defaultTarea.main_form)}
                ) as tarea
                `,
                []
            ).fetchUniqueRow()).row;
            var { unidad_analisis, pk_agregada } = (await getUAPrincipal(context.client, parameters.operativo));
            return {
                timestamp: be.caches.timestampEstructura,
                ...result.row,
                operativo: parameters.operativo,
                conReaHogar,
                configSorteo,
                habilitacionBotonFormulario,
                ...reasNoReasDelOperativo(be.caches.tableContent, parameters.operativo),
                defaultInformacionHdr,
                uaPpal: unidad_analisis,
                semanas,
                pkAgregadaUaPpal: pk_agregada
            };
        }
    },
    {
        action: 'generar_formularios',
        parameters: [
            { name: 'annio', typeName: 'integer', references: 'annio' },
            { name: 'mes', typeName: 'integer', references: 'mes' },
            { name: 'lote', typeName: 'integer', references: 'lotes' },
        ],
        coreFunction:async function(context:ProcedureContext, parameters:CoreFunctionParameters<{annio:number, mes:number, lote:number}>){
            var be=context.be;
            const OPERATIVO = await getOperativoActual(context);
            let uaPpal = await getUAPrincipal(context.client, OPERATIVO);
            let resultPreguntas = await be.procedure.preguntas_ua_traer.coreFunction(context, uaPpal)
            var contenedorVacio: { [key: string]: any } = {};
            resultPreguntas.forEach(function (defPregunta:any) {
                contenedorVacio[defPregunta.var_name] = defPregunta.unidad_analisis ? [] : null;
            });
            contenedorVacio.annio = parameters.annio;
            contenedorVacio.mes = parameters.mes;
            contenedorVacio.lote = parameters.lote;

            var result = await context.client.query(
                `select debe_haber.id_caso, s as id
                    from (select lote, armar_id(annio, mes, lote, s) as id_caso, s
                        from (select annio,mes,lote, cant_cues from lotes where (annio,mes,lote)=($2,$3,$4)) r, lateral generate_series(1,cant_cues) s
                    ) debe_haber left join defgen hay on hay.id_caso = debe_haber.id_caso and hay.operativo=$1
                    where hay.id_caso is null`,
                [OPERATIVO, parameters.annio, parameters.mes, parameters.lote]
            ).fetchAll();
            var params = { operativo: OPERATIVO };
            for (var i = 0; i < (result.rowCount || 0); i++) {
                await be.procedure.caso_guardar.coreFunction(
                    context,
                    changing(params, { id_caso: result.rows[i].id_caso, datos_caso: changing(contenedorVacio, { id: result.rows[i].id }) })
                )
            }
            return { agregadas: result.rowCount }
        }
    },
    {
        action: 'upload_file',
        progress: true,
        parameters: [
            { name: 'id_adjunto', typeName: 'integer' },
            { name: 'nombre', typeName: 'text' },
        ],
        files:{count:1},
        coreFunction:function(context:ProcedureContext, parameters:CoreFunctionParameters<{id_adjunto?:number, nombre?:string}>, files){
            let be=context.be;
            let client=context.client;
            context.informProgress({message:be.messages.fileUploaded});
            //@ts-ignore existe
            let file = files[0]
            let ext = Path.extname(file.path).substr(1);
            let originalFilename = file.originalFilename.slice(0, -(ext.length + 1));
            let filename = parameters.nombre || originalFilename;
            let newPath = 'local-attachments/file-';
            var createResponse = function createResponse(adjuntoRow:any) {
                let resultado = {
                    message: 'La subida se realizó correctamente (update)',
                    nombre: adjuntoRow.nombre,
                    nombre_original: adjuntoRow.nombre_original,
                    ext: adjuntoRow.ext,
                    fecha: adjuntoRow.fecha,
                    hora: adjuntoRow.hora,
                    id_adjunto: adjuntoRow.id_adjunto
                }
                return resultado
            }
            //@ts-ignore
            var moveFile = function moveFile(file, id_adjunto, extension) {
                //@ts-ignore
                fs.move(file.path, newPath + id_adjunto + '.' + extension, { overwrite: true });
            }
            return Promise.resolve().then(function () {
                if (parameters.id_adjunto) {
                    return context.client.query(`update adjuntos set nombre= $1,nombre_original = $2, ext = $3, ruta = concat('local-attachments/file-',$4::text,'.',$3::text), fecha = now(), hora = date_trunc('seconds',current_timestamp-current_date)
                        where id_adjunto = $4 returning *`,
                        [filename, originalFilename, ext, parameters.id_adjunto]
                    ).fetchUniqueRow().then(function (result) {
                        return createResponse(result.row)
                    }).then(function (resultado) {
                        moveFile(file, resultado.id_adjunto, resultado.ext);
                        return resultado
                    });
                } else {
                    return context.client.query(`insert into adjuntos (nombre, nombre_original, ext, fecha, hora) values ($1,$2,$3,now(), date_trunc('seconds',current_timestamp-current_date)) returning *`,
                        [filename, originalFilename, ext]
                    ).fetchUniqueRow().then(function (result) {
                        return context.client.query(`update adjuntos set ruta = concat('local-attachments/file-',id_adjunto::text,'.',ext)
                            where id_adjunto = $1 returning *`,
                            [result.row.id_adjunto]
                        ).fetchUniqueRow().then(function (result) {
                            return createResponse(result.row)
                        }).then(function (resultado) {
                            moveFile(file, resultado.id_adjunto, resultado.ext);
                            return resultado
                        });
                    });
                }
            }).catch(function (err) {
                throw err;
            });
        }
    },
    {
        action: 'caso_guardar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: 'operativos' },
            { name: 'id_caso', typeName: 'text' },
            { name: 'datos_caso', typeName: 'jsonb' },
        ],
        definedIn: 'dmencu',
        //@ts-ignore especifico el tipo de los parámetros
        coreFunction: async function (context: ProcedureContext, parameters: {
            operativo: IdOperativo,
            id_caso: string,
            datos_caso: AnyObject
        }, newClient: Client) {
            var { unidad_analisis, pk_agregada } = (await getUAPrincipal(context.client, parameters.operativo));
            var client = newClient || context.client;
            var datos_json = parameters.datos_caso;
            var be = context.be;
            var tableStructures_app: TableDefinitions = be.tableStructures;
            var contextEstructura = contextParaEstructura(be);

            var struct_dmencu = createStructure(context, unidad_analisis);
            datos_json['operativo'] = parameters.operativo;

            datos_json[pk_agregada] = parameters.id_caso;
            function completar_ult_pk_en_arr(ult_pk:any, ua_arr:any[]) {
                var con_pk_completa = ua_arr;
                if (ua_arr && ua_arr.length >= 1) {
                    con_pk_completa = con_pk_completa.map((una_ua, i) => {
                        una_ua[ult_pk] = i + 1
                        return una_ua;
                    })
                };
                return con_pk_completa
            }
            function recorrer_datos_agregando_pks(datosj: any) {
                for (var keyName in datosj) {
                    var datoK = datosj[keyName];
                    if (datoK instanceof Array && datoK.length >= 1) {
                        var pk = tableStructures_app[keyName](contextEstructura).primaryKey;
                        var ult_pk = pk[pk.length - 1];
                        datoK = completar_ult_pk_en_arr(ult_pk, datoK);
                        datoK.forEach((elemI: any) => {
                            elemI = recorrer_datos_agregando_pks(elemI)
                        });
                    };
                    if (keyName.startsWith('$') || keyName.startsWith('_') || keyName == 'null') {
                        delete datosj[keyName];
                    }
                }
                return datosj;
            }
            datos_json = recorrer_datos_agregando_pks(datos_json);
            delete datos_json.codRea;
            delete datos_json.codNoRea;
            delete datos_json.resumenEstado;
            delete datos_json.codReaSup;
            delete datos_json.codNoReaSup;
            delete datos_json.resumenEstadoSup;

            if (Object.keys(datos_json).length > 2) {
                var queries = sqlTools.structuredData.sqlWrite(datos_json, struct_dmencu);
                return await queries.reduce(function (promise: Promise<any>, query: string) {
                    return promise.then(function () {
                        return client.query(query).execute().then(function (_result) {
                            return 'ok';
                        });
                    });
                }, Promise.resolve()).then(function () {
                    return "ok";
                }).catch(function (err: Error) {
                    console.error("caso_guardar ENTRA EN EL CATCH: ", expected(err))
                    throw err
                })
            } else {
                return 'vacio';
            }
        }
    },
    {
        // vuelve a pasar a las tablas la encuesta guardada en la TEM cuyo pase falló (por ejemplo por sesión vencida al sincronizar)
        action: 'pase_tabla_reintentar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: 'operativos' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string }>) {
            var { json_encuesta } = (await context.client.query(
                `select json_encuesta from tem where operativo = $1 and enc = $2`,
                [params.operativo, params.enc]
            ).fetchUniqueRow()).row;
            if (!json_encuesta) {
                return { ok: false, message: 'la encuesta no tiene respuestas guardadas en la TEM' };
            }
            var resultado = await registrarPaseTabla(context, params.operativo, params.enc, json_encuesta, 'pase_tabla_reintentar');
            return { ok: !resultado.includes('pase_tabla_reintentar.'), message: resultado };
        }
    },
    {
        action: 'caso_traer',
        parameters: [
            //{name:'formulario'    ,                          typeName:'text'},
            { name: 'operativo', references: 'operativos', typeName: 'text' },
            { name: 'id_caso', typeName: 'text' },
        ],
        resultOk: 'goToEnc',
        definedIn: 'dmencu',
        coreFunction: async function (context: ProcedureContext, parameters: CoreFunctionParameters<{ operativo: IdOperativo, id_caso: string }>) {
            var { unidad_analisis, pk_agregada } = (await getUAPrincipal(context.client, parameters.operativo));
            var client = context.client;
            var struct_dmencu = createStructure(context, unidad_analisis);
            var sql = sqlTools.structuredData.sqlRead({ operativo: parameters.operativo, [pk_agregada]: parameters.id_caso }, struct_dmencu);
            var result = await client.query(sql).fetchUniqueValue();
            var response = {
                operativo: parameters.operativo,
                id_caso: parameters.id_caso,
                datos_caso: result.value,
                //formulario: formPrincipal,
            };
            return response;
        }
    },
    {
        action: 'caso_traer_o_crear',
        parameters: [
            { name: 'operativo', references: 'operativos', typeName: 'text' },
            { name: 'id_caso', typeName: 'text' },
        ],
        resultOk: 'goToEnc',
        // bitacora:{always:true},
        coreFunction:async function(context:ProcedureContext, parameters:CoreFunctionParameters<{operativo: IdOperativo, id_caso: string}>){
            var be = context.be;
            try {
                var result = await be.procedure['caso_traer'].coreFunction(context, parameters);
                return result
            } catch (err) {
                var json = await be.procedure['caso_preparar'].coreFunction(context, parameters);
                await be.procedure['caso_guardar'].coreFunction(context, changing(parameters, { datos_caso: json }));
                return await be.procedure['caso_traer'].coreFunction(context, parameters);
            }
        }
    },
    {
        action: 'pasar_json2ua',
        parameters: [
        ],
        coreFunction:async function(context:ProcedureContext, _parameters:CoreFunctionParameters<{}>){
            /* GENERALIZAR: */
            var be = context.be;
            /* FIN-GENERALIZAR: */
            const OPERATIVO = await getOperativoActual(context);
            var { unidad_analisis, pk_agregada } = (await getUAPrincipal(context.client, OPERATIVO));
            let resultMain = await context.client.query(`SELECT * from ${be.db.quoteIdent(unidad_analisis)} LIMIT 1`).fetchAll();
            if ((resultMain.rowCount || 0) > 0) {
                console.log('HAY DATOS', resultMain.rows)
                throw new Error('HAY DATOS. NO SE PUEDE INICIAR EL PASAJE');
            }
            let resultJson = await context.client.query(
                `SELECT operativo, enc id_caso, json_encuesta datos_caso from tem 
                    WHERE operativo=$1 and resumen_estado is distinct from 'vacio' and json_encuesta is not null 
                    order by enc `,
                [OPERATIVO]
            ).fetchAll();
            var procedureGuardar = be.procedure.caso_guardar;
            if (procedureGuardar.definedIn != 'dmencu') {
                throw new Error('hay que sobreescribir caso_guardar');
            }
            return Promise.all(resultJson.rows.map(async function (row) {
                let resultado = `id caso ${row.id_caso}: `;
                try {
                    await be.inTransaction(null, async function (_client) {
                        resultado += await procedureGuardar.coreFunction(context, row);
                    })
                } catch (err) {
                    var error = expected(err);
                    let errMessage = resultado + "json2ua error. " + error.message;
                    resultado = errMessage
                    console.error(errMessage, error)
                }
                if (resultado.includes('ok')) {
                    var { datos_caso, id_caso, operativo } = await be.procedure.caso_traer.coreFunction(context, { operativo: row.operativo, id_caso: row.id_caso })
                    var verQueGrabo = { datos_caso, id_caso, operativo }
                    try {
                        discrepances.showAndThrow(verQueGrabo, row)
                    } catch (err) {
                        console.error(verQueGrabo, row, expected(err))
                    }
                }
                return resultado;
            })).catch(function (err) {
                throw err;
            }).then(function (result) {
                return result;
            })
        }
    },
    {
        action: 'dm_forpkraiz_cargar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'pk_raiz_value', typeName: 'text' },
            { name: 'tarea', typeName: 'text', references: "tareas" },
        ],
        coreFunction:async function(context: ProcedureContext, parameters: CoreFunctionParameters<{operativo: IdOperativo, pk_raiz_value: string, tarea: string}>){
            const be=context.be;
            const {operativo,pk_raiz_value, tarea} = parameters;
            const {permite_borrar_ua: tareaPermiteBorrarUA, main_form} = (await context.client.query(`
                select permite_borrar_ua, main_form 
                    from tareas 
                    where operativo= $1 and tarea=$2
            `, [operativo, tarea]).fetchUniqueRow()).row;
            const {unidad_analisis} = (await getUAPrincipal(context.client, parameters.operativo));
            const condviv= ` t.operativo= $1 and t.enc =$2`;
            const usuarioPuedeProcesarEncuestas = context.puede?.encuestas?.procesar || false;
            const soloLectura = (await context.client.query(`
                select count(*)
                    from tareas_tem join tem using(operativo, enc) join estados using (operativo, estado) --pk estado y tem verificada
                    where operativo= $1 and enc = $2 and (
                        cargado_dm is not null or 
                        not permite_editar_encuesta and asignado <> ${context.be.db.quoteLiteral(context.user.idper)} or
                        tarea = tarea_actual and tarea_actual = 'proc' and $3 or 
                        tarea = tarea_actual and tarea_actual = 'proc' and estado = 'V'
            )`, [operativo, pk_raiz_value, !usuarioPuedeProcesarEncuestas]).fetchUniqueValue()).value > 0;
            var permiteGenerarMuestra = await getOperativoPermiteGenerarMuestra(context.client, operativo);
            var { row } = await context.client.query(getHdrQuery(condviv, context, unidad_analisis, permiteGenerarMuestra, context.user.idper), [operativo, pk_raiz_value]).fetchUniqueRow();
            row.informacionHdr[pk_raiz_value].tarea = {
                tarea,
                main_form
            };
            return {
                ...row,
                operativo,
                soloLectura,
                idper: context.user.idper,
                cargas: likeAr.createIndex(cargasHdrConFechaDmy(row.cargas), 'carga'),
                timestampEstructura: be.caches.timestampEstructura,
                permiteBorrarElementosUA: !!(tareaPermiteBorrarUA && getModoByPolicy(be) === 'GABINETE' && context.puede?.encuestas?.borrar_ua)
            };
        }
    },
    {
        action: 'dm_forpkraiz_descargar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'persistentes', typeName: 'jsonb' },
        ],
        coreFunction: async function (context: ProcedureContext, parameters: CoreFunctionParameters<{ operativo: IdOperativo, persistentes: AnyObject }>) {
            var be = context.be;
            var { operativo, persistentes } = parameters;
            const UA_PRINCIPAL = (await getUAPrincipal(context.client, operativo)).unidad_analisis;
            var procedureGuardar = be.procedure.caso_guardar;

            const respuestas = persistentes.respuestas[UA_PRINCIPAL] || {};
            for (const idEnc in respuestas) {
                const respuestasUAPrincipal = respuestas[idEnc];
                if (respuestasUAPrincipal.s1a1_obs == '!prueba de error al grabar!') {
                    throw new Error('DIO PRUEBA DE ERROR AL GRABAR');
                }
                await guardarEncuestaEnTem(context, operativo, idEnc, respuestasUAPrincipal, persistentes.informacionHdr[idEnc].tarea.tarea);
                await registrarPaseTabla(context, operativo, idEnc, respuestasUAPrincipal)
            }
            return 'ok';
        }
    },
    {
        action: 'dm_sincronizar',
        parameters: [
            { name: 'persistentes', typeName: 'jsonb' },
            { name: 'modo_dm', typeName: 'text' },
            { name: 'cambia_modo_dm', typeName: 'boolean' },
            { name: 'idper_logueado_tablet', typeName: 'text' },
        ],
        unlogged:true,
        coreFunction:async function(context: ProcedureContext, parameters: CoreFunctionParameters<{persistentes: AnyObject, modo_dm: string, cambia_modo_dm: boolean, idper_logueado_tablet: string}>){
            const OPERATIVO = await getOperativoActual(context);
            const permiteGenerarMuestra = await getOperativoPermiteGenerarMuestra(context.client, OPERATIVO);
            if(!permiteGenerarMuestra && parameters.cambia_modo_dm){
                throw Error('No es posible cambiar de modo en este operativo');
            }
            var be = context.be;
            var { persistentes, modo_dm, cambia_modo_dm, idper_logueado_tablet } = parameters;
            const usernameLogueadoTablet = (await context.client.query(`select usuario from usuarios where idper = $1`, [idper_logueado_tablet]).fetchUniqueValue()).value; 
            var token: string = persistentes?.token || (await be.procedure.token_get.coreFunction(context, {
                useragent: context.session.req.useragent,
                username: usernameLogueadoTablet
            })).token;
            const num_sincro = (await context.client.query(`
                INSERT INTO sincronizaciones (token, usuario, datos)
                    VALUES ($1,$2,$3) 
                    RETURNING sincro
                `, [token, usernameLogueadoTablet, persistentes]
            ).fetchUniqueValue()).value;
            var condviv = `
                tt.operativo= $1 
                and asignado = $2
                and tt.operacion='cargar' 
                and (tt.cargado_dm is null or tt.cargado_dm = ${context.be.db.quoteLiteral(token)})
            `;
            const { unidad_analisis: UA_PRINCIPAL, pk_agregada } = (await getUAPrincipal(context.client, OPERATIVO));
            if (persistentes) {
                for (let idEnc in persistentes.respuestas[UA_PRINCIPAL]) {
                    let respuestasUAPrincipal = persistentes.respuestas[UA_PRINCIPAL][idEnc];
                    //TODO AL PARECER ESTÁ RESUELTO, LO DEJO POR LAS DUDAS
                    if (Object.keys(respuestasUAPrincipal).length > 0) {
                        let carga = persistentes.cargas[persistentes.informacionHdr[idEnc].tem.carga];
                        var tarea = persistentes.informacionHdr[idEnc].tarea.tarea;
                        const recepcionista = await recepcionistaDeAutogenerada(context, { operativo: OPERATIVO, idEnc, tarea, carga });
                        if (recepcionista !== null) {
                            // idEnc es la clave (texto) de persistentes.respuestas; las funciones que siguen lo reciben como texto
                            idEnc = String(await persistirEncuestaAutogeneradaEnDM(context, OPERATIVO, carga.carga, idEnc, token, respuestasUAPrincipal, recepcionista, persistentes.idper, modo_dm as ModoDM, cambia_modo_dm));
                        }
                        var puedoGuardarEnTEM = true;
                        var consultaTareasTem = consultaUpdateTareasTemPorDescarga({
                            operativo: OPERATIVO, idEnc, tarea, token, respuestasUAPrincipal,
                            pasaADescargar: cambia_modo_dm || persistentes.idper != idper_logueado_tablet
                        });
                        var queryTareasTem = await context.client.query(consultaTareasTem.sql, consultaTareasTem.params).fetchOneRowIfExists();
                        puedoGuardarEnTEM = queryTareasTem.rowCount == 1;
                        if (puedoGuardarEnTEM) {
                            await guardarEncuestaEnTem(context, OPERATIVO, idEnc, respuestasUAPrincipal, tarea);
                            await registrarPaseTabla(context, OPERATIVO, idEnc, respuestasUAPrincipal);
                        } else {
                            await fs.appendFile('local-recibido-sin-token.txt', JSON.stringify({ now: new Date(), idper: persistentes.idper, idCaso: idEnc, [pk_agregada]: respuestasUAPrincipal }) + '\n\n', 'utf8');
                        }
                    }
                }
            }
            var { row } = await context.client.query(getHdrQuery(condviv, context, UA_PRINCIPAL, permiteGenerarMuestra, idper_logueado_tablet), [OPERATIVO, idper_logueado_tablet]).fetchUniqueRow();
            await context.client.query(
                `update tareas_tem tt
                    set  estado = $4, cargado_dm=$3::text
                    where ${condviv} 
                    returning enc`
                ,
                [OPERATIVO, idper_logueado_tablet, token, ESTADO_POSTERIOR_CARGA]
            ).fetchAll();
            return {
                ...row,
                operativo: OPERATIVO,
                soloLectura: false,
                token,
                num_sincro,
                idper: idper_logueado_tablet,
                cargas: likeAr.createIndex(cargasHdrConFechaDmy(row.cargas).map(carga => ({ ...carga, estado_carga: 'relevamiento' })), 'carga')
            };

        }
    },
    {
        action: 'dm_backup',
        parameters: [
            { name: 'token', typeName: 'text' },
            { name: 'tem', typeName: 'jsonb' },
            { name: 'modo_dm', typeName: 'text' },
        ],
        unlogged: true,
        coreFunction: async function (context: ProcedureContext, parameters: CoreFunctionParameters<{ token: string | null, tem: AnyObject, modo_dm: ModoDM }>) {
            var { be, client } = context;
            const OPERATIVO = await getOperativoActual(context);
            var num_sincro: number = 0;
            var token: string | null = parameters.token;
            if (token == null) {
                return { ok: 'ok:N/T' };
            } else {
                var { rowCount } = await client.query(`select 1 from tokens where token = $1`, [token]).fetchOneRowIfExists();
                if (!rowCount) {
                    return { ok: 'ok:N/T' };
                }
            }
            var { unidad_analisis, pk_agregada } = (await getUAPrincipal(context.client, OPERATIVO));
            if (parameters.tem) {
                for (let backup of likeAr(parameters.tem).array()) {
                    let area = backup.carga.carga;
                    let respuestasRaiz = backup.respuestasRaiz;
                    let idEncDM = backup.forPkRaiz[pk_agregada].toString();
                    let recepcionista = backup.carga.recepcionista;
                    let asignado = backup.idper;
                    if (Number(idEncDM) < 0) {
                        await persistirEncuestaAutogeneradaEnDM(context, OPERATIVO, area, idEncDM, token, respuestasRaiz, recepcionista, asignado, parameters.modo_dm, false);
                    } else {
                        let result = await context.client.query(
                            `update tem
                                set json_backup = $3, fecha_backup = current_timestamp
                                where operativo= $1 and enc = $2 and json_backup is distinct from $4
                                returning 'ok'`
                            ,
                            [OPERATIVO, idEncDM, respuestasRaiz, respuestasRaiz]
                        ).fetchOneRowIfExists();

                    }
                }
            }
            return {
                ok: 'ok'
            };
        }
    },
    {
        action: 'consistir_vivienda',
        parameters: [
            { name: 'operativo', references: 'operativos', typeName: 'text' },
            { name: 'caso', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, parameters: CoreFunctionParameters<{ operativo: IdOperativo, caso: string }>) {
            var { be, client } = context;
            let param_proc = {
                operativo: parameters.operativo,
                id_caso: parameters.caso
            }
            let errMessage: string | null = null;
            let resultado: string | null = null;
            try {
                resultado = await be.procedure.consistir_encuesta.coreFunction(context,
                    param_proc
                );
            } catch (err) {
                var error = unexpected(err);
                errMessage = " consistir_caso. " + error.message;
                console.error(errMessage, error)
            }
            console.log('****** consistir_caso resultado:', resultado)
            return {
                ok: 'ok'
            };
        }

    },
    {
        action: 'dm_rescatar',
        parameters: [
            { name: 'localStorageItem', typeName: 'jsonb' },
            { name: 'localStorageItemKey', typeName: 'text' },
        ],
        unlogged: true,
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ localStorageItemKey: string, localStorageItem: AnyObject }>) {
            var { localStorageItemKey, localStorageItem } = params;
            try {
                console.log(localStorageItem);
                await fs.appendFile('local-rescate.txt', JSON.stringify({ now: new Date(), user: context.username, itemKey: localStorageItemKey, itemData: localStorageItem }) + '\n\n', 'utf8');
                return 'ok';
            } catch (err) {
                console.error('ERROR', expected(err));
                throw err;
            }
        }
    },
    {
        action: 'operativo_get',
        parameters:[],
        unlogged:true,
        coreFunction:async function(context:ProcedureContext, _parameters:CoreFunctionParameters<{}>){
            return getOperativoActual(context)
        }
    },
    {
        action: 'get_random_free_case',
        parameters: [{ name: 'operativo', typeName: 'text' }],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo }>) {
            const minsToExpire = 30;
            const minsSinceBloqued = `date_part('min', age(current_timestamp, fecha_bloqueo))`;
            const enc = await context.client.query(`select enc from tem where operativo=$1 and (libre or ${minsSinceBloqued} > ${minsToExpire}) limit 1;`, [params.operativo]).fetchUniqueValue();
            await context.client.query(`UPDATE tem set libre = false, fecha_bloqueo=current_timestamp where operativo=$1 and enc=$2`, [params.operativo, enc.value]).execute();
            return enc.value;
        }
    },
    {
        action: 'muestra_generar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" },
            { name: 'area', typeName: 'integer', references: "areas" },
            { name: 'dominio', typeName: 'integer', defaultValue: 3 },
            { name: 'cant_encuestas', typeName: 'integer' },
            { name: 'tarea_actual', typeName: 'text', references: 'tareas' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, area: number, dominio: number, cant_encuestas: number, tarea_actual: IdTarea }>) {
            const be = context.be;
            var permiteGenerarMuestra = await getOperativoPermiteGenerarMuestra(context.client, params.operativo);
            if (permiteGenerarMuestra) {
                let totalActual = (await context.client.query(
                    `select count(*) as total
                        from tem
                        where operativo= $1 and area = $2`,
                    [params.operativo, params.area]
                ).fetchUniqueValue()).value;
                for (let i = 1; i < params.cant_encuestas - totalActual; i++) {
                    const enc = await generarNuevoIdEnc(context, params.operativo, params.area, maxAEncPorArea)
                    await generarEncuestaTem(context, params.operativo, enc, params.area, params.dominio, params.tarea_actual);
                }
                await generarTareasTemFaltantes(context, params.operativo);
                return 'ok';
            } else {
                throw Error("el operativo no permite generar muestra");
            }
        }
    },
    {
        action: 'muestra_agregar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" },
            { name: 'area', typeName: 'integer', references: "areas" },
            { name: 'dominio', typeName: 'integer', defaultValue: 3 },
            { name: 'cant_encuestas', typeName: 'integer' },
            { name: 'tarea_actual', typeName: 'text', references: 'tareas' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, area: number, dominio: number, cant_encuestas: number, tarea_actual: IdTarea }>) {
            const be = context.be;
            var permiteGenerarMuestra = await getOperativoPermiteGenerarMuestra(context.client, params.operativo);
            if (permiteGenerarMuestra) {
                for (let i = 1; i <= params.cant_encuestas; i++) {
                    const enc = await generarNuevoIdEnc(context, params.operativo, params.area, maxAEncPorArea)
                    await generarEncuestaTem(context, params.operativo, enc, params.area, params.dominio, params.tarea_actual);
                }
                await generarTareasTemFaltantes(context, params.operativo);
                return 'ok';
            } else {
                throw Error("el operativo no permite generar muestra");
            }
        }
    },
    {
        action: 'encuesta_blanquear_previsualizar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" },
            { name: 'enc', typeName: 'text' },
        ],
        roles: ['coor_proc', 'coor_campo', 'admin'],
        resultOk: 'mostrar_encuesta_a_blanquear_contenido',
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string }>) {
            return await buscarEncuestaEnTem(context, params);
        }
    },
    {
        action: 'encuesta_blanquear',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" },
            { name: 'enc', typeName: 'text' },
        ],
        roles: ['coor_proc', 'subcoor_campo', 'coor_campo', 'admin'],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string }>) {
            var be = context.be;
            var { unidad_analisis, pk_agregada } = (await getUAPrincipal(context.client, params.operativo));
            await context.client.query(
                `delete 
                    from ${be.db.quoteIdent(unidad_analisis)} 
                    where operativo=$1 and ${be.db.quoteIdent(pk_agregada)} = $2
            `, [params.operativo, params.enc]).execute();
        //paso a encu para guardar en historial
            await context.client.query(`
                update tem
                    set 
                        tarea_actual = 'encu'
                    where operativo = $1 and enc = $2 --pk verificada
                    returning *
            `, [params.operativo, params.enc]).fetchUniqueRow();
            await context.client.query(`
                delete 
                    from tareas_tem 
                    where operativo = $1 and enc = $2
            `, [params.operativo, params.enc]).execute();
            await generarTareasTemFaltantes(context, params.operativo);
            //reseteo tem (no se guarda historial porque tarea_actual es null)
            //guardo backup por las dudas
            await context.client.query(`
                update tem
                    set 
                        json_backup = json_encuesta, json_encuesta = null, tarea_actual = null,
                        fecha_modif_encuesta = null, fecha_backup = current_timestamp, modificado = null,
                        resumen_estado = null, resumen_estado_sup = null, supervision_dirigida = null,
                        pase_tabla = null, rea = null, norea = null, rea_sup = null, norea_sup = null
                    where operativo = $1 and enc = $2 --pk verificada
                    returning *
            `, [params.operativo, params.enc]).fetchUniqueRow();
            await context.client.query(`
                delete 
                    from inconsistencias
                    where operativo = $1 and ${be.db.quoteIdent(pk_agregada)} = $2
            `, [params.operativo, params.enc]).execute();
            await context.client.query(`
                delete 
                    from in_con_var
                    where operativo = $1 and pk_integrada->>${be.db.quoteLiteral(pk_agregada)} = $2
            `, [params.operativo, params.enc]).execute();
            await context.client.query(`
                delete 
                    from inconsistencias_ultimas
                    where operativo = $1 and pk_integrada->>${be.db.quoteLiteral(pk_agregada)} = $2
            `, [params.operativo, params.enc]).execute();
            return `la encuesta ${params.enc} se blanqueó correctamente`;
        }
    },
    {
        action: 'encuesta_borrar_previsualizar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" },
            { name: 'enc', typeName: 'text' },
        ],
        roles:['coor_proc','subcoor_campo','coor_campo','admin'],
        resultOk:'mostrar_encuesta_a_borrar',
        coreFunction:async function(context:ProcedureContext, params:CoreFunctionParameters<{operativo: IdOperativo, enc: string}>){
            return await buscarEncuestaEnTem(context,params);
        }
    },
    {
        action: 'encuesta_borrar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" },
            { name: 'enc', typeName: 'text' },
        ],
        roles: ['coor_proc', 'subcoor_campo', 'coor_campo', 'admin'],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string }>) {
            var be = context.be;
            var permite_generar_muestra = await getOperativoPermiteGenerarMuestra(context.client, params.operativo);
            if (permite_generar_muestra) {
                var { unidad_analisis, pk_agregada } = (await getUAPrincipal(context.client, params.operativo));
                const { casoTem } = await buscarEncuestaEnTem(context, params);
                await context.client.query(`
                    insert into 
                        tem_borradas (operativo, enc, cuando, area, cluster, dominio, tarea_actual, json_encuesta, token_autogenerado_dm, enc_autogenerado_dm, enc_autogenerado_dm_capa, proie)
                        values ($1,$2,current_timestamp,$3,$4,$5,$6,$7,$8,$9,$10,$11)
                        returning *
                    `, [
                    casoTem.operativo,
                    casoTem.enc,
                    casoTem.area,
                    casoTem.cluster,
                    casoTem.dominio,
                    casoTem.tarea_actual,
                    casoTem.json_encuesta,
                    casoTem.token_autogenerado_dm,
                    casoTem.enc_autogenerado_dm,
                    casoTem.enc_autogenerado_dm_capa,
                    casoTem.proie
                ]).fetchUniqueRow();
                await context.client.query(
                    `delete 
                        from ${be.db.quoteIdent(unidad_analisis)} 
                        where operativo=$1 and ${be.db.quoteIdent(pk_agregada)} = $2
                `, [params.operativo, params.enc]).execute();
                await context.client.query(`
                    delete 
                        from tareas_tem 
                        where operativo = $1 and enc = $2
                        returning *
                `, [params.operativo, params.enc]).fetchAll();
                await context.client.query(`
                    delete 
                        from tem
                        where operativo = $1 and enc = $2 --pk verificada
                        returning *
                `, [params.operativo, params.enc]).fetchUniqueRow();
                await context.client.query(`
                    delete 
                        from historial_tem
                        where operativo = $1 and enc = $2 --pk verificada
                `, [params.operativo, params.enc]).execute();
                await context.client.query(`
                    delete 
                        from inconsistencias
                        where operativo = $1 and ${be.db.quoteIdent(pk_agregada)} = $2
                `, [params.operativo, params.enc]).execute();
                await context.client.query(`
                    delete 
                        from in_con_var
                        where operativo = $1 and pk_integrada->>${be.db.quoteLiteral(pk_agregada)} = $2
                `, [params.operativo, params.enc]).execute();
                await context.client.query(`
                    delete 
                        from inconsistencias_ultimas
                        where operativo = $1 and pk_integrada->>${be.db.quoteLiteral(pk_agregada)} = $2
                `, [params.operativo, params.enc]).execute();
                return `la encuesta ${params.enc} se borró correctamente`;
            } else {
                throw Error('no se puede borrar la encuesta porque el operativo tiene muestra estática');
            }
        }
    },
    {
        action: 'encuestas_capacitacion_borrar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" }
        ],
        roles: ['admin'],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo }>) {
            var be = context.be;
            var permite_generar_muestra = await getOperativoPermiteGenerarMuestra(context.client, params.operativo);
            if (permite_generar_muestra) {
                const encsABorrar = (await context.client.query(
                    `select * 
                        from tem
                        where operativo=$1 and enc_autogenerado_dm_capa is not null
                `, [params.operativo]).fetchAll()).rows;
                for (let row of encsABorrar) {
                    await be.procedure.encuesta_borrar.coreFunction(context, { operativo: params.operativo, enc: row.enc })
                }
                return 'se borraron las encuestas de capacitación';
            } else {
                throw Error('no se puede borrar la encuesta porque el operativo tiene muestra estática');
            }
        }
    },
    {
        action: 'accion_tareas_tem_ejecutar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'condicion', typeName: 'text' },
            { name: 'accion', typeName: 'jsonb' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string, condicion: string, accion: EstadoAccion }>) {
            var be = context.be;
            var accion = params.accion as EstadoAccion;
            var cumple: boolean = (await context.client.query(
                `select accion_cumple_condicion($5, $6, $7, $8, (
                    select condicion 
                      from estados_acciones 
                      where operativo = $1 and estado = $2 and eaccion = $3 and estado_destino = $4
                )
            )`, [
                params.operativo,
                accion.estado,
                accion.eaccion,
                accion.estado_destino,
                params.operativo,
                accion.estado,
                params.enc,
                accion.eaccion,
            ]).fetchUniqueValue()).value;
            if (!cumple) {
                throw Error(`No se pudo ejecutar la acción, no se cumple la condición "${params.condicion}" o bien el estado está desactualizado, refresque la grilla.`)
            }

            var result = await context.client.query(`
                UPDATE tareas_tem 
                    set estado = $4
                    where operativo=$1 
                        and enc=$2 
                        and tarea = $3
                    returning *`,
                [
                    params.operativo,
                    params.enc,
                    params.tarea,
                    accion.estado_destino
                ]
            ).fetchUniqueRow();
            if (accion.nombre_procedure) {
                if (be.procedure[accion.nombre_procedure]) {
                    await be.procedure[accion.nombre_procedure].coreFunction(context, params)
                } else {
                    throw Error(`No existe el procedure "${accion.nombre_procedure}" definido en la tabla "estados_acciones" para el
                    operativo: ${accion.operativo}, estado: ${accion.estado}, eaccion: ${accion.eaccion}.`)
                }
            }
            // BUSCO PASE DE TAREA
            var tareaSiguiente = (await context.client.query(
                `select *
                    from tareas_proximas
                    where 
                        operativo = $1 and 
                        tarea = $2 and estado = $3 and 
                        tarea_cumple_condicion($4, $5, $6, $7, condicion)
                    order by orden
                    limit 1`
                , [
                    params.operativo,
                    params.tarea,
                    accion.estado_destino,
                    params.operativo,
                    params.tarea,
                    accion.estado_destino,
                    params.enc
                ]).fetchOneRowIfExists()).row;
            if (tareaSiguiente) {
                await context.client.query(`
                    update tem
                        set tarea_actual = $3
                        where operativo = $1 and enc = $2
                        returning *`
                    , [params.operativo, params.enc, tareaSiguiente.tarea_destino]
                ).fetchUniqueRow();
                let autoAsignado = tareaSiguiente.registra_recepcionista ? context.user.idper : null;
                let q = context.be.db.quoteLiteral;
                await context.client.query(`
                    update tareas_tem
                        set ts_entrada = current_timestamp, adelantar = null, estado = $4
                            ${autoAsignado ?
                        ", recepcionista=" + q(autoAsignado)
                        : ""}
                        where operativo = $1 and enc = $2 and tarea = $3
                        returning *`
                    , [params.operativo, params.enc, tareaSiguiente.tarea_destino, tareaSiguiente.estado_destino]
                ).fetchUniqueRow();
                if (tareaSiguiente.nombre_procedure) {
                    await be.procedure[tareaSiguiente.nombre_procedure].coreFunction(context, params);
                }
            }
            // FIN PASE DE TAREA
            return "ok";
        }
    },
    {
        action: 'encuesta_carga_preparar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set operacion = $4
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc, OPERACION_PREPARAR_CARGA])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_disponibilizar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set asignado = null
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_no_cargar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set operacion = null
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_descarga_preparar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set operacion = $4
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc, OPERACION_PREPARAR_DESCARGA])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_no_descargar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set operacion = 'cargar'
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_analizar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            var be = context.be;
            await be.procedure.consistir_encuesta.coreFunction(context, { operativo: params.operativo, id_caso: params.enc })
            return 'ok';
        }
    },
    {
        action: 'inconsistencias_encuesta_controlar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            var cantidad: number = (await context.client.query(`
                select count(*) as cumple
                    from inconsistencias i 
                        join consistencias c using (operativo, consistencia) 
                        join momentos_consistencia mc using (operativo, momento)
                    where 
                        operativo = $1 and 
                        vivienda = $2 and 
                        momento_consistencia_cumple_condicion(
                            mc.operativo,
                            i.vivienda,
                            $3, 
                            (select condicion from momentos_consistencia where operativo = mc.operativo and momento = mc.momento)
                        ) and
                        i.justificacion is null`,
                [params.operativo, params.enc, context.username])
                .fetchUniqueValue()).value
            if (cantidad) {
                throw Error(`no se puede verificar la tarea porque hay inconsistencias, por favor resuélvalas o justifíquelas en caso de ser necesario.`)
            }
            return 'ok';
        }
    },
    {
        action: 'encuesta_verificar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            var be = context.be;
            await be.procedure.inconsistencias_encuesta_controlar.coreFunction(context, params);
            await context.client.query(`
                UPDATE tareas_tem
                    set verificado = '1'
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_no_verificar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set verificado = null
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_cerrar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set verificado = '1', asignado = $4
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc, context.user.idper])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_desverificar_excepcional',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'motivo', typeName: 'text' },
        ],
        roles: ['subcoor_campo', 'coor_campo', 'coor_proc', 'procesamiento', 'admin'],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, motivo: string }>) {
            return await encuestaDesverificarExcepcional(context, params);
        }
    },
    {
        action: 'encuesta_no_cerrar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, tarea: string, enc: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set verificado = null
                    where operativo=$1 and tarea= $2 and enc=$3
                    returning *`,
                [params.operativo, params.tarea, params.enc])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_supervisar_presencial',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            await context.client.query(`
                UPDATE tem
                    set tarea_actual = $3, supervision_dirigida = $4
                    where operativo=$1 and enc=$2
                    returning *`,
                [params.operativo, params.enc, 'supe', 1])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_supervisar_telefonica',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            await context.client.query(`
                UPDATE tem
                    set tarea_actual = $3, supervision_dirigida = $4
                    where operativo=$1 and enc=$2
                    returning *`,
                [params.operativo, params.enc, 'supe', 2])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_no_supervisar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            await context.client.query(`
                UPDATE tem
                    set tarea_actual = $3, supervision_dirigida = null
                    where operativo=$1 and enc=$2
                    returning *`,
                [params.operativo, params.enc, 'finc'])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_pasar_a_anac',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set estado = 'CC'
                    where operativo=$1 and enc=$2 and tarea in ($3,$4) --quiero pasar las 2 tareas a CC
                `,
                [params.operativo, params.enc, 'anac', 'proc'])
                .execute();
            await context.client.query(`
                UPDATE tem
                    set tarea_actual = $3
                    where operativo=$1 and enc=$2
                    returning *`,
                [params.operativo, params.enc, 'anac'])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_no_pasar_a_anac',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            await context.client.query(`
                UPDATE tareas_tem
                    set estado = 'A'
                    where operativo=$1 and enc=$2 and tarea= $3
                    returning *`,
                [params.operativo, params.enc, 'proc'])
                .fetchUniqueRow();
            await context.client.query(`
                UPDATE tareas_tem
                    set estado = '0D'
                    where operativo=$1 and enc=$2 and tarea= $3
                    returning *`,
                [params.operativo, params.enc, 'anac'])
                .fetchUniqueRow();
            await context.client.query(`
                UPDATE tem
                    set tarea_actual = $3
                    where operativo=$1 and enc=$2
                    returning *`,
                [params.operativo, params.enc, 'proc'])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_devolver_proc_desde_anac',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            var be = context.be;
            await be.procedure.encuesta_verificar.coreFunction(context, params);
            await context.client.query(`
                UPDATE tareas_tem
                    set estado = 'A'
                    where operativo=$1 and enc=$2 and tarea= $3
                    returning *`,
                [params.operativo, params.enc, 'proc'])
                .fetchUniqueRow();
            await context.client.query(`
                UPDATE tem
                    set tarea_actual = $3
                    where operativo=$1 and enc=$2
                    returning *`,
                [params.operativo, params.enc, 'proc'])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_no_devolver_proc_desde_anac',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            var be = context.be;
            await context.client.query(`
                UPDATE tareas_tem
                    set estado = 'CC'
                    where operativo=$1 and enc=$2 and tarea in ($3,$4) --quiero pasar las 2 tareas a CC
                `,
                [params.operativo, params.enc, 'anac', 'proc'])
                .execute();
            await be.procedure.encuesta_no_verificar.coreFunction(context, params);
            return 'ok';
        }
    },
    {
        action: 'encuesta_recuperar_desde_anac',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            var be = context.be;
            var { operativo, enc, tarea } = params;
            await be.procedure.encuesta_verificar.coreFunction(context, params);
            await context.client.query(`
                update tem 
                    set tarea_actual = $3
                    where operativo = $1 and enc = $2
                    returning *`,
                [operativo, enc, 'recu'])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_no_recuperar_desde_anac',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea: string }>) {
            var be = context.be;
            var { operativo, enc, tarea } = params;
            await context.client.query(`
                update tem 
                    set tarea_actual = $4
                    where operativo = $1 and enc = $2 and tarea_actual = $3
                    returning *`,
                [operativo, enc, 'recu', 'anac'])
                .fetchUniqueRow();
            await be.procedure.encuesta_no_verificar.coreFunction(context, params);
            return 'ok';
        }
    },
    {
        action: 'encuesta_forzar_tarea',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
            { name: 'tarea_actual', typeName: 'text' },
            { name: 'tarea_nueva', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string, tarea_actual: string, tarea_nueva: string }>) {
            var { operativo, enc, tarea_actual, tarea_nueva } = params;
            await context.client.query(`
                update tem 
                    set tarea_actual = $4
                    where operativo = $1 and enc = $2 and tarea_actual = $3
                    returning *`,
                [operativo, enc, tarea_actual, tarea_nueva])
                .fetchUniqueRow();
            await context.client.query(`
                update tareas_tem 
                    set estado = 'V' 
                    where operativo = $1 and enc = $2 and tarea = $3
                    returning *`,
                [operativo, enc, tarea_actual])
                .fetchUniqueRow();
            await context.client.query(`
                update tareas_tem 
                    set estado = '0D'
                    where operativo = $1 and enc = $2 and tarea = $3
                    returning *`,
                [operativo, enc, tarea_nueva])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuesta_habilitar_deshabilitar',
        parameters: [
            { name: 'operativo', typeName: 'text' },
            { name: 'enc', typeName: 'text' },
        ],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, enc: string }>) {
            await context.client.query(`
                UPDATE tem
                    set habilitada = not habilitada
                    where operativo=$1 and enc=$2
                    returning *`,
                [params.operativo, params.enc])
                .fetchUniqueRow();
            return 'ok';
        }
    },
    {
        action: 'encuestas_procesamiento_pasar',
        parameters: [],
        coreFunction:async function(context:ProcedureContext, _params:CoreFunctionParameters<{}>){
            return await pasarEncuestasAProie(context.client);
        }
    },
    {
        action: 'intercambiar_encuestas',
        parameters: [
            { name: 'enc1', references: 'tem', typeName: 'text' },
            { name: 'cantHog1', typeName: 'integer' },
            { name: 'enc2', typeName: 'text' },
            { name: 'cantHog2', typeName: 'integer' },
            { name: 'paso', typeName: 'integer' },
            { name: 'confirma', typeName: 'boolean', defaultValue: false, label: 'Confirma intercambio de los datos entre las encuestas? ' },
        ],
        roles: ['coor_proc', 'procesamiento', 'admin'],
        progress: true,
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<any>) {
            /**
             * Para controlar:
             * - que las hogares, personas, etc estén intercambiadas 
             *  * tanto en el json
             *  * como en las TDs
             * - cosas que se calculan por la app? cuales? (resumen_estado, rea y norea)
             */

            if (!params.confirma) {
                throw new Error('No confirmó intercambio')
            }
            if (!params.enc1 || !params.enc2) {
                throw new Error('Error, Falta ingresar un numero de encuesta!');
            }
            if (params.enc1 == params.enc2) {
                throw new Error('Error, enc1 y enc2 deben ser distintos!');
            }
            if (!params.cantHog1) {
                throw new Error('Error, Cantidad de Hogares de enc1, no esta ingresado!');
            }
            if (!params.cantHog2) {
                throw new Error('Error, Cantidad de Hogares de enc2, no esta ingresado!');
            }
            // CONTROLAR QUE NINGUNA DE LAS 2 encuestas ESTE CARGADA, ABIERTA FALTA
            const OPERATIVO = await getOperativoActual(context);
            var { unidad_analisis, pk_agregada } = (await getUAPrincipal(context.client, OPERATIVO));
            const cant_hogs = (await context.client.query(`
                select vivienda, count(*)nh from hogares where operativo=$1 and (vivienda=$2 or vivienda=$3)
                group by vivienda order by vivienda
                `, [OPERATIVO, params.enc1, params.enc2]).fetchAll()).rows;

            var param_nh = [params.cantHog1, params.cantHog2];
            cant_hogs.forEach((xe, i) => {
                if (param_nh[i] !== xe.nh) {
                    const xmens = `Error, no coincide la cantidad de hogares de enc${i + 1}`;
                    throw new Error(xmens);
                };
            });

            var regEnc = (await context.client.query(`
            select enc, tarea_actual, json_encuesta from tem where operativo=$1 and (enc =$2 or enc=$3) order by enc
            `, [OPERATIVO, params.enc1, params.enc2]).fetchAll()).rows;

            if (regEnc.length != 2) {
                throw new Error('Error, No se encontraron 2 encuestas')
            } else {
                // limpia las TDs  
                let [enc1, enc2] = [regEnc[0], regEnc[1]]
                if (params.paso == 1) {
                    await context.client.query(
                        `delete from ${context.be.db.quoteIdent(unidad_analisis)} where operativo=$1 and (vivienda=$2 OR vivienda=$3)`
                        , [OPERATIVO, enc1.enc, enc2.enc]
                    ).execute();
                }
                else if (params.paso == 2) {
                    //simula guardado
                    await simularGuardadoDeEncuestaDesdeAppEscritorio(context, OPERATIVO, enc1.enc, enc1.tarea_actual, enc2.json_encuesta)
                    await simularGuardadoDeEncuestaDesdeAppEscritorio(context, OPERATIVO, enc2.enc, enc2.tarea_actual, enc1.json_encuesta)
                }
            }
            return (`Listo paso ${params.paso}. Intercambio realizado entre las encuestas  ${params.enc1} y ${params.enc2}. Por favor consista la encuesta`)
        }
    },
    {
        action: 'encuestador_dms_mostrar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" },
            { name: 'encuestador', typeName: 'text' },
        ],
        roles: ['coor_proc', 'coor_campo', 'admin'],
        resultOk: 'mostrar_encuestas_a_blanquear',
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, encuestador: string }>) {
            var result = await context.client.query(`
                select *
                    from tareas_tem
                    where operativo=$1 and asignado = $2 and cargado_dm is not null
                    order by cargado_dm
                `,
                [params.operativo, params.encuestador])
                .fetchAll();
            if (result.rowCount == 0) {
                throw Error(`No se encontraron encuestas cargadas en un DM para el operativo ${params.operativo}, encuestador ${params.encuestador}`)
            }
            return { rows: result.rows, operativo: params.operativo };
        }
    },
    {
        action: 'dm_blanquear',
        parameters: [
            { name: 'operativo', typeName: 'text', references: "operativos" },
            { name: 'token', typeName: 'text' },
        ],
        roles: ['coor_proc', 'coor_campo', 'admin'],
        coreFunction: async function (context: ProcedureContext, params: CoreFunctionParameters<{ operativo: IdOperativo, token: string }>) {
            var be = context.be;
            let tareasTemResult = await context.client.query(`
                UPDATE tareas_tem
                    set cargado_dm = null, operacion = $3, estado = $4
                    where operativo=$1 and cargado_dm = $2
                    returning *`,
                [params.operativo, params.token, OPERACION_PREPARAR_DESCARGA, ESTADO_POSTERIOR_DESCARGA])
                .fetchAll();
            if (tareasTemResult.rowCount == 0) {
                throw error('No se blanqueó ninguna encuesta')
            }
            for (let tt of tareasTemResult.rows) {
                tt.result_blanqueo = `enc ${tt.enc} se blanqueó correctamente.`;
                let resultBackup = await context.client.query(`
                    UPDATE tem
                        set json_encuesta = json_backup, fecha_modif_encuesta = fecha_backup
                        where operativo=$1 and enc=$2 and fecha_backup > coalesce(fecha_modif_encuesta, '1900-01-01') and json_backup is not null
                        returning *`,
                    [tt.operativo, tt.enc])
                    .fetchOneRowIfExists();
                if (resultBackup.rowCount) {
                    tt.result_blanqueo += ` Se restableció el backup con fecha ${resultBackup.row.fecha_backup.toYmdHms()}.`
                    var { params: queryParams, setters } = getSettersAndParametersForReaNoReaResumenEstado({
                        tarea: tt.tarea,
                        respuestasUAPrincipal: resultBackup.row.json_encuesta,
                        setters: [],
                        params: [tt.operativo, tt.enc, tt.tarea],
                        destino: 'tareas_tem'
                    })
                    await context.client.query(
                        `update tareas_tem
                            set ${setters.join(',')}
                            where operativo= $1 and enc = $2 and tarea = $3
                            returning 'ok'`
                        ,
                        queryParams
                    ).fetchUniqueRow();
                    await simularGuardadoDeEncuestaDesdeAppEscritorio(context, resultBackup.row.operativo, resultBackup.row.enc, tt.tarea, resultBackup.row.json_encuesta)
                }
            }
            return tareasTemResult.rows;
        }
    },
    {
        action: 'modo_dm_defecto_obtener',
        parameters: [
        ],
        unlogged: true,
        coreFunction: async function (context: ProcedureContext, _parameters: CoreFunctionParameters<{}>) {
            const { client } = context;
            const modoDmDefecto = (await (client.query(`select modo_dm_defecto from parametros where unico_registro`, []).fetchUniqueValue())).value;
            return modoDmDefecto;
        }
    }, {
        action: 'modo_app_get',
        parameters: [],
        unlogged: true,
        coreFunction: async function (context: ProcedureContext, _parameters: CoreFunctionParameters<{}>) {
            const { be } = context;
            return getModoByPolicy(be);
        }
    }, {
        // la ayuda en línea que le corresponde al usuario según su rol, sus permisos y el modo (ver docs/ayuda-online.md)
        action: 'ayuda_traer',
        parameters: [],
        coreFunction: async function (context: ProcedureContext, _parameters: CoreFunctionParameters<{}>): Promise<AyudaParaUsuario> {
            const { be } = context;
            const quien = quienConsultaAyuda(context);
            const temas = temasVisibles(be.caches.ayuda, quien);
            return {
                rol: quien.rol,
                modo: quien.modo,
                temas: temas.map(tema => ({ id: tema.id, titulo: tema.titulo, html: tema.html })),
                menu: menuConAyuda(be.getMenu(context).menu, temas),
            };
        }
    },
    {
        // el tablero de inicio (ver tableroParaUsuario)
        action: 'tablero_traer',
        parameters: [],
        coreFunction: async function (context: ProcedureContext, _parameters: CoreFunctionParameters<{}>): Promise<TableroParaUsuario> {
            return tableroParaUsuario(context);
        }
    },
    {
        action: 'operativo_migrar',
        parameters: [
            { name: 'operativo_origen', typeName: 'text', references: 'operativos' },
            { name: 'operativo_destino', typeName: 'text' },
            { name: 'schema_name', typeName: 'text', label: 'nombre de schema' },
        ],
        resultOk: 'download_sql',
        proceedLabel: 'migrar',
        roles: ['admin'],
        coreFunction: async function (context: ProcedureContext, params: { operativo_origen: string, operativo_destino: string, schema_name: string }) {
            return operativoMigrarSql(context, params);
        }
    },
    {
        action: 'encuesta_capa_a_prod_pasar',
        parameters: [
            { name: 'operativo', typeName: 'text', references: 'operativos' },
            { name: 'enc', typeName: 'text' },
        ],
        roles: ['admin'],
        coreFunction: async function (context: ProcedureContext, parameters: CoreFunctionParameters<{ operativo: IdOperativo, enc: string }>) {
            (await context.client.query(
                `update tem
                    set enc_autogenerado_dm = enc_autogenerado_dm_capa, enc_autogenerado_dm_capa = null
                    where operativo = $1 and enc = $2 and enc_autogenerado_dm_capa is not null
                    returning *`,
                [parameters.operativo, parameters.enc]
            ).fetchUniqueRow()).row;

            return `se movió la encuesta ${parameters.enc} a producción`;
        }
    }
];