jest.mock('../../manifest', () => ({
    LANDSCAPE_TRANSPORT_PLACEHOLDER: '&LANDSCAPE_TRANSPORT&',
    PostActivity: class MockPostActivity {
        static execute = jest.fn();
        static getParameters = jest.fn();
        static getMissingMandatoryParameters(...args: any[]) {
            return jest.requireActual('../../manifest/PostActivity').PostActivity.getMissingMandatoryParameters(...args);
        }
        constructor(public data: any) {}
        execute() { return MockPostActivity.execute(this.data); }
    }
}));

import execute from '@simonegaffurini/sammarksworkflow';
import { Logger } from 'trm-commons';
import { PostActivity } from '../../manifest';
import { executePostActivities } from './executePostActivities';
import { ClientError } from '../../client';
import { SystemConnector } from '../../systemConnector';

function context() {
    return {
        rawInput: { installData: { skipPostActivities: false } },
        runtime: {
            package: { data: { manifest: { postActivities: [
                { name: 'ZCL_FIRST', parameters: [] },
                { name: 'ZCL_SECOND', parameters: [] }
            ] } } }
        },
        output: { transport: { trkorr: 'DEVK900001' } }
    } as any;
}

describe('executePostActivities failures', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        jest.spyOn(Logger, 'setPrefix').mockImplementation(() => undefined as never);
        jest.spyOn(Logger, 'removePrefix').mockImplementation(() => undefined as never);
        jest.spyOn(Logger, 'error').mockImplementation(() => undefined as never);
        jest.spyOn(Logger, 'warning').mockImplementation(() => undefined as never);
        (PostActivity as any).getParameters.mockResolvedValue([]);
    });

    test('a failed activity is reported without failing the install or rolling back', async () => {
        const ctx = context();
        const rollback = jest.fn().mockResolvedValue(undefined);
        (PostActivity as any).execute
            .mockRejectedValueOnce(new Error('activity failed'))
            .mockResolvedValueOnce(undefined);
        const edited = { name: 'sap-edit', run: async () => undefined, revert: rollback };

        await expect(execute('test', [edited, executePostActivities], ctx)).resolves.toBeDefined();

        expect(rollback).not.toHaveBeenCalled();
        // the next activity still runs
        expect((PostActivity as any).execute).toHaveBeenCalledTimes(2);
        expect(Logger.error).toHaveBeenCalledWith('Post activity ZCL_FIRST failed: activity failed', { important: true });
        expect(ctx.runtime.failedPostActivities).toEqual(['Post activity ZCL_FIRST failed: activity failed']);
        expect(Logger.removePrefix).toHaveBeenCalledTimes(2);
    });

    test('an SAP error without a message (e.g. a dump closing the connection) points to ST22', async () => {
        const ctx = context();
        jest.spyOn(SystemConnector, 'getDest').mockReturnValue('RSX');
        (PostActivity as any).execute
            .mockRejectedValueOnce(new ClientError('RFC_CLOSED', { no: undefined, class: undefined } as any, 'connection closed without message (CM_NO_DATA_RECEIVED)'))
            .mockRejectedValueOnce(new ClientError('ZERR', { no: '001', class: 'ZCLASS' } as any, 'activity rejected'));

        await executePostActivities.run(ctx);

        expect(ctx.runtime.failedPostActivities).toEqual([
            'Post activity ZCL_FIRST failed: connection closed without message (CM_NO_DATA_RECEIVED) (check ST22 on RSX for dumps)',
            'Post activity ZCL_SECOND failed: activity rejected'
        ]);
    });

    test('resolves the landscape transport on a copy without changing the release manifest', async () => {
        const ctx = context();
        ctx.runtime.package.data.manifest.postActivities = [{
            name: 'ZCL_ACTIVITY',
            parameters: [
                { name: 'TRKORR', value: '&LANDSCAPE_TRANSPORT&' },
                { name: 'MODE', value: 'CHECK' }
            ]
        }];
        (PostActivity as any).execute.mockResolvedValue(undefined);

        await executePostActivities.run(ctx);

        expect((PostActivity as any).execute).toHaveBeenCalledWith({
            name: 'ZCL_ACTIVITY',
            parameters: [
                { name: 'TRKORR', value: 'DEVK900001' },
                { name: 'MODE', value: 'CHECK' }
            ]
        });
        expect(ctx.runtime.package.data.manifest.postActivities).toEqual([{
            name: 'ZCL_ACTIVITY',
            parameters: [
                { name: 'TRKORR', value: '&LANDSCAPE_TRANSPORT&' },
                { name: 'MODE', value: 'CHECK' }
            ]
        }]);
    });

    test('an activity with a mandatory parameter not filled is skipped as failed, the next still runs', async () => {
        const ctx = context();
        ctx.runtime.package.data.manifest.postActivities = [
            { name: 'ZCL_FIRST', parameters: [{ name: 'IV_REQUIRED', value: ' ' }, { name: 'IV_OPTIONAL', value: 'X' }] },
            { name: 'ZCL_SECOND' }
        ];
        (PostActivity as any).getParameters.mockImplementation(async (name: string) => name === 'ZCL_FIRST'
            ? [{ name: 'IV_REQUIRED', optional: false }, { name: 'IV_OTHER', optional: false }, { name: 'IV_OPTIONAL', optional: true }]
            : []);
        (PostActivity as any).execute.mockResolvedValue(undefined);

        await executePostActivities.run(ctx);

        expect((PostActivity as any).execute).toHaveBeenCalledTimes(1);
        expect((PostActivity as any).execute).toHaveBeenCalledWith({ name: 'ZCL_SECOND' });
        expect(ctx.runtime.failedPostActivities).toEqual(['Post activity ZCL_FIRST failed: skipped, mandatory parameters IV_REQUIRED, IV_OTHER not filled']);
        expect(Logger.removePrefix).toHaveBeenCalledTimes(2);
    });

    test('without a landscape transport an activity whose mandatory parameter is the landscape transport is skipped', async () => {
        const ctx = context();
        ctx.output = {};
        ctx.runtime.package.data.manifest.postActivities = [
            { name: 'ZCL_FIRST', parameters: [{ name: 'IV_TRKORR', value: '&LANDSCAPE_TRANSPORT&' }] },
            { name: 'ZCL_SECOND' }
        ];
        (PostActivity as any).getParameters.mockImplementation(async (name: string) => name === 'ZCL_FIRST'
            ? [{ name: 'IV_TRKORR', optional: false }]
            : []);
        (PostActivity as any).execute.mockResolvedValue(undefined);

        await executePostActivities.run(ctx);

        expect((PostActivity as any).execute).toHaveBeenCalledTimes(1);
        expect((PostActivity as any).execute).toHaveBeenCalledWith({ name: 'ZCL_SECOND' });
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('Skipping post activity ZCL_FIRST'), { important: true });
        expect(ctx.runtime.failedPostActivities).toBeUndefined();
        expect(Logger.removePrefix).toHaveBeenCalledTimes(2);
    });

    test('without a landscape transport an optional landscape transport parameter is left out and the activity runs', async () => {
        const ctx = context();
        ctx.output = { transport: undefined };
        ctx.runtime.package.data.manifest.postActivities = [{
            name: 'ZCL_ACTIVITY',
            parameters: [
                { name: 'IV_TRKORR', value: '&LANDSCAPE_TRANSPORT&' },
                { name: 'IV_MODE', value: 'CHECK' }
            ]
        }];
        (PostActivity as any).getParameters.mockResolvedValue([{ name: 'IV_TRKORR', optional: true }, { name: 'IV_MODE', optional: false }]);
        (PostActivity as any).execute.mockResolvedValue(undefined);

        await executePostActivities.run(ctx);

        expect((PostActivity as any).execute).toHaveBeenCalledWith({
            name: 'ZCL_ACTIVITY',
            parameters: [{ name: 'IV_MODE', value: 'CHECK' }]
        });
        expect(ctx.runtime.failedPostActivities).toBeUndefined();
    });

    test('a failed parameter lookup is reported and the next activity still runs', async () => {
        const ctx = context();
        (PostActivity as any).getParameters
            .mockRejectedValueOnce(new Error('read failed'))
            .mockResolvedValueOnce([]);
        (PostActivity as any).execute.mockResolvedValue(undefined);

        await executePostActivities.run(ctx);

        expect((PostActivity as any).execute).toHaveBeenCalledTimes(1);
        expect(ctx.runtime.failedPostActivities).toEqual(['Post activity ZCL_FIRST failed: read failed']);
    });
});
