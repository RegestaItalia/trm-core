import { TRKORR, DEVCLASS, TDEVC, TADIR, PGMID, TROBJTYPE, SOBJ_NAME, ClientError, TransportEntries } from "../client";
import { AbstractRegistry } from "../registry";
import { TrmPackage } from "../trmPackage";
import { ISystemConnector, TrmPackageMetadataRestoreData, TrmPackageUpdateData } from "./ISystemConnector";
import { redactSecrets } from "../commons/redactArgv";
import { InstallPackage } from "./InstallPackage";
import { InstallTransport } from "./InstallTransport";
import { SapMessage } from "../client/SapMessage";
import * as components from "../client/components";
import * as struct from "../client/struct";
import { SystemConnectorSupportedBulk } from "./SystemConnectorSupportedBulk";
import { ObjectDependencies, PackageDependencies } from "../dependencies";
import { ActionLockKey, ActionLogEvent, ActionLogOutputLine, ActionLogStart, ActionLogStatus } from "./ActionLock";
import { ValueHelpContext, ValueHelpPage } from "trm-commons";
import { TrmManifestEngineTableCondition } from "../manifest";
import type { SystemInfo } from "./SystemInfo";
import { recordTransportEvent, setActionLogWriter } from "../actionLog/ActionLog";
import type { TrmBackendApis } from "../actions/commons/utils/trmBackend";

export namespace SystemConnector {
    export var systemConnector: ISystemConnector;

    export async function acquireActionLocks(keys: ActionLockKey[], ownerToken: string, actionName: string): Promise<void> {
        await checkSystemConnector();
        return systemConnector.acquireActionLocks(keys, ownerToken, actionName);
    }

    export async function releaseActionLocks(keys: ActionLockKey[], ownerToken: string): Promise<void> {
        await checkSystemConnector();
        return systemConnector.releaseActionLocks(keys, ownerToken);
    }

    export async function logActionStart(action: ActionLogStart): Promise<void> {
        await checkSystemConnector();
        return systemConnector.logActionStart(action);
    }

    export async function logActionEnd(actionId: string, status: ActionLogStatus, version?: string): Promise<void> {
        await checkSystemConnector();
        return systemConnector.logActionEnd(actionId, status, version);
    }

    export async function logTransportEvents(actionId: string, events: ActionLogEvent[]): Promise<void> {
        await checkSystemConnector();
        return systemConnector.logTransportEvents(actionId, events);
    }

    export async function logActionOutput(actionId: string, lines: ActionLogOutputLine[]): Promise<void> {
        await checkSystemConnector();
        return systemConnector.logActionOutput(actionId, lines);
    }

    /** Connection checks are repeated at most this often: every API call failing on a lost connection anyway. */
    export const CONNECTION_CHECK_INTERVAL_MS = 60000;
    const lastConnectionChecks = new WeakMap<ISystemConnector, number>();

    function assertSystemConnector() {
        if (!systemConnector) {
            throw new Error('System connector not initialized.');
        }
    }

    /**
     * Checks the system connector is initialized and, at most once every {@link CONNECTION_CHECK_INTERVAL_MS},
     * that its connection is alive: a ping before every call doubled the calls of long actions.
     */
    async function checkSystemConnector(): Promise<void> {
        assertSystemConnector();
        const connector = systemConnector;
        const lastCheck = lastConnectionChecks.get(connector);
        if (lastCheck !== undefined && Date.now() - lastCheck < CONNECTION_CHECK_INTERVAL_MS) {
            return;
        }
        await connector.checkConnection();
        lastConnectionChecks.set(connector, Date.now());
    }

    export function getNewConnection(): ISystemConnector {
        assertSystemConnector();
        return systemConnector.getNewConnection();
    }

    export function getSupportedBulk(): SystemConnectorSupportedBulk {
        assertSystemConnector();
        return systemConnector.supportedBulk;
    }

    export function isStateless(): boolean {
        assertSystemConnector();
        return systemConnector.isStateless;
    }

    export function getConnectionData(): any {
        assertSystemConnector();
        return systemConnector.getConnectionData();
    }

    export function getDest(): components.SYSYSID {
        assertSystemConnector();
        return systemConnector.getDest();
    }

    export function getLogonLanguage(c: boolean): string {
        assertSystemConnector();
        return systemConnector.getLogonLanguage(c);
    }

