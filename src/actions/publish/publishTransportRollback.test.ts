jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        getDest: jest.fn(() => 'TST'),
        deleteTmsTransport: jest.fn(async () => undefined)
    }
}));
jest.mock('../../transport', () => {
    const created: any[] = [];
    let sequence = 0;
    let fault: { method: string, occurrence: number, seen: number } | undefined;
    const hit = (method: string) => {
        if (fault?.method === method && ++fault.seen === fault.occurrence) {
            throw new Error(`failure at ${method}.${fault.occurrence}`);
        }
    };
    class MockTransport {
        static created = created;
        static createToc = jest.fn(async (data: any) => {
            hit('createToc');
            const transport = new MockTransport(`${data.trmIdentifier}-${++sequence}`);
            transport.trmIdentifier = data.trmIdentifier;
            created.push(transport);
            return transport;
        });
        static setFault(method?: string, occurrence = 1) {
            fault = method ? { method, occurrence, seen: 0 } : undefined;
        }
        static getTransportIcon = jest.fn(() => 'TR');
        trmIdentifier: string;
        released = false;
        constructor(public trkorr: string) {}
        addObjects = jest.fn(async () => { hit('addObjects'); });
        addTranslations = jest.fn(async () => { hit('addTranslations'); });
        getE071 = jest.fn(async () => { hit('getE071'); return [{ pgmid: 'R3TR', object: 'PROG', objName: 'ZOBJ' }]; });
        getEntries = jest.fn(async () => { hit('getEntries'); return { e071: [{ pgmid: 'R3TR', object: 'PROG', objName: 'ZOBJ' }], tdevc: [], tdevct: [], tadir: [] }; });
        getDescription = jest.fn(async () => `${this.trkorr} description`);
        download = jest.fn(async () => ({ binaries: { header: Buffer.from('header'), data: Buffer.from('data') }, filenames: { header: 'K.FILE', data: 'R.FILE' } }));
        getTasks = jest.fn(async () => { hit('getTasks'); return [new MockTransport(`${this.trkorr}-TASK`)]; });
        addObjectsFromTransport = jest.fn(async () => { hit('addObjectsFromTransport'); });
        addComment = jest.fn(async () => { hit('addComment'); });
        setDocumentation = jest.fn(async () => { hit('setDocumentation'); });
        release = jest.fn(async () => { hit('release'); this.released = true; });
        canBeDeleted = jest.fn(async () => !this.released);
        delete = jest.fn(async () => undefined);
    }
    return {
        Transport: MockTransport,
        TrmTransportIdentifier: { DEVC: 'DEVC', TADIR: 'TADIR', LANG: 'LANG', CUST: 'CUST' }
    };
});

import execute from '@simonegaffurini/sammarksworkflow';
import { Inquirer, Logger } from 'trm-commons';
import { Transport } from '../../transport';
import { generateDevcTransport } from './generateDevcTransport';
import { generateTadirTransport } from './generateTadirTransport';
import { generateLangTransport } from './generateLangTransport';
import { generateCustTransport } from './generateCustTransport';
import { releaseTransports } from './releaseTransports';
import { TrmArtifact } from '../../trmPackage';
import { SystemConnector } from '../../systemConnector';

function context() {
    return {
        rawInput: {
            contextData: {},
            packageData: { name: 'pkg', version: '1.0.0', tags: [] },
            publishData: { noLanguageTransport: false, noCustomizingTransports: false }
        },
        runtime: {
            stopWarningShown: true,
            manifestXml: '<manifest/>',
            sapPackage: { objects: [
                { pgmid: 'R3TR', object: 'DEVC', objName: 'ZROOT' },
                { pgmid: 'R3TR', object: 'PROG', objName: 'ZPROG' }
            ] },
            customizing: {
                retained: [],
                new: [
                    { trkorr: 'TSTK900010', description: 'First customizing' },
                    { trkorr: 'TSTK900011', description: 'Second customizing' }
                ]
            },
            transports: { devc: undefined, tadir: undefined, lang: undefined, cust: [] },
            aggregatedTransports: []
            ,manifest: { name: 'pkg', version: '1.0.0', authors: [], keywords: [], dependencies: [], postActivities: [], sapEntries: {} },
            abapGit: {}
        },
        output: { trmPackage: { publish: jest.fn() } }
    } as any;
}

