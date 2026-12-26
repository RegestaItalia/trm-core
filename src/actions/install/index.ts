import { Package } from "trm-registry-types";
import { Lockfile } from "../../lockfile";
import { AbstractRegistry } from "../../registry";
import { Transport } from "../../transport";
import { TransportBinary, TrmPackage } from "../../trmPackage";
import { TrmManifest, TrmManifestDependency } from "../../manifest";
import { PackageHierarchy } from "../../commons";
import { checkServerAuth, IActionContext, setSystemPackages, executeWorkflow, workflowCallbacks } from "../commons";
import { init } from "./init";
import { checkTransports } from "./checkTransports";
import { checkSapEntries } from "./checkSapEntries";
import { checkEngines } from "./checkEngines";
import { checkDependencies } from "./checkDependencies";
import { checkDependencyCycles } from "./checkDependencyCycles";
import { installDependencies } from "./installDependencies";
import { setInstallDevclass } from "./setInstallDevclass";
import { checkInstallDevclass } from "./checkInstallDevclass";
import { setTransportLayer } from "./setTransportLayer";
import { addNamespace } from "./addNamespace";
import { DEVCLASS, E071, TADIR, TDEVC, TDEVCT, ZTRM_INSTALLDEVC } from "../../client";
import { InstallTransport, TrmPackageUpdateData } from "../../systemConnector";
import { generateDevclass } from "./generateDevclass";
import { prepareDevc } from "./prepareDevc";
import { prepareTadir } from "./prepareTadir";
import { prepareLang } from "./prepareLang";
import { prepareCust } from "./prepareCust";
import { importBatch } from "./importBatch";
import { generateLandscapeTransport } from "./generateLandscapeTransport";
import { updatePackageData } from "./updatePackageData";
import { executePostActivities } from "./executePostActivities";
import { sendInstallTelemetry } from "./telemetry";
import { releaseLandscapeTransport } from "./releaseLandscapeTransport";
import { planUpdateCleanup } from "./planUpdateCleanup";
import { prepareBackup } from "./prepareBackup";
import { importUpdateDeletion, prepareDeletion } from "./prepareDeletion";
import { deleteStagingPackages } from "./deleteStagingPackages";
import { checkDependants } from "./checkDependants";
import { executeRetainedWorkflow } from "../commons/utils";
import { ActionLockScope, releaseLogged, withLockRelease, packageLockResource, resolveInstallPackage, isTrmBackendPackage, getMissingTrmBackendApis, lacksTrmBackendApis, TrmBackendApis, CleanupPlan, PackageCleanupRevert, logActionSummary, failureState } from "../commons/utils";
import { SystemConnector } from "../../systemConnector";
import { lockResources } from "./lockResources";
import { logRegistry, runWithActionLog, startActionLog } from "../../actionLog";
import { cleanupCheckpoint } from "./cleanupCheckpoint";
import { simulateInstall } from "./simulateInstall";

/** Maps a publisher ABAP package to the package that should receive its objects during installation. */
export type InstallPackageReplacements = {
    /**
     * Original ABAP package name stored in the published artifact.
     */
    originalDevclass: string,

    /**
     * Target ABAP package name to use on the receiving system.
     */
    installDevclass: string
}

/** Shared execution settings for package and dependency installation actions. */
export type InstallActionInputContextData = {
    /**
     * Snapshot of packages installed on the target system. When omitted, the action queries SAP.
     */
    systemPackages?: TrmPackage[];

    /**
     * Disable interactive prompts. Any required choice without an explicit value then causes an error.
     */
    noInquirer?: boolean;

    /**
     * Directory in which transport-release logs and temporary files are written.
     */
    logTemporaryFolder?: string;

    /**
     * Local folder for the tp logs of a failed import. When an import fails (ignored failures included, see
     * `ignoreImportErrors`), every step log of the import is saved in a new subfolder named by a UUID, and the
     * error tells where. Without it the error still tells the error lines of the logs, but they aren't saved.
     */
    transLogFolder?: string;

    /**
     * Version of trm-core in use, checked against the `trm-core` engine of the package.
     * Supply it when the client resolves trm-core itself; defaults to the version read from trm-core package.json.
     */
    coreVersion?: string;

    /**
     * Simulate the install: every check runs and every question is asked as in a real install,
     * dependency installs included, but nothing is imported or changed on the system. The changes
     * the install would make (objects deleted on upgrade, transports imported...) are logged instead.
     */
    simulate?: boolean;

    /**
     * Send opt-in, anonymous telemetry to the package registry after the install: outcome, durations,
     * import return codes, object counts per type and non-identifying system levels (SAP_BASIS, product,
     * database, kernel). Never sends system identifiers, user names or package contents. Defaults to `false`.
     * Sending never fails the install, and registries that don't accept telemetry are skipped.
     */
    telemetry?: boolean;
}

