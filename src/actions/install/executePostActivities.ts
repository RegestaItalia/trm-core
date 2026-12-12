import { Step } from "@simonegaffurini/sammarksworkflow";
import { InstallWorkflowContext } from ".";
import { Logger } from "trm-commons";
import { LANDSCAPE_TRANSPORT_PLACEHOLDER, PostActivity } from "../../manifest";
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
 * A post activity with a mandatory parameter without a value is skipped and reported as failed.
 * When no landscape transport was created, a parameter with value &LANDSCAPE_TRANSPORT& is left out:
 * the activity is skipped if that parameter is mandatory, executed otherwise.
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
                const parameters = await PostActivity.getParameters(data.name);
                const isMandatory = (name: string) => parameters.some(p => !p.optional && p.name === (name || '').trim().toUpperCase());
                const trkorr = context.output.transport?.trkorr;
                const landscapeParameters = (Array.isArray(data.parameters) ? data.parameters : [])
                    .filter(param => param.value === LANDSCAPE_TRANSPORT_PLACEHOLDER)
                    .map(param => param.name);
                if (!trkorr && landscapeParameters.some(isMandatory)) {
                    Logger.warning(`Skipping post activity ${data.name}: mandatory parameter ${landscapeParameters.filter(isMandatory).join(', ')} needs the landscape transport, which wasn't created`, { important: true });
                    continue;
                }
                const activity = {
                    ...data,
                    parameters: Array.isArray(data.parameters)
                        ? data.parameters
                            .filter(param => trkorr || param.value !== LANDSCAPE_TRANSPORT_PLACEHOLDER)
                            .map(param => ({
                                ...param,
                                value: param.value === LANDSCAPE_TRANSPORT_PLACEHOLDER ? trkorr : param.value
                            }))
                        : data.parameters
                };
                const missing = PostActivity.getMissingMandatoryParameters(activity, parameters);
                if (missing.length > 0) {
                    throw new Error(`skipped, mandatory ${missing.length === 1 ? 'parameter' : 'parameters'} ${missing.join(', ')} not filled`);
                }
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
