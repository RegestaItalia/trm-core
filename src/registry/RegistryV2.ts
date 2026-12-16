import { RegistryType } from "./RegistryType";
import normalizeUrl from "@esm2cjs/normalize-url";
import { AxiosError, AxiosHeaders, AxiosInstance, CreateAxiosDefaults } from "axios";
import { AuthOAuth2, AuthenticationType, BatchCompareRequest, BatchCompareResponse, Deprecate, DistTagAdd, DistTagRm, License, Namespace, OAuth2Data, Package, PackageInfo, PackageManifest, Ping, Publish, Readme, Search, SearchRequest, TelemetryRequest, TransportDownload, WhoAmI } from "trm-registry-types";
import { TrmArtifact } from "../trmPackage/TrmArtifact";
import * as FormData from "form-data";
import { Logger, Inquirer } from "trm-commons";
import { createHash, randomUUID } from "crypto";
import { Protocol } from "../protocol";
import opener from "opener";
import { OAuth2Body } from "trm-registry-types";
import _, { add } from 'lodash';
import { getAxiosInstance, getNodePackage, normalize, progressBar } from "../commons";
import { AbstractRegistry, PublishAdditionalData, PublishResult } from "./AbstractRegistry";
import NodeCache from "node-cache";
import { TransportEntries } from "../client";
import { BinaryTransport } from "../transport";
import * as AdmZip from "adm-zip";
import { RegistryPackageNotFoundError } from "./RegistryPackageNotFoundError";
import { RegistryDeletionTransportUnavailableError, RegistryProPlanRequiredError } from "./RegistryDeletionTransportUnavailableError";
import { DeleteTransportOptions, DeletionTransport } from "./DeletionTransport";
import { isReleaseDiffReport, ReleaseDiffOptions, ReleaseDiffReport } from "./ReleaseDiff";
import { RegistryDiffError } from "./RegistryDiffError";
import { RegistryFeature, RegistryFeatureUnsupportedError } from "./RegistryFeatureUnsupportedError";

/** `POST /delete` response: the deletion transport download, or nothing left to delete. */
type DeleteTransportResponse = Partial<TransportDownload> & {
    empty?: boolean,
    deleted?: DeletionTransport["deleted"]
};

const AXIOS_CTX = "RegistryV2";

export const PUBLIC_RESERVED_KEYWORD = 'public';

const PUBLISH_POLL_INTERVAL_MS = 5000;
const PUBLISH_POLL_TIMEOUT_MS = 30 * 60 * 1000;
const PUBLISH_POLL_MAX_FAILURES = 3;

const DIFF_POLL_INTERVAL_MS = 3000;
const DIFF_POLL_MAX_INTERVAL_MS = 30000;
const DIFF_POLL_TIMEOUT_MS = 15 * 60 * 1000;
const DIFF_POLL_MAX_FAILURES = 3;

/** Telemetry must never slow the user down: the probe and the event share a short timeout. */
const TELEMETRY_TIMEOUT_MS = 3000;

const isPublishStatus = (status: Publish): boolean => !!status && Number.isInteger(status.steps) && Number.isInteger(status.current_step);

export class RegistryV2 implements AbstractRegistry {
    private _cache: NodeCache = new NodeCache({ stdTTL: 60, useClones: false });
    /** Optional features this registry was found not to implement. */
    private _unsupportedFeatures: Set<RegistryFeature> = new Set();
    private _registryType: RegistryType;
    private _axiosInstance: AxiosInstance;
    private _authData: any;
    private _externalUserAgent: string;
    private _userAgent: string;
    private _telemetryAvailable: Promise<boolean>;

    constructor(public endpoint: string, public name: string = 'Unknown', private _coreVersion?: string) {
        var envEndpoint = process.env.TRM_PUBLIC_REGISTRY_ENDPOINT;
        Logger.log(`TRM_PUBLIC_REGISTRY_ENDPOINT Environment variable: ${envEndpoint}`, true);
        if (!envEndpoint || envEndpoint.trim().toLowerCase() === PUBLIC_RESERVED_KEYWORD) {
            //no env var value or env var value = public
            envEndpoint = 'https://www.trmregistry.com/registry';
        }
        if (endpoint.trim().toLowerCase() === PUBLIC_RESERVED_KEYWORD) {
            //if input endpoint is public
            this._registryType = RegistryType.PUBLIC;
        } else {
            //all other cases
            this._registryType = RegistryType.PRIVATE;
        }
        if (this._registryType === RegistryType.PUBLIC) {
            this.endpoint = envEndpoint;
            this.name = PUBLIC_RESERVED_KEYWORD;
        } else {
            this.endpoint = endpoint;
        }
        Logger.log(`Endpoint type: ${this._registryType}`, true);
        Logger.log(`Endpoint before normalize: ${this.endpoint}`, true);
        this.endpoint = normalizeUrl(this.endpoint, {
            stripHash: true,
            removeQueryParameters: true
        });
        Logger.log(`Endpoint after normalize: ${this.endpoint}`, true);
        if (this.endpoint.length > 100) {
            throw new Error(`Registry address length is too long! Maximum allowed is 100.`);
        }
        this._axiosInstance = getAxiosInstance({
            baseURL: this.endpoint,
            headers: this.getDefaultAxiosHeaders()
        }, AXIOS_CTX);
    }