/** Options controlling package validation, transport import, and target package mapping. */
export type InstallActionInputInstallData = {
    /**
     * Set by an install for the dependency installs it runs: the dependencies the user already
     * confirmed. A dependency install doesn't ask again for these.
     */
    approvedDependencies?: string[];

    /**
     * Import-related data.
     */
    import?: {
        /**
         * Skip the optional language transport. When unset, the user is asked (default: import);
         * without prompts (`noInquirer`) the transport is imported.
         */
        noLang?: boolean;

        /**
         * Skip all customizing transports. When unset, the user is asked for each transport
         * (default: import); without prompts (`noInquirer`) all of them are imported.
         * On update, the customizing of the installed release is then kept.
         */
        noCust?: boolean;

        /**
         * Don't fail on imports ending with return code 8 or higher (test imports, the batch import,
         * deletions and rollback restores): log them as errors and go on. Defaults to `false`.
         * A transport without return code (not imported) still fails the install.
         */
        ignoreImportErrors?: boolean;
    };

    /**
     * Optional checks to perform during installation.
     */
    checks?: {
        /**
         * Lockfile used to pin the release and dependency versions and verify their integrity.
         * The package must be the lockfile root: when `packageData.version` is omitted the root
         * version is installed, and an explicit version, distribution tag, local artifact, registry,
         * or integrity that doesn't match the root aborts the install before any change.
         */
        lockfile?: Lockfile;

        /**
         * Skip validation of required SAP table entries. Defaults to `false`.
         */
        noSapEntries?: boolean;

        /**
         * Skip validation of the manifest engines (SAP components, products, notes, tables). Defaults to `false`.
         */
        noEngines?: boolean;

        /**
         * Skip package dependency validation and installation. Defaults to `false`.
         */
        noDependencies?: boolean;

        /**
         * Allow a dependency install to replace a newer installed release without confirmation.
         * Defaults to `false`: the user is prompted, and without a prompt the install is aborted.
         */
        allowDowngrade?: boolean;

        /**
         * Skip the safety check for repository objects that would be overwritten, and for install packages that
         * already exist with other content (`$TMP` is refused anyway): what the release doesn't ship is kept, with a
         * warning, but the next update or the uninstall deletes it. Defaults to `false`.
         */
        noExistingObjects?: boolean;

        /**
         * Don't fail on object types the target system doesn't support: they are logged as warnings.
         * Their objects make the import end with return code 8 or higher, see `import.ignoreImportErrors`.
         * Defaults to `false`.
         */
        noObjectTypes?: boolean;
    };

    /**
     * Options related to the devclass installation.
     */
    installDevclass?: {
        /**
         * Preserve publisher package names instead of mapping objects into an install package.
         */
        keepOriginal?: boolean;

        /**
         * Transport layer assigned to generated transportable target packages. When omitted, the system default
         * is resolved only if such packages have to be created.
         */
        transportLayer?: string;

        /**
         * Explicit publisher-to-target package mappings. Ignored when `keepOriginal` is `true`.
         */
        replacements?: InstallPackageReplacements[];

        /**
         * Name the subpackages after the root package, for releases with manifest `prefix`: only the root package
         * is asked (or taken from `replacements`), the others become its name + the rest of their original name.
         * When unset the user is asked; without prompts (`noInquirer`) the default answer is used: yes, unless
         * `replacements` are provided or the installed packages don't follow the prefix. Ignored when `keepOriginal` is `true`.
         */
        followPrefix?: boolean;

        /**
         * Do not register the package namespace on the target system. When unset and the namespace
         * is missing, the user is asked (default: import); without prompts (`noInquirer`) it is imported.
         */
        skipNamespace?: boolean
    };

    /**
     * Landscape transport-related options.
     */
    landscapeTransport?: {
        /**
         * TMS target for the generated landscape transport. It is selected interactively when omitted.
         * When omitted and the system has no transport targets, it is treated as the final system
         * of the landscape and no landscape transport is generated.
         */
        targetSystem?: string;
    };

    /**
     * Skip every post-install activity declared in the manifest. Defaults to `false`.
     */
    skipPostActivities?: boolean
}

