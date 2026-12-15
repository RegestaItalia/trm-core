import * as objKeysNormalizer from "object-keys-normalizer";

/**
 * Copies the plain objects and arrays of a value, at any depth: object-keys-normalizer renames the keys
 * of the objects it is given in place. Anything else (Buffers, dates, class instances) is kept as is,
 * like the normalizer does.
 */
function copyPlain(value: any): any {
    if (value && value.constructor === Array) {
        return value.map(copyPlain);
    }
    if (value && value.constructor === Object) {
        const copy = {};
        Object.keys(value).forEach(key => {
            copy[key] = copyPlain(value[key]);
        });
        return copy;
    }
    return value;
}

/**
 * Returns `arg` with its keys renamed (camel case by default), at any depth. `arg` is not changed:
 * callers keep using the objects they pass (e.g. an RFC call argument they read again afterwards).
 */
export function normalize(arg: any, kind?: string) {
    return objKeysNormalizer.normalizeKeys(copyPlain(Array.isArray(arg) ? arg : { ...arg }), kind || 'camel');
}
