import { Logger } from "trm-commons";
import { ClientError, RFCClient, RFCClientError, SapMessage, TransportEntries } from "../client";
import { DEVCLASS } from "../client/components";
import { TADIR } from "../client/struct";
import { RFCConnection } from "./RFCConnection";
import { Login } from "../client/Login";
import { ISystemConnector, TrmPackageMetadataRestoreData, TrmPackageUpdateData } from "./ISystemConnector";
import * as components from "../client/components";
import * as struct from "../client/struct";
import { SystemConnectorBase } from "./SystemConnectorBase";
import { SystemConnectorSupportedBulk } from "./SystemConnectorSupportedBulk";
import { ActionLockKey, ActionLogEvent, ActionLogOutputLine, ActionLogStart, ActionLogStatus } from "./ActionLock";
import type { SystemInfo } from "./SystemInfo";

export class RFCSystemConnector extends SystemConnectorBase implements ISystemConnector {
    public acquireActionLocks(keys: ActionLockKey[], ownerToken: string, actionName: string): Promise<void> {
        return this._client.acquireActionLocks(keys, ownerToken, actionName);
    }

    public releaseActionLocks(keys: ActionLockKey[], ownerToken: string): Promise<void> {
        return this._client.releaseActionLocks(keys, ownerToken);
    }

    public logActionStart(action: ActionLogStart): Promise<void> {
        return this._client.logActionStart(action);
    }

    public logActionEnd(actionId: string, status: ActionLogStatus, version?: string): Promise<void> {
        return this._client.logActionEnd(actionId, status, version);
    }

    public logTransportEvents(actionId: string, events: ActionLogEvent[]): Promise<void> {
        return this._client.logTransportEvents(actionId, events);
    }

    public logActionOutput(actionId: string, lines: ActionLogOutputLine[]): Promise<void> {
        return this._client.logActionOutput(actionId, lines);
    }
    private _dest: components.SYSYSID;
    private _lang: string;
    private _user: string;
    protected _client: RFCClient;
    private _isServerApisAllowed?: true;

    supportedBulk: SystemConnectorSupportedBulk = {
        getTransportObjects: false,
        getExistingObjects: false
    };
    isStateless: boolean = false;

    constructor(private _connection: RFCConnection, private _login: Login, private _traceDir?: string, private _globalNodeModulesPath?: string) {
        super();
        this._login.user = this._login.user.toUpperCase();
        this._lang = this._login.lang;
        this._user = this._login.user;
        //a blank SAProuter (e.g. " " placeholder) means no SAProuter
        if (typeof this._connection.saprouter === 'string') {
            this._connection.saprouter = this._connection.saprouter.trim();
        }
        if (!this._connection.saprouter) {
            delete this._connection.saprouter;
        }
        this._client = this.createClient({ ...this._connection, ...this._login }, this._lang[0], this._traceDir, this._globalNodeModulesPath);
    }

    protected createClient(rfcClientArgs: RFCConnection & Login, cLangu: string, traceDir?: string, globalNodeModulesPath?: string): RFCClient {
        return new RFCClient(rfcClientArgs, cLangu, traceDir, globalNodeModulesPath);
    }

    public getNewConnection(): ISystemConnector {
        const connector = new (this.constructor as typeof RFCSystemConnector)(this._connection, this._login, this._traceDir, this._globalNodeModulesPath);
        connector._dest = this._dest;
        return connector;
    }

    protected getSysname(): string {
        return this.getDest();
    }

    /**
     * System ID, read from the system on connect.
     */
    public getDest(): components.SYSYSID {
        if (!this._dest) {
            throw new Error(`System ID not available: connect to the system first.`);
        }
        return this._dest;
    }

    protected getLangu(c: boolean): string {
        return this.getLogonLanguage(c);
    }

    public getLogonLanguage(c: boolean = false): string {
        if (c) {
            return this._lang[0];
        } else {
            return this._lang;
        }
    }

