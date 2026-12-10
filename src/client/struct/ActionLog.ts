/** Role of a transport in a TRM action, as recorded in the SAP action log (/ATRM/LOG_TR_ROLE). */
export type ActionLogTransportRole = 'DEVC' | 'TADIR' | 'LANG' | 'CUST' | 'BKP' | 'DELE' | 'LAND' | 'DUMMY' | 'CG3Z';

/** What a TRM action did to a transport (/ATRM/LOG_EVENT). */
export type ActionLogTransportEvent = 'CREATE' | 'RELEASE' | 'FORWARD' | 'IMPORT' | 'DELETE' | 'DEQUEUE' | 'RESTORE';

/** Final status of a TRM action (/ATRM/LOG_STATUS): success, failed, rolled back. */
export type ActionLogStatus = 'S' | 'F' | 'B';

/** A TRM action starting (/ATRM/LOG_ACTION_START). SAP sets user and timestamp. */
export interface ActionLogStart {
    /** 32 characters. */
    actionId: string;
    /** TRM session ID, at most 36 characters. */
    sessionId: string;
    actionName: string;
    /** Action that started this one, e.g. the install of a package installing its dependency. */
    parentActionId?: string;
    packageName?: string;
    packageRegistry?: string;
    version?: string;
}

/** An event on a transport in a TRM action (/ATRM/LOG_EVT_IN). SAP sets user and timestamp. */
export interface ActionLogEvent {
    trkorr: string;
    event: ActionLogTransportEvent;
    /** First role recorded for the transport in the action wins. */
    role?: ActionLogTransportRole;
    /** TMS system, e.g. of an import. */
    target?: string;
    /** tp return code, e.g. of an import. */
    retcode?: number;
}

/** Type of a line of the full output of a TRM action (/ATRM/LOG_OUT_TYPE), as trm-commons logs it. */
export type ActionLogOutputLineType = 'WAIT' | 'OK  ' | 'ERR ' | 'WARN' | 'INFO' | 'LOG ' | 'TABL' | 'REG ' | 'TREE';

/**
 * A row of the full output of a TRM action (/ATRM/LOG_OUT), kept in the SAP application log (SLG1).
 * A logged message takes a row per text line and per 200 characters: the rows after the first continue it.
 */
export interface ActionLogOutputLine {
    lineType: ActionLogOutputLineType;
    /** UTC time stamp (TIMESTAMPL), e.g. `20261210105605.1230000`. */
    loggedAt: string;
    /** The message is flagged as debug. */
    debug: boolean;
    /** The row continues the message of the previous row. */
    cont: boolean;
    /** At most 200 characters. */
    text: string;
}
