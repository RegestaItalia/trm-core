import { Logger } from "trm-commons";
import { SystemConnector } from "../../../systemConnector";
import { lacksTrmBackendApis, TrmBackendApis } from "./trmBackend";

/** Repository tables tp imports into, read through the table buffer by the SAP package API and the transport checks. */
export const IMPORTED_BUFFERED_TABLES = ['TDEVC', 'TADIR'];

/**
 * Resets the table buffers of TDEVC and TADIR after a tp import (install, deletion, backup restore). Both are
 * single record buffered: a read before the import (e.g. adding a new SAP package to its transport) buffers the
 * row as missing, or as still there, and tp writes the imported rows outside the application server. Until the
 * next buffer synchronization (rdisp/bufreftime), the SAP package API would then report an imported package as
 * not existing ("Package ... does not exist") or a deleted one as not empty, and the transport checks the
 * imported objects as without a directory entry ("Object ... requires a directory entry").
 *
 * Skipped on a trm-server/trm-rest upgrade from a backend without the API (`trmServer82`); without a context
 * (actions that always run on the backend this trm-core is built for), the API is required.
 * Every table is reset; the first failure is thrown afterwards.
 */
export async function resetImportedTableBuffers(context: { missingBackendApis?: TrmBackendApis[] } = {}): Promise<void> {
    if (lacksTrmBackendApis(context, 'trmServer82')) {
        Logger.log(`Table buffers not reset after the import: the TRM backend has no API for it`, true);
        return;
    }
    let firstError: unknown;
    for (const tabname of IMPORTED_BUFFERED_TABLES) {
        try {
            Logger.log(`Resetting table buffer of ${tabname}`, true);
            await SystemConnector.resetTableBuffer(tabname);
        } catch (error) {
            firstError ||= error;
        }
    }
    if (firstError) {
        throw firstError;
    }
}

/**
 * {@link resetImportedTableBuffers} in a rollback: a failure is a warning, the rollback goes on (its own
 * operations report what they couldn't do).
 */
export async function resetImportedTableBuffersInRollback(context: { missingBackendApis?: TrmBackendApis[] }, before: string): Promise<void> {
    try {
        await resetImportedTableBuffers(context);
    } catch (error) {
        Logger.warning(`Couldn't reset the table buffers of ${IMPORTED_BUFFERED_TABLES.join(', ')} before ${before} (${error instanceof Error ? error.message : String(error)}): imported objects may not be found until the next buffer synchronization`);
    }
}
