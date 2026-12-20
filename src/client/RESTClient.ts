import * as components from "./components";
import * as struct from "./struct";
import { IClient } from "./IClient";
import { getAxiosInstance, normalize } from "../commons";
import { AxiosInstance, AxiosResponse } from "axios";
import * as FormData from "form-data";
import { Logger } from "trm-commons";
import { Login, RESTClientError, SapMessage, formatSapMessage } from ".";
import { parse as parseMultipart } from "parse-multipart-data";
import { TrmPackageMetadataRestoreData, TrmPackageUpdateData } from "../systemConnector";
import { TransportEntries } from "./TransportEntries";
import { SystemRuntimeInfo } from "./SystemRuntimeInfo";
import { normalizeSystemLevel } from "../systemConnector/SystemInfo";
import { ActionLockKey } from "./struct/ActionLockKey";
import { ActionLogEvent, ActionLogOutputLine, ActionLogStart, ActionLogStatus } from "./struct/ActionLog";
import { actionLogOutputRow } from "./actionLogOutputRow";
import { actionLogEventRow } from "./actionLogEventRow";
import { logMessageLog, parseMessageLog } from "./messageLog";
import { Agent as HttpsAgent } from "https";
import { getErrorMessage } from "../commons/getErrorMessage";

const AXIOS_CTX = "RestServer";
// Same bounds as RFCClient: only reaching the system is time-limited. A call waits for its answer however long
// the backend runs (e.g. releasing a large transport on a slow system), as an RFC call does.
const connectionCheckTimeoutMs = 3000;
const openTimeoutMs = 5000;