    export function getLogonUser(): string {
        assertSystemConnector();
        return systemConnector.getLogonUser();
    }

    export async function connect(silent: boolean): Promise<void> {
        assertSystemConnector();
        // a (re)opened connection is checked again by the next call
        lastConnectionChecks.delete(systemConnector);
        return systemConnector.connect(silent);
    }

    export async function closeConnection(): Promise<void> {
        await checkSystemConnector();
        return systemConnector.closeConnection();
    }

    export async function checkConnection(): Promise<boolean> {
        assertSystemConnector();
        const result = await systemConnector.checkConnection();
        lastConnectionChecks.set(systemConnector, Date.now());
        return result;
    }

    /**
     * Drops the RFC library's cached function/structure metadata, when the library
     * supports it (open-rfc). No-op otherwise, and with REST. Does not check the connection,
     * and a library failure is ignored.
     */
    export function invalidateMetadata(): void {
        assertSystemConnector();
        systemConnector.invalidateMetadata();
    }

    export async function getTransportStatus(trkorr: TRKORR): Promise<string> {
        await checkSystemConnector();
        return systemConnector.getTransportStatus(trkorr);
    }

    export async function getInstalledPackages(refresh?: boolean, includeLocals?: boolean, filter?: { name: string, registry: string }): Promise<TrmPackage[]> {
        await checkSystemConnector();
        return systemConnector.getInstalledPackages(refresh, includeLocals, filter);
    }

    /**
     * Reads the TRM packages table row of a package, bypassing the installed packages cache.
     * Resolves `undefined` when no row is stored; a failed read throws. Like the installed packages,
     * a row whose SAP package or transport is no longer on the system is not listed.
     */
    export async function getTrmPackageData(packageName: components.ZTRM_PACKAGE_NAME, packageRegistry: components.ZTRM_PACKAGE_REGISTRY): Promise<TrmPackageUpdateData | undefined> {
        await checkSystemConnector();
        return systemConnector.getTrmPackageData(packageName, packageRegistry);
    }

    export async function getDevclass(devclass: DEVCLASS): Promise<TDEVC> {
        await checkSystemConnector();
        return systemConnector.getDevclass(devclass);
    }

    export async function getTransportTargets(): Promise<components.TARSYSTEM[]> {
        await checkSystemConnector();
        return systemConnector.getTransportTargets();
    }

    export async function getTransportLayers(target: components.TARSYSTEM): Promise<components.DEVLAYER[]> {
        await checkSystemConnector();
        return systemConnector.getTransportLayers(target);
    }

    export async function getSubpackages(devclass: DEVCLASS): Promise<TDEVC[]> {
        await checkSystemConnector();
        return systemConnector.getSubpackages(devclass);
    }

    export async function getNamespacePackages(namespace: components.NAMESPACE): Promise<TDEVC[]> {
        await checkSystemConnector();
        return systemConnector.getNamespacePackages(namespace);
    }

    export async function getDevclassObjects(devclass: DEVCLASS, includeSubpackages: boolean): Promise<TADIR[]> {
        await checkSystemConnector();
        return systemConnector.getDevclassObjects(devclass, includeSubpackages);
    }

    export async function getPostActivities(ctx: ValueHelpContext): Promise<ValueHelpPage> {
        await checkSystemConnector();
        return systemConnector.getPostActivities(ctx);
    }

    export async function getPostActivityParameters(className: string, ctx: ValueHelpContext): Promise<ValueHelpPage> {
        await checkSystemConnector();
        return systemConnector.getPostActivityParameters(className, ctx);
    }

    export async function getObject(pgmid: PGMID, object: TROBJTYPE, objName: SOBJ_NAME): Promise<TADIR> {
        await checkSystemConnector();
        return systemConnector.getObject(pgmid, object, objName);
    }

    export async function getIgnoredTrkorr(): Promise<TRKORR[]> {
        await checkSystemConnector();
        return systemConnector.getIgnoredTrkorr();
    }

    export async function getSourceTrkorr(): Promise<TRKORR[]> {
        await checkSystemConnector();
        return systemConnector.getSourceTrkorr();
    }

    export async function readTmsQueue(target: components.TMSSYSNAM): Promise<struct.STMSIQREQ[]> {
        await checkSystemConnector();
        return systemConnector.readTmsQueue(target);
    }