    protected async readTable(tableName: components.TABNAME, fields: struct.RFC_DB_FLD[], options?: string, paging?: { offset: number, limit: number }): Promise<any[]> {
        return this._client.readTable(tableName, fields, options, paging);
    }

    protected async getTrmServerVersion(): Promise<string> {
        return this._client.getTrmServerVersion();
    }

    protected async getTrmRestVersion(): Promise<string> {
        return this._client.getTrmRestVersion();
    }

    protected async listDevclassObjects(devclass: DEVCLASS): Promise<TADIR[]> {
        return this._client.getDevclassObjects(devclass);
    }

    protected async tdevcInterface(devclass: components.DEVCLASS, parentcl?: components.DEVCLASS, rmParentCl?: boolean, devlayer?: components.DEVLAYER): Promise<void> {
        return this._client.tdevcInterface(devclass, parentcl, rmParentCl, devlayer);
    }

    protected getInstalledPackagesBackend(filter?: { name: string, registry: string }): Promise<struct.ZTRM_PACKAGE[]> {
        return this._client.getInstalledPackagesBackend(filter);
    }

    protected getPackageDependenciesInternal(devclass: DEVCLASS, includeSubPackages: boolean, logId?: components.ZTRM_POLLING_ID): Promise<struct.ZTRM_OBJECT_DEPENDENCIES[]> {
        return this._client.getPackageDependencies(devclass, includeSubPackages, logId);
    }

    protected getObjectDependenciesInternal(object: components.TROBJTYPE, objName: components.SOBJ_NAME): Promise<struct.ZTRM_OBJECT_DEPENDENCY[]> {
        return this._client.getObjectDependenciesInternal(object, objName);
    }

    // RFC_SYSTEM_INFO is a standard RFC: it doesn't depend on the backend
    protected async getSystemRuntimeInfo(): Promise<Pick<SystemInfo, 'dbSystem' | 'kernelRelease'>> {
        const { dbSystem, kernelRelease } = await this._client.getSystemRuntimeInfo();
        return { dbSystem, kernelRelease };
    }

    public getConnectionData(): RFCConnection {
        return this._connection;
    }

    public getLogonUser(): string {
        return this._user;
    }

    private getConnectionLabel(): string {
        if (this._connection.saprouter) {
            return `${this._connection.ashost} thru ${this._connection.saprouter}`;
        }
        return this._connection.ashost;
    }

    public async connect(silent: boolean = false): Promise<void> {
        Logger.loading(`Connecting to ${this.getConnectionLabel()}...`, silent);
        try {
            await this._client.open();
            this._dest = await this._client.getDest();
            Logger.success(`Connected to ${this.getDest()} as ${this._user}.`, silent);
        } catch (e) {
            Logger.error(`Connection to ${this.getConnectionLabel()} as ${this._user} failed.`, silent);
            throw e;
        }
    }

    public async closeConnection(): Promise<void> {
        await this._client.close();
    }

    public async checkConnection(): Promise<boolean> {
        return this._client.checkConnection();
    }

    public invalidateMetadata(): void {
        this._client.invalidateMetadata();
    }

    public async ping(): Promise<string> {
        return this._client.trmServerPing();
    }

    /** HTTP base URL (protocol://host:port[/service]) of the system, optionally with an ICF service path appended. RFC only: there is no REST equivalent. */
    public async getHttpBaseUrl(service?: string): Promise<string> {
        return this._client.getHttpBaseUrl(service);
    }

    public async getFileSystem(): Promise<struct.FILESYS> {
        return this._client.getFileSystem();
    }

    public async getDirTrans(): Promise<components.PFEVALUE> {
        return this._client.getDirTrans();
    }

    public async getBinaryFile(filePath: string): Promise<Buffer> {
        return this._client.getBinaryFile(filePath);
    }

    public async writeBinaryFile(filePath: string, binary: Buffer): Promise<void> {
        return this._client.writeBinaryFile(filePath, binary);
    }

    public async createTocTransport(text: components.AS4TEXT, target: components.TR_TARGET): Promise<components.TRKORR> {
        return this._client.createTocTransport(text, target);
    }

