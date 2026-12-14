"""Windows 本地文本 IO broker 原型；一个进程只处理一个有界 JSON 请求。

安全边界：root 必须由可信宿主提供，不是模型可选择的授权。root 路径只能
绑定到本次打开时的目录身份，不能证明它此前的身份；生产集成需要预绑定根
句柄/文件 ID。本程序不是 OS 沙箱，不防管理员、驱动、进程注入、已有可写
内存映射或恶意文件系统。仅接受本地 NTFS 普通文件，不提供 shell/命令接口。
父目录以 READ_ATTRIBUTES|LIST_DIRECTORY、共享 READ|WRITE（无 DELETE）
持有，故阻止祖先重命名；共享 WRITE 并不禁止原地 reparse 修改。因此子项
始终用 NtCreateFile 相对已锁父句柄且 OBJ_DONT_REPARSE 打开，绝不重新
解析祖先路径。新建采用 FILE_CREATE（CREATE_NEW 的 Native 等价语义），
没有不安全的路径式创建回退。现存文件非截断独占打开、核验后同句柄读写。
写入非事务：断电/IO失败可能留下部分数据，创建失败可能留下空文件。
重要实测残余：share=0 仍不能禁止 CreateHardLinkW 在最终检查后增加硬链接，
此时事后检查虽返回 object_changed，外部硬链接的数据已经被写入。因此 JSON
入口 write/edit 永久故障关闭 mutation_not_isolated；没有环境变量/参数开关。
LockedPath.execute 仅供临时树独立安全测试研究，不得集成到生产授权路径。
私有 inode + 原子替换也需要证明新 inode 在替换前不可被链接；本原型未实现。
已实测 Windows 10.0.26300.0 / NTFS / Python 3.14；其他Windows版本未验证。

官方依据（2026-12-14 查阅）：
https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew
https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlew
https://learn.microsoft.com/en-us/windows/win32/api/fileapi/ns-fileapi-by_handle_file_information
https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntcreatefile
https://learn.microsoft.com/en-us/windows/win32/api/ntdef/ns-ntdef-_object_attributes
NtCreateFile 不支持/文件系统不支持/任何验证失败均关闭失败，不降级。
"""
import ctypes as C
from ctypes import wintypes as W
import json
import os
import re
import secrets
import sys

MAX_TEXT = 1024 * 1024
MAX_REQUEST = 8 * MAX_TEXT
DIR_ACCESS = 0x80 | 1
DIR_FLAGS = 0x02000000 | 0x00200000
REPARSE = 0x400
DIRECTORY = 0x10
INVALID = C.c_void_p(-1).value


class Denied(Exception):
    def __init__(self, code):
        self.code = code


class Info(C.Structure):
    _fields_ = [('attrs', W.DWORD), ('created', W.FILETIME),
                ('accessed', W.FILETIME), ('written', W.FILETIME),
                ('volume', W.DWORD), ('size_hi', W.DWORD), ('size_lo', W.DWORD),
                ('links', W.DWORD), ('id_hi', W.DWORD), ('id_lo', W.DWORD)]


class UnicodeString(C.Structure):
    _fields_ = [('Length', W.USHORT), ('MaximumLength', W.USHORT),
                ('Buffer', W.LPWSTR)]


class ObjectAttributes(C.Structure):
    _fields_ = [('Length', W.ULONG), ('RootDirectory', W.HANDLE),
                ('ObjectName', C.POINTER(UnicodeString)), ('Attributes', W.ULONG),
                ('SecurityDescriptor', C.c_void_p), ('SecurityQualityOfService', C.c_void_p)]


class IoStatus(C.Structure):
    _fields_ = [('Status', C.c_void_p), ('Information', C.c_size_t)]


