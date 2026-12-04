/** A tp import step, named after the letter of its log file (`<SID><step><number>.<target>` in `DIR_TRANS/log`). */
export type ImportLogStep = 'P' | 'L' | 'H' | 'A' | 'I' | 'V' | 'R' | 'G';

/** The log of a tp import step, as read from the transport directory. */
export type ImportStepLog = {
    step: ImportLogStep,
    fileName: string,
    log: Buffer
}

/** Steps of an import, in execution order. */
export const IMPORT_LOG_STEPS: ImportLogStep[] = ['L', 'H', 'A', 'I', 'V', 'R', 'G'];

/** Steps of a test import. */
export const TEST_IMPORT_LOG_STEPS: ImportLogStep[] = ['P'];

const IMPORT_LOG_STEP_NAMES: Record<ImportLogStep, string> = {
    P: 'Test import',
    L: 'Command file import',
    H: 'Dictionary import',
    A: 'Dictionary activation',
    I: 'Main import',
    V: 'Version management',
    R: 'After-import methods',
    G: 'Generation'
};

/** The errors of the last run of an import step. */
export type ImportStepErrors = {
    /** `ETP111` exit code of the last run, undefined when the run didn't end. */
    exitCode?: number,
    /** Error lines of the last run, without repetitions. */
    errors: string[]
}

// No "g" flag: tested once per line (a shared "g" regex carries lastIndex across lines).
const BLOCK_START_REGEX = /^\d\s*ETP199X/;
const EXIT_CODE_REGEX = /^\d\s*ETP111\s.*:\s*"(\d+)"/;
// `<level>E<message id><X or space><text>`, e.g. `2EEPU161 Program "Z": Syntax error in line "000008"`
const ERROR_LINE_REGEX = /^\dE([A-Z][A-Z0-9]{2}\d{3})X?\s?(.*)$/;
// Newer releases (DDIC activation): `A<level>E<message class> <number> <text>`, e.g. `A3EESDDL_PARSER_MSG 004 The data source ...`
const CLASS_ERROR_LINE_REGEX = /^A\dE(\S+)\s(\d{3})\s(.*)$/;
// Text of a syntax error, logged after the line with the program and the line number
const SYNTAX_ERROR_TEXT_ID = 'EPU164';
/**
 * Joins a text that tp logs as quoted chunks of 50 characters, e.g. `"Field 'X' is unknown. It is nei""ther in ..."`.
 * tp trims the spaces around each chunk, so a text split right at a space loses it (`with""formal`): the chunks
 * are joined as they are, which is right for the more frequent split in the middle of a word. Any other text is
 * returned as is.
 */
function joinTextChunks(text: string): string {
    const match = /^"(.*)"$/.exec(text.trim());
    if (!match) {
        return text.trim();
    }
    const chunks = match[1].split('""');
    if (chunks.some(chunk => chunk.includes('"'))) {
        return text.trim();
    }
    return chunks.join('').trim();
}

/**
 * Reads the errors of an import step log. A step log keeps every run of the step: only the last one
 * (from the last `ETP199X` line) is read. The text of a syntax error is joined to the line before it,
 * which names the program and the line.
 */
export function parseImportStepLog(log: string): ImportStepErrors {
    const lines = log.split(/\r?\n/);
    let start = 0;
    lines.forEach((line, index) => {
        if (BLOCK_START_REGEX.test(line)) {
            start = index;
        }
    });
    let exitCode: number | undefined;
    const errors: string[] = [];
    for (const line of lines.slice(start)) {
        let match: RegExpExecArray | null;
        if ((match = EXIT_CODE_REGEX.exec(line))) {
            exitCode = parseInt(match[1]);
        } else if ((match = ERROR_LINE_REGEX.exec(line))) {
            const text = joinTextChunks(match[2]);
            if (match[1] === SYNTAX_ERROR_TEXT_ID && errors.length > 0) {
                errors[errors.length - 1] = `${errors[errors.length - 1]}: ${text}`;
            } else if (text) {
                errors.push(text);
            }
        } else if ((match = CLASS_ERROR_LINE_REGEX.exec(line))) {
            errors.push(match[3].trim());
        }
    }
    return { exitCode, errors: Array.from(new Set(errors)) };
}

/** Logs are UTF-8 on Unicode systems and in the system code page otherwise (read as Latin-1). */
function decodeLog(log: Buffer): string {
    const text = log.toString('utf8');
    return text.includes('\uFFFD') ? log.toString('latin1') : text;
}

/**
 * The errors of the failed steps of an import, in execution order and without repetitions, each prefixed with
 * its step. Steps whose last run ended with a return code below 8 are skipped.
 */
export function getImportLogErrors(logs: ImportStepLog[], failureRc: number): string[] {
    const errors: string[] = [];
    for (const { step, log } of logs) {
        const parsed = parseImportStepLog(decodeLog(log));
        if (parsed.exitCode !== undefined && parsed.exitCode < failureRc) {
            continue;
        }
        for (const error of parsed.errors) {
            errors.push(`${IMPORT_LOG_STEP_NAMES[step]}: ${error}`);
        }
    }
    return Array.from(new Set(errors));
}
