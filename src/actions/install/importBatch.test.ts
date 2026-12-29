jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        getDest: jest.fn(),
        isStateless: jest.fn(),
        closeConnection: jest.fn(),
        connect: jest.fn(),
        setPackageTransportLayer: jest.fn(),
        setPackageSuperpackage: jest.fn(),
        clearPackageSuperpackage: jest.fn(),
        tadirInterface: jest.fn(),
        deleteTemporaryPackage: jest.fn(),
        getDevclass: jest.fn().mockResolvedValue(undefined),
        getDefaultTransportLayer: jest.fn(),
        getSupportedBulk: jest.fn().mockReturnValue({}),
        getExistingObjects: jest.fn().mockResolvedValue([]),
        getNamespace: jest.fn().mockResolvedValue(undefined),
        // active transport configuration with layer ZTST routed out of the system
        readTable: jest.fn(async (table: string) => table === 'TCEVERS' ? [{ version: '0001' }] : table === 'TCERELE' ? [{ translayer: 'ZTST' }] : []),
        createPackage: jest.fn(),
        getLogonUser: jest.fn(() => 'TESTER'),
        ping: jest.fn().mockResolvedValue('PONG'),
        refreshTransportTmsTxt: jest.fn(),
        resetTableBuffer: jest.fn()
    }
}));

jest.mock('../commons/utils/trmBackend', () => ({
    ...jest.requireActual('../commons/utils/trmBackend'),
    getMissingTrmBackendApis: jest.fn()
}));

jest.mock('./updatePackageData', () => ({
    recordInstalledRelease: jest.fn()
}));

jest.mock('../../transport', () => ({
    Transport: class MockTransport {
        static createToc = jest.fn();
        static importMultiple = jest.fn().mockResolvedValue([]);
        static upload = jest.fn();
        static getTransportIcon = jest.fn(() => 'TR');
    }
}));

jest.mock('../../transport/ImportLogs', () => ({
    ...jest.requireActual('../../transport/ImportLogs'),
    withImportLogs: jest.fn(async (error: unknown) => error),
    logIgnoredImportError: jest.fn(async (error: any) => jest.requireActual('../../transport/TransportImportError').TransportImportError.logIgnored(error))
}));

jest.mock('../../registry', () => {
    return {
        ...jest.requireActual('../../registry/RegistryType'),
        RegistryDeletionTransportUnavailableError: class RegistryDeletionTransportUnavailableError extends Error {
            constructor(public registryEndpoint: string, message: string, public originalError?: unknown) {
                super(message);
            }
        }
    };
});

import execute from '@simonegaffurini/sammarksworkflow';
import { Inquirer, Logger } from 'trm-commons';
import { RegistryDeletionTransportUnavailableError, RegistryType } from '../../registry';
import { SystemConnector } from '../../systemConnector';
import { Transport } from '../../transport';
import { deleteImportedEntries, importBatch } from './importBatch';
import { cleanupCheckpoint } from './cleanupCheckpoint';
import { prepareBackup } from './prepareBackup';
import { recordInstalledRelease } from './updatePackageData';
import { getMissingTrmBackendApis } from '../commons/utils/trmBackend';
import { ClientError } from '../../client';
import { logIgnoredImportError, withImportLogs } from '../../transport/ImportLogs';
import { TransportImportError } from '../../transport/TransportImportError';

type RegistryOutcome = 'allowed' | 'denied';

