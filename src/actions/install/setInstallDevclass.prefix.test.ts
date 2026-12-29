jest.mock('../../systemConnector', () => ({
    SystemConnector: {
        getInstallPackages: jest.fn(),
        getDevclass: jest.fn(async () => undefined)
    }
}));
jest.mock('./checkInstallDevclass', () => ({
    validateInstallDevclass: jest.fn(async () => true)
}));

import { Inquirer, Logger } from 'trm-commons';
import { SystemConnector } from '../../systemConnector';
import { validateInstallDevclass } from './checkInstallDevclass';
import { setInstallDevclass } from './setInstallDevclass';

type Mapping = Record<string, string>;
const toRows = (mapping: Mapping) => Object.entries(mapping).map(([originalDevclass, installDevclass]) => ({ originalDevclass, installDevclass }));

describe('set-install-devclass of prefix packages', () => {
    let warning: jest.SpyInstance;
    let questions: any[];

    beforeEach(() => {
        jest.clearAllMocks();
        questions = [];
        for (const method of ['loading', 'log', 'info'] as const) {
            jest.spyOn(Logger, method).mockImplementation(() => undefined as never);
        }
        warning = jest.spyOn(Logger, 'warning').mockImplementation(() => undefined as never);
        (validateInstallDevclass as jest.Mock).mockResolvedValue(true);
        (SystemConnector.getInstallPackages as jest.Mock).mockResolvedValue([]);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    /** Answers the prompts by question name; a question without an answer takes its default. */
    function answer(answers: Record<string, any>) {
        jest.spyOn(Inquirer, 'prompt').mockImplementation(async (input: any) => {
            const asked = Array.isArray(input) ? input : [input];
            questions.push(...asked);
            return Object.fromEntries(asked.map(q => [q.name, q.name in answers ? answers[q.name] : q.default])) as any;
        });
    }

    function context(options: { prefix?: boolean, preferTemporary?: boolean, noInquirer?: boolean, replacements?: Mapping, followPrefix?: boolean, stored?: Mapping, hierarchy?: any }) {
        const stored = toRows(options.stored || {});
        (SystemConnector.getInstallPackages as jest.Mock).mockResolvedValue(stored);
        return {
            rawInput: {
                packageData: { name: 'pkg' },
                contextData: { noInquirer: !!options.noInquirer },
                installData: { installDevclass: { replacements: toRows(options.replacements || {}), followPrefix: options.followPrefix } }
            },
            runtime: {
                update: options.stored ? { getDevclass: () => options.stored.ZFOO } : undefined,
                previousInstallPackages: stored,
                package: {
                    data: { manifest: { prefix: 'prefix' in options ? options.prefix : true, preferTemporary: options.preferTemporary } },
                    hierarchy: options.hierarchy || { devclass: 'ZFOO', sub: [{ devclass: 'ZFOO_A', sub: [{ devclass: 'ZFOO_A_B', sub: [] }] }] }
                }
            }
        } as any;
    }

    async function run(ctx: any): Promise<Mapping> {
        await setInstallDevclass.run(ctx);
        return Object.fromEntries(ctx.rawInput.installData.installDevclass.replacements.map((o: any) => [o.originalDevclass, o.installDevclass]));
    }

    const names = () => questions.map(q => q.name);

    test('asks only the root package and derives the others', async () => {
        answer({ ZFOO: ' /acme/bar ' });
        const ctx = context({});
        expect(await run(ctx)).toEqual({ ZFOO: '/ACME/BAR', ZFOO_A: '/ACME/BAR_A', ZFOO_A_B: '/ACME/BAR_A_B' });
        expect(names()).toEqual(['followPrefix', 'ZFOO']);
        expect(questions[0].default).toBe(true);
        expect(ctx.rawInput.installData.installDevclass.keepOriginal).toBe(false);
    });

    test('confirming the original root keeps the original packages', async () => {
        answer({});
        const ctx = context({});
        expect(await run(ctx)).toEqual({ ZFOO: 'ZFOO', ZFOO_A: 'ZFOO_A', ZFOO_A_B: 'ZFOO_A_B' });
        expect(ctx.rawInput.installData.installDevclass.keepOriginal).toBe(true);
    });

    test('answering no asks every package', async () => {
        answer({ followPrefix: false });
        await run(context({}));
        expect(names()).toEqual(['followPrefix', 'ZFOO', 'ZFOO_A', 'ZFOO_A_B']);
    });

    test('the root prompt validates the derived names too', async () => {
        answer({});
        await run(context({}));
        const { validate } = questions.find(q => q.name === 'ZFOO');
        expect(await validate('ZBAR')).toBe(true);
        expect((validateInstallDevclass as jest.Mock).mock.calls.map(o => o[1])).toEqual(['ZBAR', 'ZBAR_A', 'ZBAR_A_B']);
        //27 characters: only the names with a suffix longer than 3 are too long
        expect(await validate('Z'.repeat(27))).toMatch(/^Subpackage Z+_A_B: .*30 characters/);
        (validateInstallDevclass as jest.Mock).mockImplementation(async (_c, devclass) => devclass === 'ZBAR_A' ? 'taken' : true);
        expect(await validate('ZBAR')).toBe('taken');
    });

    test.each([false, undefined])('manifest prefix %s asks every package', async prefix => {
        answer({});
        await run(context({ prefix }));
        expect(names()).toEqual(['ZFOO', 'ZFOO_A', 'ZFOO_A_B']);
        expect(warning).not.toHaveBeenCalled();
    });

    test('warns and continues normally when the hierarchy does not follow the prefix', async () => {
        answer({});
        await run(context({ hierarchy: { devclass: 'ZFOO', sub: [{ devclass: 'ZOTHER', sub: [] }] } }));
        expect(names()).toEqual(['ZFOO', 'ZOTHER']);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('"ZOTHER" is not prefixed by its parent "ZFOO"'));
    });

    test('a single package is not asked about the prefix', async () => {
        answer({});
        await run(context({ hierarchy: { devclass: 'ZFOO', sub: [] } }));
        expect(names()).toEqual(['ZFOO']);
    });

    test('defaults to no when replacements are provided', async () => {
        answer({});
        await run(context({ replacements: { ZFOO: 'ZBAR' } }));
        expect(questions[0]).toMatchObject({ name: 'followPrefix', default: false });
        expect(names()).toEqual(['followPrefix', 'ZFOO', 'ZFOO_A', 'ZFOO_A_B']);
    });

    describe('preferTemporary', () => {
        test('proposes the temporary root of a prefix package', async () => {
            answer({});
            expect(await run(context({ preferTemporary: true }))).toEqual({ ZFOO: '$FOO', ZFOO_A: '$FOO_A', ZFOO_A_B: '$FOO_A_B' });
            expect(questions.find(q => q.name === 'ZFOO').default).toBe('$FOO');
        });

        test('proposes a temporary name for each package, whatever its namespace', async () => {
            answer({});
            const hierarchy = { devclass: '/ACME/FOO', sub: [{ devclass: 'ZBAR', sub: [] }] };
            expect(await run(context({ prefix: false, preferTemporary: true, hierarchy }))).toEqual({ '/ACME/FOO': '$FOO', ZBAR: '$BAR' });
        });

        test('the proposal can be refused', async () => {
            answer({ ZFOO: 'ZFOO' });
            expect(await run(context({ preferTemporary: true }))).toEqual({ ZFOO: 'ZFOO', ZFOO_A: 'ZFOO_A', ZFOO_A_B: 'ZFOO_A_B' });
        });

        test.each([
            ['names that collide', { devclass: 'ZFOO', sub: [{ devclass: 'YFOO', sub: [] }] }],
            ['$TMP', { devclass: 'ZTMP', sub: [] }]
        ])('proposes the original names instead of %s', async (_name, hierarchy) => {
            answer({});
            const ctx = context({ preferTemporary: true, hierarchy });
            await run(ctx);
            expect(ctx.rawInput.installData.installDevclass.keepOriginal).toBe(true);
        });

        test('is the default without prompts', async () => {
            expect(await run(context({ noInquirer: true, preferTemporary: true }))).toEqual({ ZFOO: '$FOO', ZFOO_A: '$FOO_A', ZFOO_A_B: '$FOO_A_B' });
        });

        test('false keeps the original names', async () => {
            expect(await run(context({ noInquirer: true, preferTemporary: false }))).toEqual({ ZFOO: 'ZFOO', ZFOO_A: 'ZFOO_A', ZFOO_A_B: 'ZFOO_A_B' });
        });

        test('does not mix with an explicit transportable package', async () => {
            expect(await run(context({ noInquirer: true, preferTemporary: true, replacements: { ZFOO: 'ZBAR' } })))
                .toEqual({ ZFOO: 'ZBAR', ZFOO_A: 'ZFOO_A', ZFOO_A_B: 'ZFOO_A_B' });
        });

        test.each([
            [{ ZFOO: 'ZBAR', ZFOO_A: 'ZBAR_A' }, { ZFOO: 'ZBAR', ZFOO_A: 'ZBAR_A', ZFOO_A_B: 'ZBAR_A_B' }],
            [{ ZFOO: 'ZFOO', ZFOO_A: 'ZFOO_A' }, { ZFOO: 'ZFOO', ZFOO_A: 'ZFOO_A', ZFOO_A_B: 'ZFOO_A_B' }]
        ])('an update does not move the installed packages %j', async (stored, expected) => {
            expect(await run(context({ noInquirer: true, preferTemporary: true, stored }))).toEqual(expected);
        });
    });

    describe('without prompts', () => {
        beforeEach(() => {
            jest.spyOn(Inquirer, 'prompt').mockRejectedValue(new Error('unexpected prompt'));
        });

        test('keeps the original names by default', async () => {
            expect(await run(context({ noInquirer: true }))).toEqual({ ZFOO: 'ZFOO', ZFOO_A: 'ZFOO_A', ZFOO_A_B: 'ZFOO_A_B' });
        });

        test('replacements are not extended to the other packages by default', async () => {
            expect(await run(context({ noInquirer: true, replacements: { ZFOO: 'ZBAR' } }))).toEqual({ ZFOO: 'ZBAR', ZFOO_A: 'ZFOO_A', ZFOO_A_B: 'ZFOO_A_B' });
        });

        test('followPrefix derives the packages from the root replacement', async () => {
            expect(await run(context({ noInquirer: true, followPrefix: true, replacements: { ZFOO: 'ZBAR', ZFOO_A: 'ZMINE' } })))
                .toEqual({ ZFOO: 'ZBAR', ZFOO_A: 'ZBAR_A', ZFOO_A_B: 'ZBAR_A_B' });
            expect(warning).toHaveBeenCalledWith(expect.stringContaining('instead of "ZMINE"'));
        });

        test('followPrefix on a package without prefix warns and continues normally', async () => {
            expect(await run(context({ noInquirer: true, prefix: undefined, followPrefix: true, replacements: { ZFOO: 'ZBAR' } })))
                .toEqual({ ZFOO: 'ZBAR', ZFOO_A: 'ZFOO_A', ZFOO_A_B: 'ZFOO_A_B' });
            expect(warning).toHaveBeenCalledWith(expect.stringContaining('is not a prefix package'));
        });

        test('too long derived names are refused', async () => {
            await expect(run(context({ noInquirer: true, followPrefix: true, replacements: { ZFOO: 'Z'.repeat(28) } }))).rejects.toThrow('30 characters');
        });

        test('an update adds new packages under the installed prefix', async () => {
            expect(await run(context({ noInquirer: true, stored: { ZFOO: 'ZBAR', ZFOO_A: 'ZBAR_A' } })))
                .toEqual({ ZFOO: 'ZBAR', ZFOO_A: 'ZBAR_A', ZFOO_A_B: 'ZBAR_A_B' });
        });

        test('an update does not move packages installed with other names', async () => {
            expect(await run(context({ noInquirer: true, stored: { ZFOO: 'ZBAR', ZFOO_A: 'ZMINE' } })))
                .toEqual({ ZFOO: 'ZBAR', ZFOO_A: 'ZMINE', ZFOO_A_B: 'ZFOO_A_B' });
            expect(warning).not.toHaveBeenCalled();
        });
    });
});
