// 独立运行：node --test tests/windows-workspace-io.test.mjs
// 只操作本测试在系统临时目录建立的唯一树，不读取正式工程数据或凭据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../src/infrastructure/windows-workspace-io.py', import.meta.url));
const python = process.env.PYTHON || 'python';
const windows = process.platform === 'win32';

function invoke(request) {
    const child = spawnSync(python, ['-I', '-B', script], {
        input: JSON.stringify(request), encoding: 'utf8', timeout: 15000,
        maxBuffer: 12 * 1024 * 1024, windowsHide: true,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    return JSON.parse(child.stdout);
}

function fixture(t) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-io-'));
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    // 先移除链接本身，绝不遍历/删除外部目标；所有目标仍在同一临时树。
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    return { base, root, outside };
}

function rejected(result) {
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(typeof result.error, 'string');
    assert.deepEqual(Object.keys(result).sort(), ['error', 'ok']);
}

function pythonCheck(code, args, input) {
    const child = spawnSync(python, ['-I', '-B', '-c', code, script, ...args], {
        encoding: 'utf8', timeout: 15000, windowsHide: true, input,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr + child.stdout);
    return child.stdout.trim();
}

const load = `
import importlib.util, sys, os, ctypes as C, json
spec = importlib.util.spec_from_file_location('broker', sys.argv[1])
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
root = sys.argv[2]
`;

function research(request) {
    const output = pythonCheck(load + `
request = json.loads(sys.stdin.buffer.read().decode('utf-8'))
try:
    with b.LockedPath(request) as locked:
        result = locked.execute()
except b.Denied as e:
    result = {'ok': False, 'error': e.code}
print(json.dumps(result))
`, [request.root], JSON.stringify(request));
    return JSON.parse(output);
}

test('Windows broker: JSON写入与编辑故障关闭，没有不安全开关', { skip: !windows }, t => {
    const { root } = fixture(t);
    fs.writeFileSync(path.join(root, 'one.txt'), 'original');
    for (const action of ['write', 'edit']) {
        assert.deepEqual(invoke({ root, path: 'one.txt', action,
            content: 'forbidden', old: 'original', replacement: 'forbidden' }),
        { ok: false, error: 'mutation_not_isolated' });
    }
    assert.equal(fs.readFileSync(path.join(root, 'one.txt'), 'utf8'), 'original');
});

test('Windows broker研究API: UTF-8普通创建/读取/覆盖/唯一编辑', { skip: !windows }, t => {
    const { root } = fixture(t);
    fs.mkdirSync(path.join(root, '子目录'));
    const req = { root, path: '子目录/文本.txt' };
    assert.equal(research({ ...req, action: 'write', content: '你好 world' }).ok, true);
    assert.equal(research({ ...req, action: 'read' }).content, '你好 world');
    assert.equal(research({ ...req, action: 'edit', old: 'world', replacement: '世界' }).ok, true);
    assert.equal(research({ ...req, action: 'read' }).content, '你好 世界');
    assert.equal(research({ ...req, action: 'write', content: '短' }).ok, true);
    assert.equal(fs.readFileSync(path.join(root, '子目录', '文本.txt'), 'utf8'), '短');
    rejected(research({ ...req, action: 'edit', old: '不存在', replacement: 'x' }));
    rejected(research({ ...req, action: 'edit', old: '', replacement: 'x' }));
});

test('Windows broker: 拒绝越界、设备、ADS、UNC和错误JSON字段', { skip: !windows }, t => {
    const { root, outside } = fixture(t);
    const sentinel = path.join(outside, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'outside-secret');
    const names = ['../outside/sentinel.txt', '..\\outside\\sentinel.txt', sentinel,
        '\\\\localhost\\C$\\x', '\\\\?\\C:\\x', '\\??\\C:\\x', 'x:stream',
        'NUL', 'CON.txt', 'COM1', 'LPT¹.txt', 'CONIN$', 'x.', 'x ', 'a//b', '.', 'a/../b',
        'a\u0000b', 'a\u001fb'];
    for (const name of names) {
        rejected(invoke({ root, path: name, action: 'write', content: 'forbidden' }));
    }
    rejected(invoke({ root: '\\\\server\\share', path: 'x', action: 'read' }));
    rejected(invoke({ root, path: 'x', action: 'shell', content: 'forbidden' }));
    rejected(invoke({ root, path: 'x', action: 'read', command: 'anything' }));
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside-secret');
});

test('Windows broker: 拒绝目录junction、根junction及文件/目录符号链接', { skip: !windows }, t => {
    const { base, root, outside } = fixture(t);
    fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'outside-secret');
    fs.symlinkSync(outside, path.join(root, 'junction'), 'junction');
    fs.symlinkSync(root, path.join(base, 'root-junction'), 'junction');
    for (const action of ['read', 'write', 'edit']) {
        rejected(research({ root, path: 'junction/sentinel.txt', action,
            content: 'forbidden', old: 'outside-secret', replacement: 'forbidden' }));
    }
    rejected(research({ root, path: 'junction/new.txt', action: 'write', content: 'forbidden' }));
    rejected(research({ root: path.join(base, 'root-junction'), path: 'x', action: 'write', content: 'x' }));
    assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
    try {
        fs.symlinkSync(path.join(outside, 'sentinel.txt'), path.join(root, 'file-link'), 'file');
        fs.symlinkSync(outside, path.join(root, 'dir-link'), 'dir');
    } catch (error) {
        if (error.code !== 'EPERM') throw error;
        t.diagnostic('当前Windows未授予符号链接权限；junction覆盖已实测，符号链接子项未验证');
        return;
    }
    rejected(invoke({ root, path: 'file-link', action: 'read' }));
    rejected(invoke({ root, path: 'dir-link/sentinel.txt', action: 'read' }));
});

test('Windows broker: 多硬链接不读不改，限长与无内容错误回显', { skip: !windows }, t => {
    const { root, outside } = fixture(t);
    const original = path.join(outside, 'secret.txt');
    fs.writeFileSync(original, 'private-sentinel');
    fs.linkSync(original, path.join(root, 'hard.txt'));
    for (const action of ['read', 'write', 'edit']) {
        const result = research({ root, path: 'hard.txt', action,
            content: 'changed', old: 'private-sentinel', replacement: 'changed' });
        rejected(result);
        assert.equal(JSON.stringify(result).includes('private-sentinel'), false);
    }
    assert.equal(fs.readFileSync(original, 'utf8'), 'private-sentinel');
    rejected(research({ root, path: 'large.txt', action: 'write', content: 'x'.repeat(1024 * 1024 + 1) }));
    assert.equal(fs.existsSync(path.join(root, 'large.txt')), false);
    fs.writeFileSync(path.join(root, 'large.txt'), Buffer.alloc(1024 * 1024 + 1));
    rejected(research({ root, path: 'large.txt', action: 'read' }));
    rejected(research({ root, path: 'large.txt', action: 'write', content: 'x' }));
    fs.writeFileSync(path.join(root, 'binary.txt'), Buffer.from([0xff]));
    rejected(invoke({ root, path: 'binary.txt', action: 'read' }));
});

test('Windows broker: 持有祖先句柄时重命名被真实Windows拒绝，释放后成功', { skip: !windows }, t => {
    const { root } = fixture(t);
    fs.mkdirSync(path.join(root, 'parent'));
    const output = pythonCheck(load + `
req = {'root': root, 'path': 'parent/new.txt', 'action': 'write', 'content': 'ok'}
with b.LockedPath(req) as locked:
    for p in [root, os.path.join(root, 'parent')]:
        try:
            os.rename(p, p + '-moved')
        except OSError as e:
            assert e.winerror in (5, 32), e.winerror
        else:
            raise AssertionError('ancestor rename escaped lock')
    assert locked.execute()['ok']
os.rename(os.path.join(root, 'parent'), os.path.join(root, 'parent-moved'))
print('rename-blocked-then-released')
`, [root]);
    assert.equal(output, 'rename-blocked-then-released');
});

test('Windows broker: CREATE_NEW竞态不覆盖突然出现文件', { skip: !windows }, t => {
    const { root } = fixture(t);
    pythonCheck(load + `
original = b.open_relative
def race(parent, name, directory=False, write=False, new=False):
    if new:
        with open(os.path.join(root, name), 'w', encoding='utf8') as f:
            f.write('racing-owner')
    return original(parent, name, directory, write, new)
b.open_relative = race
try:
    with b.LockedPath({'root': root, 'path': 'race.txt', 'action': 'write', 'content': 'forbidden'}) as locked:
        locked.execute()
except b.Denied as e:
    assert e.code == 'ntstatus_c0000035', e.code
else:
    raise AssertionError('FILE_CREATE replaced existing file')
`, [root]);
    assert.equal(fs.readFileSync(path.join(root, 'race.txt'), 'utf8'), 'racing-owner');
});

test('Windows broker研究API已知不安全: 最终检查后硬链接可成功且外部别名被写入', { skip: !windows }, t => {
    const { root, outside } = fixture(t);
    fs.writeFileSync(path.join(root, 'one.txt'), 'original');
    const output = pythonCheck(load + `
outside = sys.argv[3]
original = b.write_file
attempted = False
def race(*args):
    global attempted
    if not attempted:
        attempted = True
        os.link(os.path.join(root, 'one.txt'), os.path.join(outside, 'late-link.txt'))
    return original(*args)
b.write_file = race
try:
    with b.LockedPath({'root': root, 'path': 'one.txt', 'action': 'write', 'content': 'new'}) as locked:
        locked.execute()
except b.Denied as e:
    assert e.code == 'object_changed', e.code
else:
    raise AssertionError('post-write link count check missing')
assert attempted
with open(os.path.join(outside, 'late-link.txt'), encoding='utf8') as f:
    assert f.read() == 'new'
print('UNSAFE: external hardlink modified before post-write detection')
`, [root, outside]);
    assert.equal(output, 'UNSAFE: external hardlink modified before post-write detection');
    t.diagnostic(output + '; JSON mutation remains disabled');
    assert.equal(fs.readFileSync(path.join(outside, 'late-link.txt'), 'utf8'), 'new');
});

test('Windows broker研究: DELETE+share0硬链接结果与DELETE_ON_CLOSE取消实测', { skip: !windows }, t => {
    const { root, outside } = fixture(t);
    const output = pythonCheck(load + `
from ctypes import wintypes as W
link = b.bind(b.K, 'CreateHardLinkW', [W.LPCWSTR, W.LPCWSTR, C.c_void_p], W.BOOL)
with b.LockedPath({'root': root, 'path': 'unused', 'action': 'read'}) as locked:
    parent = locked.handles[-1]
    for delete_on_close in (False, True):
        name = 'private-' + str(delete_on_close)
        h = b.create_private(parent, name, delete_on_close)
        try:
            C.set_last_error(0)
            result = link(os.path.join(sys.argv[3], name), os.path.join(root, name), None)
            error = C.get_last_error()
            print('DELETE_share0:doc=%s:result=%d:winerror=%d' % (delete_on_close, result, error))
            assert not result and error == 32, (result, error)
            try:
                os.link(os.path.join(root, name), os.path.join(sys.argv[3], name + '-os'))
            except OSError as e:
                assert e.winerror == 32, e.winerror
            else:
                raise AssertionError('new inode hardlink succeeded')
            if delete_on_close:
                b.disposition(h, False)
        finally:
            b.close(h)
        print('after_close:doc=%s:exists=%s' % (delete_on_close, os.path.exists(os.path.join(root, name))))
        assert os.path.exists(os.path.join(root, name)) == (not delete_on_close)
`, [root, outside]);
    t.diagnostic(output);
});

test('Windows broker: 校验后原地植入reparse也不得向目标创建文件', { skip: !windows }, t => {
    const { root, outside } = fixture(t);
    fs.mkdirSync(path.join(root, 'parent'));
    const output = pythonCheck(load + `
import struct
from ctypes import wintypes as W
outside = sys.argv[3]
parent_path = os.path.join(root, 'parent')
# 在 broker 锁定前拿到可写句柄，验证共享 WRITE 的实际边界。
h = b.create(parent_path, 0x40000000, 7, None, 3, b.DIR_FLAGS, None)
assert h != b.INVALID
ioctl = b.bind(b.K, 'DeviceIoControl', [W.HANDLE, W.DWORD, C.c_void_p,
    W.DWORD, C.c_void_p, W.DWORD, C.POINTER(W.DWORD), C.c_void_p], W.BOOL)
# 实际 NT substitute name 为单个前导反斜杠。
sub = (chr(92) + '??' + chr(92) + outside).encode('utf-16-le')
prn = outside.encode('utf-16-le')
names = sub + b'\\x00\\x00' + prn + b'\\x00\\x00'
data = struct.pack('<IHHHHHH', 0xA0000003, 8 + len(names), 0,
    0, len(sub), len(sub) + 2, len(prn)) + names
original = b.open_relative
mutated = False
def race(parent, name, directory=False, write=False, new=False):
    global mutated
    if not directory and not mutated:
        count = W.DWORD()
        if not ioctl(h, 0x900A4, data, len(data), None, 0, C.byref(count), None):
            # 如果 Windows 直接禁止原地修改，也属于安全的关闭失败。
            code = C.get_last_error()
            assert code in (5, 32, 4390), code
            raise b.Denied('reparse_mutation_blocked_' + str(code))
        mutated = True
    return original(parent, name, directory, write, new)
b.open_relative = race
try:
    with b.LockedPath({'root': root, 'path': 'parent/new.txt', 'action': 'write', 'content': 'forbidden'}) as locked:
        locked.execute()
except b.Denied as e:
    print(('mutated:' if mutated else 'os-blocked:') + e.code)
finally:
    b.close(h)
assert not os.path.exists(os.path.join(outside, 'new.txt'))
`, [root, outside]);
    assert.match(output, /^(mutated:|os-blocked:)/);
    t.diagnostic(output);
    assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
});