if os.name == 'nt':
    K = C.WinDLL('kernel32', use_last_error=True)
    N = C.WinDLL('ntdll', use_last_error=True)
    def bind(dll, name, args, result):
        fn = getattr(dll, name)
        fn.argtypes, fn.restype = args, result
        return fn
    create = bind(K, 'CreateFileW', [W.LPCWSTR, W.DWORD, W.DWORD, C.c_void_p,
                  W.DWORD, W.DWORD, W.HANDLE], W.HANDLE)
    close = bind(K, 'CloseHandle', [W.HANDLE], W.BOOL)
    get_info = bind(K, 'GetFileInformationByHandle', [W.HANDLE, C.POINTER(Info)], W.BOOL)
    get_path = bind(K, 'GetFinalPathNameByHandleW', [W.HANDLE, W.LPWSTR, W.DWORD, W.DWORD], W.DWORD)
    get_type = bind(K, 'GetFileType', [W.HANDLE], W.DWORD)
    read_file = bind(K, 'ReadFile', [W.HANDLE, C.c_void_p, W.DWORD, C.POINTER(W.DWORD), C.c_void_p], W.BOOL)
    write_file = bind(K, 'WriteFile', [W.HANDLE, C.c_void_p, W.DWORD, C.POINTER(W.DWORD), C.c_void_p], W.BOOL)
    seek = bind(K, 'SetFilePointerEx', [W.HANDLE, C.c_longlong, C.c_void_p, W.DWORD], W.BOOL)
    truncate = bind(K, 'SetEndOfFile', [W.HANDLE], W.BOOL)
    flush = bind(K, 'FlushFileBuffers', [W.HANDLE], W.BOOL)
    nt_create = bind(N, 'NtCreateFile', [C.POINTER(W.HANDLE), W.DWORD,
        C.POINTER(ObjectAttributes), C.POINTER(IoStatus), C.c_void_p, W.DWORD,
        W.DWORD, W.DWORD, W.DWORD, C.c_void_p, W.DWORD], W.LONG)
    nt_set = bind(N, 'NtSetInformationFile', [W.HANDLE, C.POINTER(IoStatus),
        C.c_void_p, W.ULONG, W.ULONG], W.LONG)
    volume_info = bind(K, 'GetVolumeInformationByHandleW', [W.HANDLE, W.LPWSTR,
        W.DWORD, C.c_void_p, C.c_void_p, C.c_void_p, W.LPWSTR, W.DWORD], W.BOOL)


def checked(value):
    if not value:
        raise Denied('win32_' + str(C.get_last_error()))
    return value


def information(handle):
    info = Info()
    checked(get_info(handle, C.byref(info)))
    return info


def identity(info):
    return info.volume, info.id_hi, info.id_lo


def final_path(handle):
    buf = C.create_unicode_buffer(32768)
    count = checked(get_path(handle, buf, len(buf), 1))  # normalized volume GUID
    if count >= len(buf):
        raise Denied('path_too_long')
    path = buf.value.rstrip('\\')
    if not path.startswith('\\\\?\\Volume{'):
        raise Denied('unsupported_volume_path')
    return path


def components(value):
    if not isinstance(value, str) or not value or len(value) > 4096:
        raise Denied('invalid_path')
    parts = value.replace('/', '\\').split('\\')
    for part in parts:
        if (not part or part in ('.', '..') or len(part) > 255
                or part[-1] in '. ' or any(ord(c) < 32 for c in part)
                or any(c in '<>:"|?*' for c in part)
                or re.match(r'^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)', part, re.I)):
            raise Denied('invalid_path')
    return parts


def text(value):
    if not isinstance(value, str):
        raise Denied('invalid_text')
    try:
        data = value.encode('utf-8', 'strict')
    except UnicodeError:
        raise Denied('invalid_text') from None
    if len(data) > MAX_TEXT or '\x00' in value:
        raise Denied('text_limit')
    return data


def validate(request):
    if not isinstance(request, dict) or set(request) - {'root', 'path', 'action', 'content', 'old', 'replacement'}:
        raise Denied('invalid_request')
    root = request.get('root')
    if not isinstance(root, str) or not re.match(r'^[a-zA-Z]:[\\/]', root):
        raise Denied('invalid_root')
    root = root.replace('/', '\\')
    root_parts = components(root[3:].rstrip('\\')) if len(root) > 3 else []
    parts = components(request.get('path'))
    action = request.get('action')
    if action not in ('read', 'write', 'edit'):
        raise Denied('invalid_action')
    if action == 'write':
        text(request.get('content'))
    if action == 'edit':
        text(request.get('old'))
        text(request.get('replacement'))
        if not request['old']:
            raise Denied('empty_old')
    return root[:3], root_parts, parts


def open_relative(parent, name, directory=False, write=False, new=False):
    # 单个经过验证的分量，没有路径解析祖先；不允许 reparse。
    buf = C.create_unicode_buffer(name)
    length = len(name.encode('utf-16-le'))
    us = UnicodeString(length, length + 2, C.cast(buf, W.LPWSTR))
    oa = ObjectAttributes(C.sizeof(ObjectAttributes), parent, C.pointer(us),
                          0x40 | 0x1000, None, None)  # CASE_INSENSITIVE | DONT_REPARSE
    status, handle = IoStatus(), W.HANDLE()
    access = DIR_ACCESS if directory else 0x80000000 | (0x40000000 if write else 0)
    options = 0x00200000 | 0x20 | (1 if directory else 0x40)
    result = nt_create(C.byref(handle), access | 0x100000, C.byref(oa),
                       C.byref(status), None, 0x80, 3 if directory else 0,
                       2 if new else 1, options, None, 0)
    if result < 0:
        raise Denied('ntstatus_%08x' % (result & 0xffffffff))
    return handle.value