    export async function deleteTemporaryPackage(devclass: components.DEVCLASS): Promise<void> {
        await checkSystemConnector();
        return systemConnector.deleteTemporaryPackage(devclass);
    }

    export async function createPackage(scompkdtln: struct.SCOMPKDTLN): Promise<void> {
        await checkSystemConnector();
        return systemConnector.createPackage(scompkdtln);
    }

    export async function getInstallPackages(packageName: string, registry: AbstractRegistry): Promise<InstallPackage[]> {
        await checkSystemConnector();
        return systemConnector.getInstallPackages(packageName, registry);
    }

    export async function getInstallTransports(packageName: string, registry: AbstractRegistry): Promise<InstallTransport[]> {
        await checkSystemConnector();
        return systemConnector.getInstallTransports(packageName, registry);
    }

    export async function setPackageSuperpackage(devclass: DEVCLASS, superpackage: DEVCLASS): Promise<void> {
        await checkSystemConnector();
        return systemConnector.setPackageSuperpackage(devclass, superpackage);
    }

    export async function clearPackageSuperpackage(devclass: DEVCLASS): Promise<void> {
        await checkSystemConnector();
        return systemConnector.clearPackageSuperpackage(devclass);
    }

    export async function setPackageTransportLayer(devclass: DEVCLASS, devlayer: components.DEVLAYER): Promise<void> {
        await checkSystemConnector();
        await systemConnector.setPackageTransportLayer(devclass, devlayer);
    }

    export async function getMessage(data: SapMessage): Promise<string> {
        await checkSystemConnector();
        return systemConnector.getMessage(data);
    }

    export async function checkSapEntryExists(table: string, sapEntry: any): Promise<boolean> {
        await checkSystemConnector();
        return systemConnector.checkSapEntryExists(table, sapEntry);
    }

    export async function ping(): Promise<string> {
        await checkSystemConnector();
        return systemConnector.ping();
    }

    export async function getPackageIntegrity(oPackage: TrmPackage): Promise<string> {
        await checkSystemConnector();
        return systemConnector.getPackageIntegrity(oPackage);
    }

    export async function readTable(tableName: components.TABNAME, fields: struct.RFC_DB_FLD[], options?: string, paging?: { offset: number, limit: number }): Promise<any[]> {
        await checkSystemConnector();
        return systemConnector['readTable'](tableName, fields, options, paging);
    }

    export async function getFileSystem(): Promise<struct.FILESYS> {
        await checkSystemConnector();
        return systemConnector.getFileSystem();
    }

    export async function getDirTrans(): Promise<components.PFEVALUE> {
        await checkSystemConnector();
        return systemConnector.getDirTrans();
    }

    export async function getBinaryFile(filePath: string): Promise<Buffer> {
        await checkSystemConnector();
        return systemConnector.getBinaryFile(filePath);
    }

    export async function writeBinaryFile(filePath: string, binary: Buffer): Promise<void> {
        await checkSystemConnector();
        return systemConnector.writeBinaryFile(filePath, binary);
    }

    export async function createTocTransport(text: components.AS4TEXT, target: components.TR_TARGET): Promise<components.TRKORR> {
        await checkSystemConnector();
        return systemConnector.createTocTransport(text, target);
    }

    export async function createWbTransport(text: components.AS4TEXT, target?: components.TR_TARGET): Promise<components.TRKORR> {
        await checkSystemConnector();
        return systemConnector.createWbTransport(text, target);
    }

    export async function createCustTransport(text: components.AS4TEXT, target?: components.TR_TARGET): Promise<components.TRKORR> {
        await checkSystemConnector();
        return systemConnector.createCustTransport(text, target);
    }

    export async function setTransportDoc(trkorr: components.TRKORR, doc: struct.TLINE[]): Promise<void> {
        await checkSystemConnector();
        return systemConnector.setTransportDoc(trkorr, doc);
    }

    export async function removeComments(trkorr: components.TRKORR, object: TROBJTYPE) {
        await checkSystemConnector();
        return systemConnector.removeComments(trkorr, object);
    }

    export async function addToTransportRequest(trkorr: components.TRKORR, content: struct.E071[], lock: boolean): Promise<void> {
        await checkSystemConnector();
        return systemConnector.addToTransportRequest(trkorr, content, lock);
    }

    export async function lockTransportObjs(trkorr: components.TRKORR): Promise<void> {
        await checkSystemConnector();
        return systemConnector.lockTransportObjs(trkorr);
    }

