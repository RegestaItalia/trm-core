import { randomUUID } from "crypto";
import { CliLogFileLogger, Logger } from "trm-commons";

var _sessionId: string | undefined;

/**
 * ID of this TRM session: one per process, shared by the CLI log file, the `X-TRM-SESSION-ID` header
 * and the SAP action log (transaction /ATRM/LOG).
 *
 * Generated on first use. A client that creates its log file before calling this passes the ID
 * to the logger; a logger that generated its own ID (an older client) keeps its ID for the session.
 */
export function getSessionId(): string {
    if (!_sessionId) {
        _sessionId = Logger.logger instanceof CliLogFileLogger ? Logger.logger.getSessionId() : randomUUID();
    }
    return _sessionId;
}

/** Sets the ID of this TRM session, e.g. one assigned by the host application. */
export function setSessionId(sessionId: string): void {
    if (!sessionId || !sessionId.trim()) {
        throw new Error(`Invalid session ID.`);
    }
    if (sessionId.length > 36) {
        throw new Error(`Session ID "${sessionId}" exceeds 36 characters.`);
    }
    _sessionId = sessionId;
}

/** The application running trm-core, e.g. trm-client, a GUI or a plugin. */
export type HostInfo = {
    name: string,
    version?: string,
    /** Command line, e.g. `process.argv`: logged with secrets masked. */
    argv?: string[],
    /**
     * Options of the command line whose value is a secret, e.g. `-p`: long options named like a secret
     * (`--password`, `--registry-auth`, `--connection-args`...) and secret keys of JSON values are masked anyway.
     */
    secretOptions?: string[]
};

var _hostInfo: HostInfo | undefined;

/** Sets the application running trm-core: the session log names it. */
export function setHostInfo(hostInfo: HostInfo): void {
    if (!hostInfo || !hostInfo.name || !hostInfo.name.trim()) {
        throw new Error(`Invalid host name.`);
    }
    _hostInfo = {
        ...hostInfo,
        argv: hostInfo.argv ? [...hostInfo.argv] : undefined,
        secretOptions: hostInfo.secretOptions ? [...hostInfo.secretOptions] : undefined
    };
}

/** The application running trm-core, if it set it. */
export function getHostInfo(): HostInfo | undefined {
    return _hostInfo;
}

var _actionOutputEnabled = true;

/**
 * Whether the full log of each TRM action is saved on the system (application log, transaction /ATRM/LOG).
 * On by default; when off, the action log itself is still written.
 */
export function setActionOutputEnabled(enabled: boolean): void {
    _actionOutputEnabled = enabled !== false;
}

/** Whether the full log of each TRM action is saved on the system. */
export function isActionOutputEnabled(): boolean {
    return _actionOutputEnabled;
}
