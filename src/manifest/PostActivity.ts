import { SystemConnector } from "../systemConnector";
import { TrmManifestPostActivity } from "./TrmManifestPostActivity";
import * as xml from "xml-js";
import { Logger } from "trm-commons";
import { SEOCLASSTX, SYMSG } from "../client";

/** Placeholder replaced at install with the landscape transport number. */
export const LANDSCAPE_TRANSPORT_PLACEHOLDER = '&LANDSCAPE_TRANSPORT&';

/** An importing parameter of the post activity method EXECUTE. */
export type PostActivityParameter = {
    name: string,
    /** declared OPTIONAL or with a DEFAULT value */
    optional: boolean
};

export class PostActivity {

    private _xml: string;
    private _descriptions: SEOCLASSTX[];

    constructor(public data: TrmManifestPostActivity) {
        this._xml = this.getAbapXml(this.data);
        if (!this._xml) {
            throw new Error(`Can't parse post activity.`);
        }
    }

    public async execute(silent?: boolean) {
        const data = Buffer.from(this._xml, 'utf8');
        Logger.loading(`Post activity: ${this.data.name}`, silent);
        if(!(await PostActivity.exists(this.data.name))){
            throw new Error(`Class "${this.data.name}" doesn't exist.`);
        }
        const description = await this.getDescription();
        if(description){
            Logger.loading(`Post activity: ${description}`, silent);
        }
        const pre = await SystemConnector.executePostActivity(data, true);
        if(pre.messages){
            await this.printMessages(pre.messages, silent);
        }
        if(pre.execute){
            const paExecute = await SystemConnector.executePostActivity(data, false);
            if (paExecute.messages && paExecute.messages.length > 0) {
                await this.printMessages(paExecute.messages, silent);
            } else {
                Logger.success(`Executed post activity: ${description}`, silent);
            }
        }else{
            Logger.info(`Pre check for post activity ${description} skipped execution`, true);
        }
    }

    public async getDescription(): Promise<string> {
        if (this._descriptions === undefined) {
            this._descriptions = await SystemConnector.readClassDescriptions(this.data.name);
        }
        if (!this._descriptions || this._descriptions.length === 0) {
            return this.data.name || `Unknown`;
        } else {
            if (this._descriptions.find(o => o.langu === SystemConnector.getLogonLanguage(true))) {
                return this._descriptions.find(o => o.langu === SystemConnector.getLogonLanguage(true)).descript;
            } else {
                return this._descriptions[0].descript;
            }
        }
    }

    private async printMessages(messages: SYMSG[], silent?: boolean): Promise<void> {
        for (const message of messages) {
            const parsedMessage = await SystemConnector.getMessage({
                class: message.msgid,
                no: message.msgno,
                v1: message.msgv1,
                v2: message.msgv2,
                v3: message.msgv3,
                v4: message.msgv4,
            });
            Logger.msgty(message.msgty, parsedMessage, { debug: silent, important: ['A', 'E', 'W'].includes(message.msgty) });
        }
    }

    private getAbapXml(data: TrmManifestPostActivity): string {
        var oAbapXml = {
            "_declaration": {
                "_attributes": {
                    "version": "1.0",
                    "encoding": "utf-8"
                }
            },
            "asx:abap": {
                "_attributes": {
                    "xmlns:asx": "http://www.sap.com/abapxml",
                    "version": "1.0"
                },
                "asx:values": {
                    "DATA": {
                        "NAME": {
                            "_text": data.name
                        }
                    }
                }
            }
        };
        if (Array.isArray(data.parameters)) {
            var parameters = data.parameters.map(param => {
                return {
                    "NAME": {
                        "_text": param.name
                    },
                    "VALUE": {
                        "_text": param.value || ''
                    }
                }
            });
            if (parameters.length > 0) {
                oAbapXml['asx:abap']['asx:values']['DATA']['PARAMETERS'] = {
                    "item": parameters
                }
            }
        }
        return xml.js2xml(oAbapXml, { compact: true });
    }

    /**
     * Importing parameters of the post activity method EXECUTE. A parameter is mandatory when it's
     * neither OPTIONAL nor has a DEFAULT value. Empty for a class that doesn't exist.
     * SEOSUBCODF also has the exceptions of the method, with the same values as a mandatory importing
     * parameter: only SEOSUBCO-SCOTYPE (1 = exception) tells them apart.
     */
    public static async getParameters(className: string): Promise<PostActivityParameter[]> {
        const clsname = (className || '').trim().toUpperCase().replace(/'/g, '');
        if (!clsname) {
            return [];
        }
        const parameters: { sconame: string, paroptionl?: string, parvalue?: string }[] = await SystemConnector.readTable('SEOSUBCODF',
            [{ fieldName: 'SCONAME' }, { fieldName: 'PAROPTIONL' }, { fieldName: 'PARVALUE' }],
            `CLSNAME EQ '${clsname}' AND CMPNAME EQ 'EXECUTE' AND PARDECLTYP EQ '0' AND VERSION EQ '1'`
        );
        if (!parameters || parameters.length === 0) {
            return [];
        }
        const exceptions: { sconame: string }[] = await SystemConnector.readTable('SEOSUBCO',
            [{ fieldName: 'SCONAME' }],
            `CLSNAME EQ '${clsname}' AND CMPNAME EQ 'EXECUTE' AND SCOTYPE EQ '1'`
        );
        const exceptionNames = new Set((exceptions || []).map(o => (o.sconame || '').trim().toUpperCase()));
        return parameters.map(o => ({
            name: (o.sconame || '').trim().toUpperCase(),
            optional: !!(o.paroptionl || '').trim() || !!(o.parvalue || '').trim()
        })).filter(o => !exceptionNames.has(o.name));
    }

    /**
     * Mandatory parameters of the post activity without a value.
     */
    public static getMissingMandatoryParameters(data: TrmManifestPostActivity, parameters: PostActivityParameter[]): string[] {
        const filled = new Set((Array.isArray(data.parameters) ? data.parameters : [])
            .filter(p => p?.name && `${p.value ?? ''}`.trim())
            .map(p => p.name.trim().toUpperCase()));
        return parameters.filter(p => !p.optional && !filled.has(p.name)).map(p => p.name);
    }

    public static async exists(className: string): Promise<boolean> {
        const classObject = await SystemConnector.getObject('R3TR', 'CLAS', className.trim().toUpperCase());
        return classObject ? true : false;
    }

}