    public setExternalUserAgent(userAgent: string): void {
        this._externalUserAgent = userAgent;
    }

    private getDefaultAxiosHeaders(): any {
        var axiosHeaders = new AxiosHeaders();
        if (!this._userAgent) {
            try {
                this._userAgent = `trm-core v${this._coreVersion || getNodePackage().version}`;
            } catch {
                this._userAgent = `trm-core with unknown version`
            }
        }
        axiosHeaders.setUserAgent(this._externalUserAgent ? `${this._externalUserAgent}, ${this._userAgent}` : this._userAgent);
        return axiosHeaders;
    }

    public compare(registry: AbstractRegistry): boolean {
        if (registry instanceof RegistryV2) {
            return this.endpoint === registry.endpoint;
        } else {
            return false;
        }
    }

    public getRegistryType(): RegistryType {
        return this._registryType;
    }

    public async authenticate(defaultData: any = {}): Promise<AbstractRegistry> {
        Logger.log(`Registry authentication request`, true);
        const ping = await this.ping();
        Logger.log(`Registry authentication type is: ${ping.authentication_type}`, true);
        if (ping.authentication_type !== AuthenticationType.NO_AUTH) {
            if (ping.authentication_type === AuthenticationType.BASIC) {
                await this._basicAuth(defaultData);
            }
            if (ping.authentication_type === AuthenticationType.OAUTH2) {
                await this._oauth2(defaultData);
            }
            if (ping.authentication_type === AuthenticationType.TOKEN) {
                await this._tokenAuth(defaultData);
            }
        }
        this._cache.flushAll();
        return this;
    }

    private async _basicAuth(defaultData: any = {}) {
        var axiosHeaders = this.getDefaultAxiosHeaders();
        var axiosDefaults: CreateAxiosDefaults = {
            baseURL: this.endpoint,
            headers: axiosHeaders
        };
        var username = defaultData.username;
        var password = defaultData.password;
        const inq1 = await Inquirer.prompt([{
            type: "input",
            name: "username",
            message: "Registry username",
            validate: (input) => {
                return input ? true : false;
            },
            when: !username
        }, {
            type: "password",
            name: "password",
            message: "Registry password",
            validate: (input) => {
                return input ? true : false;
            },
            when: !password
        }]);
        username = username || inq1.username;
        password = password || inq1.password;
        const basicAuth = `${username}:${password}`;
        const encodedBasicAuth = Buffer.from(basicAuth).toString('base64');
        axiosHeaders.setAuthorization(`Basic ${encodedBasicAuth}`);
        this._axiosInstance = getAxiosInstance(axiosDefaults, AXIOS_CTX);
        this._authData = {
            username,
            password
        };
    }

    private async _tokenAuth(defaultData: any = {}) {
        var axiosHeaders = this.getDefaultAxiosHeaders();
        var axiosDefaults: CreateAxiosDefaults = {
            baseURL: this.endpoint,
            headers: axiosHeaders
        };
        var token = defaultData.token;
        if (!token && this._registryType == RegistryType.PUBLIC) {
            Logger.info(`To authenticate, generate a new token.`);
            Logger.info(`Follow the instructions https://docs.trmregistry.com/registry/public/authentication/ .`);
        }
        const inq1 = await Inquirer.prompt([{
            type: "input",
            name: "token",
            message: "Registry token",
            validate: (input) => {
                return input ? true : false;
            },
            when: !token
        }]);
        token = token || inq1.token;
        axiosHeaders.setAuthorization(`Bearer ${token}`);
        this._axiosInstance = getAxiosInstance(axiosDefaults, AXIOS_CTX);
        this._authData = {
            token
        };
    }

