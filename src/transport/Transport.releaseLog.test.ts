jest.mock('../systemConnector', () => ({
    SystemConnector: {
        getDest: jest.fn(() => 'TST'),
        getDirTrans: jest.fn(async () => '/usr/sap/trans'),
        getFileSystem: jest.fn(async () => ({ filesys: 'UNIX' })),
        getBinaryFile: jest.fn(),
        releaseTrkorr: jest.fn(),
        refreshTransportTmsTxt: jest.fn()
    }
}));

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger } from 'trm-commons';
import { SystemConnector } from '../systemConnector';
import { Transport } from './Transport';
import { TransportExportStalledError } from './TransportExportStalledError';

const TRKORR = 'TSTK900001';

function step(id: string, name: string, exitCode: string): string {
    return [
        `1 ETP199X######################################`,
        `1 ETP${id} ${name}`,
        `1 ETP101 transport order     : "${TRKORR}"`,
        `1 ETP${id} ${name}`,
        `1 ETP110 end date and time   : "20260101120000"`,
        `1 ETP111 exit code           : "${exitCode}"`,
        `1 ETP199 ######################################`
    ].join('\n');
}

const FULL_LOG = Buffer.from([
    step('182', 'CHECK WRITEABILITY OF BUFFERS', '0'),
    step('183', 'EXPORT PREPARATION', '0'),
    step('150', 'MAIN EXPORT', '0')
].join('\n'));
const PARTIAL_LOG = Buffer.from(step('182', 'CHECK WRITEABILITY OF BUFFERS', '0'));
const FAILED_LOG = Buffer.from([
    step('182', 'CHECK WRITEABILITY OF BUFFERS', '0'),
    step('183', 'EXPORT PREPARATION', '0'),
    step('150', 'MAIN EXPORT', '8')
].join('\n'));
// RSXK900114 incident: export preparation ended, the main export never started
const PREPARED_LOG = Buffer.from([
    step('182', 'CHECK WRITEABILITY OF BUFFERS', '0'),
    step('183', 'EXPORT PREPARATION', '0')
].join('\n'));
// the main export started (its block is open) and didn't end yet
const MAIN_EXPORT_RUNNING_LOG = Buffer.from([
    PREPARED_LOG.toString(),
    `1 ETP199X######################################`,
    `1 ETP150 MAIN EXPORT`,
    `1 ETP101 transport order     : "${TRKORR}"`
].join('\n'));
// tp appends: an earlier export of the same request number (e.g. a reused number range) is left in the log
const STALE_LOG = Buffer.from(FULL_LOG.toString() + '\n');

