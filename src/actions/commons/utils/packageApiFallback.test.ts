import { Logger } from 'trm-commons';
import { ClientError, RFCClientError } from '../../../client';
import { addManualStep, isPackageApiUnsupported, isRfcCommunicationFailure, isStagingPackageUnavailable } from './packageApiFallback';

/** What RFCClient throws when the call gets no answer: the RFC library error, no ABAP message. */
const rfcTimeout = (resource = '/ATRM/CREATE_PACKAGE') => new RFCClientError(undefined, { no: 'undefined', class: undefined, v1: undefined, v2: undefined, v3: undefined, v4: undefined },
    Object.assign(new Error('NI receive timed out after 30000 ms'), { name: 'RfcLibError', group: 1, code: 1, codeString: 'RFC_COMMUNICATION_FAILURE' }), 'NI receive timed out after 30000 ms', resource);

/** What RFCClient throws for an ABAP exception raised without a message. */
const rfcWithoutMessage = () => new RFCClientError('GENERIC', { no: '000', class: '', v1: '', v2: '', v3: '', v4: '' },
    Object.assign(new Error('Type:E Number:000'), { name: 'ABAPError', abapMsgClass: '', abapMsgNumber: '000' }), 'Type:E Number:000', '/ATRM/CREATE_PACKAGE');

beforeEach(() => {
    jest.spyOn(Logger, 'log').mockImplementation(() => undefined as never);
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe('isPackageApiUnsupported', () => {
    test.each([
        ['a parameter the release does not have', 'DYN_CALL_PARAM_NOT_FOUND', { class: 'ZTRM', no: '001' }, '/ATRM/CREATE_PACKAGE'],
        ['a dialog sent in background', 'DYNPRO_SEND_IN_BACKGROUND', { class: '00', no: '341' }, '/ATRM/TDEVC_INTERFACE'],
        ['an exception without a message (RFC)', 'TRM_RFC_EXCEPTION', { class: '', no: '000' }, '/ATRM/CREATE_PACKAGE'],
        ['an exception without a message (REST)', 'Request failed with status code 500', { class: undefined, no: undefined }, '/create_package'],
        ['a missing parameter trm-server does not catch (RFC runtime error)', 'DYN_CALL_METH_PARAM_NOT_FOUND', { class: '', no: '000' }, '/ATRM/CREATE_PACKAGE'],
        // seen on A4H: the uncaught CX_SY_DYN_CALL_PARAM_NOT_FOUND of SAVE, with a leftover SS 133 message
        ['an exception trm-server does not catch (REST)', 'METHOD_CALL_EXCEPTION', { class: 'SS', no: '133' }, '/create_package']
    ])('%s', (_label, exceptionType, sapMessage, resource) => {
        expect(isPackageApiUnsupported(new ClientError(exceptionType, sapMessage as any, 'failed', resource))).toBe(true);
    });

    test('a dump in the HTTP handler of a REST package API call', () => {
        const error = Object.assign(new Error('Request failed with status code 500'), {
            config: { url: '/tdevc_interface' },
            response: { data: '<html>Runtime error DYNPRO_SEND_IN_BACKGROUND</html>' }
        });

        expect(isPackageApiUnsupported(error)).toBe(true);
    });

    test.each([
        ['an error with a message', new ClientError('TRM_RFC_EXCEPTION', { class: 'PAK', no: '012' }, 'No authorization', '/ATRM/CREATE_PACKAGE')],
        ['an unauthorized call', new ClientError('TRM_RFC_UNAUTHORIZED', { class: '', no: '000' }, 'Unauthorized', '/ATRM/CREATE_PACKAGE')],
        ['a connection error', new ClientError('ZNO_CONN', null, 'Connection lost', '/ATRM/CREATE_PACKAGE')],
        ['another API without a message', new ClientError('TRM_RFC_EXCEPTION', { class: '', no: '000' }, 'failed', '/ATRM/TADIR_INTERFACE')],
        ['an exception another REST API does not catch', new ClientError('METHOD_CALL_EXCEPTION', { class: 'SS', no: '133' }, 'failed', '/tadir_interface')],
        ['a plain error', new Error('DYN_CALL_PARAM_NOT_FOUND')],
        // the call may still be running on the system (e.g. stopped in the debugger)
        ['an RFC receive timeout', rfcTimeout()]
    ])('%s is a real error', (_label, error) => {
        expect(isPackageApiUnsupported(error)).toBe(false);
    });

    test('an ABAP exception without a message over RFC is unsupported', () => {
        expect(isPackageApiUnsupported(rfcWithoutMessage())).toBe(true);
    });
});

describe('isRfcCommunicationFailure', () => {
    test('an RFC call without an answer', () => {
        expect(isRfcCommunicationFailure(rfcTimeout())).toBe(true);
    });

    test.each([
        ['an ABAP exception', rfcWithoutMessage()],
        ['a client error without the RFC error', new ClientError('TRM_RFC_EXCEPTION', { class: '', no: '000' }, 'failed', '/ATRM/CREATE_PACKAGE')],
        ['a plain error', new Error('NI receive timed out after 30000 ms')]
    ])('%s is not', (_label, error) => {
        expect(isRfcCommunicationFailure(error)).toBe(false);
    });
});

describe('isStagingPackageUnavailable', () => {
    test.each([
        ['the package API is unsupported', new ClientError('TRM_RFC_EXCEPTION', { class: '', no: '000' }, 'failed', '/ATRM/CREATE_PACKAGE')],
        // SAP_BASIS 702: IF_PACKAGE~SAVE has no I_SUPPRESS_CORR_INSERT and can't determine a task without a dialog
        ['no task to record the package (RFC)', new ClientError('TRM_RFC_EXCEPTION', { class: 'TK', no: '599' }, 'No task for editing objects can be determined', '/ATRM/CREATE_PACKAGE')],
        ['no task to record the package (REST)', new ClientError('TRM_REST_EXCEPTION', { class: 'TK', no: '599' }, 'No task for editing objects can be determined', '/create_package')]
    ])('%s', (_label, error) => {
        expect(isStagingPackageUnavailable(error)).toBe(true);
    });

    test.each([
        ['TK 599 from another API', new ClientError('TRM_RFC_EXCEPTION', { class: 'TK', no: '599' }, 'failed', '/ATRM/TADIR_INTERFACE')],
        ['another message creating the package', new ClientError('TRM_RFC_EXCEPTION', { class: 'PAK', no: '012' }, 'No authorization', '/ATRM/CREATE_PACKAGE')],
        ['a plain error', new Error('No task for editing objects can be determined')],
        ['an RFC receive timeout creating the package', rfcTimeout()]
    ])('%s is a real error', (_label, error) => {
        expect(isStagingPackageUnavailable(error)).toBe(false);
    });

    test('TK 599 is not a package API failure elsewhere', () => {
        expect(isPackageApiUnsupported(new ClientError('TRM_RFC_EXCEPTION', { class: 'TK', no: '599' }, 'failed', '/ATRM/CREATE_PACKAGE'))).toBe(false);
    });
});

describe('addManualStep', () => {
    test('records each step once', () => {
        const context: any = { runtime: {} };

        addManualStep(context, 'Create package ZPKG in SE21.');
        addManualStep(context, 'Create package ZPKG in SE21.');

        expect(context.runtime.manualSteps).toEqual(['Create package ZPKG in SE21.']);
    });
});
