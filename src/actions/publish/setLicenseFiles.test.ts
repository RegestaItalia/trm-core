import { Inquirer, Logger } from 'trm-commons';
import { RegistryType } from '../../registry';
import { LICENSE_FILE_MAX_BYTES } from '../../trmPackage';
import { setLicenseFiles } from './setLicenseFiles';

describe('publish setLicenseFiles', () => {
    let prompt: jest.SpyInstance;
    let downloadArtifact: jest.Mock;
    /** Reads the target file of a local export: it isn't a previous release. */
    let downloadTarget: jest.Mock;

    function context(options: { license?: string, previous?: any, publishData?: any, prompts?: boolean, local?: boolean } = {}) {
        const registry = { getRegistryType: () => RegistryType.PUBLIC, downloadArtifact };
        return {
            rawInput: {
                contextData: { noInquirer: !options.prompts },
                publishData: { keepLatestReleaseManifestValues: true, ...options.publishData },
                packageData: { name: 'pkg', registry: options.local ? { getRegistryType: () => RegistryType.LOCAL, downloadArtifact: downloadTarget } : registry }
            },
            runtime: {
                manifest: { name: 'pkg', version: '1.1.0', license: options.license },
                previous: { data: options.previous ? { manifest: { name: 'pkg', version: '1.0.0', ...options.previous } } : undefined, registry: options.previous ? registry : undefined }
            }
        } as any;
    }

    /** Answers the question of each file, in order: undefined doesn't edit it. */
    function answer(...texts: (string | undefined)[]) {
        for (const text of texts) {
            prompt.mockResolvedValueOnce(text === undefined ? { edit: false } : { edit: true, text });
        }
    }

    beforeEach(() => {
        jest.restoreAllMocks();
        ['log', 'loading', 'info', 'warning', 'error'].forEach(m => jest.spyOn(Logger, m as any).mockImplementation(() => undefined as never));
        jest.spyOn(Inquirer, 'isUi').mockReturnValue(false);
        prompt = jest.spyOn(Inquirer, 'prompt').mockRejectedValue(new Error('unexpected prompt'));
        downloadTarget = jest.fn().mockRejectedValue(new Error('ENOENT'));
        downloadArtifact = jest.fn(async () => ({ getLicense: () => 'previous license', getNotice: () => null }));
    });

    test('nothing is asked or read without a license', async () => {
        const ctx = context({ prompts: true, previous: {} });
        await setLicenseFiles.run(ctx);
        expect(prompt).not.toHaveBeenCalled();
        expect(downloadArtifact).not.toHaveBeenCalled();
        expect(ctx.rawInput.publishData.licenseText).toBeUndefined();
    });

    test('asks for both files when the package has a license', async () => {
        answer('MIT License', undefined);
        const ctx = context({ prompts: true, license: 'MIT' });
        await setLicenseFiles.run(ctx);
        expect(prompt).toHaveBeenCalledTimes(2);
        expect(prompt.mock.calls[0][0][1]).toMatchObject({ type: 'editor', default: '' });
        expect(ctx.rawInput.publishData).toMatchObject({ licenseText: 'MIT License' });
        expect(ctx.rawInput.publishData.noticeText).toBeUndefined();
    });

    test('files set by the caller are kept, not asked and not read from the previous release', async () => {
        const ctx = context({ prompts: true, license: 'MIT', previous: { license: 'MIT' }, publishData: { licenseText: 'mine', noticeText: '' } });
        await setLicenseFiles.run(ctx);
        expect(prompt).not.toHaveBeenCalled();
        expect(downloadArtifact).not.toHaveBeenCalled();
        expect(ctx.rawInput.publishData).toMatchObject({ licenseText: 'mine', noticeText: '' });
    });

    test('a file set by the caller is accepted without a license identifier', async () => {
        const ctx = context({ publishData: { licenseText: 'custom license' } });
        await setLicenseFiles.run(ctx);
        expect(ctx.rawInput.publishData.licenseText).toBe('custom license');
    });

    test('without prompts, the files of the previous release are carried over', async () => {
        const ctx = context({ license: 'MIT', previous: { license: 'MIT' } });
        await setLicenseFiles.run(ctx);
        expect(downloadArtifact).toHaveBeenCalledTimes(1);
        expect(downloadArtifact).toHaveBeenCalledWith('pkg', '1.0.0');
        expect(ctx.rawInput.publishData.licenseText).toBe('previous license');
        expect(ctx.rawInput.publishData.noticeText).toBeUndefined();
    });

    test('carried over text prefills the editor: not editing keeps it, clearing it drops it', async () => {
        answer(undefined, undefined);
        let ctx = context({ prompts: true, license: 'MIT', previous: { license: 'MIT' } });
        await setLicenseFiles.run(ctx);
        expect(prompt.mock.calls[0][0][1].default).toBe('previous license');
        expect(ctx.rawInput.publishData.licenseText).toBe('previous license');

        answer('', undefined);
        ctx = context({ prompts: true, license: 'MIT', previous: { license: 'MIT' } });
        await setLicenseFiles.run(ctx);
        expect(ctx.rawInput.publishData.licenseText).toBe('');
    });

    test('asks to change a file of the previous release, to add a missing one', async () => {
        answer(undefined, undefined);
        await setLicenseFiles.run(context({ prompts: true, license: 'MIT', previous: { license: 'MIT' } }));
        expect(prompt.mock.calls[0][0][0].message).toBe('Do you want to change the LICENSE file of the previous release?');
        expect(prompt.mock.calls[1][0][0].message).toContain('Do you want to add a NOTICE file');
    });

    test('UI clients get the text in the editor widget', async () => {
        jest.spyOn(Inquirer, 'isUi').mockReturnValue(true);
        answer(undefined, undefined);
        await setLicenseFiles.run(context({ prompts: true, license: 'MIT', previous: { license: 'MIT' } }));
        expect(prompt.mock.calls[0][0][1].ui).toEqual({ kind: 'markdown', value: 'previous license' });
    });

    test.each([
        ['the license changed', { license: 'Apache-2.0', previous: { license: 'MIT' } }],
        ['previous values are not kept', { license: 'MIT', previous: { license: 'MIT' }, publishData: { keepLatestReleaseManifestValues: false } }],
        ['there is no previous release (first or local publish)', { license: 'MIT' }]
    ])('nothing is carried over when %s', async (_, options) => {
        const ctx = context(options);
        await setLicenseFiles.run(ctx);
        expect(downloadArtifact).not.toHaveBeenCalled();
        expect(ctx.rawInput.publishData.licenseText).toBeUndefined();
    });

    test('an unreadable previous release stops the publish', async () => {
        downloadArtifact.mockRejectedValue(new Error('timeout'));
        await expect(setLicenseFiles.run(context({ license: 'MIT', previous: { license: 'MIT' } })))
            .rejects.toThrow('Couldn\'t read the license files of release 1.0.0: timeout');
    });

    test('a local export reads the files from the registry of the installed release, not from the target file', async () => {
        const ctx = context({ local: true, license: 'MIT', previous: { license: 'MIT' } });
        await setLicenseFiles.run(ctx);
        expect(downloadTarget).not.toHaveBeenCalled();
        expect(downloadArtifact).toHaveBeenCalledWith('pkg', '1.0.0');
        expect(ctx.rawInput.publishData.licenseText).toBe('previous license');
    });

    test('a local export goes on with a warning when the registry cannot be read', async () => {
        downloadArtifact.mockRejectedValue(new Error('offline'));
        const ctx = context({ local: true, license: 'MIT', previous: { license: 'MIT' } });
        await setLicenseFiles.run(ctx);
        expect(Logger.warning).toHaveBeenCalledWith(expect.stringContaining('release 1.0.0: offline'), { important: true });
        expect(ctx.rawInput.publishData.licenseText).toBeUndefined();
    });

    test.each([
        ['larger than the registry limit', 'é'.repeat(LICENSE_FILE_MAX_BYTES / 2 + 1), 'LICENSE file is too large (maximum size: 1 MB)'],
        ['binary', 'a\0b', 'LICENSE file must be plain text']
    ])('a %s file is rejected', async (_, licenseText, message) => {
        await expect(setLicenseFiles.run(context({ publishData: { licenseText } }))).rejects.toThrow(message);
    });
});
