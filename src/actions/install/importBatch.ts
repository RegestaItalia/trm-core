import { Step } from "@simonegaffurini/sammarksworkflow";
import { Logger } from "trm-commons";
import type { DEVCLASS, E071, TADIR } from "../../client";
import { SystemConnector } from "../../systemConnector";
import { Transport } from "../../transport";
import { TransportImportError } from "../../transport/TransportImportError";
import { logIgnoredImportError, withImportLogs } from "../../transport/ImportLogs";
import { ImportTelemetry, InstallWorkflowContext } from ".";
import { RegistryDeletionTransportUnavailableError } from "../../registry";
import { addManualStep, addObjectsResiliently, applySuperpackage, deletePlannedTemporaryPackages, getMissingTrmBackendApis, getStagingPackage, getStagingTransportLayer, isPackageApiUnsupported, lacksTrmBackendApis, logPackageApiUnsupported, releaseDeletionTransport, resetImportedTableBuffers, resetImportedTableBuffersInRollback, restoreCleanupBackups, restoreTadirAssignments, TRM_FIXED_TADIR_TRANSPORTS, TrmBackendApis, withPackageRequestCleanup } from "../commons/utils";
import { cleanupDeletions } from "./prepareDeletion";
import { getPackageNamespace } from "../../commons";
import { findExistingObjects } from "./checkTransports";
import { getDefaultTransportLayer } from "./defaultTransportLayer";
import { recordInstalledRelease } from "./updatePackageData";
import { recordTransportImports } from "../../actionLog";

function entryKey(entry: { pgmid: string, object: string, objName: string }): string {
    return `${entry.pgmid.trim().toUpperCase()}\0${entry.object.trim().toUpperCase()}\0${entry.objName.trim().toUpperCase()}`;
}

type ImportedTransport = { transport: Transport, e071: E071[], customizing?: boolean, deletion?: boolean };

// Only slots whose transport was actually uploaded/imported this run (has an
// `.instance`) may contribute entries: a transport's registry-side payload can
// describe objects/devclasses that were never touched on the target system at
// all (e.g. the DEVC transport is skipped whenever the install devclass is
// generated directly instead - see generateDevclass.ts). SAP's own E071 table
// can't be used as a source either: these transports are built by injecting a
// downloaded payload directly into cofiles/data, bypassing the normal
// object-list recording APIs, so the live table doesn't reliably reflect their
// real content. The parsed payloads already on context.runtime (populated by
// check-transports) are the real source of truth for what each transport
// actually contains.
function importedTransports(context: InstallWorkflowContext): ImportedTransport[] {
    return [
        { transport: context.runtime.transports.tadir.instance, e071: context.runtime.transports.tadir.binaries?.entries?.e071 },
        { transport: context.runtime.transports.devc.instance, e071: context.runtime.transports.devc.binaries?.entries?.e071 },
        { transport: context.runtime.transports.lang?.instance, e071: context.runtime.transports.lang?.binaries?.entries?.e071 },
        ...(context.runtime.transports.cust || []).map(cust => ({ transport: cust.instance, e071: cust.binaries?.entries?.e071, customizing: true }))
    ].filter((entry): entry is ImportedTransport => Boolean(entry.transport));
}

/**
 * Deletion transports of an upgrade, imported last in the batch (objects, then customizing): the incoming
 * release moves its objects out of the SAP packages they delete first. A trm-server/trm-rest upgrade imports
 * them after the batch (see import-update-deletion). A rollback restores what they deleted from the backups.
 */
function deletionTransports(context: InstallWorkflowContext): ImportedTransport[] {
    if (context.runtime.selfUpdate) {
        return [];
    }
    return cleanupDeletions(context).map(transport => ({ transport, e071: [], deletion: true }));
}

/** Objects of the backups: restored by a rollback, never deleted by it. */
function backedUpKeys(context: InstallWorkflowContext): Set<string> {
    return new Set([
        ...(context.runtime.cleanupPlan?.backupObjects || []),
        ...(context.revert.existingObjectsTadir || [])
    ].map(entryKey));
}

function isDevclassEntry(entry: { pgmid: string, object: string }): boolean {
    return entry.pgmid.trim().toUpperCase() === 'R3TR' && entry.object.trim().toUpperCase() === 'DEVC';
}

