jest.mock('./getSystemEngines', () => ({
    ...jest.requireActual('./getSystemEngines'),
    getSystemEngines: jest.fn(async () => undefined)
}));

import { Inquirer, Logger } from 'trm-commons';
import { PostActivity } from '../../manifest';
import { RegistryType } from '../../registry';
import { setManifestValues } from './setManifestValues';

describe('publish setManifestValues manifest review', () => {
    let warning: jest.SpyInstance;
    let review: any;

    beforeEach(() => {
        jest.restoreAllMocks();
        review = undefined;
        ['log', 'loading', 'error', 'info'].forEach(m => jest.spyOn(Logger, m as any).mockImplementation(() => undefined as never));
        warning = jest.spyOn(Logger, 'warning').mockImplementation(() => undefined as never);
        jest.spyOn(Inquirer, 'isUi').mockReturnValue(false);
    });

    function context(options: { noInquirer?: boolean, previous?: any, registryType?: RegistryType } = {}) {
        return {
            rawInput: {
                contextData: { noInquirer: !!options.noInquirer },
                publishData: { keepLatestReleaseManifestValues: !!options.previous },
                packageData: { registry: { getRegistryType: () => options.registryType || RegistryType.PRIVATE, endpoint: 'https://private.example' } }
            },
            runtime: {
                manifest: { name: 'test', version: '1.0.0', private: true, prefix: true, description: 'Test', dependencies: [], postActivities: [], sapEntries: {} },
                previous: { data: options.previous && { manifest: options.previous } },
                sapPackage: {}
            },
            output: {}
        } as any;
    }

    /** Answers only the manifest editor, with the shown manifest changed by `edit` (a string is used as is). */
    function answer(edit?: (manifest: any) => any) {
        jest.spyOn(Inquirer, 'prompt').mockImplementation(async (input: any) => {
            const question = (Array.isArray(input) ? input : [input]).find(q => q.name === 'manifest');
            if (!question) {
                return {} as any;
            }
            review = question;
            if (!edit) {
                return {} as any;
            }
            const edited = edit(JSON.parse(question.default));
            return { manifest: typeof edited === 'string' ? edited : JSON.stringify(edited) } as any;
        });
    }

    test('shows the final manifest and keeps it when it is not edited', async () => {
        answer();
        const ctx = context();
        await setManifestValues.run(ctx);
        expect(JSON.parse(review.default)).toEqual(ctx.runtime.manifest);
        expect(ctx.runtime.manifest).toMatchObject({ name: 'test', registry: 'https://private.example', prefix: true });
    });

    test('adds preferTemporary and edits other values, in the published package too', async () => {
        answer(m => ({ ...m, preferTemporary: true, description: 'Edited' }));
        const ctx = context();
        await setManifestValues.run(ctx);
        expect(ctx.runtime.manifest).toMatchObject({ preferTemporary: true, description: 'Edited' });
        expect(ctx.output.trmPackage.manifest.get()).toMatchObject({ preferTemporary: true, description: 'Edited' });
        expect(ctx.runtime.manifestXml).toContain('Edited');
        expect(warning).not.toHaveBeenCalled();
    });

    test('silently drops unknown properties and invalid values', async () => {
        answer(m => ({ ...m, preferTemporal: true, preferTemporary: 'yes', license: 'NOT-A-LICENSE' }));
        const ctx = context();
        await setManifestValues.run(ctx);
        for (const property of ['preferTemporal', 'preferTemporary', 'license']) {
            expect(ctx.runtime.manifest).not.toHaveProperty(property);
        }
        expect(warning).not.toHaveBeenCalled();
    });

    test('keeps the read-only values with a warning', async () => {
        answer(m => ({ ...m, version: '9.9.9', prefix: false }));
        const ctx = context();
        await setManifestValues.run(ctx);
        expect(ctx.runtime.manifest).toMatchObject({ version: '1.0.0', prefix: true });
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('version, prefix can\'t be edited'));
    });

    test('the editor refuses an invalid manifest', async () => {
        answer();
        await setManifestValues.run(context({ registryType: RegistryType.PUBLIC }));
        const validate = (change: any) => review.validate(JSON.stringify({ ...JSON.parse(review.default), ...change }));
        expect(await validate({})).toBe(true);
        expect(await review.validate('{')).toBe('Invalid JSON');
        expect(await review.validate('[]')).toBe('Invalid object');
        expect(await validate({ dependencies: [{ name: 'dep', version: 'abc' }] })).toContain('Invalid version range "abc"');
        expect(await validate({ engines: { wrong: {} } })).toContain('Invalid engines declaration');
        expect(await validate({ description: 'x'.repeat(51) })).toContain('Maximum length: 50');
        jest.spyOn(PostActivity, 'exists').mockResolvedValue(false);
        expect(await validate({ postActivities: [{ name: 'zcl_missing' }] })).toBe('Post activity class "ZCL_MISSING" does not exist');
        jest.spyOn(PostActivity, 'exists').mockResolvedValue(true);
        jest.spyOn(PostActivity, 'getParameters').mockResolvedValue([]);
        jest.spyOn(PostActivity, 'getMissingMandatoryParameters').mockReturnValue(['P1']);
        expect(await validate({ postActivities: [{ name: 'ZCL_PA' }] })).toContain('mandatory parameter P1 not filled');
    });

    test('without prompts there is no review, and preferTemporary is carried over from the previous release', async () => {
        const prompt = jest.spyOn(Inquirer, 'prompt');
        const ctx = context({ noInquirer: true, previous: { name: 'test', version: '0.9.0', preferTemporary: true } });
        await setManifestValues.run(ctx);
        expect(prompt).not.toHaveBeenCalled();
        expect(ctx.runtime.manifest.preferTemporary).toBe(true);
    });
});