describe('publish transport rollback chain', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        (Transport as any).created.length = 0;
        (Transport as any).setFault();
        for (const method of ['loading', 'log', 'info', 'warning'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        jest.spyOn(Logger, 'getPrefix').mockReturnValue(undefined);
        jest.spyOn(Logger, 'setPrefix').mockImplementation(() => undefined as never);
        jest.spyOn(Inquirer, 'getPrefix').mockReturnValue(undefined);
        jest.spyOn(Inquirer, 'setPrefix').mockImplementation(() => undefined as never);
    });

    function steps() {
        return [
            generateDevcTransport,
            generateTadirTransport,
            generateLangTransport,
            generateCustTransport,
            releaseTransports
        ];
    }

    async function failAt(method: string, occurrence = 1) {
        const ctx = context();
        (Transport as any).setFault(method, occurrence);

        await expect(execute('publish-test', steps(), ctx)).rejects.toThrow();
        return { ctx, created: [...(Transport as any).created] as any[] };
    }

    test.each([
        ['createToc', 2],
        ['addObjects', 1],
        ['addObjects', 2],
        ['createToc', 3],
        ['getTasks', 1],
        ['createToc', 4],
        ['addObjectsFromTransport', 1],
        ['addObjectsFromTransport', 2],
        ['getE071', 3]
    ] as [string, number][])('failure at %s occurrence %s cleans every deletable generated transport', async (method, occurrence) => {
        const { created } = await failAt(method, occurrence);

        expect(created.length).toBeGreaterThan(0);
        for (const transport of created) {
            expect(transport.canBeDeleted).toHaveBeenCalled();
            if (!transport.released) {
                expect(transport.delete).toHaveBeenCalled();
            }
        }
    });

    test.each([
        ['addComment', 1],
        ['addComment', 4],
        ['setDocumentation', 2],
        ['release', 1],
        ['release', 3]
    ] as [string, number][])('release preparation failure at %s occurrence %s runs all generator reverts', async (method, occurrence) => {
        const { created } = await failAt(method, occurrence);

        for (const transport of created) {
            expect(transport.canBeDeleted).toHaveBeenCalled();
            if (!transport.released) {
                expect(transport.delete).toHaveBeenCalled();
            }
        }
    });

    function mockBar() {
        const bar = { start: jest.fn(), update: jest.fn(), stop: jest.fn() };
        jest.spyOn(Logger, 'progressbar').mockReturnValue(bar as any);
        return bar;
    }

    test('one progress bar counts the transports of every generate step', async () => {
        const bar = mockBar();

        await execute('publish-test', steps(), context());

        // DEVC, TADIR, LANG and the two customizing copies
        expect(Logger.progressbar).toHaveBeenCalledTimes(1);
        expect(bar.start).toHaveBeenCalledWith(5, 0, expect.objectContaining({ transport: 'DEVC' }));
        const counted = bar.update.mock.calls.filter((_, i) => i % 2 === 1).map(([value, payload]) => [value, payload.transport]);
        expect(counted).toEqual([
            [1, 'DEVC'], [2, 'TADIR'], [3, 'LANG'], [4, 'CUST (copy of TSTK900010)'], [5, 'CUST (copy of TSTK900011)']
        ]);
        expect(bar.stop).toHaveBeenCalledTimes(1);
        expect(Logger.loading).not.toHaveBeenCalledWith('Generating transports...');
    });

    test('skipped language and customizing transports are not counted', async () => {
        const bar = mockBar();
        const ctx = context();
        ctx.rawInput.publishData = { noLanguageTransport: true, noCustomizingTransports: true };

        await execute('publish-test', steps(), ctx);

        expect(bar.start).toHaveBeenCalledWith(2, 0, expect.anything());
        expect(bar.stop).toHaveBeenCalledTimes(1);
    });

    test('a failed transport generation stops the progress bar before the rollback', async () => {
        const bar = mockBar();

        await failAt('addObjects', 2);

        expect(bar.stop).toHaveBeenCalledTimes(1);
        const stopOrder = bar.stop.mock.invocationCallOrder[0];
        const deleteOrders = ((Transport as any).created as any[]).flatMap(o => o.delete.mock.invocationCallOrder);
        expect(deleteOrders.every((order: number) => order > stopOrder)).toBe(true);
    });

    test('a language transport warning is printed after the progress bar', async () => {
        const bar = mockBar();
        const ctx = context();
        (Transport as any).setFault('addTranslations');

        await execute('publish-test', steps(), ctx);

        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('Language transport generation error'), { important: true });
        expect((Logger.warning as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(bar.stop.mock.invocationCallOrder[0]);
    });

    test('transports target the system itself and leave its import queue after release', async () => {
        const ctx = context();

        await execute('publish-test', steps(), ctx);

        const created = (Transport as any).created as any[];
        expect(created.length).toBeGreaterThan(0);
        for (const call of (Transport.createToc as jest.Mock).mock.calls) {
            expect(call[0].target).toBe('TST');
        }
        for (const transport of created.filter(o => o.released)) {
            expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledWith(transport.trkorr, 'TST');
        }
    });

    test('a failed import queue removal warns and the publish continues', async () => {
        const ctx = context();
        (SystemConnector.deleteTmsTransport as jest.Mock).mockRejectedValueOnce(new Error('queue locked'));

        await execute('publish-test', steps(), ctx);

        const released = ((Transport as any).created as any[]).filter(o => o.released);
        expect(released.length).toBe(ctx.runtime.aggregatedTransports.length);
        expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledTimes(released.length);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('queue locked'), { important: true });
        for (const transport of released) {
            expect(transport.delete).not.toHaveBeenCalled();
        }
    });

    test('one customizing cleanup failure does not skip the remaining transports', async () => {
        const ctx = context();
        await generateCustTransport.run(ctx);
        const [first, second] = ctx.runtime.transports.cust;
        first.canBeDeleted.mockRejectedValue(new Error('status failed'));

        await expect(generateCustTransport.revert(ctx)).rejects.toThrow('status failed');

        expect(second.canBeDeleted).toHaveBeenCalledTimes(1);
        expect(second.delete).toHaveBeenCalledTimes(1);
    });

    test('release rollback walks every generated request after a later release fails', async () => {
        const ctx = context();
        await generateDevcTransport.run(ctx);
        await generateTadirTransport.run(ctx);
        ctx.runtime.aggregatedTransports = [ctx.runtime.transports.devc, ctx.runtime.transports.tadir];
        ctx.runtime.transports.devc.canBeDeleted.mockResolvedValue(true);
        ctx.runtime.transports.tadir.canBeDeleted.mockRejectedValue(new Error('status failed'));

        await expect(releaseTransports.revert(ctx)).rejects.toThrow('status failed');
        expect(ctx.runtime.transports.devc.delete).toHaveBeenCalledTimes(1);
        expect(ctx.runtime.transports.tadir.canBeDeleted).toHaveBeenCalledTimes(1);
    });

    test('entries read failure after release triggers rollback before registry publication', async () => {
        const ctx = context();
        (Transport as any).setFault('getEntries', 1);

        const { publishToRegistry } = await import('./publishToRegistry');
        await expect(execute('publish-test', [...steps(), publishToRegistry], ctx)).rejects.toThrow('failure at getEntries.1');

        expect(ctx.output.trmPackage.publish).not.toHaveBeenCalled();
        for (const generated of (Transport as any).created) {
            expect(generated.canBeDeleted).toHaveBeenCalled();
        }
    });

    function droppedCustomizingContext() {
        const ctx = context();
        ctx.rawInput.contextData.noInquirer = true;
        ctx.rawInput.publishData.customizingTransports = [];
        ctx.rawInput.publishData.dropCustomizingTransports = ['TSTK900020'];
        ctx.runtime.previous = { data: { transports: [
            { trkorr: 'TSTK900020', type: 'CUST', description: 'Dropped customizing' },
            { trkorr: 'TSTK900021', type: 'CUST', description: 'Kept customizing' }
        ] } };
        ctx.runtime.customizing = { retained: [], new: [] };
        return ctx;
    }

    test('failure after dropping carried-over customizing rolls back without copying dropped transports', async () => {
        const ctx = droppedCustomizingContext();
        (Transport as any).setFault('release', 1);
        const { setCustomizingTransports } = await import('./setCustomizingTransports');

        await expect(execute('publish-test', [setCustomizingTransports, ...steps()], ctx)).rejects.toThrow('failure at release.1');

        expect(ctx.runtime.customizing.retained).toEqual([{ trkorr: 'TSTK900021', description: 'Kept customizing' }]);
        const created = (Transport as any).created as any[];
        expect(created.some(transport => transport.trmIdentifier === 'CUST')).toBe(false);
        for (const transport of created) {
            expect(transport.canBeDeleted).toHaveBeenCalled();
            if (!transport.released) {
                expect(transport.delete).toHaveBeenCalled();
            }
        }
    });

    test('dropped carried-over customizing is not sent to the registry as retained', async () => {
        const ctx = droppedCustomizingContext();
        ctx.rawInput.publishData.licenseText = 'MIT License';
        jest.spyOn(TrmArtifact, 'create').mockResolvedValue({ binary: Buffer.from('artifact') } as any);
        const { setCustomizingTransports } = await import('./setCustomizingTransports');
        const { publishToRegistry } = await import('./publishToRegistry');

        await execute('publish-test', [setCustomizingTransports, ...steps(), publishToRegistry], ctx);

        expect(ctx.output.trmPackage.publish).toHaveBeenCalledWith(expect.objectContaining({
            retainedCustomizing: ['TSTK900021']
        }));
        expect(TrmArtifact.create).toHaveBeenCalledWith(expect.objectContaining({ license: 'MIT License', notice: undefined }));
    });

    test('unknown carried-over customizing to drop fails before any transport is generated', async () => {
        const ctx = droppedCustomizingContext();
        ctx.rawInput.publishData.dropCustomizingTransports = ['TSTK900099'];
        const { setCustomizingTransports } = await import('./setCustomizingTransports');

        await expect(execute('publish-test', [setCustomizingTransports, ...steps()], ctx)).rejects.toThrow(/Cannot drop TSTK900099/);

        expect((Transport as any).created).toHaveLength(0);
    });

    test('registry rejection after publication request rolls back generated transports', async () => {
        const ctx = context();
        ctx.output.trmPackage.publish.mockRejectedValue(new Error('Registry rejected publish: Invalid package manifest'));
        jest.spyOn(TrmArtifact, 'create').mockResolvedValue({ binary: Buffer.from('artifact') } as any);

        const { publishToRegistry } = await import('./publishToRegistry');
        await expect(execute('publish-test', [...steps(), publishToRegistry], ctx)).rejects.toThrow('Registry rejected publish');

        expect(ctx.output.trmPackage.publish).toHaveBeenCalledTimes(1);
        expect((Transport as any).created.length).toBeGreaterThan(0);
        for (const generated of (Transport as any).created) {
            expect(generated.canBeDeleted).toHaveBeenCalled();
        }
        const released = ctx.runtime.aggregatedTransports.map((o: any) => o.trkorr);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining(`${released.join(', ')} were already released and can't be deleted`), { important: true });
    });

    test('release rollback names only the released requests it keeps', async () => {
        const ctx = context();
        await generateDevcTransport.run(ctx);
        await generateTadirTransport.run(ctx);
        ctx.runtime.aggregatedTransports = [ctx.runtime.transports.devc, ctx.runtime.transports.tadir];
        ctx.runtime.transports.tadir.released = true;
        ctx.runtime.transports.devc.canBeDeleted.mockRejectedValue(new Error('status failed'));

        await expect(releaseTransports.revert(ctx)).rejects.toThrow('status failed');

        expect(ctx.runtime.transports.tadir.delete).not.toHaveBeenCalled();
        expect(Logger.warning).toHaveBeenCalledTimes(1);
        expect(Logger.warning).toHaveBeenCalledWith(`Transport ${ctx.runtime.transports.tadir.trkorr} was already released and can't be deleted: it stays in TST, but is not a published release and can be ignored.`, { important: true });
    });

    test('release rollback warns nothing when every request was deleted', async () => {
        const ctx = context();
        await generateDevcTransport.run(ctx);
        ctx.runtime.aggregatedTransports = [ctx.runtime.transports.devc];

        await releaseTransports.revert(ctx);

        expect(ctx.runtime.transports.devc.delete).toHaveBeenCalledTimes(1);
        expect(Logger.warning).not.toHaveBeenCalled();
    });
});

