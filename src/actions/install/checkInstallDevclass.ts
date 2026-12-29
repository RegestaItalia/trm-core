import { Step } from "@simonegaffurini/sammarksworkflow";
import { InstallWorkflowContext } from ".";
import { Logger } from "trm-commons";
import { DEVCLASS, TADIR } from "../../client";
import { SystemConnector } from "../../systemConnector";
import { flattenDevclasses } from "./addNamespace";
import { getOwningInstallation } from "../commons/utils";

async function getTree(devclass: DEVCLASS): Promise<DEVCLASS[]> {
    return [devclass, ...(await SystemConnector.getSubpackages(devclass)).map(o => o.devclass)];
}

/** SAP packages the installation being updated already has: they can always be used again. */
async function getOwnDevclasses(context: InstallWorkflowContext): Promise<Set<DEVCLASS>> {
    if (!context.runtime.update) {
        return new Set();
    }
    const root = context.runtime.update.getDevclass();
    return new Set([
        ...(root ? await getTree(root) : []),
        ...(context.runtime.previousInstallPackages || []).map(o => o.installDevclass)
    ].map(o => o.trim().toUpperCase()));
}

/**
 * Checks that an install package doesn't already hold something else: an uninstall or an update would delete it
 * with the TRM package. An empty package (e.g. created in advance) can be used. With `checks.noExistingObjects`
 * a package that isn't empty is taken over (see {@link warnExtraObjects}); `$TMP` is never allowed.
 *
 * @param releaseDevclasses Every install package of the release, `undefined` while they are being chosen:
 * subpackages can't be judged yet.
 */
async function checkExistingDevclass(context: InstallWorkflowContext, devclass: DEVCLASS, ownDevclasses: Set<DEVCLASS>, releaseDevclasses?: DEVCLASS[]): Promise<true | string> {
    //trm-server and trm-rest can already be there, installed with abapGit
    if (ownDevclasses.has(devclass) || context.runtime.isTrmServer || context.runtime.isTrmRest) {
        return true;
    }
    if (devclass === '$TMP') {
        return `ABAP package $TMP can't be used to install: choose another package.`;
    }
    if (!(await SystemConnector.getDevclass(devclass))) {
        return true;
    }
    let content: string;
    const objects = (await SystemConnector.getDevclassObjects(devclass, false)).filter(o => !(o.pgmid === 'R3TR' && o.object === 'DEVC'));
    if (objects.length > 0) {
        content = `${objects.length} ${objects.length === 1 ? 'object' : 'objects'}`;
    } else if (releaseDevclasses) {
        const other = (await SystemConnector.getSubpackages(devclass)).map(o => o.devclass.trim().toUpperCase())
            .find(o => !releaseDevclasses.includes(o) && !ownDevclasses.has(o));
        content = other && `subpackage ${other}`;
    }
    if (!content) {
        return true;
    }
    if (context.rawInput.installData.checks?.noExistingObjects) {
        Logger.log(`ABAP package ${devclass} already exists on target system and is not empty (${content}): taken over`, true);
        return true;
    }
    return `ABAP package ${devclass} already exists and is not empty (${content}): choose another package, or install without object check (expert mode).`;
}

/**
 * Warns about what the SAP packages taken over (`checks.noExistingObjects`) hold and the release doesn't ship. This
 * install doesn't overwrite nor delete it, but it's now in the SAP packages of the installation: the next update or
 * the uninstall deletes it (see planInstalledPackageCleanup). The summary of the install repeats it.
 */
async function warnExtraObjects(context: InstallWorkflowContext, installDevclasses: DEVCLASS[], ownDevclasses: Set<DEVCLASS>): Promise<void> {
    if (!context.rawInput.installData.checks?.noExistingObjects || context.runtime.isTrmServer || context.runtime.isTrmRest) {
        return;
    }
    const key = (o: Pick<TADIR, 'pgmid' | 'object' | 'objName'>) => [o.pgmid, o.object, o.objName].map(v => v.trim().toUpperCase()).join(' ');
    const shipped = new Set((context.runtime.transports?.tadir?.binaries?.entries?.tadir || []).map(key));
    const devclasses = new Set<DEVCLASS>();
    for (const devclass of installDevclasses) {
        if (!ownDevclasses.has(devclass) && await SystemConnector.getDevclass(devclass)) {
            (await getTree(devclass)).map(o => o.trim().toUpperCase()).filter(o => !ownDevclasses.has(o)).forEach(o => devclasses.add(o));
        }
    }
    const extra = new Map<string, DEVCLASS>();
    for (const devclass of devclasses) {
        if (!installDevclasses.includes(devclass)) {
            extra.set(`R3TR DEVC ${devclass}`, devclass);
        }
        for (const object of await SystemConnector.getDevclassObjects(devclass, false)) {
            //generated objects (e.g. the SQL views of a CDS) come and go with the object that generates them
            if (!['DEVC', 'NSPC'].includes(object.object.trim().toUpperCase()) && (object.genflag || '').trim().toUpperCase() !== 'X' && !shipped.has(key(object))) {
                extra.set(key(object), devclass);
            }
        }
    }
    if (extra.size === 0) {
        return;
    }
    const packages = [...new Set(extra.values())].join(', ');
    const message = `${extra.size} existing ${extra.size === 1 ? 'object' : 'objects'} in ABAP ${packages.includes(',') ? 'packages' : 'package'} ${packages} ${extra.size === 1 ? "isn't" : "aren't"} part of "${context.rawInput.packageData.name}". This install keeps ${extra.size === 1 ? 'it' : 'them'}, but the next update or the uninstall will delete ${extra.size === 1 ? 'it' : 'them'}: move ${extra.size === 1 ? 'it' : 'them'} to another ABAP package to avoid it.`;
    context.runtime.extraObjectsWarning = message;
    Logger.warning(`${message}\n${[...extra].map(([object, devclass]) => `${object} (${devclass})`).join('\n')}`, { important: true });
}

