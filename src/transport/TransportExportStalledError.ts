import { TRKORR } from "../client";

/**
 * The export of a released request stopped between two phases: the release log hasn't grown for
 * {@link stalledMs} while no export phase was running. tp (or the R3trans it starts) didn't go on to the next
 * phase on the application server, and SAP doesn't report it: the request stays in "release started" status.
 */
export class TransportExportStalledError extends Error {
    constructor(
        public readonly trkorr: TRKORR,
        public readonly system: string,
        /** Last export phase that ended, if any. */
        public readonly lastPhase: string | undefined,
        /** Export phase that never started. */
        public readonly nextPhase: string,
        public readonly stalledMs: number,
        public readonly releaseLog: string
    ) {
        const minutes = Math.round(stalledMs / 60000);
        const waited = minutes >= 1 ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${Math.round(stalledMs / 1000)} seconds`;
        const where = lastPhase ? `${lastPhase} ended, but ${nextPhase} didn't start` : `the export didn't start`;
        super(`Export of transport ${trkorr} stalled: ${where} within ${waited}. ` +
            `The transport control program (tp) stopped on the application server of ${system} without reporting an error, ` +
            `and the request stays in "release started" status. ` +
            `Ask your SAP Basis team to check tp and R3trans on the application server (operating system processes and logs, ` +
            `access to the transport directory) and the export log "${releaseLog}".`);
        this.name = 'TransportExportStalledError';
        Object.setPrototypeOf(this, new.target.prototype);
    }
}
