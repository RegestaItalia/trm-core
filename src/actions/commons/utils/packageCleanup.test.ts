jest.mock('../../../commons', () => ({
    PackageHierarchy: class {},
    packageDataFromTdevc: jest.fn((_source, overrides) => overrides),
    getPackageNamespace: jest.fn((devclass: string) => devclass.startsWith('/') ? devclass.substring(0, devclass.indexOf('/', 1) + 1) : '')
}));

jest.mock('../../../systemConnector', () => ({
    SystemConnector: {
        getDevclass: jest.fn(),
        createPackage: jest.fn(),
        getLogonUser: jest.fn(() => 'TESTER'),
        getExistingObjects: jest.fn(),
        tadirInterface: jest.fn(),
        deleteTemporaryPackage: jest.fn(),
        getObjectsLocks: jest.fn(),
        getSubpackages: jest.fn(),
        getDevclassObjects: jest.fn(),
        getDefaultTransportLayer: jest.fn(),
        getNamespace: jest.fn(),
        getNamespacePackages: jest.fn(),
        // TCEVERS/TCERELE: active transport configuration with layer ZTST routed out of TST; TRNSPACE: recipient namespace
        readTable: jest.fn(async (table: string) => table === 'TCEVERS' ? [{ version: '0001' }] : table === 'TCERELE' ? [{ translayer: 'ZTST' }] : [{ role: 'C' }]),
        addNamespace: jest.fn(),
        getDest: jest.fn(() => 'TST'),
        deleteTmsTransport: jest.fn(),
        resetTableBuffer: jest.fn(),
        getClient: jest.fn()
    }
}));

jest.mock('../../../transport', () => {
    class MockTransport {
        static upload = jest.fn();
        static createToc = jest.fn();
        static getTransportIcon = jest.fn(() => 'TR');
        static existing = new Set<string>();
        static customizingKeys: Record<string, { table: string, tabkey?: string }[]> = {};
        getE070 = jest.fn(async () => MockTransport.existing.has(this.trkorr) ? { trkorr: this.trkorr } : undefined);
        getCustomizingKeys = jest.fn(async () => MockTransport.customizingKeys[this.trkorr] || []);
        addObjectsFromTransport = jest.fn().mockResolvedValue(undefined);
        canBeDeleted = jest.fn(async () => false);
        delete = jest.fn().mockResolvedValue(undefined);
        addObjects = jest.fn().mockResolvedValue(undefined);
        release = jest.fn().mockResolvedValue(undefined);
        download = jest.fn(async () => ({ binaries: { header: Buffer.from(this.trkorr), data: Buffer.from('d') } }));
        import = jest.fn().mockResolvedValue(0);
        constructor(public trkorr: string) { }
    }
    return { Transport: MockTransport, TrmTransportIdentifier: { CUST: 'CUST', LANG: 'LANG' }, getE071KOwner: jest.requireActual('../../../transport/E071KOwner').getE071KOwner };
});

import { Inquirer, Logger } from 'trm-commons';
import { SystemConnector } from '../../../systemConnector';
import { Transport } from '../../../transport';
import { RegistryDeletionTransportUnavailableError, RegistryType } from '../../../registry';
import {
    backupInstalledPackage, CleanupPlan, deleteCleanupStagingPackages, generateCleanupDeletions, PackageCleanupTarget, planInstalledPackageCleanup,
    restoreCleanupBackups, restoreTadirAssignments, revertCleanupDeletions
} from './packageCleanup';
import { isBackupTransport } from './importQueue';
import { deletePlannedTemporaryPackages } from './packageCleanup';
import { ClientError, RFCClientError } from '../../../client';

/** The SAP package API can't run on the release (e.g. SAP_BASIS 702 without I_SUPPRESS_DIALOG). */
const unsupported = () => new ClientError('DYN_CALL_PARAM_NOT_FOUND', { class: '', no: '000' }, '', '/ATRM/CREATE_PACKAGE');

/** An RFC call without an answer: it may still be running on the system (e.g. stopped in the debugger). */
const rfcTimeout = () => new RFCClientError(undefined, { no: 'undefined', class: undefined, v1: undefined, v2: undefined, v3: undefined, v4: undefined },
    Object.assign(new Error('NI receive timed out after 30000 ms'), { name: 'RfcLibError', codeString: 'RFC_COMMUNICATION_FAILURE' }), 'NI receive timed out after 30000 ms', '/ATRM/CREATE_PACKAGE');

const MockTransport = Transport as any;

function obj(object: string, objName: string, devclass?: string) {
    return { pgmid: 'R3TR', object, objName, ...(devclass ? { devclass } : {}) };
}

function context(previous: any[], options: { devclass?: string, noInquirer?: boolean, previousInstallTransports?: any[] } = {}) {
    return {
        lockScope: { acquire: jest.fn().mockResolvedValue(undefined) },
        rawInput: {
            packageData: { name: 'pkg', registry: { getRegistryType: () => RegistryType.PRIVATE, delete: jest.fn() } },
            contextData: { noInquirer: options.noInquirer ?? true, systemPackages: [] }
        },
        runtime: {
            update: {
                manifest: { get: () => ({ version: '1.0.0' }) },
                getTransport: () => ({ getE071: async () => previous, getE071K: async () => [] }),
                getDevclass: () => options.devclass ?? 'ZROOT'
            },
            previousInstallPackages: [],
            previousInstallTransports: options.previousInstallTransports || []
        },
        revert: { sapPackages: [] }
    } as any;
}

function target(incoming: any[] = [], extra: Partial<PackageCleanupTarget> = {}): PackageCleanupTarget {
    return { incomingObjects: incoming, keptDevclasses: ['ZROOT'], prefix: '', actionName: 'Update', ...extra };
}

/** Objects on the system, by SAP package. */
function system(objects: Record<string, any[]>, subpackages: Record<string, any[]> = {}) {
    const all = Object.entries(objects).flatMap(([devclass, list]) => list.map(o => ({ ...o, devclass })));
    (SystemConnector.getDevclassObjects as jest.Mock).mockImplementation(async (devclass: string) => all.filter(o => o.devclass === devclass));
    (SystemConnector.getSubpackages as jest.Mock).mockImplementation(async (devclass: string) => subpackages[devclass] || []);
    (SystemConnector.getExistingObjects as jest.Mock).mockImplementation(async (list: any[]) => list
        .map(o => all.find(a => a.object === o.object && a.objName === o.objName))
        .filter(Boolean));
}

const keys = (list: any[]) => list.map(o => `${o.object} ${o.objName}`).sort();