    private async _oauth2(defaultData: any = {}) {
        const ping = await this.ping();
        var runAuthFlow = false;
        const accessToken = defaultData.access_token;
        const refreshToken = defaultData.refresh_token;
        const tokenExpiry = defaultData.expires_in;
        const accessTokenTimestamp = defaultData.access_token_timestamp;
        const currentDate = new Date();
        var authData: any;
        var oAuth2Request: OAuth2Body;
        var oAuth2Response: AuthOAuth2;
        if (accessToken && accessTokenTimestamp && tokenExpiry) {
            try {
                const tokenDate = new Date(accessTokenTimestamp);
                const elapsedSeconds = (currentDate.getTime() - tokenDate.getTime()) / 1000;
                if (elapsedSeconds >= parseInt(tokenExpiry)) {
                    if (refreshToken) {
                        oAuth2Request = {
                            grant_type: "refresh_token",
                            refresh_token: refreshToken
                        };
                        const tokenResponse = await (getAxiosInstance({
                            baseURL: this.endpoint
                        }, AXIOS_CTX)).post<AuthOAuth2>('/auth', oAuth2Request);
                        this.assertStatus(tokenResponse.status, [200], 'OAuth token refresh');
                        oAuth2Response = tokenResponse.data;
                        runAuthFlow = false;
                        authData = {
                            access_token: oAuth2Response.access_token,
                            expires_in: oAuth2Response.expires_in,
                            refresh_token: refreshToken,
                            access_token_timestamp: currentDate.getTime()
                        };
                    } else {
                        runAuthFlow = true;
                    }
                } else {
                    runAuthFlow = false;
                    authData = {
                        access_token: accessToken,
                        expires_in: tokenExpiry,
                        refresh_token: refreshToken,
                        access_token_timestamp: accessTokenTimestamp
                    };
                }
            } catch (e) {
                runAuthFlow = true;
            }
        } else {
            runAuthFlow = true;
        }
        if (runAuthFlow) {
            const oAuth2: OAuth2Data = ping.authentication_data;
            const oAuth2ProtocolPath = "//oauth2";
            const sRedirectUri = `trm:${oAuth2ProtocolPath}`;
            const oAuth2Url = new URL(oAuth2.authorization_url);
            const oAuth2State = randomUUID();
            oAuth2Url.searchParams.append("client_id", oAuth2.client_id);
            oAuth2Url.searchParams.append("response_type", oAuth2.response_type);
            oAuth2Url.searchParams.append("redirect_uri", sRedirectUri);
            oAuth2Url.searchParams.append("state", oAuth2State);
            var sAuth2Url = oAuth2Url.toString();
            if (oAuth2.scope) {
                sAuth2Url = `${sAuth2Url}&scope=${oAuth2.scope}`;
            }
            Logger.info(`Open login url at ${sAuth2Url}`);
            opener(sAuth2Url);
            const oAuth2Callback = await new Protocol().run();
            if (oAuth2Callback.path.startsWith(sRedirectUri)) {
                if (oAuth2Callback.parameters.state != oAuth2State) {
                    throw new Error("Different state received in callback.")
                }
                oAuth2Request = {
                    code: oAuth2Callback.parameters.code,
                    grant_type: "authorization_code",
                    redirect_uri: sRedirectUri
                };
                const tokenResponse = await (getAxiosInstance({
                    baseURL: this.endpoint
                }, AXIOS_CTX)).post<AuthOAuth2>('/auth', oAuth2Request);
                this.assertStatus(tokenResponse.status, [200], 'OAuth token exchange');
                oAuth2Response = tokenResponse.data;
                if (oAuth2Response.token_type !== "Bearer") {
                    throw new Error('Unknown token type.');
                }
                authData = {
                    access_token: oAuth2Response.access_token,
                    expires_in: oAuth2Response.expires_in,
                    refresh_token: oAuth2Response.refresh_token,
                    access_token_timestamp: currentDate.getTime()
                };
            } else {
                throw new Error("Callback received on a different uri.");
            }
        }
        this._authData = authData;
        var axiosHeaders = this.getDefaultAxiosHeaders();
        var axiosDefaults: CreateAxiosDefaults = {
            baseURL: this.endpoint,
            headers: axiosHeaders
        };
        axiosHeaders.setAuthorization(`Bearer ${this._authData.access_token}`);
        this._axiosInstance = getAxiosInstance(axiosDefaults, AXIOS_CTX);
    }

    public getAuthData(): any {
        return this._authData;
    }

    private assertStatus(status: number, expected: number[], operation: string): void {
        if (!expected.includes(status)) {
            throw new Error(`${operation} returned unexpected HTTP status ${status}; expected ${expected.join(' or ')}.`);
        }
    }

    private getErrorStatus(error: unknown): number | undefined {
        const registryError = error as {
            status?: number;
            response?: { status?: number };
            axiosError?: AxiosError;
        };
        return registryError.status
            ?? registryError.response?.status
            ?? registryError.axiosError?.response?.status;
    }

    public async ping(): Promise<Ping> {
        var data: Ping | Error = this._cache.get('ping');
        if (!data) {
            try {
                const response = await this._axiosInstance.get('/', {
                    headers: {}
                });
                this.assertStatus(response.status, [200], 'Registry metadata request');
                data = response.data;
            } catch (e) {
                if (e.errors) {
                    e.errors.forEach(err => Logger.error(err.message));
                }
                data = new Error(`Registry "${this.name}" cannot be reached.`)
            }
            this._cache.set('ping', data);
        }
        if (data instanceof Error) {
            throw data;
        } else {
            return data;
        }
    }

    public async whoAmI(): Promise<WhoAmI> {
        var data: WhoAmI | Error = this._cache.get('whoami');
        if (!data) {
            try {
                const response = await this._axiosInstance.get('/whoami');
                this.assertStatus(response.status, [200], 'Registry identity request');
                data = response.data;
            } catch (e) {
                data = e;
            }
            this._cache.set('whoami', data);
        }
        if (data instanceof Error) {
            throw data;
        } else {
            return data;
        }
    }

