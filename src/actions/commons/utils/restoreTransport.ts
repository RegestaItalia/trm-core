import { Logger } from "trm-commons";
import { TransportBinary } from "../../../trmPackage";
import { Transport } from "../../../transport";
import { assertImport } from "../../../transport/ImportLogs";
import { SystemConnector } from "../../../systemConnector";
import { dequeueTransport, isBackupTransport } from "./importQueue";
import { recordTransportEvent } from "../../../actionLog";

/** Re-imports a transport snapshot (e.g. a backup) into the connected system. Fails on return codes from 8. */
export async function restoreTransport(snapshot: TransportBinary, ignoreImportErrors?: boolean, transLogFolder?: string): Promise<void> {
    Logger.loading(`Restoring transport ${snapshot.trkorr}...`, true);
    const transport = await Transport.upload(snapshot.trkorr, {
        binary: snapshot.binaries,
        trTarget: SystemConnector.getDest(),
        logRole: 'BKP'
    });
    //avoid test import, it should be fine?...
    const rc = await transport.import(false);
    await assertImport(snapshot.trkorr, rc, `Restore of transport ${snapshot.trkorr}`, transport.lastImportMessage, { ignore: ignoreImportErrors, transLogFolder });
    await recordTransportEvent(snapshot.trkorr, 'RESTORE', { role: 'BKP', target: SystemConnector.getDest(), retcode: rc });
    Logger.success(`Transport ${snapshot.trkorr} restored`, true);
}

/**
 * Reverts a dummy transport generated to receive a release payload: deleted while it can be,
 * otherwise (released) taken out of the connected system's import queue so the payload can't be imported again.
 * Its released, empty, content is never re-imported: the objects are restored from the backup transports.
 *
 * tp can refuse to take an already imported request out of the queue (e.g. internal error 0203). Its entry is
 * then left with a warning: an imported entry is inert, a regular import of the queue doesn't import it again.
 */
export async function revertPreparedTransport(generated: Transport | undefined): Promise<void> {
    if (!generated) {
        return;
    }
    if (await generated.canBeDeleted()) {
        await generated.delete();
        return;
    }
    try {
        await dequeueTransport(generated.trkorr, 'prepared');
    } catch (error) {
        if (isBackupTransport(generated.trkorr) || !(await isImportedInQueue(generated.trkorr))) {
            throw error;
        }
        Logger.warning(`Transport ${generated.trkorr} couldn't be removed from ${SystemConnector.getDest()} import queue (${error instanceof Error ? error.message : String(error)}). It's already imported, so its entry is left in the queue: remove it in STMS if needed.`, { important: true });
    }
}

/** True when the connected system's import queue holds the transport as imported (it has a return code). */
async function isImportedInQueue(trkorr: string): Promise<boolean> {
    try {
        const entries = (await SystemConnector.readTmsQueue(SystemConnector.getDest()))
            .filter(o => o.trkorr === trkorr)
            .sort((a, b) => parseInt(b.bufpos) - parseInt(a.bufpos));
        return entries.length > 0 && entries[0].impsing !== 'X' && !!entries[0].maxrc?.trim();
    } catch (error) {
        Logger.log(`Unable to read ${SystemConnector.getDest()} import queue: ${error}`, true);
        return false;
    }
}
