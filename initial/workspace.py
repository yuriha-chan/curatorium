import base64
import io
import json
import os
import secrets
import stat
import time
import zipfile
from contextlib import contextmanager

ROOT = "/shared"


def parts(path):
    if not isinstance(path, str) or "\x00" in path or path.startswith("/"):
        raise ValueError("invalid_workspace_path")
    result = path.split("/") if path else []
    if any(part in ("", ".", "..") for part in result):
        raise ValueError("invalid_workspace_path")
    return result


@contextmanager
def directory(path="", create=False):
    fd = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts(path):
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        yield fd
    finally:
        os.close(fd)


def file_path(path):
    path_parts = parts(path)
    if not path_parts:
        raise ValueError("invalid_workspace_path")
    return "/".join(path_parts[:-1]), path_parts[-1]


def read_file(path):
    parent, name = file_path(path)
    with directory(parent) as fd:
        file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(file, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("invalid_workspace_file")
            return stream.read()


def write_file(path, contents):
    parent, name = file_path(path)
    with directory(parent, create=True) as fd:
        temp = ".upload-" + secrets.token_hex(16)
        file = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            with os.fdopen(file, "wb") as stream:
                stream.write(contents)
            os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
        finally:
            try:
                os.unlink(temp, dir_fd=fd)
            except FileNotFoundError:
                pass

def initialize_file(path, contents):
    parent, name = file_path(path)
    with directory(parent, create=True) as fd:
        try:
            file = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        except FileExistsError:
            # Do not replace content created by another agent.
            read_file(path)
            return
        with os.fdopen(file, "wb") as stream:
            stream.write(contents)


def entry_metadata(name, info):
    if stat.S_ISDIR(info.st_mode):
        return {"name": name, "directory": True, "modified": int(info.st_mtime)}
    if stat.S_ISREG(info.st_mode):
        return {"name": name, "directory": False, "size": info.st_size, "modified": int(info.st_mtime)}
    return None


def list_files(path):
    with directory(path) as fd:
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


def stat_entry(path):
    parent, name = file_path(path)
    with directory(parent) as fd:
        entry = entry_metadata(name, os.stat(name, dir_fd=fd, follow_symlinks=False))
        if entry is None:
            raise ValueError("invalid_workspace_file")
        entry.pop("name")
        return entry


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


def delete_entry(path):
    parent, name = file_path(path)
    with directory(parent) as fd:
        remove_entry(fd, name)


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


def copy_path(path, target):
    source_parts, target_parts = parts(path), parts(target)
    if not source_parts or not target_parts:
        raise ValueError("invalid_workspace_path")
    if target_parts[:len(source_parts)] == source_parts:
        raise ValueError("invalid_workspace_path")
    source_parent, source_name = file_path(path)
    target_parent, target_name = file_path(target)
    with directory(source_parent) as source_fd, directory(target_parent) as target_fd:
        require_absent(target_fd, target_name)
        copy_entry(source_fd, source_name, target_fd, target_name)


def zip_directory(path):
    target_parts = parts(path)
    name = (target_parts[-1] if target_parts else "shared") + ".zip"
    stream = io.BytesIO()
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
        with directory(path) as fd:
            add_dir(fd, "")
    return {"name": name, "data": base64.b64encode(stream.getvalue()).decode("ascii")}


def move_path(path, target):
    source_parts, target_parts = parts(path), parts(target)
    if not source_parts or not target_parts:
        raise ValueError("invalid_workspace_path")
    source_parent, source_name = file_path(path)
    if source_parts == target_parts:
        with directory(source_parent) as source_fd:
            os.stat(source_name, dir_fd=source_fd, follow_symlinks=False)
        return
    if target_parts[:len(source_parts)] == source_parts:
        raise ValueError("invalid_workspace_path")
    target_parent, target_name = file_path(target)
    with directory(source_parent) as source_fd, directory(target_parent) as target_fd:
        os.stat(source_name, dir_fd=source_fd, follow_symlinks=False)
        require_absent(target_fd, target_name)
        os.rename(source_name, target_name, src_dir_fd=source_fd, dst_dir_fd=target_fd)


def export_definition(definition, target):
    if not parts(target):
        raise ValueError("invalid_workspace_path")
    manifest = definition["manifest"]
    write_file(target + "/manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode())
    for name, contents in manifest["files"].items():
        write_file(target + "/files/" + name, contents.encode())
    write_file(target + "/security.md", manifest["security"].encode())
    if "effective_security_models" in definition:
        write_file(target + "/effective_security_models.json", json.dumps(definition["effective_security_models"], ensure_ascii=False, indent=2).encode())
    if "build" in manifest:
        write_file(target + "/Containerfile", manifest["build"]["containerfile"].encode())
        for name, contents in manifest["build"]["context"].items():
            write_file(target + "/context/" + name, contents.encode())
    return {"path": target, "files": list(manifest["files"])}


def materialize_changes(changes):
    for change in changes:
        if "manifest_file" in change:
            if change.get("action") != "define" or "manifest" in change:
                raise ValueError("invalid_manifest_file")
            change["manifest"] = json.loads(read_file(change.pop("manifest_file")))
        if "file_sources" in change:
            sources = change.pop("file_sources")
            if change.get("action") != "define" or not isinstance(sources, dict):
                raise ValueError("invalid_file_sources")
            manifest = change["manifest"]
            for name, path in sources.items():
                manifest["files"][name] = read_file(path).decode("utf-8")
        if "containerfile_source" in change:
            if change.get("action") != "define":
                raise ValueError("invalid_build_source")
            change["manifest"]["build"]["containerfile"] = read_file(change.pop("containerfile_source")).decode("utf-8")
        if "context_sources" in change:
            sources = change.pop("context_sources")
            if change.get("action") != "define" or not isinstance(sources, dict):
                raise ValueError("invalid_build_context")
            for name,path in sources.items():
                change["manifest"]["build"]["context"][name] = read_file(path).decode("utf-8")


def operation(request):
    path = request.get("path", "")
    try:
        if request["op"] == "workspace_list":
            return {"ok": list_files(path)}
        if request["op"] == "workspace_stat":
            return {"ok": stat_entry(path)}
        if request["op"] == "workspace_zip":
            return {"ok": zip_directory(path)}
        if request["op"] == "workspace_get":
            return {"ok": {"name": file_path(path)[1], "data": base64.b64encode(read_file(path)).decode("ascii")}}
        if request["op"] == "workspace_put":
            write_file(path, base64.b64decode(request["data"], validate=True))
            return {"ok": True}
        if request["op"] == "workspace_delete":
            delete_entry(path)
            return {"ok": True}
        if request["op"] == "workspace_copy":
            copy_path(path, request["to"])
            return {"ok": True}
        if request["op"] == "workspace_move":
            move_path(path, request["to"])
            return {"ok": True}
    except (OSError, ValueError, TypeError, KeyError) as exc:
        return {"error": "workspace_operation_failed", "detail": str(exc)}
    return {"error": "unknown_operation"}