def create_private(parent, name, delete_on_close=False):
    """仅实验：随机名字不是边界；DELETE + share=0 才是待测隔离条件。"""
    if components(name) != [name]:
        raise Denied('invalid_path')
    buf = C.create_unicode_buffer(name)
    length = len(name.encode('utf-16-le'))
    us = UnicodeString(length, length + 2, C.cast(buf, W.LPWSTR))
    oa = ObjectAttributes(C.sizeof(ObjectAttributes), parent, C.pointer(us),
                          0x40 | 0x1000, None, None)
    status, handle = IoStatus(), W.HANDLE()
    # GENERIC_READ | GENERIC_WRITE | DELETE | SYNCHRONIZE；FILE_CREATE，绝不复用。
    result = nt_create(C.byref(handle), 0xc0110000, C.byref(oa), C.byref(status),
        None, 0x80, 0, 2, 0x00200060 | (0x1000 if delete_on_close else 0), None, 0)
    if result < 0:
        raise Denied('ntstatus_%08x' % (result & 0xffffffff))
    return handle.value


def set_information(handle, value, info_class):
    status = IoStatus()
    result = nt_set(handle, C.byref(status), C.byref(value), C.sizeof(value), info_class)
    if result < 0:
        raise Denied('ntstatus_%08x' % (result & 0xffffffff))


def disposition(handle, delete):
    # FileDispositionInformation；不能假设它能取消 CREATE 时的 DELETE_ON_CLOSE。
    set_information(handle, C.c_ubyte(bool(delete)), 13)


