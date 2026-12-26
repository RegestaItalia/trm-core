import { findPrefixViolation, replacePackagePrefix } from './packagePrefix';

const node = (devclass: string, ...sub: any[]) => ({ devclass, sub });

describe('findPrefixViolation', () => {
    test('accepts names prefixed by their parent', () => {
        expect(findPrefixViolation(node('ZFOO'))).toBeUndefined();
        expect(findPrefixViolation(node('/ATRM/SERVER', node('/ATRM/SERVER_OBJS', node('/ATRM/SERVER_OBJS_SENVI'))))).toBeUndefined();
        //abapGit doesn't require the separator
        expect(findPrefixViolation(node('ZFOO', node('ZFOOBAR')))).toBeUndefined();
    });

    test('rejects a subpackage prefixed by the root but not by its parent', () => {
        expect(findPrefixViolation(node('ZFOO', node('ZFOO_A', node('ZFOO_B'))))).toEqual({ devclass: 'ZFOO_B', parentcl: 'ZFOO_A' });
    });

    test('rejects an empty name after the prefix', () => {
        expect(findPrefixViolation(node('ZFOO', node('ZFOO_')))).toEqual({ devclass: 'ZFOO_', parentcl: 'ZFOO' });
    });
});

test('replacePackagePrefix keeps the rest of the name', () => {
    expect(replacePackagePrefix('ZFOO_A_B', 'ZFOO', '/acme/bar ')).toBe('/ACME/BAR_A_B');
    expect(replacePackagePrefix('ZFOO', 'ZFOO', '$FOO')).toBe('$FOO');
});
