import { getImportLogErrors, ImportStepLog, parseImportStepLog } from './ImportLogParser';

const crlf = (lines: string[]) => lines.join('\r\n') + '\r\n';

// SAP_BASIS 700 SP12, non-Unicode: generation of a program using 7.40 syntax
const NSP_GENERATION = crlf([
    '1 ETP199X######################################',
    '1 ETP156 GENERATION OF REPORTS AND DYNPROS',
    '1 ETP101 transport order     : "NSPK900007"',
    '1 ETP102 system              : "NSP"',
    '1 ETP108 tp path             : "tp"',
    '1 ETP109 version and release : "370.01.01" "700"',
    '1 ETP198 ',
    '1 EPU141 Generation of programs and screens for transport request "NSPK900007"',
    '4 EPU142      on application server "SAPSERVER"',
    '1 EPU143 Only generates programs with LOAD versions',
    '1 EPU145 Start on "15.01.08" at "18:34:06"',
    '1 EPU144 -------------------------------------------------------------------------',
    '2 EPU146XGeneration of the transported programs',
    '2 EPU144 -------------------------------------------------------------------------',
    '2EEPU161 Program "ZTRM_DEPENDANT": Syntax error in line "000008"',
    '2EEPU164 "Field \'GET_DEPENDENCY_TEXT(\' is unknown. It is nei""ther in one of the specified tables nor defined by"',
    '4 EPU153 Database COMMIT executed',
    '1 EPU149 Ended on "15.01.08" at "18:34:06"',
    '1 ETP156 GENERATION OF REPORTS AND DYNPROS',
    '1 ETP110 end date and time   : "20080115183406"',
    '1 ETP111 exit code           : "8"',
    '1 ETP199 ######################################'
]);

// Recent release: generation with includes; a text split at a space loses it (tp trims the chunks)
const S4_GENERATION = crlf([
    '1 ETP199X######################################',
    '1 ETP156 GENERATION - SYNTAX CHECK - PACKAGE CHECK',
    '1 ETP101 transport order     : "DEVK900001"',
    '1 ETP109 version and release : "381.701.08 (Patch level:100)" "916"',
    '3 EPU165 Program "ZCL_DEMO_OK===================CP" successfully generated',
    '2EEPU163 Program "ZCL_DEMO_A====================CP", Include "ZCL_DEMO_A====================CM002": Syntax error in line "000074"',
    '2EEPU164 "The formal parameter \'E_COUNT\' does not exist."" "',
    '2EEPU163 Program "ZCL_DEMO_B====================CP", Include "ZCL_DEMO_B====================CM004": Syntax error in line "000013"',
    '2EEPU164 "\'LR_EXCEL_DATA->MATNR\' is not type-compatible with""formal parameter \'I_MATNR\'."',
    '1 ETP110 end date and time   : "20261126105155"',
    '1 ETP111 exit code           : "8"',
    '1 ETP199 ######################################'
]);

// Recent release: DDIC activation, with the newer message class lines and repeated messages
const S4_ACTIVATION = crlf([
    '1 ETP199X######################################',
    '1 ETP155 ACTIVATION OF DD-OBJECTS',
    'A3 EDDACT 067 Starting in-memory activation',
    'A2WEDDACT_MASS_ACTIVATIO 111 Activation of DDIC type "DO" is currently not supported.',
    '2WEDO549 "DDL Source" "ZDEMO_OTHER" was activated (warning for the dependent tables)',
    'A3EESDDL_PARSER_MSG 004 The data source \'"ZDEMO_SOURCE"\' does not exist or is not active',
    '1EEDO519X"DDL Source" "ZDEMO_VIEW" could not be activated',
    '1EEDO519X"DDL Source" "ZDEMO_VIEW" could not be activated',
    '1 ETP111 exit code           : "8"',
    '1 ETP199 ######################################'
]);

