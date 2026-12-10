import axios, { AxiosInstance, AxiosResponse, CreateAxiosDefaults } from "axios";
import { inspect } from "util";
import { Logger } from "trm-commons";
import { randomUUID } from "crypto";
import { summarizeForLog, summarizeUrlForLog } from "./summarizeForLog";
import { getSessionId } from "./session";

export const AXIOS_SESSION_HEADER = 'X-TRM-SESSION-ID';
export const AXIOS_INTERNAL_HEADER = 'X-TRM-REQUEST-ID';

const HTML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function getHtmlTitle(html: string): string | undefined {
    const match = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
    if (!match) {
        return undefined;
    }
    const title = match[1].replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
        if (code[0] === '#') {
            const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
            try { return String.fromCodePoint(n); } catch (e) { return entity; }
        }
        return HTML_ENTITIES[code.toLowerCase()] ?? entity;
    }).trim();
    return title || undefined;
}

export type AxiosCtx = 'RegistryV2' | 'RestServer';

function _getInternalId(response: AxiosResponse<any, any>) {
    try {
        return response.request.getHeader(AXIOS_INTERNAL_HEADER)
    } catch (e) {
        return 'Unknown';
    }
}

export function getAxiosInstance(config: CreateAxiosDefaults<any>, sCtx: AxiosCtx, inj?: AxiosInstance) {
    var instance: AxiosInstance = inj || axios.create(config);
    instance.interceptors.request.use((request) => {
        const internalId = randomUUID();
        request.headers.set(AXIOS_INTERNAL_HEADER, internalId);
        request.headers.set(AXIOS_SESSION_HEADER, getSessionId());
        var sRequest = `${request.method} ${summarizeUrlForLog(request.baseURL, request.url)}`;
        if (request.params) {
            sRequest += `, parameters: ${inspect(summarizeForLog(request.params), { breakLength: Infinity, compact: true })}`;
        }
        if (request.headers.getAuthorization()) {
            sRequest += `, authorization: HIDDEN`;
        }
        if (request.data) {
            sRequest += `, data: ${inspect(summarizeForLog(request.data), { breakLength: Infinity, compact: true })}`;
        }
        Logger.log(`${sCtx} AXIOS request ${internalId}: ${sRequest}`, true);
        return request;
    }, (error) => {
        Logger.log(`${sCtx} AXIOS request error: ${error}`, true);
        return Promise.reject(error);
    });
    instance.interceptors.response.use((response) => {
        const internalId = _getInternalId(response);
        var sResponse = `status: ${response.status}, status text: ${response.statusText}`;
        if (response.data) {
            sResponse += `, data: ${inspect(summarizeForLog(response.data), { breakLength: Infinity, compact: true })}`;
        }
        Logger.log(`Ending ${sCtx} AXIOS request ${internalId}: ${sResponse}`, true);
        return response;
    }, (error) => {
        if (error.response) {
            const internalId = _getInternalId(error.response);
            var sError;
            if (error.response.data) {
                if (error.config.responseType === 'arraybuffer') {
                    try {
                        const charset = /^application\/json;.*charset=([^;]*)/i.exec(error.response.headers['content-type'])[1];
                        const enc = new TextDecoder(charset);
                        error.response.data = JSON.parse(enc.decode(error.response.data));
                    } catch (e) { }
                }
                if (error.response.data.message && typeof (error.response.data.message) === 'string') {
                    sError = error.response.data.message;
                } else if (typeof (error.response.data) === 'string') {
                    if (error.response.data[0] === '<') {
                        sError = getHtmlTitle(error.response.data) || error.response.data;
                    } else {
                        sError = error.response.data;
                    }
                } else {
                    sError = error.response.statusText;
                }
            } else {
                sError = error.response.statusText;
            }
            var oError: any = new Error(sError);
            oError.name = `Trm${sCtx}Error`;
            oError.status = error.response.status;
            oError.response = error.response.data || {};
            oError.axiosError = error;
            Logger.log(`${sCtx} response id ${internalId} error: ${error} (${JSON.stringify(sError)})`, true);
            return Promise.reject(oError);
        } else {
            Logger.log(`${sCtx} response error: ${error}`, true);
            return Promise.reject(error);
        }
    });
    return instance;
}
