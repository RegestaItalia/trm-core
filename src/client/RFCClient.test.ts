jest.mock('trm-commons', () => ({
    Logger: {
        loading: jest.fn(),
        success: jest.fn(),
        log: jest.fn(),
        warning: jest.fn(),
        error: jest.fn()
    },
    findNodePackage: jest.fn(),
    getGlobalNodeModulesPaths: jest.fn(() => [])
}));

import { Logger } from 'trm-commons';
import { RFCClient } from './RFCClient';
import { RFCClientError } from './RFCClientError';
import { parseMessageLog } from './messageLog';

function abapError(key: string) {
    return {
        key,
        abapMsgClass: '/ATRM/MSG',
        abapMsgNumber: '001',
        abapMsgV1: 'V1'
    };
}

function createClient(call: jest.Mock): RFCClient {
    const client = new RFCClient({}, 'EN');
    (client as any)._rfcClient = { call };
    return client;
}

function mockCalls(handlers: Record<string, () => any>): jest.Mock {
    return jest.fn(async (fm: string) => {
        const handler = handlers[fm];
        if (!handler) {
            throw new Error(`Unexpected call ${fm}`);
        }
        return handler();
    });
}

const t100 = () => ({
    DATA: [{ WA: 'E|/ATRM/MSG|001|Forward failed &1' }],
    FIELDS: [{ FIELDNAME: 'SPRSL' }, { FIELDNAME: 'ARBGB' }, { FIELDNAME: 'MSGNR' }, { FIELDNAME: 'TEXT' }]
});

describe('RFCClient connection errors', () => {
    it('preserves the message from a plain node-rfc error object', async () => {
        const client = new RFCClient({}, 'EN');
        (client as any)._rfcClient = {
            open: jest.fn().mockRejectedValue({
                key: 'RFC_COMMUNICATION_FAILURE',
                message: 'partner not reached'
            })
        };

        const error = await client.open().catch(e => e);

        expect(error).toBeInstanceOf(RFCClientError);
        expect(error.message).toBe('partner not reached');
        expect(error.message).not.toBe('[object Object]');
    });
});

describe('RFCClient open timeout', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('fails fast when the system does not answer, and closes a connection that opens late', async () => {
        jest.useFakeTimers();
        let resolveOpen: () => void;
        const stalled = {
            open: jest.fn(() => new Promise<void>(res => { resolveOpen = res; })),
            close: jest.fn().mockResolvedValue(undefined)
        };
        const client = new RFCClient({}, 'EN');
        (client as any)._rfcClient = stalled;

        const opening = client.open().catch(e => e);
        await jest.advanceTimersByTimeAsync(5000);
        const error = await opening;

        expect(error).toBeInstanceOf(RFCClientError);
        expect(error.message).toBe('Timed out after 5 seconds: system not reachable.');
        expect((client as any)._rfcClient).toBeUndefined();
        expect(stalled.close).not.toHaveBeenCalled();

        resolveOpen();
        await jest.runAllTimersAsync();
        expect(stalled.close).toHaveBeenCalledTimes(1);
    });

    it('keeps the client when it opens in time', async () => {
        jest.useFakeTimers();
        const rfc = { open: jest.fn().mockResolvedValue(undefined), close: jest.fn() };
        const client = new RFCClient({}, 'EN');
        (client as any)._rfcClient = rfc;

        await client.open();
        await jest.runAllTimersAsync();

        expect((client as any)._rfcClient).toBe(rfc);
        expect(rfc.close).not.toHaveBeenCalled();
    });
});

describe('RFCClient invalidateMetadata', () => {
    it('calls invalidateMetadata on the RFC client when the library offers it (open-rfc)', () => {
        const invalidateMetadata = jest.fn();
        const client = new RFCClient({}, 'EN');
        (client as any)._rfcClient = { invalidateMetadata };

        client.invalidateMetadata();

        expect(invalidateMetadata).toHaveBeenCalledTimes(1);
    });

    it('does nothing when the library has no invalidateMetadata (node-rfc)', () => {
        const client = new RFCClient({}, 'EN');
        (client as any)._rfcClient = { call: jest.fn() };

        expect(() => client.invalidateMetadata()).not.toThrow();
    });

    it('does nothing before the RFC client exists', () => {
        const client = new RFCClient({}, 'EN');

        expect(() => client.invalidateMetadata()).not.toThrow();
        expect((client as any)._rfcClient).toBeUndefined();
    });

    it('swallows an error thrown by the library', () => {
        const client = new RFCClient({}, 'EN');
        (client as any)._rfcClient = { invalidateMetadata: jest.fn(() => { throw new Error('boom'); }) };

        expect(() => client.invalidateMetadata()).not.toThrow();
    });
});