    export async function repositoryEnvironment(objectType: components.SEU_OBJ, objectName: components.SOBJ_NAME): Promise<struct.SENVI[]> {
        await checkSystemConnector();
        return systemConnector.repositoryEnvironment(objectType, objectName);
    }

    export async function deleteTrkorr(trkorr: components.TRKORR): Promise<void> {
        await checkSystemConnector();
        await systemConnector.deleteTrkorr(trkorr);
        await recordTransportEvent(trkorr, 'DELETE');
    }

    export async function releaseTrkorr(trkorr: components.TRKORR, lock: boolean, timeout?: number): Promise<void> {
        await checkSystemConnector();
        await systemConnector.releaseTrkorr(trkorr, lock, timeout);
        await recordTransportEvent(trkorr, 'RELEASE');
    }

    export async function trCopy(from: components.TRKORR, to: components.TRKORR, doc: boolean): Promise<void> {
        await checkSystemConnector();
        return systemConnector.trCopy(from, to, doc);
    }

    export async function getDefaultTransportLayer(): Promise<components.DEVLAYER> {
        await checkSystemConnector();
        return systemConnector.getDefaultTransportLayer();
    }

    export async function tadirInterface(tadir: struct.TADIR): Promise<void> {
        await checkSystemConnector();
        return systemConnector.tadirInterface(tadir);
    }

    export async function forwardTransport(trkorr: components.TRKORR, target: components.TMSSYSNAM, source: components.TMSSYSNAM, importAgain: boolean): Promise<void> {
        await checkSystemConnector();
        await systemConnector.forwardTransport(trkorr, target, source, importAgain);
        await recordTransportEvent(trkorr, 'FORWARD', { target });
    }

    export async function importTransport(trkorr: components.TRKORR, system: components.TMSSYSNAM, test: boolean): Promise<struct.STMS_TP_IMPORT | void> {
        await checkSystemConnector();
        return systemConnector.importTransport(trkorr, system, test);
    }

    export async function importTransportMultiple(trkorr: components.TRKORR[], system: components.TMSSYSNAM, test: boolean): Promise<struct.STMS_TP_IMPORT | void> {
        await checkSystemConnector();
        return systemConnector.importTransportMultiple(trkorr, system, test);
    }

    export async function setInstallDevc(installDevc: struct.ZTRM_INSTALLDEVC[]): Promise<void> {
        await checkSystemConnector();
        return systemConnector.setInstallDevc(installDevc);
    }

    export async function deleteInstallDevc(installDevc: struct.ZTRM_INSTALLDEVC[]): Promise<void> {
        await checkSystemConnector();
        return systemConnector.deleteInstallDevc(installDevc);
    }

    export async function restoreInstallMetadata(data: TrmPackageMetadataRestoreData): Promise<void> {
        await checkSystemConnector();
        return systemConnector.restoreInstallMetadata(data);
    }

    export async function setInstallTransports(packageName: components.ZTRM_PACKAGE_NAME, packageRegistry: components.ZTRM_PACKAGE_REGISTRY, installTr: struct.ZTRM_INSTALLTR[]): Promise<void> {
        await checkSystemConnector();
        return systemConnector.setInstallTransports(packageName, packageRegistry, installTr);
    }

    export async function getObjectsList(): Promise<struct.KO100[]> {
        await checkSystemConnector();
        return systemConnector.getObjectsList();
    }

    export async function renameTransportRequest(trkorr: components.TRKORR, as4text: components.AS4TEXT): Promise<void> {
        await checkSystemConnector();
        return systemConnector.renameTransportRequest(trkorr, as4text);
    }

    export async function addTranslationToTr(trkorr: components.TRKORR, devclassFilter: struct.LXE_TT_PACKG_LINE[]): Promise<void> {
        await checkSystemConnector();
        return systemConnector.addTranslationToTr(trkorr, devclassFilter);
    }

    export async function getFunctionModule(func: components.RS38L_FNAME): Promise<struct.TFDIR> {
        await checkSystemConnector();
        return systemConnector.getFunctionModule(func);
    }

    /** Client the backend works in (where transports are created and changed), with its change and transport setting. */
    export async function getClient(): Promise<struct.T000> {
        await checkSystemConnector();
        return systemConnector.getClient();
    }

