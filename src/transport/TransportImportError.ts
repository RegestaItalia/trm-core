import { Logger } from "trm-commons";
import { TRKORR } from "../client";

/** Return codes from 8 are failed imports: SAP reports errors, the objects may be partially imported. */
export const IMPORT_FAILURE_RC = 8;

/** Most error lines of the import logs shown in the error message. */
export const IMPORT_LOG_ERROR_LINES = 5;

/** What the tp step logs of a failed import say. */
export type TransportImportLog = {
    /** Error lines of the failed steps: the first {@link IMPORT_LOG_ERROR_LINES} are shown. */
    errors: string[],
    /** Local folder the step logs were saved in. */
    folder?: string
}

/** An import (or test import) of a transport ended with a failure return code. */
export class TransportImportError extends Error {
    constructor(
        public readonly trkorr: TRKORR,
        public readonly rc: number,
        /** What the import was for, e.g. `Import of workbench`. */
        public readonly phase: string,
        public readonly tpMessage?: string,
        /** The step logs of the import, read before the transport left the import queue. */
        public readonly importLog?: TransportImportLog
    ) {
        super(`${phase}: transport ${trkorr} ${rc < 0 ? 'has no return code (not imported)' : `ended with return code ${rc}`}${tpMessage ? ` (${tpMessage})` : ''}.${TransportImportError._describeLog(importLog)}`);
        this.name = 'TransportImportError';
    }

    private static _describeLog(importLog?: TransportImportLog): string {
        const errors = importLog?.errors || [];
        if (errors.length === 0 && !importLog?.folder) {
            return ' Check the import log in STMS.';
        }
        const lines = errors.slice(0, IMPORT_LOG_ERROR_LINES);
        if (errors.length > IMPORT_LOG_ERROR_LINES) {
            lines.push(`+${errors.length - IMPORT_LOG_ERROR_LINES} more`);
        }
        if (importLog.folder) {
            lines.push(`Import logs saved in "${importLog.folder}".`);
        }
        return `\n${lines.join('\n')}`;
    }

    /** Whether an import return code is a failure: no return code, or 8 and higher. */
    public static isFailure(rc: number): boolean {
        return rc < 0 || rc >= IMPORT_FAILURE_RC;
    }

    /**
     * Throws when the import return code is a failure. With `ignore`, a return code from 8 is only logged as an
     * error and the action goes on; a transport without return code (not imported) still fails.
     */
    public static assert(trkorr: TRKORR, rc: number, phase: string, tpMessage?: string, ignore?: boolean): void {
        if (!TransportImportError.isFailure(rc)) {
            return;
        }
        const error = new TransportImportError(trkorr, rc, phase, tpMessage);
        if (ignore && TransportImportError.isIgnorable(rc)) {
            TransportImportError.logIgnored(error);
            return;
        }
        throw error;
    }

    /** Whether `ignoreImportErrors` lets an import go on: return codes from 8 (not a transport without return code). */
    public static isIgnorable(rc: number): boolean {
        return rc >= IMPORT_FAILURE_RC;
    }

    /** Logs a failure that the action ignores (`ignoreImportErrors`). */
    public static logIgnored(error: TransportImportError): void {
        Logger.error(`${error.message}\nIgnored: import errors are not failures for this action.`, { important: true });
    }
}
