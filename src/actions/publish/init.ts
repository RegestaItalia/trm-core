import { Step } from "@simonegaffurini/sammarksworkflow";
import { PublishWorkflowContext } from ".";
import { Logger, Inquirer } from "trm-commons";
import { findPrefixViolation, getPackageHierarchy, getPackagesNamespace, parsePackageName } from "../../commons";
import { TDEVC } from "../../client";
import { TrmPackage } from "../../trmPackage";
import { clean, inc, parse, prerelease, rcompare, valid } from "semver";
import { SystemConnector } from "../../systemConnector";
import { RegistryPackageNotFoundError, RegistryType } from "../../registry";
import chalk from "chalk";
import { validateDevclass } from "../../validators";
import { DotAbapGit } from "../../abapgit";
import { minimatch } from "minimatch";
import { getOwningInstallation, logObjectsLocks } from "../commons/utils";
import { checkPackageDependencies } from "./findDependencies";
import { Package } from "trm-registry-types";

function nextPrerelease(version: string, identifier?: string): string | null {
    const pre = prerelease(version);
    const currentId = pre && typeof pre[0] === "string" ? String(pre[0]) : undefined;

    if (identifier) {
        return pre && currentId === identifier
            ? inc(version, "prerelease", identifier)
            : `${valid(version)}-${identifier}.0`;
    } else {
        //the first prerelease of a version is <version>-0: semver would bump a release version (1.0.0 -> 1.0.1-0)
        return pre ? inc(version, "prerelease", currentId) : `${valid(version)}-0`;
    }
}

/**
 * Returns the release a remote publish carries values over from: the one installed on the system
 * (same name and registry), as published on the registry, so manifest values and customizing
 * transports come from the same release. The latest release is used when the package isn't
 * installed or the installed version can't be read from the registry.
 */
async function getPreviousRelease(context: PublishWorkflowContext): Promise<Package | undefined> {
    const latest = context.runtime.latest.data;
    if (!latest) {
        return undefined;
    }
    const { name, registry } = context.rawInput.packageData;
    const installed = (context.rawInput.contextData.systemPackages || []).find(o =>
        o.compareName(name) && o.compareRegistry(registry) && !!o.manifest
    );
    const installedVersion = installed?.manifest.get().version;
    if (!installedVersion || installedVersion === latest.dist_tags.latest) {
        return latest;
    }
    if (!latest.versions.includes(installedVersion)) {
        Logger.warning(`Installed version "${installedVersion}" is not available on the registry: values are carried over from the latest release "${latest.dist_tags.latest}".`);
        return latest;
    }
    try {
        const previous = await registry.getPackage(name, installedVersion);
        Logger.info(`Carrying over manifest values and customizing transports from the installed release "${installedVersion}"`);
        return previous;
    } catch (e) {
        if (e instanceof RegistryPackageNotFoundError) {
            Logger.warning(`Installed version "${installedVersion}" is not available on the registry: values are carried over from the latest release "${latest.dist_tags.latest}".`);
            return latest;
        }
        throw e;
    }
}

/**
 * Rejects a publish whose ABAP package is inside the SAP packages of another installed TRM package,
 * or contains the root package of one: their objects would be shipped by two TRM packages.
 */
async function checkOtherTrmPackages(context: PublishWorkflowContext): Promise<void> {
    const devclass = context.rawInput.packageData.devclass;
    // The same package name published to another registry (e.g. a .trm file of the same release) is the same package here.
    const others = (context.rawInput.contextData.systemPackages || []).filter(o => !o.compareName(context.rawInput.packageData.name) && o.getDevclass());
    if (others.length === 0) {
        return;
    }
    const owner = await getOwningInstallation(devclass, others);
    if (owner) {
        if (owner.getDevclass().trim().toUpperCase() === devclass) {
            throw new Error(`ABAP package ${devclass} is already published as TRM package "${owner.packageName}": publish a new release of "${owner.packageName}", or publish from another package.`);
        }
        throw new Error(`ABAP package ${devclass} is part of TRM package "${owner.packageName}" (SAP package ${owner.getDevclass()}): publish from a package outside of it.`);
    }
    const roots = new Map(others.map(o => [o.getDevclass().trim().toUpperCase(), o]));
    for (const subpackage of await SystemConnector.getSubpackages(devclass)) {
        const nested = roots.get(subpackage.devclass.trim().toUpperCase());
        if (nested) {
            throw new Error(`ABAP package ${devclass} contains package ${subpackage.devclass} of TRM package "${nested.packageName}": move it out of ${devclass}, or publish from a package that doesn't contain it.`);
        }
    }
}

