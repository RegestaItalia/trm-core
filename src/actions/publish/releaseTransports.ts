import { Step } from "@simonegaffurini/sammarksworkflow";
import { PublishWorkflowContext } from ".";
import { Inquirer, Logger } from "trm-commons";
import { Transport } from "../../transport";
import { SystemConnector } from "../../systemConnector";
import { dequeueTransport } from "../commons/utils/importQueue";
import { endTransportsProgress } from "./transportsProgress";

/**
 * Workflow step that annotates and releases every generated publish transport.
 * 
 * 1- release
 * 2- remove from the import queue
 * 
 * The transports target the system itself: once released they wait in its own import queue, where
 * an import would overwrite newer development with the published copy. They are removed from it right
 * after the release; a failed removal only warns, the published content is not affected.
 * 
*/
export const releaseTransports: Step<PublishWorkflowContext> = {
    name: 'release-transport',
    run: async (context: PublishWorkflowContext): Promise<void> => {
        endTransportsProgress(context);
        //1- release
        context.runtime.aggregatedTransports = [context.runtime.transports.tadir, context.runtime.transports.devc];
        if(context.runtime.transports.lang){
            context.runtime.aggregatedTransports.push(context.runtime.transports.lang);
        }
        context.runtime.aggregatedTransports = context.runtime.aggregatedTransports.concat(context.runtime.transports.cust);
        var counter = 0;
        const originalLoggerPrefix = Logger.getPrefix();
        const originalInquirerPrefix = Inquirer.getPrefix();
        try {
            for (var transport of context.runtime.aggregatedTransports) {
                counter++;
                const prefix = `(${counter}/${context.runtime.aggregatedTransports.length}) `;
                Logger.setPrefix(prefix);
                Inquirer.setPrefix(prefix);
                await transport.addComment(`name=${context.rawInput.packageData.name}`);
                await transport.addComment(`version=${context.rawInput.packageData.version}`);
                await transport.setDocumentation(context.runtime.manifestXml);
                Logger.log(`Ready to release transport ${transport.trkorr}, ${transport.trmIdentifier}`, true);
                Logger.loading(`${Transport.getTransportIcon()}  Releasing ${transport.trkorr}...`);
                await transport.release(false, false, context.rawInput.contextData.logTemporaryFolder);
                //2- remove from the import queue
                try {
                    await dequeueTransport(transport.trkorr, 'publish');
                } catch (error) {
                    Logger.warning(`Couldn't remove transport ${transport.trkorr} from ${SystemConnector.getDest()} import queue, remove it manually in STMS: ${error instanceof Error ? error.message : String(error)}`, { important: true });
                }
            }
        } finally {
            Logger.setPrefix(originalLoggerPrefix);
            Inquirer.setPrefix(originalInquirerPrefix);
        }
    },
    revert: async (context: PublishWorkflowContext): Promise<void> => {
        // A release can fail after earlier requests were already released. Walk every
        // request independently so one status/delete failure does not hide later cleanup.
        // A released request can't be deleted: say which ones stay, so they aren't mistaken for
        // a published release. They were removed from the import queue right after their release.
        let firstError: unknown;
        const kept: string[] = [];
        for (const transport of context.runtime.aggregatedTransports || []) {
            try {
                if (await transport.canBeDeleted()) {
                    await transport.delete();
                } else {
                    kept.push(transport.trkorr);
                }
            } catch (error) {
                firstError ||= error;
            }
        }
        if (kept.length > 0) {
            Logger.warning(`Transport${kept.length === 1 ? '' : 's'} ${kept.join(', ')} ${kept.length === 1 ? 'was' : 'were'} already released and can't be deleted: ${kept.length === 1 ? 'it stays' : 'they stay'} in ${SystemConnector.getDest()}, but ${kept.length === 1 ? 'is' : 'are'} not a published release and can be ignored.`, { important: true });
        }
        if (firstError) {
            throw firstError;
        }
    }
}
