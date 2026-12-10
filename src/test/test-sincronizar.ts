import { describe, it } from 'mocha';

import assert = require('node:assert');

import { ClienteParaRecepcionista, ProceduresDmEncu, recepcionistaDeAutogenerada } from '../server/procedures-dmencu';
import type { ParametroSql } from '../server/setters-rea-no-rea';
import type { ProcedureContext } from '../server/types-dmencu';
import type { IdOperativo, IdTarea, ResultadoResumen } from '../unlogged/tipos';
import { contextoDelRol, crearAppParaTests } from './app-para-tests';

const OPERATIVO = 'etoi211' as IdOperativo;
const RECU = 'recu' as IdTarea;
const AREA = 214;

// cliente que devuelve el recepcionista de tareas_areas y registra con qué parámetros se lo pidieron
function clienteConTareasAreas(recepcionista: string | null) {
    var consultas: ParametroSql[][] = [];
    var client: ClienteParaRecepcionista = {
        query(_sql: string, params: ParametroSql[]) {
            consultas.push(params);
            return { fetchUniqueValue: async () => ({ value: recepcionista }) };
        }
    };
    return { client, consultas };
}

type Consulta = { sql: string, params: ParametroSql[] };
type Fila = { [columna: string]: ParametroSql | object[] };

// Excepción de tipado, sólo para este test: el contexto simulado tiene nada más que lo que usa dm_sincronizar,
// no es un ProcedureContext completo (su client es una clase de pg-promise-strict).
function esContextoSuficiente(context: object): context is ProcedureContext {
    return 'be' in context && 'client' in context;
}

// ejecuta dm_sincronizar completo con una encuesta que vuelve del dispositivo, sin recepcionista en la carga.
// La base se simula respondiendo cada consulta según su texto; devuelve las consultas que hizo el procedimiento.
async function sincronizar(opts: { idEnc: string, recepcionistaEnTareasAreas: string | null }) {
    var consultas: Consulta[] = [];
    var client = {
        query(sql: string, params: ParametroSql[] = []) {
            consultas.push({ sql, params });
            var valor: ParametroSql =
                /from parametros/.test(sql) ? OPERATIVO :
                /select permite_generar_muestra/.test(sql) ? true :
                /select recepcionista\s+from tareas_areas/.test(sql) ? opts.recepcionistaEnTareasAreas :
                /obtener_siguiente_contador_area/.test(sql) ? 7 :
                'x';
            var fila: Fila =
                /from unidad_analisis/.test(sql) ? { unidad_analisis: 'viviendas', pk_agregada: 'vivienda' } :
                /from tareas\s+where es_inicial/.test(sql) ? { tarea: 'encu' } :
                /as "informacionHdr"/.test(sql) ? { cargas: [] } :
                {};
            // la encuesta autogenerada todavía no está en la tem
            var filasAfectadas = /UPDATE tem\s+set \(json_backup/.test(sql) ? 0 : 1;
            return {
                fetchUniqueValue: async () => ({ value: valor }),
                fetchUniqueRow: async () => ({ row: fila, rowCount: 1 }),
                fetchOneRowIfExists: async () => ({ row: fila, rowCount: filasAfectadas }),
                fetchAll: async () => ({ rows: [], rowCount: 0 }),
                execute: async () => ({}),
            };
        }
    };
    var be = crearAppParaTests('web');
    be.procedure = { caso_guardar: { action: 'caso_guardar', parameters: [], coreFunction: async () => 'ok' } };
    var context: object = { ...contextoDelRol(be, 'encuestador'), client };
    assert.ok(esContextoSuficiente(context));
    var respuestas: ResultadoResumen = {
        resumenEstado: 'ok', codRea: 1, codNoRea: null,
        resumenEstadoSup: 'vacio', codReaSup: null, codNoReaSup: null,
    };
    var dmSincronizar = ProceduresDmEncu.find(procedimiento => procedimiento.action == 'dm_sincronizar');
    assert.ok(dmSincronizar);
    await dmSincronizar.coreFunction(context, {
        persistentes: {
            token: 'token-dm-1',
            idper: 'PER1',
            respuestas: { viviendas: { [opts.idEnc]: respuestas } },
            informacionHdr: { [opts.idEnc]: { tem: { carga: AREA }, tarea: { tarea: RECU } } },
            cargas: { [AREA]: { carga: AREA } },
        },
        modo_dm: 'produc',
        cambia_modo_dm: false,
        idper_logueado_tablet: 'PER1',
    });
    return consultas;
}

describe('recepcionista al sincronizar', function () {
    it('no exige recepcionista en tareas_areas para una encuesta que ya existe', async function () {
        var { client, consultas } = clienteConTareasAreas(null);
        var recepcionista = await recepcionistaDeAutogenerada({ client }, {
            operativo: OPERATIVO, idEnc: '214031', tarea: RECU, carga: { carga: AREA }
        });
        assert.strictEqual(recepcionista, null);
        assert.deepStrictEqual(consultas, []);
    });
    it('toma el recepcionista de la carga para una encuesta generada en el dispositivo', async function () {
        var { client } = clienteConTareasAreas(null);
        var recepcionista = await recepcionistaDeAutogenerada({ client }, {
            operativo: OPERATIVO, idEnc: '-1', tarea: RECU, carga: { carga: AREA, recepcionista: 'PER1' }
        });
        assert.strictEqual(recepcionista, 'PER1');
    });
    it('si la carga no lo trae lo busca en tareas_areas', async function () {
        var { client, consultas } = clienteConTareasAreas('PER2');
        var recepcionista = await recepcionistaDeAutogenerada({ client }, {
            operativo: OPERATIVO, idEnc: '-1', tarea: RECU, carga: { carga: AREA }
        });
        assert.strictEqual(recepcionista, 'PER2');
        assert.deepStrictEqual(consultas, [[OPERATIVO, RECU, AREA]]);
    });
    it('da error si una encuesta generada en el dispositivo no tiene recepcionista', async function () {
        var { client } = clienteConTareasAreas(null);
        await assert.rejects(
            recepcionistaDeAutogenerada({ client }, {
                operativo: OPERATIVO, idEnc: '-1', tarea: RECU, carga: { carga: AREA, recepcionista: null }
            }),
            /no se definió un recepcionista .* tarea recu, área 214/
        );
    });
});

describe('dm_sincronizar', function () {
    it('graba una encuesta que ya existe aunque no haya recepcionista en la carga ni en tareas_areas', async function () {
        var consultas = await sincronizar({ idEnc: '214031', recepcionistaEnTareasAreas: null });
        var descarga = consultas.find(consulta => /update tareas_tem\s+set estado = 'D'/.test(consulta.sql));
        assert.deepStrictEqual(descarga?.params.slice(0, 4), [OPERATIVO, '214031', RECU, 'token-dm-1']);
        assert.ok(consultas.some(consulta => /update tem\s+set json_encuesta/.test(consulta.sql)), 'no grabó la encuesta en la tem');
        assert.ok(!consultas.some(consulta => /set recepcionista/.test(consulta.sql)), 'no tiene que modificar el recepcionista');
    });
    it('da de alta una encuesta generada en el dispositivo con el recepcionista de tareas_areas', async function () {
        var consultas = await sincronizar({ idEnc: '-1', recepcionistaEnTareasAreas: 'PER2' });
        var asignacion = consultas.find(consulta => /set recepcionista/.test(consulta.sql));
        assert.deepStrictEqual(asignacion?.params, [OPERATIVO, '214007', 'encu', 'PER2', 'PER1']);
    });
});