function getHighestPrerelease(versions: string[], baseVersion: string, identifier?: string): string | null {
    const base = parse(baseVersion);

    const filtered = versions.filter((v) => {
        const parsed = parse(clean(v) || v, { loose: true });
        if (!parsed) return false;

        const pre = prerelease(parsed.version);
        if (!pre) return false;

        const vBase = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
        if (vBase !== `${base.major}.${base.minor}.${base.patch}`) return false;

        return identifier
            ? pre[0] === identifier
            : typeof pre[0] === "number" || pre.length === 1; // numeric-only
    });

    if (filtered.length === 0) return null;

    return filtered.sort(rcompare)[0];
}

/**
 * Mirrors the folder logic of .abapgit.xml in the manifest. It comes from the ABAP package only: never keep a caller
 * value. Without .abapgit.xml, or when the packages don't follow the declared PREFIX, the manifest has no value.
 */
async function setManifestPrefix(context: PublishWorkflowContext): Promise<void> {
    delete context.runtime.manifest.prefix;
    if (!context.runtime.abapGit.dotAbapGit) {
        return;
    }
    const folderLogic = context.runtime.abapGit.dotAbapGit.getFolderLogic();
    Logger.log(`.abapgit.xml folder logic: ${folderLogic}`, true);
    if (folderLogic !== 'PREFIX') {
        context.runtime.manifest.prefix = false;
        return;
    }
    const devclass = context.rawInput.packageData.devclass;
    const subpackages = (await SystemConnector.getSubpackages(devclass)).filter(o => o.devclass !== devclass);
    const violation = findPrefixViolation(getPackageHierarchy([{ devclass, parentcl: '' } as TDEVC, ...subpackages]));
    if (violation) {
        Logger.warning(`.abapgit.xml declares folder logic PREFIX, but ABAP package "${violation.devclass}" is not prefixed by its parent "${violation.parentcl}": the release won't be marked as prefix.`, { important: true });
        return;
    }
    context.runtime.manifest.prefix = true;
}