/** Input required to install a TRM package release into the connected SAP system. */
export interface InstallActionInput {

    /** Optional shared execution settings. */
    contextData?: InstallActionInputContextData,

    /**
     * Data related to the package being installed.
     */
    packageData: {
        /**
         * Registry package name. For local registries, the manifest name becomes authoritative.
         */
        name: string;

        /**
         * Release version or registry selector. Defaults to the lockfile root version when
         * `installData.checks.lockfile` is set, otherwise to `latest`.
         */
        version?: string;

        /**
         * Registry from which metadata and the release artifact are fetched.
         */
        registry: AbstractRegistry;

        /**
         * Allow reinstalling the same version. Defaults to `false`; dirty local changes still
         * require interactive confirmation and therefore abort when prompts are disabled.
         */
        overwrite?: boolean;

        /**
         * Expected release integrity (SHA-512, base64), for example from a lockfile. When set, the
         * install aborts before any change unless the release fetched from the registry matches it.
         */
        integrity?: string;
    };

    /** Optional validation, import, package-mapping, and post-activity settings. */
    installData?: InstallActionInputInstallData

    /**
     * Set by a dependency install: the release is selected by the dependency range and the
     * lockfile dependency entries, so the lockfile root (`name`, `version`, `registry`, `integrity`)
     * is not applied to it.
     */
    dependency?: boolean
}

/** Import duration and return codes of the import-batch step, for the opt-in telemetry. */
export type ImportTelemetry = {
    startedAt: number,
    durationMs?: number,
    /** Import return code by transport number. */
    returnCodes: Record<string, number>
}

type TransportRuntime = {
    binaries?: TransportBinary,
    instance?: Transport
}

type WorkflowRuntime = {
    isTrmServer: boolean,
    isTrmRest: boolean,
    isLocal: boolean,
    update: TrmPackage,
    package: {
        data: Package,
        hierarchy: PackageHierarchy
    },
    transports: {
        devc: TransportRuntime,
        tadir: TransportRuntime,
        lang?: TransportRuntime,
        cust?: TransportRuntime[]
    },
    /** Removal of the installed release on upgrade, planned before anything changes. */
    cleanupPlan?: CleanupPlan,
    /** Deletion transports of the upgrade, uploaded and test-imported. */
    deletions?: { tadir?: Transport, cust?: Transport },
    /** Set by import-batch. */
    importTelemetry?: ImportTelemetry,
    transportEntries: {
        tdevct: TDEVCT[]
    },
    dependencies: InstallDependencyEntry[],
    namespace: string,
    /** Registry the package is recorded under: the real registry of a local (.trm) artifact. */
    installRegistry: AbstractRegistry,
    previousInstallPackages: InstallPackageReplacements[],
    /** Transports recorded for the installed release being updated. */
    previousInstallTransports: InstallTransport[],
    dependencyRollbacks: Array<() => Promise<void>>,
    dependencyReleases: Array<() => Promise<void>>,
    /** Packages installed by the dependency installs, transitive ones included, merged into the package snapshot. */
    installedDependencies: TrmPackage[],
    /** Package snapshot before the dependency installs, restored after they are rolled back. */
    systemPackagesBeforeDependencies?: TrmPackage[],
    rootDevclassBeforeImport?: TDEVC,
    stopWarningShown: boolean,
    /** Namespace a simulated install would import. */
    simulatedNamespace?: string,
    /** Transport layer of the SAP packages the install creates or imports without one, set by set-transport-layer. */
    transportLayer?: string,
    /** Customizing transports of the release the user chose not to import (or skipped by noCust / non-interactive mode). */
    skippedCust?: string[],
    /** Release objects found on the system by check-transports, accepted before locking. */
    existingObjects?: TADIR[],
    /** Custom namespaces locked by this install or by the install it is a dependency of. */
    lockedNamespaces?: string[],
    /** Required SAP entries missing on the system: the install is aborted by check-engines, with the unmet engines. */
    missingSapEntries?: number,
    /**
     * Upgrade of trm-server or trm-rest: the installed release runs the install itself. Its objects are
     * only cleaned up after the incoming release is imported, and the import can't be rolled back.
     */
    selfUpdate?: boolean,
    /** Objects of a local installation kept in their packages on upgrade: see PackageCleanupContext. */
    cleanupKeptLocal?: TADIR[],
    /** Changes left to do by hand, listed in the summary (see addManualStep). */
    manualSteps?: string[],
    /** Objects of taken over SAP packages that aren't part of the release, repeated in the summary (see check-install-devclass). */
    extraObjectsWarning?: string,
    /** Post activities that failed: they don't fail the install, the summary lists them (see executePostActivities). */
    failedPostActivities?: string[]
}


