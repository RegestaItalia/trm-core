import { Step } from "@simonegaffurini/sammarksworkflow";
import { InstallWorkflowContext } from ".";
import { Logger } from "trm-commons";
import { SystemConnector } from "../../systemConnector";
import { Transport, TrmTransportIdentifier } from "../../transport";
import { assertImport } from "../../transport/ImportLogs";
import { stopWarning } from "../stopWarning";
import { lacksTrmBackendApis, revertPreparedTransport, withScopedPrefix } from "../commons/utils";
import { TRKORR } from "../../client";
import { deleteImportedEntries } from "./importBatch";

/**
 * Workflow step that prepares and test-imports ABAP package definitions.
 *
 * 1- read if root already exists in system
 *
 * 2- generate dummy transport (if registry is not local)
 *
 * 3- upload transport binaries
 *
 * 4- test import transport
 *
*/
export const prepareDevc: Step<InstallWorkflowContext> = {
    name: 'prepare-devc',
    filter: async (context: InstallWorkflowContext): Promise<boolean> => {
        if (context.rawInput.installData.installDevclass.keepOriginal) {
            return true;
        } else {
            Logger.log(`Skipping import DEVC transport (user input or devclass already generated)`, true);
            return false;
        }
    },
    run: async (context: InstallWorkflowContext): Promise<void> => {
        //1- read if root already exists in system
        //this is needed later to understand if keeping the superpackage or not
        Logger.loading(`Getting ready to import...`);
        //an upgrade reads it before its cleanup deletes the root package (generate-update-transport)
        context.runtime.rootDevclassBeforeImport ??= await SystemConnector.getDevclass(context.runtime.package.hierarchy.devclass);

        if (!context.runtime.stopWarningShown) {
            context.runtime.stopWarningShown = true;
            stopWarning('install');
        }

        await withScopedPrefix(`(${Transport.getTransportIcon()}  SAP Packages) `, async () => {
            //2- generate dummy transport (if registry is not local)
            //checking if binaries are already loaded in context instead of checking registry local
            //is equivalent, but better for possible changes in the future
            //binaries for local registry are loaded in the checkTransports step
            let trkorr: TRKORR;
            if (!context.runtime.transports.devc.binaries.binaries) {
                Logger.loading(`Generating transport...`);
                const dummy = await Transport.createToc({
                    text: context.runtime.package.data.transports.find(o => o.trkorr === context.runtime.transports.devc.binaries.trkorr)?.description || `DEVC ${context.rawInput.packageData.name}`,
                    target: SystemConnector.getDest(),
                    trmIdentifier: TrmTransportIdentifier.DEVC
                });
                context.revert.createdTransports.devc = dummy;
                await dummy.release(false, true);
                context.runtime.transports.devc.binaries.binaries = await context.rawInput.packageData.registry.transport(context.runtime.transports.devc.binaries.trkorr, dummy.trkorr);
                trkorr = dummy.trkorr;
            } else {
                trkorr = context.runtime.transports.devc.binaries.trkorr;
            }

            //3- upload transport binaries
            Logger.loading(`Uploading transport...`);
            context.runtime.transports.devc.instance = await Transport.upload(
                trkorr, {
                binary: context.runtime.transports.devc.binaries.binaries,
                trTarget: SystemConnector.getDest(),
                logRole: 'DEVC'
            });

            //4- test import transport
            if (lacksTrmBackendApis(context, 'trmServer7')) {
                Logger.log(`Skipping test import: TRM backend older than trm-server 7.0.0`, true);
            } else {
                Logger.loading(`Testing import...`);
                const testRc = await context.runtime.transports.devc.instance.import(true);
                await assertImport(context.runtime.transports.devc.instance.trkorr, testRc, `Test import of SAP packages`, context.runtime.transports.devc.instance.lastImportMessage, { ignore: context.ignoreImportErrors, test: true, transLogFolder: context.transLogFolder });
            }
        });
    },
    revert: async (context: InstallWorkflowContext): Promise<void> => {
        if (!context.revert.cleanupImported && (context.revert.namespace || context.revert.sapPackages.length > 0)) {
            await deleteImportedEntries(context);
        }
        // The dummy is deleted, or only taken out of the queue: never re-imported
        await revertPreparedTransport(context.revert.createdTransports.devc);
    }
}
