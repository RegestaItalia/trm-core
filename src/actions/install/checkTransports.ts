import { Step } from "@simonegaffurini/sammarksworkflow";
import { InstallWorkflowContext } from ".";
import { Logger } from "trm-commons";
import { TrmTransportIdentifier } from "../../transport";
import { Inquirer } from "trm-commons";
import { SystemConnector } from "../../systemConnector";
import { E071, TADIR, TDEVC, TransportEntries } from "../../client";
import { adjustTrmServerRestDevclass, getPackageHierarchy, progressBar } from "../../commons";
import { continueWithoutCustomizing, getOwningInstallation, logObjectsLocks, TRM_FIXED_TADIR_TRANSPORTS } from "../commons/utils";
import { TrmPackage } from "../../trmPackage";
import { createHash } from "crypto";

/** Throws when any of the objects is locked in a SAP transport request. */
export async function checkObjectsLocks(e071: E071[]): Promise<void> {
    const locks = await SystemConnector.getObjectsLocks(e071.map(o => {
        return {
            PGMID: o.pgmid,
            OBJECT: o.object,
            OBJ_NAME: o.objName
        };
    }));
    if (locks.length > 0) {
        logObjectsLocks(locks);
        throw new Error(`Install aborted. To continue, all objects must be released`);
    }
}

/**
 * Returns the objects whose SAP package is one of the release's original SAP packages (`releaseTdevc`) and doesn't
 * exist on the system. tp imports objects with their original package, and the install then assigns them to the
 * install packages: such objects are left over by an install that didn't finish that assignment.
 */
export async function findUnassignedObjects(objects: TADIR[], releaseTdevc: TDEVC[]): Promise<TADIR[]> {
    const normalize = (devclass: string | undefined) => (devclass || '').trim().toUpperCase();
    const originals = new Set(releaseTdevc.map(o => normalize(o.devclass)).filter(Boolean));
    // objects share few SAP packages: look each one up once
    const missing = new Map<string, Promise<boolean>>();
    const unassigned: TADIR[] = [];
    for (const o of objects) {
        const devclass = normalize(o.devclass);
        if (!originals.has(devclass)) {
            continue;
        }
        if (!missing.has(devclass)) {
            missing.set(devclass, SystemConnector.getDevclass(devclass).then(tdevc => !tdevc));
        }
        if (await missing.get(devclass)) {
            unassigned.push(o);
        }
    }
    return unassigned;
}

/** Objects checked with one existence call while the progress is shown, by connector kind. */
export const EXISTING_OBJECTS_CHUNK_SIZE = 100;
export const EXISTING_OBJECTS_BULK_CHUNK_SIZE = 1000;

/**
 * Returns the objects of the release that already exist on the target system.
 * With `showProgress` the objects are checked in chunks and a progress bar follows them.
 */
export async function findExistingObjects(context: InstallWorkflowContext, tadir: TADIR[], showProgress: boolean = false): Promise<TADIR[]> {
    const checkTadir = tadir.map(o => {
        return {
            ...o, ...{
                devclass: context.runtime.isTrmServer || context.runtime.isTrmRest ? adjustTrmServerRestDevclass(o.devclass) : o.devclass
            }
        }
    });
    const bulk = SystemConnector.getSupportedBulk().getExistingObjects;
    const getExisting = (objects: TADIR[]) => bulk ? SystemConnector.getExistingObjectsBulk(objects) : SystemConnector.getExistingObjects(objects);
    if (!showProgress) {
        return getExisting(checkTadir);
    }
    // objects of the same type are read together: chunks keep them together
    const typeKey = (o: TADIR) => `${o.pgmid.trim().toUpperCase()} ${o.object.trim().toUpperCase()}`;
    const sorted = [...checkTadir].sort((a, b) => typeKey(a).localeCompare(typeKey(b)));
    const chunkSize = bulk ? EXISTING_OBJECTS_BULK_CHUNK_SIZE : EXISTING_OBJECTS_CHUNK_SIZE;
    const existing: TADIR[] = [];
    const bar = progressBar('Checking existing objects {bar} {percentage}% ({value}/{total})');
    bar.start(sorted.length, 0);
    try {
        for (let i = 0; i < sorted.length; i += chunkSize) {
            const chunk = sorted.slice(i, i + chunkSize);
            existing.push(...await getExisting(chunk));
            bar.update(i + chunk.length);
        }
    } finally {
        bar.stop();
    }
    // returned in the order of the release objects
    const objectKey = (o: TADIR) => `${typeKey(o)} ${o.objName.trim().toUpperCase()}`;
    const order = new Map(checkTadir.map((o, index) => [objectKey(o), index]));
    return existing.sort((a, b) => (order.get(objectKey(a)) ?? 0) - (order.get(objectKey(b)) ?? 0));
}

