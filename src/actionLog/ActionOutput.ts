import { Logger, LogLine, LogLineType } from "trm-commons";
import type { ActionLogOutputLine } from "../client/struct/ActionLog";
import { isActionOutputEnabled } from "../commons/session";

/** Lines kept for the full output of an action: the oldest are dropped beyond this. */
export const ACTION_OUTPUT_MAX_LINES = 50000;
/** Characters of a row of the full output (/ATRM/LOG_OUT_TEXT). */
export const ACTION_OUTPUT_ROW_LENGTH = 200;

type BufferedLine = Pick<LogLine, 'type' | 'text' | 'debug' | 'timestamp' | 'caller'>;

var _buffer: BufferedLine[] = [];
var _dropped = 0;
var _paused = 0;

function capture(line: BufferedLine): void {
    if (_paused > 0 || !isActionOutputEnabled()) {
        return;
    }
    _buffer.push(line);
    if (_buffer.length > ACTION_OUTPUT_MAX_LINES) {
        // drop in blocks: one splice per thousand lines instead of a shift per line
        const excess = _buffer.length - ACTION_OUTPUT_MAX_LINES + 1000;
        _buffer.splice(0, excess);
        _dropped += excess;
    }
}

// Everything logged in the session, whatever the logger: the same lines as the CLI log file (cli_log).
// A host with an older trm-commons, without listeners, has no full output.
if (typeof Logger?.addListener === 'function') {
    Logger.addListener(line => capture(line));
}

/** Adds a line to the full output without printing it, e.g. the error that ends an action. */
export function appendActionOutput(type: LogLineType, text: string, debug = false): void {
    capture({ type, text, debug, timestamp: new Date(), caller: '' });
}

/** Runs `fn` without capturing what it logs, e.g. the requests that send the full output itself. */
export async function withoutActionOutput<T>(fn: () => Promise<T>): Promise<T> {
    _paused++;
    try {
        return await fn();
    } finally {
        _paused--;
    }
}

/** Returns the rows of the lines logged since the previous call, and forgets them. */
export function takeActionOutput(): ActionLogOutputLine[] {
    const lines = _buffer;
    const dropped = _dropped;
    _buffer = [];
    _dropped = 0;
    const rows: ActionLogOutputLine[] = [];
    if (dropped > 0) {
        rows.push(...toActionOutputRows({
            type: 'WARN', debug: false, caller: '', timestamp: lines[0]?.timestamp || new Date(),
            text: `${dropped} earlier lines were dropped: the full output keeps the last ${ACTION_OUTPUT_MAX_LINES} lines.`
        }));
    }
    lines.forEach(line => rows.push(...toActionOutputRows(line)));
    return rows;
}

/** Forgets the lines logged so far. */
export function clearActionOutput(): void {
    _buffer = [];
    _dropped = 0;
}

/** SAP TIMESTAMPL (UTC) of a date, e.g. `20261210105605.1230000`. */
export function toSapTimestampl(date: Date): string {
    const pad = (value: number, length = 2) => String(value).padStart(length, '0');
    return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
        `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}` +
        `.${pad(date.getUTCMilliseconds(), 3)}0000`;
}

/**
 * Rows of a logged line: its text as the CLI log file writes it (caller, then text), a row per text line
 * and per {@link ACTION_OUTPUT_ROW_LENGTH} characters. The rows after the first continue it.
 */
export function toActionOutputRows(line: BufferedLine): ActionLogOutputLine[] {
    const text = line.caller ? `${line.caller}   ${line.text}` : `${line.text}`;
    const loggedAt = toSapTimestampl(line.timestamp);
    const chunks: string[] = [];
    for (const textLine of text.split(/\r?\n/)) {
        // tabs and other control characters don't display in SAP
        const clean = textLine.replace(/\t/g, '    ').replace(/[\u0000-\u001f\u007f]/g, '');
        if (clean.length === 0) {
            chunks.push('');
        }
        for (let offset = 0; offset < clean.length; offset += ACTION_OUTPUT_ROW_LENGTH) {
            chunks.push(clean.substring(offset, offset + ACTION_OUTPUT_ROW_LENGTH));
        }
    }
    return chunks.map((chunk, index) => ({
        lineType: line.type,
        loggedAt,
        debug: line.debug,
        cont: index > 0,
        text: chunk
    }));
}
