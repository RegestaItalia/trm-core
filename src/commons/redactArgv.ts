/** Names of options and JSON keys whose value is a secret. */
const SECRET_NAME = /pass|pwd|secret|token|auth|credential|cookie|connection-?args|private-?key|api-?key/i;
export const REDACTED = '***';

function isSecretOption(option: string, secretOptions: string[]): boolean {
    return secretOptions.includes(option) || (option.startsWith('--') && SECRET_NAME.test(option));
}

/** A copy of a value with the values of secret keys (e.g. `passwd`, `token`) masked, at any depth. */
export function redactSecrets<T>(value: T): T {
    const redact = (item: any, seen: WeakSet<object>): any => {
        if (item && typeof item === 'object') {
            if (seen.has(item)) {
                return '[Circular]';
            }
            seen.add(item);
            if (Array.isArray(item)) {
                return item.map(entry => redact(entry, seen));
            }
            const out: Record<string, any> = {};
            for (const key of Object.keys(item)) {
                out[key] = SECRET_NAME.test(key) ? REDACTED : redact(item[key], seen);
            }
            return out;
        }
        return item;
    };
    return redact(value, new WeakSet<object>());
}

/** Masks the values of secret keys in a JSON value, or returns undefined when the text isn't a JSON object or array. */
function redactJson(text: string): string | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        return undefined;
    }
    try {
        return JSON.stringify(redactSecrets(JSON.parse(trimmed)));
    } catch {
        return undefined;
    }
}

function redactValue(value: string): string {
    return redactJson(value) ?? value;
}

/**
 * A command line with its secrets masked: values of secret options (`--password x`, `--password=x`, `-px`
 * when `-p` is a secret option) and secret keys of JSON values (`{"passwd":"x"}`).
 * @param argv command line, e.g. `process.argv`
 * @param secretOptions options of the host whose value is a secret, e.g. `-p`
 */
export function redactArgv(argv: string[], secretOptions: string[] = []): string[] {
    const out: string[] = [];
    let maskNext = false;
    for (const arg of argv) {
        if (maskNext) {
            maskNext = false;
            out.push(REDACTED);
            continue;
        }
        if (arg === '--') {
            out.push(arg);
            continue;
        }
        if (arg.startsWith('--')) {
            const eq = arg.indexOf('=');
            const option = eq >= 0 ? arg.substring(0, eq) : arg;
            if (isSecretOption(option, secretOptions)) {
                if (eq >= 0) {
                    out.push(`${option}=${REDACTED}`);
                } else {
                    out.push(arg);
                    maskNext = true;
                }
                continue;
            }
            out.push(eq >= 0 ? `${option}=${redactValue(arg.substring(eq + 1))}` : arg);
            continue;
        }
        if (/^-[^-]/.test(arg)) {
            const option = arg.substring(0, 2);
            if (secretOptions.includes(option)) {
                if (arg.length > 2) {
                    out.push(`${option}${REDACTED}`);
                } else {
                    out.push(arg);
                    maskNext = true;
                }
                continue;
            }
            out.push(arg);
            continue;
        }
        out.push(redactValue(arg));
    }
    return out;
}