/**
 * Objects of the release whose existence blocks an install. SAP packages are left out: the release
 * carries their original names, while the install packages are chosen later and checked by
 * check-install-devclass.
 */
export function existenceCheckObjects(tadir: TADIR[]): TADIR[] {
    return tadir.filter(o => !(o.pgmid.trim().toUpperCase() === 'R3TR' && o.object.trim().toUpperCase() === 'DEVC'));
}

/**
 * Checks that the release customizing can be imported: the client must allow transports. When it doesn't,
 * the user can continue without it, which also keeps the customizing of the installed release (as with
 * `noCust`), or abort; without prompts, or when customizing import was requested (`noCust` false), the
 * install is aborted.
 */
async function canImportCustomizing(context: InstallWorkflowContext): Promise<boolean> {
    const withoutCustomizing = await continueWithoutCustomizing(context, {
        ask: !context.rawInput.contextData.noInquirer && context.rawInput.installData.import.noCust !== false,
        consequence: 'the customizing could be neither added to the landscape transport nor removed by a rollback',
        outcome: `customizing won't be imported`,
        hint: 'Install without customizing, or from a client that allows transports.',
        abortMessage: 'Install aborted.'
    });
    if (!withoutCustomizing) {
        return true;
    }
    Logger.info(`Customizing of ${context.rawInput.packageData.name} won't be imported${context.runtime.update ? ', the installed customizing is kept' : ''}`);
    // as if installed without customizing: an update keeps the installed customizing, which can't be deleted either
    context.rawInput.installData.import.noCust = true;
    return false;
}

/** Labels a customizing transport by number, so transports with the same description can be told apart. */
function custLabel(transport: { trkorr: string, description?: string }): string {
    return transport.description ? `${transport.trkorr} "${transport.description}"` : transport.trkorr;
}

