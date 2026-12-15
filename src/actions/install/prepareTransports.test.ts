jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        getDest: jest.fn(() => 'TST'),
        getDevclass: jest.fn().mockResolvedValue(undefined),
        deleteTmsTransport: jest.fn()
    }
}));

jest.mock('../../transport', () => {
    class MockTransport {
        static createToc = jest.fn();
        static upload = jest.fn();
        static getTransportIcon = jest.fn(() => 'TR');
        trkorr = 'DEVK900001';
        release = jest.fn();
        download = jest.fn();
        canBeDeleted = jest.fn();
        delete = jest.fn();
        import = jest.fn();
    }
    return {
        Transport: MockTransport,
        TrmTransportIdentifier: { DEVC: 'DEVC', TADIR: 'TADIR', LANG: 'LANG', CUST: 'CUST' }
    };
});

jest.mock('../../transport/ImportLogs', () => ({
    ...jest.requireActual('../../transport/ImportLogs'),
    assertImport: jest.fn(jest.requireActual('../../transport/ImportLogs').assertImport)
}));

import execute, { Step } from '@simonegaffurini/sammarksworkflow';
import { Inquirer, Logger } from 'trm-commons';
import { SystemConnector } from '../../systemConnector';
import { Transport } from '../../transport';
import { TransportExportStalledError } from '../../transport/TransportExportStalledError';
import { assertImport } from '../../transport/ImportLogs';
import { prepareDevc } from './prepareDevc';
import { prepareTadir } from './prepareTadir';
import { prepareLang } from './prepareLang';
import { prepareCust } from './prepareCust';

type Kind = 'devc' | 'tadir' | 'lang' | 'cust';

function context(registryTransport: jest.Mock) {
    const binary = (name: string) => ({
        trkorr: `ORIG-${name}`,
        entries: { tadir: [], tdevc: [] },
        binaries: undefined
    });
    return {
        rawInput: {
            packageData: {
                name: 'pkg',
                registry: { transport: registryTransport }
            },
            installData: {
                import: { noLang: false, noCust: false },
                installDevclass: { keepOriginal: true }
            }
        },
        runtime: {
            stopWarningShown: true,
            package: { hierarchy: { devclass: 'ZROOT' }, data: { transports: [] } },
            transports: {
                devc: { binaries: binary('DEVC'), instance: undefined },
                tadir: { binaries: binary('TADIR'), instance: undefined },
                lang: { binaries: binary('LANG'), instance: undefined },
                cust: [{ binaries: binary('CUST'), instance: undefined }]
            }
        },
        revert: {
            transports: { devc: undefined, tadir: undefined, lang: undefined, cust: [] },
            createdTransports: { devc: undefined, tadir: undefined, lang: undefined, cust: [] },
            cleanupImported: false,
            cleanupSucceeded: false,
            importStarted: false,
            importedEntries: [],
            sapPackages: [],
            namespace: undefined
        }
    } as any;
}

