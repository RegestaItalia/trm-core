jest.mock('timers/promises', () => ({ setTimeout: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../systemConnector', () => ({
    SystemConnector: {
        getDest: jest.fn(() => 'TST'),
        getTransportImportStatus: jest.fn(),
        readTmsQueue: jest.fn(),
        readTable: jest.fn(),
        forwardTransport: jest.fn(),
        importTransport: jest.fn(),
        importTransportMultiple: jest.fn()
    }
}));

import { Logger } from 'trm-commons';
import { SystemConnector } from '../systemConnector';
import { Transport } from './Transport';

const TRKORR = 'TSTK900001';

function status(state: 'R' | 'F', retcode: string, message: string, trkorr = TRKORR) {
    return { command: 'IMPORT', trkorr, status: state, retcode, step: state === 'F' ? '?' : 'I', moddate: '20261014', modtime: '213626', message };
}

function queueRow(impsing: string, maxrc: string) {
    return { trkorr: TRKORR, bufpos: '000010', impsing, maxrc };
}

describe('Transport import polling', () => {
    const getStatus = SystemConnector.getTransportImportStatus as jest.Mock;
    const readQueue = SystemConnector.readTmsQueue as jest.Mock;

    function poll() {
        const t = new Transport(TRKORR, 'TST');
        return (t as any)._isInTmsQueue(true) as Promise<{ rc: number, message?: string }>;
    }

    beforeEach(() => {
        jest.clearAllMocks();
        for (const method of ['loading', 'transportProgress', 'log', 'success', 'warning', 'error'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
    });

    test('while the request status is running the whole queue is not read', async () => {
        getStatus
            .mockResolvedValueOnce(status('R', '8888', 'running MAIN IMPORT'))
            .mockResolvedValueOnce(status('R', '8888', 'running MAIN IMPORT'))
            .mockResolvedValueOnce(status('F', '0004', 'Import finished'));
        readQueue.mockResolvedValue([queueRow('', '0004')]);

        await expect(poll()).resolves.toEqual({ rc: 4, message: 'Import finished' });
        expect(readQueue).toHaveBeenCalledTimes(1);
    });

    test('a final tp return code higher than the queue one is the result', async () => {
        getStatus.mockResolvedValue(status('F', '0008', 'A tool used by tp produced errors'));
        readQueue.mockResolvedValue([queueRow('', '0004')]);

        await expect(poll()).resolves.toEqual({ rc: 8, message: 'A tool used by tp produced errors' });
    });

    test('in a batch the tp return code is the whole batch one: the request queue return code is the result', async () => {
        getStatus.mockResolvedValue(status('F', '0008', 'A tool used by tp produced errors'));
        readQueue.mockResolvedValue([queueRow('', '0004')]);
        const t = new Transport(TRKORR, 'TST');

        await expect((t as any)._isInTmsQueue(true, true)).resolves.toEqual({ rc: 4, message: undefined });
    });

    test('in a batch a request that failed keeps its return code and the tp message', async () => {
        getStatus.mockResolvedValue(status('F', '0008', 'A tool used by tp produced errors'));
        readQueue.mockResolvedValue([queueRow('', '0008')]);
        const t = new Transport(TRKORR, 'TST');

        await expect((t as any)._isInTmsQueue(true, true)).resolves.toEqual({ rc: 8, message: 'A tool used by tp produced errors' });
    });

    test('every check reports the import progress of the same operation, with the tp step', async () => {
        getStatus
            .mockResolvedValueOnce(status('R', '8888', 'running MAIN IMPORT'))
            .mockResolvedValueOnce(status('R', '8888', 'running MAIN IMPORT'))
            .mockResolvedValueOnce(status('F', '0000', 'done'));
        readQueue.mockResolvedValue([queueRow('', '0000')]);

        await poll();
        const calls = (Logger.transportProgress as jest.Mock).mock.calls;
        expect(calls).toHaveLength(3);
        const [first, second] = calls.map(([progress]) => progress);
        expect(first).toMatchObject({ trkorr: TRKORR, action: 'import', step: 'running MAIN IMPORT', unchangedSince: undefined });
        expect(first.text).toMatch(new RegExp(`^Importing ${TRKORR} \\(.+\\): running MAIN IMPORT\\.\\.\\.$`));
        expect(second.unchangedSince).toBeDefined();
        expect(second.text).toContain(`unchanged since ${second.unchangedSince}`);
        expect(new Set(calls.map(([progress]) => progress.started)).size).toBe(1);
        expect(calls.every(([, debug]) => debug === true)).toBe(true);
    });

    test('a status row of another request of the batch is ignored: the queue decides', async () => {
        getStatus.mockResolvedValue(status('F', '0012', 'other request', 'TSTK900002'));
        readQueue
            .mockResolvedValueOnce([queueRow('X', '')])
            .mockResolvedValueOnce([queueRow('', '0004')]);

        await expect(poll()).resolves.toEqual({ rc: 4, message: undefined });
        expect(readQueue).toHaveBeenCalledTimes(2);
        for (const [progress] of (Logger.transportProgress as jest.Mock).mock.calls) {
            expect(progress.text).not.toContain('other request');
            expect(progress.step).toBeUndefined();
        }
    });

    test('without a readable status (virtual target, older backend) the queue decides', async () => {
        getStatus.mockRejectedValue(new Error('not found'));
        readQueue.mockResolvedValueOnce([]).mockResolvedValueOnce([queueRow('', '0000')]);

        await expect(poll()).resolves.toEqual({ rc: 0, message: undefined });
    });

    test('a final status not yet reflected in the queue is checked again', async () => {
        getStatus.mockResolvedValue(status('F', '0000', 'done'));
        readQueue.mockResolvedValueOnce([queueRow('X', '')]).mockResolvedValueOnce([queueRow('', '0000')]);

        await expect(poll()).resolves.toEqual({ rc: 0, message: 'done' });
        expect(readQueue).toHaveBeenCalledTimes(2);
    });

    test('a queue entry without return code is -1 (not imported)', async () => {
        getStatus.mockResolvedValue(status('F', '0000', 'done'));
        readQueue.mockResolvedValue([queueRow('', '')]);

        await expect(poll()).resolves.toEqual({ rc: 0, message: 'done' });
        getStatus.mockRejectedValue(new Error('not found'));
        await expect(poll()).resolves.toEqual({ rc: -1, message: undefined });
    });
});

describe('Transport import during a TRM backend upgrade', () => {
    const getStatus = SystemConnector.getTransportImportStatus as jest.Mock;
    const readQueue = SystemConnector.readTmsQueue as jest.Mock;
    const readTable = SystemConnector.readTable as jest.Mock;

    function tpstat(timestamp: string, state: 'R' | 'F', retcode: string, message: string, trkorr = TRKORR) {
        return { ...status(state, retcode, message, trkorr), timestamp };
    }

    const previous = tpstat('20261201145804047368', 'F', '0000', 'previous import');

    beforeEach(() => {
        jest.clearAllMocks();
        for (const method of ['loading', 'transportProgress', 'log', 'success', 'warning', 'error'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
    });

    test('a batch import is followed in TPSTAT: the new tp row decides, no TRM API is called', async () => {
        readTable
            .mockResolvedValueOnce([previous])
            .mockResolvedValueOnce([previous])
            .mockResolvedValueOnce([previous, tpstat('20261201150753823712', 'R', '8888', 'running MAIN IMPORT')])
            .mockResolvedValueOnce([previous, tpstat('20261201150753823712', 'F', '0008', 'A tool used by tp produced errors')]);
        const transports = [new Transport(TRKORR, 'TST'), new Transport('TSTK900002', 'TST')];

        await expect(Transport.importMultiple(transports, 'TST', false, { backendUpgrade: true })).resolves.toEqual([
            { trkorr: TRKORR, rc: 8, message: 'A tool used by tp produced errors' },
            { trkorr: 'TSTK900002', rc: 8, message: 'A tool used by tp produced errors' }
        ]);
        expect(readTable).toHaveBeenCalledWith('TPSTAT', expect.any(Array), `TARSYSTEM EQ 'TST'`);
        expect(getStatus).not.toHaveBeenCalled();
        expect(readQueue).not.toHaveBeenCalled();
        expect(transports[1].lastImportMessage).toBe('A tool used by tp produced errors');
    });

    test('rows of other tp commands and of earlier imports are ignored', async () => {
        readTable
            .mockResolvedValueOnce([previous])
            .mockResolvedValueOnce([previous, { ...tpstat('20261201150000000000', 'F', '0012', 'export'), command: 'EXPORT' }])
            .mockResolvedValueOnce([previous, tpstat('20261201150753823712', 'F', '0004', 'done')]);
        (SystemConnector.importTransport as jest.Mock).mockResolvedValue({ tpRetCode: '0000', tpStdout: [] });
        const transport = new Transport(TRKORR, 'TST');

        await expect(transport.import(false, { backendUpgrade: true })).resolves.toBe(4);
        expect(getStatus).not.toHaveBeenCalled();
        expect(readQueue).not.toHaveBeenCalled();
    });

    test('without a readable TPSTAT the import is followed with the TRM APIs', async () => {
        readTable.mockRejectedValue(new Error('TABLE_NOT_AVAILABLE'));
        getStatus.mockResolvedValue(status('F', '0000', 'done'));
        readQueue.mockResolvedValue([queueRow('', '0000')]);
        const transport = new Transport(TRKORR, 'TST');

        await expect(Transport.importMultiple([transport], 'TST', false, { backendUpgrade: true })).resolves.toEqual([
            { trkorr: TRKORR, rc: 0, message: 'done' }
        ]);
        expect(readTable).toHaveBeenCalledTimes(1);
        expect(getStatus).toHaveBeenCalled();
    });

    test('a test import is never a backend upgrade: the TRM APIs follow it', async () => {
        (SystemConnector.importTransport as jest.Mock).mockResolvedValue({ tpRetCode: '0000', tpStdout: [] });
        const transport = new Transport(TRKORR, 'TST');

        await expect(transport.import(true, { backendUpgrade: true })).resolves.toBe(0);
        expect(readTable).not.toHaveBeenCalled();
    });
});
