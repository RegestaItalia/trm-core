import { Step } from "@simonegaffurini/sammarksworkflow";
import { InstallWorkflowContext } from ".";
import { adjustTrmServerRestDevclass, findPrefixViolation, getPackageNamespace, replacePackagePrefix } from "../../commons";
import { SystemConnector } from "../../systemConnector";
import { Logger, Inquirer, Question } from "trm-commons";
import { flattenDevclasses, getInstallNamespace } from "./addNamespace";
import { validateInstallDevclass } from "./checkInstallDevclass";

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function _validateDevclass(input: string, namespaces?: string[]): string | true {
    const sInput: string = input.trim().toUpperCase();
    if (sInput.length > 30) {
        return `Package name must not exceede 30 characters limit.`;
    }
    if (namespaces) {
        namespaces = [...new Set(namespaces)]; //unique
        if (!namespaces.some(ns => sInput.startsWith(ns))) {
            return `Package name must use one of the following namespaces: ${namespaces.join(', ')}.`;
        } else {
            return true;
        }
    } else {
        return true;
    }
}

/**
 * Temporary names proposed for a release with manifest `preferTemporary`: `$` replaces the namespace of each package.
 * Only for a first install (an update keeps the installed packages where they are), and not when a package is
 * explicitly mapped to a transportable one, as temporary and transportable packages can't be mixed.
 */
function _getTemporaryNames(context: InstallWorkflowContext, originalDevclasses: string[]): Map<string, string> | undefined {
    if (context.runtime.package.data?.manifest?.preferTemporary !== true || context.runtime.update
        || !context.rawInput.installData.installDevclass.replacements.every(o => o.installDevclass.trim().startsWith('$'))) {
        return undefined;
    }
    const names = new Map(originalDevclasses.map(o => [o, `$${o.slice(getPackageNamespace(o).length)}`]));
    //different namespaces can end up with the same name, and $TMP is not a package of its own
    if (new Set(names.values()).size !== names.size || [...names.values()].some(o => o === '$TMP' || o === '$')) {
        Logger.log(`Package prefers temporary SAP packages, but their names can't be derived: original names are proposed`, true);
        return undefined;
    }
    return names;
}

/** Checks a root package name and the names the prefix logic derives from it for the subpackages. */
async function _validatePrefixRoot(context: InstallWorkflowContext, originalDevclasses: string[], input: string, checkSystem: boolean): Promise<string | true> {
    const [originalRoot, ...originalSubpackages] = originalDevclasses;
    const valid = _validateDevclass(input);
    if (valid !== true) {
        return valid;
    }
    const subpackages = originalSubpackages.map(o => replacePackagePrefix(o, originalRoot, input));
    const invalid = subpackages.find(o => _validateDevclass(o) !== true);
    if (invalid) {
        return `Subpackage ${invalid}: ${_validateDevclass(invalid)}`;
    }
    if (checkSystem) {
        for (const devclass of [input.trim().toUpperCase(), ...subpackages]) {
            const validInstall = await validateInstallDevclass(context, devclass);
            if (validInstall !== true) {
                return validInstall;
            }
        }
    }
    return true;
}

/**
 * Decides whether the subpackages are named after the root package. Only for releases with manifest `prefix`
 * whose packages really follow it.
 */
async function _isFollowPrefix(context: InstallWorkflowContext, originalDevclasses: string[], explicitReplacements: boolean): Promise<boolean> {
    const { followPrefix, replacements } = context.rawInput.installData.installDevclass;
    if (context.runtime.package.data?.manifest?.prefix !== true) {
        if (followPrefix) {
            Logger.warning(`Package "${context.rawInput.packageData.name}" is not a prefix package: SAP packages won't be named after the root package.`);
        }
        return false;
    }
    const violation = findPrefixViolation(context.runtime.package.hierarchy);
    if (violation) {
        Logger.warning(`Package "${context.rawInput.packageData.name}" is declared as prefix, but ABAP package "${violation.devclass}" is not prefixed by its parent "${violation.parentcl}": prefix logic is ignored.`);
        return false;
    }
    //a single package has nothing to derive
    if (originalDevclasses.length < 2) {
        return false;
    }
    if (typeof followPrefix === 'boolean') {
        return followPrefix;
    }
    //by default an update must not move the packages of an installation that doesn't follow the prefix
    const originalRoot = originalDevclasses[0];
    const installRoot = replacements.find(o => o.originalDevclass === originalRoot)?.installDevclass;
    const replacementsFollowPrefix = replacements.every(o => !!installRoot
        && o.installDevclass.trim().toUpperCase() === replacePackagePrefix(o.originalDevclass, originalRoot, installRoot));
    const defaultValue = !explicitReplacements && replacementsFollowPrefix;
    if (context.rawInput.contextData.noInquirer) {
        Logger.log(`Prefix logic ${defaultValue ? 'followed' : 'not followed'} (default)`, true);
        return defaultValue;
    }
    return (await Inquirer.prompt({
        type: 'confirm',
        name: 'followPrefix',
        message: `SAP packages share the prefix "${originalRoot}". Do you want to install following prefix logic?`,
        default: defaultValue
    })).followPrefix;
}