export class RESTClient implements IClient {
    public async acquireActionLocks(keys: ActionLockKey[], ownerToken: string, actionName: string): Promise<void> {
        await this._axiosInstance.post('/acquire_act_locks', {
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
        await this._axiosInstance.post('/release_act_locks', {
            owner_token: ownerToken,
            keys: keys.map(key => ({
                resource_type: key.resourceType,
                resource_hash: key.resourceHash,
                resource_name: key.resourceName
            }))
        });
    }

    public async logActionStart(action: ActionLogStart): Promise<void> {
        await this._axiosInstance.post('/log_action_start', {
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
        await this._axiosInstance.post('/log_action_end', {
            action_id: actionId,
            status,
            version
        });
    }

    public async logTransportEvents(actionId: string, events: ActionLogEvent[]): Promise<void> {
        await this._axiosInstance.post('/log_tr_events', {
            action_id: actionId,
            events: events.map(actionLogEventRow)
        });
    }

    public async logActionOutput(actionId: string, lines: ActionLogOutputLine[]): Promise<void> {
        await this._axiosInstance.post('/log_action_output', {
            action_id: actionId,
            lines: lines.map(actionLogOutputRow)
        });
    }
    protected _axiosInstance: AxiosInstance;
    private _connected: boolean = false;

    constructor(public endpoint: string, public rfcdest: components.RFCDEST, private _login: Login, private _cLangu: string) {
        this.endpoint = this.endpoint.trim();
        this._axiosInstance = getAxiosInstance({
            baseURL: this.endpoint,
            params: {
                'sap-client': `${this._login.client}`
            },
            auth: {
                username: this._login.user,
                password: this._login.passwd
            },
            // no default timeout: a call waits for its answer, like an RFC call
            httpsAgent: new HttpsAgent({
                rejectUnauthorized: false
            })
        }, AXIOS_CTX);
    }

    public async open() {
        if (!this._connected) {
            var response: AxiosResponse<any, any>;
            try {
                response = await this._axiosInstance.get('/', {
                    timeout: openTimeoutMs
                });
            } catch (e) {
                throw new RESTClientError("ZNO_CONN", null, e, getErrorMessage(e), "/");
            }
            if (response.status !== 200) {
                throw new RESTClientError("ZNO_CONN", null, null, `Couldn't reach ${this.endpoint}!`, "/");
            } else {
                this._connected = true;
                this._axiosInstance.interceptors.response.use((response) => {
                    return response;
                }, async (error) => {
                    var axiosError;
                    var message: string;
                    var messageError: Error;
                    var sapMessage: SapMessage = {
                        class: undefined,
                        no: undefined
                    };
                    if (error && error.name === `Trm${AXIOS_CTX}Error`) {
                        axiosError = error.axiosError;
                    } else {
                        axiosError = error;
                    }
                    if (axiosError && axiosError.config && axiosError.config.url === '/read_table') {
                        var requestData;
                        try {
                            requestData = typeof axiosError.config.data === 'string' ? JSON.parse(axiosError.config.data) : axiosError.config.data;
                        } catch (parseError) {
                            requestData = undefined;
                        }
                        if (requestData && requestData.query_table === 'T100') {
                            throw error;
                        }
                    }
                    const responseData = axiosError && axiosError.response && axiosError.response.data;
                    if (responseData && responseData.message) {
                        sapMessage = {
                            no: `${responseData.message.msgno}`,
                            class: responseData.message.msgid,
                            v1: responseData.message.msgv1,
                            v2: responseData.message.msgv2,
                            v3: responseData.message.msgv3,
                            v4: responseData.message.msgv4
                        };
                        try {
                            // An exception raised without a message: its reason is the response status text.
                            message = `${responseData.message.msgid || ''}`.trim()
                                ? await this.getMessage(sapMessage)
                                : `SAP error ${axiosError.response.statusText || axiosError.response.status} (no message)`;
                        } catch (k) {
                            messageError = k;
                            message = `Couldn't read error message ${responseData.message.msgid} ${responseData.message.msgno} ${responseData.message.msgv1} ${responseData.message.msgv2} ${responseData.message.msgv3} ${responseData.message.msgv4}`;
                        }
                    } else {
                        throw error;
                    }
                    var rfcClientError = new RESTClientError(getErrorMessage(error), sapMessage, axiosError, message);
                    if (messageError) {
                        rfcClientError.messageError = messageError.toString();
                    }
                    rfcClientError.messageLog = parseMessageLog(responseData.log);
                    Logger.log(rfcClientError.toString(), true);
                    logMessageLog(rfcClientError);
                    throw rfcClientError;
                });
            }
        }
    }

    /**
     * Pings the backend, like RFCClient's STFC_CONNECTION: a system that stopped answering is reported within
     * {@link connectionCheckTimeoutMs}, before a call that would wait for it without a limit.
     */
    public async checkConnection(): Promise<boolean> {
        if (!this._connected) {
            return false;
        }
        var response: AxiosResponse<any, any>;
        try {
            response = await this._axiosInstance.get('/', {
                timeout: connectionCheckTimeoutMs
            });
        } catch (e) {
            throw new RESTClientError("ZNO_CONN", null, e, getErrorMessage(e), "/");
        }
        if (response.status !== 200) {
            throw new RESTClientError("ZNO_CONN", null, null, `Couldn't reach ${this.endpoint}!`, "/");
        }
        return true;
    }

    public async getMessage(data: SapMessage): Promise<string> {
        var msgnr = data.no;
        while (msgnr.length < 3) {
            msgnr = `0${msgnr}`;
        }
        const aT100: struct.T100[] = await this.readTable('T100',
            [{ fieldName: 'SPRSL' }, { fieldName: 'ARBGB' }, { fieldName: 'MSGNR' }, { fieldName: 'TEXT' }],
            `SPRSL EQ '${this._cLangu}' AND ARBGB EQ '${data.class}' AND MSGNR EQ '${msgnr}'`
        );
        if (aT100.length === 1 && aT100[0].text) {
            return formatSapMessage(aT100[0].text, data);
        } else {
            throw new RESTClientError("ZMSG_NOT_FOUND", null, null, `Message ${msgnr}, class ${data.class}, lang ${this._cLangu} not found.`);
        }
    }

    public async readTable(tableName: components.TABNAME, fields: struct.RFC_DB_FLD[], options?: string, paging?: { offset: number, limit: number }): Promise<any[]> {
        try {
            var sqlOutput = [];
            const delimiter = '|';
            var aOptions: struct.RFC_DB_OPT[] = [];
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
            const result = await this._axiosInstance.get('/read_table', {
                params: {
                    rfcdest: this.rfcdest
                },
                data: paging ? {
                    query_table: tableName.toUpperCase(),
                    delimiter,
                    options: aOptions,
                    fields: fields,
                    rowskips: paging.offset,
                    rowcount: paging.limit
                } : {
                    query_table: tableName.toUpperCase(),
                    delimiter,
                    options: aOptions,
                    fields: fields
                }
            });
            result.data.data.forEach(tab512 => {
                var sqlLine: any = {};
                const waSplit = tab512.wa.split(delimiter);
                result.data.fields.forEach((field, index) => {
                    sqlLine[field.fieldname] = (waSplit[index] || '').trim();
                });
                sqlOutput.push(sqlLine);
            })
            return normalize(sqlOutput);
        } catch (e) {
            if (e.message === 'TABLE_WITHOUT_DATA') {
                return [];
            } else {
                throw e;
            }
        }
    }

    public async getFileSystem(): Promise<struct.FILESYS> {
        const result = (await this._axiosInstance.get('/get_file_sys')).data;
        return result.fileSys;
    }

    public async getDirTrans(): Promise<components.PFEVALUE> {
        const result = (await this._axiosInstance.get('/get_dir_trans')).data;
        return result.dirTrans;
    }

    public async getBinaryFile(filePath: string): Promise<Buffer> {
        const result = (await this._axiosInstance.get('/get_binary_file', {
            responseType: 'arraybuffer',
            headers: {
                'Content-Type': 'application/octet-stream'
            },
            data: {
                file_path: filePath
            }
        })).data;
        return result;
    }

    public async writeBinaryFile(filePath: string, binary: Buffer): Promise<void> {
        const formData = new FormData.default();
        const filenameMatch = /[^\\\/]+$/gmi.exec(filePath);
        const filename = filenameMatch ? filenameMatch[0] : 'UNKNOWN_FILENAME';
        formData.append('file', binary, filename);
        formData.append('file_path', filePath);
        await this._axiosInstance.post('/write_binary_file', formData, {
            headers: formData.getHeaders()
        });
    }

    public async createTocTransport(text: components.AS4TEXT, target: components.TR_TARGET): Promise<components.TRKORR> {
        const result = (await this._axiosInstance.post('/create_toc', {
            text: text,
            target: target.trim().toUpperCase()
        })).data;
        return result.trkorr;
    }

    public async createWbTransport(text: components.AS4TEXT, target?: components.TR_TARGET): Promise<components.TRKORR> {
        const result = (await this._axiosInstance.post('/create_import_tr', {
            text: text,
            target: target ? target.trim().toUpperCase() : ''
        })).data;
        return result.trkorr;
    }

    public async createCustTransport(text: components.AS4TEXT, target?: components.TR_TARGET): Promise<components.TRKORR> {
        const result = (await this._axiosInstance.post('/create_cust_tr', {
            text: text,
            target: target ? target.trim().toUpperCase() : ''
        })).data;
        return result.trkorr;
    }

    public async setTransportDoc(trkorr: components.TRKORR, doc: struct.TLINE[]): Promise<void> {
        await this._axiosInstance.put('/set_transport_doc', {
            trkorr: trkorr.trim().toUpperCase(),
            doc: doc
        });
    }

    public async getDevclassObjects(devclass: components.DEVCLASS): Promise<struct.TADIR[]> {
        const result = (await this._axiosInstance.get('/get_devclass_objs', {
            data: {
                devclass: devclass.trim().toUpperCase()
            }
        })).data;
        return result.tadir;
    }

    public async removeComments(trkorr: components.TRKORR, object: components.TROBJTYPE): Promise<void> {
        await this._axiosInstance.delete('/remove_tr_comments', {
            data: {
                trkorr: trkorr.trim().toUpperCase(),
                object: object.trim().toUpperCase()
            }
        });
    }

    public async addToTransportRequest(trkorr: components.TRKORR, content: struct.E071[], lock: boolean): Promise<void> {
        await this._axiosInstance.put('/add_objs_tr', {
            lock: lock ? 'X' : ' ',
            trkorr: trkorr.trim().toUpperCase(),
            e071: content.map(o => {
                return {
                    pgmid: o.pgmid,
                    object: o.object,
                    obj_name: o.objName
                }
            })
        });
    }

    public async lockTransportObjs(trkorr: components.TRKORR): Promise<void> {
        await this._axiosInstance.post('/lock_tr_objects', {
            trkorr: trkorr.trim().toUpperCase()
        });
    }

    public async repositoryEnvironment(objectType: components.SEU_OBJ, objectName: components.SOBJ_NAME): Promise<struct.SENVI[]> {
        const result = (await this._axiosInstance.get('/repository_environment', {
            params: {
                rfcdest: this.rfcdest
            },
            data: {
                obj_type: objectType.trim().toUpperCase(),
                object_name: objectName.trim().toUpperCase()
            }
        })).data;
        return result.environmentTab;
    }

    public async deleteTrkorr(trkorr: components.TRKORR): Promise<void> {
        await this._axiosInstance.delete('/delete_transport', {
            data: {
                trkorr: trkorr.trim().toUpperCase()
            }
        });
    }

    public async releaseTrkorr(trkorr: components.TRKORR, lock: boolean, timeout?: number): Promise<void> {
        await this._axiosInstance.post('/release_tr', {
            trkorr: trkorr.trim().toUpperCase(),
            lock: lock ? 'X' : ' '
        }, timeout === undefined ? undefined : {
            timeout: timeout * 1000
        });
    }

    public async readTmsQueue(target: components.TMSSYSNAM): Promise<struct.STMSIQREQ[]> {
        const result = (await this._axiosInstance.get('/read_tms_queue', {
            data: {
                target: target
            }
        })).data;
        return result.requests;
    }

    public async deleteTemporaryPackage(devclass: components.DEVCLASS): Promise<void> {
        await this._axiosInstance.delete('/delete_tmp_package', {
            data: {
                devclass: devclass.trim().toUpperCase()
            }
        });
    }

    public async createPackage(scompkdtln: struct.SCOMPKDTLN): Promise<void> {
        await this._axiosInstance.post('/create_package', scompkdtln);
    }

    public async tdevcInterface(devclass: components.DEVCLASS, parentcl?: components.DEVCLASS, rmParentCl?: boolean, devlayer?: components.DEVLAYER): Promise<void> {
        await this._axiosInstance.post('/tdevc_interface', {
            devclass: devclass.trim().toUpperCase(),
            parentcl: parentcl ? parentcl.trim().toUpperCase() : '',
            rm_parentcl: rmParentCl ? 'X' : ' ',
            devlayer: devlayer ? devlayer.trim().toUpperCase() : ''
        });
    }

    public async getDefaultTransportLayer(): Promise<components.DEVLAYER> {
        const result = (await this._axiosInstance.get('/get_transport_layer')).data;
        return result.layer;
    }

    public async tadirInterface(tadir: struct.TADIR): Promise<void> {
        await this._axiosInstance.post('/tadir_interface', {
            pgmid: tadir.pgmid,
            object: tadir.object,
            obj_name: tadir.objName,
            devclass: tadir.devclass,
            set_genflag: tadir.genflag ? 'X' : ' ',
            srcsystem: tadir.srcsystem
        });
    }

    public async forwardTransport(trkorr: components.TRKORR, target: components.TMSSYSNAM, source: components.TMSSYSNAM, importAgain: boolean = true): Promise<void> {
        await this._axiosInstance.post('/forward_tr', {
            trkorr: trkorr.trim().toUpperCase(),
            target: target.trim().toUpperCase(),
            source: source.trim().toUpperCase(),
            import_again: importAgain ? 'X' : ' '
        });
    }

    public async importTransport(trkorr: components.TRKORR, system: components.TMSSYSNAM, test: boolean): Promise<struct.STMS_TP_IMPORT | void> {
        // as RFC: TEST is only sent for a test import
        const result = (await this._axiosInstance.post<{ testResult: struct.STMS_TP_IMPORT }>('/import_tr', {
            system: system.trim().toUpperCase(),
            trkorr: trkorr.trim().toUpperCase(),
            ...(test ? { test: 'X' } : {})
        })).data;
        if (result && result.testResult) {
            return result.testResult;
        }
    }

    public async importTransportMultiple(trkorr: components.TRKORR[], system: components.TMSSYSNAM, test: boolean): Promise<struct.STMS_TP_IMPORT | void> {
        const result = (await this._axiosInstance.post<{ testResult: struct.STMS_TP_IMPORT }>('/import_tr_multiple', {
            system: system.trim().toUpperCase(),
            trkorr: trkorr.map(value => value.trim().toUpperCase()),
            test: test ? 'X' : ' '
        })).data;
        if (result && result.testResult) {
            return result.testResult;
        }
    }

    public async setInstallDevc(installDevc: struct.ZTRM_INSTALLDEVC[]): Promise<void> {
        await this._axiosInstance.put('/set_install_devc', {
            installdevc: installDevc
        });
    }

    public async deleteInstallDevc(installDevc: struct.ZTRM_INSTALLDEVC[]): Promise<void> {
        await this._axiosInstance.delete('/delete_install_devc', {
            data: {
                installdevc: installDevc
            }
        });
    }

    public async restoreInstallMetadata(data: TrmPackageMetadataRestoreData): Promise<void> {
        await this._axiosInstance.put('/set_install_devc', {
            // JSON carries the manifest xstring as base64: a Buffer would serialize as an object and be stored empty.
            package: { ...data.package, manifest: data.package.manifest?.toString('base64') },
            package_exists: data.packageExists ? 'X' : ' ',
            installdevc: data.installDevc,
            installtr: data.installTr || []
        });
    }

    public async setInstallTransports(packageName: components.ZTRM_PACKAGE_NAME, packageRegistry: components.ZTRM_PACKAGE_REGISTRY, installTr: struct.ZTRM_INSTALLTR[]): Promise<void> {
        await this._axiosInstance.put('/set_install_tr', {
            package_name: packageName,
            package_registry: packageRegistry,
            installtr: installTr
        });
    }

    public async getObjectsList(): Promise<struct.KO100[]> {
        const result = (await this._axiosInstance.get('/list_object_types')).data;
        return result.objectText;
    }

    public async getTrmServerVersion(): Promise<string> {
        const result = (await this._axiosInstance.get('/version')).data;
        return result.serverVersion;
    }

    public async getTrmRestVersion(): Promise<string> {
        const result = (await this._axiosInstance.get('/version')).data;
        return result.restVersion;
    }

    public async trmServerPing(): Promise<string> {
        const result = (await this._axiosInstance.get('/ping')).data;
        return result.return;
    }

    public async renameTransportRequest(trkorr: components.TRKORR, as4text: components.AS4TEXT): Promise<void> {
        await this._axiosInstance.post('/rename_transport_request', {
            trkorr: trkorr.trim().toUpperCase(),
            as4text: as4text
        });
    }

    public async addTranslationToTr(trkorr: components.TRKORR, devclassFilter: struct.LXE_TT_PACKG_LINE[]): Promise<void> {
        await this._axiosInstance.put('/add_lang_tr', {
            trkorr: trkorr,
            devclass: devclassFilter
        });
    }

    public async trCopy(from: components.TRKORR, to: components.TRKORR, doc: boolean = false): Promise<void> {
        await this._axiosInstance.post('/tr_copy', {
            from: from,
            to: to,
            doc: doc ? 'X' : ' '
        });
    }

    public async getDest(): Promise<components.SYSYSID> {
        try {
            const result = (await this._axiosInstance.get('/get_dest', {
                params: {
                    rfcdest: this.rfcdest
                }
            })).data;
            return result.dest;
        } catch (e) {
            //not authorized: read the system ID with the system info, which doesn't require TRM authorization
            if (e instanceof RESTClientError && e.exceptionType === 'TRM_RFC_UNAUTHORIZED') {
                return (await this.getSystemRuntimeInfo()).dest;
            }
            throw e;
        }
    }

    /** System ID, database system and kernel release, from the standard RFC_SYSTEM_INFO. */
    public async getSystemRuntimeInfo(): Promise<SystemRuntimeInfo> {
        const result = (await this._axiosInstance.get('/get_system_info', {
            params: {
                rfcdest: this.rfcdest
            }
        })).data;
        return {
            dest: result.dest,
            dbSystem: normalizeSystemLevel(result.dbSystem),
            kernelRelease: normalizeSystemLevel(result.kernelRelease)
        };
    }

    public async getTransportObjectsBulk(trkorr: components.TRKORR): Promise<struct.TADIR[]> {
        const result = (await this._axiosInstance.get('/get_transport_objs_bulk', {
            data: {
                trkorr
            }
        })).data;
        return result.tadir;
    }

    public async getExistingObjectsBulk(objects: struct.TADIR[]): Promise<struct.TADIR[]> {
        //the request is mapped onto TADIR fields: object names are matched by OBJ_NAME
        const result = (await this._axiosInstance.get('/get_existing_objs_bulk', {
            data: {
                objects: objects.map(o => ({
                    pgmid: o.pgmid,
                    object: o.object,
                    obj_name: o.objName
                }))
            }
        })).data;
        return result.tadir;
    }

    public async addNamespace(namespace: components.NAMESPACE, replicense: components.TRNLICENSE, texts: struct.TRNSPACETT[]): Promise<void> {
        await this._axiosInstance.put('/add_namespace', {
            namespace,
            replicense,
            texts
        });
    }

    public async deleteTmsTransport(trkorr: components.TRKORR, system: components.TMSSYSNAM): Promise<void> {
        await this._axiosInstance.delete('/delete_tms_transport', {
            data: {
                trkorr: trkorr.trim().toUpperCase(),
                system: system.trim().toUpperCase()
            }
        });
    }

    public async refreshTransportTmsTxt(trkorr: components.TRKORR): Promise<void> {
        await this._axiosInstance.delete('/refresh_tms_transport_txt', {
            data: {
                trkorr
            }
        });
    }

    public async resetTableBuffer(tabname: components.TABNAME): Promise<void> {
        await this._axiosInstance.post('/reset_table_buffer', {
            tabname: tabname.trim().toUpperCase()
        });
    }

    public async getDotAbapgit(devclass: components.DEVCLASS): Promise<Buffer> {
        const result = (await this._axiosInstance.get('/get_dot_abapgit', {
            responseType: 'arraybuffer',
            headers: {
                'Content-Type': 'application/octet-stream'
            },
            data: {
                devclass
            }
        })).data;
        return result;
    }

    public async getAbapgitSource(devclass: components.DEVCLASS): Promise<{ zip: Buffer, objects: struct.ZTY_SER_OBJ[] }> {
        const { headers, data } = await this._axiosInstance.get('/get_abapgit_source', {
            responseType: 'arraybuffer',
            headers: {
                'Content-Type': 'multipart/mixed'
            },
            data: {
                devclass
            }
        });
        try {
            const contentType = headers && headers['content-type'];
            const boundaryMatch = contentType && contentType.toString().match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
            if (!boundaryMatch) {
                throw new Error('Multipart boundary is missing');
            }
            const boundary = boundaryMatch[1] || boundaryMatch[2];
            const parsedData = parseMultipart(data, boundary);
            const zipPart = parsedData.find(o => o.name === 'zip');
            const objectsPart = parsedData.find(o => o.name === 'objects');
            if (!zipPart || !objectsPart) {
                throw new Error('Multipart response is missing zip or objects');
            }
            const objects = JSON.parse(objectsPart.data.toString());
            if (!Array.isArray(objects)) {
                throw new Error('Multipart objects payload is not an array');
            }
            return {
                zip: zipPart.data,
                objects
            }
        } catch (e) {
            throw new RESTClientError("ZPARSE_API_DATA", null, e, `Can't parse API data: ${getErrorMessage(e)}`, "/get_abapgit_source");
        }
    }

    public async getTransportEntries(trkorr: components.TRKORR): Promise<TransportEntries> {
        const result = (await this._axiosInstance.get('/get_transport_entries', { data: { trkorr } })).data;
        return normalize(result) as TransportEntries;
    }

    public async executePostActivity(data: Buffer, pre?: boolean): Promise<{ messages: struct.SYMSG[], execute?: boolean }> {
        const formData = new FormData.default();
        formData.append('data', data, 'data');
        formData.append('pre', pre ? 'X' : '');
        const result = (await this._axiosInstance.post('/execute_post_activity', formData)).data;
        return {
            messages: result.messages,
            execute: result.execute === 'X'
        };
    }

    public async getInstalledPackagesBackend(filter?: { name: string, registry: string }): Promise<struct.ZTRM_PACKAGE[]> {
        const result = (await this._axiosInstance.get('/get_installed_packages', filter ? {
            data: {
                package_name: filter.name,
                package_registry: filter.registry
            }
        } : undefined)).data;
        return result.packages.map(o => {
            return {
                ...o, ...{
                    manifest: Buffer.from(o.manifest, 'base64').toString('utf8')
                }
            };
        });
    }

    public async isServerApisAllowed(): Promise<true | RESTClientError> {
        try {
            await this._axiosInstance.post('/check_auth');
            return true;
        } catch (e) {
            // Only a SAP error is an authorization result: anything else (e.g. a timeout) is rethrown.
            if (e instanceof RESTClientError) {
                return e;
            }
            throw e;
        }
    }

    public async changeTrOwner(trkorr: components.TRKORR, owner: components.TR_AS4USER): Promise<void> {
        await this._axiosInstance.post('/change_tr_owner', {
            trkorr,
            new_owner: owner
        });
    }

    public async getPackageDependencies(devclass: components.DEVCLASS, includeSubPackages: boolean, logId?: components.ZTRM_POLLING_ID): Promise<struct.ZTRM_OBJECT_DEPENDENCIES[]> {
        const result = (await this._axiosInstance.get('/get_package_dependencies', {
            data: {
                devclass,
                incl_sub: includeSubPackages,
                log_id: logId
            }
        })).data;
        return result.dependencies;
    }

    public async getObjectDependencies(object: components.TROBJTYPE, objName: components.SOBJ_NAME): Promise<struct.ZTRM_OBJECT_DEPENDENCY[]> {
        const result = (await this._axiosInstance.get('/get_object_dependencies', {
            data: {
                object: {
                    object,
                    obj_name: objName
                }
            }
        })).data;
        return result.dependencies;
    }

    public async createLogPolling(event: components.ZTRM_POLLING_EVENT): Promise<components.ZTRM_POLLING_ID> {
        const result = (await this._axiosInstance.post('/create_log_polling', {
            event
        })).data;
        return result.id;
    }

    public async deleteLogPolling(logID: components.ZTRM_POLLING_ID): Promise<void> {
        await this._axiosInstance.delete('/delete_log_polling', {
            data: {
                id: logID
            }
        });
    }

    public async readLogPolling(logID: components.ZTRM_POLLING_ID): Promise<components.ZTRM_POLLING_LAST_MSG> {
        const result = (await this._axiosInstance.get('/read_log_polling', {
            data: {
                id: logID
            }
        })).data;
        return result.message;
    }

    public async getTransportImportStatus(trkorr: components.TRKORR, system: components.TMSSYSNAM): Promise<struct.TPSTAT> {
        const result = (await this._axiosInstance.get('/get_transport_import_status', {
            data: {
                trkorr,
                system
            }
        })).data;
        return result.stat;
    }

    public async getObjectsLocks(objects: struct.TADIR_KEY[]): Promise<struct.ZTRM_OBJ_LOCK[]> {
        const result = (await this._axiosInstance.get('/get_objects_lock', {
            data: {
                objects
            }
        })).data;
        return result.locks;
    }

    public async updateTrmPackageData(data: TrmPackageUpdateData): Promise<void> {
        const formData = new FormData.default();
        formData.append('manifest', data.manifest, 'manifest.json');
        formData.append('data', JSON.stringify({ ...data, ...{ manifest: undefined } }));
        await this._axiosInstance.post('/update_trm_package_data', formData, {
            headers: formData.getHeaders()
        });
    }

    public async getTransportTargets(): Promise<components.TARSYSTEM[]> {
        const result = (await this._axiosInstance.get('/get_tr_targets')).data;
        return result.targets;
    }

    /** The client of the system the REST service runs on, not of the RFC destination: transports are created and changed there. */
    public async getClient(): Promise<struct.T000> {
        const result = (await this._axiosInstance.get('/get_client')).data;
        return {
            mandt: result.client,
            cccoractiv: result.cccoractiv || ''
        };
    }

    public async getTransportLayers(target: components.TARSYSTEM): Promise<components.DEVLAYER[]> {
        const result = (await this._axiosInstance.get('/get_transport_layers', {
            data: {
                target: target.trim().toUpperCase()
            }
        })).data;
        return (result.layers || []).map((layer: components.DEVLAYER) => layer.trim());
    }

}
