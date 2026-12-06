import { Step } from "@simonegaffurini/sammarksworkflow";
import { InstallWorkflowContext } from ".";
import { Logger } from "trm-commons";
import { PostActivity } from "../../manifest";
import { ClientError } from "../../client";
import { SystemConnector } from "../../systemConnector";

/**
 * Why a post activity failed. An SAP error without a T100 message (connection closed, ABAP runtime
 * error) is usually a dump: point to ST22.
 */
function postActivityFailure(e: any): string {
    const message = e?.message || `${e}`;
    if (e instanceof ClientError && !e.sapMessage?.class) {
        return `${message} (check ST22 on ${SystemConnector.getDest()} for dumps)`;
    }
    return message;
}

/**
 * Workflow step that executes post-install activities declared by the package manifest.
 * 
 * 1- execute post activities
 * 
 * A failed post activity doesn't fail the install: the package is already imported, so the failure is
 * reported, the next activities still run, and the summary lists the failed ones to complete by hand.
 * 
*/
export const executePostActivities: Step<InstallWorkflowContext> = {
    name: 'execute-post-activities',
    filter: async (context: InstallWorkflowContext): Promise<boolean> => {
        if (context.rawInput.installData.skipPostActivities) {
            Logger.log(`Skipping post activities (user input)`, true);
            return false;
        }
        if (context.runtime.package.data.manifest.postActivities && context.runtime.package.data.manifest.postActivities.length > 0) {
            return true;
        }
        Logger.log(`Skipping post activities (none defined)`, true);
        return false;
    },
    run: async (context: InstallWorkflowContext): Promise<void> => {
        //1- execute post activities
        let counter = 0;
        for (const data of context.runtime.package.data.manifest.postActivities) {
            counter++;
            Logger.setPrefix(`(${counter}/${context.runtime.package.data.manifest.postActivities.length}) `);
            try{
                const activity = {
                    ...data,
                    parameters: Array.isArray(data.parameters)
                        ? data.parameters.map(param => ({
                            ...param,
                            value: param.value === '&LANDSCAPE_TRANSPORT&'
                                ? context.output.transport?.trkorr
                                : param.value
                        }))
                        : data.parameters
                };
                const postActivity = new PostActivity(activity);
                await postActivity.execute();
            } catch (e) {
                const failure = `Post activity ${data.name} failed: ${postActivityFailure(e)}`;
                Logger.error(failure, { important: true });
                context.runtime.failedPostActivities ||= [];
                context.runtime.failedPostActivities.push(failure);
            } finally {
                Logger.removePrefix();
            }
        }
    }
}
