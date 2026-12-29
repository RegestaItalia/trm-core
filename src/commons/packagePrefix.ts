import { PackageHierarchy } from "./PackageHierarchy";

function clean(devclass: string): string {
    return (devclass || '').trim().toUpperCase();
}

/**
 * Finds the first subpackage that doesn't follow the abapGit PREFIX folder logic: the name of every
 * subpackage must be the name of its parent package followed by something else (`ZFOO` -> `ZFOO_BAR` -> `ZFOO_BAR_UI`).
 *
 * @returns The offending subpackage and its parent, `undefined` when the whole hierarchy follows the logic.
 */
export function findPrefixViolation(hierarchy: PackageHierarchy): { devclass: string, parentcl: string } | undefined {
    const parentcl = clean(hierarchy.devclass);
    for (const sub of hierarchy.sub) {
        const devclass = clean(sub.devclass);
        //as in abapGit, a lone separator is not a name
        if (!devclass.startsWith(parentcl) || !devclass.slice(parentcl.length).replace(/^_/, '')) {
            return { devclass, parentcl };
        }
        const violation = findPrefixViolation(sub);
        if (violation) {
            return violation;
        }
    }
    return undefined;
}

/** Renames a package of a PREFIX hierarchy after its root: the new root name + the rest of the original name. */
export function replacePackagePrefix(devclass: string, originalRoot: string, installRoot: string): string {
    return `${clean(installRoot)}${clean(devclass).slice(clean(originalRoot).length)}`;
}