    public async getPackage(fullName: string, version: string = 'latest', refresh: boolean = false): Promise<Package> {
        const cacheKey = this.getPackageCacheKey(fullName, version);
        if (refresh) {
            this._cache.del(cacheKey);
        }
        var data: Package | Error = this._cache.get(cacheKey);
        if (!data) {
            var ttl: number;
            try {
                const response = await this._axiosInstance.get(`/package/${fullName}`, {
                    params: {
                        version
                    }
                });
                this.assertStatus(response.status, [200], 'Package metadata request');
                data = response.data;
                if ((data as Package).download_link_expiry) {
                    try {
                        ttl = Math.max(0, Math.floor(((data as Package).download_link_expiry - Date.now()) / 1000));
                    } catch { }
                }
            } catch (e) {
                data = this.getErrorStatus(e) === 404
                    ? new RegistryPackageNotFoundError(fullName, version, this.endpoint, e)
                    : e;
            }
            // A failed refresh must not poison the cache. In particular, a
            // transient ECONNRESET should allow the caller to retry the GET.
            if (!(data instanceof Error)) {
                if (ttl === undefined || ttl > 0) {
                    this._cache.set(cacheKey, data, ttl);
                }
            }
        }
        if (data instanceof Error) {
            throw data;
        } else {
            return data;
        }
    }

    private getPackageCacheKey(fullName: string, version: string): string {
        return `package-${fullName}-${version}`;
    }

    public async transportEntries(fullName: string, version: string, trkorr: string): Promise<TransportEntries> {
        const download = async (refreshPackage: boolean = false): Promise<TransportEntries> => {
            let packageData: Package;
            try {
                packageData = await this.getPackage(fullName, version, refreshPackage);
            } catch (e) {
                // Signed links are commonly refreshed after the HTTP connection
                // has been idle. Retry this safe metadata GET once if that stale
                // connection was reset; Axios retains the instance auth headers.
                if (refreshPackage && (e as AxiosError).code === 'ECONNRESET') {
                    packageData = await this.getPackage(fullName, version, true);
                } else {
                    throw e;
                }
            }
            const transport = packageData.transports.find(o => o.trkorr === trkorr);
            if (!transport) {
                throw new Error(`Transport ${trkorr} was not found in package ${fullName} ${version}.`);
            }

            if (!refreshPackage && transport.contents.download_link_expiry && transport.contents.download_link_expiry <= Date.now()) {
                return download(true);
            }

            try {
                return normalize((await this._axiosInstance.get(transport.contents.download_link)).data || {}) as TransportEntries;
            } catch (e) {
                const status = this.getErrorStatus(e);
                if (!refreshPackage && (status === 401 || status === 403)) {
                    return download(true);
                }
                throw e;
            }
        };

        return download();
    }

    public async downloadArtifact(fullName: string, version: string = 'latest'): Promise<TrmArtifact> {
        return this.fetchArtifact(fullName, version, false);
    }

    private async fetchArtifact(fullName: string, version: string, refreshPackage: boolean): Promise<TrmArtifact> {
        const packageData = await this.getPackage(fullName, version, refreshPackage);
        const chunks: Buffer[] = [];
        let buffer: Buffer;
        const logProgress = progressBar(`↓ ${fullName} ${version} {bar} {percentage}% | {value}/{total} bytes`);

        try {
            const response = await this._axiosInstance.get(packageData.download_link, {
                headers: {
                    Accept: 'application/octet-stream',
                },
                maxRedirects: 10,
                responseType: 'stream',
                validateStatus: s => s >= 200 && s < 400,
            });

            const totalBytes = Number(response.headers['content-length'] ?? 0);
            let downloadedBytes = 0;

            if (totalBytes > 0) {
                logProgress.start(totalBytes, 0);
            }

            await new Promise<void>((resolve, reject) => {
                response.data.on('data', (chunk: Buffer) => {
                    chunks.push(chunk);
                    downloadedBytes += chunk.length;

                    if (totalBytes > 0) {
                        logProgress.update(downloadedBytes);
                    }
                });

                response.data.on('end', () => resolve());
                response.data.on('error', reject);
            });

            if (totalBytes > 0) {
                logProgress.stop();
            }

            buffer = Buffer.concat(chunks);
        } catch (e) {
            try {
                logProgress.stop();
            } catch {
                // ignore stop errors
            }

            // An expired package link answers 410 Gone: viewing the package
            // again generates a new link, so retry once with it.
            if (!refreshPackage && this.getErrorStatus(e) === 410) {
                Logger.log(`Package ${fullName} ${version} download link is gone, requesting a new one`, true);
                return this.fetchArtifact(fullName, version, true);
            }

            Logger.error((e as Error).toString(), true);
            Logger.error(`Failed to fetch package ${fullName} ${version}: ${(e as AxiosError).message}`, { important: true });
            throw e;
        }

        return new TrmArtifact(buffer);
    }

    public async validatePublish(fullName: string, version: string = 'latest', isPrivate: boolean): Promise<void> {
        const status = (await this._axiosInstance.get(`/publish/check/${fullName}`, {
            params: {
                version,
                private: isPrivate ? 'X' : 'N'
            }
        })).status;
        if (status !== 204) {
            throw new Error(`Package cannot be published`);
        }
    }