describe('Transport.readReleaseLog', () => {
    const defaultTimeout = Transport.releaseLogTimeoutMs;
    const defaultStallTimeout = Transport.releaseExportStallTimeoutMs;
    const defaultIdleWarning = Transport.releaseExportIdleWarningMs;
    const defaultQuiet = Transport.releaseProgressQuietMs;
    var baseFolder: string;

    beforeEach(() => {
        jest.clearAllMocks();
        for (const method of ['loading', 'success', 'log', 'warning', 'transportProgress'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        baseFolder = mkdtempSync(join(tmpdir(), 'trm-release-log-'));
    });

    afterEach(() => {
        Transport.releaseLogTimeoutMs = defaultTimeout;
        Transport.releaseExportStallTimeoutMs = defaultStallTimeout;
        Transport.releaseExportIdleWarningMs = defaultIdleWarning;
        Transport.releaseProgressQuietMs = defaultQuiet;
        rmSync(baseFolder, { recursive: true, force: true });
    });

    test('creates a missing temporary folder instead of polling forever', async () => {
        (SystemConnector.getBinaryFile as jest.Mock).mockResolvedValue(FULL_LOG);
        const tmpFolder = join(baseFolder, 'not', 'yet', 'created');

        await expect(new Transport(TRKORR).readReleaseLog(tmpFolder)).resolves.toBe(0);
        expect(existsSync(tmpFolder)).toBe(true);
        expect(SystemConnector.getBinaryFile).toHaveBeenCalledTimes(1);
    });

    test('keeps polling while the log is missing or incomplete', async () => {
        (SystemConnector.getBinaryFile as jest.Mock)
            .mockRejectedValueOnce(new Error('file not found'))
            .mockResolvedValueOnce(PARTIAL_LOG)
            .mockResolvedValue(FULL_LOG);

        await expect(new Transport(TRKORR).readReleaseLog(baseFolder)).resolves.toBe(0);
        expect(SystemConnector.getBinaryFile).toHaveBeenCalledTimes(3);
    }, 10000);

    test('a local file system error fails instead of being read as "log not ready"', async () => {
        (SystemConnector.getBinaryFile as jest.Mock).mockResolvedValue(FULL_LOG);
        const notAFolder = join(baseFolder, 'file');
        writeFileSync(notAFolder, 'x');

        await expect(new Transport(TRKORR).readReleaseLog(notAFolder)).rejects.toThrow();
        expect(SystemConnector.getBinaryFile).not.toHaveBeenCalled();
    });

    test('times out when the log never reports every step', async () => {
        Transport.releaseLogTimeoutMs = 1500;
        (SystemConnector.getBinaryFile as jest.Mock).mockResolvedValue(PARTIAL_LOG);

        await expect(new Transport(TRKORR).readReleaseLog(baseFolder)).rejects.toThrow(`Timed out waiting for transport ${TRKORR} release log`);
    }, 10000);

    test('an export with errors fails with its return code', async () => {
        (SystemConnector.getBinaryFile as jest.Mock).mockResolvedValue(FAILED_LOG);

        await expect(new Transport(TRKORR).readReleaseLog(baseFolder)).rejects.toThrow(`Transport ${TRKORR} export ended with return code 8`);
    });

    test('release reads only what its export appended to the log, not an earlier export of the same request', async () => {
        (SystemConnector.getBinaryFile as jest.Mock)
            .mockResolvedValueOnce(STALE_LOG) // before the release
            .mockResolvedValueOnce(STALE_LOG) // export not started yet
            .mockResolvedValueOnce(Buffer.concat([STALE_LOG, PARTIAL_LOG]))
            .mockResolvedValue(Buffer.concat([STALE_LOG, FAILED_LOG]));

        await expect(new Transport(TRKORR).release(false, true, baseFolder)).rejects.toThrow(`Transport ${TRKORR} export ended with return code 8`);
        expect(SystemConnector.releaseTrkorr).toHaveBeenCalledWith(TRKORR, false);
        expect(SystemConnector.getBinaryFile).toHaveBeenCalledTimes(4);
    }, 10000);

    test('release reads the whole log when there was none before', async () => {
        (SystemConnector.getBinaryFile as jest.Mock)
            .mockRejectedValueOnce(new Error('file not found'))
            .mockResolvedValue(FULL_LOG);

        await expect(new Transport(TRKORR).release(false, true, baseFolder)).resolves.toBeUndefined();
    });

    test('release without a folder waits for its own export, not for an earlier export of the same request', async () => {
        (SystemConnector.getBinaryFile as jest.Mock)
            .mockResolvedValueOnce(STALE_LOG) // before the release
            .mockResolvedValueOnce(STALE_LOG) // export not started yet
            .mockResolvedValueOnce(Buffer.concat([STALE_LOG, PARTIAL_LOG]))
            .mockResolvedValue(Buffer.concat([STALE_LOG, FULL_LOG]));

        await expect(new Transport(TRKORR).release(false, true)).resolves.toBeUndefined();
        expect(SystemConnector.getBinaryFile).toHaveBeenCalledTimes(4);
    }, 10000);

    test("release without a folder doesn't fail on an export with errors: its files are complete", async () => {
        (SystemConnector.getBinaryFile as jest.Mock)
            .mockRejectedValueOnce(new Error('file not found'))
            .mockResolvedValue(FAILED_LOG);

        await expect(new Transport(TRKORR).release(false, true)).resolves.toBeUndefined();
    });

    test('release without a folder times out when the export never ends', async () => {
        Transport.releaseLogTimeoutMs = 1500;
        (SystemConnector.getBinaryFile as jest.Mock)
            .mockRejectedValueOnce(new Error('file not found'))
            .mockResolvedValue(PARTIAL_LOG);

        await expect(new Transport(TRKORR).release(false, true)).rejects.toThrow(`Timed out waiting for transport ${TRKORR} release log`);
        expect(SystemConnector.refreshTransportTmsTxt).not.toHaveBeenCalled();
    }, 10000);

    test('release refreshes the TMS text, as a reused request number keeps its earlier text', async () => {
        (SystemConnector.getBinaryFile as jest.Mock)
            .mockRejectedValueOnce(new Error('file not found'))
            .mockResolvedValue(FULL_LOG);

        await new Transport(TRKORR).release(false, true);
        expect(SystemConnector.refreshTransportTmsTxt).toHaveBeenCalledWith(TRKORR);
    });

    test("a failed TMS text refresh doesn't fail the release", async () => {
        (SystemConnector.getBinaryFile as jest.Mock)
            .mockRejectedValueOnce(new Error('file not found'))
            .mockResolvedValue(FULL_LOG);
        (SystemConnector.refreshTransportTmsTxt as jest.Mock).mockRejectedValueOnce(new Error('FM not found'));

        await expect(new Transport(TRKORR).release(false, true, baseFolder)).resolves.toBeUndefined();
    });

    test('a log replaced by a shorter one is read whole', async () => {
        (SystemConnector.getBinaryFile as jest.Mock).mockResolvedValue(FULL_LOG);

        await expect(new Transport(TRKORR).readReleaseLog(baseFolder, FULL_LOG.length + 100)).resolves.toBe(0);
    });

    describe('stalled export', () => {
        beforeEach(() => {
            Transport.releaseExportStallTimeoutMs = 1500;
        });

        test('fails when the main export never starts after export preparation', async () => {
            (SystemConnector.getBinaryFile as jest.Mock)
                .mockRejectedValueOnce(new Error('file not found')) // before the release
                .mockResolvedValue(PREPARED_LOG);

            const release = new Transport(TRKORR).release(false, true);
            await expect(release).rejects.toThrow(TransportExportStalledError);
            await expect(release).rejects.toThrow(`Export of transport ${TRKORR} stalled: EXPORT PREPARATION ended, but MAIN EXPORT didn't start`);
            expect(SystemConnector.refreshTransportTmsTxt).not.toHaveBeenCalled();
        }, 10000);

        test('fails when the export never starts', async () => {
            (SystemConnector.getBinaryFile as jest.Mock).mockRejectedValue(new Error('file not found'));

            await expect(new Transport(TRKORR).release(false, true)).rejects.toThrow(`Export of transport ${TRKORR} stalled: the export didn't start`);
        }, 10000);

        test('fails in the release with progress bars too', async () => {
            (SystemConnector.getBinaryFile as jest.Mock).mockResolvedValue(PREPARED_LOG);

            await expect(new Transport(TRKORR).readReleaseLog(baseFolder)).rejects.toThrow(TransportExportStalledError);
        }, 10000);

        test("a running phase isn't a stall, however long the log stays unchanged", async () => {
            Transport.releaseExportStallTimeoutMs = 500;
            (SystemConnector.getBinaryFile as jest.Mock)
                .mockRejectedValueOnce(new Error('file not found')) // before the release
                .mockResolvedValueOnce(MAIN_EXPORT_RUNNING_LOG)
                .mockResolvedValueOnce(MAIN_EXPORT_RUNNING_LOG)
                .mockResolvedValueOnce(MAIN_EXPORT_RUNNING_LOG)
                .mockResolvedValue(FULL_LOG);

            await expect(new Transport(TRKORR).release(false, true)).resolves.toBeUndefined();
            expect(Logger.warning).not.toHaveBeenCalled();
        }, 10000);

        test('a growing log restarts the stall clock', async () => {
            Transport.releaseExportStallTimeoutMs = 1800;
            (SystemConnector.getBinaryFile as jest.Mock)
                .mockRejectedValueOnce(new Error('file not found')) // before the release
                .mockRejectedValueOnce(new Error('file not found'))
                .mockRejectedValueOnce(new Error('file not found'))
                .mockResolvedValueOnce(PARTIAL_LOG)
                .mockResolvedValueOnce(PARTIAL_LOG)
                .mockResolvedValue(FULL_LOG);

            await expect(new Transport(TRKORR).release(false, true)).resolves.toBeUndefined();
        }, 10000);

        test('warns once that the export may be stuck before giving up', async () => {
            Transport.releaseExportIdleWarningMs = 0;
            (SystemConnector.getBinaryFile as jest.Mock)
                .mockRejectedValueOnce(new Error('file not found')) // before the release
                .mockResolvedValue(PREPARED_LOG);

            await expect(new Transport(TRKORR).release(false, true)).rejects.toThrow(TransportExportStalledError);
            expect(Logger.warning).toHaveBeenCalledTimes(1);
            expect((Logger.warning as jest.Mock).mock.calls[0][0]).toContain(`${TRKORR}: MAIN EXPORT hasn't started`);
        }, 10000);

        test('the overall timeout names the phase it waited for', async () => {
            Transport.releaseExportStallTimeoutMs = defaultStallTimeout;
            Transport.releaseLogTimeoutMs = 1500;
            (SystemConnector.getBinaryFile as jest.Mock)
                .mockRejectedValueOnce(new Error('file not found')) // before the release
                .mockResolvedValue(PREPARED_LOG);

            await expect(new Transport(TRKORR).release(false, true)).rejects.toThrow('(EXPORT PREPARATION done, waiting for MAIN EXPORT)');
        }, 10000);
    });

    describe('release progress', () => {
        test('a quick release with a skipped log stays quiet', async () => {
            (SystemConnector.getBinaryFile as jest.Mock)
                .mockRejectedValueOnce(new Error('file not found'))
                .mockResolvedValueOnce(PREPARED_LOG)
                .mockResolvedValue(FULL_LOG);

            await new Transport(TRKORR).release(false, true);
            const calls = (Logger.transportProgress as jest.Mock).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls.every(([, debug]) => debug === true)).toBe(true);
        }, 10000);

        test('a slow release shows its progress and the phase it waits for, even with a skipped log', async () => {
            Transport.releaseProgressQuietMs = 0;
            (SystemConnector.getBinaryFile as jest.Mock)
                .mockRejectedValueOnce(new Error('file not found'))
                .mockResolvedValueOnce(PREPARED_LOG)
                .mockResolvedValueOnce(MAIN_EXPORT_RUNNING_LOG)
                .mockResolvedValue(FULL_LOG);

            await new Transport(TRKORR).release(false, true);
            const calls = (Logger.transportProgress as jest.Mock).mock.calls;
            expect(calls.every(([, debug]) => debug === false)).toBe(true);
            const texts = calls.map(([progress]) => progress.text);
            expect(texts[0]).toContain(`Releasing ${TRKORR} (00:00): EXPORT PREPARATION done, waiting for MAIN EXPORT...`);
            expect(texts[1]).toContain(': MAIN EXPORT in progress...');
        }, 10000);
    });
});
