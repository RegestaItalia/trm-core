import { Step } from "@simonegaffurini/sammarksworkflow";
import { InstallWorkflowContext } from ".";
import { Logger } from "trm-commons";
import { Transport } from "../../transport";
import { deleteCleanupStagingPackages, withScopedPrefix } from "../commons/utils";

/**
 * Workflow step that deletes the staging packages prepare-backup created for objects of local (`$`) packages,
 * when the upgrade deletion didn't: a first install, or an upgrade without objects to delete, has no deletion transport.
 *
 * Last step: the release is installed and its objects are back in their packages, so a failure only warns.
 * Nothing to revert: the backups restore the staging packages, and the prepare-backup revert deletes them.
 */
export const deleteStagingPackages: Step<InstallWorkflowContext> = {
    name: 'delete-staging-packages',
    filter: async (context: InstallWorkflowContext): Promise<boolean> =>
        (context.revert.stagingPackages || []).length > 0 || (context.revert.temporaryNamespaces || []).length > 0,
    run: async (context: InstallWorkflowContext): Promise<void> => {
        await withScopedPrefix(`(${Transport.getTransportIcon()}  Backup cleanup) `, async () => {
            try {
                // a namespace with objects kept in local packages stays: it's a manual step (see backupInstalledPackage)
                await deleteCleanupStagingPackages(context, { keepNamespaces: (context.runtime.cleanupKeptLocal || []).length > 0 });
            } catch (error) {
                // what couldn't be deleted was already reported
                Logger.log(`Staging cleanup failed: ${error instanceof Error ? error.message : String(error)}`, true);
            }
        });
    }
};