    public async createWbTransport(text: components.AS4TEXT, target?: components.TR_TARGET): Promise<components.TRKORR> {
        return this._client.createWbTransport(text, target);
    }

    public async createCustTransport(text: components.AS4TEXT, target?: components.TR_TARGET): Promise<components.TRKORR> {
        return this._client.createCustTransport(text, target);
    }

    public async setTransportDoc(trkorr: components.TRKORR, doc: struct.TLINE[]): Promise<void> {
        return this._client.setTransportDoc(trkorr, doc);
    }

    public async removeComments(trkorr: components.TRKORR, object: components.TROBJTYPE): Promise<void> {
        return this._client.removeComments(trkorr, object);
    }

    public async addToTransportRequest(trkorr: components.TRKORR, content: struct.E071[], lock: boolean): Promise<void> {
        return this._client.addToTransportRequest(trkorr, content, lock);
    }

    public async lockTransportObjs(trkorr: components.TRKORR): Promise<void> {
        return this._client.lockTransportObjs(trkorr);
    }

    public async repositoryEnvironment(objectType: components.SEU_OBJ, objectName: components.SOBJ_NAME): Promise<struct.SENVI[]> {
        return this._client.repositoryEnvironment(objectType, objectName);
    }

    public async deleteTrkorr(trkorr: components.TRKORR): Promise<void> {
        return this._client.deleteTrkorr(trkorr);
    }

    public async releaseTrkorr(trkorr: components.TRKORR, lock: boolean, timeout?: number): Promise<void> {
        return this._client.releaseTrkorr(trkorr, lock, timeout);
    }

    public async readTmsQueue(target: components.TMSSYSNAM): Promise<struct.STMSIQREQ[]> {
        return this._client.readTmsQueue(target);
    }

    public async deleteTemporaryPackage(devclass: components.DEVCLASS): Promise<void> {
        return this._client.deleteTemporaryPackage(devclass);
    }

    public async createPackage(scompkdtln: struct.SCOMPKDTLN): Promise<void> {
        return this._client.createPackage(scompkdtln);
    }

    public async getDefaultTransportLayer(): Promise<components.DEVLAYER> {
        return this._client.getDefaultTransportLayer();
    }

    public async tadirInterface(tadir: struct.TADIR): Promise<void> {
        return this._client.tadirInterface(tadir);
    }

    public async forwardTransport(trkorr: components.TRKORR, target: components.TMSSYSNAM, source: components.TMSSYSNAM, importAgain: boolean): Promise<void> {
        return this._client.forwardTransport(trkorr, target, source, importAgain);
    }

    public async importTransport(trkorr: components.TRKORR, system: components.TMSSYSNAM, test: boolean): Promise<struct.STMS_TP_IMPORT | void> {
        return this._client.importTransport(trkorr, system, test);
    }

    public async importTransportMultiple(trkorr: components.TRKORR[], system: components.TMSSYSNAM, test: boolean): Promise<struct.STMS_TP_IMPORT | void> {
        return this._client.importTransportMultiple(trkorr, system, test);
    }

    public async setInstallDevc(installDevc: struct.ZTRM_INSTALLDEVC[]): Promise<void> {
        return this._client.setInstallDevc(installDevc);
    }

    public async deleteInstallDevc(installDevc: struct.ZTRM_INSTALLDEVC[]): Promise<void> {
        return this._client.deleteInstallDevc(installDevc);
    }

    public async restoreInstallMetadata(data: TrmPackageMetadataRestoreData): Promise<void> {
        return this._client.restoreInstallMetadata(data);
    }

    public async setInstallTransports(packageName: components.ZTRM_PACKAGE_NAME, packageRegistry: components.ZTRM_PACKAGE_REGISTRY, installTr: struct.ZTRM_INSTALLTR[]): Promise<void> {
        return this._client.setInstallTransports(packageName, packageRegistry, installTr);
    }

    public async getObjectsList(): Promise<struct.KO100[]> {
        return this._client.getObjectsList();
    }

