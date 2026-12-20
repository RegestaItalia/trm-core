import * as AdmZip from 'adm-zip';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TrmArtifact, TRANSPORT_INDEX_FILE } from '../trmPackage';
import { TrmTransportIdentifier } from '../transport';
import { FileSystem } from './FileSystem';
import { RegistryPackageNotFoundError } from './RegistryPackageNotFoundError';

const entries = (name: string) => ({
    e071: [{ pgmid: 'R3TR', object: name === 'DEVC' ? 'DEVC' : 'PROG', objName: `Z${name}` }],
    tdevc: name === 'DEVC' ? [{ devclass: 'ZDEVC', parentcl: '', tpclass: '', dlvunit: '' }] : [],
    tdevct: name === 'DEVC' ? [{ devclass: 'ZDEVC', spras: 'E', ctext: 'Package' }] : [],
    tadir: [{ pgmid: 'R3TR', object: 'PROG', objName: `Z${name}`, devclass: 'ZDEVC' }]
});

function transport(type: TrmTransportIdentifier, index: number) {
    const trkorr = `DEVK90000${index}`;
    return {
        trkorr,
        trmIdentifier: type,
        download: jest.fn(async () => ({
            binaries: { header: Buffer.from(`header-${type}`), data: Buffer.from(`data-${type}`) },
            filenames: { header: `K90000${index}.DEV`, data: `R90000${index}.DEV` }
        })),
        getEntries: jest.fn(async () => entries(type)),
        getDescription: jest.fn(async () => `${type} description`)
    } as any;
}

function manifest() {
    const value: any = { name: 'offline', version: '1.0.0', distFolder: undefined, sapEntries: {} };
    return {
        setDistFolder: (folder: string) => { value.distFolder = folder; },
        get: () => value,
        getJSON: () => JSON.stringify(value)
    } as any;
}

