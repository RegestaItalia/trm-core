jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        getSubpackages: jest.fn(),
        getDevclassObjects: jest.fn(async () => []),
        getDevclass: jest.fn()
    }
}));

import { Logger } from 'trm-commons';
import { SystemConnector } from '../../systemConnector';
import { checkInstallDevclass, validateInstallDevclass } from './checkInstallDevclass';

// parent -> children
const TDEVC: Record<string, string[]> = {
    ZA: ['ZA_SUB'],
    ZA_SUB: ['ZB'],
    ZB: ['ZB_SUB'],
    ZB_SUB: [],
    ZPARENT: ['ZC'],
    ZC: [],
    ZFREE: []
};

function subpackages(devclass: string): string[] {
    return (TDEVC[devclass] || []).flatMap(o => [o, ...subpackages(o)]);
}

function trmPackage(packageName: string, devclass: string) {
    return { packageName, getDevclass: () => devclass } as any;
}

function context(installDevclasses: Record<string, string>, systemPackages: any[], update?: any) {
    return {
        rawInput: {
            contextData: { systemPackages },
            packageData: { name: 'pkg' },
            installData: {
                installDevclass: {
                    replacements: Object.entries(installDevclasses).map(([originalDevclass, installDevclass]) => ({ originalDevclass, installDevclass }))
                }
            }
        },
        runtime: {
            update,
            package: {
                hierarchy: { devclass: 'ZORIG', sub: [{ devclass: 'ZORIG_SUB', sub: [] }] }
            }
        }
    } as any;
}

describe('check-install-devclass', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(Logger, 'loading').mockImplementation(() => undefined as never);
        (SystemConnector.getSubpackages as jest.Mock).mockImplementation(async (devclass: string) => subpackages(devclass).map(o => ({ devclass: o })));
        (SystemConnector.getDevclass as jest.Mock).mockImplementation(async (devclass: string) => TDEVC[devclass] ? { devclass } : undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('allows packages outside installed TRM packages', async () => {
        const ctx = context({ ZORIG: 'ZNEW', ZORIG_SUB: 'ZNEW_SUB' }, [trmPackage('a', 'ZA')]);
        await expect(checkInstallDevclass.run(ctx)).resolves.toBeUndefined();
    });

    test('rejects the root package of an installed TRM package', async () => {
        const ctx = context({ ZORIG: 'ZA', ZORIG_SUB: 'ZNEW_SUB' }, [trmPackage('a', 'ZA')]);
        await expect(checkInstallDevclass.run(ctx)).rejects.toThrow('ABAP package ZA belongs to installed TRM package "a"');
    });

    test('rejects a subpackage of an installed TRM package', async () => {
        const ctx = context({ ZORIG: 'ZNEW', ZORIG_SUB: 'ZA_SUB' }, [trmPackage('a', 'ZA')]);
        await expect(checkInstallDevclass.run(ctx)).rejects.toThrow('ABAP package ZA_SUB belongs to installed TRM package "a"');
    });

    test('rejects original package names inside an installed TRM package', async () => {
        const ctx = context({}, [trmPackage('a', 'ZORIG')]);
        await expect(checkInstallDevclass.run(ctx)).rejects.toThrow('ABAP package ZORIG belongs to installed TRM package "a"');
    });

    test('rejects an existing package containing an installed TRM package', async () => {
        const ctx = context({ ZORIG: 'ZPARENT', ZORIG_SUB: 'ZNEW_SUB' }, [trmPackage('c', 'ZC')]);
        await expect(checkInstallDevclass.run(ctx)).rejects.toThrow('ABAP package ZPARENT contains package ZC of installed TRM package "c"');
    });

    test('on update, allows its own installed packages', async () => {
        const update = trmPackage('self', 'ZB');
        const ctx = context({ ZORIG: 'ZB', ZORIG_SUB: 'ZB_SUB' }, [update], update);
        await expect(checkInstallDevclass.run(ctx)).resolves.toBeUndefined();
    });

    test('on update, allows its own packages already nested in another TRM package', async () => {
        const update = trmPackage('self', 'ZB');
        const ctx = context({ ZORIG: 'ZB', ZORIG_SUB: 'ZB_SUB' }, [trmPackage('a', 'ZA'), update], update);
        await expect(checkInstallDevclass.run(ctx)).resolves.toBeUndefined();
    });

    test('on update, rejects packages of the enclosing TRM package outside its own tree', async () => {
        const update = trmPackage('self', 'ZB');
        const ctx = context({ ZORIG: 'ZB', ZORIG_SUB: 'ZA_SUB' }, [trmPackage('a', 'ZA'), update], update);
        await expect(checkInstallDevclass.run(ctx)).rejects.toThrow('ABAP package ZA_SUB belongs to installed TRM package "a"');
    });

    test('on update, rejects packages of a TRM package nested in its own tree', async () => {
        const update = trmPackage('a', 'ZA');
        const ctx = context({ ZORIG: 'ZA', ZORIG_SUB: 'ZB_SUB' }, [update, trmPackage('b', 'ZB')], update);
        await expect(checkInstallDevclass.run(ctx)).rejects.toThrow('ABAP package ZB_SUB belongs to installed TRM package "b"');
    });
});