describe('install prepare transport rollback', () => {
    let dummy: any;
    let incoming: any;
    let registryTransport: jest.Mock;

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        for (const method of ['loading', 'error', 'warning'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        jest.spyOn(Logger, 'getPrefix').mockReturnValue(undefined);
        jest.spyOn(Logger, 'setPrefix').mockImplementation(() => undefined as never);
        jest.spyOn(Inquirer, 'getPrefix').mockReturnValue(undefined);
        jest.spyOn(Inquirer, 'setPrefix').mockImplementation(() => undefined as never);
        jest.spyOn(SystemConnector, 'getDevclass').mockResolvedValue(undefined);

        dummy = new Transport('DEVK900001') as any;
        dummy.release.mockResolvedValue(undefined);
        dummy.download.mockResolvedValue({ binaries: { header: Buffer.from('h'), data: Buffer.from('d') } });
        dummy.canBeDeleted.mockResolvedValue(true);
        dummy.delete.mockResolvedValue(undefined);
        incoming = new Transport('DEVK900001') as any;
        incoming.import.mockResolvedValue(0);
        registryTransport = jest.fn().mockResolvedValue({ header: Buffer.from('nh'), data: Buffer.from('nd') });
        jest.spyOn(Transport, 'createToc').mockResolvedValue(dummy);
        jest.spyOn(Transport, 'upload').mockResolvedValue(incoming);
    });

    const cases: Array<[Kind, Step<any>]> = [
        ['devc', prepareDevc],
        ['tadir', prepareTadir],
        ['lang', prepareLang],
        ['cust', prepareCust]
    ];

    async function runFailure(kind: Kind, step: Step<any>, point: string) {
        const ctx = context(registryTransport);
        if (point === 'release') dummy.release.mockRejectedValue(new Error('release failed'));
        if (point === 'download') dummy.download.mockRejectedValue(new Error('download failed'));
        if (point === 'registry') registryTransport.mockRejectedValue(new Error('registry failed'));
        if (point === 'upload') (Transport.upload as jest.Mock).mockRejectedValue(new Error('upload failed'));
        if (point === 'testImport') incoming.import.mockRejectedValue(new Error('test import failed'));

        await expect(execute('test', [step], ctx)).rejects.toThrow();

        const tracked = kind === 'cust'
            ? ctx.revert.createdTransports.cust[0]
            : ctx.revert.createdTransports[kind];
        expect(tracked).toBe(dummy);
        expect(dummy.canBeDeleted).toHaveBeenCalled();
        expect(dummy.delete).toHaveBeenCalled();
    }

    describe.each(cases)('%s preparation', (kind, step) => {
        test.each(['release', 'registry', 'upload', 'testImport'])('%s failure cleans the generated dummy', async point => {
            await runFailure(kind, step, point);
        });

        test('a stalled dummy export (left in "release started" status) is dequeued, not deleted, and the stall is reported', async () => {
            const ctx = context(registryTransport);
            dummy.release.mockRejectedValue(new TransportExportStalledError(dummy.trkorr, 'TST', 'EXPORT PREPARATION', 'MAIN EXPORT', 600000, '/usr/sap/trans/log/TSTE900001.TST'));
            dummy.canBeDeleted.mockResolvedValue(false);

            await expect(execute('test', [step], ctx)).rejects.toThrow(`Export of transport ${dummy.trkorr} stalled`);

            const tracked = kind === 'cust' ? ctx.revert.createdTransports.cust[0] : ctx.revert.createdTransports[kind];
            expect(tracked).toBe(dummy);
            expect(dummy.delete).not.toHaveBeenCalled();
            expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledWith(dummy.trkorr, 'TST');
            expect(Transport.upload).not.toHaveBeenCalled();
        });

        test('download failure is tolerated but later failure still deletes the tracked dummy', async () => {
            dummy.download.mockRejectedValue(new Error('download failed'));
            registryTransport.mockRejectedValue(new Error('registry failed'));
            await runFailure(kind, step, 'registry');
        });

        test('takes a released dummy out of the queue, never re-imports it, even when deletion cleanup failed', async () => {
            const ctx = context(registryTransport);
            ctx.revert.cleanupImported = true;
            ctx.revert.cleanupSucceeded = false;
            dummy.canBeDeleted.mockResolvedValue(false);
            if (kind === 'cust') {
                ctx.revert.createdTransports.cust.push(dummy);
            } else {
                ctx.revert.createdTransports[kind] = dummy;
            }

            await step.revert(ctx);

            expect(dummy.delete).not.toHaveBeenCalled();
            expect(Transport.upload).not.toHaveBeenCalled();
            expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledWith(dummy.trkorr, 'TST');
        });

        test('a failed test import reads its test import log before the dummy is cleaned, with the log folder', async () => {
            const ctx = context(registryTransport) as any;
            ctx.transLogFolder = '/logs';
            incoming.import.mockResolvedValue(8);
            (assertImport as jest.Mock).mockRejectedValueOnce(new Error('test import failed with logs'));

            await expect(execute('test', [step], ctx)).rejects.toThrow('test import failed with logs');

            expect(assertImport).toHaveBeenCalledWith('DEVK900001', 8, expect.stringMatching(/^Test import of /), undefined, { ignore: undefined, test: true, transLogFolder: '/logs' });
            expect((assertImport as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(dummy.delete.mock.invocationCallOrder[0]);
        });

        test('a backend without trmServer7 uploads the transport but has no test import', async () => {
            const ctx = context(registryTransport);
            ctx.missingBackendApis = ['trmServer7', 'trmServer8'];

            await step.run(ctx);

            expect(Transport.upload).toHaveBeenCalled();
            expect(incoming.import).not.toHaveBeenCalled();
        });
    });

    test('a failing customizing revert does not skip the remaining customizing transports', async () => {
        const ctx = context(registryTransport);
        const dummies = ['DEVK9C1', 'DEVK9C2', 'DEVK9C3'].map(trkorr => {
            const transport = new Transport(trkorr) as any;
            transport.trkorr = trkorr;
            transport.canBeDeleted.mockResolvedValue(true);
            transport.delete.mockResolvedValue(undefined);
            return transport;
        });
        dummies[2].delete.mockRejectedValue(new Error('first failure'));
        dummies[1].delete.mockRejectedValue(new Error('second failure'));
        ctx.revert.createdTransports.cust.push(...dummies);

        await expect(prepareCust.revert(ctx)).rejects.toThrow('first failure');

        for (const transport of dummies) {
            expect(transport.delete).toHaveBeenCalledTimes(1);
        }
    });

    test('a trm-server upgrade removes its fixed TADIR transport from the current TMS queue before upload', async () => {
        const ctx = context(registryTransport);
        ctx.runtime.selfUpdate = true;
        ctx.runtime.package.data.manifest = { name: 'trm-server' };
        ctx.runtime.transports.tadir.binaries.trkorr = 'TRMK900000';
        ctx.runtime.transports.tadir.binaries.binaries = { header: Buffer.from('h'), data: Buffer.from('d') };

        await prepareTadir.run(ctx);

        expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledWith('TRMK900000', 'TST');
        expect((SystemConnector.deleteTmsTransport as jest.Mock).mock.invocationCallOrder[0])
            .toBeLessThan((Transport.upload as jest.Mock).mock.invocationCallOrder[0]);
    });

    test('a fixed TADIR queue-removal failure does not abort a trm-rest upgrade', async () => {
        const ctx = context(registryTransport);
        ctx.runtime.selfUpdate = true;
        ctx.runtime.package.data.manifest = { name: 'trm-rest' };
        ctx.runtime.transports.tadir.binaries.trkorr = 'TRMK900001';
        ctx.runtime.transports.tadir.binaries.binaries = { header: Buffer.from('h'), data: Buffer.from('d') };
        (SystemConnector.deleteTmsTransport as jest.Mock).mockRejectedValueOnce(new Error('not queued'));

        await expect(prepareTadir.run(ctx)).resolves.toBeUndefined();
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('not queued'), true);
        expect(Transport.upload).toHaveBeenCalled();
    });
});