function cleanupEntries(context: InstallWorkflowContext): E071[] {
    // Objects already on the system before the import (SAP packages and tables of the installed release
    // included) are restored from their backup instead: deleting them would drop table data and package contents.
    const existingObjects = backedUpKeys(context);
    const entries = new Map(
        (context.revert.importedEntries || [])
            .filter(entry => !existingObjects.has(entryKey(entry)))
            // Translation entries describe language payload for their owning repository objects.
            // SAP rejects PGMID LANG in a deletion transport; deleting/restoring the owning objects
            // already handles their translations.
            .filter(entry => entry.pgmid.trim().toUpperCase() !== 'LANG')
            // Temporary packages have a dedicated deletion API. Their other
            // imported objects still remain in the single workbench cleanup
            // transport, but the DEVC row itself must not be transported.
            .filter(entry => !(entry.pgmid.trim().toUpperCase() === 'R3TR'
                && entry.object.trim().toUpperCase() === 'DEVC'
                && entry.objName.trim().startsWith('$')))
            .map(entry => [entryKey(entry), entry])
    );

    for (const devclass of context.revert.sapPackages.filter(devclass => !devclass.startsWith('$'))) {
        const entry = { pgmid: 'R3TR', object: 'DEVC', objName: devclass };
        entries.set(entryKey(entry), entry);
    }
    if (context.revert.namespace) {
        const entry = { pgmid: 'R3TR', object: 'NSPC', objName: context.revert.namespace };
        entries.set(entryKey(entry), entry);
    }
    return Array.from(entries.values());
}

/**
 * Imported objects whose SAP package doesn't exist (renamed installs import into the original package
 * names, reassigned only when the import is finalized) can't be added to a transport: assign them to a
 * staging package first, deleted with them. Returns the staging packages to delete.
 */
