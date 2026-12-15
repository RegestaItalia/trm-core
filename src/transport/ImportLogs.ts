import { randomUUID } from "crypto";
import * as fs from "fs";
import path from "path";
import { Logger } from "trm-commons";
import { TRKORR } from "../client";
import { Transport } from "./Transport";
import { getImportLogErrors } from "./ImportLogParser";
import { IMPORT_FAILURE_RC, TransportImportError } from "./TransportImportError";

/** Where the import logs of a failed import are read from and saved to. */
export type ImportLogOptions = {
    /** The failed import was a test import: only its log (`P`) is read. */
    test?: boolean,
    /**
     * Local folder for the logs of a failed import, ignored ones included: they're saved in a new subfolder named by
     * a UUID, every step log of the import (not only the failed ones). Without it nothing is saved.
     */
    transLogFolder?: string
}

/**
 * Adds what the tp step logs say to an import failure (return code from 8): their error lines and, with
 * `transLogFolder`, the folder they're saved in. Call it before the transport leaves the import queue, where the
 * logs can still be found in STMS. Any other error is returned as is, and so is the failure when its logs can't
 * be read: reading them never hides it.
 */
export async function withImportLogs(error: unknown, options: ImportLogOptions): Promise<unknown> {
    if (!(error instanceof TransportImportError) || error.rc < IMPORT_FAILURE_RC || error.importLog) {
        return error;
    }
    try {
        const logs = await Transport.readImportLogs(error.trkorr, !!options.test);
        if (logs.length === 0) {
            return error;
        }
        const errors = getImportLogErrors(logs, IMPORT_FAILURE_RC);
        let folder: string | undefined;
        if (options.transLogFolder) {
            try {
                folder = path.join(options.transLogFolder, randomUUID());
                fs.mkdirSync(folder, { recursive: true });
                for (const log of logs) {
                    fs.writeFileSync(path.join(folder, log.fileName), log.log);
                }
            } catch (e) {
                Logger.warning(`Couldn't save the import logs of ${error.trkorr} in "${folder}": ${e instanceof Error ? e.message : String(e)}`, true);
                folder = undefined;
            }
        }
        const enriched = new TransportImportError(error.trkorr, error.rc, error.phase, error.tpMessage, { errors, folder });
        enriched.stack = error.stack;
        return enriched;
    } catch (e) {
        Logger.warning(`Couldn't read the import logs of ${error.trkorr}: ${e instanceof Error ? e.message : String(e)}`, true);
        return error;
    }
}

/**
 * Logs a failure the action ignores (`ignoreImportErrors`), with what its import logs say (see {@link withImportLogs}):
 * with `transLogFolder` they're also saved.
 */
export async function logIgnoredImportError(error: TransportImportError, options: ImportLogOptions): Promise<void> {
    TransportImportError.logIgnored(await withImportLogs(error, options) as TransportImportError);
}

/**
 * {@link TransportImportError.assert}, with the import logs added to the thrown failure (see {@link withImportLogs}).
 * An ignored failure (`ignore`) is only logged (see {@link logIgnoredImportError}).
 */
export async function assertImport(trkorr: TRKORR, rc: number, phase: string, tpMessage: string | undefined, options: ImportLogOptions & { ignore?: boolean }): Promise<void> {
    if (!TransportImportError.isFailure(rc)) {
        return;
    }
    const error = new TransportImportError(trkorr, rc, phase, tpMessage);
    if (options.ignore && TransportImportError.isIgnorable(rc)) {
        await logIgnoredImportError(error, options);
        return;
    }
    throw await withImportLogs(error, options);
}
