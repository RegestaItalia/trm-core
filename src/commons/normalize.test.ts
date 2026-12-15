import { normalize } from './normalize';

describe('normalize', () => {
    test('renames the keys at any depth', () => {
        expect(normalize({ data: { package_name: 'pkg', rows: [{ obj_name: 'X' }] } }, 'upper'))
            .toEqual({ DATA: { PACKAGE_NAME: 'pkg', ROWS: [{ OBJ_NAME: 'X' }] } });
        expect(normalize({ PACKAGE_NAME: 'pkg' })).toEqual({ packageName: 'pkg' });
    });

    test('does not change the objects and arrays it is given', () => {
        const inner = { package_name: 'pkg' };
        const list = [{ obj_name: 'X' }];
        const arg = { data: inner, list };

        normalize(arg, 'upper');
        normalize(list, 'upper');

        expect(arg).toEqual({ data: { package_name: 'pkg' }, list: [{ obj_name: 'X' }] });
        expect(arg.data).toBe(inner);
        expect(arg.list).toBe(list);
    });

    test('keeps Buffers as they are', () => {
        const manifest = Buffer.from('<m/>');
        const result = normalize({ data: { manifest } }, 'upper');
        expect(result.DATA.MANIFEST).toBe(manifest);
    });

    test('an empty argument is an empty object', () => {
        expect(normalize(undefined)).toEqual({});
    });
});