    export async function getTransportObjectsBulk(trkorr: components.TRKORR): Promise<struct.TADIR[]> {
        await checkSystemConnector();
        return systemConnector.getTransportObjectsBulk(trkorr);
    }

    export async function getExistingObjects(objects: struct.TADIR[]): Promise<struct.TADIR[]> {
        await checkSystemConnector();
        return systemConnector.getExistingObjects(objects);
    }

    export async function getExistingObjectsBulk(objects: struct.TADIR[]): Promise<struct.TADIR[]> {
        await checkSystemConnector();
        return systemConnector.getExistingObjectsBulk(objects);
    }

    export async function getNamespace(namespace: components.NAMESPACE): Promise<{
        trnspacet: struct.TRNSPACET,
        trnspacett: struct.TRNSPACETT[]
    }> {
        await checkSystemConnector();
        return systemConnector.getNamespace(namespace);
    }

    export async function addNamespace(namespace: components.NAMESPACE, replicense: components.TRNLICENSE, texts: struct.TRNSPACETT[]): Promise<void> {
        await checkSystemConnector();
        return systemConnector.addNamespace(namespace, replicense, texts);
    }

    export async function isTransportLayerExist(devlayer: components.DEVLAYER): Promise<boolean> {
        await checkSystemConnector();
        return systemConnector.isTransportLayerExist(devlayer);
    }

    export async function getTrmServerPackage(): Promise<TrmPackage> {
        await checkSystemConnector();
        return systemConnector.getTrmServerPackage();
    }

    export async function getTrmRestPackage(): Promise<TrmPackage> {
        await checkSystemConnector();
        return systemConnector.getTrmRestPackage();
    }

    export async function deleteTmsTransport(trkorr: components.TRKORR, system: components.TMSSYSNAM): Promise<void> {
        await checkSystemConnector();
        await systemConnector.deleteTmsTransport(trkorr, system);
        await recordTransportEvent(trkorr, 'DEQUEUE', { target: system });
    }

    export async function refreshTransportTmsTxt(trkorr: components.TRKORR): Promise<void> {
        await checkSystemConnector();
        return systemConnector.refreshTransportTmsTxt(trkorr);
    }

    /**
     * Invalidates the table buffer of `tabname` on every application server of the system (trm-server 8.2.0,
     * trm-rest 7.1.0): the next reads go to the database. tp writes the imported rows outside the application
     * server, so a buffered read can return the state before an import until the next buffer synchronization.
     */
    export async function resetTableBuffer(tabname: components.TABNAME): Promise<void> {
        await checkSystemConnector();
        return systemConnector.resetTableBuffer(tabname);
    }

    export async function getDotAbapgit(devclass: components.DEVCLASS): Promise<Buffer> {
        await checkSystemConnector();
        return systemConnector.getDotAbapgit(devclass);
    }

    export async function getAbapgitSource(devclass: components.DEVCLASS): Promise<{ zip: Buffer, objects: struct.ZTY_SER_OBJ[] }> {
        await checkSystemConnector();
        return systemConnector.getAbapgitSource(devclass);
    }

    export async function getTransportEntries(trkorr: components.TRKORR): Promise<TransportEntries> {
        await checkSystemConnector();
        return systemConnector.getTransportEntries(trkorr);
    }

    export async function executePostActivity(data: Buffer, pre?: boolean): Promise<{ messages: struct.SYMSG[], execute?: boolean }> {
        await checkSystemConnector();
        return systemConnector.executePostActivity(data, pre);
    }

    export async function readClassDescriptions(clsname: components.SEOCLSNAME): Promise<struct.SEOCLASSTX[]> {
        await checkSystemConnector();
        return systemConnector.readClassDescriptions(clsname);
    }

    export async function isServerApisAllowed(): Promise<true | ClientError> {
        await checkSystemConnector();
        return systemConnector.isServerApisAllowed();
    }

    export async function changeTrOwner(trkorr: components.TRKORR, owner: components.TR_AS4USER): Promise<void> {
        await checkSystemConnector();
        return systemConnector.changeTrOwner(trkorr, owner);
    }

    export async function getPackageDependencies(devclass: components.DEVCLASS, includeSubPackages: boolean): Promise<PackageDependencies> {
        await checkSystemConnector();
        return systemConnector.getPackageDependencies(devclass, includeSubPackages);
    }

    export async function getObjectDependencies(object: TROBJTYPE, objName: SOBJ_NAME): Promise<ObjectDependencies> {
        await checkSystemConnector();
        return systemConnector.getObjectDependencies(object, objName);
    }