def rename_relative(handle, parent, name):
    if components(name) != [name]:
        raise Denied('invalid_path')
    encoded = name.encode('utf-16-le')
    class Rename(C.Structure):
        _fields_ = [('Flags', W.ULONG), ('RootDirectory', W.HANDLE),
                    ('FileNameLength', W.ULONG), ('FileName', W.WCHAR * (len(encoded) // 2 + 1))]
    value = Rename(1, parent, len(encoded), name)
    # FileRenameInformationEx，只有 REPLACE_IF_EXISTS；不用POSIX/忽略只读等绕过。
    set_information(handle, value, 65)


class LockedPath:
    """可供独立安全测试持有目录链；不提供额外 JSON 动作或测试后门。"""
    def __init__(self, request, *, expected_root_identity=None):
        self.request = request
        # 可信宿主专用参数；JSON schema不接受身份授权，不能由模型选择。
        self.expected_root_identity = expected_root_identity
        self.handles = []
        self.chain = []

    def __enter__(self):
        try:
            drive, root_parts, parts = validate(self.request)
            h = create(drive, DIR_ACCESS, 3, None, 3, DIR_FLAGS, None)
            if h == INVALID:
                raise Denied('win32_' + str(C.get_last_error()))
            self.handles.append(h)
            fs = C.create_unicode_buffer(32)
            checked(volume_info(h, None, 0, None, None, None, fs, len(fs)))
            if fs.value != 'NTFS':
                raise Denied('unsupported_filesystem')
            self.remember(h, final_path(h), True)
            for index, part in enumerate(root_parts + parts[:-1]):
                expected = self.chain[-1][1] + '\\' + part
                h = open_relative(h, part, directory=True)
                self.handles.append(h)
                self.remember(h, expected, True)
                if index + 1 == len(root_parts):
                    self.check_root_identity(h)
            if not root_parts:
                self.check_root_identity(self.handles[0])
            self.leaf = parts[-1]
            self.expected = self.chain[-1][1] + '\\' + self.leaf
            self.verify()
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def check_root_identity(self, handle):
        if (self.expected_root_identity is not None
                and identity(information(handle)) != self.expected_root_identity):
            raise Denied('root_identity_mismatch')

    def replace_private(self):
        """只供隔离临时树研究：新inode写完、flush后按父句柄替换，不接JSON。"""
        if self.expected_root_identity is None:
            raise Denied('root_identity_required')
        if self.request['action'] != 'write':
            raise Denied('research_write_only')
        data = text(self.request['content'])
        parent = self.handles[-1]
        self.verify()
        name = '.workspace-io-' + secrets.token_hex(24)
        h = create_private(parent, name)
        committed = False
        try:
            info = information(h)
            if (get_type(h) != 1 or info.attrs & (REPARSE | DIRECTORY)
                    or info.links != 1):
                raise Denied('unsafe_object')
            new_id = identity(info)
            self.verify()
            offset = 0
            while offset < len(data):
                count = W.DWORD()
                chunk = data[offset:]
                checked(write_file(h, chunk, len(chunk), C.byref(count), None))
                if not count.value:
                    raise Denied('short_write')
                offset += count.value
            checked(flush(h))
            if identity(information(h)) != new_id or information(h).links != 1:
                raise Denied('object_changed')
            self.verify()
            rename_relative(h, parent, self.leaf)
            committed = True
            # 替换后不再写入；关闭句柄后允许链接已完整的新版本。
            return {'ok': True, 'bytes': len(data)}
        finally:
            try:
                if not committed:
                    disposition(h, True)
            finally:
                close(h)

    def remember(self, handle, expected, directory):
        info = information(handle)
        if (get_type(handle) != 1 or info.attrs & REPARSE
                or bool(info.attrs & DIRECTORY) != directory
                or (not directory and info.links != 1)
                or final_path(handle).casefold() != expected.casefold()):
            raise Denied('unsafe_object')
        self.chain.append((handle, expected, identity(info), directory))

    def verify(self):
        for h, expected, file_id, directory in self.chain:
            info = information(h)
            if (identity(info) != file_id or info.attrs & REPARSE
                    or bool(info.attrs & DIRECTORY) != directory
                    or (not directory and info.links != 1)
                    or final_path(h).casefold() != expected.casefold()):
                raise Denied('object_changed')

    def execute(self):
        action = self.request['action']
        self.verify()
        try:
            h = open_relative(self.handles[-1], self.leaf, write=action != 'read')
        except Denied as exc:
            # STATUS_OBJECT_NAME_NOT_FOUND only; no generic failure -> create fallback.
            if action != 'write' or exc.code != 'ntstatus_c0000034':
                raise
            h = open_relative(self.handles[-1], self.leaf, write=True, new=True)
        self.handles.append(h)
        self.remember(h, self.expected, False)
        self.verify()
        info = information(h)
        if info.size_hi or info.size_lo > MAX_TEXT:
            raise Denied('text_limit')
        if action in ('read', 'edit'):
            buf, count = C.create_string_buffer(MAX_TEXT + 1), W.DWORD()
            checked(read_file(h, buf, len(buf), C.byref(count), None))
            if count.value > MAX_TEXT:
                raise Denied('text_limit')
            try:
                content = buf.raw[:count.value].decode('utf-8', 'strict')
            except UnicodeError:
                raise Denied('invalid_text') from None
            text(content)
            if action == 'read':
                self.verify()
                return {'ok': True, 'content': content}
            old = self.request['old']
            if content.count(old) != 1:
                raise Denied('edit_not_unique')
            content = content.replace(old, self.request['replacement'], 1)
        else:
            content = self.request['content']
        data = text(content)
        self.verify()
        checked(seek(h, 0, None, 0))
        offset = 0
        while offset < len(data):
            count = W.DWORD()
            chunk = data[offset:]
            checked(write_file(h, chunk, len(chunk), C.byref(count), None))
            if count.value == 0:
                raise Denied('short_write')
            offset += count.value
        checked(truncate(h))
        checked(flush(h))
        self.verify()
        return {'ok': True, 'bytes': len(data)}

    def __exit__(self, *_):
        for h in reversed(self.handles):
            close(h)
        self.handles.clear()
        self.chain.clear()


def run(request):
    if os.name != 'nt':
        raise Denied('windows_only')
    validate(request)
    if request['action'] != 'read':
        raise Denied('mutation_not_isolated')
    with LockedPath(request) as locked:
        return locked.execute()


def main():
    try:
        raw = sys.stdin.buffer.read(MAX_REQUEST + 1)
        if len(raw) > MAX_REQUEST:
            raise Denied('request_limit')
        request = json.loads(raw.decode('utf-8', 'strict'))
        result = run(request)
    except Denied as exc:
        result = {'ok': False, 'error': exc.code}
    except Exception:
        # 不回显异常文本、路径、请求或文件内容，也不输出 traceback。
        result = {'ok': False, 'error': 'invalid_request_or_io_failure'}
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=True) + '\n').encode('ascii'))


if __name__ == '__main__':
    main()