describe('FileSystem embedded transports', () => {
    let directory: string;
    let file: string;
    let binary: Buffer;

    beforeEach(async () => {
        directory = mkdtempSync(join(tmpdir(), 'trm-fs-'));
        file = join(directory, 'package.trm');
        const transports = Object.values(TrmTransportIdentifier).map((type, index) => transport(type, index + 1));
        binary = (await TrmArtifact.create({ transports, manifest: manifest() })).binary;
        writeFileSync(file, binary);
    });

    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    test('reads indexed metadata, every transport type, and the artifact checksum', async () => {
        const registry = new FileSystem(file);
        const pkg = await registry.getPackage('offline', '1.0.0');

        expect(pkg.transports.map(item => item.type)).toEqual(Object.values(TrmTransportIdentifier));
        expect(pkg.transports.map(item => item.description)).toEqual(Object.values(TrmTransportIdentifier).map(type => `${type} description`));
        expect(pkg.checksum).toBe(createHash('sha512').update(binary).digest('base64'));
        const zip = new AdmZip.default(binary);
        for (const item of pkg.transports) {
            const packed = new AdmZip.default(zip.getEntry(`dist/${item.trkorr}`).getData());
            const entriesData = packed.getEntry(`${item.trkorr}.JSON`).getData();
            expect(item.contents.checksum).toBe(createHash('sha512').update(entriesData).digest('base64'));
            expect(item.contents.checksum).not.toBe(pkg.checksum);
            await expect(registry.transportEntries('offline', '1.0.0', item.trkorr)).resolves.toMatchObject({ e071: expect.any(Array) });
        }
    });

    test('packs only the transports, the transport index and the manifest', () => {
        const names = new AdmZip.default(binary).getEntries().map(entry => entry.entryName).sort();
        const index = JSON.parse(new AdmZip.default(binary).readAsText(TRANSPORT_INDEX_FILE));
        expect(names).toEqual([
            ...index.map((item: any) => `dist/${item.trkorr}`),
            'manifest.json',
            TRANSPORT_INDEX_FILE
        ].sort());
    });

    test('discovers LANG and CUST offline from the embedded index', async () => {
        const transports = (await new FileSystem(file).getPackage('offline', '1.0.0')).transports;
        expect(transports.some(item => item.type === 'LANG')).toBe(true);
        expect(transports.some(item => item.type === 'CUST')).toBe(true);
    });

    test('reports a missing artifact file as a package not found', async () => {
        const missing = join(directory, 'new.trm');
        await expect(new FileSystem(missing).getPackage('offline', 'latest')).rejects.toBeInstanceOf(RegistryPackageNotFoundError);
    });

    test('rejects unknown transport identifiers', async () => {
        await expect(new FileSystem(file).transportEntries('offline', '1.0.0', 'UNKNOWN')).rejects.toThrow('was not found');
    });

    test.each([
        ['missing index', (zip: AdmZip) => zip.deleteFile(TRANSPORT_INDEX_FILE)],
        ['empty index', (zip: AdmZip) => zip.updateFile(TRANSPORT_INDEX_FILE, Buffer.from('{}'))],
        ['malformed index', (zip: AdmZip) => zip.updateFile(TRANSPORT_INDEX_FILE, Buffer.from('{'))],
        ['duplicate identifier', (zip: AdmZip) => {
            const index = JSON.parse(zip.readAsText(TRANSPORT_INDEX_FILE));
            index.push(index[0]);
            zip.updateFile(TRANSPORT_INDEX_FILE, Buffer.from(JSON.stringify(index)));
        }],
        ['mismatched identifier', (zip: AdmZip) => {
            const index = JSON.parse(zip.readAsText(TRANSPORT_INDEX_FILE));
            index[0].trkorr = 'DEVK999999';
            zip.updateFile(TRANSPORT_INDEX_FILE, Buffer.from(JSON.stringify(index)));
        }],
        ['missing per-transport JSON', (zip: AdmZip) => {
            const index = JSON.parse(zip.readAsText(TRANSPORT_INDEX_FILE));
            const packed = new AdmZip.default(zip.getEntry(`dist/${index[0].trkorr}`).getData());
            packed.deleteFile(`${index[0].trkorr}.JSON`);
            zip.updateFile(`dist/${index[0].trkorr}`, packed.toBuffer());
        }],
        ['placeholder entries', (zip: AdmZip) => {
            const index = JSON.parse(zip.readAsText(TRANSPORT_INDEX_FILE));
            const packed = new AdmZip.default(zip.getEntry(`dist/${index[0].trkorr}`).getData());
            packed.updateFile(`${index[0].trkorr}.JSON`, Buffer.from('{}'));
            zip.updateFile(`dist/${index[0].trkorr}`, packed.toBuffer());
        }],
        ['malformed entries', (zip: AdmZip) => {
            const index = JSON.parse(zip.readAsText(TRANSPORT_INDEX_FILE));
            const packed = new AdmZip.default(zip.getEntry(`dist/${index[0].trkorr}`).getData());
            packed.updateFile(`${index[0].trkorr}.JSON`, Buffer.from('{'));
            zip.updateFile(`dist/${index[0].trkorr}`, packed.toBuffer());
        }],
        ['corrupt packed transport', (zip: AdmZip) => {
            const index = JSON.parse(zip.readAsText(TRANSPORT_INDEX_FILE));
            zip.updateFile(`dist/${index[0].trkorr}`, Buffer.from('not a zip'));
        }]
    ])('rejects %s before exposing package metadata', async (_name, mutate) => {
        const zip = new AdmZip.default(binary);
        mutate(zip);
        writeFileSync(file, zip.toBuffer());
        await expect(new FileSystem(file).getPackage('offline', '1.0.0')).rejects.toThrow(/republish|couldn't read package/i);
    });
});

describe('FileSystem navigation', () => {
    let directory: string;
    let file: string;

    async function write(extra: Record<string, unknown>, licenseFiles: { license?: string, notice?: string } = {}) {
        const value: any = { name: '@org/offline', version: '1.2.0', description: 'Offline Tools', keywords: ['abap', 'tools'], sapEntries: {}, ...extra };
        const manifest = { setDistFolder: (folder: string) => { value.distFolder = folder; }, get: () => value, getJSON: () => JSON.stringify(value) } as any;
        writeFileSync(file, (await TrmArtifact.create({ transports: [transport(TrmTransportIdentifier.TADIR, 1)], manifest, ...licenseFiles })).binary);
    }

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'trm-fs-nav-'));
        file = join(directory, 'package.trm');
    });

    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    test('search matches name or description, case-insensitively, with paging', async () => {
        await write({});
        const registry = new FileSystem(file);
        await expect(registry.search({ q: 'OFFLINE' })).resolves.toMatchObject({ total: 1, page: 1, limit: 25, results: [{ name: '@org/offline', version: '1.2.0' }] });
        await expect(registry.search({ q: 'tools', keywords: ['ABAP'], organizations: ['@org'] })).resolves.toMatchObject({ total: 1 });
        await expect(registry.search({ q: 'offline', page: 2, limit: 1 })).resolves.toMatchObject({ total: 1, page: 2, limit: 1, results: [] });
        await expect(registry.search({ q: 'missing' })).resolves.toMatchObject({ total: 0, results: [] });
        await expect(registry.search({ organizations: ['other'] })).resolves.toMatchObject({ total: 0 });
        await expect(new FileSystem(join(directory, 'none.trm')).search({ q: 'x' })).resolves.toMatchObject({ total: 0, results: [] });
    });

    test('info, readme and manifest come from the artifact manifest', async () => {
        await write({ dependencies: [{ name: 'dep', version: '^1.0.0', registry: 'public' }] });
        const registry = new FileSystem(file);
        await expect(registry.getPackageInfo('@org/offline')).resolves.toMatchObject({
            name: '@org/offline', version: '1.2.0', description: 'Offline Tools', keywords: ['abap', 'tools'], versions: ['1.2.0'],
            dist_tags: { latest: '1.2.0' }, dependencies: [{ name: 'dep', version: '^1.0.0' }], has_namespace: false
        });
        await expect(registry.getReadme('@org/offline')).resolves.toEqual({ name: '@org/offline', version: '1.2.0', readme: null });
        await expect(registry.getManifest('@org/offline')).resolves.toMatchObject({ name: '@org/offline', version: '1.2.0', manifest: { description: 'Offline Tools' } });
    });

    test('license texts come from the artifact files', async () => {
        await write({ license: 'MIT' });
        await expect(new FileSystem(file).getLicense('@org/offline')).resolves.toEqual({ name: '@org/offline', version: '1.2.0', license_text: null, notice_text: null });
        await expect(new FileSystem(file).getPackageInfo('@org/offline')).resolves.toMatchObject({ has_license_text: false, has_notice_text: false });

        const license = 'MIT License\r\n\r\nCopyright (c) 2014 José\r\n';
        await write({ license: 'MIT' }, { license, notice: ' ' });
        await expect(new FileSystem(file).getLicense('@org/offline')).resolves.toEqual({ name: '@org/offline', version: '1.2.0', license_text: license, notice_text: null });
        await expect(new FileSystem(file).getPackageInfo('@org/offline')).resolves.toMatchObject({ has_license_text: true, has_notice_text: false });
    });

    test('namespace maps the manifest namespace, or is not found', async () => {
        await write({ namespace: { ns: '/ABC/', replicense: '12345678901234567890', texts: [{ language: 'E', description: 'ABC', owner: 'Me' }] } });
        await expect(new FileSystem(file).getNamespace('@org/offline')).resolves.toEqual({
            namespace: '/ABC/', descriptions: [{ language: 'E', description: 'ABC', owner: 'Me' }]
        });
        await expect(new FileSystem(file).getPackageInfo('@org/offline')).resolves.toMatchObject({ has_namespace: true });

        await write({});
        await expect(new FileSystem(file).getNamespace('@org/offline')).rejects.toBeInstanceOf(RegistryPackageNotFoundError);
        await expect(new FileSystem(join(directory, 'none.trm')).getPackageInfo('x')).rejects.toBeInstanceOf(RegistryPackageNotFoundError);
    });
});
