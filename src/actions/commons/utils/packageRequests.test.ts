jest.mock('../../../systemConnector', () => ({
    SystemConnector: { readTable: jest.fn(), getLogonUser: jest.fn(() => 'TESTER'), getDest: jest.fn(() => 'TST') }
}));
jest.mock('../../../transport', () => {
    const deleted: string[] = [];
    const remove = jest.fn(async (trkorr: string) => { deleted.push(trkorr); });
    return {
        Transport: class {
            static deleted = deleted;
            static remove = remove;
            constructor(public trkorr: string) { }
            delete() { return remove(this.trkorr); }
        }
    };
});

import { Logger } from 'trm-commons';
import { ClientError } from '../../../client';
import { SystemConnector } from '../../../systemConnector';
import { Transport } from '../../../transport';
import { withPackageRequestCleanup } from './packageRequests';

const dump = () => new ClientError('DYNPRO_SEND_IN_BACKGROUND', { class: '', no: '000' }, 'Screen output without connection to user.', '/ATRM/CREATE_PACKAGE');
const MockTransport = Transport as any;

/** Requests on the system named after ZPKG, each with one task. */
function system(requests: { trkorr: string, entries?: any[], selected?: boolean }[]) {
    (SystemConnector.readTable as jest.Mock).mockImplementation(async (table: string, _fields: any, where: string) => {
        if (table === 'E07T') {
            return where === "AS4TEXT EQ 'TRM package ZPKG'" ? requests.flatMap(o => [{ trkorr: o.trkorr }, { trkorr: `${o.trkorr}T` }]) : [];
        }
        if (table === 'E070') {
            const parent = /^STRKORR EQ '(.*)'$/.exec(where);
            if (parent) {
                return [{ trkorr: `${parent[1]}T` }];
            }
            return requests.filter(o => o.selected !== false && where.startsWith(`TRKORR EQ '${o.trkorr}' `)).map(o => ({ trkorr: o.trkorr }));
        }
        return requests.filter(o => where === `TRKORR EQ '${o.trkorr}T'`).flatMap(o => o.entries || []);
    });
}

describe('withPackageRequestCleanup', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        MockTransport.deleted.length = 0;
        jest.spyOn(Logger, 'log').mockImplementation(() => undefined as never);
        jest.spyOn(Logger, 'warning').mockImplementation(() => undefined as never);
    });

    const fail = (error: unknown, devclass = 'ZPKG') => withPackageRequestCleanup(devclass, async () => { throw error; });

    test('a successful save reads nothing', async () => {
        await expect(withPackageRequestCleanup('ZPKG', async () => 'ok')).resolves.toBe('ok');
        expect(SystemConnector.readTable).not.toHaveBeenCalled();
    });

    test('deletes the request, not its task, and rethrows the error', async () => {
        system([{ trkorr: 'TSTK1' }, { trkorr: 'TSTK2', entries: [{ pgmid: 'R3TR', object: 'DEVC', objName: 'ZPKG' }] }]);
        const error = dump();
        await expect(fail(error)).rejects.toBe(error);
        expect(MockTransport.deleted).toEqual(['TSTK1', 'TSTK2']);
        expect((SystemConnector.readTable as jest.Mock).mock.calls.map(o => o[2])).toContain(
            "TRKORR EQ 'TSTK1' AND TRFUNCTION EQ 'K' AND TRSTATUS EQ 'D' AND STRKORR EQ '' AND AS4USER EQ 'TESTER'");
        expect(Logger.warning).not.toHaveBeenCalled();
    });

    test('keeps released requests, and those of other users', async () => {
        system([{ trkorr: 'TSTK1', selected: false }]);
        await expect(fail(dump())).rejects.toThrow('Screen output');
        expect(MockTransport.deleted).toEqual([]);
    });

    test('keeps a request with other objects, with a warning', async () => {
        system([{ trkorr: 'TSTK1', entries: [{ pgmid: 'R3TR', object: 'PROG', objName: 'ZMINE' }] }]);
        await expect(fail(dump())).rejects.toThrow('Screen output');
        expect(MockTransport.deleted).toEqual([]);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('TSTK1'), { important: true });
    });

    test('a failed deletion is a warning, and the next request is still deleted', async () => {
        system([{ trkorr: 'TSTK1' }, { trkorr: 'TSTK2' }]);
        MockTransport.remove.mockRejectedValueOnce(new Error('locked'));
        const error = dump();
        await expect(fail(error)).rejects.toBe(error);
        expect(MockTransport.deleted).toEqual(['TSTK2']);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('locked'), { important: true });
    });

    test('a failed read keeps the original error', async () => {
        (SystemConnector.readTable as jest.Mock).mockRejectedValue(new Error('no authorization'));
        const error = dump();
        await expect(fail(error)).rejects.toBe(error);
        expect(Logger.warning).toHaveBeenCalledTimes(1);
    });

    test('other errors and local packages are left alone', async () => {
        await expect(fail(new Error('timeout'))).rejects.toThrow('timeout');
        await expect(fail(dump(), '$PKG')).rejects.toThrow('Screen output');
        expect(SystemConnector.readTable).not.toHaveBeenCalled();
    });
});
