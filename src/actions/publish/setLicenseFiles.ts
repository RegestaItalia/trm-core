import { Step } from "@simonegaffurini/sammarksworkflow";
import { PublishWorkflowContext } from ".";
import { Inquirer, Logger } from "trm-commons";
import { RegistryType } from "../../registry";
import { ARTIFACT_LICENSE_FILE, ARTIFACT_NOTICE_FILE, checkLicenseFile } from "../../trmPackage";

type LicenseFile = {
    /** publishData field with the file content */
    field: 'licenseText' | 'noticeText',
    /** file name in the artifact */
    name: string,
    /** what the file is for, shown in the question */
    hint: string
};

const LICENSE_FILES: LicenseFile[] = [{
    field: 'licenseText',
    name: ARTIFACT_LICENSE_FILE,
    hint: 'original license text, with its copyright line'
}, {
    field: 'noticeText',
    name: ARTIFACT_NOTICE_FILE,
    hint: 'attribution notices and licenses of third-party code'
}];

/** Reads from the previous release the files not set by the caller, if the license is still the same. */
async function carryOverLicenseFiles(context: PublishWorkflowContext, missing: LicenseFile[]): Promise<void> {
    const previous = context.runtime.previous.data?.manifest;
    const license = context.runtime.manifest.license;
    if (!context.rawInput.publishData.keepLatestReleaseManifestValues || !previous || !license || missing.length === 0) {
        return;
    }
    if (previous.license !== license) {
        Logger.log(`License changed from "${previous.license}" to "${license}": license files of release ${previous.version} are not carried over`, true);
        return;
    }
    const { name, registry: targetRegistry } = context.rawInput.packageData;
    //exporting to a local file, the previous release is on the registry it was installed from: the target file isn't a release
    const registry = context.runtime.previous.registry;
    if (!registry) {
        return;
    }
    Logger.loading(`Reading license files of release ${previous.version}...`);
    try {
        const artifact = await registry.downloadArtifact(name, previous.version);
        const texts = { licenseText: artifact.getLicense(), noticeText: artifact.getNotice() };
        for (const file of missing) {
            if (texts[file.field] !== null) {
                context.rawInput.publishData[file.field] = texts[file.field];
                Logger.info(`Carrying over ${file.name} from release ${previous.version}`);
            }
        }
    } catch (e) {
        if (targetRegistry.getRegistryType() === RegistryType.LOCAL) {
            //a local export must work offline, or without access to the registry
            Logger.warning(`Couldn't read the license files of release ${previous.version}: ${e instanceof Error ? e.message : String(e)}. If it has ${missing.map(file => file.name).join(' or ')} files, provide them again.`, { important: true });
            return;
        }
        //going on would publish a release without the license text of the previous one
        throw new Error(`Couldn't read the license files of release ${previous.version}: ${e instanceof Error ? e.message : String(e)}`);
    }
}

/**
 * Workflow step that collects the optional LICENSE and NOTICE files shipped in the artifact.
 * 
 * 1- carry over the files of the previous release
 * 
 * 2- input files (only if the package has a license)
 * 
 * 3- check files
 * 
*/
export const setLicenseFiles: Step<PublishWorkflowContext> = {
    name: 'set-license-files',
    run: async (context: PublishWorkflowContext): Promise<void> => {
        const publishData = context.rawInput.publishData;
        const missing = LICENSE_FILES.filter(file => publishData[file.field] === undefined);

        //1- carry over the files of the previous release
        await carryOverLicenseFiles(context, missing);

        //2- input files (only if the package has a license)
        if (!context.rawInput.contextData.noInquirer && context.runtime.manifest.license) {
            for (const file of missing) {
                const current = publishData[file.field];
                const inq = await Inquirer.prompt([{
                    message: current ? `Do you want to change the ${file.name} file of the previous release?` : `Do you want to add a ${file.name} file (${file.hint})?`,
                    type: 'confirm',
                    name: 'edit',
                    default: false
                }, {
                    message: `Write ${file.name} (paste the original text unchanged)`,
                    type: 'editor',
                    name: 'text',
                    when: (hash) => {
                        return hash.edit
                    },
                    validate: (input) => checkLicenseFile(file.name, input),
                    ...(Inquirer.isUi() ? {
                        ui: {
                            kind: 'markdown' as const,
                            value: current || ''
                        }
                    } : {
                        postfix: '.txt',
                        default: current || ''
                    })
                }]);
                if (inq.edit) {
                    publishData[file.field] = inq.text || '';
                }
            }
        }

        //3- check files
        for (const file of LICENSE_FILES) {
            const check = checkLicenseFile(file.name, publishData[file.field]);
            if (check !== true) {
                throw new Error(check);
            }
        }
    }
}