beforeEach(() => {
    jest.clearAllMocks();
    (SystemConnector.getClient as jest.Mock).mockResolvedValue({ mandt: '100', cccoractiv: '1' });
    MockTransport.existing = new Set();
    MockTransport.customizingKeys = {};
    for (const method of ['loading', 'log', 'info', 'warning', 'error', 'success'] as const) {
        jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
    }
    jest.spyOn(Logger, 'getPrefix').mockReturnValue(undefined);
    jest.spyOn(Logger, 'setPrefix').mockImplementation(() => undefined as never);
    jest.spyOn(Inquirer, 'getPrefix').mockReturnValue(undefined);
    jest.spyOn(Inquirer, 'setPrefix').mockImplementation(() => undefined as never);
    (SystemConnector.getObjectsLocks as jest.Mock).mockResolvedValue([]);
    (SystemConnector.getNamespace as jest.Mock).mockResolvedValue(undefined);
    (SystemConnector.getDevclass as jest.Mock).mockResolvedValue(undefined);
    (SystemConnector.resetTableBuffer as jest.Mock).mockReset();
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe('planInstalledPackageCleanup', () => {
    test('an upgrade deletes only what the incoming release does not ship: shared objects and tables are updated by the import', async () => {
        const previous = [obj('CLAS', 'ZCL_KEEP'), obj('TABL', 'ZTAB'), obj('PROG', 'ZOLD'), { pgmid: '*', object: 'ZTRM', objName: 'name=pkg' }, { pgmid: 'CORR', object: 'MERG', objName: 'X' }];
        system({ ZROOT: [obj('CLAS', 'ZCL_KEEP'), obj('TABL', 'ZTAB'), obj('PROG', 'ZOLD')] });

        const plan = await planInstalledPackageCleanup(context(previous), target([obj('CLAS', 'ZCL_KEEP', 'ZROOT'), obj('TABL', 'ZTAB', 'ZROOT')]));

        expect(keys(plan.backupObjects)).toEqual(['CLAS ZCL_KEEP', 'PROG ZOLD', 'TABL ZTAB']);
        expect(keys(plan.previewObjects)).toEqual(['PROG ZOLD']);
        expect(plan.excludeObjects).toEqual([]);
    });

    test('an unchanged release deletes nothing', async () => {
        const previous = [obj('CLAS', 'ZCL_A'), obj('PROG', 'ZB')];
        system({ ZROOT: previous });

        const plan = await planInstalledPackageCleanup(context(previous), target(previous.map(o => ({ ...o, devclass: 'ZROOT' }))));

        expect(plan.previewObjects).toEqual([]);
        expect(SystemConnector.getObjectsLocks).not.toHaveBeenCalled();
    });

    test('objects missing on the system are neither backed up nor deleted', async () => {
        system({ ZROOT: [obj('PROG', 'ZHERE')] });

        const plan = await planInstalledPackageCleanup(context([obj('PROG', 'ZHERE'), obj('PROG', 'ZGONE')]), target());

        expect(keys(plan.backupObjects)).toEqual(['PROG ZHERE']);
    });

    test('locally added objects are backed up and deleted once confirmed, otherwise excluded', async () => {
        system({ ZROOT: [obj('PROG', 'ZOLD'), obj('PROG', 'ZLOCAL')] });
        const ctx = context([obj('PROG', 'ZOLD')], { noInquirer: false });
        jest.spyOn(Inquirer, 'prompt').mockResolvedValueOnce({ deleteExtraObjects: false } as any);

        const plan = await planInstalledPackageCleanup(ctx, target([], { keptDevclasses: [] }));

        expect(keys(plan.backupObjects)).toEqual(['PROG ZLOCAL', 'PROG ZOLD']);
        expect(keys(plan.excludeObjects)).toEqual(['PROG ZLOCAL']);
        expect(keys(plan.previewObjects)).toEqual(['PROG ZOLD']);
    });

    test('objects added to SAP packages the incoming release keeps are backed up and deleted, also on a reinstall', async () => {
        const shipped = [obj('DEVC', 'ZROOT'), obj('DEVC', 'ZSUB'), obj('CLAS', 'ZCL_SHIPPED')];
        system({
            ZROOT: [obj('DEVC', 'ZROOT'), obj('SHI3', 'ZLOCAL_NODE')],
            ZSUB: [obj('DEVC', 'ZSUB'), obj('CLAS', 'ZCL_SHIPPED'), obj('CLAS', 'ZCL_LOCAL')]
        }, { ZROOT: [{ devclass: 'ZSUB', parentcl: 'ZROOT' }] });

        const plan = await planInstalledPackageCleanup(context(shipped), target(shipped, { keptDevclasses: ['ZROOT', 'ZSUB'] }));

        expect(keys(plan.backupObjects)).toEqual(['CLAS ZCL_LOCAL', 'CLAS ZCL_SHIPPED', 'SHI3 ZLOCAL_NODE']);
        expect(keys(plan.previewObjects)).toEqual(['CLAS ZCL_LOCAL', 'SHI3 ZLOCAL_NODE']);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringMatching(/^2 objects in SAP package ZROOT and its subpackages are not shipped by pkg and will be deleted:\n/), { important: true });
    });

    test('objects added to kept SAP packages are confirmed once for the whole installation, and kept when declined', async () => {
        const shipped = [obj('DEVC', 'ZROOT'), obj('DEVC', 'ZSUB')];
        system({
            ZROOT: [obj('DEVC', 'ZROOT'), obj('PROG', 'ZLOCAL_A')],
            ZSUB: [obj('DEVC', 'ZSUB'), obj('PROG', 'ZLOCAL_B')]
        }, { ZROOT: [{ devclass: 'ZSUB', parentcl: 'ZROOT' }] });
        const prompt = jest.spyOn(Inquirer, 'prompt').mockResolvedValueOnce({ deleteExtraObjects: false } as any);

        const plan = await planInstalledPackageCleanup(context(shipped, { noInquirer: false }), target(shipped, { keptDevclasses: ['ZROOT', 'ZSUB'] }));

        expect(prompt).toHaveBeenCalledTimes(1);
        // UI clients list the objects with the question: the CLI only logs them
        expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ details: { text: 'R3TR PROG ZLOCAL_A\nR3TR PROG ZLOCAL_B' } }));
        expect(keys(plan.excludeObjects)).toEqual(['PROG ZLOCAL_A', 'PROG ZLOCAL_B']);
        expect(plan.previewObjects).toEqual([]);
    });

    test('generated objects, like the SQL views of a CDS, are never cleaned up on their own', async () => {
        const shipped = [obj('DDLS', 'ZCDS')];
        system({ ZROOT: [obj('DDLS', 'ZCDS'), { ...obj('STOB', 'ZCDS'), genflag: 'X' }, { ...obj('VIEW', 'ZCDS_SQL'), genflag: 'X' }] });

        const plan = await planInstalledPackageCleanup(context(shipped), target(shipped));

        expect(keys(plan.backupObjects)).toEqual(['DDLS ZCDS']);
        expect(plan.previewObjects).toEqual([]);
    });

    test('a SAP package is deleted only with its whole subtree, never when the incoming release keeps it', async () => {
        const previous = [obj('DEVC', 'ZROOT'), obj('DEVC', 'ZSUB'), obj('PROG', 'ZOLD')];
        system({ ZROOT: [obj('DEVC', 'ZROOT')], ZSUB: [obj('DEVC', 'ZSUB'), obj('PROG', 'ZOLD')] }, { ZROOT: [{ devclass: 'ZSUB', parentcl: 'ZROOT' }] });

        const plan = await planInstalledPackageCleanup(context(previous), target([], { keptDevclasses: ['ZROOT'] }));

        expect(keys(plan.previewObjects)).toEqual(['DEVC ZSUB', 'PROG ZOLD']);
    });

    test('installed objects moved outside the installation are kept unless confirmed', async () => {
        system({ ZROOT: [], ZCUSTOMER: [obj('PROG', 'ZMOVED')] });

        const plan = await planInstalledPackageCleanup(context([obj('PROG', 'ZMOVED')]), target());

        expect(keys(plan.excludeObjects)).toEqual(['PROG ZMOVED']);
        expect(plan.previewObjects).toEqual([]);
    });

    test('the namespace is kept when the incoming release uses it', async () => {
        const ctx = context([obj('PROG', '/NS/OLD')], { devclass: '/NS/ROOT' });
        system({ '/NS/ROOT': [obj('PROG', '/NS/OLD')] });
        (SystemConnector.getNamespace as jest.Mock).mockResolvedValue({ namespace: '/NS/' });
        (SystemConnector.getNamespacePackages as jest.Mock).mockResolvedValue([]);

        const kept = await planInstalledPackageCleanup(ctx, target([], { keptDevclasses: ['/NS/ROOT'] }));
        expect(keys(kept.previewObjects)).toEqual(['PROG /NS/OLD']);

        const uninstall = await planInstalledPackageCleanup(ctx, target([], { keptDevclasses: [] }));
        expect(keys(uninstall.previewObjects)).toContain('NSPC /NS/');
    });

    test('lock conflicts abort before anything changes', async () => {
        system({ ZROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.getObjectsLocks as jest.Mock).mockResolvedValue([{ pgmid: 'R3TR', object: 'PROG', objName: 'ZOLD', trkorr: 'TSTK1' }]);

        await expect(planInstalledPackageCleanup(context([obj('PROG', 'ZOLD')]), target())).rejects.toThrow('Update aborted');
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
    });

    test('an installation without transport is what its SAP packages contain', async () => {
        system({ ZROOT: [obj('PROG', 'ZLIVE')] });
        const ctx = context([]);

        const plan = await planInstalledPackageCleanup(ctx, target([], { liveObjectsArePrevious: true }));

        expect(keys(plan.previewObjects)).toEqual(['PROG ZLIVE']);
    });

    test('local ($) SAP packages are deleted through their API, descendants first', async () => {
        const previous = [obj('DEVC', '$ROOT'), obj('DEVC', '$SUB'), obj('PROG', 'ZOLD')];
        system({ $ROOT: [obj('DEVC', '$ROOT')], $SUB: [obj('DEVC', '$SUB'), obj('PROG', 'ZOLD')] }, { $ROOT: [{ devclass: '$SUB', parentcl: '$ROOT' }] });

        const plan = await planInstalledPackageCleanup(context(previous, { devclass: '$ROOT' }), target([], { keptDevclasses: [] }));

        expect(plan.needsStaging).toBe(true);
        expect(plan.temporaryPackages.map(o => o.objName)).toEqual(['$SUB', '$ROOT']);
        expect(keys(plan.backupObjects)).toEqual(['PROG ZOLD']);
    });

    describe('customizing of the installed release', () => {
        function custContext(noInquirer = true) {
            MockTransport.existing.add('TSTKCUST1');
            system({ ZROOT: [] });
            return context([], { noInquirer, previousInstallTransports: [{ trkorr: 'TSTKCUST1', trmType: 'CUST' }] });
        }

        test('rows shipped again (imported or skipped transports) are never deleted, the others are', async () => {
            MockTransport.customizingKeys.TSTKCUST1 = [
                { table: 'ZCONF', tabkey: '100IMPORTED' },
                { table: 'ZCONF', tabkey: '100SKIPPED' },
                { table: 'ZCONF', tabkey: '100LOST' }
            ];
            const skipped = [{ table: 'ZCONF', tabkey: '100SKIPPED' }];

            const plan = await planInstalledPackageCleanup(custContext(), target([], {
                incomingCustomizing: [{ table: 'ZCONF', tabkey: '100IMPORTED' }, ...skipped],
                skippedCustomizing: skipped
            }));

            expect(plan.customizingSources).toEqual(['TSTKCUST1']);
            expect(plan.previewKeys).toEqual([{ table: 'ZCONF', tabkey: '100LOST' }]);
            expect(plan.excludeKeys).toEqual([]);
            // the source still owns the row kept by the skipped transport
            expect(plan.retainedCustomizingSources).toEqual(['TSTKCUST1']);
        });

        test('a row rewritten by an imported transport leaves no retained source', async () => {
            MockTransport.customizingKeys.TSTKCUST1 = [{ table: 'ZCONF', tabkey: '100A' }];

            const plan = await planInstalledPackageCleanup(custContext(), target([], { incomingCustomizing: [{ table: 'ZCONF' }] }));

            expect(plan.previewKeys).toEqual([]);
            expect(plan.retainedCustomizingSources).toEqual([]);
        });

        test('declined rows are kept and their source recorded again', async () => {
            MockTransport.customizingKeys.TSTKCUST1 = [{ table: 'ZCONF', tabkey: '100LOST' }];
            const prompt = jest.spyOn(Inquirer, 'prompt').mockResolvedValueOnce({ deleteCustomizing: false } as any);

            const plan = await planInstalledPackageCleanup(custContext(false), target());

            expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ default: true }));
            expect(plan.previewKeys).toEqual([]);
            expect(plan.excludeKeys).toEqual([{ table: 'ZCONF', tabkey: '100LOST' }]);
            expect(plan.retainedCustomizingSources).toEqual(['TSTKCUST1']);
        });

        test('a generic key or whole table is only deleted when confirmed (kept without prompts)', async () => {
            MockTransport.customizingKeys.TSTKCUST1 = [{ table: 'ZCONF', tabkey: '100*' }, { table: 'ZWHOLE' }];

            const plan = await planInstalledPackageCleanup(custContext(), target());

            expect(plan.previewKeys).toEqual([]);
            expect(plan.excludeKeys).toEqual([{ table: 'ZCONF', tabkey: '100*' }, { table: 'ZWHOLE', tabkey: '*' }]);
        });

        test('without customizing import the installed customizing is kept', async () => {
            MockTransport.customizingKeys.TSTKCUST1 = [{ table: 'ZCONF', tabkey: '100A' }];

            const plan = await planInstalledPackageCleanup(custContext(), target([], { keepCustomizing: true }));

            expect(plan.customizingSources).toEqual([]);
            expect(plan.previewKeys).toEqual([]);
            expect(SystemConnector.getClient).not.toHaveBeenCalled();
        });

        describe('in a client without transports', () => {
            beforeEach(() => {
                (SystemConnector.getClient as jest.Mock).mockResolvedValue({ mandt: '001', cccoractiv: '3' });
                MockTransport.customizingKeys.TSTKCUST1 = [{ table: 'ZCONF', tabkey: '100A' }];
            });

            test('the user can continue keeping the installed customizing, still recorded on the installation', async () => {
                const prompt = jest.spyOn(Inquirer, 'prompt').mockResolvedValueOnce({ continueWithoutCust: true } as any);

                const plan = await planInstalledPackageCleanup(custContext(false), target());

                expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
                    message: `Customizing available but not allowed on TST client 001, do you want to continue anyway? (customizing won't be deleted)`,
                    default: false
                }));
                expect(plan.customizingSources).toEqual([]);
                expect(plan.previewKeys).toEqual([]);
                expect(plan.retainedCustomizingSources).toEqual(['TSTKCUST1']);
            });

            test('the action is aborted when the user does not continue', async () => {
                jest.spyOn(Inquirer, 'prompt').mockResolvedValueOnce({ continueWithoutCust: false } as any);

                await expect(planInstalledPackageCleanup(custContext(false), target([], { actionName: 'Uninstall' }))).rejects.toThrow('Uninstall aborted.');
            });

            test('without prompts the action is aborted', async () => {
                const prompt = jest.spyOn(Inquirer, 'prompt');

                await expect(planInstalledPackageCleanup(custContext(), target())).rejects.toThrow('Customizing available but not allowed on TST client 001');
                expect(prompt).not.toHaveBeenCalled();
            });

            test('the client is not checked without installed customizing', async () => {
                MockTransport.existing.clear();
                system({ ZROOT: [] });

                await planInstalledPackageCleanup(context([], { noInquirer: true }), target());

                expect(SystemConnector.getClient).not.toHaveBeenCalled();
            });
        });
    });
});