describe('publish transport rollback in the action log', () => {
    const { executeWorkflow, workflowCallbacks } = jest.requireActual('../commons/workflowCallbacks');
    const { runWithActionLog, setActionLogWriter } = jest.requireActual('../../actionLog');

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        (Transport as any).created.length = 0;
        (Transport as any).setFault();
        for (const method of ['loading', 'log', 'info', 'warning', 'error'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        jest.spyOn(Logger, 'getPrefix').mockReturnValue(undefined);
        jest.spyOn(Logger, 'setPrefix').mockImplementation(() => undefined as never);
        jest.spyOn(Logger, 'removePrefix').mockImplementation(() => undefined as never);
        jest.spyOn(Inquirer, 'getPrefix').mockReturnValue(undefined);
        jest.spyOn(Inquirer, 'setPrefix').mockImplementation(() => undefined as never);
        jest.spyOn(Inquirer, 'removePrefix').mockImplementation(() => undefined as never);
    });

    afterEach(() => setActionLogWriter(undefined));

    const steps = () => [generateDevcTransport, generateTadirTransport, generateLangTransport, generateCustTransport, releaseTransports];

    function writer(fail: boolean) {
        const write = fail ? jest.fn().mockRejectedValue(new Error('log down')) : jest.fn().mockResolvedValue(undefined);
        return { logActionStart: write, logActionEnd: fail ? jest.fn().mockRejectedValue(new Error('log down')) : jest.fn().mockResolvedValue(undefined), logTransportEvents: jest.fn().mockResolvedValue(undefined), logActionOutput: jest.fn().mockResolvedValue(undefined) };
    }

    test('a failure after transports were generated ends the action rolled back', async () => {
        const w = writer(false);
        setActionLogWriter(w);
        (Transport as any).setFault('release', 1);

        await expect(runWithActionLog({ actionName: 'publish' }, () => executeWorkflow('publish-test', steps(), context(), workflowCallbacks))).rejects.toThrow('failure at release.1');

        expect(w.logActionEnd.mock.calls[0][1]).toBe('B');
        for (const transport of (Transport as any).created) {
            expect(transport.delete).toHaveBeenCalled();
        }
    });

    test.each([['createToc', 2], ['release', 1]] as [string, number][])('a failing action log never changes the cleanup of a failure at %s occurrence %s', async (method, occurrence) => {
        setActionLogWriter(writer(true));
        (Transport as any).setFault(method, occurrence);

        await expect(runWithActionLog({ actionName: 'publish' }, () => executeWorkflow('publish-test', steps(), context(), workflowCallbacks))).rejects.toThrow(`failure at ${method}.${occurrence}`);

        const created = (Transport as any).created as any[];
        expect(created.length).toBeGreaterThan(0);
        for (const transport of created) {
            expect(transport.canBeDeleted).toHaveBeenCalled();
            if (!transport.released) {
                expect(transport.delete).toHaveBeenCalled();
            }
        }
    });
});