    public async publish(fullName: string, version: string, artifact: TrmArtifact, additionalData?: PublishAdditionalData): Promise<PublishResult | void> {
        const fileName = `${fullName}_v${version}`.replace('.', '_') + '.trm';
        const formData = new FormData.default();
        formData.append('artifact', artifact.binary, {
            filename: fileName,
            contentType: 'application/octet-stream'
        });
        if (additionalData && additionalData.readme) {
            formData.append('readme', Buffer.from(additionalData.readme), {
                filename: 'readme.md',
                contentType: 'text/markdown'
            });
        }
        if (additionalData && additionalData.changelog) {
            formData.append('changelog', Buffer.from(additionalData.changelog), {
                filename: 'changelog.md',
                contentType: 'text/markdown'
            });
        }
        if(additionalData && additionalData.retainedCustomizing){
            formData.append('retainedCustomizing', JSON.stringify(additionalData.retainedCustomizing));
        }
        var params = { version, tags: additionalData && additionalData.tags ? additionalData.tags : undefined };
        if (!params.tags) {
            delete params.tags;
        }
        const response = await this._axiosInstance.post<Publish>(`/publish/${fullName}`, formData, {
            params,
            headers: formData.getHeaders()
        });

        this.assertStatus(response.status, [201, 202], 'Publish request');

        if (response.status === 202) { //publish is async
            let publishStatus = response.data;
            const progressPoolUrl = publishStatus.progress_pool_url;
            const logProgress = progressBar(`↑ ${fullName} ${version} {bar} {value}/{total} {message} | Last refresh: {lastRefresh}`);

            logProgress.start(publishStatus.steps, publishStatus.current_step, {
                message: publishStatus.current_step_message || '',
                lastRefresh: new Date().toLocaleTimeString()
            });

            //the outcome of a publish that can't be followed is unknown: never report it as a success
            const unknownOutcome = (reason: string) => new Error(`${reason}; the outcome of publishing ${fullName} ${version} is unknown, check the registry before publishing again.`);
            const deadline = Date.now() + PUBLISH_POLL_TIMEOUT_MS;
            let pollFailures = 0;
            try {
                if (!isPublishStatus(publishStatus)) {
                    throw unknownOutcome(`Registry returned an invalid publish status`);
                }
                while (publishStatus.current_step < publishStatus.steps) {
                    if (Date.now() >= deadline) {
                        throw unknownOutcome(`Registry publish did not complete within ${PUBLISH_POLL_TIMEOUT_MS / 60000} minutes`);
                    }
                    await new Promise(resolve => setTimeout(resolve, PUBLISH_POLL_INTERVAL_MS));
                    try {
                        publishStatus = (await this._axiosInstance.get<Publish>(progressPoolUrl)).data;
                        pollFailures = 0;
                    } catch (e) {
                        //tolerate transient failures
                        pollFailures++;
                        Logger.error(e.toString(), true);
                        if (pollFailures >= PUBLISH_POLL_MAX_FAILURES) {
                            throw unknownOutcome(`Unable to check publish status on registry (${e.message || e})`);
                        }
                        continue;
                    }
                    if (!isPublishStatus(publishStatus)) {
                        throw unknownOutcome(`Registry returned an invalid publish status`);
                    }
                    logProgress.update(publishStatus.current_step, {
                        message: publishStatus.current_step_message || '',
                        lastRefresh: new Date().toLocaleTimeString()
                    });
                }
            } finally {
                logProgress.stop();
            }

            //registry may report the outcome: a rejection or the integrity of the stored release (artifact may have been modified)
            //the registry message is meant for the publisher; the reference lets its support find the failure
            const error = publishStatus.data?.error;
            if (typeof error === 'string' && error.trim()) {
                const reference = String(progressPoolUrl || '').split(/[?#]/)[0].split('/').filter(Boolean).pop();
                throw new Error(`Registry rejected ${fullName} ${version}: ${error.trim()}${reference ? ` (publish reference ${reference})` : ''}`);
            }
            const integrity = publishStatus.data?.integrity;
            if (typeof integrity === 'string' && integrity.trim()) {
                return { integrity };
            }
        }
    }

    public async unpublish(fullName: string, version: string): Promise<void> {
        const response = await this._axiosInstance.post(`/unpublish/${fullName}`, null, {
            params: {
                version
            }
        });
        this.assertStatus(response.status, [204], 'Unpublish request');
    }

    public async deprecate(fullName: string, version: string, deprecate: Deprecate): Promise<void> {
        const response = await this._axiosInstance.post(`/deprecate/${fullName}`, {
            deprecate_note: deprecate.deprecate_note
        }, {
            params: {
                version
            }
        });
        this.assertStatus(response.status, [204], 'Deprecate request');
    }

    public async addDistTag(fullName: string, distTag: DistTagAdd): Promise<void> {
        const status = (await this._axiosInstance.put(`/package/tag/${fullName}`, distTag)).status;
        if (status !== 204) {
            throw new Error(`Cannot add tag "${distTag.tag.trim().toUpperCase()}"`);
        }
    }

    public async rmDistTag(fullName: string, distTag: DistTagRm): Promise<void> {
        const status = (await this._axiosInstance.delete(`/package/tag/${fullName}`, {
            data: distTag
        })).status;
        if (status !== 204) {
            throw new Error(`Cannot remove tag "${distTag.tag.trim().toLowerCase()}"`);
        }
    }

    public async batchCompare(packages: BatchCompareRequest): Promise<BatchCompareResponse> {
        const response = await this._axiosInstance.post('/batchCompare', packages);
        this.assertStatus(response.status, [200], 'Batch comparison request');
        return response.data;
    }

    /**
     * Sends an opt-in telemetry event. The registry is probed once with `HEAD /telemetry`: when it doesn't
     * answer (telemetry not supported, unreachable, too slow) no event is sent. Never throws.
     */
    public async telemetry(event: TelemetryRequest): Promise<void> {
        try {
            if (!(await this.isTelemetryAvailable())) {
                Logger.log(`Registry "${this.name}" doesn't accept telemetry, skipped.`, true);
                return;
            }
            await this._axiosInstance.post('/telemetry', event, { timeout: TELEMETRY_TIMEOUT_MS });
            Logger.log(`Telemetry sent to registry "${this.name}".`, true);
        } catch (e) {
            Logger.log(`Telemetry not sent to registry "${this.name}": ${e instanceof Error ? e.message : String(e)}`, true);
        }
    }

    private isTelemetryAvailable(): Promise<boolean> {
        if (!this._telemetryAvailable) {
            this._telemetryAvailable = this._axiosInstance.head('/telemetry', { timeout: TELEMETRY_TIMEOUT_MS }).then(
                response => response.status >= 200 && response.status < 300,
                () => false
            );
        }
        return this._telemetryAvailable;
    }

    public async delete(transport: BinaryTransport, options?: DeleteTransportOptions): Promise<DeletionTransport> {
        const formData = new FormData.default();
        formData.append('header', transport.header, {
            filename: 'header',
            contentType: 'application/octet-stream'
        });
        formData.append('data', transport.data, {
            filename: 'data',
            contentType: 'application/octet-stream'
        });
        if (options) {
            formData.append('options', JSON.stringify(options));
        }

        let deleteResponse;
        try {
            deleteResponse = await this._axiosInstance.post<DeleteTransportResponse>('/delete', formData, {
                headers: formData.getHeaders()
            });
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            if (RegistryProPlanRequiredError.matches(e)) {
                throw new RegistryProPlanRequiredError(this.endpoint, message, e);
            }
            throw new RegistryDeletionTransportUnavailableError(this.endpoint, message, e);
        }
        this.assertStatus(deleteResponse.status, [200], 'Deletion transport request');
        const response = deleteResponse.data;
        const deleted = response.deleted ? {
            e071: response.deleted.e071 || [],
            e071k: response.deleted.e071k || []
        } : undefined;
        if (response.empty) {
            return { empty: true, deleted };
        }
        return {
            empty: false,
            binaries: await this.downloadTransport(response as TransportDownload, 'deletion transport'),
            deleted
        };
    }

    public async diff(fullName: string, from: string, to: string, options?: ReleaseDiffOptions): Promise<ReleaseDiffReport> {
        const label = `${fullName} ${from} → ${to}`;
        const fail = (e: unknown, fallback: string): RegistryDiffError => {
            if (e instanceof RegistryDiffError) {
                return e;
            }
            const status = this.getErrorStatus(e);
            const code = (e as { response?: { code?: unknown } })?.response?.code;
            const message = e instanceof Error && e.message ? e.message : fallback;
            return new RegistryDiffError(this.endpoint, status === 501 ? `Registry doesn't support release comparison` : message,
                status, typeof code === 'string' ? code : undefined, e);
        };
        // A computed diff answers 302 to the report (followed here); a pending one 202 with a progress URL.
        const request = async (url: string, params?: Record<string, string>) => {
            const response = await this._axiosInstance.get(url, { params, maxRedirects: 5 });
            this.assertStatus(response.status, [200, 202], 'Release diff request');
            return response;
        };
        const report = (data: unknown): ReleaseDiffReport => {
            if (!isReleaseDiffReport(data)) {
                throw new RegistryDiffError(this.endpoint, `Registry returned a diff of ${label} in an unsupported format`);
            }
            return data;
        };

        let response;
        try {
            response = await request(`/diff/${fullName}`, { from, to });
        } catch (e) {
            throw fail(e, `Cannot compare ${label}`);
        }
        if (response.status === 200) {
            return report(response.data);
        }

        let progress = response.data as Publish;
        if (!isPublishStatus(progress) || typeof progress.progress_pool_url !== 'string') {
            throw new RegistryDiffError(this.endpoint, `Registry returned an invalid diff status for ${label}`);
        }
        const progressUrl = progress.progress_pool_url;
        const deadline = Date.now() + (options?.timeoutMs ?? DIFF_POLL_TIMEOUT_MS);
        const retryAfter = Number(response.headers?.['retry-after']);
        let interval = options?.pollIntervalMs
            ?? (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : DIFF_POLL_INTERVAL_MS);
        let failures = 0;
        const notify = () => options?.onProgress?.({
            step: progress.current_step, steps: progress.steps, message: progress.current_step_message
        });
        notify();
        while (progress.current_step < progress.steps && !progress.data?.error) {
            if (Date.now() >= deadline) {
                throw new RegistryDiffError(this.endpoint, `Registry did not compute the diff of ${label} in time; try again later`);
            }
            await new Promise(resolve => setTimeout(resolve, interval));
            interval = Math.min(DIFF_POLL_MAX_INTERVAL_MS, Math.round(interval * 1.5));
            try {
                progress = (await this._axiosInstance.get<Publish>(progressUrl)).data;
                failures = 0;
            } catch (e) {
                const status = this.getErrorStatus(e);
                if (status && status >= 400 && status < 500) {
                    throw fail(e, `Cannot follow the diff of ${label}`);
                }
                failures++;
                Logger.error(e.toString(), true);
                if (failures >= DIFF_POLL_MAX_FAILURES) {
                    throw fail(e, `Cannot follow the diff of ${label}`);
                }
                continue;
            }
            if (!isPublishStatus(progress)) {
                throw new RegistryDiffError(this.endpoint, `Registry returned an invalid diff status for ${label}`);
            }
            notify();
        }
        const error = progress.data?.error;
        if (typeof error === 'string' && error.trim()) {
            const code = progress.data?.code;
            throw new RegistryDiffError(this.endpoint, `Registry could not compare ${label}: ${error}`, 422,
                typeof code === 'string' ? code : 'diff_failed');
        }
        const diffUrl = progress.data?.diff_url;
        try {
            const result = typeof diffUrl === 'string' && diffUrl ? await request(diffUrl) : await request(`/diff/${fullName}`, { from, to });
            if (result.status !== 200) {
                throw new RegistryDiffError(this.endpoint, `Registry did not return the computed diff of ${label}`);
            }
            return report(result.data);
        } catch (e) {
            throw fail(e, `Cannot download the diff of ${label}`);
        }
    }

    public async search(req: SearchRequest): Promise<Search> {
        const list = (values?: string[]) => values && values.length > 0 ? values.join(',') : undefined;
        const params = _.omitBy({
            q: req?.q,
            keywords: list(req?.keywords),
            maintainers: list(req?.maintainers),
            organizations: list(req?.organizations),
            sort: req?.sort,
            page: req?.page,
            limit: req?.limit
        }, value => value === undefined || value === null || value === '');
        return this.navigationRequest<Search>('search', '/search', params, 'Package search request',
            data => Array.isArray(data?.results));
    }

    public async getPackageInfo(fullName: string, version: string = 'latest'): Promise<PackageInfo> {
        return this.packageNavigationRequest<PackageInfo>('info', fullName, version, 'Package info request',
            data => typeof data?.name === 'string' && Array.isArray(data?.versions) && typeof data?.has_namespace === 'boolean');
    }

    public async getReadme(fullName: string, version: string = 'latest'): Promise<Readme> {
        return this.packageNavigationRequest<Readme>('readme', fullName, version, 'Package README request',
            data => typeof data?.name === 'string' && (typeof data?.readme === 'string' || data?.readme === null));
    }

    public async getLicense(fullName: string, version: string = 'latest'): Promise<License> {
        const isText = (value: any) => typeof value === 'string' || value === null;
        return this.packageNavigationRequest<License>('license', fullName, version, 'Package license request',
            data => typeof data?.name === 'string' && isText(data?.license_text) && isText(data?.notice_text));
    }

    public async getManifest(fullName: string, version: string = 'latest'): Promise<PackageManifest> {
        return this.packageNavigationRequest<PackageManifest>('manifest', fullName, version, 'Package manifest request',
            data => typeof data?.name === 'string' && data?.manifest !== null && typeof data?.manifest === 'object');
    }

    public async getNamespace(fullName: string, version: string = 'latest'): Promise<Namespace> {
        return this.packageNavigationRequest<Namespace>('namespace', fullName, version, 'Package namespace request',
            data => typeof data?.namespace === 'string' && Array.isArray(data?.descriptions));
    }

    /** Successful package navigation reads are cached like {@link getPackage}, per feature, package and version. */
    private async packageNavigationRequest<T>(feature: RegistryFeature, fullName: string, version: string,
        operation: string, isValid: (data: any) => boolean): Promise<T> {
        const cacheKey = `navigation-${feature}-${fullName}-${version}`;
        const cached = this._cache.get<T>(cacheKey);
        if (cached !== undefined) {
            return cached;
        }
        const data = await this.navigationRequest<T>(feature, `/package/${feature}/${fullName}`, { version }, operation, isValid, fullName, version);
        this._cache.set(cacheKey, data);
        return data;
    }

    /**
     * GET on an optional navigation route. 501/405, a 404 without a registry error message (the route doesn't exist)
     * or an unexpected payload mean the registry doesn't implement the feature: remembered, later calls fail immediately.
     * A 404 with a registry message is an unknown or unreadable package (only for package routes).
     */
    private async navigationRequest<T>(feature: RegistryFeature, url: string, params: Record<string, unknown>, operation: string,
        isValid: (data: any) => boolean, fullName?: string, version?: string): Promise<T> {
        if (this._unsupportedFeatures.has(feature)) {
            throw new RegistryFeatureUnsupportedError(feature, this.endpoint);
        }
        let response;
        try {
            response = await this._axiosInstance.get(url, { params });
        } catch (e) {
            const status = this.getErrorStatus(e);
            if (status === 501 || status === 405 || (status === 404 && !this.hasRegistryErrorMessage(e))) {
                this._unsupportedFeatures.add(feature);
                throw new RegistryFeatureUnsupportedError(feature, this.endpoint, status, e);
            }
            if (status === 404 && fullName !== undefined) {
                throw new RegistryPackageNotFoundError(fullName, version, this.endpoint, e);
            }
            throw e;
        }
        this.assertStatus(response.status, [200], operation);
        if (!isValid(response.data)) {
            this._unsupportedFeatures.add(feature);
            throw new RegistryFeatureUnsupportedError(feature, this.endpoint, response.status);
        }
        return response.data;
    }

    /** Whether a failed request carries a registry error body (`{ message }`), as opposed to e.g. an HTML "Cannot GET" page. */
    private hasRegistryErrorMessage(error: unknown): boolean {
        const registryError = error as {
            response?: any;
            axiosError?: AxiosError;
            isAxiosError?: boolean;
        };
        const body = registryError.axiosError
            ? registryError.axiosError.response?.data
            : registryError.isAxiosError ? registryError.response?.data : registryError.response;
        return !!body && typeof body === 'object' && !Array.isArray(body) && typeof body.message === 'string';
    }

    public async transport(trkorr: string, target?: string): Promise<BinaryTransport> {
        const response = await this._axiosInstance.get<TransportDownload>(`/transport/${trkorr}`, {
            params: {
                target: target || undefined
            }
        });
        this.assertStatus(response.status, [200], 'Transport request');
        const transportDownload = response.data;

        return this.downloadTransport(transportDownload, trkorr);
    }

    private async downloadTransport(transportDownload: TransportDownload, label: string): Promise<BinaryTransport> {
        const chunks: Buffer[] = [];
        let buffer: Buffer;
        //from cache if it exists, else ignore
        const ping: Ping | undefined = this._cache.get('ping') && !(this._cache.get('ping') instanceof Error) ? this._cache.get('ping') : undefined;

        const logProgress = progressBar(`↓ ${label} {bar} {percentage}% | {value}/{total} bytes`);

        try {
            const response = await this._axiosInstance.get(transportDownload.download_link, {
                headers: {
                    Accept: 'application/octet-stream',
                },
                maxRedirects: 10,
                responseType: 'stream',
                validateStatus: s => s >= 200 && s < 400,
            });

            const totalBytes = Number(response.headers['content-length'] ?? 0);
            let downloadedBytes = 0;

            if (totalBytes > 0) {
                logProgress.start(totalBytes, 0);
            }

            await new Promise<void>((resolve, reject) => {
                response.data.on('data', (chunk: Buffer) => {
                    chunks.push(chunk);
                    downloadedBytes += chunk.length;

                    if (totalBytes > 0) {
                        logProgress.update(downloadedBytes);
                    }
                });

                response.data.on('end', () => resolve());
                response.data.on('error', reject);
            });

            if (totalBytes > 0) {
                logProgress.stop();
            }
            buffer = Buffer.concat(chunks);
        } catch (e) {
            try {
                logProgress.stop();
            } catch {
                // ignore stop errors
            }

            Logger.error((e as Error).toString(), true);
            Logger.error(`Failed to download transport ${label}: ${(e as AxiosError).message}`, { important: true });
            throw e;
        }
        const checksum = createHash("sha512").update(buffer).digest("base64");
        if (checksum !== transportDownload.checksum) {
            Logger.error(`SECURITY ISSUE! Transport ${label} integrity does NOT match!`, { important: true });
            Logger.error(`SECURITY ISSUE! Expected SHA is ${transportDownload.checksum}, received SHA is ${checksum}`, { important: true });
            Logger.error(`SECURITY ISSUE! Please, report the issue to ${this.ping && ping.alert_email ? ping.alert_email : 'registry support team'}`, { important: true });
            throw new Error(`Cannot continue due to security issues.`);
        }
        const zip = new AdmZip.default(buffer);
        //we can't assume custom registries will mark K and R file with comment in zip
        //keeping it simple here with name starts with
        const kFile = zip.getEntries().find(o => o.name.startsWith('K'));
        const rFile = zip.getEntries().find(o => o.name.startsWith('R'));
        if (!kFile) {
            throw new Error(`Missing header in transport!`);
        }
        if (!rFile) {
            throw new Error(`Missing data in transport!`);
        }
        return {
            header: kFile.getData(),
            data: rFile.getData()
        };
    }

}