async function stageOrphanedEntries(context: InstallWorkflowContext, entries: E071[]): Promise<string[]> {
    const objects = entries.filter(entry => entry.pgmid.trim().toUpperCase() === 'R3TR' && !isDevclassEntry(entry)
        && entry.object.trim().toUpperCase() !== 'NSPC');
    if (objects.length === 0) {
        return [];
    }
    const existing = await SystemConnector.getExistingObjects(objects.map(entry => ({
        pgmid: entry.pgmid, object: entry.object, objName: entry.objName, devclass: ''
    })));
    const missingPackages = new Map<string, boolean>();
    const orphans: TADIR[] = [];
    for (const object of existing) {
        if (!object.devclass) {
            continue;
        }
        if (!missingPackages.has(object.devclass)) {
            missingPackages.set(object.devclass, !(await SystemConnector.getDevclass(object.devclass)));
        }
        if (missingPackages.get(object.devclass)) {
            orphans.push(object);
        }
    }
    if (orphans.length === 0) {
        return [];
    }
    let transportLayer: string;
    try {
        transportLayer = await getStagingTransportLayer();
    } catch (error) {
        Logger.warning(`Could not stage the objects of packages that don't exist for their cleanup: ${error instanceof Error ? error.message : String(error)}`);
        return [];
    }
    const staging = new Map<string, string>();
    for (const orphan of orphans) {
        // stage in the package's own namespace when it exists, so the objects keep a valid assignment
        let namespace = '';
        try {
            const packageNamespace = getPackageNamespace(orphan.devclass);
            namespace = packageNamespace.startsWith('/') ? packageNamespace : '';
        } catch {
            namespace = '';
        }
        // Best effort: an object that can't be staged is reported when it can't be added to the transport.
        try {
            const stagingDevclass = await getStagingPackage(context, staging, namespace, transportLayer);
            Logger.log(`Staging ${orphan.pgmid} ${orphan.object} ${orphan.objName} (package ${orphan.devclass} doesn't exist) in ${stagingDevclass}`, true);
            await SystemConnector.tadirInterface({ ...orphan, devclass: stagingDevclass, srcsystem: 'TRM' });
        } catch (error) {
            Logger.warning(`Could not stage ${orphan.pgmid} ${orphan.object} ${orphan.objName} for its cleanup: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return [...new Set(staging.values())];
}

/**
 * Replaces the rollback cleanup transport with a new one holding only the workbench entries. The previous one
 * is deleted when possible: left behind it is an unreleased transport of copies, harmless, and the new one is
 * still created. Entries SAP refuses were already reported when they were first added.
 */
async function recreateCleanupTransport(context: InstallWorkflowContext, entries: Pick<E071, 'pgmid' | 'object' | 'objName'>[]): Promise<Transport> {
    const previous = context.revert.cleanupTransport;
    Logger.log(`Recreating cleanup transport ${previous.trkorr} without customizing`, true);
    try {
        if (await previous.canBeDeleted()) {
            await previous.delete();
        }
    } catch (error) {
        Logger.warning(`Could not delete cleanup transport ${previous.trkorr}, delete it manually: ${error instanceof Error ? error.message : String(error)}`);
    }
    context.revert.cleanupTransport = undefined;
    const cleanupTransport = await Transport.createToc({
        text: `@X1@TRM (DELE) ${context.rawInput.packageData.name} ${context.runtime.package.data.manifest.version}`,
        target: SystemConnector.getDest()
    });
    context.revert.cleanupTransport = cleanupTransport;
    if (entries.length > 0) {
        await addObjectsResiliently(cleanupTransport, entries);
    }
    return cleanupTransport;
}

export async function deleteImportedEntries(context: InstallWorkflowContext): Promise<void> {
    if (context.revert.cleanupImported) {
        return;
    }
    // The imported objects of a trm-server/trm-rest upgrade are the TRM backend that runs the rollback
    if (context.runtime?.selfUpdate && context.revert.importStarted) {
        Logger.log(`Keeping the imported objects of ${context.rawInput.packageData.name}: they are the TRM backend`, true);
        return;
    }

    // The cleanup adds the imported objects to a transport and checks their SAP packages: both read
    // TDEVC and TADIR through the table buffer, which can still miss what the import wrote
    if (context.revert.importStarted) {
        await resetImportedTableBuffersInRollback(context, 'the cleanup');
    }

    let cleanupError: unknown;
    let workbenchSucceeded = true;
    const entries = cleanupEntries(context);
    const customizing = context.revert.importedCustomizing || [];
    if (entries.length > 0 || customizing.length > 0) {
        try {
            if (!context.revert.cleanupTransport) {
                context.revert.cleanupTransport = await Transport.createToc({
                    text: `@X1@TRM (DELE) ${context.rawInput.packageData.name} ${context.runtime.package.data.manifest.version}`,
                    target: SystemConnector.getDest()
                });
            }
            let cleanupTransport = context.revert.cleanupTransport;
            for (const stagingPackage of entries.length > 0 ? await stageOrphanedEntries(context, entries) : []) {
                entries.push({ pgmid: 'R3TR', object: 'DEVC', objName: stagingPackage });
            }
            const { failed } = entries.length > 0 ? await addObjectsResiliently(cleanupTransport, entries) : { failed: [] };
            for (const { entry, error } of failed) {
                Logger.warning(`Could not add ${entry.pgmid} ${entry.object} ${entry.objName} to the cleanup transport - it may need manual cleanup: ${error instanceof Error ? error.message : String(error)}`);
            }
            if (failed.length > 0) {
                workbenchSucceeded = false;
                cleanupError = failed[0].error;
            }
            // The copy keeps the E071K keys and OBJFUNC K: the registry turns the imported
            // customizing into deletions by key. Added as plain entries, it would request the
            // deletion of the whole table object.
            const copiedCustomizing: Transport[] = [];
            let customizingCopyFailed = false;
            for (const transport of customizing) {
                try {
                    if (!(await transport.getE070())) {
                        Logger.log(`Customizing transport ${transport.trkorr} was not imported, nothing to clean up`, true);
                        continue;
                    }
                    Logger.loading(`Including customizing from transport ${transport.trkorr}...`, true);
                    await cleanupTransport.addObjectsFromTransport(transport.trkorr);
                    copiedCustomizing.push(transport);
                } catch (error) {
                    Logger.warning(`Could not add customizing of transport ${transport.trkorr} to the cleanup transport - it may need manual cleanup: ${error instanceof Error ? error.message : String(error)}`);
                    customizingCopyFailed = true;
                    workbenchSucceeded = false;
                    cleanupError ||= error;
                }
            }
            // A failed copy can leave what it copied in the transport: SAP writes the entries before the
            // sort that fails (e.g. "You cannot transport client-specific objects" in a client without
            // transports), and every later sort of the transport fails the same way. The cleanup starts over
            // in a new transport without the customizing, so the imported objects are still deleted.
            if (customizingCopyFailed) {
                cleanupTransport = await recreateCleanupTransport(context, entries);
                for (const transport of copiedCustomizing) {
                    Logger.warning(`Customizing of transport ${transport.trkorr} is not cleaned up either - it may need manual cleanup`);
                }
            }
            await cleanupTransport.removeComments();
            const transportEntries = await cleanupTransport.getE071();
            if (transportEntries.length > 0) {
                await releaseDeletionTransport(cleanupTransport, context.rawInput.packageData.registry, context, false);
            } else {
                await cleanupTransport.delete();
            }
        } catch (error) {
            workbenchSucceeded = false;
            if (error instanceof RegistryDeletionTransportUnavailableError) {
                cleanupError ||= error;
                context.revert.cleanupTransport = undefined;
                Logger.warning(`${error.message} Manual cleanup of imported entries might be necessary.`);
            } else {
                cleanupError ||= error;
                const cleanupTransport = context.revert.cleanupTransport;
                if (cleanupTransport) {
                    try {
                        if (await cleanupTransport.canBeDeleted()) {
                            await cleanupTransport.delete();
                        }
                    } catch (deleteError) {
                        cleanupError ||= deleteError;
                    }
                }
            }
        }
    }

    const temporaryPackages = new Set(
        context.revert.sapPackages.filter(devclass => devclass.startsWith('$'))
    );
    const existingObjects = backedUpKeys(context);
    for (const entry of context.revert.importedEntries || []) {
        if (isDevclassEntry(entry) && entry.objName.trim().startsWith('$') && !existingObjects.has(entryKey(entry))) {
            temporaryPackages.add(entry.objName.trim());
        }
    }

    let temporaryPackagesSucceeded = true;
    for (const devclass of temporaryPackages) {
        try {
            await SystemConnector.deleteTemporaryPackage(devclass);
        } catch (error) {
            temporaryPackagesSucceeded = false;
            cleanupError ||= error;
        }
    }

    // A failed cleanup is terminal for this rollback pass. In particular, prepared
    // payloads must not be restored on top of objects that were not deleted.
    context.revert.cleanupSucceeded = workbenchSucceeded && temporaryPackagesSucceeded;
    context.revert.cleanupImported = true;
    if (cleanupError) {
        throw cleanupError;
    }
}

/**
 * Restores what was on the system before the import, once the rollback cleanup succeeded: re-imports the
 * backups (objects overwritten by the import, objects and customizing deleted by the upgrade), then the
 * previous TADIR rows of the overwritten objects. The backups stay in the import queue.
 * Every operation is attempted; the first failure is thrown afterwards.
 */
async function restoreBackups(context: InstallWorkflowContext): Promise<void> {
    if (!context.revert.importStarted) {
        // Nothing was overwritten or deleted
        return;
    }
    const existing = context.revert.existingObjectsTadir || [];
    if (!context.revert.cleanupSucceeded) {
        const backups = [context.revert.backup?.tadir, context.revert.backup?.cust].filter(Boolean).map(backup => backup.transport.trkorr);
        Logger.warning(`The objects before the install were not restored${backups.length > 0 ? ` from backup ${backups.join(', ')}` : ''}, as the cleanup of the imported objects failed: manual restore might be necessary.`, { important: true });
        return;
    }
    let firstError: unknown;
    try {
        await restoreCleanupBackups(context);
    } catch (error) {
        firstError = error;
    }
    try {
        await restoreTadirAssignments(existing);
    } catch (error) {
        firstError ||= error;
    }
    if (firstError) {
        throw firstError;
    }
}

/**
 * Transport layer to set on each SAP package imported by the DEVC transport, read before the import
 * overwrites TDEVC with the source system's values: the input layer, else the layer of the package
 * already on the system, else the layer set by set-transport-layer (local `$` packages have none).
 * The layer of an updated package is also kept for the rollback.
 */
async function resolvePackageTransportLayers(context: InstallWorkflowContext): Promise<Map<DEVCLASS, string>> {
    const layers = new Map<DEVCLASS, string>();
    if (!context.runtime.transports.devc.instance) {
        return layers;
    }
    const inputLayer = context.rawInput.installData.installDevclass.transportLayer;
    var defaultLayer: string;
    for (const tdevc of context.runtime.transports.devc.binaries.entries.tdevc || []) {
        const previous = await SystemConnector.getDevclass(tdevc.devclass);
        const isGenerated = context.revert.sapPackages.includes(tdevc.devclass);
        if (context.runtime.update && !isGenerated && previous?.pdevclass
            && !(context.revert.packageTransportLayers || []).some(layer => layer.devclass === tdevc.devclass)) {
            context.revert.packageTransportLayers ||= [];
            context.revert.packageTransportLayers.push({
                devclass: tdevc.devclass,
                transportLayer: previous.pdevclass
            });
        }
        if (inputLayer) {
            layers.set(tdevc.devclass, inputLayer);
        } else if (previous?.pdevclass) {
            layers.set(tdevc.devclass, previous.pdevclass);
        } else if (!tdevc.devclass.startsWith('$')) {
            defaultLayer ||= context.runtime.transportLayer || await getDefaultTransportLayer();
            layers.set(tdevc.devclass, defaultLayer);
        }
    }
    return layers;
}

/**
 * A TRM API call failed because SAP can't load or generate the program behind it (runtime error such as
 * SYNTAX_ERROR), not because the user isn't authorized.
 */
export function isBackendLoadError(error: unknown): boolean {
    const exceptionType = (error as { exceptionType?: unknown })?.exceptionType;
    const text = `${typeof exceptionType === 'string' ? exceptionType : ''} ${error instanceof Error ? error.message : String(error)}`;
    return /SYNTAX_ERROR|syntax error|RFC_ABAP_RUNTIME_FAILURE|LOAD_PROGRAM|GEN_INCLUDE|generat|CALL_FUNCTION_NOT_FOUND/i.test(text);
}

/**
 * The rest of a trm-server/trm-rest upgrade runs on the imported release: it must load (the import can
 * leave a stale function library buffer behind, e.g. SAP_BASIS 702, and the new function group fails to
 * generate) and may authorize users differently (e.g. trm-server 7 with ZTRM_AUTH instead of
 * /ATRM/USERS). Fail with what to do.
 */
async function checkImportedBackend(context: InstallWorkflowContext): Promise<void> {
    const name = context.rawInput.packageData.name;
    try {
        await SystemConnector.ping();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isBackendLoadError(error)) {
            Logger.error(`The imported ${name} ${context.runtime.package.data.manifest.version} can't be loaded on ${SystemConnector.getDest()}: ${message}`, { important: true });
            const program = name === 'trm-server' ? 'program /ATRM/SAPLSERVER' : `the programs of ${name}`;
            throw new Error(`Reset the function library buffers on ${SystemConnector.getDest()} (/$TAB TFDIR and /$TAB ENLFDIR) and regenerate ${program} (SE38 -> Program -> Generate, or SGEN), then install ${name} again, with overwrite, to complete the upgrade.`);
        }
        Logger.error(`${SystemConnector.getLogonUser()} can't call the TRM APIs of the imported ${name} ${context.runtime.package.data.manifest.version}: ${message}`, { important: true });
        throw new Error(`Grant ${SystemConnector.getLogonUser()} authorization object ZTRM_AUTH (ACTVT 16), then install ${name} again, with overwrite, to complete the upgrade.`);
    }
}

/**
 * The backend APIs missing once a trm-server/trm-rest upgrade is imported: the system then runs the imported
 * release, which may have APIs the backend before the upgrade lacked (`context.missingBackendApis`). Only
 * looked up when the backend before the upgrade lacked one: otherwise the imported release has them too.
 */
async function importedBackendApis(context: InstallWorkflowContext): Promise<{ missingBackendApis?: TrmBackendApis[] }> {
    if (!context.missingBackendApis?.length) {
        return context;
    }
    const missingBackendApis = await getMissingTrmBackendApis({
        name: context.runtime.package.data.manifest?.name || context.rawInput.packageData.name,
        version: context.runtime.package.data.manifest.version
    });
    return { missingBackendApis };
}

/** Closes and reopens a stateful connection: the next TRM API calls load the imported release. */
async function reconnect(): Promise<void> {
    if (SystemConnector.isStateless()) {
        return;
    }
    Logger.loading(`Closing connection for reconnect...`, true);
    await SystemConnector.closeConnection();
    Logger.loading(`Reopening connection...`, true);
    await SystemConnector.connect(true);
    Logger.success(`OK, continue`, true);
}

/**
 * Workflow step that imports every prepared transport in one TMS batch.
 *
 * 1- collect prepared transport instances (objects already on the system are backed up by prepare-backup)
 *
 * 2- resolve the transport layer of the imported SAP packages
 *
 * 3- import transports in batch, the deletion transports of an upgrade last. A trm-server/trm-rest upgrade
 *    calls no TRM API while tp imports (the import is followed in TPSTAT), then reconnects, checks the
 *    imported release loads and records the imports in the action log, before failing on an import error.
 *    Then the TDEVC and TADIR table buffers are reset, so the next steps read what tp imported
 *
 * 4- reconnect when system is not stateless
 *
 * 5- finalize SAP Packages import
 *
 * 6- finalize workbench import
 *
 */
export const importBatch: Step<InstallWorkflowContext> = {
    name: 'import-batch',
    run: async (context: InstallWorkflowContext): Promise<void> => {
        //1- collect prepared transport instances, snapshotting their real (already
        // parsed) object lists for a possible revert - see importedTransports.
        // Customizing is cleaned up by copying its transports, which keeps the E071K keys.
        // Objects already on the system were backed up by prepare-backup.
        const imported = importedTransports(context);

        context.revert.importedEntries = Array.from(
            new Map(imported.filter(o => !o.customizing).flatMap(o => o.e071 || []).map(entry => [entryKey(entry), entry])).values()
        );
        context.revert.importedCustomizing = imported.filter(o => o.customizing).map(o => o.transport);

        //2- resolve the transport layer of the imported SAP packages, before the import overwrites them
        const packageTransportLayers = await resolvePackageTransportLayers(context);

        //3- import transports in batch, the deletions of an upgrade last
        const batch = [...imported, ...deletionTransports(context)];
        Logger.loading(`Installing...`);
        context.revert.importStarted = true;
        // import duration and return codes, for the opt-in telemetry
        const importTelemetry: ImportTelemetry = { startedAt: Date.now(), returnCodes: {} };
        context.runtime.importTelemetry = importTelemetry;
        // a trm-server/trm-rest upgrade replaces the TRM APIs this connection calls: none is called while tp
        // imports, and an import error is raised only once the imported release is reconnected and checked
        const backendUpgrade = !!context.runtime.selfUpdate;
        const importResults: { trkorr: string, rc: number }[] = [];
        var importError: unknown;
        // the logs of a failed import are read before the revert takes the transport out of the import queue
        const importLogOptions = { transLogFolder: context.transLogFolder };
        // during a trm-server/trm-rest upgrade the logs of an ignored failure are read once reconnected
        const ignoredErrors: TransportImportError[] = [];
        const assertImport = async (trkorr: string, rc: number, message: string): Promise<boolean> => {
            if (!TransportImportError.isFailure(rc)) {
                return true;
            }
            const error = new TransportImportError(trkorr, rc, `Import of transport ${trkorr}`, message);
            if (context.ignoreImportErrors && TransportImportError.isIgnorable(rc)) {
                if (backendUpgrade) {
                    ignoredErrors.push(error);
                } else {
                    await logIgnoredImportError(error, importLogOptions);
                }
                return true;
            }
            if (!backendUpgrade) {
                throw await withImportLogs(error, importLogOptions);
            }
            importError = error;
            return false;
        };
        try {
            if (lacksTrmBackendApis(context, 'trmServer7')) {
                // A backend without trmServer7 has no batch import: one transport at a time, SAP packages first
                const ordered = [
                    ...batch.filter(o => o.transport === context.runtime.transports.devc.instance),
                    ...batch.filter(o => o.transport !== context.runtime.transports.devc.instance)
                ];
                for (const [index, entry] of ordered.entries()) {
                    if (backendUpgrade && index > 0) {
                        // the previous import may have replaced the TRM APIs the next import calls
                        await reconnect();
                    }
                    Logger.loading(`Installing (${index + 1}/${ordered.length})...`);
                    const rc = backendUpgrade ? await entry.transport.import(false, { backendUpgrade }) : await entry.transport.import(false);
                    importTelemetry.returnCodes[entry.transport.trkorr] = rc;
                    importResults.push({ trkorr: entry.transport.trkorr, rc });
                    if (!(await assertImport(entry.transport.trkorr, rc, entry.transport.lastImportMessage))) {
                        break;
                    }
                }
            } else {
                const results = backendUpgrade
                    ? await Transport.importMultiple(batch.map(o => o.transport), SystemConnector.getDest(), false, { backendUpgrade })
                    : await Transport.importMultiple(batch.map(o => o.transport), SystemConnector.getDest(), false);
                for (const result of results) {
                    importTelemetry.returnCodes[result.trkorr] = result.rc;
                    importResults.push({ trkorr: result.trkorr, rc: result.rc });
                }
                // every transport of the batch is checked: the first failure is reported (all of them, when ignored)
                for (const result of results) {
                    if (!(await assertImport(result.trkorr, result.rc, result.message))) {
                        break;
                    }
                }
            }
        } finally {
            importTelemetry.durationMs = Date.now() - importTelemetry.startedAt;
        }
        if (backendUpgrade) {
            await reconnect();
            await checkImportedBackend(context);
            await recordTransportImports(SystemConnector.getDest(), importResults);
            for (const error of ignoredErrors) {
                await logIgnoredImportError(error, importLogOptions);
            }
            if (importError) {
                throw await withImportLogs(importError, importLogOptions);
            }
        }

        // the SAP package API and the transport checks must read what tp imported, not the buffered state before
        await resetImportedTableBuffers(backendUpgrade ? await importedBackendApis(context) : context);

        // local (`$`) SAP packages emptied by the deletion have their own deletion API
        if (context.runtime.cleanupPlan && !context.runtime.selfUpdate) {
            await deletePlannedTemporaryPackages(context, context.runtime.cleanupPlan);
        }

        //4- reconnect when system is not stateless (a trm-server/trm-rest upgrade already did, right after the import)
        if (!backendUpgrade) {
            await reconnect();
        } else {
            // the import is never rolled back: from now on the system runs the new release
            await recordInstalledRelease(context);
        }

        // The permanent trm-server/trm-rest TADIR request may already have been present in the
        // import queue with the previous release's description. Queue removal during preparation
        // makes the forward put it back in the current position; refresh its buffered text now that
        // both modern and legacy import paths have forwarded it.
        const packageName = context.runtime.package.data.manifest?.name || context.rawInput.packageData.name;
        const fixedTrkorr = TRM_FIXED_TADIR_TRANSPORTS[packageName];
        if (context.runtime.selfUpdate && fixedTrkorr === context.runtime.transports.tadir.instance?.trkorr) {
            try {
                Logger.loading(`Refreshing transport ${fixedTrkorr} text...`, true);
                await SystemConnector.refreshTransportTmsTxt(fixedTrkorr);
            } catch (error) {
                Logger.warning(`Couldn't refresh transport ${fixedTrkorr} text: ${error instanceof Error ? error.message : String(error)}`, true);
            }
        }

        //5- finalize SAP Packages import
        if (context.runtime.transports.devc.instance) {
            Logger.loading(`Finalizing SAP Packages import...`);
            for (const tdevc of context.runtime.transports.devc.binaries.entries.tdevc || []) {
                const transportLayer = packageTransportLayers.get(tdevc.devclass) || '';
                Logger.log(`Running TDEVC interface for devclass ${tdevc.devclass} -> transport layer ${transportLayer}`, true);
                // The package and its objects are imported: a missing layer is fixed by hand, not by a rollback
                try {
                    await withPackageRequestCleanup(tdevc.devclass, () => SystemConnector.setPackageTransportLayer(tdevc.devclass, transportLayer));
                } catch (error) {
                    if (isPackageApiUnsupported(error)) {
                        logPackageApiUnsupported(`Transport layer of ${tdevc.devclass}`, error);
                        addManualStep(context, transportLayer
                            ? `Set transport layer ${transportLayer} on SAP package ${tdevc.devclass} in SE21.`
                            : `Remove the transport layer of SAP package ${tdevc.devclass} in SE21.`);
                    } else {
                        Logger.warning(`Couldn't set transport layer ${transportLayer} on SAP package ${tdevc.devclass} (${error instanceof Error ? error.message : String(error)}): set it in SE21.`, { important: true });
                    }
                }
            }

            const rootDevclass = context.runtime.rootDevclassBeforeImport;
            const root = context.runtime.package.hierarchy.devclass;
            try {
                await applySuperpackage(root, rootDevclass?.parentcl);
            } catch (error) {
                if (!isPackageApiUnsupported(error)) {
                    throw error;
                }
                logPackageApiUnsupported(`Superpackage of ${root}`, error);
                addManualStep(context, rootDevclass?.parentcl
                    ? `Set the superpackage of SAP package ${root} to ${rootDevclass.parentcl} in SE21.`
                    : `Remove the superpackage of SAP package ${root} in SE21.`);
            }

            for (const tadir of (context.runtime.transports.devc.binaries.entries.tadir || []).filter((entry: TADIR) => entry.srcsystem !== 'TRM')) {
                const object: TADIR = {
                    pgmid: tadir.pgmid,
                    object: tadir.object,
                    objName: tadir.objName,
                    devclass: tadir.devclass,
                    srcsystem: 'TRM'
                };
                Logger.log(`Running TADIR interface for object ${object.pgmid} ${object.object} ${object.objName}, devclass ${object.devclass} -> src system ${object.srcsystem}`, true);
                await SystemConnector.tadirInterface(object);
            }
        }

        // A former subpackage promoted to the installation root must not retain its
        // old superpackage. Do this after cleanup has inspected the old hierarchy.
        if (!context.rawInput.installData.installDevclass.keepOriginal && context.runtime.update) {
            const rootReplacement = context.rawInput.installData.installDevclass.replacements.find(
                replacement => replacement.originalDevclass === context.runtime.package.hierarchy.devclass
            );
            const previousRoot = context.runtime.update.getDevclass();
            if (rootReplacement && previousRoot
                && rootReplacement.installDevclass.trim().toUpperCase() !== previousRoot.trim().toUpperCase()) {
                try {
                    await applySuperpackage(rootReplacement.installDevclass);
                } catch (error) {
                    if (!isPackageApiUnsupported(error)) {
                        throw error;
                    }
                    logPackageApiUnsupported(`Superpackage of ${rootReplacement.installDevclass}`, error);
                    addManualStep(context, `Remove the superpackage of SAP package ${rootReplacement.installDevclass} in SE21.`);
                }
            }
        }

        //6- finalize workbench import: package and source system of the imported objects,
        //only where the live TADIR row differs (one bulk read instead of a write per object)
        Logger.loading(`Finalizing workbench import...`);
        const targets: TADIR[] = [];
        for (const tadir of context.runtime.transports.tadir.binaries.entries.tadir || []) {
            const object: TADIR = {
                pgmid: tadir.pgmid,
                object: tadir.object,
                objName: tadir.objName,
                devclass: tadir.devclass,
                srcsystem: 'TRM'
            };
            if (!context.rawInput.installData.installDevclass.keepOriginal) {
                const replacementDevclass = context.rawInput.installData.installDevclass.replacements.find(entry => entry.originalDevclass === tadir.devclass);
                if (!replacementDevclass?.installDevclass) {
                    throw new Error(`Replacement ABAP package not found for ${tadir.devclass}!`);
                }
                object.devclass = replacementDevclass.installDevclass;
            }
            targets.push(object);
        }
        const live = new Map((targets.length > 0 ? await SystemConnector.getExistingObjects(targets.map(o => ({ ...o, devclass: '' }))) : [])
            .map(o => [entryKey(o), o]));
        const changes = targets.filter(object => {
            const current = live.get(entryKey(object));
            return !current
                || (current.devclass || '').trim().toUpperCase() !== object.devclass.trim().toUpperCase()
                || (current.srcsystem || '').trim().toUpperCase() !== object.srcsystem;
        });
        Logger.log(`${changes.length} of ${targets.length} imported objects need their TADIR entry updated`, true);
        let finalized = 0;
        for (const object of changes) {
            finalized++;
            Logger.loading(`Finalizing workbench import (${finalized}/${changes.length})...`);
            const current = live.get(entryKey(object));
            Logger.log(`Running TADIR interface for object ${object.pgmid} ${object.object} ${object.objName}, devclass ${current?.devclass || '-'} -> ${object.devclass}, src system ${current?.srcsystem || '-'} -> ${object.srcsystem}`, true);
            await SystemConnector.tadirInterface(object);
        }
    },
    revert: async (context: InstallWorkflowContext): Promise<void> => {
        if (context.runtime.selfUpdate) {
            // Deleting the imported objects would delete the TRM backend that runs the rollback
            if (context.revert.importStarted) {
                Logger.warning(`${context.rawInput.packageData.name} ${context.runtime.package.data.manifest.version} was imported and is not rolled back: install it again, with overwrite, to complete the upgrade.`, { important: true });
            }
            return;
        }
        // Run before the prepare-* reverts restore the transport snapshots.
        let firstError: unknown;
        try {
            await deleteImportedEntries(context);
        } catch (error) {
            firstError = error;
        }
        try {
            await restoreBackups(context);
        } catch (error) {
            firstError ||= error;
        }
        if (firstError) {
            throw firstError;
        }
    }
};