function plan(overrides: Partial<CleanupPlan> = {}): CleanupPlan {
    return {
        packageName: 'pkg', installedVersion: '1.0.0',
        backupObjects: [obj('PROG', 'ZOLD'), obj('PROG', 'ZKEEP')],
        excludeObjects: [obj('PROG', 'ZKEEP')],
        previewObjects: [obj('PROG', 'ZOLD')],
        customizingSources: [], excludeKeys: [], previewKeys: [], retainedCustomizingSources: [],
        temporaryPackages: [], needsStaging: false,
        ...overrides
    };
}

describe('backupInstalledPackage', () => {
    test('backs up the planned and the overwritten objects, and the installed customizing, in protected released transports', async () => {
        const tadir = new MockTransport('TSTKBKP1');
        const cust = new MockTransport('TSTKBKP2');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir).mockResolvedValueOnce(cust);
        const ctx = context([]);

        await backupInstalledPackage(ctx, plan({ customizingSources: ['TSTKCUST1'] }), [obj('CLAS', 'ZCL_OVERWRITTEN', 'ZOTHER') as any], { packageName: 'pkg', version: '1.0.0' });

        expect(Transport.createToc).toHaveBeenNthCalledWith(1, { text: '@X1@TRM (BKP) pkg 1.0.0', target: 'TST' });
        expect(Transport.createToc).toHaveBeenNthCalledWith(2, { text: '@X1@TRM (BKP) pkg 1.0.0', target: 'TST' });
        expect(keys(tadir.addObjects.mock.calls[0][0])).toEqual(['CLAS ZCL_OVERWRITTEN', 'PROG ZKEEP', 'PROG ZOLD']);
        expect(cust.addObjectsFromTransport).toHaveBeenCalledWith('TSTKCUST1');
        // the release log is read: an export error stops the action before anything is deleted
        expect(tadir.release).toHaveBeenCalledWith(false, true, expect.stringContaining('trm'));
        expect(cust.release).toHaveBeenCalledWith(false, true, expect.stringContaining('trm'));
        expect(ctx.revert.backup.tadir.binaries.trkorr).toBe('TSTKBKP1');
        expect(ctx.revert.backup.cust.binaries.trkorr).toBe('TSTKBKP2');
        expect(isBackupTransport('TSTKBKP1')).toBe(true);
        expect(isBackupTransport('TSTKBKP2')).toBe(true);
    });

    test('a backup no object could be added to is deleted, not released nor kept', async () => {
        const tadir = new MockTransport('TSTKBKP6');
        tadir.addObjects.mockRejectedValue(new Error('Unknown syntax "R3TR" "SVIM" "ZCFG"'));
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        const ctx = context([]);

        await backupInstalledPackage(ctx, undefined, [obj('SVIM', 'ZCFG', 'ZROOT') as any], { packageName: 'pkg', version: '1.0.0' });

        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining(`R3TR SVIM ZCFG can't be backed up`), { important: true });
        expect(tadir.release).not.toHaveBeenCalled();
        expect(tadir.delete).toHaveBeenCalled();
        expect(ctx.revert.backup.tadir).toBeUndefined();
        expect(ctx.revert.backupTransports).toEqual([]);
    });

    test('a backup is tracked before its release can fail', async () => {
        const tadir = new MockTransport('TSTKBKP3');
        tadir.release.mockRejectedValue(new Error('release failed'));
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        const ctx = context([]);

        await expect(backupInstalledPackage(ctx, plan(), [], { packageName: 'pkg', version: '1.0.0' })).rejects.toThrow('Backup TSTKBKP3 failed: release failed');
        expect(ctx.revert.backupTransports).toEqual([tadir]);
        expect(tadir.delete).not.toHaveBeenCalled();
    });

    test('objects of a local ($) installation are staged in a transportable package, deleted with them', async () => {
        const tadir = new MockTransport('TSTKBKP4');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        system({ $ROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue(undefined);
        const ctx = context([]);

        await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' });

        const staging = ctx.revert.stagingPackages[0];
        expect(staging).toMatch(/^ZTRM_DELE_/);
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: 'ZOLD', devclass: staging }));
        expect(ctx.revert.cleanupOriginalTadir).toEqual([expect.objectContaining({ objName: 'ZOLD', devclass: '$ROOT' })]);
        expect(keys(tadir.addObjects.mock.calls[0][0])).toEqual([`DEVC ${staging}`, 'PROG ZOLD']);
        expect(SystemConnector.createPackage).toHaveBeenCalledWith(expect.objectContaining({ devclass: staging, pdevclass: 'ZTST' }));
    });

    test('objects of a namespace missing on the system are staged in a customer package, without importing the namespace', async () => {
        const tadir = new MockTransport('TSTKBKP5');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        system({ $ROOT: [obj('PROG', '/NS/OLD'), obj('PROG', 'ZOLD')] });
        const ctx = context([]);

        await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', '/NS/OLD'), obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' });

        expect(ctx.revert.stagingPackages).toHaveLength(1);
        const staging = ctx.revert.stagingPackages[0];
        expect(staging).toMatch(/^ZTRM_DELE_/);
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: '/NS/OLD', devclass: staging }));
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: 'ZOLD', devclass: staging }));
        expect(SystemConnector.addNamespace).not.toHaveBeenCalled();
        expect(keys(tadir.addObjects.mock.calls[0][0])).toEqual([`DEVC ${staging}`, 'PROG /NS/OLD', 'PROG ZOLD']);
    });

    test('on a backend older than trm-server 7.0.0 a missing namespace is imported for the staging and deleted with it', async () => {
        const tadir = new MockTransport('TSTKBKP9');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        system({ $ROOT: [obj('PROG', '/NS/OLD')] });
        const ctx = context([]);
        ctx.missingBackendApis = ['trmServer7'];
        ctx.runtime.update.manifest = { get: () => ({ version: '1.0.0', namespace: { ns: '/NS/', replicense: 'LICENSE', texts: [{ language: 'E', description: 'NS', owner: 'OWNER' }] } }) };

        await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', '/NS/OLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' });

        expect(SystemConnector.addNamespace).toHaveBeenCalledWith('/NS/', 'LICENSE', [{ namespace: '/NS/', spras: 'E', descriptn: 'NS', owner: 'OWNER' }]);
        expect(ctx.revert.temporaryNamespaces).toEqual(['/NS/']);
        const staging = ctx.revert.stagingPackages[0];
        expect(staging).toMatch(/^\/NS\/TRMD_/);
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: '/NS/OLD', devclass: staging }));
        expect(keys(tadir.addObjects.mock.calls[0][0])).toEqual([`DEVC ${staging}`, 'NSPC /NS/', 'PROG /NS/OLD']);
    });

    test('on a backend older than trm-server 7.0.0 a namespace without a known repair license stops the backup before anything is moved', async () => {
        system({ $ROOT: [obj('PROG', '/NS/OLD')] });
        const ctx = context([]);
        ctx.missingBackendApis = ['trmServer7'];

        await expect(backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', '/NS/OLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' }))
            .rejects.toThrow("Namespace /NS/ doesn't exist in TST and its repair license is unknown");

        expect(SystemConnector.addNamespace).not.toHaveBeenCalled();
        expect(SystemConnector.createPackage).not.toHaveBeenCalled();
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
    });

    test('objects of a namespace on the system are staged in a package of the namespace', async () => {
        const tadir = new MockTransport('TSTKBKP6');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        system({ $ROOT: [obj('PROG', '/NS/OLD')] });
        (SystemConnector.getNamespace as jest.Mock).mockResolvedValue({ trnspacet: { namespace: '/NS/' } });
        const ctx = context([]);

        await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', '/NS/OLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' });

        const staging = ctx.revert.stagingPackages[0];
        expect(staging).toMatch(/^\/NS\/TRMD_/);
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: '/NS/OLD', devclass: staging }));
    });

    test('a namespace refusing the staging package falls back to a customer package', async () => {
        const tadir = new MockTransport('TSTKBKP7');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        system({ $ROOT: [obj('PROG', '/NS/OLD')] });
        (SystemConnector.getNamespace as jest.Mock).mockResolvedValue({ trnspacet: { namespace: '/NS/' } });
        (SystemConnector.createPackage as jest.Mock).mockImplementation(async (pkg: any) => {
            if (pkg.devclass.startsWith('/NS/')) {
                throw new Error('No valid change license exists for namespace /NS/');
            }
        });
        const ctx = context([]);

        try {
            await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', '/NS/OLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' });
        } finally {
            (SystemConnector.createPackage as jest.Mock).mockReset();
        }

        const staging = ctx.revert.stagingPackages.find((devclass: string) => devclass.startsWith('ZTRM_DELE_'));
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: '/NS/OLD', devclass: staging }));
    });

    test('the system default layer is used for the staging package when it is routed', async () => {
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(new MockTransport('TSTKBKP8'));
        system({ $ROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.readTable as jest.Mock).mockImplementation(async (table: string) => table === 'TCEVERS' ? [{ version: '0001' }]
            : table === 'TCERELE' ? [{ translayer: 'ZAAA' }, { translayer: 'ZDEF' }] : [{ role: 'C' }]);
        (SystemConnector.getDefaultTransportLayer as jest.Mock).mockResolvedValue('ZDEF');
        const ctx = context([]);

        try {
            await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' });
        } finally {
            (SystemConnector.readTable as jest.Mock).mockImplementation(async (table: string) => table === 'TCEVERS' ? [{ version: '0001' }]
                : table === 'TCERELE' ? [{ translayer: 'ZTST' }] : [{ role: 'C' }]);
            (SystemConnector.getDefaultTransportLayer as jest.Mock).mockReset();
        }

        expect(SystemConnector.createPackage).toHaveBeenCalledWith(expect.objectContaining({ pdevclass: 'ZDEF' }));
    });

    test('without a routed transport layer nothing is staged', async () => {
        system({ $ROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.readTable as jest.Mock).mockImplementation(async (table: string) => table === 'TCEVERS' ? [{ version: '0001' }] : table === 'TCERELE' ? [] : [{ role: 'C' }]);
        (SystemConnector.getDefaultTransportLayer as jest.Mock).mockResolvedValue('ZDEF');
        const ctx = context([]);

        try {
            await expect(backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' }))
                .rejects.toThrow('No transport layer of TST has a consolidation route');
        } finally {
            (SystemConnector.readTable as jest.Mock).mockImplementation(async (table: string) => table === 'TCEVERS' ? [{ version: '0001' }]
                : table === 'TCERELE' ? [{ translayer: 'ZTST' }] : [{ role: 'C' }]);
            (SystemConnector.getDefaultTransportLayer as jest.Mock).mockReset();
        }

        expect(SystemConnector.createPackage).not.toHaveBeenCalled();
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
        expect(Transport.createToc).not.toHaveBeenCalled();
    });
});

describe('backupInstalledPackage of objects a first install overwrites', () => {
    const labels = { packageName: 'pkg', version: '2.0.0' };

    function firstInstall() {
        const ctx = context([]);
        ctx.runtime.update = undefined;
        ctx.runtime.package = { data: { manifest: { version: '2.0.0' } } };
        return ctx;
    }

    afterEach(() => {
        (SystemConnector.createPackage as jest.Mock).mockReset();
    });

    test('objects of local and transportable packages are all backed up: only the local ones are staged', async () => {
        const tadir = new MockTransport('TSTKBKP1');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        const ctx = firstInstall();

        await backupInstalledPackage(ctx, undefined, [obj('PROG', 'ZLOCAL', '$ROOT'), obj('CLAS', 'ZTMP', '$TMP'), obj('PROG', 'ZOTHER', 'ZCUSTOMER')] as any, labels);

        expect(ctx.revert.stagingPackages).toHaveLength(1);
        const staging = ctx.revert.stagingPackages[0];
        expect(keys(tadir.addObjects.mock.calls[0][0])).toEqual(['CLAS ZTMP', `DEVC ${staging}`, 'PROG ZLOCAL', 'PROG ZOTHER']);
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalledWith(expect.objectContaining({ objName: 'ZOTHER' }));
        expect(ctx.revert.cleanupOriginalTadir.map((o: any) => `${o.objName} ${o.devclass}`)).toEqual(['ZLOCAL $ROOT', 'ZTMP $TMP']);
        expect(Logger.warning).not.toHaveBeenCalled();
    });

    test('an upgrade of a transportable installation stages the overwritten local objects, not the installed ones', async () => {
        const tadir = new MockTransport('TSTKBKP1');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        const ctx = context([]);

        await backupInstalledPackage(ctx, plan(), [obj('PROG', 'ZLOCAL', '$TMP')] as any, labels);

        expect(ctx.revert.cleanupOriginalTadir.map((o: any) => o.objName)).toEqual(['ZLOCAL']);
        expect(keys(tadir.addObjects.mock.calls[0][0])).toEqual([`DEVC ${ctx.revert.stagingPackages[0]}`, 'PROG ZKEEP', 'PROG ZLOCAL', 'PROG ZOLD']);
    });

    test('without a staging package the install goes on with one warning, and still backs up the other objects', async () => {
        const tadir = new MockTransport('TSTKBKP1');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(unsupported());
        const ctx = firstInstall();

        await backupInstalledPackage(ctx, undefined, [obj('PROG', 'ZA', '$ROOT'), obj('PROG', 'ZB', '$ROOT'), obj('PROG', 'ZOTHER', 'ZCUSTOMER')] as any, labels);

        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
        expect(keys(tadir.addObjects.mock.calls[0][0])).toEqual(['PROG ZOTHER']);
        expect(Logger.warning).toHaveBeenCalledTimes(1);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('2 existing objects in local SAP packages $ROOT'), { important: true });
    });

    describe('on a system without a routed transport layer', () => {
        const readTable = SystemConnector.readTable as jest.Mock;
        const defaultRead = readTable.getMockImplementation();
        beforeEach(() => readTable.mockImplementation(async (table: string) => table === 'TCEVERS' ? [{ version: '0001' }] : []));
        afterEach(() => readTable.mockImplementation(defaultRead));

        test('a first install goes on and says what can\'t be restored', async () => {
            const ctx = firstInstall();

            await backupInstalledPackage(ctx, undefined, [obj('PROG', 'ZLOCAL', '$ROOT')] as any, labels);

            expect(SystemConnector.createPackage).not.toHaveBeenCalled();
            expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
            expect(Transport.createToc).not.toHaveBeenCalled();
            expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('has a consolidation route'), { important: true });
            expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('1 existing objects in local SAP packages $ROOT'), { important: true });
        });

        test('the cleanup of a local installation still stops', async () => {
            system({ $ROOT: [obj('PROG', 'ZOLD')] });

            await expect(backupInstalledPackage(context([]), plan({ needsStaging: true }), [], labels)).rejects.toThrow('has a consolidation route');
        });
    });

    test('a transport configuration that can\'t be read stops before anything is moved', async () => {
        (SystemConnector.readTable as jest.Mock).mockRejectedValueOnce(new Error('connection lost'));

        await expect(backupInstalledPackage(firstInstall(), undefined, [obj('PROG', 'ZLOCAL', '$ROOT')] as any, labels)).rejects.toThrow('connection lost');

        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
    });
});

