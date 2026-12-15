jest.mock('../systemConnector', () => ({
    SystemConnector: {
        getObject: jest.fn(),
        executePostActivity: jest.fn(),
        readTable: jest.fn()
    }
}));

import { Logger } from 'trm-commons';
import { SystemConnector } from '../systemConnector';
import { PostActivity } from './PostActivity';

describe('post activity class existence', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        ['loading', 'log', 'error', 'success', 'info'].forEach(m => jest.spyOn(Logger, m as any).mockImplementation(() => undefined as never));
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('a missing class does not exist', async () => {
        (SystemConnector.getObject as jest.Mock).mockResolvedValue(undefined);
        await expect(PostActivity.exists(' zcl_missing ')).resolves.toBe(false);
        expect(SystemConnector.getObject).toHaveBeenCalledWith('R3TR', 'CLAS', 'ZCL_MISSING');
    });

    test('an existing class exists', async () => {
        (SystemConnector.getObject as jest.Mock).mockResolvedValue({ pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_PA' });
        await expect(PostActivity.exists('ZCL_PA')).resolves.toBe(true);
    });

    test('a failed lookup rejects', async () => {
        (SystemConnector.getObject as jest.Mock).mockRejectedValue(new Error('rfc down'));
        await expect(PostActivity.exists('ZCL_PA')).rejects.toThrow('rfc down');
    });

    test('execution stops before calling the system when the class is missing', async () => {
        (SystemConnector.getObject as jest.Mock).mockResolvedValue(undefined);
        await expect(new PostActivity({ name: 'ZCL_MISSING' }).execute()).rejects.toThrow('Class "ZCL_MISSING" doesn\'t exist.');
        expect(SystemConnector.executePostActivity).not.toHaveBeenCalled();
    });
});

describe('post activity parameters', () => {
    beforeEach(() => jest.clearAllMocks());

    test('parameters OPTIONAL or with a DEFAULT are optional', async () => {
        (SystemConnector.readTable as jest.Mock).mockResolvedValueOnce([
            { sconame: 'IV_REQUIRED', paroptionl: '', parvalue: '' },
            { sconame: 'IV_OPTIONAL', paroptionl: 'X', parvalue: '' },
            { sconame: 'IV_DEFAULTED', paroptionl: '', parvalue: "'A'" }
        ]).mockResolvedValueOnce([]);
        await expect(PostActivity.getParameters(' zcl_pa ')).resolves.toEqual([
            { name: 'IV_REQUIRED', optional: false },
            { name: 'IV_OPTIONAL', optional: true },
            { name: 'IV_DEFAULTED', optional: true }
        ]);
        expect(SystemConnector.readTable).toHaveBeenCalledWith('SEOSUBCODF',
            [{ fieldName: 'SCONAME' }, { fieldName: 'PAROPTIONL' }, { fieldName: 'PARVALUE' }],
            "CLSNAME EQ 'ZCL_PA' AND CMPNAME EQ 'EXECUTE' AND PARDECLTYP EQ '0' AND VERSION EQ '1'");
    });

    test('exceptions of the method are not parameters', async () => {
        (SystemConnector.readTable as jest.Mock).mockImplementation(async (table: string) => table === 'SEOSUBCO'
            ? [{ sconame: '/ATRM/CX_EXCEPTION' }]
            : [
                { sconame: 'URL', paroptionl: '', parvalue: '' },
                { sconame: '/ATRM/CX_EXCEPTION', paroptionl: '', parvalue: '' }
            ]);
        await expect(PostActivity.getParameters('/ATRM/CL_PA')).resolves.toEqual([{ name: 'URL', optional: false }]);
        expect(SystemConnector.readTable).toHaveBeenCalledWith('SEOSUBCO', [{ fieldName: 'SCONAME' }],
            "CLSNAME EQ '/ATRM/CL_PA' AND CMPNAME EQ 'EXECUTE' AND SCOTYPE EQ '1'");
    });

    test('missing mandatory parameters: absent or blank', () => {
        const parameters = [
            { name: 'IV_A', optional: false },
            { name: 'IV_B', optional: false },
            { name: 'IV_C', optional: false },
            { name: 'IV_D', optional: true }
        ];
        expect(PostActivity.getMissingMandatoryParameters({
            name: 'ZCL_PA',
            parameters: [{ name: 'iv_a', value: 'x' }, { name: 'IV_B', value: '  ' }]
        }, parameters)).toEqual(['IV_B', 'IV_C']);
        expect(PostActivity.getMissingMandatoryParameters({ name: 'ZCL_PA' }, [{ name: 'IV_D', optional: true }])).toEqual([]);
    });
});
