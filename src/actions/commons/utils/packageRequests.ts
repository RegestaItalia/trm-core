import { Logger } from "trm-commons";
import { DEVCLASS } from "../../../client";
import { SystemConnector } from "../../../systemConnector";
import { Transport } from "../../../transport";
import { isStagingPackageUnavailable } from "./packageApiFallback";

/**
 * Deletes the temporary workbench requests trm-server left behind saving `devclass`.
 *
 * Where a package can't be saved without recording it (SAP_BASIS 700/702), trm-server (since 8.2.0) records it
 * in a request named `TRM package <devclass>`, deleted right after. A runtime error in between (e.g.
 * DYNPRO_SEND_IN_BACKGROUND) ends the ABAP session before the deletion.
 *
 * Only modifiable requests of the logon user are deleted, and only when they hold nothing but the package.
 * Best effort: what can't be deleted is a warning.
 */
async function deleteLeftoverPackageRequests(devclass: DEVCLASS): Promise<void> {
    const name = devclass.trim().toUpperCase();
    const text = `TRM package ${name}`;
    try {
        const named = await SystemConnector.readTable('E07T', [{ fieldName: 'TRKORR' }], `AS4TEXT EQ '${text}'`);
        // the tasks have the text of their request
        for (const trkorr of new Set<string>(named.map(o => o.trkorr).filter(Boolean))) {
            const requests = await SystemConnector.readTable('E070', [{ fieldName: 'TRKORR' }],
                `TRKORR EQ '${trkorr}' AND TRFUNCTION EQ 'K' AND TRSTATUS EQ 'D' AND STRKORR EQ '' AND AS4USER EQ '${SystemConnector.getLogonUser()}'`);
            if (requests.length !== 1) {
                continue;
            }
            try {
                const tasks = await SystemConnector.readTable('E070', [{ fieldName: 'TRKORR' }], `STRKORR EQ '${trkorr}'`);
                for (const holder of [trkorr, ...tasks.map(o => o.trkorr)]) {
                    const entries = await SystemConnector.readTable('E071',
                        [{ fieldName: 'PGMID' }, { fieldName: 'OBJECT' }, { fieldName: 'OBJ_NAME' }], `TRKORR EQ '${holder}'`);
                    if (entries.some(o => o.pgmid !== 'R3TR' || o.object !== 'DEVC' || o.objName.trim() !== name)) {
                        throw new Error('it contains other objects');
                    }
                }
                await new Transport(trkorr).delete();
                Logger.log(`Deleted temporary request ${trkorr} (${text}), left behind by the failed package save`, true);
            } catch (error) {
                Logger.warning(`Temporary request ${trkorr} (${text}) couldn't be deleted (${error instanceof Error ? error.message : String(error)}): delete it in SE10.`, { important: true });
            }
        }
    } catch (error) {
        Logger.warning(`Couldn't check for temporary requests left behind saving SAP package ${name} (${error instanceof Error ? error.message : String(error)}): look for "${text}" in SE10.`);
    }
}

/**
 * Runs `save`, a package API call that saves SAP package `devclass`. When the package API can't run on this
 * release, the temporary request the call may have left behind is deleted. The error is always rethrown.
 */
export async function withPackageRequestCleanup<T>(devclass: DEVCLASS, save: () => Promise<T>): Promise<T> {
    try {
        return await save();
    } catch (error) {
        // local packages are never recorded
        if (isStagingPackageUnavailable(error) && !devclass.trim().startsWith('$')) {
            await deleteLeftoverPackageRequests(devclass);
        }
        throw error;
    }
}
