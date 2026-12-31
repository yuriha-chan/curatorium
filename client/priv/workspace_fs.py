import io
import json
import os
import secrets
import stat
import sys
import tempfile
import time
import zipfile


def parts(path):
    if not isinstance(path, str) or "\x00" in path or path.startswith("/"):
        raise ValueError("invalid_workspace_path")
    result = path.split("/") if path else []
    if any(part in ("", ".", "..") for part in result):
        raise ValueError("invalid_workspace_path")
    return result


class Filesystem:
    def __init__(self, root):
        self.root = root

    def directory(self, path="", create=False):
        return Directory(self.root, path, create)

    def file_path(self, path):
        path_parts = parts(path)
        if not path_parts:
            raise ValueError("invalid_workspace_path")
        return "/".join(path_parts[:-1]), path_parts[-1]


class Directory:
    def __init__(self, root, path, create):
        self.root = root
        self.path = path
        self.create = create
        self.fd = None

    def __enter__(self):
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for part in parts(self.path):
                if self.create:
                    try:
                        os.mkdir(part, 0o700, dir_fd=fd)
                    except FileExistsError:
                        pass
                next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = next_fd
            self.fd = fd
            return fd
        except BaseException:
            os.close(fd)
            raise

    def __exit__(self, *args):
        if self.fd is not None:
            os.close(self.fd)


def entry_metadata(name, info):
    if stat.S_ISDIR(info.st_mode):
        return {"name": name, "directory": True, "modified": int(info.st_mtime)}
    if stat.S_ISREG(info.st_mode):
        return {"name": name, "directory": False, "size": info.st_size, "modified": int(info.st_mtime)}
    return None


def remove_entry(fd, name):
    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    if stat.S_ISDIR(info.st_mode):
        sub = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        try:
            for child in os.listdir(sub):
                remove_entry(sub, child)
        finally:
            os.close(sub)
        os.rmdir(name, dir_fd=fd)
    else:
        os.unlink(name, dir_fd=fd)


def require_absent(fd, name):
    try:
        os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return
    raise FileExistsError(name)


def copy_file(src_fd, name, dst_fd, dst_name):
    source = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=src_fd)
    try:
        target = os.open(dst_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dst_fd)
        try:
            while True:
                chunk = os.read(source, 1024 * 1024)
                if not chunk:
                    break
                while chunk:
                    written = os.write(target, chunk)
                    chunk = chunk[written:]
        except BaseException:
            os.close(target)
            os.unlink(dst_name, dir_fd=dst_fd)
            raise
        os.close(target)
    finally:
        os.close(source)


def copy_entry(src_fd, name, dst_fd, dst_name):
    info = os.stat(name, dir_fd=src_fd, follow_symlinks=False)
    if stat.S_ISDIR(info.st_mode):
        os.mkdir(dst_name, 0o700, dir_fd=dst_fd)
        try:
            src = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=src_fd)
            try:
                dst = os.open(dst_name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dst_fd)
                try:
                    for child in os.listdir(src):
                        copy_entry(src, child, dst, child)
                finally:
                    os.close(dst)
            finally:
                os.close(src)
        except BaseException:
            remove_entry(dst_fd, dst_name)
            raise
    elif stat.S_ISREG(info.st_mode):
        copy_file(src_fd, name, dst_fd, dst_name)
    else:
        raise ValueError("invalid_workspace_file")


header_sent = False


