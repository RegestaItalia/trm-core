import { Transport } from "../transport"
import { TrmManifestBase } from "./TrmManifestBase"
import { TrmManifestNamespace } from "./TrmManifestNamespace"

export interface TrmManifest extends TrmManifestBase {
    name: string,
    version: string,
    private?: boolean,
    registry?: string, //runtime: origin registry instance
    distFolder?: string, //written at runtime, kept in json
    namespace?: TrmManifestNamespace,
    /**
     * Folder logic of the abapGit repository the release was published from: `true` when it's `PREFIX` (every
     * subpackage is named after its parent), `false` when it's another one, missing when unknown.
     * Set at publish, never by the caller. Technical, like `distFolder`: kept in the json, not in the abap xml.
     */
    prefix?: boolean,
    /**
     * Whether install proposes temporary (`$`) SAP packages instead of the original ones. The publisher sets it by
     * editing the manifest. Technical, like `distFolder`: kept in the json, not in the abap xml.
     */
    preferTemporary?: boolean
}