describe('install package prompt validation', () => {
    const parentOf = (devclass: string) => Object.keys(TDEVC).find(parent => TDEVC[parent].includes(devclass)) || '';

    beforeEach(() => {
        jest.clearAllMocks();
        (SystemConnector.getSubpackages as jest.Mock).mockImplementation(async (devclass: string) => subpackages(devclass).map(o => ({ devclass: o })));
        (SystemConnector.getDevclass as jest.Mock).mockImplementation(async (devclass: string) => TDEVC[devclass] ? { devclass, parentcl: parentOf(devclass) } : undefined);
    });

    test('a package inside another installed TRM package is rejected, so the prompt asks again', async () => {
        await expect(validateInstallDevclass(context({}, [trmPackage('a', 'ZA')]), 'ZB_SUB')).resolves.toBe(
            'ABAP package ZB_SUB belongs to installed TRM package "a": choose a package outside of it.'
        );
    });

    test('an existing package containing another installed TRM package is rejected', async () => {
        await expect(validateInstallDevclass(context({}, [trmPackage('c', 'ZC')]), 'ZPARENT')).resolves.toBe(
            'ABAP package ZPARENT contains package ZC of installed TRM package "c": choose a package outside of it.'
        );
    });

    test('free and new packages, and the own tree on update, are accepted', async () => {
        const own = trmPackage('own', 'ZA');
        await expect(validateInstallDevclass(context({}, [own, trmPackage('c', 'ZC')]), 'ZFREE')).resolves.toBe(true);
        await expect(validateInstallDevclass(context({}, [own, trmPackage('c', 'ZC')]), 'ZNEW')).resolves.toBe(true);
        await expect(validateInstallDevclass(context({}, [own], own), 'ZA_SUB')).resolves.toBe(true);
    });
});

