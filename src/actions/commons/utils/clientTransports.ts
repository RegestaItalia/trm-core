import { Inquirer, Logger } from "trm-commons";
import { MANDT } from "../../../client";
import { SystemConnector } from "../../../systemConnector";
import { lacksTrmBackendApis, TrmBackendApis } from "./trmBackend";

/** T000-CCCORACTIV of a client where changes aren't recorded and no transports are allowed (SCC4). */
export const CLIENT_WITHOUT_TRANSPORTS = '3';

/**
 * The client the backend works in when it doesn't allow transports, otherwise undefined.
 * Customizing is client-specific: there it can't be copied into any transport (TR 080 "You cannot
 * transport client-specific objects"), so it can be neither carried by the landscape transport, nor
 * backed up and deleted. A trm-server/trm-rest upgrade from a backend without the API isn't checked.
 */
export async function getClientWithoutTransports(context: { missingBackendApis?: TrmBackendApis[] }): Promise<MANDT | undefined> {
    if (lacksTrmBackendApis(context, 'trmRest72')) {
        Logger.log(`Not checking whether the client allows transports: TRM backend without the client API`, true);
        return undefined;
    }
    const client = await SystemConnector.getClient();
    Logger.log(`Client ${client.mandt} change and transport setting (CCCORACTIV): "${client.cccoractiv}"`, true);
    return client.cccoractiv === CLIENT_WITHOUT_TRANSPORTS ? client.mandt : undefined;
}

/**
 * When the client doesn't allow transports, asks whether to continue without handling the customizing
 * (`outcome` says what happens to it) and returns `true`; the user can abort instead. `false` when the
 * customizing can be transported. Without `ask` (no prompts, or customizing explicitly requested) it throws.
 */
export async function continueWithoutCustomizing(context: { missingBackendApis?: TrmBackendApis[] }, options: {
    ask: boolean,
    /** Why the customizing can't be handled, after "the client doesn't allow transports, so ". */
    consequence: string,
    /** Shown in the question, e.g. "customizing won't be imported". */
    outcome: string,
    /** Appended to the error without prompts. */
    hint: string,
    /** Error when the user doesn't continue. */
    abortMessage: string
}): Promise<boolean> {
    const client = await getClientWithoutTransports(context);
    if (!client) {
        return false;
    }
    const notAllowed = `Customizing available but not allowed on ${SystemConnector.getDest()} client ${client}`;
    const reason = `${notAllowed}: the client doesn't allow transports, so ${options.consequence}.`;
    if (!options.ask) {
        throw new Error(`${reason} ${options.hint}`);
    }
    Logger.warning(reason, { important: true });
    const { continueWithoutCust } = await Inquirer.prompt({
        name: 'continueWithoutCust',
        type: 'confirm',
        message: `${notAllowed}, do you want to continue anyway? (${options.outcome})`,
        default: false
    });
    if (!continueWithoutCust) {
        throw new Error(options.abortMessage);
    }
    return true;
}
