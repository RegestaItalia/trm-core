import { SystemConnector } from "../../systemConnector";

/**
 * RAP framework types that a package published on a newer release (e.g. SAP_BASIS 816) records as
 * required SAP entries, though its code doesn't name them: the RAP derived types use them for the
 * authorization and feature-control results. Older releases (e.g. SAP_BASIS 758) don't have them and
 * type those results in `IF_ABAP_BEHV` instead, so the code still activates there.
 */
const RAP_FRAMEWORK_TYPES = ['ABP_BEHV_AUTH', 'ABP_BEHV_OP_CTRL'];

/** Interface that holds the RAP types when the types above don't exist. */
export const RAP_BEHAVIOR_INTERFACE = 'IF_ABAP_BEHV';

function value(entry: any, field: string): string | undefined {
    const key = Object.keys(entry || {}).find(k => k.trim().toUpperCase() === field);
    return key === undefined ? undefined : `${entry[key] ?? ''}`.trim().toUpperCase();
}

/** Whether a required entry is one of the RAP framework types that can be missing on older releases. */
export function isRapFrameworkEntry(table: string, entry: any): boolean {
    if (table.trim().toUpperCase() !== 'TADIR') {
        return false;
    }
    const fields = Object.keys(entry || {});
    return fields.length === 3
        && value(entry, 'PGMID') === 'R3TR'
        && value(entry, 'OBJECT') === 'DRTY'
        && RAP_FRAMEWORK_TYPES.includes(value(entry, 'OBJ_NAME'));
}

/** Whether the system has the RAP behavior interface that replaces the missing types. */
export async function hasRapBehaviorInterface(): Promise<boolean> {
    try {
        return await SystemConnector.checkSapEntryExists('TADIR', {
            pgmid: 'R3TR',
            object: 'INTF',
            obj_name: RAP_BEHAVIOR_INTERFACE
        });
    } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        throw new Error(`Unable to check whether interface ${RAP_BEHAVIOR_INTERFACE} exists: ${reason}`);
    }
}
