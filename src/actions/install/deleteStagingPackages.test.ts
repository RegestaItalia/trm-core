jest.mock('../commons/utils', () => ({
    withScopedPrefix: jest.fn(async (_prefix: string, fn: () => Promise<any>) => fn()),
    deleteCleanupStagingPackages: jest.fn()
}));
jest.mock('../../transport', () => ({ Transport: { getTransportIcon: jest.fn(() => 'TR') } }));

import { Logger } from 'trm-commons';
import { deleteCleanupStagingPackages } from '../commons/utils';
import { deleteStagingPackages } from './deleteStagingPackages';

const context = (revert: any = {}, runtime: any = {}) => ({ revert, runtime }) as any;

describe('delete-staging-packages', () => {
    beforeEach(() => {
        (deleteCleanupStagingPackages as jest.Mock).mockReset().mockResolvedValue(undefined);
        jest.spyOn(Logger, 'log').mockImplementation(() => undefined as never);
    });

    test('runs only when the backup staged something', async () => {
        await expect(deleteStagingPackages.filter(context())).resolves.toBe(false);
        await expect(deleteStagingPackages.filter(context({ stagingPackages: [] }))).resolves.toBe(false);
        await expect(deleteStagingPackages.filter(context({ stagingPackages: ['ZTRM_DELE_1'] }))).resolves.toBe(true);
        await expect(deleteStagingPackages.filter(context({ temporaryNamespaces: ['/NS/'] }))).resolves.toBe(true);
    });

    test('keeps the imported namespaces when local objects were kept', async () => {
        await deleteStagingPackages.run(context({}, { cleanupKeptLocal: [{}] }));
        expect(deleteCleanupStagingPackages).toHaveBeenCalledWith(expect.anything(), { keepNamespaces: true });
        await deleteStagingPackages.run(context());
        expect(deleteCleanupStagingPackages).toHaveBeenLastCalledWith(expect.anything(), { keepNamespaces: false });
    });

    test('a failure does not undo the install', async () => {
        (deleteCleanupStagingPackages as jest.Mock).mockRejectedValue(new Error('registry down'));
        await expect(deleteStagingPackages.run(context())).resolves.toBeUndefined();
    });
});
