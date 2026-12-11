jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        checkSapEntryExists: jest.fn(),
        readTable: jest.fn()
    }
}));

import { Logger } from 'trm-commons';
import { SystemConnector } from '../../systemConnector';
import { checkSapEntries } from '.';

const connector = SystemConnector as unknown as {
    checkSapEntryExists: jest.Mock,
    readTable: jest.Mock
};

const bar = { start: jest.fn(), update: jest.fn(), stop: jest.fn() };

function run(sapEntries: any) {
    return checkSapEntries({ packageData: { manifest: { name: 'test', version: '1.0.0', sapEntries } } });
}

describe('checkSapEntries', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        ['info', 'log', 'table', 'error', 'loading', 'success'].forEach(m => jest.spyOn(Logger, m as any).mockImplementation(() => undefined as never));
        jest.spyOn(Logger, 'progressbar').mockReturnValue(bar as any);
        // entries are checked one by one unless a test reads them in batches
        connector.readTable.mockRejectedValue(new Error('no batch read'));
    });

    test('statuses are emitted in declaration order', async () => {
        connector.checkSapEntryExists.mockImplementation(async (table: string, entry: any) => table === 'TADIR' || entry.ID !== 'B');
        const output = await run({ ZTAB: [{ ID: 'A' }, { ID: 'B' }, { ID: 'C' }] });
        expect(output.sapEntriesStatus.ZTAB).toEqual([
            { status: true, entry: { ID: 'A' } },
            { status: false, entry: { ID: 'B' } },
            { status: true, entry: { ID: 'C' } }
        ]);
        expect(bar.start).toHaveBeenCalledWith(3, 0, expect.objectContaining({ table: '' }));
        expect(bar.update.mock.calls.map(([value, payload]) => [value, payload.table])).toEqual([
            [0, 'ZTAB'], [1, 'ZTAB'], [2, 'ZTAB'], [3, 'ZTAB']
        ]);
        expect(bar.stop).toHaveBeenCalledTimes(1);
    });

    test('entries with the same fields are read in batches', async () => {
        // the table probe (lowercase fields) finds TADIR; single entry checks find what the batches find
        connector.checkSapEntryExists.mockImplementation(async (_table: string, entry: any) => !!entry.obj_name || ['CX_ROOT', 'TADIR'].includes(entry.OBJ_NAME));
        connector.readTable.mockReset().mockImplementation(async (_table: string, _fields: any[], where: string) =>
            ['CX_ROOT', 'TADIR'].filter(name => where.includes(`'${name}'`)).map(objName => ({ pgmid: 'R3TR', object: 'TABL', objName })));
        const entries = Array.from({ length: 30 }, (_, i) => ({ PGMID: 'R3TR', OBJECT: 'TABL', OBJ_NAME: i === 0 ? 'CX_ROOT' : i === 29 ? 'TADIR' : `ZMISSING${i}` }));

        const output = await run({ TADIR: entries });

        expect(connector.readTable).toHaveBeenCalledTimes(2);
        expect(connector.readTable.mock.calls[0]).toEqual(['TADIR', [{ fieldName: 'OBJECT' }, { fieldName: 'OBJ_NAME' }, { fieldName: 'PGMID' }],
            expect.stringMatching(/^\( PGMID EQ 'R3TR' AND OBJECT EQ 'TABL' AND OBJ_NAME EQ 'CX_ROOT' \) OR \( /)]);
        expect(output.sapEntriesStatus.TADIR.filter(o => o.status).map(o => o.entry.OBJ_NAME)).toEqual(['CX_ROOT', 'TADIR']);
        // entries a batch doesn't return are confirmed on their own
        expect(connector.checkSapEntryExists).toHaveBeenCalledTimes(1 + 28);
        expect(bar.start).toHaveBeenCalledWith(30, 0, expect.anything());
        const progress = bar.update.mock.calls.map(([value]) => value);
        expect(progress[0]).toBe(0);
        expect(progress[progress.length - 1]).toBe(30);
    });

    test('a batch that can\'t be read is checked entry by entry', async () => {
        connector.checkSapEntryExists.mockResolvedValue(true);
        const output = await run({ ZTAB: [{ ID: 'A' }, { ID: 'B' }] });
        expect(connector.readTable).toHaveBeenCalledTimes(1);
        expect(output.sapEntriesStatus.ZTAB.every(o => o.status)).toBe(true);
        expect(connector.checkSapEntryExists).toHaveBeenCalledWith('ZTAB', { ID: 'A' });
        expect(connector.checkSapEntryExists).toHaveBeenCalledWith('ZTAB', { ID: 'B' });
    });

    test('entries with long conditions are checked on their own', async () => {
        connector.checkSapEntryExists.mockResolvedValue(true);
        connector.readTable.mockReset().mockResolvedValue([]);
        await run({ ZTAB: [{ LONG_FIELD_NAME: 'X'.repeat(48) }] });
        expect(connector.readTable).not.toHaveBeenCalled();
        expect(connector.checkSapEntryExists).toHaveBeenCalledWith('ZTAB', { LONG_FIELD_NAME: 'X'.repeat(48) });
    });

    test('printed rows stay aligned when an entry lacks a column', async () => {
        connector.checkSapEntryExists.mockResolvedValue(true);
        await run({ ZTAB: [{ ID: 'A', NAME: 'X' }, { NAME: 'Y' }, { NAME: 'Z', ID: 'C' }] });
        expect(Logger.table).toHaveBeenCalledWith(
            ['Table name', 'ID', 'NAME', 'Status'],
            [
                ['ZTAB', 'A', 'X', 'OK'],
                ['ZTAB', '', 'Y', 'OK'],
                ['ZTAB', 'C', 'Z', 'OK']
            ],
            true
        );
    });

    test('table probe uppercases the name', async () => {
        connector.checkSapEntryExists.mockImplementation(async (table: string, entry: any) => table !== 'TADIR' || (entry.object === 'TABL' && entry.obj_name === 'ZTAB'));
        const output = await run({ ' ztab ': [{ ID: 'A' }] });
        expect(output.sapEntriesStatus[' ztab ']).toEqual([{ status: true, entry: { ID: 'A' } }]);
    });

    test('table probe falls back to database views', async () => {
        connector.checkSapEntryExists.mockImplementation(async (table: string, entry: any) => table !== 'TADIR' || entry.object === 'VIEW');
        const output = await run({ ZVIEW: [{ ID: 'A' }] });
        expect(connector.checkSapEntryExists).toHaveBeenCalledWith('TADIR', { pgmid: 'R3TR', object: 'TABL', obj_name: 'ZVIEW' });
        expect(connector.checkSapEntryExists).toHaveBeenCalledWith('TADIR', { pgmid: 'R3TR', object: 'VIEW', obj_name: 'ZVIEW' });
        expect(output.sapEntriesStatus.ZVIEW).toEqual([{ status: true, entry: { ID: 'A' } }]);
    });

    test('missing table marks every entry as failed', async () => {
        connector.checkSapEntryExists.mockResolvedValue(false);
        const output = await run({ ZTAB: [{ ID: 'A' }, { ID: 'B' }] });
        expect(output.sapEntriesStatus.ZTAB).toEqual([
            { status: false, entry: { ID: 'A' } },
            { status: false, entry: { ID: 'B' } }
        ]);
    });

    test('table probe read errors abort with the table context', async () => {
        connector.checkSapEntryExists.mockRejectedValue(new Error('NOT_AUTHORIZED'));
        await expect(run({ ZTAB: [{ ID: 'A' }] })).rejects.toThrow('Unable to check whether required SAP table "ZTAB" exists: NOT_AUTHORIZED');
    });

    test('entry read errors abort with the entry context', async () => {
        connector.checkSapEntryExists.mockImplementation(async (table: string) => {
            if (table === 'TADIR') {
                return true;
            }
            throw new Error('NOT_AUTHORIZED');
        });
        await expect(run({ ZTAB: [{ ID: 'A' }] })).rejects.toThrow('Unable to check required SAP entry {"ID":"A"} in table "ZTAB": NOT_AUTHORIZED');
    });
    describe('RAP framework types', () => {
        const AUTH = { PGMID: 'R3TR', OBJECT: 'DRTY', OBJ_NAME: 'ABP_BEHV_AUTH' };
        const OP_CTRL = { PGMID: 'R3TR', OBJECT: 'DRTY', OBJ_NAME: 'ABP_BEHV_OP_CTRL' };
        const OTHER = { PGMID: 'R3TR', OBJECT: 'DRTY', OBJ_NAME: 'ZSIMPLE_TYPE' };
        const BEHV = { pgmid: 'R3TR', object: 'INTF', obj_name: 'IF_ABAP_BEHV' };
        // TADIR exists; the required entries don't
        const system = (interfaceExists: boolean) => async (table: string, entry: any) =>
            table === 'TADIR' && (entry.object === 'TABL' || (entry.object === 'INTF' && interfaceExists));

        test('missing types are ignored when IF_ABAP_BEHV exists', async () => {
            connector.checkSapEntryExists.mockImplementation(system(true));
            const output = await run({ TADIR: [AUTH, OP_CTRL, OTHER] });
            expect(output.sapEntriesStatus.TADIR).toEqual([
                { status: true, entry: AUTH },
                { status: true, entry: OP_CTRL },
                { status: false, entry: OTHER }
            ]);
            // the interface is read once
            expect(connector.checkSapEntryExists.mock.calls.filter(([, entry]) => entry.object === 'INTF')).toEqual([['TADIR', BEHV]]);
            expect(Logger.table).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining([
                ['TADIR', 'R3TR', 'DRTY', 'ABP_BEHV_AUTH', 'OK (IF_ABAP_BEHV)'],
                ['TADIR', 'R3TR', 'DRTY', 'ZSIMPLE_TYPE', 'NOT FOUND']
            ]), true);
        });

        test('missing types stay missing without IF_ABAP_BEHV', async () => {
            connector.checkSapEntryExists.mockImplementation(system(false));
            const output = await run({ TADIR: [AUTH, OP_CTRL] });
            expect(output.sapEntriesStatus.TADIR.map(o => o.status)).toEqual([false, false]);
        });

        test('the interface is not read when the types exist or none is required', async () => {
            connector.checkSapEntryExists.mockImplementation(async (table: string, entry: any) => table === 'TADIR' && entry.object !== 'INTF');
            await run({ TADIR: [AUTH, OTHER] });
            connector.checkSapEntryExists.mockImplementation(system(true));
            await run({ TADIR: [OTHER] });
            expect(connector.checkSapEntryExists.mock.calls.some(([, entry]) => entry.object === 'INTF')).toBe(false);
        });

        test('only the exact TADIR key matches', async () => {
            connector.checkSapEntryExists.mockImplementation(async (table: string, entry: any) =>
                (table === 'TADIR' || table === 'ZTAB') && ['TABL', 'INTF'].includes(entry.object));
            const output = await run({
                TADIR: [{ ...AUTH, DEVCLASS: 'X' }, { ...AUTH, OBJECT: 'DTEL' }],
                ZTAB: [AUTH]
            });
            expect(output.sapEntriesStatus.TADIR.map(o => o.status)).toEqual([false, false]);
            expect(output.sapEntriesStatus.ZTAB.map(o => o.status)).toEqual([false]);
        });

        test('an interface read error aborts with its context', async () => {
            connector.checkSapEntryExists.mockImplementation(async (table: string, entry: any) => {
                if (entry.object === 'INTF') {
                    throw new Error('NOT_AUTHORIZED');
                }
                return table === 'TADIR' && entry.object === 'TABL';
            });
            await expect(run({ TADIR: [AUTH] })).rejects.toThrow('Unable to check whether interface IF_ABAP_BEHV exists: NOT_AUTHORIZED');
        });
    });
});
