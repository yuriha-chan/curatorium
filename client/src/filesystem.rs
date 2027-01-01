use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, Seek, SeekFrom};
use std::os::fd::OwnedFd;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use rustix::fs::{AtFlags, Dir, FileType, Mode, OFlags, RenameFlags, Stat};
use rustix::io::Errno;
use serde_json::{json, Value};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const DIRECTORY_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const READ_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC);
const CREATE_FLAGS: OFlags = OFlags::WRONLY
    .union(OFlags::CREATE)
    .union(OFlags::EXCL)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

fn invalid_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "invalid_workspace_path")
}

fn invalid_file() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid_workspace_file")
}

fn parts(path: &str) -> io::Result<Vec<&str>> {
    if path.contains('\0') || path.starts_with('/') {
        return Err(invalid_path());
    }
    if path.is_empty() {
        return Ok(Vec::new());
    }
    let parts: Vec<&str> = path.split('/').collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || *part == "." || *part == "..")
    {
        return Err(invalid_path());
    }
    Ok(parts)
}

fn file_path(path: &str) -> io::Result<(&str, &str)> {
    let parts = parts(path)?;
    let name = parts.last().ok_or_else(invalid_path)?;
    let parent = match path.len() - name.len() {
        0 => "",
        end => &path[..end - 1],
    };
    Ok((parent, name))
}

fn open_directory(root: &Path, path: &str, create: bool) -> io::Result<OwnedFd> {
    let mut fd = rustix::fs::openat(rustix::fs::CWD, root, DIRECTORY_FLAGS, Mode::empty())?;
    for part in parts(path)? {
        if create {
            match rustix::fs::mkdirat(&fd, part, Mode::from_raw_mode(0o700)) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(err) => return Err(err.into()),
            }
        }
        fd = rustix::fs::openat(&fd, part, DIRECTORY_FLAGS, Mode::empty())?;
    }
    Ok(fd)
}

fn entry_names(dir: &OwnedFd) -> io::Result<Vec<OsString>> {
    let mut names = Vec::new();
    let mut stream = Dir::read_from(dir)?;
    while let Some(entry) = stream.read() {
        let entry = entry?;
        let bytes = entry.file_name().to_bytes();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        names.push(OsStr::from_bytes(bytes).to_os_string());
    }
    names.sort_by(|left, right| left.as_bytes().cmp(right.as_bytes()));
    Ok(names)
}

enum EntryKind {
    Directory,
    File(i64),
}

fn entry_kind(stat: &Stat) -> Option<EntryKind> {
    let file_type = FileType::from_raw_mode(stat.st_mode);
    if file_type.is_dir() {
        Some(EntryKind::Directory)
    } else if file_type.is_file() {
        Some(EntryKind::File(stat.st_size))
    } else {
        None
    }
}

fn entry_json(name: Option<&str>, kind: EntryKind, stat: &Stat) -> Value {
    let mut map = serde_json::Map::new();
    if let Some(name) = name {
        map.insert("name".to_string(), json!(name));
    }
    match kind {
        EntryKind::Directory => {
            map.insert("directory".to_string(), json!(true));
        }
        EntryKind::File(size) => {
            map.insert("directory".to_string(), json!(false));
            map.insert("size".to_string(), json!(size));
        }
    }
    map.insert("modified".to_string(), json!(stat.st_mtime));
    Value::Object(map)
}

fn remove_entry(dir: &OwnedFd, name: &OsStr) -> io::Result<()> {
    let stat = rustix::fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
    if FileType::from_raw_mode(stat.st_mode).is_dir() {
        let sub = rustix::fs::openat(dir, name, DIRECTORY_FLAGS, Mode::empty())?;
        for child in entry_names(&sub)? {
            remove_entry(&sub, &child)?;
        }
        rustix::fs::unlinkat(dir, name, AtFlags::REMOVEDIR)?;
    } else {
        rustix::fs::unlinkat(dir, name, AtFlags::empty())?;
    }
    Ok(())
}

fn require_absent(dir: &OwnedFd, name: &str) -> io::Result<()> {
    match rustix::fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            name.to_string(),
        )),
        Err(Errno::NOENT) => Ok(()),
        Err(err) => Err(err.into()),
    }
}

fn open_regular_file(dir: &OwnedFd, name: &OsStr) -> io::Result<File> {
    let fd = rustix::fs::openat(dir, name, READ_FLAGS, Mode::empty())?;
    let stat = rustix::fs::fstat(&fd)?;
    if !FileType::from_raw_mode(stat.st_mode).is_file() {
        return Err(invalid_file());
    }
    Ok(File::from(fd))
}