/** Dependency queued for install: missing from the system, or installed in an incompatible version. */
export type InstallDependencyEntry = {
    dependency: TrmManifestDependency,
    status: 'notFound' | 'versionMismatch',
    /** Version on the system; set for `versionMismatch`. */
    installedVersion?: string
}


type WorkflowRevert = PackageCleanupRevert & {
    cleanupTransport?: Transport,
    cleanupImported?: boolean,
    cleanupSucceeded?: boolean,
    importStarted?: boolean,
    importedEntries?: E071[],
    /** Imported customizing transports, copied into the rollback cleanup transport with their keys. */
    importedCustomizing?: Transport[],
    /**
     * Imported objects, SAP packages included, that were already on the system before the import,
     * with their previous TADIR row. The rollback cleanup never deletes them: the backup restores them.
     */
    existingObjectsTadir?: TADIR[],
    packageHierarchy?: TDEVC[],
    packageTransportLayers?: Array<{ devclass: DEVCLASS, transportLayer: string }>,
    createdTransports?: {
        devc?: Transport,
        tadir?: Transport,
        lang?: Transport,
        cust: Transport[]
    },
    /** Set before the landscape transport is released, as SAP may export it and still fail. */
    landscapeReleaseStarted?: boolean,
    /** Set once the landscape transport release succeeded. */
    landscapeReleased?: boolean,
    metadataWriteStarted?: boolean,
    /** Set before the install transports are written, as SAP may commit them and still fail. */
    metadataTransportsWriteStarted?: boolean,
    metadataPackageRegistry?: string,
    /** Install package mappings written by this install. */
    metadataInstallDevc?: ZTRM_INSTALLDEVC[],
    metadataPackageRow?: TrmPackageUpdateData,
    /** TRM packages table row stored before an upgrade wrote its own; undefined when none was stored. */
    metadataPreviousPackageRow?: TrmPackageUpdateData,
    /** Set once the stored row was read: only then can an upgrade revert restore the metadata. */
    metadataPreviousPackageRead?: boolean,
    namespace?: string
}

/** Result of a successful {@link install} action. */
export type InstallActionOutput = {
    /** Normalized manifest of the installed release. */
    manifest: TrmManifest,
    /** Generated landscape transport, when the installation produced one. */
    transport?: Transport,
    /** Set when the install was simulated (`contextData.simulate`): nothing was installed. */
    simulated?: boolean
}

/** Internal state shared by package-install workflow steps and rollback handlers. */
export interface InstallWorkflowContext extends IActionContext {
    lockScope?: ActionLockScope,
    /** From `installData.import.ignoreImportErrors`: imports from return code 8 are logged instead of failing. */
    ignoreImportErrors?: boolean,
    /** From `contextData.transLogFolder`: where the logs of a failed import are saved. */
    transLogFolder?: string,
    /**
     * Backend API generations the installed trm-server/trm-rest lacks, set only when upgrading them
     * (see TRM_BACKEND_APIS): the steps continue without those APIs. Empty for any other install.
     */
    missingBackendApis?: TrmBackendApis[],
    /** Custom namespaces already locked by the parent installs of a dependency install. */
    inheritedNamespaceLocks?: string[],
    /** Original action input; optional groups are normalized during initialization. */
    rawInput: InstallActionInput,
    /** Resolved release, package hierarchy, transports, dependencies, and system metadata. */
    runtime?: WorkflowRuntime,
    /** Data retained so completed steps can be rolled back after a later failure. */
    revert?: WorkflowRevert,
    /** Installation result assembled by the workflow. */
    output?: InstallActionOutput
};

const WORKFLOW_NAME = 'install';