describe('RFCClient exception log', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('reads the exception log after a trm-server exception and prints it', async () => {
        const call = mockCalls({
            '/ATRM/FORWARD_TR': () => { throw abapError('GENERIC'); },
            'RFC_READ_TABLE': t100,
            '/ATRM/GET_EXCEPTION_LOG': () => ({ LOG: [{ TDFORMAT: '', TDLINE: 'tp line 1  ' }, { TDFORMAT: '', TDLINE: 'tp line 2' }] })
        });
        const client = createClient(call);

        const error = await client.forwardTransport('A4HK900001', 'QAS', 'DEV').catch(e => e);

        expect(error).toBeInstanceOf(RFCClientError);
        expect(error.message).toBe('Forward failed V1');
        expect(error.messageLog).toEqual(['tp line 1', 'tp line 2']);
        expect(call.mock.calls.map(c => c[0])).toEqual(['/ATRM/FORWARD_TR', 'RFC_READ_TABLE', '/ATRM/GET_EXCEPTION_LOG']);
        expect(Logger.log).toHaveBeenCalledWith('Exception log:\ntp line 1\ntp line 2', true);
    });

    it('keeps the original error when the exception log function is missing', async () => {
        const call = mockCalls({
            '/ATRM/FORWARD_TR': () => { throw abapError('GENERIC'); },
            'RFC_READ_TABLE': t100,
            '/ATRM/GET_EXCEPTION_LOG': () => { throw { key: 'FU_NOT_FOUND', message: 'Function not found' }; }
        });
        const client = createClient(call);

        const error = await client.forwardTransport('A4HK900001', 'QAS', 'DEV').catch(e => e);

        expect(error).toBeInstanceOf(RFCClientError);
        expect(error.exceptionType).toBe('GENERIC');
        expect(error.message).toBe('Forward failed V1');
        expect(error.messageLog).toBeUndefined();
    });

    it('leaves the log undefined when the exception has none', async () => {
        const call = mockCalls({
            '/ATRM/FORWARD_TR': () => { throw abapError('GENERIC'); },
            'RFC_READ_TABLE': t100,
            '/ATRM/GET_EXCEPTION_LOG': () => ({ LOG: [] })
        });
        const client = createClient(call);

        const error = await client.forwardTransport('A4HK900001', 'QAS', 'DEV').catch(e => e);

        expect(error.messageLog).toBeUndefined();
        expect(Logger.log).not.toHaveBeenCalledWith(expect.stringContaining('Exception log'), true);
    });

    it('does not read the exception log for unauthorized calls', async () => {
        const call = mockCalls({
            '/ATRM/FORWARD_TR': () => { throw abapError('TRM_RFC_UNAUTHORIZED'); },
            'RFC_READ_TABLE': t100
        });
        const client = createClient(call);

        const error = await client.forwardTransport('A4HK900001', 'QAS', 'DEV').catch(e => e);

        expect(error.exceptionType).toBe('TRM_RFC_UNAUTHORIZED');
        expect(call.mock.calls.map(c => c[0])).not.toContain('/ATRM/GET_EXCEPTION_LOG');
    });

    it('does not read the exception log for non trm-server functions', async () => {
        const call = mockCalls({
            'STFC_CONNECTION': () => { throw abapError('SYSTEM_FAILURE'); },
            'RFC_READ_TABLE': t100
        });
        const client = createClient(call);

        await expect(client.checkConnection()).rejects.toBeInstanceOf(RFCClientError);
        expect(call.mock.calls.map(c => c[0])).not.toContain('/ATRM/GET_EXCEPTION_LOG');
    });
});

describe('parseMessageLog', () => {
    it('accepts REST string lines and RFC TLINE rows', () => {
        expect(parseMessageLog(['a ', 'b'])).toEqual(['a', 'b']);
        expect(parseMessageLog([{ tdline: 'a' }])).toEqual(['a']);
    });

    it('returns undefined for missing or blank logs', () => {
        expect(parseMessageLog(undefined)).toBeUndefined();
        expect(parseMessageLog([])).toBeUndefined();
        expect(parseMessageLog(['  ', ''])).toBeUndefined();
    });
});

