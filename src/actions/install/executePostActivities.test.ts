jest.mock('../../manifest', () => ({
    PostActivity: class MockPostActivity {
        static execute = jest.fn();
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
});
