jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        getDevclassObjects: jest.fn(),
        getSubpackages: jest.fn(),
        getAbapgitSource: jest.fn(),
        getDotAbapgit: jest.fn(),
        getObjectsLocks: jest.fn(async () => []),
        getPackageDependencies: jest.fn(async () => ({ trmPackageDependencies: [], abapPackageDependencies: [] }))
    }
}));
jest.mock('../../validators', () => ({
    validateDevclass: jest.fn(async () => true)
}));

import { Logger } from 'trm-commons';
import { SystemConnector } from '../../systemConnector';
import { RegistryType } from '../../registry';
import { init } from './init';

//same format as the one returned by the system, byte order mark included
const dotAbapgit = (folderLogic: string) => Buffer.from(`\uFEFF<?xml version="1.0" encoding="utf-8"?>
<asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
 <asx:values>
  <DATA>
   <MASTER_LANGUAGE>E</MASTER_LANGUAGE>
   <STARTING_FOLDER>/src/</STARTING_FOLDER>
   ${folderLogic}
  </DATA>
 </asx:values>
</asx:abap>`);

describe('publish manifest prefix', () => {
    let warning: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        for (const method of ['loading', 'log', 'info', 'error'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        warning = jest.spyOn(Logger, 'warning').mockImplementation(() => undefined as never);
        (SystemConnector.getDevclassObjects as jest.Mock).mockResolvedValue([
            { pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_TEST', devclass: 'ZFOO' }
        ]);
        (SystemConnector.getAbapgitSource as jest.Mock).mockResolvedValue({ objects: [] });
        (SystemConnector.getSubpackages as jest.Mock).mockResolvedValue([
            { devclass: 'ZFOO_A', parentcl: 'ZFOO' },
            { devclass: 'ZFOO_A_B', parentcl: 'ZFOO_A' }
        ]);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    async function run(prefix?: boolean) {
        const context = {
            rawInput: {
                packageData: {
                    name: 'pkg',
                    version: '1.0.0',
                    devclass: 'ZFOO',
                    manifest: { dependencies: [], postActivities: [], sapEntries: {}, prefix, preferTemporary: true },
                    registry: { getRegistryType: () => RegistryType.LOCAL, validatePublish: jest.fn() }
                },
                contextData: { noInquirer: true, systemPackages: [] },
                publishData: {}
            }
        } as any;
        await init.run(context);
        return context.runtime.manifest;
    }

    test.each([
        ['<FOLDER_LOGIC>PREFIX</FOLDER_LOGIC>', true],
        ['<FOLDER_LOGIC>FULL</FOLDER_LOGIC>', false],
        ['<FOLDER_LOGIC>MIXED</FOLDER_LOGIC>', false],
        //abapGit default
        ['', true]
    ])('mirrors %s', async (folderLogic, expected) => {
        (SystemConnector.getDotAbapgit as jest.Mock).mockResolvedValue(dotAbapgit(folderLogic));
        expect((await run()).prefix).toBe(expected);
        expect(warning).not.toHaveBeenCalled();
    });

    test('has no value without .abapgit.xml, also when supplied by the caller', async () => {
        (SystemConnector.getDotAbapgit as jest.Mock).mockRejectedValue(new Error('not found'));
        const manifest = await run(true);
        expect(manifest).not.toHaveProperty('prefix');
        //only set by editing the manifest
        expect(manifest).not.toHaveProperty('preferTemporary');
    });

    test('warns and has no value when the hierarchy does not follow the declared prefix', async () => {
        (SystemConnector.getDotAbapgit as jest.Mock).mockResolvedValue(dotAbapgit('<FOLDER_LOGIC>PREFIX</FOLDER_LOGIC>'));
        (SystemConnector.getSubpackages as jest.Mock).mockResolvedValue([{ devclass: 'ZBAR', parentcl: 'ZFOO' }]);
        expect(await run()).not.toHaveProperty('prefix');
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('"ZBAR" is not prefixed by its parent "ZFOO"'), { important: true });
    });
});