/**
 * Installs a TRM package release into the currently connected SAP system.
 *
 * The workflow authorizes the user, fetches and validates the release, checks dependencies
 * (aborting on cyclic dependency graphs before anything is installed) and required SAP entries, maps ABAP packages, imports the artifact transports, executes
 * post-install activities, and records the installed package. Completed reversible steps are
 * rolled back when a later step fails.
 *
 * This operation changes the target SAP system. Do not interrupt it while transports are being
 * generated, imported, or released.
 *
 * @param inputData Package identity, registry, and installation options.
 * @returns The installed release manifest and, when generated, its landscape transport.
 * @throws When authorization, release validation, safety checks, dependency installation,
 * transport processing, or post-install work fails.
 */
export async function install(inputData: InstallActionInput): Promise<InstallActionOutput> {
    return (await runInstall(inputData, false)).output;
}

const installWorkflow = [
        checkServerAuth,
        setSystemPackages,
        init,
        checkDependants,
        checkTransports,
        checkSapEntries,
        checkEngines,
        checkDependencies,
        checkDependencyCycles,
        setInstallDevclass,
        checkInstallDevclass,
        setTransportLayer,
        lockResources,
        installDependencies,
        cleanupCheckpoint,
        addNamespace,
        generateDevclass,
        planUpdateCleanup,
        prepareBackup,
        prepareDevc,
        prepareTadir,
        prepareLang,
        prepareCust,
        prepareDeletion,
        importBatch,
        importUpdateDeletion,
        generateLandscapeTransport,
        executePostActivities,
        updatePackageData,
        releaseLandscapeTransport,
        deleteStagingPackages
];

// Every step until the cleanup plan only reads the system and asks questions, except generate-devclass
// (skipped) and add-namespace (which doesn't import the namespace when simulating).
const simulateInstallWorkflow = [
        ...installWorkflow.slice(0, installWorkflow.indexOf(planUpdateCleanup) + 1).filter(step => step !== generateDevclass),
        simulateInstall
];

async function runInstall(inputData: InstallActionInput, retainRollback: boolean, inheritedNamespaceLocks: string[] = [], parentLockScope?: ActionLockScope): Promise<{
    output: InstallActionOutput,
    installedPackages?: TrmPackage[],
    rollback?: () => Promise<void>,
    release?: () => Promise<void>
}> {
    //a local artifact is locked under the package it installs, as a remote install of it would be
    const lockPackage = await resolveInstallPackage(inputData.packageData.registry, inputData.packageData.name);
    // Only trm-server and trm-rest can install on an older backend, to upgrade it: any other install needs every API.
    const missingBackendApis = isTrmBackendPackage(lockPackage.registry, lockPackage.name) ? await getMissingTrmBackendApis() : [];
    // a backend without trmServer7 has no action locks
    const locksEnabled = !lacksTrmBackendApis({ missingBackendApis }, 'trmServer7');
    // All installs in the tree share ownership, including resources shared by siblings.
    // A backend upgrade's disabled scope must not disable locks for an ordinary dependency.
    const lockScope = parentLockScope?.enabled === locksEnabled
        ? parentLockScope
        : new ActionLockScope(WORKFLOW_NAME, locksEnabled);
    const context: InstallWorkflowContext = {
        rawInput: inputData, lockScope, inheritedNamespaceLocks, missingBackendApis,
        ignoreImportErrors: !!inputData.installData?.import?.ignoreImportErrors,
        transLogFolder: inputData.contextData?.transLogFolder
    };
    await lockScope.acquire([packageLockResource(lockPackage.registry, lockPackage.name)]);
    const workflow = inputData.contextData?.simulate ? simulateInstallWorkflow : installWorkflow;
    // The SAP action log (/ATRM/LOG): a backend upgrade can run on a backend without it.
    const actionLogInfo = {
        actionName: WORKFLOW_NAME,
        packageName: lockPackage.name,
        packageRegistry: logRegistry(lockPackage.registry),
        version: inputData.packageData.version,
        resolvedVersion: () => context.runtime?.package?.data?.manifest?.version,
        enabled: !inputData.contextData?.simulate && !lacksTrmBackendApis({ missingBackendApis }, 'trmServer81'),
        // the full output (SLG1): a trm-server/trm-rest upgrade can run on a backend without it
        outputEnabled: !lacksTrmBackendApis({ missingBackendApis }, 'trmRest72')
    };
    const release = async (): Promise<void> => {
        let firstError: unknown;
        for (const releaseDependency of [...(context.runtime?.dependencyReleases || [])].reverse()) {
            try {
                await releaseDependency();
            } catch (error) {
                firstError ||= error;
            }
        }
        if (lockScope !== parentLockScope) {
            try {
                await lockScope.release();
            } catch (error) {
                firstError ||= error;
            }
        }
        if (firstError) throw firstError;
    };
    if (!retainRollback) {
        const startedAt = Date.now();
        return withLockRelease(release, async () => {
            try {
                // the summary is logged in the action, so its full output (SLG1) has it
                const result = await runWithActionLog(actionLogInfo, async () => {
                    try {
                        const workflowResult = await executeWorkflow<InstallWorkflowContext>(WORKFLOW_NAME, workflow, context, workflowCallbacks);
                        logInstallSummary(context, true);
                        return workflowResult;
                    } catch (error) {
                        logInstallSummary(context, false, error);
                        throw error;
                    }
                });
                await sendInstallTelemetry(context, startedAt);
                return { output: result.output };
            } catch (error) {
                await sendInstallTelemetry(context, startedAt, error);
                throw error;
            }
        });
    }
    let retained: Awaited<ReturnType<typeof executeRetainedWorkflow<InstallWorkflowContext>>>;
    const actionLog = await startActionLog(actionLogInfo);
    try {
        retained = await actionLog.run(() => executeRetainedWorkflow<InstallWorkflowContext>(
            WORKFLOW_NAME, workflow, context, workflowCallbacks
        ));
        await actionLog.end(false);
    } catch (error) {
        await actionLog.end(true, error);
        await releaseLogged(release);
        throw error;
    }
    // The locks stay held until the parent calls release (or rollback).
    return {
        output: retained.context.output,
        installedPackages: retained.context.runtime?.installedDependencies || [],
        release,
        rollback: async () => {
            let firstError: unknown;
            try {
                await actionLog.runRollback(() => retained.rollback());
            } catch (error) {
                firstError = error;
            }
            try {
                await release();
            } catch (error) {
                firstError ||= error;
            }
            if (firstError) throw firstError;
        }
    };
}

