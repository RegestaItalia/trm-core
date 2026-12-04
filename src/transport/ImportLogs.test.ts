jest.mock('../systemConnector', () => ({
    SystemConnector: {
        getDest: jest.fn(() => 'TST'),
        getDirTrans: jest.fn(async () => '/usr/sap/trans'),
        getFileSystem: jest.fn(async () => ({ filesys: 'UNIX' })),
        getBinaryFile: jest.fn()
    }
}));

import * as fs from 'fs';
import * as os from 'os';
import path from 'path';
import { Logger } from 'trm-commons';
import { SystemConnector } from '../systemConnector';
import { assertImport, withImportLogs } from './ImportLogs';
import { TransportImportError } from './TransportImportError';

const crlf = (lines: string[]) => lines.join('\r\n') + '\r\n';
const stepLog = (rc: number, errors: string[] = []) => Buffer.from(crlf([
    '1 ETP199X######################################',
    ...errors.map(error => `2EEPU161 ${error}`),
    `1 ETP111 exit code           : "${rc}"`,
    '1 ETP199 ######################################'
]));
const notFound = () => Object.assign(new Error('NOT_FOUND'), { exceptionType: 'NOT_FOUND' });

describe('ImportLogs', () => {
    let files: Record<string, Buffer>;
    let folder: string;

    beforeEach(() => {
        jest.clearAllMocks();
        for (const method of ['loading', 'log', 'success', 'warning', 'error'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        files = {};
        (SystemConnector.getBinaryFile as jest.Mock).mockImplementation(async (filePath: string) => {
            if (files[filePath]) {
                return files[filePath];
            }
            throw notFound();
        });
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'trm-import-logs-'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    test('a failed import tells the errors of its failed steps and saves every step log in a new folder', async () => {
        files['/usr/sap/trans/log/DEVH900001.TST'] = stepLog(4);
        files['/usr/sap/trans/log/DEVI900001.TST'] = stepLog(4);
        files['/usr/sap/trans/log/DEVG900001.TST'] = stepLog(8, ['Program "Z_A": Syntax error in line "000001"']);

        const error = await assertImport('DEVK900001', 8, 'Import of transport DEVK900001', 'tp message', { transLogFolder: folder }).catch(e => e);

        expect(error).toBeInstanceOf(TransportImportError);
        expect(error.rc).toBe(8);
        const [saved] = fs.readdirSync(folder);
        expect(saved).toMatch(/^[0-9a-f-]{36}$/);
        expect(fs.readdirSync(path.join(folder, saved)).sort()).toEqual(['DEVG900001.TST', 'DEVH900001.TST', 'DEVI900001.TST']);
        expect(fs.readFileSync(path.join(folder, saved, 'DEVG900001.TST'))).toEqual(files['/usr/sap/trans/log/DEVG900001.TST']);
        expect(error.message).toBe([
            'Import of transport DEVK900001: transport DEVK900001 ended with return code 8 (tp message).',
            'Generation: Program "Z_A": Syntax error in line "000001"',
            `Import logs saved in "${path.join(folder, saved)}".`
        ].join('\n'));
        // the import step logs only, never the test import log
        expect((SystemConnector.getBinaryFile as jest.Mock).mock.calls.map(([p]) => path.basename(p))).toEqual(
            ['DEVL900001.TST', 'DEVH900001.TST', 'DEVA900001.TST', 'DEVI900001.TST', 'DEVV900001.TST', 'DEVR900001.TST', 'DEVG900001.TST']
        );
    });

    test('shows 5 error lines at most, then how many more there are; without a folder nothing is saved or told', async () => {
        files['/usr/sap/trans/log/DEVG900001.TST'] = stepLog(8, ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7']);

        const error = await assertImport('DEVK900001', 8, 'Import', undefined, {}).catch(e => e);

        expect(error.message).toBe([
            'Import: transport DEVK900001 ended with return code 8.',
            'Generation: E1', 'Generation: E2', 'Generation: E3', 'Generation: E4', 'Generation: E5',
            '+2 more'
        ].join('\n'));
        expect(error.importLog).toEqual({ errors: expect.any(Array), folder: undefined });
        expect(fs.readdirSync(folder)).toEqual([]);
    });

    test('a failed test import reads and saves its test import log only', async () => {
        files['/usr/sap/trans/log/DEVP900001.TST'] = stepLog(8, ['Object not importable']);
        files['/usr/sap/trans/log/DEVG900001.TST'] = stepLog(8, ['From an earlier import']);

        const error = await assertImport('DEVK900001', 8, 'Test import', undefined, { test: true, transLogFolder: folder }).catch(e => e);

        expect(error.message).toContain('Test import: Object not importable');
        expect(error.message).not.toContain('earlier import');
        expect(fs.readdirSync(path.join(folder, fs.readdirSync(folder)[0]))).toEqual(['DEVP900001.TST']);
    });

    test('import logs that cannot be found or read leave the failure as it is', async () => {
        await expect(assertImport('DEVK900001', 8, 'Import', undefined, { transLogFolder: folder })).rejects.toThrow(/return code 8\. Check the import log in STMS\.$/);
        expect(fs.readdirSync(folder)).toEqual([]);

        (SystemConnector.getBinaryFile as jest.Mock).mockRejectedValue(new Error('RFC down'));
        await expect(assertImport('DEVK900001', 8, 'Import', undefined, { transLogFolder: folder })).rejects.toThrow(/Check the import log in STMS\.$/);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('RFC down'), true);
    });

    test('logs that cannot be saved still tell their errors, without a folder', async () => {
        files['/usr/sap/trans/log/DEVG900001.TST'] = stepLog(8, ['Program "Z_A": Syntax error in line "000001"']);
        const blocked = path.join(folder, 'file');
        fs.writeFileSync(blocked, '');

        const error = await assertImport('DEVK900001', 8, 'Import', undefined, { transLogFolder: blocked }).catch(e => e);

        expect(error.message).toContain('Generation: Program "Z_A"');
        expect(error.message).not.toContain('Import logs saved');
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('Couldn\'t save the import logs'), true);
    });

    test('a transport without return code, or a passed import, reads no log', async () => {
        await expect(assertImport('DEVK900001', -1, 'Import', undefined, { transLogFolder: folder })).rejects.toThrow(/no return code/);
        await expect(assertImport('DEVK900001', 4, 'Import', undefined, { transLogFolder: folder })).resolves.toBeUndefined();
        expect(SystemConnector.getBinaryFile).not.toHaveBeenCalled();
    });

    test('an ignored failure without a folder is logged with its error lines, and nothing is saved', async () => {
        files['/usr/sap/trans/log/DEVG900001.TST'] = stepLog(8, ['Program "Z_A": Syntax error in line "000001"']);

        await expect(assertImport('DEVK900001', 8, 'Import', undefined, { ignore: true })).resolves.toBeUndefined();

        expect(Logger.error).toHaveBeenCalledWith(
            'Import: transport DEVK900001 ended with return code 8.\nGeneration: Program "Z_A": Syntax error in line "000001"\nIgnored: import errors are not failures for this action.',
            { important: true }
        );
        expect(fs.readdirSync(folder)).toEqual([]);
    });

    test('an ignored failure whose logs cannot be found is logged as before', async () => {
        await expect(assertImport('DEVK900001', 8, 'Import', undefined, { ignore: true })).resolves.toBeUndefined();

        expect(Logger.error).toHaveBeenCalledWith(expect.stringMatching(/return code 8\. Check the import log in STMS\.\nIgnored/), { important: true });
    });

    test('an ignored failure with a folder saves its logs and tells their errors and where they are', async () => {
        files['/usr/sap/trans/log/DEVG900001.TST'] = stepLog(8, ['Program "Z_A": Syntax error in line "000001"']);

        await expect(assertImport('DEVK900001', 8, 'Import', undefined, { ignore: true, transLogFolder: folder })).resolves.toBeUndefined();

        const saved = path.join(folder, fs.readdirSync(folder)[0]);
        expect(fs.readdirSync(saved)).toEqual(['DEVG900001.TST']);
        expect(Logger.error).toHaveBeenCalledWith(
            `Import: transport DEVK900001 ended with return code 8.\nGeneration: Program "Z_A": Syntax error in line "000001"\nImport logs saved in "${saved}".\nIgnored: import errors are not failures for this action.`,
            { important: true }
        );
    });

    test('an ignored transport without return code still fails', async () => {
        await expect(assertImport('DEVK900001', -1, 'Import', undefined, { ignore: true, transLogFolder: folder })).rejects.toThrow(/no return code/);
    });

    test('other errors, and failures that already have their logs, are returned as they are', async () => {
        const other = new Error('other');
        await expect(withImportLogs(other, { transLogFolder: folder })).resolves.toBe(other);
        const withLog = new TransportImportError('DEVK900001', 8, 'Import', undefined, { errors: [] });
        await expect(withImportLogs(withLog, { transLogFolder: folder })).resolves.toBe(withLog);
        expect(SystemConnector.getBinaryFile).not.toHaveBeenCalled();
    });
});
