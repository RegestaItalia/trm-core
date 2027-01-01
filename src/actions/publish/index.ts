import { PackageDependencies } from "../../dependencies";
import { TrmArtifact, TrmPackage } from "../../trmPackage";
import { checkServerAuth, IActionContext, setSystemPackages, executeWorkflow, workflowCallbacks } from "..";
import { ReleaseType } from "semver";
import { DEVCLASS, TADIR, TRKORR, TRNSPACET, TRNSPACETT, ZTY_SER_OBJ } from "../../client";
import { TrmManifest, TrmManifestBase } from "../../manifest";
import { AbstractRegistry } from "../../registry";
import { Package } from "trm-registry-types";
import { DotAbapGit } from "../../abapgit";
import { init } from "./init";
import { findDependencies } from "./findDependencies";
import { setCustomizingTransports } from "./setCustomizingTransports";
import { setManifestValues } from "./setManifestValues";
import { setLicenseFiles } from "./setLicenseFiles";
import { setOptionalReleaseData } from "./setOptionalPublishData";
import { Transport } from "../../transport";
import { generateDevcTransport } from "./generateDevcTransport";
import { generateTadirTransport } from "./generateTadirTransport";
import { generateLangTransport } from "./generateLangTransport";
import { generateCustTransport } from "./generateCustTransport";
import { releaseTransports } from "./releaseTransports";
import { publishToRegistry } from "./publishToRegistry";
import { updatePackageData } from "./updatePackageData";
import { ActionLockScope, packageLockResource, withActionLockScope } from "../commons/utils";
import { lockResources } from "./lockResources";
import { simulatePublish } from "./simulatePublish";
import type { TransportsProgress } from "./transportsProgress";
import { logRegistry, runWithActionLog } from "../../actionLog";

/** Input required to build and publish a TRM package release from the connected SAP system. */
export interface PublishActionInput {
    /**
     * Optional context data.
     */
    contextData?: {
        /**
         * Snapshot of packages installed on the origin system. When omitted, the action queries SAP.
         */
        systemPackages?: TrmPackage[];

        /**
         * Disable interactive prompts. Missing required values then cause an error.
         */
        noInquirer?: boolean;

        /**
         * Directory in which transport-release logs and temporary files are written.
         */
        logTemporaryFolder?: string;

        /**
         * Version of trm-core in use, used to prefill the `trm-core` engine when engines are declared.
         * Supply it when the client resolves trm-core itself; defaults to the version read from trm-core package.json.
         */
        coreVersion?: string;

        /**
         * Simulate the publish: every check runs and every question is asked as in a real publish, but no
         * transport is created and nothing is published. What the publish would do is logged instead.
         */
        simulate?: boolean;
    };

    /**
     * Data related to the package being published.
     */
    packageData: {
        /**
         * TRM package name to publish.
         */
        name: string;

        /**
         * Exact semantic version or `latest`/omitted for automatic version calculation.
         * 
         * If blank/latest the latest version is retrieved from the registry:
         * 
         * - first time publishing = 1.0.0
         * 
         * - package exists = latest + inc
         */
        version?: string;

        /**
         * Semantic-version increment used when `version` is omitted or `latest`.
         */
        inc?: ReleaseType;

        /**
         * Publish a prerelease instead of a stable release.
         */
        preRelease?: boolean;

        /**
         * Prerelease identifier such as `alpha` or `beta`.
         */
        preReleaseIdentifier?: string;

        /**
         * Registry distribution tags assigned to the release. Defaults to an empty array.
         */
        tags?: string[];

        /**
         * Destination registry used for validation, version lookup, and publication.
         */
        registry: AbstractRegistry;

        /**
         * Source ABAP package. When omitted, the action derives or prompts for it.
         */
        devclass?: DEVCLASS;


        /**
         * Manifest values supplied by the caller. Missing values may be copied from the previous
         * release (see `keepLatestReleaseManifestValues`) or collected interactively, depending on `publishData`.
         */
        manifest?: TrmManifestBase;
    };