// Entries here mirror what SystemConnector.readTable('E071', ...) would return from
// a real transport - but production code must NOT source these from a live RFC read
// (see importedTransports in importBatch.ts): transports built by TRM inject a
// downloaded payload directly into cofiles/data, bypassing the normal object-list
// recording APIs, so SAP's own E071 table is never a reliable source for "what does
// this transport actually contain". These entries instead live on
// context.runtime.transports.*.binaries.entries.e071, already parsed client-side from
// the registry payload during check-transports - which is what these mock contexts
// populate below, one slot (tadir/devc/lang/cust) each.
const importedEntries = [
    { pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' },
    { pgmid: 'R3TR', object: 'CLAS', objName: 'Z_TWO' },
    { pgmid: 'R3TR', object: 'TABL', objName: 'Z_THREE' },
    { pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' }
];

function makeImportedTransport(index: number): Transport {
    return {
        trkorr: `DEVK90000${index}`,
        getE070: jest.fn().mockResolvedValue({ trkorr: `DEVK90000${index}` }),
        import: jest.fn().mockResolvedValue(0)
    } as unknown as Transport;
}

function makeContext(registryDelete: jest.Mock) {
    const transports = [0, 1, 2, 3].map(makeImportedTransport);
    return {
        rawInput: {
            packageData: {
                name: 'test-package',
                registry: { getRegistryType: () => RegistryType.PRIVATE, delete: registryDelete }
            },
            installData: {
                installDevclass: {
                    keepOriginal: true,
                    transportLayer: 'ZLAYER',
                    replacements: []
                }
            }
        },
        runtime: {
            package: {
                data: { manifest: { name: 'test-package', version: '1.0.0' } },
                hierarchy: { devclass: 'ZROOT', sub: [] }
            },
            update: undefined,
            rootDevclassBeforeImport: { devclass: 'ZROOT', parentcl: 'ZPARENT' },
            transports: {
                tadir: {
                    instance: transports[0],
                    binaries: { entries: {
                        tadir: [
                            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE', devclass: 'ZROOT', srcsystem: 'OLD' },
                            { pgmid: 'R3TR', object: 'CLAS', objName: 'Z_TWO', devclass: 'ZROOT', srcsystem: 'OLD' }
                        ],
                        e071: [importedEntries[0]]
                    } }
                },
                devc: {
                    instance: transports[1],
                    binaries: { entries: {
                        tdevc: [
                            { devclass: 'ZROOT' },
                            { devclass: 'ZSUB' }
                        ],
                        tadir: [
                            { pgmid: 'R3TR', object: 'DEVC', objName: 'ZROOT', devclass: 'ZROOT', srcsystem: 'OLD' },
                            { pgmid: 'R3TR', object: 'DEVC', objName: 'ZSUB', devclass: 'ZROOT', srcsystem: 'OLD' }
                        ],
                        e071: [importedEntries[1]]
                    } }
                },
                lang: { instance: transports[2], binaries: { entries: { e071: [importedEntries[2]] } } },
                cust: [{ instance: transports[3], binaries: { entries: { e071: [importedEntries[3]] } } }]
            }
        },
        revert: {
            transports: { cust: [] },
            cleanupTransport: undefined,
            cleanupImported: false,
            cleanupSucceeded: false,
            importStarted: false,
            importedEntries: [],
            sapPackages: ['ZGENERATED', '$TMP'],
            namespace: '/TEST/'
        }
    } as any;
}

describe('importBatch rollback checkpoint', () => {
    const events: string[] = [];
    let failurePoint: string | undefined;
    let cleanupTransport: any;
    let registryDelete: jest.Mock;

    const fail = async (point: string): Promise<void> => {
        events.push(point);
        if (failurePoint === point) {
            throw new Error(`failure at ${point}`);
        }
    };

    beforeEach(() => {
        events.length = 0;
        failurePoint = undefined;
        jest.restoreAllMocks();
        jest.clearAllMocks();

        for (const method of ['loading', 'log', 'success', 'warning', 'error'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        jest.spyOn(Inquirer, 'getPrefix').mockReturnValue(undefined);
        jest.spyOn(Inquirer, 'setPrefix').mockImplementation(() => undefined as never);

        cleanupTransport = {
            trkorr: 'DEVK9CLEAN',
            entries: [] as any[],
            addObjects: jest.fn(async function (entries: any[]) {
                await fail('cleanup.addObjects');
                this.entries.push(...entries);
            }),
            addObjectsFromTransport: jest.fn(async (trkorr: string) => fail(`cleanup.addObjectsFromTransport.${trkorr}`)),
            removeComments: jest.fn(async () => fail('cleanup.removeComments')),
            getE071: jest.fn(async function () {
                await fail('cleanup.getE071');
                return this.entries;
            }),
            release: jest.fn(async () => fail('cleanup.release')),
            download: jest.fn(async () => {
                await fail('cleanup.download');
                return { binaries: { header: Buffer.from('h'), data: Buffer.from('d') } };
            }),
            delete: jest.fn(async () => fail('cleanup.delete')),
            canBeDeleted: jest.fn(async () => {
                await fail('cleanup.canBeDeleted');
                return true;
            })
        };

        registryDelete = jest.fn(async () => {
            await fail('registry.delete');
            return { empty: false, binaries: { header: Buffer.from('dh'), data: Buffer.from('dd') } };
        });

        jest.spyOn(Transport, 'createToc').mockImplementation(async () => {
            await fail('cleanup.createToc');
            return cleanupTransport;
        });
        jest.spyOn(Transport, 'importMultiple').mockImplementation(async () => {
            await fail('importMultiple');
            return [];
        });
        jest.spyOn(Transport, 'upload').mockImplementation(async () => {
            await fail('cleanup.upload');
            return {
                trkorr: 'DEVK9CLEAN',
                import: async (test: boolean) => fail(test ? 'cleanup.import.test' : 'cleanup.import.live')
            } as unknown as Transport;
        });

        jest.spyOn(SystemConnector, 'getDest').mockReturnValue('TST');
        (SystemConnector.getSupportedBulk as jest.Mock).mockReturnValue({});
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValue([]);
        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue(undefined);
        jest.spyOn(SystemConnector, 'isStateless').mockReturnValue(false);
        jest.spyOn(SystemConnector, 'closeConnection').mockImplementation(() => fail('closeConnection'));
        jest.spyOn(SystemConnector, 'connect').mockImplementation(() => fail('connect'));

        let layerCall = 0;
        jest.spyOn(SystemConnector, 'setPackageTransportLayer').mockImplementation(async () => {
            layerCall++;
            await fail(`setPackageTransportLayer.${layerCall}`);
        });
        jest.spyOn(SystemConnector, 'setPackageSuperpackage').mockImplementation(() => fail('setPackageSuperpackage'));
        jest.spyOn(SystemConnector, 'clearPackageSuperpackage').mockImplementation(() => fail('clearPackageSuperpackage'));
        jest.spyOn(SystemConnector, 'deleteTemporaryPackage').mockImplementation(() => fail('deleteTemporaryPackage'));

        let tadirCall = 0;
        jest.spyOn(SystemConnector, 'tadirInterface').mockImplementation(async () => {
            tadirCall++;
            await fail(`tadirInterface.${tadirCall}`);
        });
        jest.spyOn(SystemConnector, 'resetTableBuffer').mockImplementation(tabname => fail(`resetTableBuffer.${tabname}`));
    });

    async function runFailure(point: string, outcome: RegistryOutcome, failAfterStep = false): Promise<any> {
        failurePoint = point;
        if (outcome === 'denied') {
            registryDelete.mockImplementation(async () => {
                events.push('registry.delete');
                throw new RegistryDeletionTransportUnavailableError('registry', 'denied', new Error('denied'));
            });
        } else if (point === 'cleanup.canBeDeleted') {
            registryDelete.mockImplementation(async () => {
                events.push('registry.delete');
                throw new Error('registry conversion failed');
            });
        }
        const context = makeContext(registryDelete);
        const restore = {
            name: 'prepared-transport',
            run: async () => undefined,
            revert: async () => {
                if (!context.revert.cleanupImported || context.revert.cleanupSucceeded) {
                    events.push('restore-old-payload');
                }
            }
        };
        const laterFailure = {
            name: 'later-failure',
            run: async () => { throw new Error('failure after importBatch'); }
        };

        await expect(execute('test', failAfterStep ? [restore, importBatch, laterFailure] : [restore, importBatch], context))
            .rejects.toThrow();
        return context;
    }

    const runAwaitFailures = [
        'importMultiple',
        'resetTableBuffer.TDEVC',
        'resetTableBuffer.TADIR',
        'closeConnection',
        'connect',
        'setPackageSuperpackage',
        'tadirInterface.1',
        'tadirInterface.2',
        'tadirInterface.3',
        'tadirInterface.4'
    ];

    describe.each(['allowed', 'denied'] as RegistryOutcome[])('when registry deletion is %s', outcome => {
        test.each(runAwaitFailures)('failure at %s cleans before restoring old payload', async point => {
            const context = await runFailure(point, outcome);

            expect(Transport.createToc).toHaveBeenCalledTimes(1);
            expect(cleanupTransport.addObjects).toHaveBeenCalledTimes(1);
            expect(registryDelete).toHaveBeenCalledTimes(1);
            expect(context.revert.cleanupImported).toBe(true);
            if (outcome === 'allowed') {
                expect(events).toContain('cleanup.import.live');
                expect(context.revert.cleanupSucceeded).toBe(true);
                expect(events).toContain('restore-old-payload');
                expect(events.indexOf('cleanup.import.live')).toBeLessThan(events.indexOf('restore-old-payload'));
            } else {
                expect(context.revert.cleanupSucceeded).toBe(false);
                expect(events).not.toContain('cleanup.import.test');
                expect(events).not.toContain('cleanup.import.live');
                expect(events).not.toContain('restore-old-payload');
            }
        });

        test('a failure after the completed step uses the same checkpoint before restore', async () => {
            const context = await runFailure('unused', outcome, true);

            expect(Transport.createToc).toHaveBeenCalledTimes(1);
            expect(cleanupTransport.addObjects).toHaveBeenCalledTimes(1);
            expect(registryDelete).toHaveBeenCalledTimes(1);
            expect(context.revert.cleanupImported).toBe(true);
            if (outcome === 'allowed') {
                expect(events.indexOf('registry.delete')).toBeLessThan(events.indexOf('restore-old-payload'));
            } else {
                expect(events).not.toContain('restore-old-payload');
            }
        });
    });

    test('the TDEVC and TADIR table buffers are reset after the import, before the SAP package API reads them', async () => {
        const context = makeContext(registryDelete);

        await expect(execute('test', [importBatch], context)).resolves.toBeDefined();

        expect(SystemConnector.resetTableBuffer).toHaveBeenCalledTimes(2);
        const importAt = events.indexOf('importMultiple');
        const tdevcAt = events.indexOf('resetTableBuffer.TDEVC');
        const tadirAt = events.indexOf('resetTableBuffer.TADIR');
        expect(importAt).toBeGreaterThanOrEqual(0);
        expect(tdevcAt).toBeGreaterThan(importAt);
        expect(tadirAt).toBeGreaterThan(importAt);
        expect(Math.max(tdevcAt, tadirAt)).toBeLessThan(events.indexOf('setPackageTransportLayer.1'));
        expect(Math.max(tdevcAt, tadirAt)).toBeLessThan(events.indexOf('tadirInterface.1'));
    });

    test('a backend upgrade without the table buffer reset API imports without it', async () => {
        const context = makeContext(registryDelete);
        context.missingBackendApis = ['trmServer82'];

        await expect(execute('test', [importBatch], context)).resolves.toBeDefined();

        expect(SystemConnector.resetTableBuffer).not.toHaveBeenCalled();
        expect(events).toContain('setPackageTransportLayer.1');
    });

    test('a backend upgrade from a backend without the table buffer reset API resets the buffers with the imported release', async () => {
        const context = makeContext(registryDelete);
        context.missingBackendApis = ['trmServer82'];
        context.runtime.selfUpdate = true;
        (getMissingTrmBackendApis as jest.Mock).mockResolvedValueOnce([]);

        await importBatch.run(context);

        // the imported release isn't recorded as installed yet: its version is given
        expect(getMissingTrmBackendApis).toHaveBeenCalledWith({ name: 'test-package', version: '1.0.0' });
        expect(SystemConnector.resetTableBuffer).toHaveBeenCalledTimes(2);
        const reconnectAt = (SystemConnector.closeConnection as jest.Mock).mock.invocationCallOrder[0];
        expect((getMissingTrmBackendApis as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(reconnectAt);
        expect(Math.max(events.indexOf('resetTableBuffer.TDEVC'), events.indexOf('resetTableBuffer.TADIR'))).toBeLessThan(events.indexOf('tadirInterface.1'));
    });

    test('a backend upgrade to a release still without the table buffer reset API imports without it', async () => {
        const context = makeContext(registryDelete);
        context.missingBackendApis = ['trmServer82'];
        context.runtime.selfUpdate = true;
        (getMissingTrmBackendApis as jest.Mock).mockResolvedValueOnce(['trmServer82']);

        await importBatch.run(context);

        expect(SystemConnector.resetTableBuffer).not.toHaveBeenCalled();
        expect(events).toContain('tadirInterface.1');
    });

    test('a backend upgrade from a backend with every API does not look the APIs up again', async () => {
        const context = makeContext(registryDelete);
        context.runtime.selfUpdate = true;

        await importBatch.run(context);

        expect(getMissingTrmBackendApis).not.toHaveBeenCalled();
        expect(SystemConnector.resetTableBuffer).toHaveBeenCalledTimes(2);
    });

    test('a table buffer that cannot be reset after the import is an error: the other table is still reset and the import is rolled back', async () => {
        failurePoint = 'resetTableBuffer.TDEVC';
        const context = makeContext(registryDelete);

        await expect(execute('test', [importBatch], context)).rejects.toThrow('failure at resetTableBuffer.TDEVC');

        expect(events.filter(event => event === 'resetTableBuffer.TADIR')).toHaveLength(2);
        expect(SystemConnector.setPackageTransportLayer).not.toHaveBeenCalled();
        expect(context.revert.cleanupImported).toBe(true);
        expect(context.revert.cleanupSucceeded).toBe(true);
    });

    test('the rollback resets the table buffers before it adds the imported objects to the cleanup transport', async () => {
        await runFailure('importMultiple', 'allowed');

        const resetAt = events.indexOf('resetTableBuffer.TDEVC');
        expect(resetAt).toBeGreaterThan(events.indexOf('importMultiple'));
        expect(resetAt).toBeLessThan(events.indexOf('cleanup.addObjects'));
        expect(events.indexOf('resetTableBuffer.TADIR')).toBeLessThan(events.indexOf('cleanup.addObjects'));
    });

    test('a table buffer reset that fails in the rollback is a warning: the cleanup and the restore still run', async () => {
        jest.spyOn(SystemConnector, 'resetTableBuffer').mockImplementation(async tabname => {
            events.push(`resetTableBuffer.${tabname}`);
            throw new Error(`reset ${tabname} failed`);
        });
        const context = await runFailure('importMultiple', 'allowed');

        expect(events.filter(event => event.startsWith('resetTableBuffer.'))).toEqual(['resetTableBuffer.TDEVC', 'resetTableBuffer.TADIR']);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringMatching(/^Couldn't reset the table buffers of TDEVC, TADIR before the cleanup \(reset TDEVC failed\)/));
        expect(cleanupTransport.addObjects).toHaveBeenCalledTimes(1);
        expect(context.revert.cleanupSucceeded).toBe(true);
        expect(events).toContain('restore-old-payload');
    });

    test('a rollback before the import starts does not reset the table buffers', async () => {
        const context = makeContext(registryDelete);
        context.revert.importStarted = false;

        await deleteImportedEntries(context);

        expect(SystemConnector.resetTableBuffer).not.toHaveBeenCalled();
    });

    test('a transport layer that cannot be set is a warning: the other packages are set and nothing is rolled back', async () => {
        failurePoint = 'setPackageTransportLayer.1';
        const context = makeContext(registryDelete);

        await expect(execute('test', [importBatch], context)).resolves.toBeDefined();

        expect(events).toContain('setPackageTransportLayer.2');
        expect(events).toContain('setPackageSuperpackage');
        expect(Logger.warning).toHaveBeenCalledWith(
            expect.stringMatching(/^Couldn't set transport layer .* on SAP package .* \(failure at setPackageTransportLayer\.1\): set it in SE21\.$/),
            { important: true }
        );
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(context.revert.cleanupImported).toBeFalsy();
    });

    test('a transport layer the SAP package API cannot set is a manual step, with the other package API steps', async () => {
        const context = makeContext(registryDelete);
        const dialog = () => new ClientError('DYNPRO_SEND_IN_BACKGROUND', { class: '', no: '' }, 'Screen output without connection to user.', '/ATRM/TDEVC_INTERFACE');
        jest.spyOn(SystemConnector, 'setPackageTransportLayer').mockRejectedValue(dialog());
        jest.spyOn(SystemConnector, 'setPackageSuperpackage').mockRejectedValue(dialog());

        await expect(execute('test', [importBatch], context)).resolves.toBeDefined();

        expect(context.runtime.manualSteps).toEqual([
            ...context.runtime.transports.devc.binaries.entries.tdevc.map((tdevc: any) => expect.stringMatching(new RegExp(`^(Set transport layer \\S+ on|Remove the transport layer of) SAP package ${tdevc.devclass} in SE21\\.$`))),
            'Set the superpackage of SAP package ZROOT to ZPARENT in SE21.'
        ]);
        expect(Logger.warning).not.toHaveBeenCalledWith(expect.stringContaining("Couldn't set transport layer"), expect.anything());
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(context.revert.cleanupImported).toBeFalsy();
    });

    test('a superpackage the SAP package API cannot set is a manual step: nothing is rolled back', async () => {
        const context = makeContext(registryDelete);
        jest.spyOn(SystemConnector, 'setPackageSuperpackage').mockRejectedValue(
            new ClientError('DYNPRO_SEND_IN_BACKGROUND', { class: '', no: '000' }, 'Screen output without connection to user', '/ATRM/TDEVC_INTERFACE'));

        await expect(execute('test', [importBatch], context)).resolves.toBeDefined();

        expect(context.runtime.manualSteps).toEqual(['Set the superpackage of SAP package ZROOT to ZPARENT in SE21.']);
        expect(events).toContain('tadirInterface.1');
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(context.revert.cleanupImported).toBeFalsy();
    });

    test('an imported root that already has no superpackage is left alone: no package API call, no manual step', async () => {
        // SAP_BASIS 700: removing a superpackage sends a dialog, so a needless clear became a manual step
        const context = makeContext(registryDelete);
        context.runtime.rootDevclassBeforeImport = undefined;
        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue({ devclass: 'ZROOT', parentcl: '' });
        jest.spyOn(SystemConnector, 'clearPackageSuperpackage').mockRejectedValue(
            new ClientError('DYNPRO_SEND_IN_BACKGROUND', { class: '', no: '000' }, 'Screen output without connection to user', '/ATRM/TDEVC_INTERFACE'));

        await expect(execute('test', [importBatch], context)).resolves.toBeDefined();

        expect(SystemConnector.clearPackageSuperpackage).not.toHaveBeenCalled();
        expect(SystemConnector.setPackageSuperpackage).not.toHaveBeenCalled();
        expect(context.runtime.manualSteps).toBeUndefined();
    });

    test('an imported root that already has its superpackage is left alone', async () => {
        const context = makeContext(registryDelete);
        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue({ devclass: 'ZROOT', parentcl: 'ZPARENT' });

        await expect(execute('test', [importBatch], context)).resolves.toBeDefined();

        expect(SystemConnector.setPackageSuperpackage).not.toHaveBeenCalled();
        expect(context.runtime.manualSteps).toBeUndefined();
    });

    test('a superpackage failure with a message is a real error: the import is rolled back', async () => {
        const context = makeContext(registryDelete);
        jest.spyOn(SystemConnector, 'setPackageSuperpackage').mockRejectedValue(
            new ClientError('TRM_RFC_EXCEPTION', { class: 'PAK', no: '012' }, 'No authorization', '/ATRM/TDEVC_INTERFACE'));

        await expect(execute('test', [importBatch], context)).rejects.toThrow('No authorization');

        expect(context.runtime.manualSteps).toBeUndefined();
        expect(context.revert.cleanupImported).toBe(true);
    });

    test('the shared checkpoint contains each imported entry once plus generated objects', async () => {
        await runFailure('connect', 'allowed');

        const entries = cleanupTransport.addObjects.mock.calls[0][0];
        expect(entries).toEqual(expect.arrayContaining([
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' },
            { pgmid: 'R3TR', object: 'CLAS', objName: 'Z_TWO' },
            { pgmid: 'R3TR', object: 'TABL', objName: 'Z_THREE' },
            { pgmid: 'R3TR', object: 'DEVC', objName: 'ZGENERATED' },
            { pgmid: 'R3TR', object: 'NSPC', objName: '/TEST/' }
        ]));
        expect(entries).toHaveLength(5);
    });

    test('a failure after import keeps the objects backed up by the upgrade out of the cleanup: the backup restores them', async () => {
        const context = makeContext(registryDelete);
        context.runtime.cleanupPlan = { backupObjects: [{ pgmid: 'R3TR', object: 'TABL', objName: 'z_three' }] };
        failurePoint = 'connect';
        const restore = { name: 'restore', run: async () => undefined, revert: async () => undefined };

        await expect(execute('test', [restore, importBatch], context)).rejects.toThrow('failure at connect');

        const entries = cleanupTransport.addObjects.mock.calls[0][0];
        expect(entries).not.toContainEqual({ pgmid: 'R3TR', object: 'TABL', objName: 'Z_THREE' });
        expect(entries).toContainEqual({ pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' });
        expect(context.revert.cleanupSucceeded).toBe(true);
    });

    test('imported customizing is copied into the cleanup transport instead of added without its keys', async () => {
        const context = makeContext(registryDelete);
        context.runtime.transports.cust[0].binaries.entries.e071 = [{ pgmid: 'R3TR', object: 'TABU', objName: 'ZCUST_TABLE' }];
        failurePoint = 'connect';
        const restore = { name: 'restore', run: async () => undefined, revert: async () => undefined };

        await expect(execute('test', [restore, importBatch], context)).rejects.toThrow();

        expect(cleanupTransport.addObjects.mock.calls[0][0]).not.toContainEqual({ pgmid: 'R3TR', object: 'TABU', objName: 'ZCUST_TABLE' });
        expect(cleanupTransport.addObjectsFromTransport).toHaveBeenCalledWith('DEVK900003');
        expect(events.indexOf('cleanup.addObjectsFromTransport.DEVK900003')).toBeLessThan(events.indexOf('registry.delete'));
        expect(context.revert.cleanupSucceeded).toBe(true);
    });

    test('translation entries are omitted from the rollback deletion transport', async () => {
        const context = makeContext(registryDelete);
        context.revert.importedEntries = [
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' },
            { pgmid: ' lang ', object: 'REPT', objName: 'Z_ONE' }
        ];

        await deleteImportedEntries(context);

        const entries = cleanupTransport.addObjects.mock.calls[0][0];
        expect(entries).toContainEqual({ pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' });
        expect(entries).not.toContainEqual({ pgmid: ' lang ', object: 'REPT', objName: 'Z_ONE' });
        expect(context.revert.cleanupSucceeded).toBe(true);
    });

    test('customizing transport not imported on the system is skipped', async () => {
        const context = makeContext(registryDelete);
        (context.runtime.transports.cust[0].instance.getE070 as jest.Mock).mockResolvedValue(undefined);
        failurePoint = 'importMultiple';
        const restore = { name: 'restore', run: async () => undefined, revert: async () => undefined };

        await expect(execute('test', [restore, importBatch], context)).rejects.toThrow('failure at importMultiple');

        expect(cleanupTransport.addObjectsFromTransport).not.toHaveBeenCalled();
        expect(context.revert.cleanupSucceeded).toBe(true);
    });

    test('a failed customizing copy still releases the cleanup and temporary packages but blocks old payload restore', async () => {
        const context = await runFailure('cleanup.addObjectsFromTransport.DEVK900003', 'allowed', true);

        // the cleanup restarts in a new transport: the workbench objects are added again
        expect(Transport.createToc).toHaveBeenCalledTimes(2);
        expect(cleanupTransport.addObjects).toHaveBeenCalledTimes(2);
        expect(registryDelete).toHaveBeenCalledTimes(1);
        expect(SystemConnector.deleteTemporaryPackage).toHaveBeenCalledWith('$TMP');
        expect(context.revert.cleanupImported).toBe(true);
        expect(context.revert.cleanupSucceeded).toBe(false);
        expect(events).not.toContain('restore-old-payload');
    });

    test('a customizing copy that leaves the cleanup transport unusable restarts the cleanup without customizing', async () => {
        // SAP writes the copied entries before the sort that fails (TR 080 in a client without
        // transports): every later sort of the same transport fails with the same error
        const poisoned = { ...cleanupTransport, trkorr: 'DEVK9POISON', entries: [] as any[] };
        poisoned.addObjects = jest.fn(async function (entries: any[]) { this.entries.push(...entries); });
        poisoned.addObjectsFromTransport = jest.fn(async () => {
            events.push('poisoned.addObjectsFromTransport');
            throw new Error('You cannot transport client-specific objects');
        });
        poisoned.removeComments = jest.fn(async () => {
            throw new Error('You cannot transport client-specific objects');
        });
        poisoned.canBeDeleted = jest.fn(async () => true);
        poisoned.delete = jest.fn(async () => { events.push('poisoned.delete'); });
        poisoned.release = jest.fn(async () => { throw new Error('poisoned transport released'); });
        (Transport.createToc as jest.Mock)
            .mockImplementationOnce(async () => poisoned)
            .mockImplementationOnce(async () => {
                events.push('cleanup.createToc');
                return cleanupTransport;
            });
        const context = await runFailure('unused', 'allowed', true);

        expect(poisoned.delete).toHaveBeenCalledTimes(1);
        expect(events.indexOf('poisoned.delete')).toBeLessThan(events.indexOf('cleanup.createToc'));
        expect(poisoned.release).not.toHaveBeenCalled();
        // the new transport holds the workbench objects only, and deletes them
        expect(cleanupTransport.addObjects.mock.calls[0][0]).toEqual(poisoned.addObjects.mock.calls[0][0]);
        expect(cleanupTransport.addObjectsFromTransport).not.toHaveBeenCalled();
        expect(cleanupTransport.removeComments).toHaveBeenCalledTimes(1);
        expect(registryDelete).toHaveBeenCalledTimes(1);
        expect(events).toContain('cleanup.import.live');
        expect(context.revert.cleanupTransport).toBe(cleanupTransport);
        // the customizing is still on the system: the rollback is incomplete and nothing is restored on top of it
        expect(context.revert.cleanupSucceeded).toBe(false);
        expect(events).not.toContain('restore-old-payload');
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('Could not add customizing of transport DEVK900003'));
    });

    test('the cleanup continues in a new transport when the unusable one cannot be deleted', async () => {
        const poisoned = { ...cleanupTransport, trkorr: 'DEVK9POISON', entries: [] as any[] };
        poisoned.addObjects = jest.fn(async () => undefined);
        poisoned.addObjectsFromTransport = jest.fn(async () => { throw new Error('You cannot transport client-specific objects'); });
        poisoned.canBeDeleted = jest.fn(async () => true);
        poisoned.delete = jest.fn(async () => { throw new Error('delete failed'); });
        (Transport.createToc as jest.Mock)
            .mockImplementationOnce(async () => poisoned)
            .mockImplementationOnce(async () => cleanupTransport);
        const context = await runFailure('unused', 'allowed', true);

        expect(poisoned.delete).toHaveBeenCalledTimes(1);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('Could not delete cleanup transport DEVK9POISON'));
        expect(cleanupTransport.addObjects).toHaveBeenCalledTimes(1);
        expect(events).toContain('cleanup.import.live');
        expect(context.revert.cleanupSucceeded).toBe(false);
    });

    test('excludes a transport slot from import and from the revert checkpoint when it was never actually uploaded', async () => {
        // Regression test: mirrors "Skipping import DEVC transport" - when the install
        // devclass is generated directly (generateDevclass.ts) instead of importing the
        // package's own DEVC transport, that slot's `instance` is never set. Its registry
        // payload can still describe a devclass (e.g. the package's original ZEXPERIMENTAL)
        // that was never created on the target system at all. If that payload leaked into
        // the revert checkpoint, the deletion transport would reference a non-existent
        // package and SAP would reject the whole cleanup ("Package ... does not exist"),
        // aborting revert entirely and leaving everything that WAS created behind.
        const context = makeContext(registryDelete);
        const devcInstance = context.runtime.transports.devc.instance;
        context.runtime.transports.devc.instance = undefined;
        failurePoint = 'connect';
        const restore = { name: 'restore', run: async () => undefined, revert: async () => undefined };

        await expect(execute('test', [restore, importBatch], context)).rejects.toThrow();

        const importedTransportsArg = (Transport.importMultiple as jest.Mock).mock.calls[0][0];
        expect(importedTransportsArg).not.toContain(devcInstance);

        const entries = cleanupTransport.addObjects.mock.calls[0][0];
        expect(entries).not.toContainEqual({ pgmid: 'R3TR', object: 'CLAS', objName: 'Z_TWO' });
        expect(entries).toEqual(expect.arrayContaining([
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' },
            { pgmid: 'R3TR', object: 'TABL', objName: 'Z_THREE' },
            { pgmid: 'R3TR', object: 'DEVC', objName: 'ZGENERATED' },
            { pgmid: 'R3TR', object: 'NSPC', objName: '/TEST/' }
        ]));
        expect(entries).toHaveLength(4);
    });

    test('a single object SAP refuses to add does not block cleanup of everything else', async () => {
        // Regression test: SAP's ADD_OBJS_TR can reject the WHOLE batch call when even
        // one object's bookkept current package doesn't exist on the target (e.g. a
        // namespace-rejected object left referencing a devclass that was only ever a
        // transient placeholder - see importedTransports). The batch call must fall back
        // to adding objects one at a time so the generated devclass (and any other
        // addable object) still gets cleaned up, instead of one poisoned entry blocking
        // everything.
        const context = makeContext(registryDelete);
        context.revert.sapPackages = ['/ATRM/EXP'];
        context.revert.namespace = undefined;
        context.revert.importedEntries = [
            { pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_EXPERIMENTAL1' },
            { pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_EXPERIMENTAL2' }
        ];
        cleanupTransport.addObjects = jest.fn(async function (entries: any[]) {
            if (entries.some(entry => entry.object === 'CLAS')) {
                throw new Error('Package ZEXPERIMENTAL does not exist');
            }
            this.entries.push(...entries);
        });

        // The function still surfaces a failure overall (not everything could be
        // cleaned up), but that must not come at the cost of losing partial cleanup.
        await expect(deleteImportedEntries(context)).rejects.toThrow('Package ZEXPERIMENTAL does not exist');

        // First attempt is the batch call (all 3 entries); it fails because of the
        // CLAS entries, so it must retry one at a time.
        expect(cleanupTransport.addObjects).toHaveBeenNthCalledWith(1, expect.arrayContaining([
            { pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_EXPERIMENTAL1' },
            { pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_EXPERIMENTAL2' },
            { pgmid: 'R3TR', object: 'DEVC', objName: '/ATRM/EXP' }
        ]), false);
        expect(cleanupTransport.addObjects).toHaveBeenCalledWith([{ pgmid: 'R3TR', object: 'DEVC', objName: '/ATRM/EXP' }], false);
        // The generated devclass got cleaned up despite the two CLAS failures.
        expect(cleanupTransport.entries).toContainEqual({ pgmid: 'R3TR', object: 'DEVC', objName: '/ATRM/EXP' });
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('ZCL_EXPERIMENTAL1'));
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('ZCL_EXPERIMENTAL2'));
        // Not everything could be cleaned up: this must still be reported as a
        // failure, so a later revert step doesn't restore old data on top of objects
        // that remain in the system.
        expect(context.revert.cleanupSucceeded).toBe(false);
    });

    test('imported objects still in a package that does not exist are staged, then deleted with the staging package', async () => {
        // A renamed install imports into the original package names: a failure before the import is finalized
        // leaves the objects assigned to a package that was never created.
        const context = makeContext(registryDelete);
        context.revert.sapPackages = [];
        context.revert.namespace = undefined;
        context.revert.importedEntries = [{ pgmid: 'R3TR', object: 'PROG', objName: '/NS/PROG' }];
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValueOnce([{ pgmid: 'R3TR', object: 'PROG', objName: '/NS/PROG', devclass: '/NS/ORIGINAL' }]);
        cleanupTransport.addObjects = jest.fn(async function (entries: any[]) { this.entries.push(...entries); });

        await deleteImportedEntries(context);

        const staging = context.revert.stagingPackages[0];
        expect(staging).toMatch(/^ZTRM_DELE_/);
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith({ pgmid: 'R3TR', object: 'PROG', objName: '/NS/PROG', devclass: staging, srcsystem: 'TRM' });
        expect(cleanupTransport.entries).toEqual(expect.arrayContaining([
            { pgmid: 'R3TR', object: 'PROG', objName: '/NS/PROG' },
            { pgmid: 'R3TR', object: 'DEVC', objName: staging }
        ]));
        expect(SystemConnector.createPackage).toHaveBeenCalledWith(expect.objectContaining({ devclass: staging, pdevclass: 'ZTST' }));
        expect(context.revert.cleanupSucceeded).not.toBe(false);
    });

    test('a namespace refusing the staging package falls back to a customer staging package', async () => {
        const context = makeContext(registryDelete);
        context.revert.sapPackages = [];
        context.revert.namespace = undefined;
        context.revert.importedEntries = [{ pgmid: 'R3TR', object: 'PROG', objName: '/NS/PROG' }];
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValueOnce([{ pgmid: 'R3TR', object: 'PROG', objName: '/NS/PROG', devclass: '/NS/ORIGINAL' }]);
        (SystemConnector.getNamespace as jest.Mock).mockResolvedValue({ trnspacet: { namespace: '/NS/' } });
        (SystemConnector.createPackage as jest.Mock).mockImplementation(async (pkg: any) => {
            if (pkg.devclass.startsWith('/NS/')) {
                throw new Error('No valid change license exists for namespace /NS/');
            }
        });
        cleanupTransport.addObjects = jest.fn(async function (entries: any[]) { this.entries.push(...entries); });

        await deleteImportedEntries(context);

        const staging = context.revert.stagingPackages.find((devclass: string) => devclass.startsWith('ZTRM_DELE_'));
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: '/NS/PROG', devclass: staging }));
        expect(cleanupTransport.entries).toContainEqual({ pgmid: 'R3TR', object: 'DEVC', objName: staging });
        (SystemConnector.getNamespace as jest.Mock).mockResolvedValue(undefined);
        (SystemConnector.createPackage as jest.Mock).mockReset();
    });

    test('an object that cannot be staged does not stop the cleanup of the others', async () => {
        const context = makeContext(registryDelete);
        context.revert.sapPackages = ['ZGEN'];
        context.revert.namespace = undefined;
        context.revert.importedEntries = [{ pgmid: 'R3TR', object: 'PROG', objName: '/NS/PROG' }];
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValueOnce([{ pgmid: 'R3TR', object: 'PROG', objName: '/NS/PROG', devclass: '/NS/ORIGINAL' }]);
        (SystemConnector.tadirInterface as jest.Mock).mockImplementation(async (object: any) => {
            if (object.objName === '/NS/PROG') {
                throw new Error('Object PROG /NS/PROG cannot be assigned to package');
            }
        });
        cleanupTransport.addObjects = jest.fn(async function (entries: any[]) {
            if (entries.some(entry => entry.objName === '/NS/PROG')) {
                throw new Error('Package /NS/ORIGINAL does not exist');
            }
            this.entries.push(...entries);
        });

        await expect(deleteImportedEntries(context)).rejects.toThrow('Package /NS/ORIGINAL does not exist');

        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('Could not stage R3TR PROG /NS/PROG'));
        expect(cleanupTransport.entries).toContainEqual({ pgmid: 'R3TR', object: 'DEVC', objName: 'ZGEN' });
        (SystemConnector.tadirInterface as jest.Mock).mockReset();
    });

    test('temporary imported package uses dedicated deletion API and is omitted from cleanup transport', async () => {
        const context = makeContext(registryDelete);
        context.revert.sapPackages = [];
        context.revert.importedEntries = [
            { pgmid: 'R3TR', object: 'DEVC', objName: '$TMP' },
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_TMP_PROGRAM' }
        ];

        await deleteImportedEntries(context);

        expect(SystemConnector.deleteTemporaryPackage).toHaveBeenCalledWith('$TMP');
        expect(cleanupTransport.addObjects).toHaveBeenCalledWith([
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_TMP_PROGRAM' },
            { pgmid: 'R3TR', object: 'NSPC', objName: '/TEST/' }
        ], false);
        expect(cleanupTransport.addObjects.mock.calls[0][0]).not.toContainEqual(
            { pgmid: 'R3TR', object: 'DEVC', objName: '$TMP' }
        );
    });

    test('reports denied workbench cleanup after attempting every temporary-package cleanup', async () => {
        const context = makeContext(registryDelete);
        context.revert.sapPackages = ['$TMP', '$OTHER'];
        const authorizationError = new RegistryDeletionTransportUnavailableError('registry', 'denied', new Error('denied'));
        registryDelete.mockRejectedValue(authorizationError);
        (SystemConnector.deleteTemporaryPackage as jest.Mock)
            .mockRejectedValueOnce(new Error('first temporary cleanup failed'))
            .mockResolvedValueOnce(undefined);

        await expect(deleteImportedEntries(context)).rejects.toBe(authorizationError);

        // The released cleanup transport can't be deleted: the authorization error is reported as is.
        expect(cleanupTransport.delete).not.toHaveBeenCalled();
        expect(SystemConnector.deleteTemporaryPackage).toHaveBeenNthCalledWith(1, '$TMP');
        expect(SystemConnector.deleteTemporaryPackage).toHaveBeenNthCalledWith(2, '$OTHER');
        expect(context.revert.cleanupImported).toBe(true);
        expect(context.revert.cleanupSucceeded).toBe(false);
    });

    test('rollback cleanup does not overwrite the upgrade deletion transport snapshot', async () => {
        const context = makeContext(registryDelete);
        const upgradeSnapshot = {
            trkorr: 'DEVK9UPGRADE',
            entries: undefined,
            binaries: { header: Buffer.from('old-h'), data: Buffer.from('old-d') }
        };
        context.revert.dele = upgradeSnapshot;
        const laterFailure = { name: 'later', run: async () => { throw new Error('later'); } };

        await expect(execute('test', [importBatch, laterFailure], context)).rejects.toThrow();

        expect(context.revert.dele).toBe(upgradeSnapshot);
        expect(context.runtime.dele.trkorr).toBe('DEVK9CLEAN');
    });

    test('snapshots package transport layers before finalization edits', async () => {
        const context = makeContext(registryDelete);
        context.runtime.update = { getDevclass: () => 'ZROOT' };
        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue({ devclass: 'ZROOT', pdevclass: 'OLD_LAYER' });
        await importBatch.run(context);

        expect(context.revert.packageTransportLayers).toEqual([
            { devclass: 'ZROOT', transportLayer: 'OLD_LAYER' },
            { devclass: 'ZSUB', transportLayer: 'OLD_LAYER' }
        ]);
        context.revert.cleanupImported = true;
        context.revert.cleanupSucceeded = true;
        await cleanupCheckpoint.revert(context);
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZROOT', 'OLD_LAYER');
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZSUB', 'OLD_LAYER');
    });

    test('does not restore layers for packages created by a first install', async () => {
        const context = makeContext(registryDelete);
        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue({ devclass: 'ZROOT', pdevclass: 'SOURCE_LAYER' });

        await importBatch.run(context);

        expect(context.revert.packageTransportLayers || []).toEqual([]);
    });

    test('an existing cleanup transport is reused rather than replaced', async () => {
        const context = makeContext(registryDelete);
        context.revert.cleanupTransport = cleanupTransport;
        failurePoint = 'connect';
        const restore = { name: 'restore', run: async () => undefined, revert: async () => undefined };

        await expect(execute('test', [restore, importBatch], context)).rejects.toThrow();

        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(context.revert.cleanupTransport).toBe(cleanupTransport);
        expect(cleanupTransport.addObjects).toHaveBeenCalledTimes(1);
    });

    test('cleanup transport creation happens during revert after import and blocks old payload restore on failure', async () => {
        failurePoint = 'cleanup.createToc';
        const context = makeContext(registryDelete);
        const restore = {
            name: 'restore',
            run: async () => undefined,
            revert: async () => {
                if (!context.revert.cleanupImported || context.revert.cleanupSucceeded) {
                    events.push('restore-old-payload');
                }
            }
        };

        const laterFailure = { name: 'later', run: async () => { throw new Error('later'); } };
        await expect(execute('test', [restore, importBatch, laterFailure], context)).rejects.toThrow();

        expect(Transport.importMultiple).toHaveBeenCalledTimes(1);
        expect(registryDelete).not.toHaveBeenCalled();
        expect(context.revert.cleanupSucceeded).toBe(false);
        expect(events).not.toContain('restore-old-payload');
    });

    test('a backend without trmServer7 imports one transport at a time, SAP packages first', async () => {
        const context = makeContext(registryDelete);
        context.missingBackendApis = ['trmServer7', 'trmServer8'];
        context.runtime.selfUpdate = true;

        await importBatch.run(context);

        expect(Transport.importMultiple).not.toHaveBeenCalled();
        const transports = [
            context.runtime.transports.devc.instance,
            context.runtime.transports.tadir.instance,
            context.runtime.transports.lang.instance,
            context.runtime.transports.cust[0].instance
        ];
        const order = transports.map(transport => {
            // a backend upgrade: tp's status is followed without calling the TRM APIs
            expect(transport.import).toHaveBeenCalledWith(false, { backendUpgrade: true });
            return (transport.import as jest.Mock).mock.invocationCallOrder[0];
        });
        expect(order).toEqual([...order].sort((a, b) => a - b));
        // the connection is reopened before each following import, and once after the last one
        const reconnects = (SystemConnector.closeConnection as jest.Mock).mock.invocationCallOrder;
        expect(reconnects).toHaveLength(transports.length);
        for (let i = 1; i < order.length; i++) {
            expect(reconnects.some(call => call > order[i - 1] && call < order[i])).toBe(true);
        }
        // trm-server/trm-rest upgrades are not rolled back after the import: nothing to back up
        expect(Transport.createToc).not.toHaveBeenCalled();
        // and they are recorded as installed right after it
        expect(recordInstalledRelease).toHaveBeenCalledWith(context);
    });

    test('a backend without trmServer7 stops at the first failed import', async () => {
        const context = makeContext(registryDelete);
        context.missingBackendApis = ['trmServer7', 'trmServer8'];
        context.runtime.selfUpdate = true;
        (context.runtime.transports.devc.instance.import as jest.Mock).mockResolvedValue(12);

        await expect(importBatch.run(context)).rejects.toThrow(/Import of transport DEVK900001: .*return code 12/);

        expect(context.runtime.transports.tadir.instance.import).not.toHaveBeenCalled();
        expect(context.revert.importStarted).toBe(true);
        // the imported release is reconnected and checked before the import error is reported
        expect(SystemConnector.closeConnection).toHaveBeenCalledTimes(1);
        expect(SystemConnector.ping).toHaveBeenCalledTimes(1);
        expect(recordInstalledRelease).not.toHaveBeenCalled();
    });

    test.each([8, 12, -1])('a batch transport ending with return code %s fails the import, after every transport is checked', async rc => {
        const context = makeContext(registryDelete);
        (Transport.importMultiple as jest.Mock).mockResolvedValueOnce([
            { trkorr: 'DEVK900001', rc: 4 },
            { trkorr: 'DEVK900002', rc, message: 'A tool used by tp produced errors' },
            { trkorr: 'DEVK900003', rc: 0 }
        ]);

        await expect(importBatch.run(context)).rejects.toThrow(/Import of transport DEVK900002: .*(return code|no return code).*A tool used by tp produced errors/);
        expect(context.revert.importStarted).toBe(true);
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
    });

    test('with ignoreImportErrors, batch return codes from 8 are logged and the import completes', async () => {
        const context = makeContext(registryDelete);
        context.ignoreImportErrors = true;
        (Transport.importMultiple as jest.Mock).mockResolvedValueOnce([
            { trkorr: 'DEVK900001', rc: 8, message: 'A tool used by tp produced errors' },
            { trkorr: 'DEVK900002', rc: 12 }
        ]);

        await expect(importBatch.run(context)).resolves.toBeUndefined();
        expect(Logger.error).toHaveBeenCalledWith(expect.stringContaining('DEVK900001'), { important: true });
        expect(Logger.error).toHaveBeenCalledWith(expect.stringContaining('DEVK900002'), { important: true });
    });

    test('a failed batch import reads the import logs of the failed transport into the error, with the log folder', async () => {
        const context = makeContext(registryDelete);
        context.transLogFolder = '/logs';
        (Transport.importMultiple as jest.Mock).mockResolvedValueOnce([
            { trkorr: 'DEVK900001', rc: 4 },
            { trkorr: 'DEVK900002', rc: 8, message: 'A tool used by tp produced errors' }
        ]);
        const enriched = new TransportImportError('DEVK900002', 8, 'Import of transport DEVK900002', undefined, { errors: ['Generation: syntax error'], folder: '/logs/uuid' });
        (withImportLogs as jest.Mock).mockResolvedValueOnce(enriched);

        await expect(importBatch.run(context)).rejects.toBe(enriched);

        expect(withImportLogs).toHaveBeenCalledTimes(1);
        expect(withImportLogs).toHaveBeenCalledWith(expect.objectContaining({ trkorr: 'DEVK900002', rc: 8 }), { transLogFolder: '/logs' });
        expect(context.revert.importStarted).toBe(true);
    });

    test('a backend without trmServer7 reads the import logs of the transport that failed', async () => {
        const context = makeContext(registryDelete);
        context.missingBackendApis = ['trmServer7', 'trmServer8'];
        (context.runtime.transports.devc.instance.import as jest.Mock).mockResolvedValue(8);

        await expect(importBatch.run(context)).rejects.toThrow(/Import of transport DEVK900001: .*return code 8/);

        expect(withImportLogs).toHaveBeenCalledWith(expect.objectContaining({ trkorr: 'DEVK900001', rc: 8 }), { transLogFolder: undefined });
        expect(context.runtime.transports.tadir.instance.import).not.toHaveBeenCalled();
    });

    test('with ignoreImportErrors, every ignored failure is logged with the log folder', async () => {
        const context = makeContext(registryDelete);
        context.ignoreImportErrors = true;
        context.transLogFolder = '/logs';
        (Transport.importMultiple as jest.Mock).mockResolvedValueOnce([
            { trkorr: 'DEVK900001', rc: 8 },
            { trkorr: 'DEVK900002', rc: 4 },
            { trkorr: 'DEVK900003', rc: 12 }
        ]);

        await expect(importBatch.run(context)).resolves.toBeUndefined();

        expect((logIgnoredImportError as jest.Mock).mock.calls.map(([error, options]) => [error.trkorr, options])).toEqual([
            ['DEVK900001', { transLogFolder: '/logs' }],
            ['DEVK900003', { transLogFolder: '/logs' }]
        ]);
        expect(withImportLogs).not.toHaveBeenCalled();
    });

    test('a trm-server upgrade reads the import logs only once the imported release is reconnected', async () => {
        const context = makeContext(registryDelete);
        context.runtime.selfUpdate = true;
        context.transLogFolder = '/logs';
        (Transport.importMultiple as jest.Mock).mockResolvedValueOnce([
            { trkorr: 'DEVK900001', rc: 8 }
        ]);

        await expect(importBatch.run(context)).rejects.toThrow(/Import of transport DEVK900001: .*return code 8/);

        const pinged = (SystemConnector.ping as jest.Mock).mock.invocationCallOrder[0];
        expect((withImportLogs as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(pinged);
    });

    test('a trm-server upgrade with ignoreImportErrors logs the ignored failures once reconnected', async () => {
        const context = makeContext(registryDelete);
        context.runtime.selfUpdate = true;
        context.ignoreImportErrors = true;
        context.transLogFolder = '/logs';
        (Transport.importMultiple as jest.Mock).mockResolvedValueOnce([
            { trkorr: 'DEVK900001', rc: 8 }
        ]);

        await importBatch.run(context);

        const pinged = (SystemConnector.ping as jest.Mock).mock.invocationCallOrder[0];
        expect(logIgnoredImportError).toHaveBeenCalledWith(expect.objectContaining({ trkorr: 'DEVK900001' }), { transLogFolder: '/logs' });
        expect((logIgnoredImportError as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(pinged);
    });

    test('batch return codes up to 4 complete the import', async () => {
        const context = makeContext(registryDelete);
        (Transport.importMultiple as jest.Mock).mockResolvedValueOnce([
            { trkorr: 'DEVK900001', rc: 4 },
            { trkorr: 'DEVK900002', rc: 0 }
        ]);

        await expect(importBatch.run(context)).resolves.toBeUndefined();
    });

    test('only the TADIR entries that differ from the live ones are written after the import', async () => {
        const context = makeContext(registryDelete);
        context.rawInput.installData.installDevclass = { keepOriginal: true, replacements: [] };
        // the imported packages keep their source transport layer: no default layer is needed
        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue({ devclass: 'ZROOT', pdevclass: 'SOURCE_LAYER' });
        context.runtime.transports.tadir.binaries.entries.tadir = [
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_SAME', devclass: 'ZROOT' },
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_SOURCE', devclass: 'ZROOT' },
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_MOVED', devclass: 'ZROOT' }
        ];
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValue([
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_SAME', devclass: 'ZROOT', srcsystem: 'TRM' },
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_SOURCE', devclass: 'ZROOT', srcsystem: 'DEV' },
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_MOVED', devclass: 'ZOTHER', srcsystem: 'TRM' }
        ]);

        await importBatch.run(context);

        const written = (SystemConnector.tadirInterface as jest.Mock).mock.calls.map(([o]: any[]) => o.objName).filter((name: string) => name.startsWith('Z_'));
        expect(written).toEqual(['Z_SOURCE', 'Z_MOVED']);
    });

    test('a trm-server upgrade checks the user can call the imported release', async () => {
        const context = makeContext(registryDelete);
        context.runtime.selfUpdate = true;
        (SystemConnector.ping as jest.Mock).mockRejectedValueOnce(new Error('User TESTER is not authorized to execute TRM RFC functions'));

        await expect(importBatch.run(context)).rejects.toThrow(/Grant TESTER authorization object ZTRM_AUTH \(ACTVT 16\)/);
        expect(recordInstalledRelease).not.toHaveBeenCalled();

        expect(Transport.importMultiple).toHaveBeenCalledTimes(1);
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
    });

    test('a trm-server upgrade imports in batch without TRM API calls, then reconnects and checks the release before reporting an import error', async () => {
        const context = makeContext(registryDelete);
        context.runtime.selfUpdate = true;
        (Transport.importMultiple as jest.Mock).mockResolvedValueOnce([
            { trkorr: 'DEVK900001', rc: 8, message: 'A tool used by tp produced errors' }
        ]);

        await expect(importBatch.run(context)).rejects.toThrow(/Import of transport DEVK900001: .*return code 8/);

        expect((Transport.importMultiple as jest.Mock).mock.calls[0][3]).toEqual({ backendUpgrade: true });
        const imported = (Transport.importMultiple as jest.Mock).mock.invocationCallOrder[0];
        const closed = (SystemConnector.closeConnection as jest.Mock).mock.invocationCallOrder[0];
        const pinged = (SystemConnector.ping as jest.Mock).mock.invocationCallOrder[0];
        expect(imported).toBeLessThan(closed);
        expect(closed).toBeLessThan(pinged);
        expect(recordInstalledRelease).not.toHaveBeenCalled();
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
    });

    test('a trm-server upgrade whose imported release cannot be loaded tells how to regenerate it', async () => {
        const context = makeContext(registryDelete);
        context.runtime.selfUpdate = true;
        context.rawInput.packageData.name = 'trm-server';
        (SystemConnector.getDest as jest.Mock).mockReturnValue('TST');
        (SystemConnector.ping as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('Syntax error in program /ATRM/SAPLSERVER'), { exceptionType: 'RFC_ABAP_RUNTIME_FAILURE' }));

        await expect(importBatch.run(context)).rejects.toThrow(/\/\$TAB TFDIR and \/\$TAB ENLFDIR\) and regenerate program \/ATRM\/SAPLSERVER/);
        expect(recordInstalledRelease).not.toHaveBeenCalled();
    });

    test('a trm-server upgrade refreshes the fixed TADIR transport text after import', async () => {
        const context = makeContext(registryDelete);
        context.runtime.selfUpdate = true;
        context.rawInput.packageData.name = 'trm-server';
        context.runtime.package.data.manifest.name = 'trm-server';
        context.runtime.transports.tadir.instance.trkorr = 'TRMK900000';

        await importBatch.run(context);

        expect(SystemConnector.refreshTransportTmsTxt).toHaveBeenCalledWith('TRMK900000');
        expect((Transport.importMultiple as jest.Mock).mock.invocationCallOrder[0])
            .toBeLessThan((SystemConnector.refreshTransportTmsTxt as jest.Mock).mock.invocationCallOrder[0]);
    });

    test('a fixed TADIR text-refresh failure does not abort a trm-rest upgrade', async () => {
        const context = makeContext(registryDelete);
        context.runtime.selfUpdate = true;
        context.rawInput.packageData.name = 'trm-rest';
        context.runtime.package.data.manifest.name = 'trm-rest';
        context.runtime.transports.tadir.instance.trkorr = 'TRMK900001';
        (SystemConnector.refreshTransportTmsTxt as jest.Mock).mockRejectedValueOnce(new Error('refresh failed'));

        await expect(importBatch.run(context)).resolves.toBeUndefined();
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('refresh failed'), true);
        expect(recordInstalledRelease).toHaveBeenCalledWith(context);
    });

    test('a failed trm-server upgrade import is left in place, without backup or rollback', async () => {
        const context = makeContext(registryDelete);
        context.missingBackendApis = ['trmServer7', 'trmServer8'];
        context.runtime.selfUpdate = true;
        const originalError = new Error('import failed');
        (context.runtime.transports.devc.instance.import as jest.Mock).mockRejectedValue(originalError);

        await expect(importBatch.run(context)).rejects.toBe(originalError);
        await expect(importBatch.revert(context)).resolves.toBeUndefined();
        // the cleanup checkpoint doesn't delete them either
        await expect(cleanupCheckpoint.revert(context)).resolves.toBeUndefined();

        expect(SystemConnector.getExistingObjects).not.toHaveBeenCalled();
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(SystemConnector.deleteTemporaryPackage).not.toHaveBeenCalled();
        expect(Logger.warning).toHaveBeenCalledTimes(1);
        expect(Logger.warning).toHaveBeenCalledWith(
            expect.stringContaining('was imported and is not rolled back'),
            { important: true }
        );
    });

    test('failure adding checkpoint entries during revert blocks old payload restore', async () => {
        failurePoint = 'cleanup.addObjects';
        const context = makeContext(registryDelete);
        const restore = {
            name: 'restore',
            run: async () => undefined,
            revert: async () => {
                if (!context.revert.cleanupImported || context.revert.cleanupSucceeded) {
                    events.push('restore-old-payload');
                }
            }
        };

        const laterFailure = { name: 'later', run: async () => { throw new Error('later'); } };
        await expect(execute('test', [restore, importBatch, laterFailure], context)).rejects.toThrow();

        expect(Transport.importMultiple).toHaveBeenCalledTimes(1);
        expect(registryDelete).not.toHaveBeenCalled();
        expect(cleanupTransport.delete).toHaveBeenCalledTimes(1);
        expect(context.revert.cleanupSucceeded).toBe(false);
        expect(events).not.toContain('restore-old-payload');
    });

    describe.each(['allowed', 'denied'] as RegistryOutcome[])('alternate finalization branches with deletion %s', outcome => {
        test('failure clearing an imported root package is cleaned first', async () => {
            const context = makeContext(registryDelete);
            context.runtime.rootDevclassBeforeImport.parentcl = '';
            // the import brought the source superpackage: clearing it is a real change
            (SystemConnector.getDevclass as jest.Mock).mockResolvedValue({ devclass: 'ZROOT', parentcl: 'ZSOURCE_PARENT' });
            failurePoint = 'clearPackageSuperpackage';
            if (outcome === 'denied') {
                registryDelete.mockRejectedValue(new RegistryDeletionTransportUnavailableError('registry', 'denied', new Error('denied')));
            }
            const restore = {
                name: 'restore', run: async () => undefined,
                revert: async () => {
                    if (!context.revert.cleanupImported || context.revert.cleanupSucceeded) {
                        events.push('restore-old-payload');
                    }
                }
            };

            await expect(execute('test', [restore, importBatch], context)).rejects.toThrow();

            expect(registryDelete).toHaveBeenCalledTimes(1);
            if (outcome === 'allowed') {
                expect(events.indexOf('registry.delete')).toBeLessThan(events.indexOf('restore-old-payload'));
            } else {
                expect(events).not.toContain('restore-old-payload');
            }
        });

        test('failure clearing a promoted replacement root is cleaned first', async () => {
            const context = makeContext(registryDelete);
            context.rawInput.installData.installDevclass.keepOriginal = false;
            context.rawInput.installData.installDevclass.replacements = [
                { originalDevclass: 'ZROOT', installDevclass: 'ZNEWROOT' }
            ];
            context.runtime.update = { getDevclass: () => 'ZOLDROOT' };
            // the promoted root still has its old superpackage: clearing it is a real change
            (SystemConnector.getDevclass as jest.Mock).mockImplementation(async (devclass: string) =>
                ({ devclass, parentcl: devclass === 'ZNEWROOT' ? 'ZOLDROOT' : 'ZPARENT' }));
            failurePoint = 'clearPackageSuperpackage';
            if (outcome === 'denied') {
                registryDelete.mockRejectedValue(new RegistryDeletionTransportUnavailableError('registry', 'denied', new Error('denied')));
            }
            const restore = {
                name: 'restore', run: async () => undefined,
                revert: async () => {
                    if (!context.revert.cleanupImported || context.revert.cleanupSucceeded) {
                        events.push('restore-old-payload');
                    }
                }
            };

            await expect(execute('test', [restore, importBatch], context)).rejects.toThrow();

            expect(registryDelete).toHaveBeenCalledTimes(1);
            if (outcome === 'allowed') {
                expect(events.indexOf('registry.delete')).toBeLessThan(events.indexOf('restore-old-payload'));
            } else {
                expect(events).not.toContain('restore-old-payload');
            }
        });
    });

    test.each([
        'cleanup.getE071',
        'cleanup.release',
        'cleanup.download',
        'cleanup.upload',
        'cleanup.import.test',
        'cleanup.import.live',
        'registry.delete',
        'cleanup.canBeDeleted',
        'deleteTemporaryPackage'
    ])('failure during %s prevents restoration of old payloads', async point => {
        const context = await runFailure(point, 'allowed', true);

        expect(context.revert.cleanupImported).toBe(true);
        expect(context.revert.cleanupSucceeded).toBe(false);
        expect(events).not.toContain('restore-old-payload');
    });

    test('failure deleting a failed cleanup checkpoint blocks earlier payload restoration', async () => {
        failurePoint = 'cleanup.delete';
        const context = makeContext(registryDelete);
        context.revert.cleanupTransport = cleanupTransport;
        cleanupTransport.addObjects.mockRejectedValue(new Error('checkpoint add failed'));
        const restore = {
            name: 'restore', run: async () => undefined,
            revert: async () => {
                if (!context.revert.cleanupImported || context.revert.cleanupSucceeded) {
                    events.push('restore-old-payload');
                }
            }
        };

        const laterFailure = { name: 'later', run: async () => { throw new Error('later'); } };
        await expect(execute('test', [restore, importBatch, laterFailure], context)).rejects.toThrow();

        expect(events).toContain('cleanup.delete');
        expect(events).not.toContain('restore-old-payload');
    });

    describe('objects already on the system before the import', () => {
        let backupTransport: any;

        function makeExistingContext() {
            const context = makeContext(registryDelete);
            context.runtime.transports.tadir.binaries.entries.e071 = [
                { pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' },
                { pgmid: 'R3TR', object: 'TABL', objName: 'Z_EXISTING_TABLE' },
                { pgmid: 'R3TR', object: 'PROG', objName: 'Z_LOCAL' },
                { pgmid: 'LIMU', object: 'REPS', objName: 'Z_ONE' }
            ];
            context.runtime.transports.devc.binaries.entries.e071 = [
                { pgmid: 'R3TR', object: 'DEVC', objName: 'ZROOT' },
                { pgmid: 'R3TR', object: 'DEVC', objName: '$LOCAL' },
                { pgmid: 'R3TR', object: 'DEVC', objName: 'ZGENERATED' },
                { pgmid: 'R3TR', object: 'NSPC', objName: '/TEST/' }
            ];
            context.runtime.transports.lang = undefined;
            context.runtime.transports.cust = [];
            context.revert.sapPackages = ['ZGENERATED'];
            return context;
        }

        const existingTadir = [
            { pgmid: 'R3TR', object: 'TABL', objName: 'Z_EXISTING_TABLE', devclass: 'ZCUSTOMER', srcsystem: 'DEV', author: 'USER' },
            { pgmid: 'R3TR', object: 'DEVC', objName: 'ZROOT', devclass: 'ZROOT', srcsystem: 'DEV', author: 'USER' },
            { pgmid: 'R3TR', object: 'PROG', objName: 'Z_LOCAL', devclass: '$LOCAL', srcsystem: 'DEV', author: 'USER' },
            { pgmid: 'R3TR', object: 'DEVC', objName: '$LOCAL', devclass: '$LOCAL', srcsystem: 'DEV', author: 'USER' }
        ];

        beforeEach(() => {
            backupTransport = {
                trkorr: 'DEVK9BKP',
                addObjects: jest.fn(async () => fail('backup.addObjects')),
                release: jest.fn(async () => fail('backup.release')),
                download: jest.fn(async () => {
                    await fail('backup.download');
                    return { binaries: { header: Buffer.from('bh'), data: Buffer.from('bd') } };
                }),
                delete: jest.fn(async () => fail('backup.delete')),
                canBeDeleted: jest.fn(async () => {
                    await fail('backup.canBeDeleted');
                    return true;
                })
            };
            jest.spyOn(Transport, 'createToc').mockImplementation(async (data: any) => {
                if (data.text.includes('(BKP)')) {
                    await fail('backup.createToc');
                    return backupTransport;
                }
                await fail('cleanup.createToc');
                return cleanupTransport;
            });
            jest.spyOn(Transport, 'upload').mockImplementation(async (trkorr: string) => {
                const name = trkorr === 'DEVK9BKP' ? 'backup' : 'cleanup';
                await fail(`${name}.upload`);
                return {
                    trkorr,
                    import: async (test: boolean) => fail(test ? `${name}.import.test` : `${name}.import.live`)
                } as unknown as Transport;
            });
            (SystemConnector.getExistingObjects as jest.Mock).mockImplementation(async (objects: any[]) => {
                await fail('getExistingObjects');
                // the import assigns the objects to the source system TRM
                const imported = events.includes('importMultiple');
                return existingTadir.filter(existing => objects.some(object => object.object === existing.object && object.objName === existing.objName))
                    .map(existing => imported ? { ...existing, srcsystem: 'TRM' } : existing);
            });
        });

        async function runExisting(point: string, failAfterStep = true): Promise<any> {
            failurePoint = point;
            const context = makeExistingContext();
            const restore = {
                name: 'prepared-transport',
                run: async () => undefined,
                revert: async () => {
                    if (!context.revert.cleanupImported || context.revert.cleanupSucceeded) {
                        events.push('restore-old-payload');
                    }
                }
            };
            const laterFailure = { name: 'later-failure', run: async () => { throw new Error('failure after importBatch'); } };
            await expect(execute('test', failAfterStep ? [restore, prepareBackup, importBatch, laterFailure] : [restore, prepareBackup, importBatch], context)).rejects.toThrow();
            return context;
        }

        test('only imported R3TR objects not generated by the install are checked', async () => {
            const context = makeExistingContext();
            await prepareBackup.run(context);
            await importBatch.run(context);

            const checked = (SystemConnector.getExistingObjects as jest.Mock).mock.calls[0][0].map((o: any) => `${o.object} ${o.objName}`);
            expect(checked.sort()).toEqual(['DEVC $LOCAL', 'DEVC ZROOT', 'PROG Z_LOCAL', 'PROG Z_ONE', 'TABL Z_EXISTING_TABLE']);
        });

        test('existing objects and packages are backed up before the import', async () => {
            const context = makeExistingContext();
            await prepareBackup.run(context);
            await importBatch.run(context);

            // Z_LOCAL is in a local package: it's staged to be exported, and backed up like the others
            const staging = context.revert.stagingPackages[0];
            expect(backupTransport.addObjects).toHaveBeenCalledWith([
                { pgmid: 'R3TR', object: 'TABL', objName: 'Z_EXISTING_TABLE' },
                { pgmid: 'R3TR', object: 'DEVC', objName: 'ZROOT' },
                { pgmid: 'R3TR', object: 'PROG', objName: 'Z_LOCAL' },
                { pgmid: 'R3TR', object: 'DEVC', objName: staging }
            ], false);
            expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: 'Z_LOCAL', devclass: staging }));
            expect(events.indexOf('backup.release')).toBeLessThan(events.indexOf('importMultiple'));
            expect(context.revert.backup.tadir.binaries.trkorr).toBe('DEVK9BKP');
            expect(context.revert.existingObjectsTadir).toEqual(existingTadir);
            // only the definition of the local package can't be exported
            const warnings = (Logger.warning as unknown as jest.Mock).mock.calls.map(call => call[0]).filter(message => message.includes("can't be backed up"));
            expect(warnings).toEqual([expect.stringContaining('$LOCAL')]);
        });

        describe('with the live package of Z_LOCAL', () => {
            let localDevclass: string;
            let packages: Set<string>;
            let context: any;

            beforeEach(() => {
                localDevclass = '$LOCAL';
                packages = new Set(['$LOCAL', 'ZROOT', 'ZCUSTOMER']);
                (SystemConnector.createPackage as jest.Mock).mockImplementation(async (data: any) => {
                    await fail('createPackage');
                    packages.add(data.devclass);
                });
                (SystemConnector.getDevclass as jest.Mock).mockImplementation(async (devclass: string) => packages.has(devclass) ? { devclass } : undefined);
                (SystemConnector.tadirInterface as jest.Mock).mockImplementation(async (object: any) => {
                    if (object.objName === 'Z_LOCAL') {
                        localDevclass = object.devclass;
                        await fail(object.devclass.startsWith('ZTRM_DELE_') ? 'stage' : 'unstage');
                    }
                });
                (SystemConnector.getExistingObjects as jest.Mock).mockImplementation(async (objects: any[]) => existingTadir
                    .filter(existing => objects.some(object => object.object === existing.object && object.objName === existing.objName))
                    .map(existing => existing.objName === 'Z_LOCAL' ? { ...existing, devclass: localDevclass } : existing));
                (SystemConnector as any).getDevclassObjects = jest.fn(async (devclass: string) =>
                    localDevclass === devclass ? [{ pgmid: 'R3TR', object: 'PROG', objName: 'Z_LOCAL', devclass }] : []);
                context = makeExistingContext();
            });

            afterEach(() => {
                (SystemConnector.createPackage as jest.Mock).mockReset();
                (SystemConnector.tadirInterface as jest.Mock).mockReset();
                (SystemConnector.getDevclass as jest.Mock).mockReset().mockResolvedValue(undefined);
                delete (SystemConnector as any).getDevclassObjects;
            });

            const failLater = { name: 'later-failure', run: async () => { throw new Error('failure after importBatch'); } };

            test('a rollback restores the backup, assigns Z_LOCAL back to its local package, then deletes the staging package', async () => {
                await expect(execute('test', [prepareBackup, importBatch, failLater], context)).rejects.toThrow('failure after importBatch');

                expect(events).toContain('stage');
                expect(localDevclass).toBe('$LOCAL');
                expect(events.indexOf('backup.import.live')).toBeGreaterThan(events.indexOf('importMultiple'));
                expect(events.indexOf('unstage')).toBeGreaterThan(events.indexOf('backup.import.live'));
                const deleted = cleanupTransport.addObjects.mock.calls.map((call: any) => call[0]);
                expect(deleted[deleted.length - 1]).toEqual([{ pgmid: 'R3TR', object: 'DEVC', objName: context.revert.stagingPackages[0] }]);
            });

            test.each(['createPackage', 'stage', 'backup.createToc', 'backup.release', 'backup.download'])(
                'a failure at %s stops before the import and leaves Z_LOCAL in its local package', async point => {
                    failurePoint = point;

                    await expect(execute('test', [prepareBackup, importBatch], context)).rejects.toThrow();

                    expect(Transport.importMultiple).not.toHaveBeenCalled();
                    expect(localDevclass).toBe('$LOCAL');
                });

            test('a backup that fails to restore still assigns Z_LOCAL back to its local package', async () => {
                failurePoint = 'backup.import.live';

                await expect(execute('test', [prepareBackup, importBatch, failLater], context)).rejects.toThrow('failure after importBatch');

                expect(localDevclass).toBe('$LOCAL');
            });
        });

        test('rollback keeps existing objects out of the cleanup and restores them after it', async () => {
            const context = await runExisting('unused');

            const entries = cleanupTransport.addObjects.mock.calls[0][0];
            expect(entries).toEqual(expect.arrayContaining([
                { pgmid: 'R3TR', object: 'PROG', objName: 'Z_ONE' },
                { pgmid: 'LIMU', object: 'REPS', objName: 'Z_ONE' },
                { pgmid: 'R3TR', object: 'DEVC', objName: 'ZGENERATED' },
                { pgmid: 'R3TR', object: 'NSPC', objName: '/TEST/' }
            ]));
            expect(entries).toHaveLength(4);
            expect(SystemConnector.deleteTemporaryPackage).not.toHaveBeenCalledWith('$LOCAL');
            expect(context.revert.cleanupSucceeded).toBe(true);
            expect(events.indexOf('cleanup.import.live')).toBeLessThan(events.indexOf('backup.import.live'));
            expect(events.indexOf('backup.import.live')).toBeLessThan(events.indexOf('restore-old-payload'));
            for (const object of existingTadir) {
                expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(object);
            }
        });

        test.each([
            'cleanup.addObjects',
            'registry.delete',
            'cleanup.import.live'
        ])('a failed cleanup at %s does not restore the backup over the imported objects', async point => {
            const context = await runExisting(point);

            expect(context.revert.cleanupSucceeded).toBe(false);
            expect(events).not.toContain('backup.upload');
            expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('DEVK9BKP'), { important: true });
        });

        test('a failed backup restore still restores the TADIR rows and surfaces the failure', async () => {
            const context = makeExistingContext();
            failurePoint = 'backup.import.live';
            const laterFailure = { name: 'later-failure', run: async () => { throw new Error('later'); } };

            await expect(execute('test', [prepareBackup, importBatch, laterFailure], context)).rejects.toThrow('later');

            expect(events).toContain('backup.import.live');
            for (const object of existingTadir) {
                expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(object);
            }
        });

        test('a failed backup restore is reported by the step revert', async () => {
            const context = makeExistingContext();
            await prepareBackup.run(context);
            await importBatch.run(context);
            failurePoint = 'backup.import.live';

            await expect(importBatch.revert(context)).rejects.toThrow('failure at backup.import.live');

            expect(context.revert.cleanupSucceeded).toBe(true);
            expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(existingTadir[0]);
        });

        test.each([
            'getExistingObjects',
            'backup.createToc',
            'backup.release',
            'backup.download'
        ])('a failure backing up at %s aborts before the import and leaves existing objects alone', async point => {
            const context = await runExisting(point, false);

            expect(Transport.importMultiple).not.toHaveBeenCalled();
            expect(events).not.toContain('backup.upload');
            // nothing was imported: the existing objects are left alone
            expect(cleanupTransport.addObjects).not.toHaveBeenCalled();
            // a backup is never deleted, not even unreleased
            expect(backupTransport.delete).not.toHaveBeenCalled();
        });

        test('objects SAP refuses to back up are reported, and the backup of the others is still kept', async () => {
            const context = makeExistingContext();
            backupTransport.addObjects.mockImplementation(async (entries: any[]) => {
                if (entries.some(entry => entry.objName === 'Z_EXISTING_TABLE')) {
                    throw new Error('not transportable');
                }
            });

            await prepareBackup.run(context);

            expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining("Z_EXISTING_TABLE can't be backed up"), { important: true });
            expect(backupTransport.delete).not.toHaveBeenCalled();
            expect(context.revert.backup.tadir.transport).toBe(backupTransport);
            expect(context.revert.existingObjectsTadir).toEqual(existingTadir);
        });

        test('a backup SAP refuses every object of is deleted: nothing is restored from it, nor kept for recovery', async () => {
            const context = makeExistingContext();
            backupTransport.addObjects.mockRejectedValue(new Error('not transportable'));

            await prepareBackup.run(context);

            expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining("Z_EXISTING_TABLE can't be backed up"), { important: true });
            expect(backupTransport.release).not.toHaveBeenCalled();
            expect(backupTransport.delete).toHaveBeenCalled();
            expect(context.revert.backup.tadir).toBeUndefined();
            // still tracked: the rollback must not delete them
            expect(context.revert.existingObjectsTadir).toEqual(existingTadir);
        });
    });
});

describe('importBatch package transport layers', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        for (const method of ['loading', 'log', 'success', 'warning', 'error'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue(undefined);
        (SystemConnector.getSupportedBulk as jest.Mock).mockReturnValue({});
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValue([]);
    });

    function layerContext() {
        const context = makeContext(jest.fn());
        context.rawInput.installData.installDevclass.transportLayer = undefined;
        context.runtime.transports.lang.instance = undefined;
        context.runtime.transports.cust = [];
        return context;
    }

    test('packages kept with their original name get the system default layer, read before the import', async () => {
        const events: string[] = [];
        (SystemConnector.getDefaultTransportLayer as jest.Mock).mockImplementation(async () => { events.push('default'); return 'ZDEF'; });
        (Transport.importMultiple as jest.Mock).mockImplementation(async () => { events.push('import'); return []; });

        await importBatch.run(layerContext());

        expect(events).toEqual(['default', 'import']);
        expect(SystemConnector.getDefaultTransportLayer).toHaveBeenCalledTimes(1);
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZROOT', 'ZDEF');
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZSUB', 'ZDEF');
    });

    test('packages without a layer get the one set by set-transport-layer, not the system default', async () => {
        const context = layerContext();
        context.runtime.transportLayer = 'ZROUTED';

        await importBatch.run(context);

        expect(SystemConnector.getDefaultTransportLayer).not.toHaveBeenCalled();
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZROOT', 'ZROUTED');
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZSUB', 'ZROUTED');
    });

    test('a package already on the system keeps its layer, read before the import overwrites it', async () => {
        const context = layerContext();
        context.runtime.update = { getDevclass: () => 'ZROOT' };
        (SystemConnector.getDevclass as jest.Mock).mockImplementation(async (devclass: string) =>
            devclass === 'ZROOT' ? { devclass, pdevclass: 'ZOLD' } : undefined);
        (Transport.importMultiple as jest.Mock).mockImplementation(async () => {
            (SystemConnector.getDevclass as jest.Mock).mockResolvedValue({ devclass: 'ZROOT', pdevclass: 'SOURCE' });
            return [];
        });
        (SystemConnector.getDefaultTransportLayer as jest.Mock).mockResolvedValue('ZDEF');

        await importBatch.run(context);

        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZROOT', 'ZOLD');
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZSUB', 'ZDEF');
        expect(context.revert.packageTransportLayers).toEqual([{ devclass: 'ZROOT', transportLayer: 'ZOLD' }]);
    });

    test('the input layer wins and no default is read', async () => {
        const context = layerContext();
        context.rawInput.installData.installDevclass.transportLayer = 'ZIN';

        await importBatch.run(context);

        expect(SystemConnector.getDefaultTransportLayer).not.toHaveBeenCalled();
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZROOT', 'ZIN');
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('ZSUB', 'ZIN');
    });

    test('a system without a default layer fails before anything is imported', async () => {
        (SystemConnector.getDefaultTransportLayer as jest.Mock).mockResolvedValue('');

        await expect(importBatch.run(layerContext())).rejects.toThrow('System has no default transport layer, specify one.');

        expect(Transport.importMultiple).not.toHaveBeenCalled();
        expect(SystemConnector.setPackageTransportLayer).not.toHaveBeenCalled();
    });

    test('local packages get no transport layer', async () => {
        const context = layerContext();
        context.runtime.transports.devc.binaries.entries.tdevc = [{ devclass: '$ROOT' }];
        context.runtime.package.hierarchy.devclass = '$ROOT';

        await importBatch.run(context);

        expect(SystemConnector.getDefaultTransportLayer).not.toHaveBeenCalled();
        expect(SystemConnector.setPackageTransportLayer).toHaveBeenCalledWith('$ROOT', '');
    });
});
