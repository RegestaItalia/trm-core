jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        getTransportTargets: jest.fn(),
        getDest: jest.fn(() => 'DEV'),
        getLogonUser: jest.fn(() => 'TESTER'),
        getInstallPackages: jest.fn(),
        getInstallTransports: jest.fn()
    },
    TRM_REST_PACKAGE_NAME: 'trm-rest',
    TRM_SERVER_PACKAGE_NAME: 'trm-server'
}));

import { Inquirer, Logger } from 'trm-commons';
import { SystemConnector } from '../../systemConnector';
import { RegistryType } from '../../registry';
import { Manifest } from '../../manifest';
import { init } from './init';

describe('install init overwriting a release with changes made on the system', () => {
    const dirtyEntries = [{ trkorr: 'DEVK900001', pgmid: 'R3TR', object: 'PROG', objName: 'ZPROG', as4Text: 'Local fix' }];

    function context(noInquirer: boolean) {
        return {
            missingBackendApis: [],
            rawInput: {
                packageData: {
                    name: 'pkg',
                    version: '1.0.0',
                    overwrite: true,
                    registry: {
                        name: 'public',
                        endpoint: 'public',
                        getRegistryType: () => RegistryType.PUBLIC,
                        getPackage: jest.fn(async () => ({
                            name: 'pkg',
                            checksum: 'sha',
                            manifest: { name: 'pkg', version: '1.0.0' },
                            transports: []
                        }))
                    }
                },
                contextData: {
                    noInquirer,
                    systemPackages: [{
                        packageName: 'pkg',
                        manifest: new Manifest({ name: 'pkg', version: '1.0.0' }),
                        getDirtyEntries: () => dirtyEntries
                    }]
                }
            }
        } as any;
    }

    beforeEach(() => {
        jest.clearAllMocks();
        for (const method of ['loading', 'error', 'info', 'log', 'warning', 'table'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        (SystemConnector.getTransportTargets as jest.Mock).mockResolvedValue([]);
        (SystemConnector.getInstallPackages as jest.Mock).mockResolvedValue([]);
        (SystemConnector.getInstallTransports as jest.Mock).mockResolvedValue([]);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('the confirmation carries the reason and the changes as details, logged before it for the CLI', async () => {
        const prompt = jest.spyOn(Inquirer, 'prompt').mockResolvedValue({ ignoreDirty: true });

        await init.run(context(false));

        expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
            message: 'Continue with install?',
            details: {
                title: 'pkg has changes made on DEV that will be overwritten',
                table: { header: ['Transport', 'Description', 'Object'], data: [['DEVK900001', 'Local fix', 'R3TR PROG ZPROG']] }
            }
        }));
        expect(Logger.warning).toHaveBeenCalledWith('pkg has changes made on DEV that will be overwritten!', { important: true });
        expect((Logger.table as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(prompt.mock.invocationCallOrder[0]);
    });

    test('declining aborts the install', async () => {
        jest.spyOn(Inquirer, 'prompt').mockResolvedValue({ ignoreDirty: false });
        await expect(init.run(context(false))).rejects.toThrow('Install aborted.');
    });
});
