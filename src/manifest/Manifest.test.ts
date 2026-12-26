import { Manifest } from './Manifest';
import { TrmManifest } from './TrmManifest';

function manifest(extra: Partial<TrmManifest> = {}): TrmManifest {
    return {
        name: 'test-package',
        version: '1.0.0',
        ...extra
    };
}

const engines = {
    components: {
        'sap_basis': { release: '>= 750', sp: '>=5' },
        'S4CORE': false,
        'st-pi': true,
        'SAP_UI': [{ release: '750', sp: '>=17' }, { release: '>=752' }]
    },
    products: {
        'abap  platform': { version: '>=2022 <=2023' }
    },
    notes: {
        '0003284711': true,
        '1234567': { version: '>=3' }
    },
    tables: [{
        table: 'seocompodf',
        where: [
            { field: 'clsname', value: '/UI2/CL_JSON' },
            { field: 'ATTVALUE', op: 'GE', value: "12 & 'x' <y>" }
        ]
    }],
    anyOf: [
        { components: { 'UI_700': { release: '200', sp: '>=16' } } },
        { components: { 'SAP_UI': true } }
    ]
} as any;

describe('Manifest legacy source folder', () => {
    test('normalize drops the legacy abapGit srcFolder', () => {
        const normalized = Manifest.normalize({ ...manifest(), distFolder: '/dist/', srcFolder: 'src' } as any);
        expect(normalized.distFolder).toBe('dist');
        expect((normalized as any).srcFolder).toBeUndefined();
    });
});

describe('Manifest engines', () => {
    test('normalize uppercases names, strips note leading zeros and defaults operators', () => {
        const normalized = Manifest.normalize(manifest({ engines }));
        expect(normalized.engines).toEqual({
            components: {
                SAP_BASIS: { release: '>= 750', sp: '>=5' },
                S4CORE: false,
                'ST-PI': true,
                SAP_UI: [{ release: '750', sp: '>=17' }, { release: '>=752' }]
            },
            products: {
                'ABAP PLATFORM': { version: '>=2022 <=2023' }
            },
            notes: {
                '3284711': true,
                '1234567': { version: '>=3' }
            },
            tables: [{
                table: 'SEOCOMPODF',
                where: [
                    { field: 'CLSNAME', op: 'EQ', value: '/UI2/CL_JSON' },
                    { field: 'ATTVALUE', op: 'GE', value: "12 & 'x' <y>" }
                ]
            }],
            anyOf: [
                { components: { UI_700: { release: '200', sp: '>=16' } } },
                { components: { SAP_UI: true } }
            ]
        });
    });

    test('normalize drops empty engines', () => {
        expect(Manifest.normalize(manifest({ engines: {} })).engines).toBeUndefined();
    });

    test('normalize throws on malformed known engines', () => {
        expect(() => Manifest.normalize(manifest({ engines: { components: { SAP_BASIS: { release: 'abc!' } } } }))).toThrow(/Invalid engines declaration/);
    });

    test('normalize keeps unknown engine checks (forward compatibility)', () => {
        const normalized = Manifest.normalize(manifest({ engines: { futureCheck: { x: 1 } } as any }));
        expect((normalized.engines as any).futureCheck).toEqual({ x: 1 });
    });

    test('getJSON places engines before sapEntries', () => {
        const json = new Manifest(manifest({ engines: { components: { SAP_BASIS: true } }, sapEntries: { TADIR: [{ OBJ_NAME: 'X' }] } })).getJSON();
        expect(json.indexOf('"engines"')).toBeGreaterThan(-1);
        expect(json.indexOf('"engines"')).toBeLessThan(json.indexOf('"sapEntries"'));
    });

    test('engines survive the ABAP XML round-trip', () => {
        const original = new Manifest(manifest({ engines }));
        const xml = original.getAbapXml();
        expect(xml).toContain('<ENGINES>');
        const parsed = Manifest.fromAbapXml(xml);
        expect(parsed.get().engines).toEqual(original.get().engines);
    });
});

describe('Manifest post activities', () => {
    test('post activities survive the ABAP XML round-trip', () => {
        const postActivities = [
            { name: 'ZCL_WITH_PARAMETERS', parameters: [{ name: 'FIRST', value: 'one' }, { name: 'SECOND', value: 'two' }] },
            { name: 'ZCL_WITHOUT_PARAMETERS' }
        ];
        const original = new Manifest(manifest({ postActivities }));

        const xml = original.getAbapXml();

        expect(xml).toContain('<POST_ACTIVITIES>');
        expect(Manifest.fromAbapXml(xml).get().postActivities).toEqual(postActivities);
    });

    test('parses a single post activity and a single parameter from ABAP XML', () => {
        const postActivities = [{ name: 'ZCL_ACTIVITY', parameters: [{ name: 'PARAMETER', value: 'value' }] }];
        const xml = new Manifest(manifest({ postActivities })).getAbapXml();

        expect(Manifest.fromAbapXml(xml).get().postActivities).toEqual(postActivities);
    });
});

describe('Manifest.isValidDependencyRange', () => {
    test.each([['^1.0.0', true], ['>=1.0.0 <2.0.0', true], ['*', true], ['', false], ['   ', false], ['not a range', false], [undefined, false], [1, false]])('%p -> %p', (range, expected) => {
        expect(Manifest.isValidDependencyRange(range)).toBe(expected);
    });
});

describe.each(['prefix', 'preferTemporary'] as const)('Manifest %s', property => {
    test.each([true, false, undefined])('%s is kept in the json but not in the abap xml', value => {
        const original = new Manifest(manifest({ [property]: value }));
        expect(JSON.parse(original.getJSON())[property]).toBe(value);
        const abapXml = original.getAbapXml();
        expect(abapXml).not.toMatch(/prefix|temporary/i);
        expect(Manifest.fromAbapXml(abapXml).get()).not.toHaveProperty(property);
    });

    test('a value that is not a boolean is dropped', () => {
        expect(Manifest.normalize(manifest({ [property]: 'true' as any }))).not.toHaveProperty(property);
    });
});
