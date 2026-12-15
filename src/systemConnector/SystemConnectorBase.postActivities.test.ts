import { SystemConnectorBase } from '.';

function connector(readTable: jest.Mock) {
    const instance = Object.create(SystemConnectorBase.prototype);
    instance.readTable = readTable;
    instance.getLangu = () => 'E';
    return instance as SystemConnectorBase;
}

describe('SystemConnectorBase post activity value help', () => {
    test('includes mandatory importing parameters and their defaults with each class', async () => {
        const readTable = jest.fn()
            .mockResolvedValueOnce([{ clsname: 'ZCL_PA' }, { clsname: 'ZCL_EMPTY' }])
            .mockResolvedValueOnce([{ clsname: 'ZCL_PA', descript: 'Post activity' }])
            .mockResolvedValueOnce([
                { clsname: 'ZCL_PA', sconame: 'IV_REQUIRED', parvalue: '' },
                { clsname: 'ZCL_PA', sconame: 'IV_DEFAULTED', parvalue: 'DEFAULT' },
                { clsname: 'ZCL_PA', sconame: 'ZCX_ERROR', parvalue: '' }
            ])
            .mockResolvedValueOnce([{ clsname: 'ZCL_PA', sconame: 'ZCX_ERROR' }]);

        await expect(connector(readTable).getPostActivities({ offset: 0, limit: 10 })).resolves.toEqual({
            rows: [
                {
                    name: 'ZCL_PA',
                    description: 'Post activity',
                    parameters: [
                        { name: 'IV_REQUIRED' },
                        { name: 'IV_DEFAULTED', value: 'DEFAULT' }
                    ]
                },
                { name: 'ZCL_EMPTY', description: undefined }
            ],
            hasMore: false
        });

        expect(readTable).toHaveBeenNthCalledWith(3, 'SEOSUBCODF', [
            { fieldName: 'CLSNAME' },
            { fieldName: 'SCONAME' },
            { fieldName: 'PARVALUE' }
        ], "CMPNAME EQ 'EXECUTE' AND PARDECLTYP EQ '0' AND PAROPTIONL EQ '' AND VERSION EQ '1' AND ( CLSNAME EQ 'ZCL_PA' OR CLSNAME EQ 'ZCL_EMPTY' )");
    });

    test('exceptions are left out of the parameters value help', async () => {
        const readTable = jest.fn()
            .mockResolvedValueOnce([{ sconame: '/ATRM/CX_EXCEPTION' }])
            .mockResolvedValueOnce([{ sconame: 'URL' }])
            .mockResolvedValueOnce([{ sconame: 'URL', descript: 'Path' }]);

        await expect(connector(readTable).getPostActivityParameters('/ATRM/CL_PA', { offset: 0, limit: 10 })).resolves.toEqual({
            rows: [{ name: 'URL', description: 'Path' }],
            hasMore: false
        });

        expect(readTable).toHaveBeenNthCalledWith(1, 'SEOSUBCO', [{ fieldName: 'SCONAME' }],
            "CLSNAME EQ '/ATRM/CL_PA' AND CMPNAME EQ 'EXECUTE' AND SCOTYPE EQ '1'");
        expect(readTable).toHaveBeenNthCalledWith(2, 'SEOSUBCODF', [{ fieldName: 'SCONAME' }],
            "CLSNAME EQ '/ATRM/CL_PA' AND CMPNAME EQ 'EXECUTE' AND PARDECLTYP EQ '0' AND VERSION EQ '1' AND SCONAME NE '/ATRM/CX_EXCEPTION'",
            { offset: 0, limit: 11 });
    });
});
