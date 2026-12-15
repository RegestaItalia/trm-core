import { Logger } from "trm-commons";
import { SystemConnector, TrmPackageMetadataRestoreData, TrmPackageUpdateData } from "../../../systemConnector";

/**
 * ABAP runtime errors raised while a program is loaded (e.g. LOAD_PROGRAM_CLASS_MISMATCH: a class was
 * regenerated while the SAP session had an older version of it loaded). They belong to the session,
 * not to the call: a new session loads consistent versions.
 */
export function isProgramLoadError(e: unknown): boolean {
    const exceptionType = (e as { exceptionType?: unknown } | undefined)?.exceptionType;
    return typeof exceptionType === 'string' && exceptionType.toUpperCase().startsWith('LOAD_PROGRAM_');
}

/** Opens a new SAP session: a stateless connector has none to replace. */
async function reopenSession(): Promise<void> {
    if (SystemConnector.isStateless()) {
        return;
    }
    Logger.log(`Reopening the connection for a new SAP session`, true);
    try {
        await SystemConnector.closeConnection();
    } catch (e) {
        Logger.log(`Closing the connection failed: ${e}`, true);
    }
    await SystemConnector.connect(true);
}

function sameValue(a: string | undefined, b: string | undefined): boolean {
    return (a || '').trim() === (b || '').trim();
}

function isStoredRow(stored: TrmPackageUpdateData | undefined, row: TrmPackageUpdateData): boolean {
    return !!stored
        && sameValue(stored.trkorr, row.trkorr)
        && sameValue(stored.integrity, row.integrity)
        && sameValue(stored.devclass, row.devclass);
}

/**
 * Runs a TRM package data write that commits and then calls the /ATRM/TRM_PACKAGE_DATA BAdI.
 * A program load error is retried once in a new session (the writes are idempotent). If it fails
 * again the same way, the stored row is read: when the write is committed only the BAdI
 * implementations failed, and that doesn't fail the action.
 */
async function writePackageData(
    write: () => Promise<void>,
    row: TrmPackageUpdateData,
    isCommitted: (stored: TrmPackageUpdateData | undefined) => boolean
): Promise<void> {
    try {
        await write();
        return;
    } catch (e) {
        if (!isProgramLoadError(e)) {
            throw e;
        }
        Logger.log(`TRM package data write failed with ${(e as { exceptionType: string }).exceptionType}: retrying in a new SAP session`, true);
    }
    await reopenSession();
    try {
        await write();
        return;
    } catch (e) {
        if (!isProgramLoadError(e)) {
            throw e;
        }
        await reopenSession();
        const stored = await SystemConnector.getTrmPackageData(row.package_name, row.package_registry);
        if (!isCommitted(stored)) {
            throw e;
        }
        Logger.warning(`TRM data of ${row.package_name} is recorded, but the /ATRM/TRM_PACKAGE_DATA BAdI implementations failed on ${SystemConnector.getDest()} (${(e as Error).message}): check ST22.`);
    }
}

/** {@link SystemConnector.updateTrmPackageData}, resilient to SAP program load errors (see {@link writePackageData}). */
export async function updateTrmPackageDataResiliently(row: TrmPackageUpdateData): Promise<void> {
    await writePackageData(
        () => SystemConnector.updateTrmPackageData(row),
        row,
        stored => isStoredRow(stored, row)
    );
}

/**
 * {@link SystemConnector.restoreInstallMetadata}, resilient to SAP program load errors (see {@link writePackageData}).
 * The restore commits the package row, mappings and install transports together: the stored row tells whether it did.
 */
export async function restoreInstallMetadataResiliently(data: TrmPackageMetadataRestoreData): Promise<void> {
    await writePackageData(
        () => SystemConnector.restoreInstallMetadata(data),
        data.package,
        stored => data.packageExists ? isStoredRow(stored, data.package) : !stored
    );
}
