import * as components from "./components";
import * as struct from "./struct";
import { IClient } from "./IClient";
import { normalize, summarizeForLog } from "../commons";
import { findNodePackage, getGlobalNodeModulesPaths, Logger } from "trm-commons";
import { RFCClientError, SapMessage, formatSapMessage } from ".";
import * as xml from "xml-js";
import { TrmPackageMetadataRestoreData, TrmPackageUpdateData } from "../systemConnector";
import { TransportEntries } from "./TransportEntries";
import { SystemRuntimeInfo } from "./SystemRuntimeInfo";
import { ActionLockKey } from "./struct/ActionLockKey";
import { ActionLogEvent, ActionLogOutputLine, ActionLogStart, ActionLogStatus } from "./struct/ActionLog";
import { actionLogOutputRow } from "./actionLogOutputRow";
import { actionLogEventRow } from "./actionLogEventRow";
import { logMessageLog, parseMessageLog } from "./messageLog";
import { getErrorMessage } from "../commons/getErrorMessage";
import { normalizeSystemLevel } from "../systemConnector/SystemInfo";

const nodeRfcLib = 'node-rfc';
const connectionCheckTimeoutSeconds = 3;
const openTimeoutSeconds = 5;

// XML 1.0 Char production: https://www.w3.org/TR/REC-xml/#NT-Char
function isXmlChar(codePoint: number): boolean {
    return codePoint === 0x9 || codePoint === 0xa || codePoint === 0xd ||
        (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
        (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
        (codePoint >= 0x10000 && codePoint <= 0x10ffff);
}

// CALL TRANSFORMATION id writes control characters of string fields (e.g. tp output) as character
// references such as &#0;, which XML 1.0 doesn't allow and the XML parser rejects
export function removeInvalidXmlCharReferences(sXml: string): string {
    return sXml.replace(/&#(x[0-9a-fA-F]+|[0-9]+);/g, (reference: string, value: string) => {
        const codePoint = value[0] === 'x' ? parseInt(value.slice(1), 16) : parseInt(value, 10);
        return isXmlChar(codePoint) ? reference : '';
    });
}

// sax errors end with "Line: n\nColumn: n\nChar: c" (0-based line)
export function getXmlErrorContext(sXml: string, message: string): string | undefined {
    const position = /Line: (\d+)\s+Column: (\d+)/.exec(message);
    if (!position) {
        return undefined;
    }
    const line = sXml.split('\n')[parseInt(position[1], 10)];
    if (line === undefined) {
        return undefined;
    }
    const column = parseInt(position[2], 10);
    return JSON.stringify(line.substring(Math.max(0, column - 80), column + 20));
}

/**
 * Loads a node-rfc compatible library (a module exporting the RFC `Client`).
 */
export type RFCLibraryLoader = () => Promise<any>;

export class RFCClient implements IClient {
    public async acquireActionLocks(keys: ActionLockKey[], ownerToken: string, actionName: string): Promise<void> {
        await this._call("/ATRM/ACQUIRE_ACT_LOCKS", {
            owner_token: ownerToken,
            action_name: actionName,
            keys: keys.map(key => ({
                resource_type: key.resourceType,
                resource_hash: key.resourceHash,
                resource_name: key.resourceName
            }))
        });
    }

    public async releaseActionLocks(keys: ActionLockKey[], ownerToken: string): Promise<void> {
        await this._call("/ATRM/RELEASE_ACT_LOCKS", {
            owner_token: ownerToken,
            keys: keys.map(key => ({
                resource_type: key.resourceType,
                resource_hash: key.resourceHash,
                resource_name: key.resourceName
            }))
        });
    }

    public async logActionStart(action: ActionLogStart): Promise<void> {
        await this._call("/ATRM/LOG_ACTION_START", {
            action_id: action.actionId,
            session_id: action.sessionId,
            parent_action_id: action.parentActionId,
            action_name: action.actionName,
            package_name: action.packageName,
            package_registry: action.packageRegistry,
            version: action.version
        });
    }

    public async logActionEnd(actionId: string, status: ActionLogStatus, version?: string): Promise<void> {
        await this._call("/ATRM/LOG_ACTION_END", {
            action_id: actionId,
            status,
            version
        });
    }

    public async logTransportEvents(actionId: string, events: ActionLogEvent[]): Promise<void> {
        await this._call("/ATRM/LOG_TR_EVENTS", {
            action_id: actionId,
            events: events.map(actionLogEventRow)
        });
    }

    public async logActionOutput(actionId: string, lines: ActionLogOutputLine[]): Promise<void> {
        await this._call("/ATRM/LOG_ACTION_OUTPUT", {
            action_id: actionId,
            lines: lines.map(actionLogOutputRow)
        });
    }
    protected _rfcClient: any;
    private _connectionResponseLogged = false;

    constructor(private _rfcClientArgs: any, private _cLangu: string, traceDir?: string, private _globalNodeModulesPath?: string, private _rfcLibraryLoader?: RFCLibraryLoader) {
        try {
            process.env["RFC_TRACE_DIR"] = traceDir || process.cwd();
        } catch (e) {
            //not sure if this could cause an error!
            Logger.warning(`Couldn't set RFC trace!`, true);
            Logger.error(getErrorMessage(e), true);
        }
        Logger.log(`RFC_TRACE_DIR: ${process.env["RFC_TRACE_DIR"]}`, true);
    }

    private async getRfcLibrary(): Promise<any> {
        if (this._rfcLibraryLoader) {
            return this._rfcLibraryLoader();
        }
        const lib = findNodePackage(nodeRfcLib, [], {
            globalNodeModulesPaths: this._globalNodeModulesPath ? [this._globalNodeModulesPath, ...getGlobalNodeModulesPaths({ npm: false })] : undefined
        });
        if (!lib) {
            throw new RFCClientError("ZRFC_LIB_NOT_FOUND", null, null, `${nodeRfcLib} not found. Run command "npm install ${nodeRfcLib} -g" to continue.`);
        }
        Logger.log(`Node RFC lib path: ${lib.location}`, true);
        return import(lib.location);
    }

    private async getRfcClient(): Promise<any> {
        if (!this._rfcClient) {
            this._rfcClient = new (await this.getRfcLibrary()).Client(this._rfcClientArgs);
        }
        return this._rfcClient;
    }

    public async open() {
        try {
            Logger.loading(`Opening RFC connection`, true);
            await this.openWithTimeout(await this.getRfcClient());
            Logger.success(`RFC open`, true);
        } catch (e) {
            throw new RFCClientError("ZNO_CONN", null, e, getErrorMessage(e));
        }
    }

    /**
     * node-rfc has no connect timeout: an unreachable host can hang open() for minutes.
     * On timeout the client is dropped (a later open() starts over) and, should its
     * open() still succeed, that late connection is closed.
     */
    private async openWithTimeout(rfcClient: any): Promise<void> {
        let timer: NodeJS.Timeout;
        let timedOut = false;
        const opening = Promise.resolve(rfcClient.open());
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                timedOut = true;
                if (this._rfcClient === rfcClient) {
                    this._rfcClient = undefined;
                }
                opening.then(() => rfcClient.close()).catch(() => { });
                reject(new Error(`Timed out after ${openTimeoutSeconds} seconds: system not reachable.`));
            }, openTimeoutSeconds * 1000);
        });
        try {
            await Promise.race([opening, timeout]);
        } finally {
            clearTimeout(timer);
            if (!timedOut) {
                timeout.catch(() => { });
            }
        }
    }

    public async close() {
        try {
            Logger.loading(`Closing RFC connection`, true);
            await (await this.getRfcClient()).close();
            Logger.success(`RFC closed`, true);
        } catch (e) {
            throw new RFCClientError("ZNO_CLOSE", null, e, getErrorMessage(e));
        }
    }

    /**
     * Drops the RFC library's cached function and structure metadata, so the next call
     * re-reads each interface from SAP (e.g. after an import changed a function module
     * signature). Only open-rfc offers this: with node-rfc, or before the client exists,
     * it does nothing. Never throws.
     */
    public invalidateMetadata(): void {
        const rfcClient = this._rfcClient;
        if (typeof rfcClient?.invalidateMetadata !== 'function') {
            return;
        }
        try {
            rfcClient.invalidateMetadata();
            Logger.log(`RFC metadata cache invalidated`, true);
        } catch (e) {
            Logger.log(`RFC metadata cache invalidation failed: ${getErrorMessage(e)}`, true);
        }
    }

    public async checkConnection(): Promise<boolean> {
        const result = await this._call("STFC_CONNECTION", { requtext: 'This is TRM' }, connectionCheckTimeoutSeconds);
        if (!this._connectionResponseLogged && result && result.resptext) {
            Logger.log(result.resptext, true);
            this._connectionResponseLogged = true;
        }
        return true;
    }

    private async _call(fm: any, arg?: any, timeout?: number, noErrorParsing?: boolean, retryCount: number = 0): Promise<any> {
        var argNormalized;
        if (arg) {
            var emptyKeys = [];
            argNormalized = normalize(arg, 'upper');
            Object.keys(argNormalized).forEach(key => {
                if (argNormalized[key] === undefined || argNormalized[key] === null) {
                    emptyKeys.push(key);
                }
            });
            emptyKeys.forEach(key => {
                delete argNormalized[key];
            });
        } else {
            argNormalized = {};
        }
        var callOptions = undefined;
        if (timeout) {
            callOptions = {
                timeout
            };
        }
        try {
            Logger.loading(`Executing RFC, FM ${fm}, args ${JSON.stringify(summarizeForLog(argNormalized))}, opts ${JSON.stringify(summarizeForLog(callOptions))}`, true);
            const response = await (await this.getRfcClient()).call(fm, argNormalized, callOptions);
            const responseNormalized = normalize(response);
            if (fm !== "STFC_CONNECTION") {
                Logger.success(`RFC response: ${JSON.stringify(summarizeForLog(responseNormalized))}`, true);
            }
            return responseNormalized;
        } catch (e) {
            if (getErrorMessage(e) === 'device or resource busy: device or resource busy' && retryCount < 10) {
                //node-rfc #327 this issue is not yet solved
                //for the time being try recalling
                Logger.log('device or resource busy, retrying', true);
                await new Promise(res => {
                    setTimeout(res, 1000);
                });
                return this._call(fm, arg, timeout, noErrorParsing, retryCount + 1);
            }
            if (noErrorParsing) {
                throw e;
            } else {
                var message: string;
                var messageError;
                const sapMessage: SapMessage = {
                    no: `${e.abapMsgNumber}`,
                    class: e.abapMsgClass,
                    v1: e.abapMsgV1,
                    v2: e.abapMsgV2,
                    v3: e.abapMsgV3,
                    v4: e.abapMsgV4
                };
                if (sapMessage.no && sapMessage.class) {
                    try {
                        message = await this._getMessage(true, sapMessage);
                    } catch (k) {
                        messageError = k;
                        message = `Couldn't read error message ${e.abapMsgClass} ${e.abapMsgNumber} ${e.abapMsgV1} ${e.abapMsgV2} ${e.abapMsgV3} ${e.abapMsgV4}`;
                    }
                } else {
                    message = getErrorMessage(e);
                }
                var rfcClientError = new RFCClientError(e.key, sapMessage, e, message, fm);
                if (messageError) {
                    rfcClientError.messageError = messageError;
                }
                if (sapMessage.no && sapMessage.class) {
                    rfcClientError.messageLog = await this._getExceptionLog(fm, e.key);
                }
                Logger.log(rfcClientError.toString(), true);
                logMessageLog(rfcClientError);
                throw rfcClientError;
            }
        }
    }

    private async _getExceptionLog(fm: string, exceptionKey: string): Promise<string[] | undefined> {
        //classic RFC exceptions only carry the T100 message: the /ATRM/CX_EXCEPTION log
        //stays in the function group memory of this RFC session and is read with a follow-up call
        if (typeof fm !== 'string' || !fm.startsWith('/ATRM/') || fm === '/ATRM/GET_EXCEPTION_LOG' || exceptionKey === 'TRM_RFC_UNAUTHORIZED') {
            return undefined;
        }
        try {
            const result = await this._call('/ATRM/GET_EXCEPTION_LOG', undefined, undefined, true);
            return parseMessageLog(result?.log);
        } catch (e) {
            //older trm-server releases don't have this function
            Logger.warning(`Couldn't read exception log: ${getErrorMessage(e)}`, true);
            return undefined;
        }
    }

    private async _getMessage(noErrorParsing: boolean, data: SapMessage): Promise<string> {
        var msgnr = data.no;
        while (msgnr.length < 3) {
            msgnr = `0${msgnr}`;
        }
        const aT100: struct.T100[] = await this._readTable(noErrorParsing, 'T100',
            [{ fieldName: 'SPRSL' }, { fieldName: 'ARBGB' }, { fieldName: 'MSGNR' }, { fieldName: 'TEXT' }],
            `SPRSL EQ '${this._cLangu}' AND ARBGB EQ '${data.class}' AND MSGNR EQ '${msgnr}'`
        );
        if (aT100.length === 1 && aT100[0].text) {
            return formatSapMessage(aT100[0].text, data);
        } else {
            throw new RFCClientError("ZMSG_NOT_FOUND", null, null, `Message ${msgnr}, class ${data.class}, lang ${this._cLangu} not found.`);
        }
    }

    public async getMessage(data: SapMessage): Promise<string> {
        return this._getMessage(false, data);
    }

    private async _readTable(noErrorParsing: boolean, tableName: components.TABNAME, fields: struct.RFC_DB_FLD[], options?: string, paging?: { offset: number, limit: number }): Promise<any[]> {
        var sqlOutput = [];
        const delimiter = '|';
        var aOptions: struct.RFC_DB_OPT[] = [];
        tableName = tableName.toUpperCase();
        if (options) {
            //line must not exceede 72 chars length
            //it must not break on an operator
            const aSplit = options.split(/\s+AND\s+/);
            if (aSplit.length > 1) {
                aSplit.forEach((s, i) => {
                    var sText = s.trim();
                    if (i !== 0) {
                        sText = `AND ${sText}`;
                    }
                    aOptions.push({ text: sText });
                })
            } else {
                aOptions = aSplit.map(s => {
                    return {
                        text: s
                    }
                });
            }
            //lines exceeding 72 chars are split on OR operator
            aOptions = aOptions.reduce((acc, o) => {
                if (o.text.length > 72) {
                    o.text.split(/\s+OR\s+/).forEach((s, i) => acc.push({ text: i === 0 ? s.trim() : `OR ${s.trim()}` }));
                } else {
                    acc.push(o);
                }
                return acc;
            }, [] as struct.RFC_DB_OPT[]);
            /*aOptions = (options.match(/.{1,72}/g)).map(s => {
                return {
                    text: s
                }
            }) || [];*/
        }
        try {
            const params: any = {
                query_table: tableName,
                delimiter,
                options: aOptions,
                fields
            };
            if (paging) {
                params.rowskips = paging.offset;
                params.rowcount = paging.limit;
            }
            const result = await this._call("RFC_READ_TABLE", params, undefined, noErrorParsing);
            const data: struct.TAB512[] = result['data'];
            data.forEach(tab512 => {
                var sqlLine: any = {};
                const waSplit = tab512.wa.split(delimiter);
                result.fields.forEach((field, index) => {
                    sqlLine[field.fieldname] = (waSplit[index] || '').trim();
                });
                sqlOutput.push(sqlLine);
            })
            return normalize(sqlOutput);
        } catch (e) {
            if (e.exceptionType === 'TABLE_WITHOUT_DATA') {
                return [];
            } else {
                throw e;
            }
        }
    }

    public async readTable(tableName: components.TABNAME, fields: struct.RFC_DB_FLD[], options?: string, paging?: { offset: number, limit: number }): Promise<any[]> {
        return this._readTable(false, tableName, fields, options, paging);
    }

    public async getFileSystem(): Promise<struct.FILESYS> {
        const result = await this._call("/ATRM/GET_FILE_SYS", {});
        return result['fileSys'];
    }

    public async getDirTrans(): Promise<components.PFEVALUE> {
        const result = await this._call("/ATRM/GET_DIR_TRANS", {});
        return result['dirTrans'];
    }

    public async getBinaryFile(filePath: string): Promise<Buffer> {
        const result = await this._call("/ATRM/GET_BINARY_FILE", {
            file_path: filePath
        });
        return result['file'];
    }

    public async writeBinaryFile(filePath: string, binary: Buffer): Promise<void> {
        await this._call("/ATRM/WRITE_BINARY_FILE", {
            file_path: filePath,
            file: binary
        });
    }

    public async createTocTransport(text: components.AS4TEXT, target: components.TR_TARGET): Promise<components.TRKORR> {
        const result = await this._call("/ATRM/CREATE_TOC", {
            text: text,
            target: target.trim().toUpperCase()
        });
        return result['trkorr'];
    }

    public async createWbTransport(text: components.AS4TEXT, target?: components.TR_TARGET): Promise<components.TRKORR> {
        const result = await this._call("/ATRM/CREATE_IMPORT_TR", {
            text: text,
            target: target ? target.trim().toUpperCase() : ''
        });
        return result['trkorr'];
    }

    public async createCustTransport(text: components.AS4TEXT, target?: components.TR_TARGET): Promise<components.TRKORR> {
        const result = await this._call("/ATRM/CREATE_CUST_TR", {
            text: text,
            target: target ? target.trim().toUpperCase() : ''
        });
        return result['trkorr'];
    }

    public async setTransportDoc(trkorr: components.TRKORR, doc: struct.TLINE[]): Promise<void> {
        await this._call("/ATRM/SET_TRANSPORT_DOC", {
            trkorr: trkorr.trim().toUpperCase(),
            doc: doc
        });
    }

    public async getDevclassObjects(devclass: components.DEVCLASS): Promise<struct.TADIR[]> {
        const result = await this._call("/ATRM/GET_DEVCLASS_OBJS", {
            devclass: devclass.trim().toUpperCase()
        });
        return result['tadir'];
    }

    public async removeComments(trkorr: components.TRKORR, object: components.TROBJTYPE): Promise<void> {
        await this._call("/ATRM/REMOVE_TR_COMMENTS", {
            trkorr: trkorr.trim().toUpperCase(),
            object: object.trim().toUpperCase()
        });
    }

    public async addToTransportRequest(trkorr: components.TRKORR, content: struct.E071[], lock: boolean): Promise<void> {
        await this._call("/ATRM/ADD_OBJS_TR", {
            lock: lock ? 'X' : ' ',
            trkorr: trkorr.trim().toUpperCase(),
            e071: content.map(o => {
                return {
                    PGMID: o.pgmid,
                    OBJECT: o.object,
                    OBJ_NAME: o.objName
                }
            })
        });
    }

    public async lockTransportObjs(trkorr: components.TRKORR): Promise<void> {
        await this._call("/ATRM/LOCK_TRANSPORT_OBJS", {
            trkorr: trkorr.trim().toUpperCase()
        });
    }

    public async repositoryEnvironment(objectType: components.SEU_OBJ, objectName: components.SOBJ_NAME): Promise<struct.SENVI[]> {
        const result = await this._call("REPOSITORY_ENVIRONMENT_RFC", {
            obj_type: objectType.trim().toUpperCase(),
            object_name: objectName.trim().toUpperCase()
        });
        return result['environmentTab'];
    }

    public async deleteTrkorr(trkorr: components.TRKORR): Promise<void> {
        await this._call("/ATRM/DELETE_TRANSPORT", {
            trkorr: trkorr.trim().toUpperCase()
        });
    }

    public async releaseTrkorr(trkorr: components.TRKORR, lock: boolean, timeout?: number): Promise<void> {
        await this._call("/ATRM/RELEASE_TR", {
            trkorr: trkorr.trim().toUpperCase(),
            lock: lock ? 'X' : ' '
        }, timeout);
    }

    public async readTmsQueue(target: components.TMSSYSNAM): Promise<struct.STMSIQREQ[]> {
        const result = await this._call("/ATRM/READ_TMS_QUEUE", {
            target: target
        });
        return result['requests'];
    }

    public async deleteTemporaryPackage(devclass: components.DEVCLASS): Promise<void> {
        await this._call("/ATRM/DELETE_TMP_PACKAGE", {
            devclass: devclass.trim().toUpperCase()
        });
    }

    public async createPackage(scompkdtln: struct.SCOMPKDTLN): Promise<void> {
        await this._call("/ATRM/CREATE_PACKAGE", {
            data: scompkdtln
        });
    }

    public async tdevcInterface(devclass: components.DEVCLASS, parentcl?: components.DEVCLASS, rmParentCl?: boolean, devlayer?: components.DEVLAYER): Promise<void> {
        await this._call("/ATRM/TDEVC_INTERFACE", {
            devclass: devclass.trim().toUpperCase(),
            parentcl: parentcl ? parentcl.trim().toUpperCase() : '',
            rm_parentcl: rmParentCl ? 'X' : ' ',
            devlayer: devlayer ? devlayer.trim().toUpperCase() : ''
        });
    }

    public async getDefaultTransportLayer(): Promise<components.DEVLAYER> {
        const result = await this._call("/ATRM/GET_TRANSPORT_LAYER");
        return result['layer'];
    }

    public async tadirInterface(tadir: struct.TADIR): Promise<void> {
        await this._call("/ATRM/TADIR_INTERFACE", {
            pgmid: tadir.pgmid,
            object: tadir.object,
            obj_name: tadir.objName,
            devclass: tadir.devclass,
            set_genflag: tadir.genflag ? 'X' : ' ',
            srcsystem: tadir.srcsystem
        });
    }

    public async forwardTransport(trkorr: components.TRKORR, target: components.TMSSYSNAM, source: components.TMSSYSNAM, importAgain: boolean = true): Promise<void> {
        await this._call("/ATRM/FORWARD_TR", {
            trkorr: trkorr.trim().toUpperCase(),
            target: target.trim().toUpperCase(),
            source: source.trim().toUpperCase(),
            import_again: importAgain ? 'X' : ' '
        });
    }

    private parseImportTransportResult(data: Buffer | string, resource: string): struct.STMS_TP_IMPORT {
        let sXml: string;
        try {
            if (data === undefined || data === null || data.toString().trim() === '') {
                throw new Error('Empty import result');
            }
            sXml = removeInvalidXmlCharReferences(data.toString());
            const parsed = xml.xml2js(sXml, { compact: true }) as xml.ElementCompact;
            const importResult = parsed['asx:abap'] && parsed['asx:abap']['asx:values'] && parsed['asx:abap']['asx:values']['IMPORT'];
            if (!importResult || !importResult.REQUEST || !importResult.ALERT) {
                throw new Error('Unexpected ABAP XML import result');
            }
            const text = (node: xml.ElementCompact): string => node && node['_text'] !== undefined ? String(node['_text']) : '';
            const tableRows = (node: xml.ElementCompact, rowName: string): xml.ElementCompact[] => {
                const rows = node && node[rowName];
                if (!rows) {
                    return [];
                }
                return Array.isArray(rows) ? rows : [rows];
            };

            return {
                request: {
                    trkorr: text(importResult.REQUEST.TRKORR),
                    tarcli: text(importResult.REQUEST.TARCLI),
                    project: text(importResult.REQUEST.PROJECT),
                    preflg: text(importResult.REQUEST.PREFLG),
                    owner: text(importResult.REQUEST.OWNER)
                },
                tpRetCode: text(importResult.TP_RET_CODE),
                tpAlog: text(importResult.TP_ALOG),
                tpSlog: text(importResult.TP_SLOG),
                tpPid: text(importResult.TP_PID),
                tpStdout: tableRows(importResult.TP_STDOUT, 'TPSTDOUT').map(item => ({
                    line: text(item.LINE)
                })),
                tpLogptr: tableRows(importResult.TP_LOGPTR, 'TPLOGPTR').map(item => ({
                    trkorr: text(item.TRKORR),
                    owner: text(item.OWNER),
                    sysname: text(item.SYSNAME),
                    step: text(item.STEP),
                    retcode: text(item.RETCODE),
                    logdate: text(item.LOGDATE),
                    logtime: text(item.LOGTIME),
                    osuser: text(item.OSUSER),
                    hostname: text(item.HOSTNAME),
                    client: text(item.CLIENT)
                })),
                alert: {
                    id: text(importResult.ALERT.ID),
                    domnam: text(importResult.ALERT.DOMNAM),
                    sysnam: text(importResult.ALERT.SYSNAM),
                    client: text(importResult.ALERT.CLIENT),
                    service: text(importResult.ALERT.SERVICE),
                    function: text(importResult.ALERT.FUNCTION),
                    error: text(importResult.ALERT.ERROR),
                    severity: text(importResult.ALERT.SEVERITY),
                    text: text(importResult.ALERT.TEXT),
                    msgid: text(importResult.ALERT.MSGID),
                    msgty: text(importResult.ALERT.MSGTY),
                    msgno: text(importResult.ALERT.MSGNO),
                    msgv1: text(importResult.ALERT.MSGV1),
                    msgv2: text(importResult.ALERT.MSGV2),
                    msgv3: text(importResult.ALERT.MSGV3),
                    msgv4: text(importResult.ALERT.MSGV4),
                    methodptr: text(importResult.ALERT.METHODPTR),
                    properties: text(importResult.ALERT.PROPERTIES)
                }
            };
        } catch (error) {
            if (error instanceof RFCClientError) {
                throw error;
            }
            const near = sXml ? getXmlErrorContext(sXml, getErrorMessage(error)) : undefined;
            throw new RFCClientError("ZPARSE_API_DATA", null, error, `Can't parse import result: ${getErrorMessage(error)}${near ? `\nNear: ${near}` : ''}`, resource);
        }
    }

    public async importTransport(trkorr: components.TRKORR, system: components.TMSSYSNAM, test: boolean): Promise<struct.STMS_TP_IMPORT | void> {
        // TEST is only sent for a test import: releases before trm-server 7 have no such parameter, and
        // their RFC metadata stays cached in this process even after a newer release is imported
        const result = await this._call("/ATRM/IMPORT_TR", {
            system: system.trim().toUpperCase(),
            trkorr: trkorr.trim().toUpperCase(),
            ...(test ? { test: 'X' } : {})
        });
        if (result && result.testResult) {
            return this.parseImportTransportResult(result['testResult'], '/ATRM/IMPORT_TR');
        }
    }

    public async importTransportMultiple(trkorr: components.TRKORR[], system: components.TMSSYSNAM, test: boolean): Promise<struct.STMS_TP_IMPORT | void> {
        const result = await this._call("/ATRM/IMPORT_TR_MULTIPLE", {
            system: system.trim().toUpperCase(),
            trkorr: trkorr.map(value => value.trim().toUpperCase()),
            test: test ? 'X' : ' '
        });
        if (result && result.testResult) {
            return this.parseImportTransportResult(result['testResult'], '/ATRM/IMPORT_TR_MULTIPLE');
        }
    }

    public async setInstallDevc(installDevc: struct.ZTRM_INSTALLDEVC[]): Promise<void> {
        await this._call("/ATRM/SET_INSTALL_DEVC", {
            installdevc: installDevc
        });
    }

    public async deleteInstallDevc(installDevc: struct.ZTRM_INSTALLDEVC[]): Promise<void> {
        await this._call("/ATRM/DELETE_INSTALL_DEVC", {
            installdevc: installDevc
        });
    }

    public async restoreInstallMetadata(data: TrmPackageMetadataRestoreData): Promise<void> {
        await this._call("/ATRM/SET_INSTALL_DEVC", {
            package: data.package,
            package_exists: data.packageExists ? 'X' : ' ',
            installdevc: data.installDevc,
            installtr: data.installTr || []
        });
    }

    public async setInstallTransports(packageName: components.ZTRM_PACKAGE_NAME, packageRegistry: components.ZTRM_PACKAGE_REGISTRY, installTr: struct.ZTRM_INSTALLTR[]): Promise<void> {
        await this._call("/ATRM/SET_INSTALL_TR", {
            package_name: packageName,
            package_registry: packageRegistry,
            installtr: installTr
        });
    }

    public async getObjectsList(): Promise<struct.KO100[]> {
        const result = await this._call("/ATRM/LIST_OBJECT_TYPES");
        return result['objectText'];
    }

    public async getDest(): Promise<components.SYSYSID> {
        try {
            const result = await this._call("/ATRM/GET_DEST");
            return result['dest'];
        } catch (e) {
            //trm-server not installed, outdated or not authorized: read the system ID with the standard RFC
            if (e instanceof RFCClientError && (e.exceptionType === 'FU_NOT_FOUND' || e.exceptionType === 'TRM_RFC_UNAUTHORIZED')) {
                return (await this.getSystemRuntimeInfo()).dest;
            }
            throw e;
        }
    }

    /** System ID, database system and kernel release, from the standard RFC_SYSTEM_INFO. */
    public async getSystemRuntimeInfo(): Promise<SystemRuntimeInfo> {
        const result = await this._call("RFC_SYSTEM_INFO");
        return {
            dest: result['rfcsiExport']?.['rfcsysid'],
            dbSystem: normalizeSystemLevel(result['rfcsiExport']?.['rfcdbsys']),
            kernelRelease: normalizeSystemLevel(result['rfcsiExport']?.['rfckernrl'])
        };
    }

    public async getTrmServerVersion(): Promise<string> {
        const result = await this._call("/ATRM/VERSION");
        return result['version'];
    }

    public async getTrmRestVersion(): Promise<string> {
        const result = await this._call("/ATRM/VERSION");
        return result['rest'];
    }

    public async trmServerPing(): Promise<string> {
        const result = await this._call("/ATRM/PING");
        return result['return'];
    }

    /** HTTP base URL (protocol://host:port[/service]) of the system, optionally with an ICF service path appended. RFC only: there is no REST equivalent. */
    public async getHttpBaseUrl(service?: string): Promise<string> {
        const result = await this._call("/ATRM/GET_HTTP_BASE_URL", {
            service: service
        });
        return result['baseUrl'];
    }

    public async renameTransportRequest(trkorr: components.TRKORR, as4text: components.AS4TEXT): Promise<void> {
        await this._call("/ATRM/RENAME_TRANSPORT_REQUEST", {
            trkorr: trkorr.trim().toUpperCase(),
            as4text: as4text
        });
    }

    public async addTranslationToTr(trkorr: components.TRKORR, devclassFilter: struct.LXE_TT_PACKG_LINE[]): Promise<void> {
        await this._call("/ATRM/ADD_LANG_TR", {
            trkorr: trkorr,
            devclass: devclassFilter
        });
    }

    public async trCopy(from: components.TRKORR, to: components.TRKORR, doc: boolean = false): Promise<void> {
        await this._call("/ATRM/TR_COPY", {
            from: from,
            to: to,
            doc: doc ? 'X' : ' '
        });
    }

    public async addNamespace(namespace: components.NAMESPACE, replicense: components.TRNLICENSE, texts: struct.TRNSPACETT[]): Promise<void> {
        await this._call("/ATRM/ADD_NAMESPACE", {
            namespace: namespace,
            replicense: replicense,
            texts: texts
        });
    }

    public async deleteTmsTransport(trkorr: components.TRKORR, system: components.TMSSYSNAM): Promise<void> {
        await this._call("/ATRM/DEL_TRANSPORT_TMS", {
            trkorr: trkorr.trim().toUpperCase(),
            system: system.trim().toUpperCase()
        });
    }

    public async refreshTransportTmsTxt(trkorr: components.TRKORR): Promise<void> {
        await this._call("/ATRM/REFRESH_TR_TMS_TXT", {
            trkorr: trkorr
        });
    }

    public async resetTableBuffer(tabname: components.TABNAME): Promise<void> {
        await this._call("/ATRM/RESET_TABLE_BUFFER", {
            tabname: tabname.trim().toUpperCase()
        });
    }

    public async getDotAbapgit(devclass: components.DEVCLASS): Promise<Buffer> {
        const result = await this._call("/ATRM/GET_DOT_ABAPGIT", {
            devclass: devclass
        });
        return result['dotAbapgit'];
    }

    public async getAbapgitSource(devclass: components.DEVCLASS): Promise<{ zip: Buffer, objects: struct.ZTY_SER_OBJ[] }> {
        const result = await this._call("/ATRM/GET_ABAPGIT_SOURCE", {
            devclass: devclass
        });
        try {
            if (!Buffer.isBuffer(result['zip']) || result['objects'] === undefined || result['objects'] === null) {
                throw new Error('Missing zip or objects payload');
            }
            const sXml = result['objects'].toString().replace(/&/g, "&amp;").replace(/-/g, "&#45;");
            const oAbapXml = xml.xml2js(sXml, { compact: true }) as xml.ElementCompact;
            const objectItems = oAbapXml['asx:abap'] && oAbapXml['asx:abap']['asx:values'] && oAbapXml['asx:abap']['asx:values']['OBJECTS'] && oAbapXml['asx:abap']['asx:values']['OBJECTS'].item;
            const items: xml.ElementCompact[] = objectItems ? (Array.isArray(objectItems) ? objectItems : [objectItems]) : [];
            const text = (node: xml.ElementCompact): string => node && node['_text'] !== undefined ? String(node['_text']) : '';
            return {
                zip: result['zip'],
                objects: items.map(o => ({
                    pgmid: text(o['PGMID']),
                    object: text(o['OBJECT']),
                    objName: text(o['OBJ_NAME']),
                    fullPath: text(o['FULL_PATH'])
                }))
            };
        } catch (error) {
            throw new RFCClientError("ZPARSE_API_DATA", null, error, `Can't parse API data: ${getErrorMessage(error)}`, "/ATRM/GET_ABAPGIT_SOURCE");
        }
    }

    public async getTransportEntries(trkorr: components.TRKORR): Promise<TransportEntries> {
        const result = await this._call("/ATRM/GET_TRANSPORT_ENTRIES", { trkorr });
        try {
            if (!Buffer.isBuffer(result['entries'])) {
                throw new Error('Missing entries payload');
            }
            const parsed = xml.xml2js(result['entries'].toString().replace(/&/g, "&amp;").replace(/-/g, "&#45;"), { compact: true }) as xml.ElementCompact;
            const root = parsed['asx:abap']?.['asx:values']?.['ENTRIES'];
            // asXML names table rows after the DDIC row type (e.g. <E071><E071>...), or <item> when it has none
            const rows = (name: string): Record<string, string>[] => {
                const table: xml.ElementCompact = root?.[name] || {};
                const rowName = Object.keys(table).find(key => !key.startsWith('_'));
                const value = rowName ? table[rowName] : undefined;
                const items: xml.ElementCompact[] = value ? (Array.isArray(value) ? value : [value]) : [];
                return items.map(item => Object.fromEntries(Object.entries(item).map(([key, node]: [string, xml.ElementCompact]) => [key, node?._text === undefined ? '' : String(node._text)])));
            };
            return normalize({
                e071: rows('E071'),
                tdevc: rows('TDEVC'),
                tdevct: rows('TDEVCT'),
                tadir: rows('TADIR')
            }) as TransportEntries;
        } catch (error) {
            throw new RFCClientError("ZPARSE_API_DATA", null, error, `Can't parse API data: ${getErrorMessage(error)}`, "/ATRM/GET_TRANSPORT_ENTRIES");
        }
    }

    public async executePostActivity(data: Buffer, pre?: boolean): Promise<{ messages: struct.SYMSG[], execute?: boolean }> {
        const result = await this._call("/ATRM/EXECUTE_POST_ACTIVITY", {
            data: data,
            pre: pre ? 'X' : ''
        });
        return {
            messages: result['messages'],
            execute: result['execute'] === 'X'
        };
    }

    public async getInstalledPackagesBackend(filter?: { name: string, registry: string }): Promise<struct.ZTRM_PACKAGE[]> {
        const result = await this._call("/ATRM/GET_INSTALLED_PACKAGES", filter ? {
            package_name: filter.name,
            package_registry: filter.registry
        } : undefined);
        return result['packages'].map(o => {
            return {
                ...o, ...{
                    manifest: o.manifest.toString()
                }
            };
        });
    }

    public async isServerApisAllowed(): Promise<true | RFCClientError> {
        try {
            await this._call("/ATRM/CHECK_AUTH");
            return true;
        } catch (e) {
            // Only a SAP error is an authorization result: anything else (e.g. a timeout) is rethrown.
            if (e instanceof RFCClientError) {
                return e;
            }
            throw e;
        }
    }


    public async changeTrOwner(trkorr: components.TRKORR, owner: components.TR_AS4USER): Promise<void> {
        await this._call("/ATRM/CHANGE_TR_OWNER", {
            trkorr: trkorr,
            new_owner: owner
        });
    }

    public async getPackageDependencies(devclass: components.DEVCLASS, includeSubPackages: boolean, logId?: components.ZTRM_POLLING_ID): Promise<struct.ZTRM_OBJECT_DEPENDENCIES[]> {
        const result = await this._call("/ATRM/GET_DEPENDENCIES", {
            devclass: devclass,
            incl_sub: includeSubPackages ? 'X' : ' ',
            log_id: logId
        });
        return result['dependencies'];
    }

    public async getObjectDependenciesInternal(object: components.TROBJTYPE, objName: components.SOBJ_NAME): Promise<struct.ZTRM_OBJECT_DEPENDENCY[]> {
        const result = await this._call("/ATRM/GET_DEPENDENCIES_SINGLE", {
            object: {
                object,
                obj_name: objName
            }
        });
        return result['dependencies'];
    }

    public async createLogPolling(event: components.ZTRM_POLLING_EVENT): Promise<components.ZTRM_POLLING_ID> {
        const result = await this._call("/ATRM/CREATE_LOG_POLLING", {
            event: event
        });
        return result['id'];
    }

    public async deleteLogPolling(logID: components.ZTRM_POLLING_ID): Promise<void> {
        await this._call("/ATRM/DELETE_LOG_POLLING", {
            id: logID
        });
    }

    public async readLogPolling(logID: components.ZTRM_POLLING_ID): Promise<components.ZTRM_POLLING_LAST_MSG> {
        const result = await this._call("/ATRM/READ_LOG_POLLING", {
            id: logID
        });
        return result['log'];
    }

    public async getTransportImportStatus(trkorr: components.TRKORR, system: components.TMSSYSNAM): Promise<struct.TPSTAT> {
        const result = await this._call("/ATRM/GET_TR_IMPORT_STATUS", {
            trkorr: trkorr,
            system: system
        });
        return result['status'];
    }

    public async getObjectsLocks(objects: struct.TADIR_KEY[]): Promise<struct.ZTRM_OBJ_LOCK[]> {
        const result = await this._call("/ATRM/GET_OBJS_LOCKS", {
            objects
        });
        return result['locks'];
    }

    public async updateTrmPackageData(data: TrmPackageUpdateData): Promise<void> {
        await this._call("/ATRM/UPDATE_TRM_PACKAGE_DATA", {
            data
        });
    }

    public async getTransportTargets(): Promise<components.TARSYSTEM[]> {
        const result = await this._call("/ATRM/GET_TR_TARGETS");
        return result['targets'];
    }

    public async getClient(): Promise<struct.T000> {
        const result = await this._call("/ATRM/GET_CLIENT");
        return {
            mandt: result['client'],
            cccoractiv: result['cccoractiv'] || ''
        };
    }

    public async getTransportLayers(target: components.TARSYSTEM): Promise<components.DEVLAYER[]> {
        const result = await this._call("/ATRM/GET_TRANSPORT_LAYERS", {
            target: target.trim().toUpperCase()
        });
        return (result['layers'] || []).map((layer: components.DEVLAYER) => layer.trim());
    }

}