/**
 * Validates one install package name chosen by the user, so the prompt can ask again: it must be
 * outside the SAP packages of the other installed TRM packages and, when it exists, contain none of
 * their root packages and no objects. check-install-devclass repeats the check on the final choice.
 */
export async function validateInstallDevclass(context: InstallWorkflowContext, devclass: DEVCLASS): Promise<true | string> {
    const systemPackages = context.rawInput.contextData.systemPackages || [];
    const owner = await getOwningInstallation(devclass, systemPackages, context.runtime.update);
    if (owner) {
        return `ABAP package ${devclass} belongs to installed TRM package "${owner.packageName}": choose a package outside of it.`;
    }
    if (await SystemConnector.getDevclass(devclass)) {
        const roots = new Map(systemPackages.filter(o => o !== context.runtime.update && o.getDevclass()).map(o => [o.getDevclass().trim().toUpperCase(), o]));
        for (const subpackage of await SystemConnector.getSubpackages(devclass)) {
            const nested = roots.get(subpackage.devclass.trim().toUpperCase());
            if (nested) {
                return `ABAP package ${devclass} contains package ${subpackage.devclass} of installed TRM package "${nested.packageName}": choose a package outside of it.`;
            }
        }
    }
    return await checkExistingDevclass(context, devclass, await getOwnDevclasses(context));
}

/**
 * Workflow step that rejects an install whose target ABAP packages would nest it with another
 * installed TRM package, before anything is locked or installed.
 *
 * 1- collect the ABAP package trees of the other installed TRM packages
 *
 * 2- reject install packages inside one of those trees
 *
 * 3- reject existing install packages that contain another TRM package
 *
 * 4- reject $TMP and existing install packages that are not empty
 *
 * 5- when they are taken over, warn about the objects they hold that aren't part of the release
 *
 * On update, the package's own installed tree stays allowed, also when it is already nested
 * in another TRM package.
 *
*/
export const checkInstallDevclass: Step<InstallWorkflowContext> = {
    name: 'check-install-devclass',
    run: async (context: InstallWorkflowContext): Promise<void> => {
        const replacements = context.rawInput.installData.installDevclass.replacements;
        const installDevclasses = [...new Set(flattenDevclasses(context.runtime.package.hierarchy)
            .map(originalDevclass => replacements.find(o => o.originalDevclass === originalDevclass)?.installDevclass || originalDevclass)
            .map(devclass => devclass.trim().toUpperCase()))];

        Logger.loading(`Checking installed packages...`);
        const updateRoot = context.runtime.update?.getDevclass();
        const ownTree = new Set(updateRoot ? await getTree(updateRoot) : []);

        //1- collect the ABAP package trees of the other installed TRM packages
        const owners = new Map<DEVCLASS, string>();
        const otherRoots = new Map<DEVCLASS, string>();
        for (const trmPackage of context.rawInput.contextData.systemPackages || []) {
            const root = trmPackage.getDevclass();
            if (!root || trmPackage === context.runtime.update) {
                continue;
            }
            otherRoots.set(root, trmPackage.packageName);
            const tree = await getTree(root);
            //installed package already nested in this one: its own tree is not owned by this one
            const containsOwn = updateRoot && tree.includes(updateRoot);
            for (const devclass of tree) {
                if (!(containsOwn && ownTree.has(devclass))) {
                    owners.set(devclass, trmPackage.packageName);
                }
            }
        }

        //2- reject install packages inside one of those trees
        for (const devclass of installDevclasses) {
            const owner = owners.get(devclass);
            if (owner) {
                throw new Error(`ABAP package ${devclass} belongs to installed TRM package "${owner}": choose a package outside of it.`);
            }
        }

        //3- reject existing install packages that contain another TRM package
        for (const devclass of installDevclasses) {
            if (ownTree.has(devclass) || !(await SystemConnector.getDevclass(devclass))) {
                continue;
            }
            for (const subpackage of await getTree(devclass)) {
                const nested = otherRoots.get(subpackage);
                if (nested) {
                    throw new Error(`ABAP package ${devclass} contains package ${subpackage} of installed TRM package "${nested}": choose a package outside of it.`);
                }
            }
        }

        //4- reject $TMP and existing install packages that are not empty
        const ownDevclasses = await getOwnDevclasses(context);
        for (const devclass of installDevclasses) {
            const valid = await checkExistingDevclass(context, devclass, ownDevclasses, installDevclasses);
            if (valid !== true) {
                throw new Error(valid);
            }
        }

        //5- when they are taken over, warn about the objects they hold that aren't part of the release
        await warnExtraObjects(context, installDevclasses, ownDevclasses);
    }
}