describe('ImportLogParser', () => {
    test('reads the error lines of a 7.00 generation log, joining the syntax error text to its program line', () => {
        expect(parseImportStepLog(NSP_GENERATION)).toEqual({
            exitCode: 8,
            errors: ['Program "ZTRM_DEPENDANT": Syntax error in line "000008": Field \'GET_DEPENDENCY_TEXT(\' is unknown. It is neither in one of the specified tables nor defined by']
        });
    });

    test('joins the text chunks of a recent release as they are', () => {
        expect(parseImportStepLog(S4_GENERATION).errors).toEqual([
            'Program "ZCL_DEMO_A====================CP", Include "ZCL_DEMO_A====================CM002": Syntax error in line "000074": The formal parameter \'E_COUNT\' does not exist.',
            'Program "ZCL_DEMO_B====================CP", Include "ZCL_DEMO_B====================CM004": Syntax error in line "000013": \'LR_EXCEL_DATA->MATNR\' is not type-compatible withformal parameter \'I_MATNR\'.'
        ]);
    });

    test('reads the message class lines of a recent activation log, without warnings or repetitions', () => {
        expect(parseImportStepLog(S4_ACTIVATION)).toEqual({
            exitCode: 8,
            errors: [
                'The data source \'"ZDEMO_SOURCE"\' does not exist or is not active',
                '"DDL Source" "ZDEMO_VIEW" could not be activated'
            ]
        });
    });

    test('reads only the last run of a step log', () => {
        const rerun = crlf([
            '1 ETP199X######################################',
            '1 ETP156 GENERATION OF REPORTS AND DYNPROS',
            '1 ETP111 exit code           : "0"',
            '1 ETP199 ######################################'
        ]);
        expect(parseImportStepLog(NSP_GENERATION + rerun)).toEqual({ exitCode: 0, errors: [] });
        expect(parseImportStepLog(rerun + NSP_GENERATION).errors).toHaveLength(1);
    });

    test('a run that has not ended has no exit code', () => {
        expect(parseImportStepLog(crlf(['1 ETP199X######################################', '2EEPU161 Program "Z": Syntax error in line "000001"']))).toEqual({
            exitCode: undefined,
            errors: ['Program "Z": Syntax error in line "000001"']
        });
    });

    test('lists the errors of the failed steps in execution order, each with its step', () => {
        const passed = crlf(['1 ETP199X######################################', '2EEPU161 Program "Z_OLD": Syntax error in line "000001"', '1 ETP111 exit code           : "4"']);
        const logs: ImportStepLog[] = [
            { step: 'H', fileName: 'DEVH900001.TST', log: Buffer.from(passed) },
            { step: 'A', fileName: 'DEVA900001.TST', log: Buffer.from(S4_ACTIVATION) },
            { step: 'G', fileName: 'DEVG900001.TST', log: Buffer.from(NSP_GENERATION, 'latin1') }
        ];
        expect(getImportLogErrors(logs, 8)).toEqual([
            'Dictionary activation: The data source \'"ZDEMO_SOURCE"\' does not exist or is not active',
            'Dictionary activation: "DDL Source" "ZDEMO_VIEW" could not be activated',
            expect.stringMatching(/^Generation: Program "ZTRM_DEPENDANT"/)
        ]);
    });

    test('reads UTF-8 logs, and logs in a non-Unicode code page as Latin-1', () => {
        const log = (text: string) => crlf(['1 ETP199X######################################', `2EEPU161 ${text}`, '1 ETP111 exit code           : "8"']);
        expect(getImportLogErrors([{ step: 'G', fileName: 'G', log: Buffer.from(log('Übersetzung fehlt'), 'utf8') }], 8)).toEqual(['Generation: Übersetzung fehlt']);
        expect(getImportLogErrors([{ step: 'G', fileName: 'G', log: Buffer.from(log('Übersetzung fehlt'), 'latin1') }], 8)).toEqual(['Generation: Übersetzung fehlt']);
    });
});