fn cleanup_failed(error: io::Error, cleanup: io::Result<()>) -> io::Error {
    match cleanup {
        Ok(()) => error,
        Err(cleanup) => io::Error::new(error.kind(), format!("{error}; cleanup: {cleanup}")),
    }
}

fn copy_file(
    source_dir: &OwnedFd,
    name: &OsStr,
    target_dir: &OwnedFd,
    target_name: &OsStr,
) -> io::Result<()> {
    let mut source = open_regular_file(source_dir, name)?;
    let target = rustix::fs::openat(
        target_dir,
        target_name,
        CREATE_FLAGS,
        Mode::from_raw_mode(0o600),
    )?;
    let mut target = File::from(target);
    match io::copy(&mut source, &mut target) {
        Ok(_) => Ok(()),
        Err(error) => Err(cleanup_failed(
            error,
            rustix::fs::unlinkat(target_dir, target_name, AtFlags::empty())
                .map_err(io::Error::from),
        )),
    }
}

fn copy_directory(
    source_dir: &OwnedFd,
    name: &OsStr,
    target_dir: &OwnedFd,
    target_name: &OsStr,
) -> io::Result<()> {
    let source = rustix::fs::openat(source_dir, name, DIRECTORY_FLAGS, Mode::empty())?;
    let target = rustix::fs::openat(target_dir, target_name, DIRECTORY_FLAGS, Mode::empty())?;
    for child in entry_names(&source)? {
        copy_entry(&source, &child, &target, &child)?;
    }
    Ok(())
}