describe('RFCClient deleteTmsTransport', () => {
    it('normalizes the transport and the target system like forwardTransport', async () => {
        const call = mockCalls({ '/ATRM/DEL_TRANSPORT_TMS': () => ({}) });
        const client = createClient(call);

        await client.deleteTmsTransport(' devk9dele ', 'qas ');

        expect(call).toHaveBeenCalledWith('/ATRM/DEL_TRANSPORT_TMS', { TRKORR: 'DEVK9DELE', SYSTEM: 'QAS' }, undefined);
    });
});

describe('RFCClient resetTableBuffer', () => {
    it('calls /ATRM/RESET_TABLE_BUFFER with the normalized table name', async () => {
        const call = mockCalls({ '/ATRM/RESET_TABLE_BUFFER': () => ({}) });
        const client = createClient(call);

        await client.resetTableBuffer(' tadir ');

        expect(call).toHaveBeenCalledWith('/ATRM/RESET_TABLE_BUFFER', { TABNAME: 'TADIR' }, undefined);
    });
});

describe('RFCClient updateTrmPackageData', () => {
    it('does not change the row it is given: the caller reads it again after the call', async () => {
        const call = mockCalls({ '/ATRM/UPDATE_TRM_PACKAGE_DATA': () => ({}) });
        const client = createClient(call);
        const row = {
            package_name: 'trm-server', package_registry: 'public', manifest: Buffer.from('<m/>'),
            trkorr: 'TRMK900000', integrity: 'sha', devclass: '$TRM'
        };

        await client.updateTrmPackageData(row);

        expect(call).toHaveBeenCalledWith('/ATRM/UPDATE_TRM_PACKAGE_DATA', {
            DATA: { PACKAGE_NAME: 'trm-server', PACKAGE_REGISTRY: 'public', MANIFEST: row.manifest, TRKORR: 'TRMK900000', INTEGRITY: 'sha', DEVCLASS: '$TRM' }
        }, undefined);
        expect(Object.keys(row)).toEqual(['package_name', 'package_registry', 'manifest', 'trkorr', 'integrity', 'devclass']);
    });
});

describe('RFCClient getDest', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('reads the system ID from trm-server', async () => {
        const call = mockCalls({
            '/ATRM/GET_DEST': () => ({ DEST: 'A4H' })
        });

        await expect(createClient(call).getDest()).resolves.toBe('A4H');
        expect(call).toHaveBeenCalledTimes(1);
    });

    it.each(['FU_NOT_FOUND', 'TRM_RFC_UNAUTHORIZED'])('falls back to RFC_SYSTEM_INFO on %s', async (key) => {
        const call = mockCalls({
            '/ATRM/GET_DEST': () => { throw { key }; },
            'RFC_SYSTEM_INFO': () => ({ RFCSI_EXPORT: { RFCSYSID: 'A4H' } })
        });

        await expect(createClient(call).getDest()).resolves.toBe('A4H');
        expect(call.mock.calls.map(c => c[0])).toEqual(['/ATRM/GET_DEST', 'RFC_SYSTEM_INFO']);
    });

    it('does not fall back on other errors', async () => {
        const call = mockCalls({
            '/ATRM/GET_DEST': () => { throw { key: 'GENERIC' }; }
        });

        await expect(createClient(call).getDest()).rejects.toBeInstanceOf(RFCClientError);
        expect(call.mock.calls.map(c => c[0])).toEqual(['/ATRM/GET_DEST']);
    });

    it('reads the system ID, database and kernel from RFC_SYSTEM_INFO', async () => {
        const call = mockCalls({
            'RFC_SYSTEM_INFO': () => ({ RFCSI_EXPORT: { RFCSYSID: 'A4H', RFCDBSYS: 'HDB', RFCKERNRL: '793' } })
        });

        await expect(createClient(call).getSystemRuntimeInfo()).resolves.toEqual({ dest: 'A4H', dbSystem: 'HDB', kernelRelease: '793' });
    });
});