describe('existing install packages', () => {
    let warning: jest.SpyInstance;
    const devc = (devclass: string) => ({ pgmid: 'R3TR', object: 'DEVC', objName: devclass, devclass });
    const clas = (devclass: string) => ({ pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_LOCAL', devclass });
    const error = 'ABAP package ZFREE already exists and is not empty (1 object)';

    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(Logger, 'loading').mockImplementation(() => undefined as never);
        warning = jest.spyOn(Logger, 'warning').mockImplementation(() => undefined as never);
        (SystemConnector.getSubpackages as jest.Mock).mockImplementation(async (devclass: string) => subpackages(devclass).map(o => ({ devclass: o })));
        (SystemConnector.getDevclass as jest.Mock).mockImplementation(async (devclass: string) => TDEVC[devclass] || devclass === '$TMP' ? { devclass } : undefined);
        (SystemConnector.getDevclassObjects as jest.Mock).mockImplementation(async (devclass: string) => [devc(devclass), clas(devclass)]);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        (SystemConnector.getDevclassObjects as jest.Mock).mockImplementation(async () => []);
    });

    const target = { ZORIG: 'ZFREE', ZORIG_SUB: 'ZNEW_SUB' };

    test('a package with objects is refused, also by the prompt', async () => {
        await expect(checkInstallDevclass.run(context(target, []))).rejects.toThrow(error);
        expect(await validateInstallDevclass(context({}, []), 'ZFREE')).toContain(error);
    });

    test('original package names are checked too', async () => {
        (SystemConnector.getDevclass as jest.Mock).mockImplementation(async (devclass: string) => ({ devclass }));
        await expect(checkInstallDevclass.run(context({}, []))).rejects.toThrow('ABAP package ZORIG already exists');
    });

    test('an empty package is accepted', async () => {
        (SystemConnector.getDevclassObjects as jest.Mock).mockImplementation(async (devclass: string) => [devc(devclass)]);
        await expect(checkInstallDevclass.run(context(target, []))).resolves.toBeUndefined();
        expect(await validateInstallDevclass(context({}, []), 'ZFREE')).toBe(true);
    });

    test('empty subpackages must be part of the release', async () => {
        (SystemConnector.getDevclassObjects as jest.Mock).mockImplementation(async (devclass: string) => [devc(devclass)]);
        await expect(checkInstallDevclass.run(context({ ZORIG: 'ZPARENT', ZORIG_SUB: 'ZC' }, []))).resolves.toBeUndefined();
        await expect(checkInstallDevclass.run(context({ ZORIG: 'ZPARENT', ZORIG_SUB: 'ZNEW' }, []))).rejects.toThrow('not empty (subpackage ZC)');
    });

    test('without object check a package with objects is a warning', async () => {
        const ctx = context(target, []);
        ctx.rawInput.installData.checks = { noExistingObjects: true };
        await expect(checkInstallDevclass.run(ctx)).resolves.toBeUndefined();
        expect(warning).toHaveBeenCalledTimes(1);
        const message = warning.mock.calls[0][0];
        expect(message).toContain('1 existing object in ABAP package ZFREE isn\'t part of "pkg"');
        expect(message).toContain('the next update or the uninstall will delete it');
        expect(message).toContain('R3TR CLAS ZCL_LOCAL (ZFREE)');
        expect(message).toContain(ctx.runtime.extraObjectsWarning);
        //the prompt validates while typing: no warning
        expect(await validateInstallDevclass(ctx, 'ZFREE')).toBe(true);
        expect(warning).toHaveBeenCalledTimes(1);
    });

    test('objects the release overwrites, and generated ones, are not extra objects', async () => {
        const ctx = context(target, []);
        ctx.rawInput.installData.checks = { noExistingObjects: true };
        ctx.runtime.transports = { tadir: { binaries: { entries: { tadir: [{ pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_LOCAL', devclass: 'ZORIG' }] } } } };
        (SystemConnector.getDevclassObjects as jest.Mock).mockImplementation(async (devclass: string) =>
            [devc(devclass), clas(devclass), { pgmid: 'R3TR', object: 'VIEW', objName: 'ZGEN', devclass, genflag: 'X' }]);
        await expect(checkInstallDevclass.run(ctx)).resolves.toBeUndefined();
        expect(warning).not.toHaveBeenCalled();
        expect(ctx.runtime.extraObjectsWarning).toBeUndefined();
    });

    test('subpackages that are not part of the release are extra too, with their objects', async () => {
        const ctx = context({ ZORIG: 'ZPARENT', ZORIG_SUB: 'ZNEW' }, []);
        ctx.rawInput.installData.checks = { noExistingObjects: true };
        (SystemConnector.getDevclassObjects as jest.Mock).mockImplementation(async (devclass: string) => devclass === 'ZC' ? [devc(devclass), clas(devclass)] : []);
        await expect(checkInstallDevclass.run(ctx)).resolves.toBeUndefined();
        expect(warning.mock.calls[0][0]).toContain('2 existing objects');
        expect(warning.mock.calls[0][0]).toContain('R3TR DEVC ZC (ZC)\nR3TR CLAS ZCL_LOCAL (ZC)');
    });

    test('the packages of the installation being updated are not taken over: no warning', async () => {
        const update = trmPackage('self', 'ZB');
        const ctx = context({ ZORIG: 'ZB', ZORIG_SUB: 'ZB_SUB' }, [update], update);
        ctx.rawInput.installData.checks = { noExistingObjects: true };
        await expect(checkInstallDevclass.run(ctx)).resolves.toBeUndefined();
        expect(warning).not.toHaveBeenCalled();
    });

    test('$TMP is always refused, also without object check', async () => {
        const ctx = context({ ZORIG: '$TMP', ZORIG_SUB: '$NEW' }, []);
        ctx.rawInput.installData.checks = { noExistingObjects: true };
        await expect(checkInstallDevclass.run(ctx)).rejects.toThrow('$TMP can\'t be used');
        expect(await validateInstallDevclass(ctx, '$TMP')).toContain('$TMP can\'t be used');
    });

    test('an update can use its own packages, but not others with objects', async () => {
        const update = trmPackage('self', 'ZB');
        await expect(checkInstallDevclass.run(context({ ZORIG: 'ZB', ZORIG_SUB: 'ZB_SUB' }, [update], update))).resolves.toBeUndefined();
        const moved = context({ ZORIG: 'ZB', ZORIG_SUB: 'ZFREE' }, [update], update);
        await expect(checkInstallDevclass.run(moved)).rejects.toThrow(error);
        //installed there by the previous release, then moved out of the tree
        moved.runtime.previousInstallPackages = [{ originalDevclass: 'ZORIG_SUB', installDevclass: 'ZFREE' }];
        await expect(checkInstallDevclass.run(moved)).resolves.toBeUndefined();
    });

    test('trm-server and trm-rest can be installed over their abapGit copy', async () => {
        const ctx = context(target, []);
        ctx.runtime.isTrmRest = true;
        await expect(checkInstallDevclass.run(ctx)).resolves.toBeUndefined();
    });
});