/**
 * Workflow step that validates release metadata and reads the source ABAP package.
 * 
 * 1- fill context data
 * 
 * 2- validate/clean package name/version
 * 
 * 3- check publish authorization (if public registry)
 * 
 * 4- set sap package
 * 
 * 5- ensure package version and visibility can be published
 * 
 * 6- set visibility if not already provided
 * 
 * 7- validate minimum publish data with registry
 * 
 * 8- read namespace
 * 
 * 9- read abapGit object paths (if abapgit installed)
 * 
 * 10- remove gitignore objects (if abapgit installed)
 * 
 * 11- set manifest prefix (if abapgit installed)
 * 
 * 12- check for locks
 * 
 * 13- check/set system target
 * 
*/
export const init: Step<PublishWorkflowContext> = {
    name: 'init',
    run: async (context: PublishWorkflowContext): Promise<void> => {
        //1- fill context data
        context.runtime = {
            latest: {
                data: undefined
            },
            previous: {
                data: undefined
            },
            sapPackage: {
                objects: [],
                namespace: undefined
            },
            abapGit: {
                dotAbapGit: undefined,
                object: [],
                excludedObjects: []
            },
            manifest: {
                ...context.rawInput.packageData.manifest,
                name: undefined,
                version: undefined,
                authors: Array.isArray(context.rawInput.packageData.manifest.authors)
                    ? [...context.rawInput.packageData.manifest.authors]
                    : context.rawInput.packageData.manifest.authors,
                dependencies: [...context.rawInput.packageData.manifest.dependencies],
                keywords: Array.isArray(context.rawInput.packageData.manifest.keywords)
                    ? [...context.rawInput.packageData.manifest.keywords]
                    : context.rawInput.packageData.manifest.keywords,
                postActivities: [...context.rawInput.packageData.manifest.postActivities],
                sapEntries: { ...context.rawInput.packageData.manifest.sapEntries }
            },
            manifestXml: undefined,
            customizing: {
                retained: [],
                new: []
            },
            transports: {
                devc: undefined,
                tadir: undefined,
                lang: undefined,
                cust: []
            },
            aggregatedTransports: [],
            stopWarningShown: false
        }
        context.output = {
            trmArtifact: undefined,
            trmPackage: undefined
        }

        //2- validate/clean package name/version
        context.rawInput.packageData.name = parsePackageName({
            fullName: context.rawInput.packageData.name
        }).fullName;
        context.rawInput.packageData.version = clean(context.rawInput.packageData.version || '');

        //3- check publish authorization (if public registry)
        if (context.rawInput.packageData.registry.getRegistryType() === RegistryType.PUBLIC) {
            Logger.loading(`Checking publish authorization...`);
            try {
                await context.rawInput.packageData.registry.whoAmI();
            } catch (e) {
                Logger.error(`Cannot publish to public registry without being logged in!`, { important: true });
                throw e;
            }
        }

        //4- set sap package
        //resolved before the registry checks and prompts: an invalid package (e.g. temporary) stops publish right away
        //if not provided, derive it from the system package (previous publish), then prompt (if allowed)
        //supplied or derived values are normalized and validated, prompted values are validated by the prompt
        var packageNeedsValidation: boolean = true;
        let installedPublicPackage: TrmPackage | undefined;
        if (context.rawInput.packageData.registry.getRegistryType() === RegistryType.LOCAL) {
            installedPublicPackage = context.rawInput.contextData.systemPackages.find(o =>
                o.compareName(context.rawInput.packageData.name)
                && o.registry.getRegistryType() === RegistryType.PUBLIC
                && !!o.manifest
            );
            if (installedPublicPackage) {
                const manifest = installedPublicPackage.manifest.get();
                context.runtime.latest.data = {
                    manifest,
                    dist_tags: { latest: manifest.version },
                    versions: [manifest.version],
                    yanked_versions: [],
                    transports: []
                } as any;
            }
        }
        if (!context.rawInput.packageData.devclass) {
            const trmPackage = installedPublicPackage || context.rawInput.contextData.systemPackages.find(o => TrmPackage.compare(o, new TrmPackage(context.rawInput.packageData.name, context.rawInput.packageData.registry)));
            if (trmPackage) {
                context.rawInput.packageData.devclass = trmPackage.getDevclass();
            }

            if (!context.rawInput.contextData.noInquirer) {
                context.rawInput.packageData.devclass = (await Inquirer.prompt({
                    type: 'input',
                    message: 'ABAP package',
                    name: 'devclass',
                    default: context.rawInput.packageData.devclass,
                    validate: async (input: string) => {
                        return await validateDevclass(input, false);
                    }
                })).devclass;
                packageNeedsValidation = false;
            } else if (!context.rawInput.packageData.devclass) {
                throw new Error(`packageData.devclass is required when it cannot be derived from a previous publish and interactive prompts are disabled.`);
            }
        }
        context.rawInput.packageData.devclass = context.rawInput.packageData.devclass.trim().toUpperCase();
        Logger.log(`Publish devclass set to "${context.rawInput.packageData.devclass}"`, true);

        if (packageNeedsValidation) {
            Logger.loading(`Validating...`);
            const validate = await validateDevclass(context.rawInput.packageData.devclass, false);
            if (validate && validate !== true) {
                throw new Error(validate);
            }
            Logger.info(`ABAP package: "${context.rawInput.packageData.devclass}"`);
        }

        //an ABAP package belongs to at most one TRM package: the tree can't contain, or be inside, another one
        await checkOtherTrmPackages(context);

        //dependencies the release can't have refuse the publish before the version and visibility questions
        if (!context.rawInput.publishData.noDependenciesDetection && !context.rawInput.contextData.noInquirer) {
            await checkPackageDependencies(context);
        }

        //5- ensure package version and visibility can be published
        //if it's the first package publish assume it's valid (validate publish will throw error later, in case something is wrong with it)
        //default to 1.0.0 if no version was provided
        //if the package already exists, check this version was not released yet
        //if it's public registry, check visibility is not changed too (avoid useless validate publish call)
        //in all cases, calculate the next prerelease if requested
        //on automatic version, manual validation by user
        Logger.loading(`Validating version...`);
        var automaticVersion: boolean = false;
        const isLocal = context.rawInput.packageData.registry.getRegistryType() === RegistryType.LOCAL;
        if (isLocal) {
            //the target file is overwritten, it's not a previous release of this package:
            //every local artifact is a standalone publication
            Logger.log(`Local publish: target file is not read as latest release`, true);
        } else {
            try {
                context.runtime.latest.data = await context.rawInput.packageData.registry.getPackage(context.rawInput.packageData.name, 'latest');
            } catch (e) {
                if (e instanceof RegistryPackageNotFoundError) {
                    Logger.info(`First time publishing "${context.rawInput.packageData.name}". Congratulations!`);
                } else {
                    throw e;
                }
            }
        }
        context.runtime.previous.data = isLocal ? context.runtime.latest.data : await getPreviousRelease(context);
        context.runtime.previous.registry = isLocal ? installedPublicPackage?.registry : context.rawInput.packageData.registry;
        if (context.runtime.latest.data) {
            if (!context.runtime.latest.data.dist_tags.latest) {
                throw new Error(`Package has no latest distribution tag assigned! Unable to locate latest release.`);
            }
            //a local export is a standalone file: the installed release only suggests the version, any version can be exported
            const publishedVersions = isLocal ? [] : context.runtime.latest.data.versions.concat(context.runtime.latest.data.yanked_versions);
            if (!context.rawInput.packageData.version || !valid(context.rawInput.packageData.version)) {
                context.rawInput.packageData.version = inc(context.runtime.latest.data.dist_tags.latest, context.rawInput.packageData.inc || "patch");
                automaticVersion = true;
            } else if (publishedVersions.includes(context.rawInput.packageData.version)) {
                throw new Error(`Version "${context.rawInput.packageData.version}" already published.`);
            }
            //the prerelease continues from the highest one of the same version and identifier, supplied or calculated
            if (context.rawInput.packageData.preRelease) {
                const highestPreRelease = getHighestPrerelease(publishedVersions, context.rawInput.packageData.version, context.rawInput.packageData.preReleaseIdentifier);
                if (highestPreRelease) {
                    context.rawInput.packageData.version = highestPreRelease;
                    automaticVersion = true;
                }
                context.rawInput.packageData.version = nextPrerelease(context.rawInput.packageData.version, context.rawInput.packageData.preReleaseIdentifier);
            }
            if (context.rawInput.packageData.registry.getRegistryType() === RegistryType.PUBLIC) {
                Logger.log(`Public registry, checking if visibility is the same as latest release`, true);
                if (typeof (context.rawInput.publishData.private) === 'boolean' && context.rawInput.publishData.private !== context.runtime.latest.data.manifest.private) {
                    throw new Error(`Cannot change package visibility from ${context.runtime.latest.data.manifest.private ? 'private' : 'public'} to ${context.rawInput.publishData.private ? 'private' : 'public'}`);
                }
            }
        } else {
            if (!context.rawInput.packageData.version || !valid(context.rawInput.packageData.version)) {
                context.rawInput.packageData.version = '1.0.0';
                automaticVersion = true;
            }
            if (context.rawInput.packageData.preRelease) {
                context.rawInput.packageData.version = nextPrerelease(context.rawInput.packageData.version, context.rawInput.packageData.preReleaseIdentifier);
            }
        }

        if (automaticVersion) {
            Logger.info(`Automatically set publish version to "${context.rawInput.packageData.version}"`);
            if (!context.rawInput.contextData.noInquirer) {
                const promptedVersion: string = (await Inquirer.prompt([{
                    type: 'confirm',
                    message: `Continue publish as version "${context.rawInput.packageData.version}"?`,
                    default: true,
                    name: 'acceptDefaultVersion'
                }, {
                    type: 'input',
                    message: `Release version`,
                    name: 'version',
                    default: context.rawInput.packageData.version,
                    when: (hash) => {
                        return !hash.acceptDefaultVersion;
                    },
                    validate: (v) => {
                        //compare the version as it will be stored (cleaned)
                        const version = clean(v || '');
                        if (version) {
                            const publishedVersions = context.runtime.latest.data && !isLocal
                                ? context.runtime.latest.data.versions.concat(context.runtime.latest.data.yanked_versions)
                                : [];
                            if (publishedVersions.includes(version)) {
                                return `Version "${version}" is already published.`;
                            } else {
                                return true;
                            }
                        } else {
                            return `Invalid version`;
                        }
                    }
                }])).version;
                context.rawInput.packageData.version = clean(promptedVersion || '') || context.rawInput.packageData.version;
            }
        }

        //6- set visibility if not already provided
        var isPrivate: boolean | undefined = undefined;
        if (context.rawInput.packageData.registry.getRegistryType() === RegistryType.LOCAL) {
            isPrivate = true;
        } else {
            isPrivate = context.rawInput.publishData.private === undefined ? (context.runtime.latest.data ? context.runtime.latest.data.manifest.private : undefined) : context.rawInput.publishData.private;
            if (isPrivate === undefined) {
                if (context.rawInput.contextData.noInquirer) {
                    throw new Error(`publishData.private is required for the first remote publication when interactive prompts are disabled.`);
                }
                isPrivate = (await Inquirer.prompt({
                    type: "list",
                    message: "Package visibility",
                    name: "private",
                    default: true,
                    choices: [{
                        name: `Public`,
                        value: false
                    }, {
                        name: `Private`,
                        value: true
                    }]
                })).private;
            }
        }

        //7- validate minimum publish data with registry
        //this is the bare minimum: if it fails there is no need to continue with publish
        Logger.loading(`Validating...`);
        await context.rawInput.packageData.registry.validatePublish(context.rawInput.packageData.name, context.rawInput.packageData.version, isPrivate);

        Logger.loading(`Reading ${context.rawInput.packageData.devclass} objects...`);
        context.runtime.sapPackage.objects = await SystemConnector.getDevclassObjects(context.rawInput.packageData.devclass, true);
        if (context.runtime.sapPackage.objects.filter(o => !(o.pgmid === 'R3TR' && o.object === 'DEVC')).length === 0) {
            throw new Error(`ABAP package "${context.rawInput.packageData.devclass}" doesn't contain any object!`);
        }

        //8- read namespace
        //the package and its subpackages must use at most one reserved namespace
        const packageNamespace = getPackagesNamespace(context.rawInput.packageData.devclass, context.runtime.sapPackage.objects.flatMap(o =>
            o.pgmid === 'R3TR' && o.object === 'DEVC' ? [o.devclass, o.objName] : [o.devclass]
        ).filter(Boolean));
        if (packageNamespace[0] === '/') {
            Logger.loading(`Reading namespace ${packageNamespace}...`);
            const namespace = await SystemConnector.getNamespace(packageNamespace);
            if (namespace && namespace.trnspacet && namespace.trnspacett.length > 0) {
                context.runtime.sapPackage.namespace = {
                    trnspacet: namespace.trnspacet,
                    trnspacett: namespace.trnspacett
                };
            } else {
                throw new Error(`Namespace ${packageNamespace} couldn't be validated.`);
            }
        }

        //9- read abapGit object paths (if abapgit installed)
        //abapGit is only used to honour .abapgit.xml (ignore list, folder logic): the serialized source is never packed into the artifact
        //unfortunately, the source has to be serialized to figure out the objects path, and eventually ignore gitignored objects
        //so it's mandatory to do this before checking for locks :(
        try {
            const sourceCode = await SystemConnector.getAbapgitSource(context.rawInput.packageData.devclass);
            context.runtime.abapGit.object = sourceCode.objects || [];
        } catch {
            Logger.log(`Couldn't read source code!`, true);
        }

        //10- remove gitignore objects (if abapgit installed)
        try {
            context.runtime.abapGit.dotAbapGit = await DotAbapGit.fromDevclass(context.rawInput.packageData.devclass);
        } catch {
            Logger.log(`.abapgit.xml not found`, true);
        }
        if (context.runtime.abapGit.object.length > 0) {
            if (context.runtime.abapGit.dotAbapGit) {
                const ignoredPatterns = context.runtime.abapGit.dotAbapGit.getIgnoredFiles();
                context.runtime.sapPackage.objects.forEach(o => {
                    const abapgitObject = context.runtime.abapGit.object.find(k => k.pgmid === o.pgmid && k.object === o.object && k.objName === o.objName);
                    if (abapgitObject) {
                        ignoredPatterns.forEach(pattern => {
                            if (minimatch(abapgitObject.fullPath, pattern, { matchBase: true })) {
                                if(o.pgmid === 'R3TR' && o.object === 'DEVC'){
                                    throw new Error(`Cannot exclude ABAP package "${o.objName}" (.abapGit.xml)!`);
                                }
                                if (!context.runtime.abapGit.excludedObjects.find(k => k.pgmid === o.pgmid && k.object === o.object && k.objName === o.objName)) {
                                    context.runtime.abapGit.excludedObjects.push(o);
                                    context.runtime.sapPackage.objects = context.runtime.sapPackage.objects.filter(k =>
                                        !(k.pgmid === o.pgmid && k.object === o.object && k.objName === o.objName)
                                    );
                                }
                            }
                        });
                    }
                });
            }
        }
        //check that after gitignore there are still objects
        if (context.runtime.sapPackage.objects.filter(o => !(o.pgmid === 'R3TR' && o.object === 'DEVC')).length === 0) {
            //no more objects, print what was excluded from gitignore
            context.runtime.abapGit.excludedObjects.forEach(o => Logger.warning(`Excluding ${o.pgmid} ${o.object} ${o.objName} (.abapgit gitignore)`));
            throw new Error(`ABAP package "${context.rawInput.packageData.devclass}" doesn't contain any object!`);
        }

        //only set by editing the manifest (or carried over from the previous release): never keep a caller value
        delete context.runtime.manifest.preferTemporary;

        //11- set manifest prefix (if abapgit installed)
        await setManifestPrefix(context);

        //12- check for locks
        //finally, with excluded objects from gitignore, we can check for locks before continuing
        const locks = await SystemConnector.getObjectsLocks(context.runtime.sapPackage.objects.map(o => {
            return {
                PGMID: o.pgmid,
                OBJECT: o.object,
                OBJ_NAME: o.objName
            };
        }));
        if (locks.length > 0) {
            logObjectsLocks(locks);
            throw new Error(`To continue, all objects must be released.`);
        } else {
            Logger.log(`All objects released, continue`, true);
        }

        Logger.info(`Ready to publish ${context.rawInput.packageData.name} v${context.rawInput.packageData.version}`);
        Logger.info(`Package visibility: ${chalk.bold(isPrivate ? 'private' : 'public')}`);
        //this is the right time to show the excluded objects
        context.runtime.abapGit.excludedObjects.forEach(o => Logger.warning(`Excluding ${o.pgmid} ${o.object} ${o.objName} (.abapgit gitignore)`));

        context.runtime.manifest.name = context.rawInput.packageData.name;
        context.runtime.manifest.version = context.rawInput.packageData.version;
        context.runtime.manifest.private = isPrivate;
    }
}