    public async renameTransportRequest(trkorr: components.TRKORR, as4text: components.AS4TEXT): Promise<void> {
        return this._client.renameTransportRequest(trkorr, as4text);
    }

    public async addTranslationToTr(trkorr: components.TRKORR, devclassFilter: struct.LXE_TT_PACKG_LINE[]): Promise<void> {
        return this._client.addTranslationToTr(trkorr, devclassFilter);
    }

    public async trCopy(from: components.TRKORR, to: components.TRKORR, doc: boolean): Promise<void> {
        return this._client.trCopy(from, to, doc);
    }

    public async addNamespace(namespace: components.NAMESPACE, replicense: components.TRNLICENSE, texts: struct.TRNSPACETT[]): Promise<void> {
        return this._client.addNamespace(namespace, replicense, texts);
    }

    public async getMessage(data: SapMessage): Promise<string> {
        return this._client.getMessage(data);
    }

    public async deleteTmsTransport(trkorr: components.TRKORR, system: components.TMSSYSNAM): Promise<void> {
        return this._client.deleteTmsTransport(trkorr, system);
    }

    public async refreshTransportTmsTxt(trkorr: components.TRKORR): Promise<void> {
        return this._client.refreshTransportTmsTxt(trkorr);
    }

    public async resetTableBuffer(tabname: components.TABNAME): Promise<void> {
        return this._client.resetTableBuffer(tabname);
    }

    public async getDotAbapgit(devclass: components.DEVCLASS): Promise<Buffer> {
        return this._client.getDotAbapgit(devclass);
    }

    public async getAbapgitSource(devclass: components.DEVCLASS): Promise<{ zip: Buffer, objects: struct.ZTY_SER_OBJ[] }> {
        return this._client.getAbapgitSource(devclass);
    }

    public async getTransportEntries(trkorr: components.TRKORR): Promise<TransportEntries> {
        return this._client.getTransportEntries(trkorr);
    }

    public async executePostActivity(data: Buffer, pre?: boolean): Promise<{ messages: struct.SYMSG[], execute?: boolean }> {
        return this._client.executePostActivity(data, pre);
    }

    public async isServerApisAllowed(): Promise<true | ClientError> {
        if (this._isServerApisAllowed) {
            return this._isServerApisAllowed;
        }
        // Only a granted authorization is cached: a denial may be transient and is checked again.
        const auth = await this._client.isServerApisAllowed();
        if (auth === true) {
            this._isServerApisAllowed = auth;
        }
        return auth;
    }

    public async changeTrOwner(trkorr: components.TRKORR, owner: components.TR_AS4USER): Promise<void> {
        return this._client.changeTrOwner(trkorr, owner);
    }

    public async createLogPolling(event: components.ZTRM_POLLING_EVENT): Promise<components.ZTRM_POLLING_ID> {
        return this._client.createLogPolling(event);
    }

    public async deleteLogPolling(logID: components.ZTRM_POLLING_ID): Promise<void> {
        return this._client.deleteLogPolling(logID);
    }

    public async readLogPolling(logID: components.ZTRM_POLLING_ID): Promise<components.ZTRM_POLLING_LAST_MSG> {
        return this._client.readLogPolling(logID);
    }

    public async getTransportImportStatus(trkorr: components.TRKORR, system: components.TMSSYSNAM): Promise<struct.TPSTAT> {
        return this._client.getTransportImportStatus(trkorr, system);
    }

    public async getObjectsLocks(objects: struct.TADIR_KEY[]): Promise<struct.ZTRM_OBJ_LOCK[]> {
        return this._client.getObjectsLocks(objects);
    }

    public async updateTrmPackageData(data: TrmPackageUpdateData): Promise<void> {
        return this._client.updateTrmPackageData(data);
    }

    public async getTransportTargets(): Promise<components.TARSYSTEM[]> {
        return this._client.getTransportTargets();
    }

    public async getClient(): Promise<struct.T000> {
        return this._client.getClient();
    }

    public async getTransportLayers(target: components.TARSYSTEM): Promise<components.DEVLAYER[]> {
        return this._client.getTransportLayers(target);
    }

}