fn copy_entry(
    source_dir: &OwnedFd,
    name: &OsStr,
    target_dir: &OwnedFd,
    target_name: &OsStr,
) -> io::Result<()> {
    let stat = rustix::fs::statat(source_dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
    let file_type = FileType::from_raw_mode(stat.st_mode);
    if file_type.is_dir() {
        rustix::fs::mkdirat(target_dir, target_name, Mode::from_raw_mode(0o700))?;
        copy_directory(source_dir, name, target_dir, target_name)
            .map_err(|error| cleanup_failed(error, remove_entry(target_dir, target_name)))
    } else if file_type.is_file() {
        copy_file(source_dir, name, target_dir, target_name)
    } else {
        Err(invalid_file())
    }
}

fn zip_time(seconds: i64) -> zip::DateTime {
    let mut local: libc::tm = unsafe { std::mem::zeroed() };
    let stamp = seconds as libc::time_t;
    // `localtime_r` fills `local` only when it returns a non-null pointer.
    if unsafe { libc::localtime_r(&stamp, &mut local) }.is_null() {
        return zip::DateTime::default();
    }
    zip::DateTime::from_date_and_time(
        (local.tm_year + 1900).max(0) as u16,
        (local.tm_mon + 1).max(0) as u8,
        local.tm_mday.max(0) as u8,
        local.tm_hour.max(0) as u8,
        local.tm_min.max(0) as u8,
        local.tm_sec.max(0) as u8,
    )
    .unwrap_or_default()
}

fn add_archive_entries(
    archive: &mut ZipWriter<&mut File>,
    dir: &OwnedFd,
    prefix: &str,
) -> io::Result<()> {
    for name in entry_names(dir)? {
        let text = name.to_str().ok_or_else(invalid_file)?.to_string();
        let stat = match rustix::fs::statat(dir, &name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(Errno::NOENT) => continue,
            Err(err) => return Err(err.into()),
        };
        let relative = format!("{prefix}{text}");
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(zip_time(stat.st_mtime))
            .unix_permissions(stat.st_mode & 0o777);
        let file_type = FileType::from_raw_mode(stat.st_mode);
        if file_type.is_dir() {
            archive
                .add_directory(format!("{relative}/"), options.unix_permissions(0o700))
                .map_err(io::Error::other)?;
            let sub = rustix::fs::openat(dir, &name, DIRECTORY_FLAGS, Mode::empty())?;
            add_archive_entries(archive, &sub, &format!("{relative}/"))?;
        } else if file_type.is_file() {
            archive
                .start_file(relative, options)
                .map_err(io::Error::other)?;
            let mut file = open_regular_file(dir, &name)?;
            io::copy(&mut file, archive).map_err(io::Error::other)?;
        }
    }
    Ok(())
}

pub(crate) struct Filesystem {
    root: PathBuf,
}

impl Filesystem {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub(crate) fn list(&self, path: &str) -> io::Result<Value> {
        let dir = open_directory(&self.root, path, false)?;
        let mut entries = Vec::new();
        for name in entry_names(&dir)? {
            let text = name.to_str().ok_or_else(invalid_file)?;
            let stat = match rustix::fs::statat(&dir, &name, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(stat) => stat,
                Err(Errno::NOENT) => continue,
                Err(err) => return Err(err.into()),
            };
            if let Some(kind) = entry_kind(&stat) {
                entries.push(entry_json(Some(text), kind, &stat));
            }
        }
        Ok(Value::Array(entries))
    }

    pub(crate) fn stat(&self, path: &str) -> io::Result<Value> {
        let (parent, name) = file_path(path)?;
        let dir = open_directory(&self.root, parent, false)?;
        let stat = rustix::fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
        let kind = entry_kind(&stat).ok_or_else(invalid_file)?;
        Ok(entry_json(None, kind, &stat))
    }

    pub(crate) fn delete(&self, path: &str) -> io::Result<()> {
        let (parent, name) = file_path(path)?;
        let dir = open_directory(&self.root, parent, false)?;
        remove_entry(&dir, OsStr::new(name))
    }

    pub(crate) fn copy(&self, path: &str, to: &str) -> io::Result<()> {
        let source_parts = parts(path)?;
        let target_parts = parts(to)?;
        if source_parts.is_empty() || target_parts.is_empty() {
            return Err(invalid_path());
        }
        if target_parts.starts_with(&source_parts) {
            return Err(invalid_path());
        }
        let (source_parent, source_name) = file_path(path)?;
        let (target_parent, target_name) = file_path(to)?;
        let source_dir = open_directory(&self.root, source_parent, false)?;
        let target_dir = open_directory(&self.root, target_parent, false)?;
        require_absent(&target_dir, target_name)?;
        copy_entry(
            &source_dir,
            OsStr::new(source_name),
            &target_dir,
            OsStr::new(target_name),
        )
    }

    pub(crate) fn move_entry(&self, path: &str, to: &str) -> io::Result<()> {
        let source_parts = parts(path)?;
        let target_parts = parts(to)?;
        if source_parts.is_empty() || target_parts.is_empty() {
            return Err(invalid_path());
        }
        let (source_parent, source_name) = file_path(path)?;
        let source_dir = open_directory(&self.root, source_parent, false)?;
        if source_parts == target_parts {
            rustix::fs::statat(&source_dir, source_name, AtFlags::SYMLINK_NOFOLLOW)?;
            return Ok(());
        }
        if target_parts.starts_with(&source_parts) {
            return Err(invalid_path());
        }
        let (target_parent, target_name) = file_path(to)?;
        let target_dir = open_directory(&self.root, target_parent, false)?;
        rustix::fs::statat(&source_dir, source_name, AtFlags::SYMLINK_NOFOLLOW)?;
        rustix::fs::renameat_with(
            &source_dir,
            source_name,
            &target_dir,
            target_name,
            RenameFlags::NOREPLACE,
        )?;
        Ok(())
    }

    pub(crate) fn open_read(&self, path: &str) -> io::Result<(String, File)> {
        let (parent, name) = file_path(path)?;
        let dir = open_directory(&self.root, parent, false)?;
        let file = open_regular_file(&dir, OsStr::new(name))?;
        Ok((name.to_string(), file))
    }

    pub(crate) fn open_zip(&self, path: &str) -> io::Result<(String, File)> {
        let target_parts = parts(path)?;
        let base = target_parts.last().copied().unwrap_or("shared");
        let dir = open_directory(&self.root, path, false)?;
        let mut file = tempfile::tempfile()?;
        {
            let mut archive = ZipWriter::new(&mut file);
            add_archive_entries(&mut archive, &dir, "")?;
            archive.finish().map_err(io::Error::other)?;
        }
        file.seek(SeekFrom::Start(0))?;
        Ok((format!("{base}.zip"), file))
    }

    pub(crate) fn open_write(&self, path: &str) -> io::Result<(File, PendingWrite)> {
        let (parent, name) = file_path(path)?;
        let dir = open_directory(&self.root, parent, true)?;
        let temp = format!(".upload-{}", random_hex()?);
        let fd = rustix::fs::openat(
            &dir,
            temp.as_str(),
            CREATE_FLAGS,
            Mode::from_raw_mode(0o600),
        )?;
        let pending = PendingWrite {
            directory: dir,
            temp,
            target: name.to_string(),
            committed: false,
        };
        Ok((File::from(fd), pending))
    }
}

fn random_hex() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub(crate) struct PendingWrite {
    directory: OwnedFd,
    temp: String,
    target: String,
    committed: bool,
}

impl PendingWrite {
    pub(crate) fn commit(mut self) -> io::Result<()> {
        rustix::fs::renameat(
            &self.directory,
            self.temp.as_str(),
            &self.directory,
            self.target.as_str(),
        )?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for PendingWrite {
    fn drop(&mut self) {
        if !self.committed {
            let _ = rustix::fs::unlinkat(&self.directory, self.temp.as_str(), AtFlags::empty());
        }
    }
}