def write_header(value):
    global header_sent
    header_sent = True
    sys.stdout.buffer.write(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


def list_files(fs, path):
    with fs.directory(path) as fd:
        entries = []
        for name in sorted(os.listdir(fd)):
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            entry = entry_metadata(name, info)
            if entry is not None:
                entries.append(entry)
        return entries


def stat_entry(fs, path):
    parent, name = fs.file_path(path)
    with fs.directory(parent) as fd:
        entry = entry_metadata(name, os.stat(name, dir_fd=fd, follow_symlinks=False))
        if entry is None:
            raise ValueError("invalid_workspace_file")
        entry.pop("name")
        return entry


def open_read(fs, path):
    parent, name = fs.file_path(path)
    with fs.directory(parent) as fd:
        file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        info = os.fstat(file)
        if not stat.S_ISREG(info.st_mode):
            os.close(file)
            raise ValueError("invalid_workspace_file")
        return name, file, info.st_size


def stream_file(name, file, size):
    write_header({"ok": {"name": name, "size": size}})
    try:
        while True:
            chunk = os.read(file, 1024 * 1024)
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
    finally:
        os.close(file)


def zip_directory(fs, path):
    target_parts = parts(path)
    name = (target_parts[-1] if target_parts else "shared") + ".zip"
    with tempfile.TemporaryFile() as stream:
        with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as archive:
            def add_dir(fd, prefix):
                for entry in sorted(os.listdir(fd)):
                    try:
                        info = os.stat(entry, dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    relative = prefix + entry
                    if stat.S_ISDIR(info.st_mode):
                        info_entry = zipfile.ZipInfo(relative + "/", time.localtime(info.st_mtime)[:6])
                        info_entry.external_attr = (stat.S_IFDIR | 0o700) << 16
                        archive.writestr(info_entry, b"")
                        sub = os.open(entry, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                        try:
                            add_dir(sub, relative + "/")
                        finally:
                            os.close(sub)
                    elif stat.S_ISREG(info.st_mode):
                        info_entry = zipfile.ZipInfo(relative, time.localtime(info.st_mtime)[:6])
                        info_entry.compress_type = zipfile.ZIP_DEFLATED
                        info_entry.external_attr = (stat.S_IFREG | (info.st_mode & 0o777)) << 16
                        file = os.open(entry, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
                        try:
                            with archive.open(info_entry, "w") as out:
                                while True:
                                    chunk = os.read(file, 1024 * 1024)
                                    if not chunk:
                                        break
                                    out.write(chunk)
                        finally:
                            os.close(file)
            with fs.directory(path) as fd:
                add_dir(fd, "")
        stream.seek(0, os.SEEK_END)
        size = stream.tell()
        stream.seek(0)
        write_header({"ok": {"name": name, "size": size}})
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()


def receive_file(fs, path):
    parent, name = fs.file_path(path)
    with fs.directory(parent, create=True) as fd:
        temp = ".upload-" + secrets.token_hex(16)
        file = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            write_header({"ok": True})
            stream = sys.stdin.buffer
            with os.fdopen(file, "wb") as out:
                file = None
                while True:
                    header = stream.read(4)
                    if len(header) != 4:
                        raise IOError("incomplete_frame")
                    length = int.from_bytes(header, "big")
                    if length == 0:
                        break
                    remaining = length
                    while remaining:
                        chunk = stream.read(remaining)
                        if not chunk:
                            raise IOError("incomplete_frame")
                        out.write(chunk)
                        remaining -= len(chunk)
                out.flush()
            os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
            write_header({"ok": True})
        finally:
            if file is not None:
                os.close(file)
            try:
                os.unlink(temp, dir_fd=fd)
            except FileNotFoundError:
                pass


def delete_entry(fs, path):
    parent, name = fs.file_path(path)
    with fs.directory(parent) as fd:
        remove_entry(fd, name)


def copy_path(fs, path, target):
    source_parts, target_parts = parts(path), parts(target)
    if not source_parts or not target_parts:
        raise ValueError("invalid_workspace_path")
    if target_parts[:len(source_parts)] == source_parts:
        raise ValueError("invalid_workspace_path")
    source_parent, source_name = fs.file_path(path)
    target_parent, target_name = fs.file_path(target)
    with fs.directory(source_parent) as source_fd, fs.directory(target_parent) as target_fd:
        require_absent(target_fd, target_name)
        copy_entry(source_fd, source_name, target_fd, target_name)


def move_path(fs, path, target):
    source_parts, target_parts = parts(path), parts(target)
    if not source_parts or not target_parts:
        raise ValueError("invalid_workspace_path")
    source_parent, source_name = fs.file_path(path)
    if source_parts == target_parts:
        with fs.directory(source_parent) as source_fd:
            os.stat(source_name, dir_fd=source_fd, follow_symlinks=False)
        return
    if target_parts[:len(source_parts)] == source_parts:
        raise ValueError("invalid_workspace_path")
    target_parent, target_name = fs.file_path(target)
    with fs.directory(source_parent) as source_fd, fs.directory(target_parent) as target_fd:
        os.stat(source_name, dir_fd=source_fd, follow_symlinks=False)
        require_absent(target_fd, target_name)
        os.rename(source_name, target_name, src_dir_fd=source_fd, dst_dir_fd=target_fd)


def main():
    fs = Filesystem(sys.argv[1])
    op = sys.argv[2]
    path = sys.argv[3] if len(sys.argv) > 3 else ""
    if op == "list":
        write_header({"ok": list_files(fs, path)})
    elif op == "stat":
        write_header({"ok": stat_entry(fs, path)})
    elif op == "read":
        name, file, size = open_read(fs, path)
        stream_file(name, file, size)
    elif op == "zip":
        zip_directory(fs, path)
    elif op == "write":
        receive_file(fs, path)
    elif op == "delete":
        delete_entry(fs, path)
        write_header({"ok": True})
    elif op == "copy":
        copy_path(fs, path, sys.argv[4])
        write_header({"ok": True})
    elif op == "move":
        move_path(fs, path, sys.argv[4])
        write_header({"ok": True})
    else:
        write_header({"error": "workspace_operation_failed"})
        raise SystemExit(1)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, IndexError, IOError):
        if not header_sent:
            try:
                write_header({"error": "workspace_operation_failed"})
            except OSError:
                pass
        raise SystemExit(1)