    /**
     * Data related to package publish.
     */
    publishData?: {

        /**
         * Do not infer TRM dependencies from the source package hierarchy.
         */
        noDependenciesDetection?: boolean,

        /**
         * Merge unspecified manifest metadata from the previous release: the one installed on the
         * system when it's published on the registry, otherwise the latest one. Defaults to `true`.
         */
        keepLatestReleaseManifestValues?: boolean,

        /**
         * Set release visibility to private where supported by the registry.
         * Required for the first remote publication when interactive prompts are disabled.
         */
        private?: boolean,

        /**
         * Markdown readme stored with the release. Remote registries may prompt when omitted.
         */
        readme?: string,

        /**
         * Markdown changelog stored with the release. Remote registries may prompt when omitted.
         */
        changelog?: string,

        /**
         * Content of the LICENSE file shipped in the artifact (plain text, up to 1 MB), stored as is: use it to
         * redistribute a project with its original license. When omitted, the one of the previous release is
         * carried over if the license didn't change (as for `keepLatestReleaseManifestValues`), and it may be
         * prompted if the package has a license. An empty string ships no file.
         */
        licenseText?: string,

        /**
         * Content of the NOTICE file shipped in the artifact: attribution notices and licenses of third-party
         * code. Same rules as `licenseText`.
         */
        noticeText?: string,

        /**
         * Exclude all customizing transports from this release.
         */
        noCustomizingTransports?: boolean,

        /**
         * Existing customizing request numbers to include. Retained transports from the previous
         * release (as for `keepLatestReleaseManifestValues`) are merged into this list, except those listed in `dropCustomizingTransports`. Ignored when `noCustomizingTransports` is `true`.
         */
        customizingTransports?: string[],

        /**
         * Customizing transports carried over from the previous release to drop from this release,
         * identified by their transport request number as published in the previous release.
         * `all` drops every carried-over transport. An identifier that is not a customizing
         * transport of the previous release, or that is also listed in `customizingTransports`,
         * fails the publish. When prompts are enabled, the remaining selection is still shown for
         * editing. Ignored when `noCustomizingTransports` is `true`.
         */
        dropCustomizingTransports?: string[],

        /**
         * Do not generate a language transport for translatable package content.
         */
        noLanguageTransport?: boolean
    }
}

type EnrichedTransport = {
    trkorr: TRKORR,
    description: string
}

type WorkflowRuntime = {
    /** Dependency analysis of the ABAP package, run once before the publish questions. */
    packageDependencies?: PackageDependencies,
    /** Latest release on the registry: versions, dist-tags and visibility are checked against it. */
    latest: {
        data: Package
    },
    /**
     * Release the new one carries values over from (manifest values, customizing transports):
     * the release installed on the system when it's published on the registry, otherwise the latest one.
     */
    previous: {
        data: Package,
        /** Registry the previous release is published on: not the target one when exporting to a local file. */
        registry?: AbstractRegistry
    },
    sapPackage: {
        objects: TADIR[],
        namespace: {
            trnspacet: TRNSPACET,
            trnspacett: TRNSPACETT[]
        }
    },
    abapGit: {
        dotAbapGit: DotAbapGit,
        object: ZTY_SER_OBJ[],
        excludedObjects: TADIR[]
    },
    manifest: TrmManifest,
    manifestXml: string,
    customizing: {
        retained: EnrichedTransport[],
        new: EnrichedTransport[]
    },
    transports: {
        devc: Transport,
        tadir: Transport,
        lang?: Transport,
        cust?: Transport[]
    },
    aggregatedTransports: Transport[],
    stopWarningShown: boolean,
    /** Bar shown while the generate steps create the release transports. */
    transportsProgress?: TransportsProgress
}