describe('backupInstalledPackage when the SAP package API is unsupported', () => {
    afterEach(() => {
        (SystemConnector.createPackage as jest.Mock).mockReset();
    });

    test.each([
        ['DYN_CALL_PARAM_NOT_FOUND', unsupported()],
        ['an exception without a message', new ClientError('TRM_RFC_EXCEPTION', { class: '', no: '000' }, ' Type:E Number:000', '/ATRM/CREATE_PACKAGE')],
        ['no task to record the package (TK 599)', new ClientError('TRM_RFC_EXCEPTION', { class: 'TK', no: '599' }, 'No task for editing objects can be determined', '/ATRM/CREATE_PACKAGE')]
    ])('%s: local objects stay in their packages, neither backed up nor moved, and the action goes on', async (_label, error) => {
        const tadir = new MockTransport('TSTKBKP1');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(tadir);
        system({ $ROOT: [obj('PROG', 'ZOLD'), obj('PROG', '/NS/OLD')], ZROOT: [obj('PROG', 'ZTRANSPORTABLE')] });
        (SystemConnector.getNamespace as jest.Mock).mockResolvedValue({ trnspacet: { namespace: '/NS/' } });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(error);
        const ctx = context([]);

        await backupInstalledPackage(ctx, plan({
            needsStaging: true,
            backupObjects: [obj('PROG', 'ZOLD'), obj('PROG', '/NS/OLD'), obj('PROG', 'ZTRANSPORTABLE')],
            excludeObjects: [],
            previewObjects: [obj('PROG', 'ZOLD'), obj('PROG', '/NS/OLD'), obj('PROG', 'ZTRANSPORTABLE')]
        }), [], { packageName: 'pkg', version: '1.0.0' });

        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
        expect(ctx.revert.cleanupOriginalTadir).toEqual([]);
        // a package the failed call didn't create is not tracked
        expect(ctx.revert.stagingPackages).toEqual([]);
        expect(keys(ctx.runtime.cleanupKeptLocal)).toEqual(['PROG /NS/OLD', 'PROG ZOLD']);
        // the transportable objects are still backed up
        expect(keys(tadir.addObjects.mock.calls[0][0])).toEqual(['PROG ZTRANSPORTABLE']);
        expect(ctx.runtime.manualSteps).toEqual([
            '2 objects of pkg 1.0.0 were kept in local SAP packages $ROOT: they can\'t be backed up, so they aren\'t deleted. Delete them in SE80 if needed.'
        ]);
    });

    test('the temporary request left behind by a dump creating the staging package is deleted', async () => {
        system({ $ROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(new ClientError('DYNPRO_SEND_IN_BACKGROUND', { class: '', no: '000' }, 'Screen output without connection to user.', '/ATRM/CREATE_PACKAGE'));
        const readTable = SystemConnector.readTable as jest.Mock;
        const defaultRead = readTable.getMockImplementation();
        readTable.mockImplementation(async (table: string, fields: any, where: string) => {
            switch (table) {
                case 'E07T':
                    return /^AS4TEXT EQ 'TRM package ZTRM_DELE_[0-9A-F]{16}'$/.test(where) ? [{ trkorr: 'TSTKTMP' }] : [];
                case 'E070':
                    return where.startsWith("TRKORR EQ 'TSTKTMP'") ? [{ trkorr: 'TSTKTMP' }] : [];
                case 'E071':
                    return [];
                default:
                    return defaultRead(table, fields, where);
            }
        });
        const ctx = context([]);
        try {
            await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' });
        } finally {
            readTable.mockImplementation(defaultRead);
        }

        expect(Logger.log).toHaveBeenCalledWith(expect.stringContaining('Deleted temporary request TSTKTMP'), true);
        expect(keys(ctx.runtime.cleanupKeptLocal)).toEqual(['PROG ZOLD']);
    });

    test('a real error creating the staging package still fails before anything is moved', async () => {
        system({ $ROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(new ClientError('TRM_RFC_UNAUTHORIZED', { class: 'ZTRM', no: '002' }, 'Unauthorized', '/ATRM/CREATE_PACKAGE'));
        const ctx = context([]);

        await expect(backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' }))
            .rejects.toThrow('Unauthorized');

        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(ctx.runtime.cleanupKeptLocal).toBeUndefined();
    });

    test('an RFC timeout creating the customer staging package stops before anything is moved or kept, and the package stays tracked', async () => {
        system({ $ROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(rfcTimeout());
        const ctx = context([]);

        await expect(backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' }))
            .rejects.toThrow('NI receive timed out after 30000 ms');

        expect(SystemConnector.createPackage).toHaveBeenCalledTimes(1);
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(ctx.runtime.cleanupKeptLocal).toBeUndefined();
        expect(ctx.runtime.manualSteps).toBeUndefined();
        // the call may still create it on the system: the revert deletes it if it's there
        expect(ctx.revert.stagingPackages).toEqual([expect.stringMatching(/^ZTRM_DELE_/)]);
    });

    test('an RFC timeout creating the namespace staging package stops without trying a customer package', async () => {
        system({ $ROOT: [obj('PROG', '/NS/OLD')] });
        (SystemConnector.getNamespace as jest.Mock).mockResolvedValue({ trnspacet: { namespace: '/NS/' } });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(rfcTimeout());
        const ctx = context([]);

        await expect(backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', '/NS/OLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' }))
            .rejects.toThrow('NI receive timed out after 30000 ms');

        expect(SystemConnector.createPackage).toHaveBeenCalledTimes(1);
        expect(SystemConnector.createPackage).toHaveBeenCalledWith(expect.objectContaining({ devclass: expect.stringMatching(/^\/NS\/TRMD_/) }));
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(ctx.runtime.cleanupKeptLocal).toBeUndefined();
    });

    test('an object the incoming release overwrites is not kept as a leftover: a rollback keeps its imported version', async () => {
        system({ $ROOT: [obj('PROG', 'ZSHARED')] });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(unsupported());
        const ctx = context([]);

        await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZSHARED')], excludeObjects: [], previewObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' });

        expect(ctx.runtime.manualSteps).toBeUndefined();
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('1 existing objects in local SAP packages $ROOT can\'t be backed up'), { important: true });
    });

    test('an uninstall asks before keeping local objects, and stops before anything is moved when declined', async () => {
        system({ $ROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(unsupported());
        const prompt = jest.spyOn(Inquirer, 'prompt').mockResolvedValue({ keepLocal: false } as never);
        const ctx = context([], { noInquirer: false });

        await expect(backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' }, { confirmKeptLocal: true }))
            .rejects.toThrow('Aborted: 1 objects of pkg 1.0.0 in local SAP packages can\'t be deleted.');

        expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ name: 'keepLocal', type: 'confirm' }));
        expect(SystemConnector.tadirInterface).not.toHaveBeenCalled();
        expect(Transport.createToc).not.toHaveBeenCalled();
    });

    test('without prompts an uninstall keeps the local objects and goes on', async () => {
        system({ $ROOT: [obj('PROG', 'ZOLD')] });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(unsupported());
        const prompt = jest.spyOn(Inquirer, 'prompt');
        const ctx = context([]);

        await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', 'ZOLD')], excludeObjects: [] }), [], { packageName: 'pkg', version: '1.0.0' }, { confirmKeptLocal: true });

        expect(prompt).not.toHaveBeenCalled();
        expect(keys(ctx.runtime.cleanupKeptLocal)).toEqual(['PROG ZOLD']);
        // nothing left to back up
        expect(Transport.createToc).not.toHaveBeenCalled();
    });

    test('on a backend older than trm-server 7.0.0 the namespace imported for the staging is kept with the objects', async () => {
        system({ $ROOT: [obj('PROG', '/NS/OLD')] });
        (SystemConnector.createPackage as jest.Mock).mockRejectedValue(unsupported());
        const ctx = context([]);
        ctx.missingBackendApis = ['trmServer7'];
        ctx.runtime.update.manifest = { get: () => ({ version: '1.0.0', namespace: { ns: '/NS/', replicense: 'LICENSE', texts: [] } }) };

        await backupInstalledPackage(ctx, plan({ needsStaging: true, backupObjects: [obj('PROG', '/NS/OLD')], excludeObjects: [], previewObjects: [obj('PROG', '/NS/OLD')] }), [], { packageName: 'pkg', version: '1.0.0' });

        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(ctx.runtime.manualSteps).toContain('Namespace /NS/ was imported to stage the objects of pkg, which are kept: delete it in SE03 once they are deleted.');
    });
});

describe('generateCleanupDeletions', () => {
    function backedUp(ctx: any) {
        ctx.revert.backup = {
            tadir: { transport: new MockTransport('TSTKBKP1'), description: '@X1@TRM (BKP) pkg 1.0.0', binaries: { trkorr: 'TSTKBKP1', binaries: { header: Buffer.from('h'), data: Buffer.from('d') } } },
            cust: { transport: new MockTransport('TSTKBKP2'), description: '@X1@TRM (BKP) pkg 1.0.0', binaries: { trkorr: 'TSTKBKP2', binaries: { header: Buffer.from('h'), data: Buffer.from('d') } } }
        };
        return ctx;
    }

    test('deletion dummies receive backup minus incoming release minus exclusions', async () => {
        const ctx = backedUp(context([]));
        const deleTadir = new MockTransport('TSTKDEL1');
        const deleCust = new MockTransport('TSTKDEL2');
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(deleTadir).mockResolvedValueOnce(deleCust);
        const uploaded = new MockTransport('TSTKDEL1');
        (Transport.upload as jest.Mock).mockResolvedValue(uploaded);
        ctx.rawInput.packageData.registry.delete
            .mockResolvedValueOnce({ empty: false, binaries: {}, deleted: { e071: [obj('PROG', 'ZOLD')], e071k: [] } })
            .mockResolvedValueOnce({ empty: false, binaries: {}, deleted: { e071: [], e071k: [{ table: 'ZCONF', tabkey: '001A' }] } });

        await generateCleanupDeletions(ctx, plan({ previewKeys: [{ table: 'ZCONF', tabkey: '100A' }], excludeKeys: [{ table: 'ZCONF', tabkey: '100B' }] }), {
            requireDeletion: false,
            incoming: { tadir: { subtract: ['TRMK000001'] }, cust: { subtract: ['TRMK000002'] } }
        });

        expect(Transport.createToc).toHaveBeenNthCalledWith(1, { text: '@X1@TRM (DELE) pkg 1.0.0', target: 'TST' });
        expect(Transport.createToc).toHaveBeenNthCalledWith(2, { text: '@X1@TRM (DELE) pkg 1.0.0', target: 'TST' });
        expect(ctx.rawInput.packageData.registry.delete).toHaveBeenNthCalledWith(1, expect.anything(), {
            target: 'TSTKDEL1', subtract: ['TRMK000001'], exclude: { e071: [obj('PROG', 'ZKEEP')] }
        });
        expect(ctx.rawInput.packageData.registry.delete).toHaveBeenNthCalledWith(2, expect.anything(), {
            target: 'TSTKDEL2', subtract: ['TRMK000002'], exclude: { e071k: [{ table: 'ZCONF', tabkey: '100B' }] }
        });
        expect(ctx.runtime.deletions.tadir).toBe(uploaded);
        expect(ctx.revert.deletionDummies).toEqual([deleTadir, deleCust]);
    });

    test('objects kept in local packages are not expected to be deleted', async () => {
        const ctx = backedUp(context([]));
        ctx.runtime.cleanupKeptLocal = [obj('PROG', 'ZOLD', '$ROOT')];

        await generateCleanupDeletions(ctx, plan({ previewKeys: [] }), { requireDeletion: false });

        // ZOLD was the only object to delete
        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(ctx.runtime.deletions).toEqual({});
    });

    test('nothing to delete: no dummy is created', async () => {
        const ctx = backedUp(context([]));

        await generateCleanupDeletions(ctx, plan({ previewObjects: [] }), { requireDeletion: false });

        expect(Transport.createToc).not.toHaveBeenCalled();
        expect(ctx.runtime.deletions).toEqual({});
    });

    test('an unavailable registry deletion lists the leftovers, takes the dummy out of the queue, and the upgrade goes on', async () => {
        const ctx = backedUp(context([]));
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(new MockTransport('TSTKDEL1'));
        ctx.rawInput.packageData.registry.delete.mockRejectedValue(new RegistryDeletionTransportUnavailableError('endpoint', 'denied', new Error('403')));

        await generateCleanupDeletions(ctx, plan(), { requireDeletion: false });

        expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledWith('TSTKDEL1', 'TST');
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('R3TR PROG ZOLD'), { important: true });
        expect(ctx.runtime.deletions.tadir).toBeUndefined();
    });

    test('an uninstall requires the deletion', async () => {
        const ctx = backedUp(context([]));
        (Transport.createToc as jest.Mock).mockResolvedValueOnce(new MockTransport('TSTKDEL1'));
        const error = new RegistryDeletionTransportUnavailableError('endpoint', 'denied', new Error('401'));
        ctx.rawInput.packageData.registry.delete.mockRejectedValue(error);

        await expect(generateCleanupDeletions(ctx, plan(), { requireDeletion: true })).rejects.toBe(error);
    });
});

describe('deletePlannedTemporaryPackages', () => {
    test('local packages holding kept objects, and their superpackages, are not deleted', async () => {
        const ctx = context([]);
        ctx.runtime.cleanupKeptLocal = [obj('PROG', 'ZOLD', '$SUB')];
        const packages: Record<string, any> = {
            $SUB: { devclass: '$SUB', parentcl: '$ROOT' },
            $ROOT: { devclass: '$ROOT', parentcl: '' },
            $OTHER: { devclass: '$OTHER', parentcl: '' }
        };
        (SystemConnector.getDevclass as jest.Mock).mockImplementation(async (devclass: string) => packages[devclass]);

        await deletePlannedTemporaryPackages(ctx, plan({ temporaryPackages: [obj('DEVC', '$SUB'), obj('DEVC', '$OTHER'), obj('DEVC', '$ROOT')] }));

        expect((SystemConnector.deleteTemporaryPackage as jest.Mock).mock.calls).toEqual([['$OTHER']]);
        expect(Logger.warning).not.toHaveBeenCalled();
    });
});

describe('cleanup revert', () => {
    test('a local package the SAP package API cannot recreate is a warning; the backups are still restored', async () => {
        const ctx = context([]);
        ctx.revert.cleanupTemporaryPackages = [{ devclass: '$ROOT', parentcl: '', dlvunit: 'LOCAL', ctext: 'Root' }];
        ctx.revert.backup = { tadir: { binaries: { trkorr: 'TSTKBKP1', binaries: {} } } };
        (SystemConnector.createPackage as jest.Mock).mockRejectedValueOnce(unsupported());
        (Transport.upload as jest.Mock).mockResolvedValue(new MockTransport('X'));

        await expect(restoreCleanupBackups(ctx)).resolves.toBeUndefined();

        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('SAP package $ROOT can\'t be recreated'), { important: true });
        expect(Transport.upload).toHaveBeenCalledWith('TSTKBKP1', expect.anything());
    });

    test('the table buffers are reset after the backups are re-imported, before the TADIR rows are restored', async () => {
        const ctx = context([]);
        ctx.revert.backup = { tadir: { binaries: { trkorr: 'TSTKBKP1', binaries: {} } } };
        ctx.revert.cleanupOriginalTadir = [obj('CLAS', 'Z_CLASS', 'ZROOT')];
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValue([obj('CLAS', 'Z_CLASS', 'ZSTAGING')]);
        const order: string[] = [];
        (Transport.upload as jest.Mock).mockImplementation(async () => {
            order.push('restore');
            return { import: jest.fn().mockResolvedValue(0) };
        });
        (SystemConnector.resetTableBuffer as jest.Mock).mockImplementation(async (tabname: string) => { order.push(`reset ${tabname}`); });
        (SystemConnector.tadirInterface as jest.Mock).mockImplementation(async () => { order.push('tadir'); });

        await restoreCleanupBackups(ctx);

        expect(order).toEqual(['restore', 'reset TDEVC', 'reset TADIR', 'tadir']);
    });

    test('a table buffer reset failing after the backups are restored only warns: the TADIR rows are still restored', async () => {
        const ctx = context([]);
        ctx.revert.backup = { tadir: { binaries: { trkorr: 'TSTKBKP1', binaries: {} } } };
        ctx.revert.cleanupOriginalTadir = [obj('CLAS', 'Z_CLASS', 'ZROOT')];
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValue([obj('CLAS', 'Z_CLASS', 'ZSTAGING')]);
        (Transport.upload as jest.Mock).mockResolvedValue({ import: jest.fn().mockResolvedValue(0) });
        (SystemConnector.resetTableBuffer as jest.Mock).mockRejectedValue(new Error('reset failed'));

        await expect(restoreCleanupBackups(ctx)).resolves.toBeUndefined();

        expect(SystemConnector.resetTableBuffer).toHaveBeenCalledTimes(2);
        expect(SystemConnector.tadirInterface).toHaveBeenCalled();
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining("Couldn't reset the table buffers of TDEVC, TADIR"));
    });

    test('no backup to restore: the table buffers are not reset', async () => {
        const ctx = context([]);

        await restoreCleanupBackups(ctx);

        expect(SystemConnector.resetTableBuffer).not.toHaveBeenCalled();
    });

    test('a real error recreating a local package is thrown after the backups are restored', async () => {
        const ctx = context([]);
        ctx.revert.cleanupTemporaryPackages = [{ devclass: '$ROOT', parentcl: '', dlvunit: 'LOCAL' }];
        ctx.revert.backup = { tadir: { binaries: { trkorr: 'TSTKBKP1', binaries: {} } } };
        (SystemConnector.createPackage as jest.Mock).mockRejectedValueOnce(new Error('locked'));
        (Transport.upload as jest.Mock).mockResolvedValue(new MockTransport('X'));

        await expect(restoreCleanupBackups(ctx)).rejects.toThrow('locked');

        expect(Transport.upload).toHaveBeenCalledWith('TSTKBKP1', expect.anything());
    });

    test('deletion dummies are deleted while possible, otherwise taken out of the queue; every one is attempted', async () => {
        const unreleased = new MockTransport('TSTKDEL1');
        unreleased.canBeDeleted.mockResolvedValue(true);
        const released = new MockTransport('TSTKDEL2');
        const failing = new MockTransport('TSTKDEL3');
        failing.canBeDeleted.mockRejectedValue(new Error('read failed'));
        const ctx = context([]);
        ctx.revert.deletionDummies = [unreleased, released, failing];

        await expect(revertCleanupDeletions(ctx)).rejects.toThrow('read failed');

        expect(unreleased.delete).toHaveBeenCalled();
        expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledWith('TSTKDEL2', 'TST');
    });

    test('backups are re-imported after the local packages are recreated, each one attempted', async () => {
        const ctx = context([]);
        ctx.revert.cleanupTemporaryPackages = [{ devclass: '$ROOT', parentcl: '', dlvunit: 'LOCAL' }];
        ctx.revert.backup = {
            tadir: { binaries: { trkorr: 'TSTKBKP1', binaries: {} } },
            cust: { binaries: { trkorr: 'TSTKBKP2', binaries: {} } }
        };
        const order: string[] = [];
        (SystemConnector.createPackage as jest.Mock).mockImplementation(async () => { order.push('package'); });
        const restored = new MockTransport('X');
        restored.import.mockImplementationOnce(async () => { order.push('import'); return 12; }).mockImplementationOnce(async () => { order.push('import'); return 0; });
        (Transport.upload as jest.Mock).mockResolvedValue(restored);

        await expect(restoreCleanupBackups(ctx)).rejects.toThrow('Restore of transport TSTKBKP1');

        expect(order).toEqual(['package', 'import', 'import']);
        expect(Transport.upload).toHaveBeenCalledWith('TSTKBKP2', expect.anything());
        expect(SystemConnector.deleteTmsTransport).not.toHaveBeenCalled();
    });
});

describe('restoreTadirAssignments', () => {
    test('only rows that differ from the live TADIR are written back', async () => {
        system({ ZROOT: [obj('SVIM', 'ZCFG')], ZOTHER: [obj('PROG', 'ZMOVED')] });
        (SystemConnector.getExistingObjects as jest.Mock).mockResolvedValue([
            { ...obj('SVIM', 'ZCFG', 'ZROOT'), srcsystem: 'TRM' },
            { ...obj('PROG', 'ZMOVED', 'ZOTHER'), srcsystem: 'TRM' }
        ]);

        await restoreTadirAssignments([
            { ...obj('SVIM', 'ZCFG', 'ZROOT'), srcsystem: 'TRM' } as any,
            { ...obj('PROG', 'ZMOVED', 'ZCUSTOMER'), srcsystem: 'DEV' } as any,
            { ...obj('PROG', 'ZGONE', 'ZCUSTOMER'), srcsystem: 'DEV' } as any
        ]);

        expect(SystemConnector.tadirInterface).toHaveBeenCalledTimes(1);
        expect(SystemConnector.tadirInterface).toHaveBeenCalledWith(expect.objectContaining({ objName: 'ZMOVED', devclass: 'ZCUSTOMER', srcsystem: 'DEV' }));
    });
});

describe('deleteCleanupStagingPackages', () => {
    const STAGING = 'ZTRM_DELE_1';

    function staged(registryDelete: jest.Mock) {
        const ctx = context([]);
        ctx.rawInput.packageData.registry.delete = registryDelete;
        ctx.revert.stagingPackages = [STAGING];
        const toc = new MockTransport('TSTKDEL1');
        const deletion = new MockTransport('TSTKDEL1');
        (Transport.createToc as jest.Mock).mockReset().mockResolvedValue(toc);
        (Transport.upload as jest.Mock).mockReset().mockResolvedValue(deletion);
        (SystemConnector.deleteTmsTransport as jest.Mock).mockReset().mockResolvedValue(undefined);
        (SystemConnector.getDevclass as jest.Mock).mockReset().mockResolvedValue({ devclass: STAGING });
        system({});
        return { ctx, toc, deletion };
    }

    beforeEach(() => {
        for (const method of ['loading', 'log', 'warning', 'success', 'error'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
    });

    const generated = () => jest.fn().mockResolvedValue({ binaries: { header: Buffer.from('h'), data: Buffer.from('d') } });

    test('deletes the empty package and takes its transport out of the queue', async () => {
        const { ctx, toc, deletion } = staged(generated());

        await deleteCleanupStagingPackages(ctx);

        expect(toc.addObjects).toHaveBeenCalledWith([{ pgmid: 'R3TR', object: 'DEVC', objName: STAGING }], false);
        expect(deletion.import).toHaveBeenLastCalledWith(false);
        expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledWith('TSTKDEL1', 'TST');
    });

    test('a first install, without an installed release, deletes it too', async () => {
        const { ctx, deletion } = staged(generated());
        ctx.runtime.update = undefined;
        ctx.runtime.package = { data: { manifest: { version: '2.0.0' } } };

        await deleteCleanupStagingPackages(ctx);

        expect(Transport.createToc).toHaveBeenCalledWith({ text: '@X1@TRM (DELE) pkg 2.0.0', target: 'TST' });
        expect(deletion.import).toHaveBeenLastCalledWith(false);
    });

    test('a transport tp refuses to take out of the queue after its import is not a failure', async () => {
        const { ctx } = staged(generated());
        (SystemConnector.deleteTmsTransport as jest.Mock).mockRejectedValue(new Error('0203'));

        await expect(deleteCleanupStagingPackages(ctx)).resolves.toBeUndefined();
        expect(Logger.warning).not.toHaveBeenCalled();
    });

    test('a deletion that fails after the release leaves nothing importable in the queue', async () => {
        const { ctx, toc, deletion } = staged(jest.fn().mockRejectedValue(new Error('registry down')));

        await expect(deleteCleanupStagingPackages(ctx)).rejects.toThrow('registry down');

        expect(deletion.import).not.toHaveBeenCalled();
        expect(toc.delete).not.toHaveBeenCalled();
        expect(SystemConnector.deleteTmsTransport).toHaveBeenCalledWith('TSTKDEL1', 'TST');
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining(STAGING), { important: true });
    });

    test('a package that still has objects, or is already deleted, is left alone', async () => {
        const { ctx } = staged(generated());
        system({ [STAGING]: [obj('PROG', 'ZLEFT')] });
        await expect(deleteCleanupStagingPackages(ctx)).rejects.toThrow('still contains 1 objects');

        (SystemConnector.getDevclass as jest.Mock).mockResolvedValue(undefined);
        await deleteCleanupStagingPackages(ctx);

        expect(Transport.createToc).not.toHaveBeenCalled();
    });

    test('namespaces are kept on request', async () => {
        const { ctx } = staged(generated());
        ctx.revert.stagingPackages = [];
        ctx.revert.temporaryNamespaces = ['/NS/'];
        (SystemConnector.getNamespace as jest.Mock).mockReset();

        await deleteCleanupStagingPackages(ctx, { keepNamespaces: true });

        expect(SystemConnector.getNamespace).not.toHaveBeenCalled();
    });
});