/**
 * Workflow step that resolves publisher ABAP packages to target-system package names.
 * 
 * 1- find already defined replacements in system
 * 
 * 2- get root devclass and find namespace
 * 
 * 3- check if the subpackages are named after the root (prefix packages): then only the root name is needed
 * 
 * 4- if all package names like origin, import devc transport
 * 
*/
export const setInstallDevclass: Step<InstallWorkflowContext> = {
    name: 'set-install-devclass',
    filter: async (context: InstallWorkflowContext): Promise<boolean> => {
        if (context.rawInput.installData.installDevclass.keepOriginal) {
            Logger.log(`Skipping set devclass replacements (user input)`, true);
            return false;
        } else {
            return true;
        }
    },
    run: async (context: InstallWorkflowContext): Promise<void> => {
        // trm-server and trm-rest are installed in `$` packages (`$TRM...`), unless they are already in their
        // original `/ATRM/` packages: then they stay there. They are never renamed otherwise.
        if (context.runtime.isTrmServer || context.runtime.isTrmRest) {
            const original = (context.runtime.update?.getDevclass() || '').trim().toUpperCase().startsWith('/ATRM/');
            context.rawInput.installData.installDevclass.replacements = flattenDevclasses(context.runtime.package.hierarchy).map(originalDevclass => ({
                originalDevclass,
                installDevclass: original ? originalDevclass : adjustTrmServerRestDevclass(originalDevclass)
            }));
            context.rawInput.installData.installDevclass.keepOriginal = context.rawInput.installData.installDevclass.replacements
                .every(o => o.installDevclass === o.originalDevclass);
            getInstallNamespace(context);
            Logger.log(`${context.rawInput.packageData.name} SAP packages: ${context.rawInput.installData.installDevclass.replacements.map(o => `${o.originalDevclass} -> ${o.installDevclass}`).join(', ')}`, true);
            return;
        }

        //1- find already defined replacements in system
        const explicitReplacements = context.rawInput.installData.installDevclass.replacements.length > 0;
        if (context.rawInput.installData.installDevclass.replacements.length <= 0) {
            //no input replacements = get from the trm table devclass replacements the corresponding name
            Logger.loading(`Checking package replacements...`);
            context.rawInput.installData.installDevclass.replacements = await SystemConnector.getInstallPackages(context.rawInput.packageData.name, context.runtime.installRegistry);
        } else if (context.runtime.update) {
            //explicit replacements win; stored ones keep the devclasses they don't mention renamed
            const explicit = new Set(context.rawInput.installData.installDevclass.replacements.map(o => o.originalDevclass));
            const stored = (context.runtime.previousInstallPackages || []).filter(o => !explicit.has(o.originalDevclass));
            stored.forEach(o => Logger.log(`Keeping stored package replacement ${o.originalDevclass} -> ${o.installDevclass}`, true));
            context.rawInput.installData.installDevclass.replacements = [
                ...context.rawInput.installData.installDevclass.replacements,
                ...stored.map(o => ({ originalDevclass: o.originalDevclass, installDevclass: o.installDevclass }))
            ];
        }
        //the release root can have a new original name (e.g. moved to a namespace): a renamed installation keeps its root
        //package, matched by position, so the installation stays where the customer put it
        const releaseRoot = context.runtime.package.hierarchy.devclass;
        const installedRoot = context.runtime.update?.getDevclass();
        if (installedRoot && !context.rawInput.installData.installDevclass.replacements.some(o => o.originalDevclass === releaseRoot)) {
            const storedRoot = context.rawInput.installData.installDevclass.replacements.find(o =>
                o.installDevclass.trim().toUpperCase() === installedRoot.trim().toUpperCase());
            if (storedRoot && storedRoot.installDevclass !== storedRoot.originalDevclass) {
                Logger.log(`Release root ${releaseRoot} replaces ${storedRoot.originalDevclass}: keeping installed root ${installedRoot}`, true);
                context.rawInput.installData.installDevclass.replacements.push({ originalDevclass: releaseRoot, installDevclass: installedRoot });
            }
        }
        //drop replacements of devclasses that are not part of the release (e.g. removed in this version)
        const originalDevclasses = flattenDevclasses(context.runtime.package.hierarchy);
        context.rawInput.installData.installDevclass.replacements = context.rawInput.installData.installDevclass.replacements.filter(replacement => {
            if (originalDevclasses.includes(replacement.originalDevclass)) {
                return true;
            }
            Logger.log(`Ignoring package replacement ${replacement.originalDevclass} -> ${replacement.installDevclass}: devclass is not part of the release`, true);
            return false;
        });
        //if there are replacements and they all equal to original ask if you should continue
        const replacementsKeepOriginal = context.rawInput.installData.installDevclass.replacements.length > 0
            && context.rawInput.installData.installDevclass.replacements.every(replacement => replacement.installDevclass === replacement.originalDevclass);
        if (replacementsKeepOriginal) {
            let continueWithReplacements = false;
            if (!context.rawInput.contextData.noInquirer) {
                continueWithReplacements = (await Inquirer.prompt({
                    type: 'confirm',
                    name: 'continueWithReplacements',
                    message: `Do you want to change original SAP packages name?`,
                    default: false
                })).continueWithReplacements;
            }
            if (!continueWithReplacements) {
                // Later workflow steps use this flag to import the original DEVC transport.
                context.rawInput.installData.installDevclass.keepOriginal = true;
                // Packages new in this release keep their name too, and are mapped like the others.
                originalDevclasses
                    .filter(originalDevclass => !context.rawInput.installData.installDevclass.replacements.some(o => o.originalDevclass === originalDevclass))
                    .forEach(originalDevclass => context.rawInput.installData.installDevclass.replacements.push({
                        originalDevclass,
                        installDevclass: originalDevclass
                    }));
                return;
            }
        }

        //2- find the namespace of the original root, carried over onto new devclasses
        const originalNamespace = getPackageNamespace(context.runtime.package.hierarchy.devclass);
        // Only carry the currently installed namespace forward onto newly introduced original
        // devclasses when the package was genuinely customized before (some stored replacement
        // actually renamed a package). Otherwise "currently installed" is just this package's
        // own untouched default from whichever version happens to be installed right now, and
        // has nothing to do with the namespace of the version being installed/rolled back to.
        const hasCustomization = context.rawInput.installData.installDevclass.replacements.some(
            replacement => replacement.installDevclass !== replacement.originalDevclass
        );
        let updateNamespace;
        if (context.runtime.update && hasCustomization) {
            //the installed root devclass can be unknown: fall back to the stored root replacement
            const installedRootDevclass = context.runtime.update.getDevclass()
                || context.runtime.previousInstallPackages?.find(o => o.originalDevclass === context.runtime.package.hierarchy.devclass)?.installDevclass;
            if (installedRootDevclass) {
                updateNamespace = getPackageNamespace(installedRootDevclass);
            } else {
                Logger.log(`Installed root devclass is unknown, namespace won't be carried over`, true);
            }
        }

        //3- check if the subpackages are named after the root (prefix packages): then only the root name is needed
        const followPrefix = await _isFollowPrefix(context, originalDevclasses, explicitReplacements);

        const temporaryNames = _getTemporaryNames(context, originalDevclasses);
        if (temporaryNames) {
            Logger.info(`Package "${context.rawInput.packageData.name}" prefers temporary ($) SAP packages.`);
        }

        const inq1Prompts: Question[] = [];
        Logger.loading(`Analyzing package replacements...`);
        for (const originalDevclass of (followPrefix ? [releaseRoot] : originalDevclasses)) {
            let adaptDevclassName = originalDevclass;
            const replacement = context.rawInput.installData.installDevclass.replacements.find(o => o.originalDevclass === originalDevclass);
            if (updateNamespace) {
                //only for trm-server and trm-rest with /ATRM/: if no replacement and updating from namespace $, adapt naming convention
                if (!replacement && updateNamespace === '$' && (context.runtime.isTrmServer || context.runtime.isTrmRest)) {
                    adaptDevclassName = adjustTrmServerRestDevclass(adaptDevclassName);
                } else {
                    //original names use the original root namespace; a function keeps `$` literal
                    adaptDevclassName = adaptDevclassName.replace(new RegExp(`^${escapeRegExp(originalNamespace)}`, 'i'), () => updateNamespace);
                }
            } else if (context.runtime.isTrmRest) {
                //extra guard for trm-rest first install: move /ATRM/ to $
                adaptDevclassName = adjustTrmServerRestDevclass(adaptDevclassName);
            } else if (temporaryNames) {
                adaptDevclassName = temporaryNames.get(originalDevclass);
            }
            if (!replacement) {
                if (context.rawInput.contextData.noInquirer || (context.runtime.isTrmServer || context.runtime.isTrmRest)) {
                    //const automaticValue = _validateDevclass(adaptDevclassName, [updateNamespace || originalNamespace, '$', originalNamespace]);
                    const automaticValue = _validateDevclass(adaptDevclassName);
                    if (automaticValue === true) {
                        context.rawInput.installData.installDevclass.replacements.push({
                            originalDevclass,
                            installDevclass: adaptDevclassName
                        });
                    } else {
                        throw new Error(automaticValue);
                    }
                } else {
                    inq1Prompts.push({
                        type: "input",
                        name: originalDevclass,
                        default: adaptDevclassName,
                        message: `ABAP Package "${adaptDevclassName}" will be imported. Do you want to rename it?`,
                        validate: async (input) => {
                            //return _validateDevclass(input, [updateNamespace || originalNamespace, '$', originalNamespace]);
                            if (followPrefix) {
                                return await _validatePrefixRoot(context, originalDevclasses, input, true);
                            }
                            const valid = _validateDevclass(input);
                            return valid === true ? await validateInstallDevclass(context, input.trim().toUpperCase()) : valid;
                        }
                    });
                }
            } else if (!context.rawInput.contextData.noInquirer) {
                inq1Prompts.push({
                    type: "input",
                    name: originalDevclass,
                    default: replacement.installDevclass,
                    message: `Rename ABAP Package "${replacement.installDevclass}"`,
                    validate: async (input) => {
                        //return _validateDevclass(input, [updateNamespace || originalNamespace, '$', originalNamespace]);
                        if (followPrefix) {
                            return await _validatePrefixRoot(context, originalDevclasses, input, true);
                        }
                        const valid = _validateDevclass(input);
                        return valid === true ? await validateInstallDevclass(context, input.trim().toUpperCase()) : valid;
                    }
                });
            }
        }
        if (inq1Prompts.length > 0) {
            const inq1 = await Inquirer.prompt(inq1Prompts);
            Object.keys(inq1).forEach(k => {
                //clear before pushing
                context.rawInput.installData.installDevclass.replacements = context.rawInput.installData.installDevclass.replacements.filter(o => o.originalDevclass !== k);
                //push
                context.rawInput.installData.installDevclass.replacements.push({
                    originalDevclass: k,
                    installDevclass: inq1[k].trim().toUpperCase()
                });
            });
        }
        if (followPrefix) {
            const previous = context.rawInput.installData.installDevclass.replacements;
            const installRoot = previous.find(o => o.originalDevclass === releaseRoot).installDevclass.trim().toUpperCase();
            const validRoot = await _validatePrefixRoot(context, originalDevclasses, installRoot, false);
            if (validRoot !== true) {
                throw new Error(validRoot);
            }
            context.rawInput.installData.installDevclass.replacements = originalDevclasses.map(originalDevclass => ({
                originalDevclass,
                installDevclass: replacePackagePrefix(originalDevclass, releaseRoot, installRoot)
            }));
            for (const { originalDevclass, installDevclass } of context.rawInput.installData.installDevclass.replacements) {
                const replaced = previous.find(o => o.originalDevclass === originalDevclass);
                if (replaced && replaced.installDevclass.trim().toUpperCase() !== installDevclass) {
                    Logger.warning(`ABAP package "${originalDevclass}" follows the prefix: installed as "${installDevclass}" instead of "${replaced.installDevclass}".`);
                }
                Logger.log(`Prefix logic: ${originalDevclass} -> ${installDevclass}`, true);
            }
            Logger.info(`${originalDevclasses.length - 1} SAP ${originalDevclasses.length === 2 ? 'subpackage' : 'subpackages'} will be installed with prefix "${installRoot}".`);
        }
        //if one install package starts with $, all must start with $
        //this check is not done by the validator, so it has to be done here
        const hasTemp = context.rawInput.installData.installDevclass.replacements.some(x => x.installDevclass.startsWith('$'));
        if (hasTemp && !context.rawInput.installData.installDevclass.replacements.every(x => x.installDevclass.startsWith('$'))) {
            throw new Error(`All packages must start with prefix $ if one (or more) packages are temporary!`);
        }
        //fail before locks and dependency installs (add-namespace checks again for original package names)
        getInstallNamespace(context);

        //4- if all package names like origin, import devc transport
        context.rawInput.installData.installDevclass.keepOriginal = true;
        context.rawInput.installData.installDevclass.replacements.forEach(o => {
            if (o.installDevclass !== o.originalDevclass) {
                context.rawInput.installData.installDevclass.keepOriginal = false;
            }
        });
    }
}