/** Logs what the install left on the system: imported transports, deletions, backups, landscape transport. */
function logInstallSummary(context: InstallWorkflowContext, succeeded: boolean, error?: unknown): void {
    if (!context.runtime?.package) {
        return;
    }
    const name = context.rawInput.packageData.name;
    const version = context.runtime.package.data.manifest.version;
    const from = context.runtime.update ? `${context.runtime.update.manifest.get().version} → ` : '';
    const transports = context.runtime.transports;
    if (succeeded && context.output?.simulated) {
        // simulate-install already logged what the install would do
        return;
    }
    logActionSummary({
        outcome: succeeded
            ? `${name} ${from}${version} installed on ${SystemConnector.getDest()}.`
            : `${name} ${from}${version} install${context.rawInput.contextData?.simulate ? ' simulation' : ''} failed${failureState(context.revert?.importStarted && !context.runtime.selfUpdate, error)}.`,
        imported: succeeded ? [transports.devc?.instance, transports.tadir?.instance, transports.lang?.instance, ...(transports.cust || []).map(cust => cust.instance)] : [],
        deletions: succeeded ? [context.runtime.deletions?.tadir, context.runtime.deletions?.cust] : [],
        manualSteps: succeeded ? context.runtime.manualSteps : undefined,
        extraObjectsWarning: succeeded ? context.runtime.extraObjectsWarning : undefined,
        failedPostActivities: succeeded ? context.runtime.failedPostActivities : undefined,
        landscape: succeeded ? {
            transport: context.output?.transport,
            targetSystem: context.rawInput.installData?.landscapeTransport?.targetSystem,
            released: context.revert?.landscapeReleased
        } : undefined,
        revert: context.revert
    });
}

/**
 * Internal transactional entry point used when a parent install must retain rollback ownership.
 * `inheritedNamespaceLocks` are the namespaces the parent installs hold locked until they finish.
 * A borrowed `parentLockScope` stays held until its owner finishes, including all rollback work.
 */
export async function installWithRollback(inputData: InstallActionInput, inheritedNamespaceLocks: string[] = [], parentLockScope?: ActionLockScope): Promise<{
    output: InstallActionOutput,
    /** Packages installed by the install's own dependency installs, transitive ones included. */
    installedPackages: TrmPackage[],
    rollback: () => Promise<void>,
    release: () => Promise<void>
}> {
    const retained = await runInstall(inputData, true, inheritedNamespaceLocks, parentLockScope);
    return { output: retained.output, installedPackages: retained.installedPackages, rollback: retained.rollback, release: retained.release };
}