/** Artifacts produced by a successful {@link publish} action. */
export type PublishActionOutput = {
    /** Published package model, including its normalized manifest and registry identity. */
    trmPackage: TrmPackage,
    /** Generated release artifact containing transports, manifest, and optional source archive; unset when simulated. */
    trmArtifact?: TrmArtifact,
    /** Set when the publish was simulated (`contextData.simulate`): nothing was published. */
    simulated?: boolean
}

/** Internal state shared by package-publish workflow steps. */
export interface PublishWorkflowContext extends IActionContext {
    lockScope?: ActionLockScope,
    /** Original action input; optional groups and collections are normalized before execution. */
    rawInput: PublishActionInput,
    /** Latest release, SAP objects, generated transports, manifest, and source data. */
    runtime?: WorkflowRuntime,
    /** Package and artifact assembled by the workflow. */
    output?: PublishActionOutput
};

const WORKFLOW_NAME = 'publish';

/**
 * Builds an ABAP package release from the connected SAP system and publishes it to a TRM registry.
 *
 * The workflow validates authorization and release metadata, detects dependencies, serializes
 * the source package, creates and releases DEVC/TADIR plus optional language/customizing
 * transports, uploads the artifact, and records the published package on the origin system.
 *
 * This operation creates and releases SAP transports. Do not interrupt it after processing begins.
 * The function normalizes missing optional input groups and arrays in place.
 *
 * @param inputData Source package, destination registry, release metadata, and publish options.
 * @returns The published package model and generated binary artifact.
 * @throws When validation, authorization, source serialization, transport generation/release,
 * or registry publication fails. A final local package-record update failure is logged without
 * rejecting because the registry publication has already succeeded.
 */
export async function publish(inputData: PublishActionInput): Promise<PublishActionOutput> {
    inputData.contextData ??= {};
    inputData.publishData ??= { keepLatestReleaseManifestValues: true };
    inputData.publishData.keepLatestReleaseManifestValues ??= true;
    inputData.publishData.customizingTransports ??= [];
    inputData.packageData.manifest ??= {};
    inputData.packageData.manifest.authors ??= [];
    inputData.packageData.manifest.dependencies ??= [];
    inputData.packageData.manifest.keywords ??= [];
    inputData.packageData.manifest.postActivities ??= [];
    inputData.packageData.manifest.sapEntries ??= {};
    inputData.packageData.tags ??= [];

    const checks = [
        checkServerAuth,
        setSystemPackages,
        init,
        findDependencies,
        setCustomizingTransports,
        setManifestValues,
        setLicenseFiles,
        setOptionalReleaseData,
        lockResources
    ];
    const workflow = inputData.contextData.simulate ? [...checks, simulatePublish] : [
        ...checks,
        generateDevcTransport,
        generateTadirTransport,
        generateLangTransport,
        generateCustTransport,
        releaseTransports,
        publishToRegistry,
        updatePackageData
    ];
    const lockScope = new ActionLockScope(WORKFLOW_NAME);
    await lockScope.acquire([packageLockResource(inputData.packageData.registry, inputData.packageData.name)]);
    return withActionLockScope(lockScope, async () => {
        const context: PublishWorkflowContext = {
            rawInput: inputData,
            lockScope
        };
        const result = await runWithActionLog({
            actionName: WORKFLOW_NAME,
            packageName: inputData.packageData.name,
            packageRegistry: logRegistry(inputData.packageData.registry),
            version: inputData.packageData.version,
            resolvedVersion: () => context.output?.trmPackage?.manifest?.get()?.version,
            enabled: !inputData.contextData.simulate
        }, () => executeWorkflow<PublishWorkflowContext>(WORKFLOW_NAME, workflow, context, workflowCallbacks));
        return {
            trmPackage: result.output.trmPackage,
            trmArtifact: result.output.trmArtifact,
            ...(result.output.simulated ? { simulated: true } : {})
        };
    });
}
