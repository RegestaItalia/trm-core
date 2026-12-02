jest.mock('../../../systemConnector', () => ({
    SystemConnector: {
        updateTrmPackageData: jest.fn(),
        restoreInstallMetadata: jest.fn(),
        getTrmPackageData: jest.fn(),
        isStateless: jest.fn(() => false),
        closeConnection: jest.fn(),
        connect: jest.fn(),
        getDest: jest.fn(() => 'TST')
    }
}));

import { Logger } from 'trm-commons';
import { RFCClientError } from '../../../client/RFCClientError';
import { SystemConnector } from '../../../systemConnector';
import { isProgramLoadError, restoreInstallMetadataResiliently, updateTrmPackageDataResiliently } from './packageDataWrites';

const row = {
    package_name: 'pkg', package_registry: 'public', manifest: Buffer.from('<new/>'),
    trkorr: 'DEVK900001', integrity: 'new-sha', devclass: 'ZROOT'
};

function loadError(): RFCClientError {
    return new RFCClientError('LOAD_PROGRAM_CLASS_MISMATCH', { no: '', class: '', v1: '', v2: '', v3: '', v4: '' } as any,
        {}, 'Class interface changed at runtime.', '/ATRM/UPDATE_TRM_PACKAGE_DATA');
}

const update = SystemConnector.updateTrmPackageData as jest.Mock;
const restore = SystemConnector.restoreInstallMetadata as jest.Mock;
const read = SystemConnector.getTrmPackageData as jest.Mock;

beforeEach(() => {
    jest.clearAllMocks();
    (SystemConnector.isStateless as jest.Mock).mockReturnValue(false);
    update.mockResolvedValue(undefined);
    restore.mockResolvedValue(undefined);
    read.mockResolvedValue(undefined);
    jest.spyOn(Logger, 'log').mockImplementation(() => undefined as never);
    jest.spyOn(Logger, 'warning').mockImplementation(() => undefined as never);
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe('isProgramLoadError', () => {
    test.each([
        ['LOAD_PROGRAM_CLASS_MISMATCH', true],
        ['LOAD_PROGRAM_INTF_MISMATCH', true],
        ['RFC_ABAP_RUNTIME_FAILURE', false],
        [undefined, false]
    ])('%s -> %s', (exceptionType, expected) => {
        expect(isProgramLoadError({ exceptionType })).toBe(expected);
    });

    test('a plain error is not one', () => {
        expect(isProgramLoadError(new Error('x'))).toBe(false);
        expect(isProgramLoadError(undefined)).toBe(false);
    });
});

describe('updateTrmPackageDataResiliently', () => {
    test('writes once when the write succeeds', async () => {
        await updateTrmPackageDataResiliently(row);

        expect(update).toHaveBeenCalledTimes(1);
        expect(SystemConnector.connect).not.toHaveBeenCalled();
    });

    test('any other failure is surfaced without retrying', async () => {
        const failure = new Error('row failed');
        update.mockRejectedValueOnce(failure);

        await expect(updateTrmPackageDataResiliently(row)).rejects.toBe(failure);
        expect(update).toHaveBeenCalledTimes(1);
        expect(SystemConnector.connect).not.toHaveBeenCalled();
    });

    test('a program load error is retried once in a new SAP session', async () => {
        update.mockRejectedValueOnce(loadError());

        await updateTrmPackageDataResiliently(row);

        expect(update).toHaveBeenCalledTimes(2);
        expect(SystemConnector.closeConnection).toHaveBeenCalledTimes(1);
        expect(SystemConnector.connect).toHaveBeenCalledWith(true);
        expect((SystemConnector.connect as jest.Mock).mock.invocationCallOrder[0])
            .toBeLessThan(update.mock.invocationCallOrder[1]);
        expect(read).not.toHaveBeenCalled();
    });

    test('a failing close still opens the new session', async () => {
        update.mockRejectedValueOnce(loadError());
        (SystemConnector.closeConnection as jest.Mock).mockRejectedValueOnce(new Error('already closed'));

        await updateTrmPackageDataResiliently(row);

        expect(SystemConnector.connect).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledTimes(2);
    });

    test('a stateless connector retries without reconnecting', async () => {
        (SystemConnector.isStateless as jest.Mock).mockReturnValue(true);
        update.mockRejectedValueOnce(loadError());

        await updateTrmPackageDataResiliently(row);

        expect(update).toHaveBeenCalledTimes(2);
        expect(SystemConnector.closeConnection).not.toHaveBeenCalled();
        expect(SystemConnector.connect).not.toHaveBeenCalled();
    });

    test('a repeated program load error with the row committed only warns about the BAdI', async () => {
        update.mockRejectedValue(loadError());
        read.mockResolvedValue({ ...row, trkorr: 'DEVK900001  ', manifest: Buffer.from('<stored/>') });

        await expect(updateTrmPackageDataResiliently(row)).resolves.toBeUndefined();

        expect(update).toHaveBeenCalledTimes(2);
        expect(SystemConnector.connect).toHaveBeenCalledTimes(2);
        expect(read).toHaveBeenCalledWith('pkg', 'public');
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('/ATRM/TRM_PACKAGE_DATA BAdI'));
    });

    test.each([
        ['no row', undefined],
        ['another row', { ...row, trkorr: 'DEVK900000', integrity: 'old-sha' }]
    ])('a repeated program load error with %s stored is surfaced', async (_, stored) => {
        const failure = loadError();
        update.mockRejectedValueOnce(loadError()).mockRejectedValueOnce(failure);
        read.mockResolvedValue(stored);

        await expect(updateTrmPackageDataResiliently(row)).rejects.toBe(failure);
        expect(Logger.warning).not.toHaveBeenCalled();
    });

    test('a failure other than a program load error on retry is surfaced', async () => {
        const failure = new Error('retry failed');
        update.mockRejectedValueOnce(loadError()).mockRejectedValueOnce(failure);

        await expect(updateTrmPackageDataResiliently(row)).rejects.toBe(failure);
        expect(read).not.toHaveBeenCalled();
    });
});

describe('restoreInstallMetadataResiliently', () => {
    test('a restored row committed despite repeated program load errors resolves', async () => {
        restore.mockRejectedValue(loadError());
        read.mockResolvedValue(row);

        await expect(restoreInstallMetadataResiliently({ package: row, packageExists: true, installDevc: [] })).resolves.toBeUndefined();

        expect(restore).toHaveBeenCalledTimes(2);
        expect(Logger.warning).toHaveBeenCalled();
    });

    test('a deleted row is committed when no row is stored', async () => {
        restore.mockRejectedValue(loadError());
        read.mockResolvedValue(undefined);

        await expect(restoreInstallMetadataResiliently({ package: row, packageExists: false, installDevc: [] })).resolves.toBeUndefined();
    });

    test('a row still stored after a deletion is surfaced', async () => {
        const failure = loadError();
        restore.mockRejectedValueOnce(loadError()).mockRejectedValueOnce(failure);
        read.mockResolvedValue(row);

        await expect(restoreInstallMetadataResiliently({ package: row, packageExists: false, installDevc: [] })).rejects.toBe(failure);
    });
});