describe('RFCClient getTransportEntries', () => {
    const payload = (values: string) => Buffer.from(`<?xml version="1.0" encoding="utf-8"?><asx:abap version="1.0" xmlns:asx="http://www.sap.com/abapxml"><asx:values><ENTRIES>${values}</ENTRIES></asx:values></asx:abap>`);

    test('reads rows named after their DDIC row type', async () => {
        const call = mockCalls({
            '/ATRM/GET_TRANSPORT_ENTRIES': () => ({
                ENTRIES: payload(
                    '<E071><E071><TRKORR>A4HK900131</TRKORR><PGMID>*</PGMID><OBJECT>ZTRM</OBJECT><OBJ_NAME>name=@test/ztest</OBJ_NAME><OBJFUNC/></E071>' +
                    '<E071><TRKORR>A4HK900131</TRKORR><PGMID>R3TR</PGMID><OBJECT>CLAS</OBJECT><OBJ_NAME>ZCL_TEST</OBJ_NAME><OBJFUNC/></E071></E071>' +
                    '<TADIR><TADIR><PGMID>R3TR</PGMID><OBJECT>CLAS</OBJECT><OBJ_NAME>ZCL_TEST</OBJ_NAME><DEVCLASS>ZTEST</DEVCLASS><CREATED_ON>2026-10-10</CREATED_ON></TADIR></TADIR>' +
                    '<TDEVC/><TDEVCT/>'
                )
            })
        });

        const entries = await createClient(call).getTransportEntries('A4HK900131');

        expect(entries.e071).toEqual([
            { trkorr: 'A4HK900131', pgmid: '*', object: 'ZTRM', objName: 'name=@test/ztest', objfunc: '' },
            { trkorr: 'A4HK900131', pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_TEST', objfunc: '' }
        ]);
        expect(entries.tadir).toEqual([{ pgmid: 'R3TR', object: 'CLAS', objName: 'ZCL_TEST', devclass: 'ZTEST', createdOn: '2026-10-10' }]);
        expect(entries.tdevc).toEqual([]);
        expect(entries.tdevct).toEqual([]);
    });

    test('reads rows named item', async () => {
        const call = mockCalls({
            '/ATRM/GET_TRANSPORT_ENTRIES': () => ({
                ENTRIES: payload('<E071><item><PGMID>R3TR</PGMID><OBJECT>DEVC</OBJECT><OBJ_NAME>ZTEST</OBJ_NAME></item></E071><TADIR/><TDEVC><item><DEVCLASS>ZTEST</DEVCLASS></item></TDEVC><TDEVCT/>')
            })
        });

        const entries = await createClient(call).getTransportEntries('A4HK900131');

        expect(entries.e071).toEqual([{ pgmid: 'R3TR', object: 'DEVC', objName: 'ZTEST' }]);
        expect(entries.tdevc).toEqual([{ devclass: 'ZTEST' }]);
    });
});

describe('RFCClient importTransport', () => {
    test('TEST is only sent for a test import: releases before trm-server 7 have no such parameter', async () => {
        const call = jest.fn(async (_fm: string, _args: any) => ({}));
        const client = createClient(call);

        await client.importTransport('devk900001', 'dev', false);
        await client.importTransport('devk900001', 'dev', true);

        expect(call.mock.calls[0][1]).toEqual({ SYSTEM: 'DEV', TRKORR: 'DEVK900001' });
        expect(call.mock.calls[1][1]).toEqual({ SYSTEM: 'DEV', TRKORR: 'DEVK900001', TEST: 'X' });
    });

    const importResultXml = (stdoutLine: string, alertText: string = '') => '<?xml version="1.0" encoding="utf-8"?>' +
        '<asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0"><asx:values><IMPORT>' +
        '<REQUEST><TRKORR>DEVK900001</TRKORR></REQUEST><TP_RET_CODE>0004</TP_RET_CODE>' +
        `<TP_STDOUT><TPSTDOUT><LINE>${stdoutLine}</LINE></TPSTDOUT></TP_STDOUT>` +
        `<ALERT><ID>A1</ID><TEXT>${alertText}</TEXT></ALERT>` +
        '</IMPORT></asx:values></asx:abap>';

    test('test import result with control character references (tp output) is parsed', async () => {
        const call = jest.fn(async () => ({
            testResult: Buffer.from(importResultXml('tp&#0; finished&#x1B;&#x0009;ok&#10;&#xFFFE;&#65;&amp;&lt;'))
        }));
        const client = createClient(call);

        const result = await client.importTransport('devk900001', 'dev', true);

        expect(result).toMatchObject({
            request: { trkorr: 'DEVK900001' },
            tpRetCode: '0004',
            tpStdout: [{ line: 'tp finished\tok\nA&<' }],
            alert: { id: 'A1' }
        });
    });

    test('an unparsable test import result reports the text near the error', async () => {
        const call = jest.fn(async () => ({
            testResult: importResultXml('tp output', 'bad &unknown; entity')
        }));
        const client = createClient(call);

        const error = await client.importTransport('devk900001', 'dev', true).catch(e => e);

        expect(error).toBeInstanceOf(RFCClientError);
        expect(error.message).toContain("Can't parse import result");
        expect(error.message).toContain('Near: ');
        expect(error.message).toContain('bad &unknown;');
    });
});

describe('RFCClient getHttpBaseUrl', () => {
    it('passes the service path and returns the base URL', async () => {
        const call = mockCalls({ '/ATRM/GET_HTTP_BASE_URL': () => ({ BASE_URL: 'https://vhcala4hci:44300/ztrmserver' }) });
        const client = createClient(call);

        await expect(client.getHttpBaseUrl('/ztrmserver')).resolves.toEqual('https://vhcala4hci:44300/ztrmserver');

        expect(call).toHaveBeenCalledWith('/ATRM/GET_HTTP_BASE_URL', { SERVICE: '/ztrmserver' }, undefined);
    });

    it('omits the service when not given', async () => {
        const call = mockCalls({ '/ATRM/GET_HTTP_BASE_URL': () => ({ BASE_URL: 'https://vhcala4hci:44300' }) });
        const client = createClient(call);

        await expect(client.getHttpBaseUrl()).resolves.toEqual('https://vhcala4hci:44300');

        expect(call).toHaveBeenCalledWith('/ATRM/GET_HTTP_BASE_URL', {}, undefined);
    });
});

describe('RFCClient getTransportLayers', () => {
    it('normalizes the target and the returned layers', async () => {
        const call = mockCalls({ '/ATRM/GET_TRANSPORT_LAYERS': () => ({ LAYERS: ['SAP ', 'ZQAS'] }) });
        const client = createClient(call);

        await expect(client.getTransportLayers(' qas ')).resolves.toEqual(['SAP', 'ZQAS']);

        expect(call).toHaveBeenCalledWith('/ATRM/GET_TRANSPORT_LAYERS', { TARGET: 'QAS' }, undefined);
    });
});

describe('RFCClient getClient', () => {
    it('returns the client the backend works in, with its transport setting', async () => {
        const call = mockCalls({ '/ATRM/GET_CLIENT': () => ({ CLIENT: '001', CCCORACTIV: '3' }) });
        const client = createClient(call);

        await expect(client.getClient()).resolves.toEqual({ mandt: '001', cccoractiv: '3' });

        expect(call).toHaveBeenCalledWith('/ATRM/GET_CLIENT', {}, undefined);
    });

    it('returns an empty setting for automatic recording', async () => {
        const client = createClient(mockCalls({ '/ATRM/GET_CLIENT': () => ({ CLIENT: '100', CCCORACTIV: '' }) }));

        await expect(client.getClient()).resolves.toEqual({ mandt: '100', cccoractiv: '' });
    });
});

describe('RFCClient action log', () => {
    it('calls the action log function modules with the REST field names', async () => {
        const client = new RFCClient({}, 'EN');
        const call = jest.spyOn(client as any, '_call').mockResolvedValue({});

        await client.logActionStart({ actionId: 'A'.repeat(32), sessionId: 'session', actionName: 'publish' });
        await client.logTransportEvents('A'.repeat(32), [{ trkorr: 'TRMK900001', event: 'RELEASE', role: 'DEVC' }]);
        await client.logActionEnd('A'.repeat(32), 'S');

        expect(call.mock.calls).toEqual([
            ['/ATRM/LOG_ACTION_START', { action_id: 'A'.repeat(32), session_id: 'session', parent_action_id: undefined, action_name: 'publish', package_name: undefined, package_registry: undefined, version: undefined }],
            ['/ATRM/LOG_TR_EVENTS', { action_id: 'A'.repeat(32), events: [{ trkorr: 'TRMK900001', role: 'DEVC', event: 'RELEASE', target: '', retcode: '' }] }],
            ['/ATRM/LOG_ACTION_END', { action_id: 'A'.repeat(32), status: 'S', version: undefined }]
        ]);
    });

    it('sends the full output of an action to /ATRM/LOG_ACTION_OUTPUT', async () => {
        const client = new RFCClient({}, 'EN');
        const call = jest.spyOn(client as any, '_call').mockResolvedValue({});

        await client.logActionOutput('A'.repeat(32), [{ lineType: 'WARN', loggedAt: '20261210105605.1230000', debug: true, cont: false, text: 'careful' }]);

        expect(call.mock.calls).toEqual([
            ['/ATRM/LOG_ACTION_OUTPUT', { action_id: 'A'.repeat(32), lines: [{ line_type: 'WARN', logged_at: '20261210105605.1230000', debug: 'X', cont: '', text: 'careful' }] }]
        ]);
    });
});