/**
 * Workflow step that validates artifact transports and classifies them by TRM identifier.
 * A package must contain exactly one DEVC transport and one TADIR transport.
 *
 * Optionally, one LANG (Translation) and one (or more) CUST (Customizing) transport.
 *
 * 1- fill lang import
 *
 * 2- fill cust import
 *
 * 3- get entries of requested transports
 *
 * 4- check devc and tadir existance
 *
 * 5- set original hierarchy
 *
 * 6- check objects aren't locked
 *
 * 7- check all object types are supported
 *
 * 8- check objects existance
 *
*/
export const checkTransports: Step<InstallWorkflowContext> = {
    name: 'check-transports',
    run: async (context: InstallWorkflowContext): Promise<void> => {
        let mergedE071: E071[] = [];
        let mergedTDEVC: TDEVC[] = [];
        let mergedTADIR: TADIR[] = [];
        function mergeEntries(entries: TransportEntries): void {
            mergedE071 = mergedE071.concat(entries.e071 || []);
            mergedTDEVC = mergedTDEVC.concat(entries.tdevc || []);
            context.runtime.transportEntries.tdevct = context.runtime.transportEntries.tdevct.concat(entries.tdevct || []);
            mergedTADIR = mergedTADIR.concat(entries.tadir || []);
        }

        //1- fill lang import
        let importLang = context.rawInput.installData.import.noLang === false;
        if (context.rawInput.installData.import.noLang === undefined && context.runtime.package.data.transports.find(o => o.type === TrmTransportIdentifier.LANG)) {
            if (!context.rawInput.contextData.noInquirer) {
                importLang = (await Inquirer.prompt({
                    name: 'importLang',
                    type: 'confirm',
                    message: `Do you want to import the package translations?`,
                    default: true
                })).importLang;
            } else {
                //no prompts: import, as when noLang is false
                importLang = true;
            }
        }

        //2- fill cust import
        const custTransports = context.runtime.package.data.transports.filter(o => o.type === TrmTransportIdentifier.CUST);
        let skippedCust: string[] = [];
        const custNotAllowed = custTransports.length > 0 && !context.rawInput.installData.import.noCust && !(await canImportCustomizing(context));
        if (custNotAllowed) {
            skippedCust = custTransports.map(o => o.trkorr);
        } else if (context.rawInput.installData.import.noCust === undefined) {
            if (!context.rawInput.contextData.noInquirer && Inquirer.isUi()) {
                if (custTransports.length > 0) {
                    const importCust: string[] = (await Inquirer.prompt({
                        name: 'importCust',
                        type: 'select',
                        message: `Select customizing to import`,
                        choices: custTransports.map(o => ({
                            name: custLabel(o),
                            value: o.trkorr
                        })),
                        default: custTransports.map(o => o.trkorr)
                    })).importCust || [];
                    skippedCust = custTransports.filter(o => !importCust.includes(o.trkorr)).map(o => o.trkorr);
                }
            } else if (!context.rawInput.contextData.noInquirer) {
                for (const cust of custTransports) {
                    const importCust = (await Inquirer.prompt({
                        name: 'importCust',
                        type: 'confirm',
                        message: `Do you want to import customizing ${custLabel(cust)}?`,
                        default: true
                    })).importCust;
                    if (!importCust) {
                        skippedCust.push(cust.trkorr);
                    }
                }
            }
            //no prompts: import all, as when noCust is false
        } else if (context.rawInput.installData.import.noCust) {
            skippedCust = custTransports.map(o => o.trkorr);
        }

        context.runtime.skippedCust = skippedCust;

        //3- get entries of requested transports
        if (context.runtime.isLocal) {
            Logger.loading(`Extracting package transports contents...`);
            const artifact = await context.rawInput.packageData.registry.downloadArtifact(context.runtime.package.data.manifest.name, context.runtime.package.data.manifest.version);
            const binaries = await artifact.getTransportBinaries();
            binaries.forEach(o => {
                switch (o.type) {
                    case TrmTransportIdentifier.DEVC:
                        context.runtime.transports.devc = {
                            binaries: o
                        };
                        mergeEntries(o.entries);
                        break;
                    case TrmTransportIdentifier.TADIR:
                        context.runtime.transports.tadir = {
                            binaries: o
                        };
                        mergeEntries(o.entries);
                        break;
                    case TrmTransportIdentifier.LANG:
                        if (importLang) {
                            context.runtime.transports.lang = {
                                binaries: o
                            };
                            mergeEntries(o.entries);
                        }
                        break;
                    case TrmTransportIdentifier.CUST:
                        if (!skippedCust.includes(o.trkorr)) {
                            context.runtime.transports.cust.push({
                                binaries: o
                            });
                            mergeEntries(o.entries);
                        }
                        break;
                    default:
                        break;
                }
            });
        } else {
            //here we're just reading entries: actual download of transport is done after confirming import of each is allowed
            Logger.loading(`Reading package transports contents...`);
            for (const transport of context.runtime.package.data.transports) {
                let readEntries = true;
                if (!importLang && transport.type === TrmTransportIdentifier.LANG) {
                    readEntries = false;
                }
                if (skippedCust.includes(transport.trkorr)) {
                    readEntries = false;
                }
                // the fixed TADIR transport of trm-server/trm-rest only comes with the artifact (below)
                if ((context.runtime.isTrmServer || context.runtime.isTrmRest) && transport.type === TrmTransportIdentifier.TADIR
                    && TRM_FIXED_TADIR_TRANSPORTS[context.runtime.package.data.manifest.name] === transport.trkorr) {
                    readEntries = false;
                }
                if (readEntries) {
                    const entries = await context.rawInput.packageData.registry.transportEntries(
                        context.runtime.package.data.manifest.name,
                        context.runtime.package.data.manifest.version,
                        transport.trkorr
                    );
                    const binaries = {
                        binaries: undefined,
                        entries,
                        trkorr: transport.trkorr,
                        type: transport.type as TrmTransportIdentifier
                    };
                    switch (transport.type) {
                        case TrmTransportIdentifier.DEVC:
                            context.runtime.transports.devc = { binaries };
                            mergeEntries(entries);
                            break;
                        case TrmTransportIdentifier.TADIR:
                            context.runtime.transports.tadir = { binaries };
                            mergeEntries(entries);
                            break;
                        case TrmTransportIdentifier.LANG:
                            context.runtime.transports.lang = { binaries };
                            mergeEntries(entries);
                            break;
                        case TrmTransportIdentifier.CUST:
                            context.runtime.transports.cust.push({ binaries });
                            mergeEntries(entries);
                            break;
                        default:
                            break;
                    }
                }
            }

            // The registry metadata can omit a transport of the release, and the fixed TADIR transport of
            // trm-server and trm-rest is never downloaded alone: read them from the artifact, once its integrity is verified.
            if (!context.runtime.transports.devc || !context.runtime.transports.tadir) {
                Logger.log(`No ${!context.runtime.transports.devc ? 'DEVC' : 'TADIR'} transport to download from the registry: reading the release artifact`, true);
                Logger.loading(`Reading package transports from the release artifact...`);
                const artifact = await context.rawInput.packageData.registry.downloadArtifact(
                    context.runtime.package.data.manifest.name,
                    context.runtime.package.data.manifest.version
                );
                const expectedChecksum = context.runtime.package.data.checksum;
                const checksum = createHash('sha512').update(artifact.binary).digest('base64');
                if (!expectedChecksum || checksum !== expectedChecksum) {
                    Logger.error(`SECURITY ISSUE! Release artifact integrity does NOT match the registry SHA ${expectedChecksum}: received ${checksum}`, { important: true });
                    throw new Error(`Cannot continue due to security issues.`);
                }
                for (const binary of await artifact.getTransportBinaries()) {
                    if (binary.type === TrmTransportIdentifier.DEVC && !context.runtime.transports.devc) {
                        context.runtime.transports.devc = { binaries: binary };
                        mergeEntries(binary.entries);
                    } else if (binary.type === TrmTransportIdentifier.TADIR && !context.runtime.transports.tadir) {
                        context.runtime.transports.tadir = { binaries: binary };
                        mergeEntries(binary.entries);
                    }
                }
            }
        }

        //4- check devc and tadir existance
        if (!context.runtime.transports.devc) {
            throw new Error(`Package transport (type DEVC) was not found.`);
        }
        if (!context.runtime.transports.tadir) {
            throw new Error(`Workbench transport (type TADIR) was not found.`);
        }
        if (mergedE071.length === 0) {
            throw new Error(`Package transports contain no objects.`);
        }

        //5- set original hierarchy
        try {
            context.runtime.package.hierarchy = getPackageHierarchy(mergedTDEVC);
        } catch (e) {
            throw new Error(`Original SAP packages hierarchy inconsistency: ${e.toString()}`);
        }

        //6- check objects aren't locked
        //all e071 type R3TR, excluding DEVC. DEVC will be checked for locks later when user may decide new package names
        Logger.loading(`Checking objects locks...`);
        await checkObjectsLocks(mergedE071);
        Logger.log(`All objects released, DEVC locks will be checked later`, true);

        //7- check all object types are supported
        Logger.loading(`Checking objects support...`);
        const systemObjectList = await SystemConnector.getObjectsList();
        const packageTypes = [...new Set(mergedE071.filter(o => o.pgmid !== '*').map(o => `${o.pgmid} ${o.object}`))];
        const missingTypes = packageTypes.filter(type => !systemObjectList.find(k => `${k.pgmid} ${k.object}` === type));
        // the RFC response log is truncated: the outcome of every package object type is logged here
        Logger.log(`Object types in the package, against ${systemObjectList.length} supported by ${SystemConnector.getDest()}: ${packageTypes.map(type => `${type} (${missingTypes.includes(type) ? 'not supported' : 'supported'})`).join(', ')}`, true);
        if (missingTypes.length > 0) {
            if (!context.rawInput.installData.checks?.noObjectTypes) {
                throw new Error(`Package contains objects that aren't supported in your system: ${missingTypes.join(', ')}, install without object types check (expert mode).`);
            }
            Logger.warning(`Package contains objects that aren't supported in your system: ${missingTypes.join(', ')}\nTheir import ends with return code 8 or higher: install ignoring import errors, or it is rolled back.`, { important: true });
        }

        //8- check objects existance
        const checkedTadir = existenceCheckObjects(mergedTADIR);
        const existingObjects = checkedTadir.length > 0 ? await findExistingObjects(context, checkedTadir, true) : [];
        // lock-resources checks again, once locked, that no other object appeared
        context.runtime.existingObjects = existingObjects;
        Logger.log(`TADIR object that already exist in system: ${JSON.stringify(existingObjects)}`, true);
        //if updating and existing object is part of the package (devclass in hierarchy) ok, else throw error
        if (existingObjects.length > 0) {
            // Name the installed TRM package that contains each existing object: it can't be taken over silently.
            const owners = new Map<TADIR, string>();
            // objects share few SAP packages: look each one up once
            const packageOwners = new Map<string, Promise<TrmPackage | undefined>>();
            const ownershipBar = progressBar('Checking ownership of existing objects {bar} {percentage}% ({value}/{total})');
            ownershipBar.start(existingObjects.length, 0);
            try {
                for (const [index, o] of existingObjects.entries()) {
                    if (o.devclass) {
                        if (!packageOwners.has(o.devclass)) {
                            packageOwners.set(o.devclass, getOwningInstallation(o.devclass, context.rawInput.contextData.systemPackages || [], context.runtime.update));
                        }
                        const owner = await packageOwners.get(o.devclass);
                        if (owner) {
                            owners.set(o, owner.packageName);
                        }
                    }
                    ownershipBar.update(index + 1);
                }
            } finally {
                ownershipBar.stop();
            }
            const label = (o: TADIR) => `${o.pgmid} ${o.object} ${o.objName}${owners.has(o) ? ` (TRM package ${owners.get(o)})` : ''}`;
            const ownerNames = [...new Set(owners.values())];
            const ownersHint = ownerNames.length > 0
                ? `\n${ownerNames.map(o => `"${o}"`).join(', ')} still ${ownerNames.length === 1 ? 'contains' : 'contain'} these objects: upgrade ${ownerNames.length === 1 ? 'it' : 'them'} to a release that no longer ships them, or uninstall ${ownerNames.length === 1 ? 'it' : 'them'}, then install again.`
                : '';
            const sObjs = existingObjects.map(label).join('\n') + ownersHint;
            if (context.runtime.update) {
                //the installed package being updated (a same-named package of another registry is a different package)
                const rootPackage = context.runtime.update;
                if (rootPackage) {
                    const rootDevclass = rootPackage.getDevclass();
                    if (rootDevclass) {
                        const subpackages = (await SystemConnector.getSubpackages(rootDevclass)).map(o => o.devclass);
                        const inUpdatedPackage = existingObjects.filter(o => {
                            if (subpackages.includes(o.devclass) || rootDevclass === o.devclass) {
                                Logger.log(`${o.pgmid} ${o.object} ${o.objName} already in system but devclass ${o.devclass} is part of the same trm package in update`, true);
                                return false;
                            }
                            return true;
                        });
                        // Objects still assigned to an original SAP package of the release that doesn't exist on the
                        // system: tp imported them with it, and the install didn't reassign them to the install packages
                        // (e.g. it read a stale TADIR buffer). Nobody moved them: the update reassigns them.
                        const unassigned = await findUnassignedObjects(inUpdatedPackage.filter(o => !owners.has(o)), mergedTDEVC);
                        if (unassigned.length > 0) {
                            const unassignedPackages = [...new Set(unassigned.map(o => o.devclass))].join(', ');
                            Logger.info(`${unassigned.length} object(s) are still in the original SAP package(s) ${unassignedPackages}, which don't exist on ${SystemConnector.getDest()}: a previous install didn't finish assigning them to the install packages, this update does`);
                            unassigned.forEach(o => Logger.log(`${o.pgmid} ${o.object} ${o.objName} already in system in missing original devclass ${o.devclass}: reassigned by the update`, true));
                        }
                        const outside = inUpdatedPackage.filter(o => !unassigned.includes(o));
                        // Objects of the installed release that the customer moved to another (non-TRM) SAP package:
                        // overwriting them moves them back, so it can be confirmed. Anything else can't be taken over.
                        const installedKeys = new Set(outside.length > 0 && rootPackage.getTransport()
                            ? (await rootPackage.getTransport().getE071()).map(e => `${e.pgmid}|${e.object}|${e.objName}`.toUpperCase())
                            : []);
                        const movedOut = outside.filter(o => !owners.has(o) && installedKeys.has(`${o.pgmid}|${o.object}|${o.objName}`.toUpperCase()));
                        const foreign = outside.filter(o => !movedOut.includes(o));
                        const noExistingObjects = context.rawInput.installData.checks.noExistingObjects;
                        foreign.forEach(o => {
                            if (noExistingObjects) {
                                Logger.warning(`${label(o)} already exist on target system ${SystemConnector.getDest()}`, { important: true });
                            } else {
                                Logger.error(`${label(o)} already exist on target system ${SystemConnector.getDest()}`, { important: true });
                            }
                        });
                        if (foreign.length > 0 && !noExistingObjects) {
                            throw new Error(`Cannot overwrite existing objects.${ownersHint}`);
                        }
                        if (movedOut.length > 0 && !noExistingObjects) {
                            const movedList = movedOut.map(o => `${o.pgmid} ${o.object} ${o.objName} (now in SAP package ${o.devclass})`).join('\n');
                            const movedReason = `${movedOut.length} object(s) of the installed release were moved outside its SAP packages`;
                            Logger.warning(`${movedReason}:\n${movedList}`, { important: true });
                            if (context.rawInput.contextData.noInquirer) {
                                throw new Error(`Cannot overwrite objects moved outside ${rootPackage.packageName}: confirm interactively, or install with the noExistingObjects check.`);
                            }
                            const { overwriteMoved } = await Inquirer.prompt({
                                name: 'overwriteMoved',
                                type: 'confirm',
                                message: `Overwrite them and move them back into the SAP packages of ${rootPackage.packageName}?`,
                                default: false,
                                details: { title: movedReason, text: movedList }
                            });
                            if (!overwriteMoved) {
                                throw new Error(`Install aborted.`);
                            }
                        }
                    } else {
                        if (context.rawInput.installData.checks.noExistingObjects) {
                            Logger.warning(`${existingObjects.length} object(s) already exist on target system ${SystemConnector.getDest()}:\n${sObjs}`, { important: true });
                        } else if (context.rawInput.contextData.noInquirer) {
                            //can't confirm the overwrite without a prompt: fail closed
                            throw new Error(`Couldn't determine root SAP package for "${rootPackage.packageName}", ${existingObjects.length} object(s) already exist on target system ${SystemConnector.getDest()}:\n${sObjs}`);
                        } else {
                            //the CLI shows only the question: list the objects before it
                            const existingReason = `${existingObjects.length} object(s) already exist on target system ${SystemConnector.getDest()}`;
                            Logger.warning(`${existingReason}:\n${sObjs}`, { important: true });
                            const ow = (await Inquirer.prompt({
                                message: `Couldn't determine root SAP package for "${rootPackage.packageName}", ${existingObjects.length} object(s) already exist on target system ${SystemConnector.getDest()}. Continue?`,
                                type: 'confirm',
                                name: 'ow',
                                default: true,
                                details: { title: existingReason, text: sObjs }
                            })).ow;
                            if (!ow) {
                                throw new Error(`${existingObjects.length} object(s) already exist on target system ${SystemConnector.getDest()}:\n${sObjs}`);
                            }
                        }
                    }
                } else {
                    if (!context.rawInput.installData.checks.noExistingObjects) {
                        throw new Error(`${existingObjects.length} object(s) already exist on target system ${SystemConnector.getDest()}:\n${sObjs}`);
                    }
                }
            } else {
                if (context.rawInput.installData.checks.noExistingObjects) {
                    Logger.warning(`${existingObjects.length} object(s) already exist on target system ${SystemConnector.getDest()}:\n${sObjs}`, { important: true });
                } else {
                    throw new Error(`${existingObjects.length} object(s) already exist on target system ${SystemConnector.getDest()}, install without object check (expert mode):\n${sObjs}`);
                }
            }
        }
    }
}