    export async function getTableKeys(tabname: components.TABNAME): Promise<struct.DD03L[]> {
        await checkSystemConnector();
        return systemConnector.getTableKeys(tabname);
    }

    export async function getRootDevclass(devclass: DEVCLASS): Promise<DEVCLASS> {
        await checkSystemConnector();
        return systemConnector.getRootDevclass(devclass);
    }

    export async function createLogPolling(event: components.ZTRM_POLLING_EVENT): Promise<components.ZTRM_POLLING_ID> {
        await checkSystemConnector();
        return systemConnector.createLogPolling(event);
    }

    export async function deleteLogPolling(logID: components.ZTRM_POLLING_ID): Promise<void> {
        await checkSystemConnector();
        return systemConnector.deleteLogPolling(logID);
    }

    export async function readLogPolling(logID: components.ZTRM_POLLING_ID): Promise<components.ZTRM_POLLING_LAST_MSG> {
        await checkSystemConnector();
        return systemConnector.readLogPolling(logID);
    }

    export async function getTransportImportStatus(trkorr: components.TRKORR, system: components.TMSSYSNAM): Promise<struct.TPSTAT> {
        await checkSystemConnector();
        return systemConnector.getTransportImportStatus(trkorr, system);
    }

    export async function getSoftwareComponents(): Promise<struct.CVERS[]> {
        await checkSystemConnector();
        return systemConnector.getSoftwareComponents();
    }

    /**
     * Non-identifying system characteristics, read once and then cached. Never throws.
     * @param missingBackendApis only during a trm-server/trm-rest upgrade: the backend API generations it lacks
     */
    export async function getSystemInfo(missingBackendApis?: TrmBackendApis[]): Promise<SystemInfo> {
        assertSystemConnector();
        return systemConnector.getSystemInfo(missingBackendApis);
    }

    export async function getInstalledProducts(): Promise<struct.PRDVERS[]> {
        await checkSystemConnector();
        return systemConnector.getInstalledProducts();
    }

    export async function getNoteStatus(numm: components.CWBNTNUMM): Promise<{ prstatus?: components.CWBPRSTAT, versno?: components.CWBNTVERS }> {
        await checkSystemConnector();
        return systemConnector.getNoteStatus(numm);
    }

    export async function checkTableCondition(table: components.TABNAME, where: TrmManifestEngineTableCondition[]): Promise<boolean> {
        await checkSystemConnector();
        return systemConnector.checkTableCondition(table, where);
    }

    export async function getTimezone(): Promise<string> {
        await checkSystemConnector();
        return systemConnector.getTimezone();
    }

    export async function getObjectsLocks(objects: struct.TADIR_KEY[]): Promise<struct.ZTRM_OBJ_LOCK[]> {
        await checkSystemConnector();
        return systemConnector.getObjectsLocks(objects);
    }

    export async function updateTrmPackageData(data: TrmPackageUpdateData): Promise<void> {
        await checkSystemConnector();
        return systemConnector.updateTrmPackageData(data);
    }

}

/** Connection of a system connector for the session log: type, connection data, system and user, never logon secrets. */
function describeConnection(connector: ISystemConnector | undefined): string | undefined {
    if (!connector) {
        return undefined;
    }
    const attempt = (fn: () => any): string => {
        try {
            const value = fn();
            return value === undefined || value === null || value === '' ? 'unknown' : (typeof value === 'string' ? value : JSON.stringify(value));
        } catch {
            return 'unknown';
        }
    };
    const type = connector.constructor?.name || 'unknown';
    return `${type} ${attempt(() => redactSecrets(connector.getConnectionData()))}, system ${attempt(() => connector.getDest())}, user ${attempt(() => connector.getLogonUser())}`;
}

// Transport events of TRM actions go to the SAP action log (transaction /ATRM/LOG) through the system connector.
setActionLogWriter({
    logActionStart: (action) => SystemConnector.logActionStart(action),
    logActionEnd: (actionId, status, version) => SystemConnector.logActionEnd(actionId, status, version),
    logTransportEvents: (actionId, events) => SystemConnector.logTransportEvents(actionId, events),
    logActionOutput: (actionId, lines) => SystemConnector.logActionOutput(actionId, lines),
    describeConnection: () => describeConnection(SystemConnector.systemConnector)
});
