jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        getDevclassObjects: jest.fn(),
        getNamespace: jest.fn(),
        getAbapgitSource: jest.fn(),
        getObjectsLocks: jest.fn(),
        getPackageDependencies: jest.fn(async () => ({ trmPackageDependencies: [], abapPackageDependencies: [] }))
    }
}));
jest.mock('../../validators', () => ({
    validateDevclass: jest.fn(async () => true)
}));

import { Inquirer, Logger } from 'trm-commons';
import { SystemConnector } from '../../systemConnector';
import { RegistryType } from '../../registry';
import { Manifest } from '../../manifest';
import { TrmPackage } from '../../trmPackage';
import { RegistryPackageNotFoundError } from '../../registry';
import { init } from './init';

describe('publish version resolution', () => {
    //an existing artifact of another package, with customizing
    const existing = {
        name: 'other',
        dist_tags: { latest: '3.2.1' },
        versions: ['3.2.1'],
        yanked_versions: [],
        manifest: { name: 'other', version: '3.2.1', private: true },
        transports: [{ trkorr: 'TESTK900010', type: 'CUST' }]
    };

    function context(registryType: RegistryType, version?: string, noInquirer: boolean = true, systemPackages: TrmPackage[] = []) {
        return {
            rawInput: {
                packageData: {
                    name: 'pkg',
                    version,
                    devclass: 'ZROOT',
                    manifest: { dependencies: [], postActivities: [], sapEntries: {} },
                    registry: {
                        getRegistryType: () => registryType,
                        getPackage: jest.fn(async () => existing),
                        validatePublish: jest.fn(async () => undefined)
                    }
                },
                contextData: { noInquirer, systemPackages },
                publishData: { private: true }
            }
        } as any;
    }

    beforeEach(() => {
        jest.clearAllMocks();
        for (const method of ['loading', 'log', 'info', 'warning', 'error', 'success'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        (SystemConnector.getDevclassObjects as jest.Mock).mockResolvedValue([
            { pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_TEST', devclass: 'ZROOT' }
        ]);
        (SystemConnector.getAbapgitSource as jest.Mock).mockRejectedValue(new Error('no abapgit'));
        //the lock check follows the package read: stop there
        (SystemConnector.getObjectsLocks as jest.Mock).mockRejectedValue(new Error('stop'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    async function run(ctx: any) {
        await init.run(ctx).catch(e => {
            if (!String(e).includes('stop')) {
                throw e;
            }
        });
    }

    test('local overwrite does not read the target file as latest release', async () => {
        const ctx = context(RegistryType.LOCAL);
        await run(ctx);
        expect(ctx.rawInput.packageData.registry.getPackage).not.toHaveBeenCalled();
        expect(ctx.runtime.latest.data).toBeUndefined();
        expect(ctx.rawInput.packageData.version).toBe('1.0.0');
        expect(ctx.rawInput.packageData.registry.validatePublish).toHaveBeenCalledWith('pkg', '1.0.0', true);
    });

    test('local publish keeps the supplied version', async () => {
        const ctx = context(RegistryType.LOCAL, '3.2.1');
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('3.2.1');
    });

    test('local export prefills from an installed public package without querying its registry', async () => {
        const publicRegistry = {
            getRegistryType: () => RegistryType.PUBLIC,
            getPackage: jest.fn()
        } as any;
        const installedManifest = new Manifest({
            name: 'pkg', version: '3.2.1', description: 'Installed description'
        } as any);
        const installed = new TrmPackage('pkg', publicRegistry, installedManifest).setDevclass('ZROOT');
        const ctx = context(RegistryType.LOCAL, undefined, true, [installed]);
        await run(ctx);
        expect(publicRegistry.getPackage).not.toHaveBeenCalled();
        expect(ctx.runtime.latest.data.manifest).toEqual(installedManifest.get());
        expect(ctx.runtime.previous.data).toBe(ctx.runtime.latest.data);
        expect(ctx.runtime.previous.registry).toBe(publicRegistry);
        expect(ctx.rawInput.packageData.version).toBe('3.2.2');
        expect(ctx.rawInput.packageData.devclass).toBe('ZROOT');
        expect(ctx.rawInput.packageData.registry.getPackage).not.toHaveBeenCalled();
    });

    test('local export accepts the version of the installed public package', async () => {
        const publicRegistry = { getRegistryType: () => RegistryType.PUBLIC } as any;
        const installed = new TrmPackage('pkg', publicRegistry, new Manifest({ name: 'pkg', version: '8.2.0' } as any)).setDevclass('ZROOT');
        const ctx = context(RegistryType.LOCAL, '8.2.0', true, [installed]);
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('8.2.0');
        expect(ctx.rawInput.packageData.registry.validatePublish).toHaveBeenCalledWith('pkg', '8.2.0', true);
    });

    test('local export prompt accepts the version of the installed public package', async () => {
        const questions: any[] = [];
        jest.spyOn(Inquirer, 'prompt').mockImplementation(async (q: any) => {
            questions.push(...(Array.isArray(q) ? q : [q]));
            return { acceptDefaultVersion: true, devclass: 'ZROOT' };
        });
        const publicRegistry = { getRegistryType: () => RegistryType.PUBLIC } as any;
        const installed = new TrmPackage('pkg', publicRegistry, new Manifest({ name: 'pkg', version: '8.2.0' } as any)).setDevclass('ZROOT');
        const ctx = context(RegistryType.LOCAL, undefined, false, [installed]);
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('8.2.1');
        const validate = questions.find(q => q.name === 'version').validate;
        expect(validate('8.2.0')).toBe(true);
    });

    test('remote publish increments the latest release', async () => {
        const ctx = context(RegistryType.PRIVATE);
        await run(ctx);
        expect(ctx.rawInput.packageData.registry.getPackage).toHaveBeenCalledWith('pkg', 'latest');
        expect(ctx.runtime.latest.data).toBe(existing);
        expect(ctx.runtime.previous.data).toBe(existing);
        expect(ctx.runtime.previous.registry).toBe(ctx.rawInput.packageData.registry);
        expect(ctx.rawInput.packageData.version).toBe('3.2.2');
    });

    test('installed public package fallback is not used for a remote registry publish', async () => {
        const publicRegistry = { getRegistryType: () => RegistryType.PUBLIC, compare: () => false } as any;
        const installed = new TrmPackage('pkg', publicRegistry, new Manifest({ name: 'pkg', version: '9.0.0' } as any)).setDevclass('ZROOT');
        const ctx = context(RegistryType.PRIVATE, undefined, true, [installed]);
        await run(ctx);
        expect(ctx.rawInput.packageData.registry.getPackage).toHaveBeenCalledWith('pkg', 'latest');
        expect(ctx.runtime.latest.data).toBe(existing);
        expect(ctx.rawInput.packageData.version).toBe('3.2.2');
    });

    describe('previous release values are carried over from', () => {
        //registry latest is 3.2.1, the system has a newer prerelease of the same package and registry installed
        const installedRelease = {
            ...existing,
            manifest: { name: 'pkg', version: '3.3.0-rc.0', private: true, postActivities: [{ name: 'ZCL_PA' }] },
            transports: [{ trkorr: 'TESTK900020', type: 'CUST' }]
        };

        function installedContext(installedVersion: string, sameRegistry: boolean = true) {
            const ctx = context(RegistryType.PRIVATE);
            const registry = ctx.rawInput.packageData.registry;
            registry.getPackage.mockImplementation(async (_name: string, version: string) => {
                if (version === 'latest') {
                    return { ...existing, versions: ['3.2.1', '3.3.0-rc.0'] };
                }
                if (version === '3.3.0-rc.0') {
                    return installedRelease;
                }
                throw new RegistryPackageNotFoundError('pkg', version, 'remote', undefined);
            });
            const installedRegistry = { getRegistryType: () => RegistryType.PRIVATE, compare: (r: any) => sameRegistry && r === registry } as any;
            ctx.rawInput.contextData.systemPackages = [
                new TrmPackage('pkg', installedRegistry, new Manifest({ name: 'pkg', version: installedVersion } as any)).setDevclass('ZROOT')
            ];
            return ctx;
        }

        test('the installed release, read from the registry, when it is not the latest one', async () => {
            const ctx = installedContext('3.3.0-rc.0');
            await run(ctx);
            expect(ctx.rawInput.packageData.registry.getPackage).toHaveBeenCalledWith('pkg', '3.3.0-rc.0');
            expect(ctx.runtime.previous.data).toBe(installedRelease);
            //version and visibility are still checked against the registry latest
            expect(ctx.runtime.latest.data.dist_tags.latest).toBe('3.2.1');
            expect(ctx.rawInput.packageData.version).toBe('3.2.2');
        });

        test('the latest release when it is the installed one', async () => {
            const ctx = installedContext('3.2.1');
            await run(ctx);
            expect(ctx.rawInput.packageData.registry.getPackage).toHaveBeenCalledTimes(1);
            expect(ctx.runtime.previous.data).toBe(ctx.runtime.latest.data);
        });

        test('the latest release when the installed one comes from another registry', async () => {
            const ctx = installedContext('3.3.0-rc.0', false);
            await run(ctx);
            expect(ctx.rawInput.packageData.registry.getPackage).toHaveBeenCalledTimes(1);
            expect(ctx.runtime.previous.data).toBe(ctx.runtime.latest.data);
        });

        test('the latest release, with a warning, when the installed version is not on the registry', async () => {
            const ctx = installedContext('3.4.0');
            await run(ctx);
            expect(ctx.rawInput.packageData.registry.getPackage).toHaveBeenCalledTimes(1);
            expect(ctx.runtime.previous.data).toBe(ctx.runtime.latest.data);
            expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('"3.4.0" is not available on the registry'));
        });

        test('the latest release, with a warning, when the installed version cannot be read', async () => {
            const ctx = installedContext('3.3.0-rc.0');
            const getPackage = ctx.rawInput.packageData.registry.getPackage;
            const latest = await getPackage('pkg', 'latest');
            getPackage.mockReset();
            getPackage.mockImplementation(async (_name: string, version: string) => {
                if (version === 'latest') {
                    return latest;
                }
                throw new RegistryPackageNotFoundError('pkg', version, 'remote', undefined);
            });
            await run(ctx);
            expect(ctx.runtime.previous.data).toBe(latest);
            expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('"3.3.0-rc.0" is not available on the registry'));
        });

        test('nothing on a first publish', async () => {
            const ctx = installedContext('3.3.0-rc.0');
            ctx.rawInput.packageData.registry.getPackage.mockImplementation(async () => {
                throw new RegistryPackageNotFoundError('pkg', 'latest', 'remote', undefined);
            });
            await run(ctx);
            expect(ctx.runtime.previous.data).toBeUndefined();
        });
    });

    test('prompted version is cleaned before it is stored', async () => {
        const questions: any[] = [];
        jest.spyOn(Inquirer, 'prompt').mockImplementation(async (q: any) => {
            questions.push(...q);
            return { acceptDefaultVersion: false, version: ' v3.3.0 ' };
        });
        const ctx = context(RegistryType.PRIVATE, undefined, false);
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('3.3.0');
        expect(ctx.rawInput.packageData.registry.validatePublish).toHaveBeenCalledWith('pkg', '3.3.0', true);
        const validate = questions.find(q => q.name === 'version').validate;
        expect(validate('v3.2.1')).toBe('Version "3.2.1" is already published.');
        expect(validate('=3.3.0')).toBe(true);
        expect(validate('latest')).toBe('Invalid version');
    });

    test('accepted automatic version is kept', async () => {
        jest.spyOn(Inquirer, 'prompt').mockResolvedValue({ acceptDefaultVersion: true });
        const ctx = context(RegistryType.PRIVATE, undefined, false);
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('3.2.2');
    });

    test('a dependency on a local TRM package refuses the publish before any question', async () => {
        const prompt = jest.spyOn(Inquirer, 'prompt');
        (SystemConnector.getPackageDependencies as jest.Mock).mockResolvedValueOnce({
            trmPackageDependencies: [{ trmPackage: { packageName: 'local-dep', registry: { getRegistryType: () => RegistryType.LOCAL } } }],
            abapPackageDependencies: []
        });
        const ctx = context(RegistryType.PRIVATE, undefined, false);
        await expect(init.run(ctx)).rejects.toThrow('Cannot deliver to registry a TRM package with a local TRM package.');
        expect(prompt).not.toHaveBeenCalled();
    });

    test('pre-release without a version is a prerelease of the calculated version', async () => {
        const ctx = context(RegistryType.PRIVATE);
        ctx.rawInput.packageData.preRelease = true;
        ctx.rawInput.packageData.preReleaseIdentifier = 'rc';
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('3.2.2-rc.0');
    });

    test('pre-release without a version continues from the highest prerelease', async () => {
        const ctx = context(RegistryType.PRIVATE);
        ctx.rawInput.packageData.registry.getPackage.mockResolvedValue({
            ...existing,
            versions: ['3.2.1', '3.2.2-rc.0'],
            yanked_versions: ['3.2.2-rc.1']
        });
        ctx.rawInput.packageData.preRelease = true;
        ctx.rawInput.packageData.preReleaseIdentifier = 'rc';
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('3.2.2-rc.2');
    });

    test('pre-release without an identifier keeps the release version', async () => {
        const ctx = context(RegistryType.PRIVATE, '3.3.0');
        ctx.rawInput.packageData.preRelease = true;
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('3.3.0-0');
    });

    test('first pre-release without an identifier is 1.0.0-0', async () => {
        const ctx = context(RegistryType.LOCAL);
        ctx.rawInput.packageData.preRelease = true;
        await run(ctx);
        expect(ctx.rawInput.packageData.version).toBe('1.0.0-0');
    });
});
