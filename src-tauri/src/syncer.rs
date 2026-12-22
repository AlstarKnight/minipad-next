//! WebDAV 同步的纯决策逻辑：不碰文件系统或网络，先保证冲突不丢数据。
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Skip,
    Upload,
    Download,
    Conflict,
    DeleteLocal,
    DeleteRemote,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FirstSync {
    Merge,
    Remote,
    Local,
}

/// 哈希是文件内容摘要。None 表示这一侧不存在该文件。
pub fn decide(base: Option<&str>, local: Option<&str>, remote: Option<&str>) -> Action {
    if local == remote {
        return Action::Skip;
    }
    if let Some(previous) = base {
        if local == Some(previous) {
            return if remote.is_some() {
                Action::Download
            } else {
                Action::DeleteLocal
            };
        }
        if remote == Some(previous) {
            return if local.is_some() {
                Action::Upload
            } else {
                Action::DeleteRemote
            };
        }
        // 其中一端删除、另一端有修改，优先恢复保留修改的文件。
        return match (local, remote) {
            (None, Some(_)) => Action::Download,
            (Some(_), None) => Action::Upload,
            (Some(_), Some(_)) => Action::Conflict,
            (None, None) => Action::Skip,
        };
    }
    match (local, remote) {
        (Some(_), None) => Action::Upload,
        (None, Some(_)) => Action::Download,
        (Some(_), Some(_)) => Action::Conflict,
        (None, None) => Action::Skip,
    }
}

/// 首次同步单独处理，禁止把初次没有记录误判成删除。
pub fn first_sync(local: Option<&str>, remote: Option<&str>, mode: FirstSync) -> Action {
    if local == remote {
        return Action::Skip;
    }
    match mode {
        FirstSync::Merge => decide(None, local, remote),
        FirstSync::Remote => match remote {
            Some(_) => Action::Download,
            None if local.is_some() => Action::DeleteLocal,
            None => Action::Skip,
        },
        FirstSync::Local => match local {
            Some(_) => Action::Upload,
            None if remote.is_some() => Action::DeleteRemote,
            None => Action::Skip,
        },
    }
}

#[cfg(test)]
pub fn deletion_needs_confirmation(delete_count: usize, all_pages: usize) -> bool {
    deletion_needs_confirmation_with(delete_count, all_pages, 20, 3)
}

pub fn deletion_needs_confirmation_with(
    delete_count: usize,
    all_pages: usize,
    limit: usize,
    divisor: usize,
) -> bool {
    delete_count > limit || (all_pages > 0 && delete_count.saturating_mul(divisor) > all_pages)
}

/// 保留 .md、笔记本元数据、根目录的颜色库和选中的图片；只允许一层笔记本子目录。
pub fn should_sync(path: &str, images: bool) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.is_empty()
        || parts.len() > 3
        || parts.iter().any(|p| {
            p.is_empty()
                || *p == "."
                || *p == ".."
                || p.starts_with('.') && *p != ".minipad.json" && *p != COLORS_FILE
        })
        || path.contains('\\')
    {
        return false;
    }
    match parts.as_slice() {
        [name] => name.ends_with(".md") || *name == ".minipad.json" || *name == COLORS_FILE,
        [folder, name] if *folder == "assets" => images && !name.starts_with('.'),
        [book, name] => !book.is_empty() && (name.ends_with(".md") || *name == ".minipad.json"),
        [book, dir, name] => images && !book.is_empty() && *dir == "assets" && !name.is_empty(),
        _ => false,
    }
}

/// 一次快照对比每个文件只产生一次操作，按文件名稳定排序。
pub fn plan<'a>(
    base: &'a BTreeMap<String, String>,
    local: &'a BTreeMap<String, String>,
    remote: &'a BTreeMap<String, String>,
    mode: FirstSync,
    first_run: bool,
) -> Vec<(String, Action)> {
    let paths: BTreeSet<_> = base
        .keys()
        .chain(local.keys())
        .chain(remote.keys())
        .collect();
    paths
        .into_iter()
        .map(|path| {
            let l = local.get(path).map(String::as_str);
            let r = remote.get(path).map(String::as_str);
            let action = if first_run {
                first_sync(l, r, mode)
            } else {
                decide(base.get(path).map(String::as_str), l, r)
            };
            (path.clone(), action)
        })
        .collect()
}

/// 笔记本元数据按字段三方合并。导航信息(NAVIGATION)只留在本机。
/// 同一字段两边都更改且值不同时返回冲突，调用方必须留副本。
pub fn merge_metadata(
    base: Option<&serde_json::Value>,
    local: &serde_json::Value,
    remote: &serde_json::Value,
) -> Result<(serde_json::Value, Vec<String>), Vec<String>> {
    use serde_json::{Map, Value};
    let (Some(l), Some(r)) = (local.as_object(), remote.as_object()) else {
        return Err(vec![".minipad.json 不是对象".into()]);
    };
    let before = base.and_then(Value::as_object);
    let mut output: Map<String, Value> = l.clone();
    let mut conflicts = Vec::new();
    let keys: BTreeSet<_> = l.keys().chain(r.keys()).collect();
    for key in keys {
        if NAVIGATION.contains(&key.as_str()) {
            continue;
        }
        let lv = l.get(key);
        let rv = r.get(key);
        let bv = before.and_then(|m| m.get(key));
        if lv == rv {
            continue;
        }
        let result = if lv == bv {
            rv
        } else if rv == bv {
            lv
        } else {
            conflicts.push(key.clone());
            continue;
        };
        match result {
            Some(value) => {
                output.insert(key.clone(), value.clone());
            }
            None => {
                output.remove(key);
            }
        }
    }
    Ok((Value::Object(output), conflicts))
}

/// 颜色库两边都改了：每一项三方合并，只有一边改的用那一边。两边都改的颜色列表逐个颜色合并：
/// 任一边删掉的颜色删掉，任一边新加的都留下(本机的顺序在前)，另一台设备新加的颜色不会丢。
pub fn merge_colors(
    base: Option<&serde_json::Value>,
    local: &serde_json::Value,
    remote: &serde_json::Value,
) -> serde_json::Value {
    use serde_json::{Map, Value};
    let empty = Map::new();
    let l = local.as_object().unwrap_or(&empty);
    let r = remote.as_object().unwrap_or(&empty);
    let before = base.and_then(Value::as_object);
    let mut output = l.clone();
    let keys: BTreeSet<_> = l.keys().chain(r.keys()).collect();
    for key in keys {
        let (lv, rv) = (l.get(key), r.get(key));
        let bv = before.and_then(|m| m.get(key));
        if lv == rv || rv == bv {
            continue;
        }
        let merged = if lv == bv {
            rv.cloned()
        } else {
            match (lv, rv) {
                (Some(Value::Array(ours)), Some(Value::Array(theirs))) => {
                    let old = bv.and_then(Value::as_array).cloned().unwrap_or_default();
                    let mut list: Vec<Value> = ours
                        .iter()
                        .filter(|c| theirs.contains(c) || !old.contains(c))
                        .cloned()
                        .collect();
                    list.extend(
                        theirs
                            .iter()
                            .filter(|c| !ours.contains(c) && !old.contains(c))
                            .cloned(),
                    );
                    Some(Value::Array(list))
                }
                (Some(Value::Number(a)), Some(Value::Number(b))) if b.as_u64() > a.as_u64() => {
                    rv.cloned()
                }
                _ => lv.cloned(),
            }
        };
        match merged {
            Some(value) => {
                output.insert(key.clone(), value);
            }
            None => {
                output.remove(key);
            }
        }
    }
    Value::Object(output)
}

use crate::notes::COLORS_FILE;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// 同步下载和页面、笔记本信息的保存共用此锁，避免同一文件并发改写。
pub static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// .minipad.json 里每台设备各记各的导航信息：当前页面、阅读/编辑模式，
/// 和笔记文件夹根目录那份里的当前笔记本(notes::Meta 的 book)。
const NAVIGATION: [&str; 3] = ["active", "modes", "book"];

/// 后台网络同步排队执行，防止多个触发器同时改写笔记和同步状态。
pub static RUN_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Serialize, Default)]
pub struct WebdavStatus {
    pub state: String,
    pub last_time: String,
    pub message: String,
    pub history: Vec<String>,
}

static STATUS: std::sync::OnceLock<Mutex<WebdavStatus>> = std::sync::OnceLock::new();

fn status_store() -> &'static Mutex<WebdavStatus> {
    STATUS.get_or_init(|| Mutex::new(WebdavStatus::default()))
}

pub fn status() -> WebdavStatus {
    status_store()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

pub fn update_status(state: &str, message: &str) {
    let mut current = status_store()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    current.state = state.into();
    current.message = message.into();
    if state != "syncing" {
        let time = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
        if matches!(state, "synced" | "conflict") {
            current.last_time = time.clone();
        }
        current.history.insert(0, format!("{time} {message}"));
        current.history.truncate(50);
    }
}

/// 同步记录只含路径、哈希和远程版本信息，绝不储存密码或认证头。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct FileRecord {
    pub hash: String,
    pub etag: Option<String>,
    pub size: Option<u64>,
    pub modified: Option<String>,
    pub base_metadata: Option<serde_json::Value>,
    pub local_size: Option<u64>,
    pub local_modified_ns: Option<u128>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Journal {
    pub files: BTreeMap<String, FileRecord>,
    /// 首次同步失败后沿用最初的选择，防止后续文件改成普通三方比较。
    pub initial_mode: Option<FirstSync>,
}

/// 每个 WebDAV 账号和远程文件夹拥有独立的本地同步状态。
pub fn journal_path(data_dir: &Path, server: &str, user: &str, folder: &str) -> PathBuf {
    let identity = format!("{server}\n{user}\n{folder}");
    let digest = Sha256::digest(identity.as_bytes());
    data_dir.join(format!("webdav-{}.json", hex_digest(&digest)))
}

/// 记录同时绑定本地笔记根目录，换目录时不会误认为大量文件被删除。
pub fn journal_path_for_root(
    data_dir: &Path,
    root: &Path,
    server: &str,
    user: &str,
    folder: &str,
) -> PathBuf {
    let identity = format!(
        "{}\n{}\n{}\n{}",
        server,
        user,
        folder,
        root.to_string_lossy()
    );
    let digest = Sha256::digest(identity.as_bytes());
    data_dir.join(format!("webdav-{}.json", hex_digest(&digest)))
}

pub fn read_journal(path: &Path) -> Result<(Journal, bool), String> {
    match fs::read_to_string(path) {
        Ok(raw) => {
            let journal: Journal = serde_json::from_str(&raw)
                .map_err(|e| format!("同步记录损坏，已停止同步以保护笔记：{e}"))?;
            let first_run = journal.initial_mode.is_some();
            Ok((journal, first_run))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((Journal::default(), true)),
        Err(e) => Err(format!("无法读取同步记录：{e}")),
    }
}

pub fn save_journal(path: &Path, journal: &Journal) -> Result<(), String> {
    let data = serde_json::to_string_pretty(journal).map_err(|e| e.to_string())?;
    crate::notes::write_atomic(path, &data)
}

/// 大小和修改时间均未改变时可以沿用上次的哈希；无法取得时间时重新读取。
fn local_stamp(path: &Path) -> Option<(u64, u128)> {
    let meta = fs::metadata(path).ok()?;
    let nanos = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((meta.len(), nanos))
}

fn stamp_record(root: &Path, path: &str, mut record: FileRecord) -> FileRecord {
    if let Some((size, modified)) = local_stamp(&root.join(path)) {
        record.local_size = Some(size);
        record.local_modified_ns = Some(modified);
    }
    record
}

/// 本机按与 WebDAV 一致的白名单扫描，拒绝符号链接和超出笔记本层级的目录。
#[cfg(test)]
pub fn local_files(root: &Path, images: bool) -> Result<BTreeMap<String, String>, String> {
    local_files_cached(root, images, None)
}

fn local_files_cached(
    root: &Path,
    images: bool,
    journal: Option<&Journal>,
) -> Result<BTreeMap<String, String>, String> {
    fn scan(
        folder: &Path,
        prefix: &str,
        images: bool,
        depth: usize,
        result: &mut BTreeMap<String, String>,
        journal: Option<&Journal>,
    ) -> Result<(), String> {
        for entry in fs::read_dir(folder).map_err(|e| format!("扫描笔记失败：{e}"))? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{}", name)
            };
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            if kind.is_file() && should_sync(&path, images) {
                let old = journal.and_then(|j| j.files.get(&path));
                let hash = match (old, local_stamp(&entry.path())) {
                    (Some(old), Some((size, mtime)))
                        if old.local_size == Some(size) && old.local_modified_ns == Some(mtime) =>
                    {
                        old.hash.clone()
                    }
                    _ => file_hash(&path, &entry.path())
                        .map_err(|e| format!("读取待同步文件「{path}」失败：{e}"))?,
                };
                result.insert(path.clone(), hash);
            } else if kind.is_dir()
                && depth < 2
                && !name.starts_with('.')
                && (depth == 0 || name == "assets" && images)
            {
                scan(&entry.path(), &path, images, depth + 1, result, journal)?;
            }
        }
        Ok(())
    }
    let mut files = BTreeMap::new();
    scan(root, "", images, 0, &mut files, journal)?;
    Ok(files)
}

/// 导航状态属于设备自身，不参加远端对比，也不引发无意义上传。
pub fn content_hash(path: &str, bytes: &[u8]) -> String {
    if path.ends_with(".minipad.json") {
        if let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(bytes) {
            if let Some(meta) = value.as_object_mut() {
                for local in NAVIGATION {
                    meta.remove(local);
                }
                if let Ok(shared) = serde_json::to_vec(&value) {
                    return hex_digest(&Sha256::digest(shared));
                }
            }
        }
    }
    hex_digest(&Sha256::digest(bytes))
}

/// 哈希写成小写十六进制(sha2 0.11 起算出来的结果不能直接用 {:x} 格式化)
pub(crate) fn hex_digest(digest: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// assets 里的图片和附件可能很大(附件最大 200 MB):哈希边读边算,上传、下载也边读边传,
/// 不整个放进内存。页面和笔记本信息很小,照旧整个读
fn streamed(path: &str) -> bool {
    path.rsplit('/').nth(1) == Some("assets")
}

/// 本机文件的内容哈希,和 content_hash 算出来的一样
fn file_hash(path: &str, file: &Path) -> std::io::Result<String> {
    if !streamed(path) {
        return fs::read(file).map(|bytes| content_hash(path, &bytes));
    }
    let mut hasher = Sha256::new();
    let mut file = fs::File::open(file)?;
    let mut buf = vec![0; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_digest(&hasher.finalize()))
}

/// 写进去(或者读出来)的同时算哈希
struct Hashing<T> {
    inner: T,
    hasher: Arc<Mutex<Sha256>>,
}

impl<T: Write> Write for Hashing<T> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hasher.lock().unwrap().update(&buf[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl<T: Read> Read for Hashing<T> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.hasher.lock().unwrap().update(&buf[..n]);
        Ok(n)
    }
}

fn hex(hasher: &Mutex<Sha256>) -> String {
    hex_digest(&hasher.lock().unwrap().clone().finalize())
}

/// 同步时下载大文件用的临时文件夹:笔记文件夹里的 .sync-tmp(点开头,不算笔记本也不同步)。
/// 和笔记在同一个盘,下载完直接改名过去,不会留下半个文件;开始时清掉上次留下的(同步到一半关了程序),结束时整个删掉
const SYNC_TEMP_DIR: &str = ".sync-tmp";

struct SyncTemp {
    dir: PathBuf,
    next: std::cell::Cell<u32>,
}

impl SyncTemp {
    fn new(root: &Path) -> Self {
        let dir = root.join(SYNC_TEMP_DIR);
        let _ = fs::remove_dir_all(&dir);
        Self {
            dir,
            next: std::cell::Cell::new(0),
        }
    }

    fn file(&self) -> Result<PathBuf, String> {
        fs::create_dir_all(&self.dir).map_err(|e| format!("创建同步临时文件夹失败：{e}"))?;
        let n = self.next.get();
        self.next.set(n + 1);
        Ok(self.dir.join(format!("{n}.tmp~")))
    }
}

impl Drop for SyncTemp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

use crate::webdav::{RemoteEntry, WebdavClient};

/// 从网盘下载下来的内容:小文件在内存里,assets 里的在同步临时文件夹里
#[derive(Clone, Debug)]
pub enum Fetched {
    Bytes(Vec<u8>),
    File(PathBuf),
}

#[derive(Clone, Debug)]
pub struct RemoteFile {
    pub entry: RemoteEntry,
    pub hash: String,
    pub downloaded: Option<Fetched>,
}

/// 下载一个文件,返回内容、内容哈希和 ETag。assets 里的边下载边写进临时文件、边算哈希
fn fetch(
    client: &WebdavClient,
    temp: &SyncTemp,
    path: &str,
    size: Option<u64>,
) -> Result<(Fetched, String, Option<String>), String> {
    if !streamed(path) {
        let (bytes, etag) = client.get(path)?;
        let hash = content_hash(path, &bytes);
        return Ok((Fetched::Bytes(bytes), hash, etag));
    }
    let file = temp.file()?;
    let hasher = Arc::new(Mutex::new(Sha256::new()));
    let result = fs::File::create(&file)
        .map_err(|e| format!("创建同步临时文件失败：{e}"))
        .and_then(|out| {
            let mut out = Hashing {
                inner: out,
                hasher: hasher.clone(),
            };
            let etag = client.get_to(path, size, &mut out)?;
            out.inner
                .sync_all()
                .map_err(|e| format!("写入同步临时文件失败：{e}"))?;
            Ok(etag)
        });
    match result {
        Ok(etag) => Ok((Fetched::File(file), hex(&hasher), etag)),
        Err(e) => {
            let _ = fs::remove_file(&file);
            Err(e)
        }
    }
}

fn unchanged_remote(entry: &RemoteEntry, old: &FileRecord) -> bool {
    if let (Some(current), Some(previous)) = (&entry.etag, &old.etag) {
        return current == previous;
    }
    entry.etag.is_none()
        && old.etag.is_none()
        && (entry.size.is_some() || entry.modified.is_some())
        && entry.size == old.size
        && entry.modified == old.modified
}

/// 远端仅逐层请求 Depth:1；ETag 未变时沿用上次的内容哈希。
fn remote_files(
    client: &WebdavClient,
    temp: &SyncTemp,
    images: bool,
    journal: &Journal,
) -> Result<BTreeMap<String, RemoteFile>, String> {
    let mut entries = Vec::new();
    let roots = match client.list("") {
        Ok(entries) => entries,
        Err(message) if message.contains("HTTP 404") => {
            client.mkcol("")?;
            client.list("")?
        }
        Err(message) => return Err(message),
    };
    for (path, entry) in roots {
        if entry.directory {
            let book = path.trim_end_matches('/');
            if book.is_empty() || book.starts_with('.') || book.contains('/') {
                continue;
            }
            for (child, item) in client.list(&path)? {
                if item.directory {
                    if child == format!("{path}assets/") && images {
                        entries.extend(client.list(&child)?);
                    }
                } else {
                    entries.push((child, item));
                }
            }
        } else {
            entries.push((path, entry));
        }
    }
    let mut files = BTreeMap::new();
    for (path, entry) in entries {
        if !should_sync(&path, images) || entry.directory {
            continue;
        }
        let (hash, downloaded) = match journal.files.get(&path) {
            Some(old) if unchanged_remote(&entry, old) => (old.hash.clone(), None),
            _ => {
                let (data, hash, _) = fetch(client, temp, &path, entry.size)?;
                (hash, Some(data))
            }
        };
        files.insert(
            path,
            RemoteFile {
                entry,
                hash,
                downloaded,
            },
        );
    }
    Ok(files)
}

/// 网盘上的内容、内容哈希和 ETag:列目录时下载过就用那份,没有就现在下载
fn remote_content(
    client: &WebdavClient,
    temp: &SyncTemp,
    path: &str,
    remote: &mut RemoteFile,
) -> Result<(Fetched, String, Option<String>), String> {
    match remote.downloaded.take() {
        Some(data) => Ok((data, remote.hash.clone(), remote.entry.etag.clone())),
        None => fetch(client, temp, path, remote.entry.size),
    }
}

/// 网盘上的内容只要是一份小文件(页面、笔记本信息)的时候用
fn bytes_of(data: Fetched) -> Result<Vec<u8>, String> {
    match data {
        Fetched::Bytes(bytes) => Ok(bytes),
        Fetched::File(file) => fs::read(file).map_err(|e| format!("读取同步临时文件失败：{e}")),
    }
}

/// 把下载下来的内容传到网盘上的 path(冲突副本用)
fn put_fetched(client: &WebdavClient, path: &str, data: &Fetched) -> Result<(), String> {
    match data {
        Fetched::Bytes(bytes) => client.put(path, bytes.clone(), None).map(|_| ()),
        Fetched::File(file) => {
            let reader = fs::File::open(file).map_err(|e| format!("读取同步临时文件失败：{e}"))?;
            let len = reader.metadata().map_err(|e| e.to_string())?.len();
            client.put_from(path, reader, len, None).map(|_| ())
        }
    }
}

/// 把下载下来的内容放到本机的 file:小文件原子写入,大文件从临时文件夹改名过去
fn place_fetched(file: &Path, data: &Fetched) -> Result<(), String> {
    match data {
        Fetched::Bytes(bytes) => crate::notes::write_atomic_bytes(file, bytes),
        Fetched::File(temp) => crate::notes::move_into_place(temp, file),
    }
}

/// 把本机的 path(assets 里的大文件)边读边传到网盘,返回 ETag 和真正传上去的内容的哈希、大小
fn put_local_file(
    client: &WebdavClient,
    root: &Path,
    path: &str,
    existing: Option<&RemoteEntry>,
) -> Result<(Option<String>, String, u64), String> {
    let file =
        fs::File::open(root.join(path)).map_err(|e| format!("读取文件「{path}」失败：{e}"))?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let hasher = Arc::new(Mutex::new(Sha256::new()));
    let reader = Hashing {
        inner: file,
        hasher: hasher.clone(),
    };
    let etag = client.put_from(path, reader, len, existing)?;
    Ok((etag, hex(&hasher), len))
}

pub fn remote_hashes(files: &BTreeMap<String, RemoteFile>) -> BTreeMap<String, String> {
    files
        .iter()
        .map(|(path, info)| (path.clone(), info.hash.clone()))
        .collect()
}

#[derive(Clone, Debug)]
pub struct SyncOptions {
    pub images: bool,
    pub first_mode: FirstSync,
    pub conflict_copy: bool,
    pub confirm_deletes: bool,
    pub delete_limit: usize,
    pub delete_divisor: usize,
    /// 页面历史(0.5.14):下载的版本盖掉本机的页面之前先留一份;设置里打开了才留
    pub page_history: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct SyncReport {
    pub uploaded: usize,
    pub downloaded: usize,
    pub deleted: usize,
    pub conflicts: usize,
    pub changed: Vec<String>,
    pub rescan_needed: bool,
}

/// 删除前先进行完整规划，超过保护阈值一律不碰本地或远端文件。
pub fn preview_actions(
    journal: &Journal,
    local: &BTreeMap<String, String>,
    remote: &BTreeMap<String, RemoteFile>,
    mode: FirstSync,
    first: bool,
) -> (Vec<(String, Action)>, usize, usize) {
    let before = journal
        .files
        .iter()
        .map(|(p, record)| (p.clone(), record.hash.clone()))
        .collect::<BTreeMap<_, _>>();
    let distant = remote_hashes(remote);
    let actions = plan(&before, local, &distant, mode, first);
    let deletes = actions
        .iter()
        .filter(|(path, action)| {
            path.ends_with(".md") && matches!(action, Action::DeleteLocal | Action::DeleteRemote)
        })
        .count();
    let pages = local
        .keys()
        .chain(remote.keys())
        .filter(|path| path.ends_with(".md"))
        .collect::<BTreeSet<_>>()
        .len();
    (actions, deletes, pages)
}

/// 只提取用于跨设备同步的 .minipad.json 字段，其余导航信息保留设备本地。
/// 颜色库整份记下，两边都改时作为合并的基准。
fn shared_metadata(path: &str, data: &[u8]) -> Option<serde_json::Value> {
    if path == COLORS_FILE {
        return serde_json::from_slice(data).ok();
    }
    if !path.ends_with(".minipad.json") {
        return None;
    }
    let mut meta = serde_json::from_slice::<serde_json::Value>(data).ok()?;
    let object = meta.as_object_mut()?;
    for key in NAVIGATION {
        object.remove(key);
    }
    Some(meta)
}

fn preserve_navigation(local: &[u8], remote: &[u8]) -> Result<Vec<u8>, String> {
    let Ok(mut incoming) = serde_json::from_slice::<serde_json::Value>(remote) else {
        return Err("远端笔记本信息不是合法 JSON，已停止下载".into());
    };
    let current = serde_json::from_slice::<serde_json::Value>(local).ok();
    if let Some(object) = incoming.as_object_mut() {
        for key in NAVIGATION {
            match current.as_ref().and_then(|v| v.get(key)) {
                Some(value) => {
                    object.insert(key.into(), value.clone());
                }
                None => {
                    object.remove(key);
                }
            }
        }
    } else {
        return Err("远端笔记本信息格式错误，已停止下载".into());
    }
    serde_json::to_vec_pretty(&incoming).map_err(|e| e.to_string())
}

fn check_local(root: &Path, path: &str, expected: Option<&str>) -> Result<Vec<u8>, String> {
    let file = root.join(path);
    let bytes = match fs::read(file) {
        Ok(_) if expected.is_none() => {
            return Err(format!("「{path}」在扫描后新建，拒绝覆盖"));
        }
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && expected.is_none() => Vec::new(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("「{path}」在扫描后被删除，留到下一轮同步"));
        }
        Err(e) => return Err(format!("重新读取文件「{path}」失败：{e}")),
    };
    if expected.is_some() && Some(content_hash(path, &bytes).as_str()) != expected {
        return Err(format!("「{path}」在扫描后被修改，留到下一轮同步"));
    }
    Ok(bytes)
}

/// 和 check_local 一样核对本机文件还是不是扫描时的样子,但不把内容读进内存(assets 里的边读边算哈希)
fn local_unchanged(root: &Path, path: &str, expected: Option<&str>) -> Result<(), String> {
    let file = root.join(path);
    let Some(expected) = expected else {
        return match fs::metadata(&file) {
            Ok(_) => Err(format!("「{path}」在扫描后新建，拒绝覆盖")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("重新读取文件「{path}」失败：{e}")),
        };
    };
    match file_hash(path, &file) {
        Ok(hash) if hash == expected => Ok(()),
        Ok(_) => Err(format!("「{path}」在扫描后被修改，留到下一轮同步")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err(format!("「{path}」在扫描后被删除，留到下一轮同步"))
        }
        Err(e) => Err(format!("重新读取文件「{path}」失败：{e}")),
    }
}

fn ensure_parent(client: &WebdavClient, path: &str) -> Result<(), String> {
    let parts: Vec<&str> = path.split('/').collect();
    let mut dir = String::new();
    for part in parts.iter().take(parts.len().saturating_sub(1)) {
        dir.push_str(part);
        dir.push('/');
        client.mkcol(&dir)?;
    }
    Ok(())
}

fn unique_conflict_path(root: &Path, path: &str) -> Result<String, String> {
    let (folder, name) = match path.rsplit_once('/') {
        Some((folder, name)) => (format!("{folder}/"), name),
        None => (String::new(), path),
    };
    let (stem, ext) = name.rsplit_once('.').ok_or("文件名无扩展名")?;
    let stamp = chrono::Local::now().format("%Y-%m-%d %H.%M").to_string();
    for attempt in 0..100 {
        let extra = if attempt == 0 {
            String::new()
        } else {
            format!(" ({attempt})")
        };
        let candidate = format!(
            "{}{}{}.{}",
            folder,
            crate::notes::conflict_name(stem, &stamp),
            extra,
            ext
        );
        if !root.join(&candidate).exists() {
            return Ok(candidate);
        }
    }
    Err("冲突副本名称已用尽，取消覆盖".into())
}

/// 同步路径对应的笔记本和页面名("工作/周报.md" → ("工作", "周报"));不是 .md 的返回 None
fn page_of(path: &str) -> Option<(&str, &str)> {
    let (book, filename) = path.rsplit_once('/').unwrap_or(("", path));
    Some((book, filename.strip_suffix(".md")?))
}

/// 回收站保留文件内容；Markdown 使用现有的页面回收站格式。
fn local_trash(root: &Path, path: &str) -> Result<(), String> {
    if path.ends_with(".md") {
        let (book, filename) = path.rsplit_once('/').unwrap_or(("", path));
        let name = filename.strip_suffix(".md").ok_or("页面格式错误")?;
        return crate::notes::move_to_trash(root, book, name);
    }
    let target = root.join(path);
    if !target.exists() {
        return Ok(());
    }
    let stamp = chrono::Utc::now().timestamp();
    let (folder, filename) = path.rsplit_once('/').unwrap_or(("", path));
    let (stem, ext) = filename.rsplit_once('.').unwrap_or((filename, ""));
    let base = root.join(".trash").join(".webdav").join(folder);
    fs::create_dir_all(&base).map_err(|e| format!("创建同步回收站失败：{e}"))?;
    for attempt in 0..100 {
        let suffix = if attempt == 0 {
            String::new()
        } else {
            format!(" ({})", attempt + 1)
        };
        let saved = if ext.is_empty() {
            format!("{stem}.{stamp}{suffix}")
        } else {
            format!("{stem}.{stamp}{suffix}.{ext}")
        };
        let dest = base.join(saved);
        if !dest.exists() {
            return fs::rename(target, dest).map_err(|e| format!("移动文件到回收站失败：{e}"));
        }
    }
    Err("同步回收站存在大量重名文件，请先整理".into())
}

/// 同一字段被双端修改时先在本机留下远端元数据完整副本，再使用本机版本。
fn backup_metadata_conflict(root: &Path, path: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    let stamp = chrono::Utc::now().timestamp();
    let folder = path.rsplit_once('/').map(|(book, _)| book).unwrap_or("");
    let archive = root.join(".trash").join(".webdav").join(folder);
    fs::create_dir_all(&archive).map_err(|e| e.to_string())?;
    for attempt in 0..100 {
        let name = if attempt == 0 {
            format!(".minipad.{stamp}.json")
        } else {
            format!(".minipad.{stamp} ({}).json", attempt + 1)
        };
        let saved = archive.join(name);
        if !saved.exists() {
            crate::notes::write_atomic_bytes(&saved, bytes)?;
            return Ok(saved);
        }
    }
    Err("同步元数据冲突副本过多，请先整理回收站".into())
}

fn record_for(
    path: &str,
    bytes: &[u8],
    etag: Option<String>,
    size: Option<u64>,
    modified: Option<String>,
) -> FileRecord {
    FileRecord {
        hash: content_hash(path, bytes),
        etag,
        size,
        modified,
        base_metadata: shared_metadata(path, bytes),
        local_size: None,
        local_modified_ns: None,
    }
}

/// PUT 成功后记录远端版本；如果本机这时已变，下一轮必须重新读取本地。
fn finish_upload(
    root: &Path,
    path: &str,
    scanned_hash: &str,
    original: &[u8],
    uploaded: &[u8],
    etag: Option<String>,
) -> Result<(FileRecord, bool, bool), String> {
    let _lock = WRITE_LOCK.lock().map_err(|e| e.to_string())?;
    let replaced = uploaded != original;
    match check_local(root, path, Some(scanned_hash)) {
        Ok(_) => {
            if replaced {
                crate::notes::write_atomic_bytes(&root.join(path), uploaded)?;
            }
            let record = record_for(path, uploaded, etag, Some(uploaded.len() as u64), None);
            Ok((stamp_record(root, path, record), false, replaced))
        }
        // 合并后的笔记本信息没能写回本机：以合并前的本机内容为基准、不记 ETag，
        // 下一轮重新读取网盘再合并，网盘那边改的字段不会被本机的新版本盖掉。
        Err(message) if message.contains("在扫描后") && replaced => {
            Ok((record_for(path, original, None, None, None), true, false))
        }
        Err(message) if message.contains("在扫描后") => Ok((
            record_for(path, uploaded, etag, Some(uploaded.len() as u64), None),
            true,
            false,
        )),
        Err(message) => Err(message),
    }
}

/// 别的设备删掉了整个笔记本:这边的页面按同步删完以后,笔记本里一页都没有了才把文件夹移进回收站,返回移了没有。
/// 看里面还有没有页面和移走要在同一把写锁里(0.5.16):不然刚看完正好在这个笔记本里新建一页,新页面会跟着进回收站
fn trash_emptied_book(root: &Path, book: &str) -> Result<bool, String> {
    let _lock = WRITE_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = root.join(book);
    if !dir.is_dir()
        || fs::read_dir(&dir).map_err(|e| e.to_string())?.any(|entry| {
            entry.is_ok_and(|e| {
                e.file_type().is_ok_and(|t| {
                    t.is_file() && e.path().extension().is_some_and(|ext| ext == "md")
                })
            })
        })
    {
        return Ok(false);
    }
    crate::notes::delete_book(root, book)?;
    Ok(true)
}

/// WebDAV 在后台线程调用，所有远程冲突用条件请求保护，所有本地修改用写锁和扫描后复查保护。
pub fn sync_once(
    client: &WebdavClient,
    root: &Path,
    journal_file: &Path,
    options: &SyncOptions,
    backup_first: impl FnOnce() -> Result<(), String>,
) -> Result<SyncReport, String> {
    let (mut journal, first) = read_journal(journal_file)?;
    let previous_books: BTreeSet<String> = journal
        .files
        .keys()
        .filter_map(|p| p.split_once('/').map(|(book, _)| book.to_string()))
        .filter(|book| book != "assets")
        .collect();
    let mode = journal.initial_mode.unwrap_or(options.first_mode);
    let local = local_files_cached(root, options.images, Some(&journal))?;
    let temp = SyncTemp::new(root);
    let mut remote = remote_files(client, &temp, options.images, &journal)?;
    let (actions, deletes, total) = preview_actions(&journal, &local, &remote, mode, first);
    if !options.confirm_deletes
        && deletion_needs_confirmation_with(
            deletes,
            total,
            options.delete_limit,
            options.delete_divisor,
        )
    {
        let local_count = actions
            .iter()
            .filter(|(p, a)| p.ends_with(".md") && *a == Action::DeleteLocal)
            .count();
        let remote_count = actions
            .iter()
            .filter(|(p, a)| p.ends_with(".md") && *a == Action::DeleteRemote)
            .count();
        return Err(format!(
            "WEB_DAV_CONFIRM_DELETE:{deletes}:{total}:{local_count}:{remote_count}"
        ));
    }
    if first {
        backup_first()?;
        journal.initial_mode = Some(mode);
        save_journal(journal_file, &journal)?;
    }
    let mut report = SyncReport::default();
    // 保存与网络同步可能同时发生；文件变化只跳过当前项。
    macro_rules! checked_local {
        ($path:expr, $expected:expr) => {
            match check_local(root, $path, $expected) {
                Ok(bytes) => bytes,
                Err(message) if message.contains("在扫描后") => {
                    report.rescan_needed = true;
                    continue;
                }
                Err(message) => return Err(message),
            }
        };
    }
    // 同上,只核对、不读内容
    macro_rules! unchanged_local {
        ($path:expr, $expected:expr) => {
            match local_unchanged(root, $path, $expected) {
                Ok(()) => {}
                Err(message) if message.contains("在扫描后") => {
                    report.rescan_needed = true;
                    continue;
                }
                Err(message) => return Err(message),
            }
        };
    }
    let mut created_dirs: BTreeSet<String> = remote
        .keys()
        .filter_map(|path| path.rsplit_once('/').map(|(folder, _)| folder.to_string()))
        .collect();
    for (path, action) in actions {
        let local_hash = local.get(&path).map(String::as_str);
        let mut remote_file = remote.get_mut(&path);
        let prior = journal.files.get(&path).cloned();
        match action {
            Action::Skip => {
                if let Some(info) = remote_file {
                    if let Some(hash) = local_hash {
                        let cached_stamp = prior
                            .as_ref()
                            .and_then(|old| old.local_size.zip(old.local_modified_ns));
                        let stamp_at_action = local_stamp(&root.join(&path));
                        let record = if cached_stamp.is_some() && cached_stamp == stamp_at_action {
                            let mut old = prior.clone().unwrap();
                            old.hash = hash.to_string();
                            old.etag = info.entry.etag.clone();
                            old.size = info.entry.size;
                            old.modified = info.entry.modified.clone();
                            old
                        } else {
                            let record = if streamed(&path) {
                                unchanged_local!(&path, Some(hash));
                                FileRecord {
                                    hash: hash.to_string(),
                                    etag: info.entry.etag.clone(),
                                    size: info.entry.size,
                                    modified: info.entry.modified.clone(),
                                    ..FileRecord::default()
                                }
                            } else {
                                let local_data = checked_local!(&path, Some(hash));
                                record_for(
                                    &path,
                                    &local_data,
                                    info.entry.etag.clone(),
                                    info.entry.size,
                                    info.entry.modified.clone(),
                                )
                            };
                            if local_stamp(&root.join(&path)) != stamp_at_action {
                                report.rescan_needed = true;
                                continue;
                            }
                            stamp_record(root, &path, record)
                        };
                        journal.files.insert(path.clone(), record);
                    }
                } else {
                    journal.files.remove(&path);
                }
            }
            Action::Upload | Action::Conflict => {
                let hash = local_hash.ok_or("上传时文件已不存在")?;
                // assets 里的大文件不读进内存:这里只看还在不在,传的时候边读边传、边算哈希(见下面)
                let local_data = if streamed(&path) {
                    if !root.join(&path).is_file() {
                        report.rescan_needed = true;
                        continue;
                    }
                    Vec::new()
                } else {
                    checked_local!(&path, Some(hash))
                };
                let mut upload = local_data.clone();
                if first && mode == FirstSync::Local && action == Action::Upload {
                    if let Some(previous) = remote_file.as_deref_mut() {
                        let (_, old_hash, _) = remote_content(client, &temp, &path, previous)?;
                        if old_hash != previous.hash {
                            return Err(format!("「{path}」在同步期间再次修改，请重试"));
                        }
                        client.mkcol(".trash/")?;
                        let stamp = chrono::Utc::now().timestamp_millis();
                        let filename = path.replace('/', "_");
                        let destination = match filename.rsplit_once('.') {
                            Some((stem, ext)) => format!(".trash/{stem}.{stamp}.{ext}"),
                            None => format!(".trash/{filename}.{stamp}"),
                        };
                        client.move_file(&path, &destination, &previous.entry)?;
                    }
                }
                if action == Action::Conflict {
                    let previous = remote_file.as_deref_mut().ok_or("冲突时远端文件不存在")?;
                    let (remote_data, remote_hash, _) =
                        remote_content(client, &temp, &path, previous)?;
                    if remote_hash != previous.hash {
                        return Err(format!("「{path}」在同步期间再次修改，请重试"));
                    }
                    if path.ends_with(".minipad.json") {
                        let remote_data = bytes_of(remote_data)?;
                        let ours: serde_json::Value = serde_json::from_slice(&local_data)
                            .map_err(|_| "本地笔记本信息 JSON 损坏")?;
                        let theirs: serde_json::Value = serde_json::from_slice(&remote_data)
                            .map_err(|_| "远端笔记本信息 JSON 损坏")?;
                        let base = journal
                            .files
                            .get(&path)
                            .and_then(|entry| entry.base_metadata.as_ref());
                        match merge_metadata(base, &ours, &theirs) {
                            Ok((merged, conflicts)) => {
                                upload = serde_json::to_vec_pretty(&merged)
                                    .map_err(|e| e.to_string())?;
                                if !conflicts.is_empty() && options.conflict_copy {
                                    backup_metadata_conflict(root, &path, &remote_data)?;
                                    report.conflicts += 1;
                                    report.changed.push(path.clone());
                                }
                            }
                            Err(_) if options.conflict_copy => {
                                backup_metadata_conflict(root, &path, &remote_data)?;
                                report.conflicts += 1;
                            }
                            Err(_) => {}
                        }
                    } else if path == COLORS_FILE {
                        let remote_data = bytes_of(remote_data)?;
                        let parse = |bytes: &[u8]| {
                            serde_json::from_slice::<serde_json::Value>(bytes)
                                .ok()
                                .filter(serde_json::Value::is_object)
                        };
                        let base = journal
                            .files
                            .get(&path)
                            .and_then(|entry| entry.base_metadata.as_ref());
                        match (parse(&local_data), parse(&remote_data)) {
                            (Some(ours), Some(theirs)) => {
                                upload =
                                    serde_json::to_vec_pretty(&merge_colors(base, &ours, &theirs))
                                        .map_err(|e| e.to_string())?;
                            }
                            (None, Some(_)) => upload = remote_data.clone(),
                            // 网盘那份读不出来：用本机的覆盖
                            _ => {}
                        }
                    } else if options.conflict_copy {
                        let conflict = unique_conflict_path(root, &path)?;
                        ensure_parent(client, &conflict)?;
                        put_fetched(client, &conflict, &remote_data)?;
                        {
                            let _lock = WRITE_LOCK.lock().map_err(|e| e.to_string())?;
                            if root.join(&conflict).exists() {
                                return Err("冲突副本重名，停止覆盖".into());
                            }
                            place_fetched(&root.join(&conflict), &remote_data)?;
                        }
                        report.changed.push(conflict);
                        report.conflicts += 1;
                    }
                }
                if created_dirs.insert(
                    path.rsplit_once('/')
                        .map(|(p, _)| p)
                        .unwrap_or("")
                        .to_string(),
                ) {
                    ensure_parent(client, &path)?;
                }
                // 只有真实存在的远端文件才允许 If-Match/If-Unmodified-Since。
                let existing = if first && mode == FirstSync::Local {
                    None
                } else {
                    remote_file.as_deref().map(|f| &f.entry)
                };
                if streamed(&path) {
                    let file = root.join(&path);
                    let before = local_stamp(&file);
                    let (etag, sent, len) = put_local_file(client, root, &path, existing)?;
                    // 记下的是真正传上去的那份;传的时候文件变了(和扫描时不一样,或者传完大小、时间变了)
                    // 就不记本机的大小和时间,下一轮重新算哈希
                    let record = FileRecord {
                        hash: sent.clone(),
                        etag,
                        size: Some(len),
                        ..FileRecord::default()
                    };
                    let _lock = WRITE_LOCK.lock().map_err(|e| e.to_string())?;
                    if sent == hash && before.is_some() && local_stamp(&file) == before {
                        journal
                            .files
                            .insert(path.clone(), stamp_record(root, &path, record));
                    } else {
                        report.rescan_needed = true;
                        journal.files.insert(path.clone(), record);
                    }
                } else {
                    let etag = client.put(&path, upload.clone(), existing)?;
                    let (record, needs_rescan, replaced) =
                        finish_upload(root, &path, hash, &local_data, &upload, etag)?;
                    if needs_rescan {
                        report.rescan_needed = true;
                    }
                    if replaced {
                        report.changed.push(path.clone());
                    }
                    journal.files.insert(path.clone(), record);
                }
                report.uploaded += 1;
            }
            Action::Download => {
                let info = remote_file.ok_or("下载时远端文件不存在")?;
                let (received, received_hash, etag) = remote_content(client, &temp, &path, info)?;
                if received_hash != info.hash {
                    return Err(format!("「{path}」在下载期间变化，稍后重试"));
                }
                let etag = etag.or_else(|| info.entry.etag.clone());
                let _lock = WRITE_LOCK.lock().map_err(|e| e.to_string())?;
                let record = match received {
                    Fetched::Bytes(received) => {
                        let current = checked_local!(&path, local_hash);
                        let bytes = if path.ends_with(".minipad.json") && local_hash.is_some() {
                            preserve_navigation(&current, &received)?
                        } else {
                            received
                        };
                        if first && mode == FirstSync::Remote && local_hash.is_some() {
                            local_trash(root, &path)?;
                        } else if options.page_history && local_hash.is_some() {
                            // 页面历史(0.5.14):网盘上的版本盖掉本机的页面之前,和平常保存一样先把本机的留一份
                            if let Some((book, name)) = page_of(&path) {
                                crate::notes::keep_page_history(root, book, name, &current);
                            }
                        } else if local_hash.is_none() && prior.is_none() {
                            // 这台设备上从没有过的页面:同名的历史版本是在应用外面删掉的旧页面留下的,不接手(0.5.16)
                            if let Some((book, name)) = page_of(&path) {
                                crate::notes::drop_page_history(root, book, name);
                            }
                        }
                        crate::notes::write_atomic_bytes(&root.join(&path), &bytes)?;
                        record_for(
                            &path,
                            &bytes,
                            etag,
                            info.entry.size,
                            info.entry.modified.clone(),
                        )
                    }
                    // assets 里的大文件:下载好的临时文件直接改名过去
                    Fetched::File(file) => {
                        unchanged_local!(&path, local_hash);
                        if first && mode == FirstSync::Remote && local_hash.is_some() {
                            local_trash(root, &path)?;
                        }
                        crate::notes::move_into_place(&file, &root.join(&path))?;
                        FileRecord {
                            hash: received_hash,
                            etag,
                            size: info.entry.size,
                            modified: info.entry.modified.clone(),
                            ..FileRecord::default()
                        }
                    }
                };
                journal
                    .files
                    .insert(path.clone(), stamp_record(root, &path, record));
                report.changed.push(path.clone());
                report.downloaded += 1;
            }
            Action::DeleteLocal => {
                let _lock = WRITE_LOCK.lock().map_err(|e| e.to_string())?;
                unchanged_local!(&path, local_hash);
                local_trash(root, &path)?;
                journal.files.remove(&path);
                report.changed.push(path.clone());
                report.deleted += 1;
            }
            Action::DeleteRemote => {
                let info = remote_file.ok_or("远端文件已不存在")?;
                unchanged_local!(&path, None);
                let (_, remote_hash, _) = remote_content(client, &temp, &path, info)?;
                if remote_hash != info.hash {
                    return Err(format!("「{path}」在删除前已被别处修改，停止删除"));
                }
                client.mkcol(".trash/")?;
                let id = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_err(|e| e.to_string())?
                    .as_nanos();
                let filename = path.replace('/', "_");
                let destination = match filename.rsplit_once('.') {
                    Some((stem, ext)) => format!(".trash/{stem}.{id}.{ext}"),
                    None => format!(".trash/{filename}.{id}"),
                };
                client.move_file(&path, &destination, &info.entry)?;
                journal.files.remove(&path);
                report.deleted += 1;
            }
        }
        if action != Action::Skip || prior.as_ref() != journal.files.get(&path) {
            save_journal(journal_file, &journal)?;
        }
    }
    if !first && !report.rescan_needed {
        for book in previous_books {
            let prefix = format!("{book}/");
            if remote.keys().any(|path| path.starts_with(&prefix))
                || journal.files.keys().any(|path| path.starts_with(&prefix))
            {
                continue;
            }
            if trash_emptied_book(root, &book)? {
                report.changed.push(format!("{book}/"));
            }
        }
    }
    if first {
        // 首次优先模式只应用一轮；补扫时按普通三方比较保留新页面。
        journal.initial_mode = None;
        save_journal(journal_file, &journal)?;
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_version_is_reused_only_when_etag_or_fallback_matches() {
        let old = FileRecord {
            hash: "hash".into(),
            etag: Some("v1".into()),
            size: Some(12),
            modified: Some("Mon".into()),
            base_metadata: None,
            ..FileRecord::default()
        };
        let mut entry = RemoteEntry {
            href: "/notes/a.md".into(),
            etag: Some("v1".into()),
            size: Some(12),
            modified: Some("Tue".into()),
            directory: false,
        };
        assert!(unchanged_remote(&entry, &old));
        entry.etag = Some("v2".into());
        assert!(!unchanged_remote(&entry, &old));
        entry.etag = None;
        assert!(!unchanged_remote(&entry, &old));
        let old_no_etag = FileRecord { etag: None, ..old };
        entry.modified = Some("Mon".into());
        assert!(unchanged_remote(&entry, &old_no_etag));
    }

    #[test]
    fn journals_are_isolated_and_corruption_never_resets_deletion_history() {
        let root = crate::notes::temp_dir("webdav-journal");
        let a = journal_path(&root, "https://one.example", "me", "/MinipadNext/");
        let b = journal_path(&root, "https://one.example", "other", "/MinipadNext/");
        assert_ne!(a, b);
        assert!(read_journal(&a).unwrap().1);
        let journal = Journal {
            files: BTreeMap::from([(
                "页面.md".into(),
                FileRecord {
                    hash: "abc".into(),
                    ..FileRecord::default()
                },
            )]),
            initial_mode: None,
        };
        save_journal(&a, &journal).unwrap();
        assert_eq!(read_journal(&a).unwrap().0.files, journal.files);
        fs::write(&a, "not json").unwrap();
        assert!(read_journal(&a).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn changing_notes_root_starts_a_new_sync_history() {
        let root = crate::notes::temp_dir("webdav-roots");
        let a = journal_path_for_root(
            &root,
            &root.join("notes-a"),
            "https://one.example",
            "me",
            "/",
        );
        let b = journal_path_for_root(
            &root,
            &root.join("notes-b"),
            "https://one.example",
            "me",
            "/",
        );
        save_journal(&a, &Journal::default()).unwrap();
        assert_ne!(a, b);
        assert!(read_journal(&b).unwrap().1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn upload_completed_after_local_edit_is_next_planned_as_upload() {
        let root = crate::notes::temp_dir("webdav-upload-rebase");
        let original = b"before";
        let uploaded = b"before";
        let newer = b"edited while uploading";
        fs::write(root.join("page.md"), original).unwrap();
        let hash = content_hash("page.md", original);
        fs::write(root.join("page.md"), newer).unwrap();
        let (record, rescan, replaced) = finish_upload(
            &root,
            "page.md",
            &hash,
            original,
            uploaded,
            Some("new-etag".into()),
        )
        .unwrap();
        assert!(rescan);
        assert!(!replaced);
        assert_eq!(record.hash, hash);
        assert_eq!(record.etag.as_deref(), Some("new-etag"));
        assert_eq!(record.local_size, None);
        assert_eq!(record.local_modified_ns, None);
        assert_eq!(
            decide(
                Some(&record.hash),
                Some(&content_hash("page.md", newer)),
                Some(&record.hash),
            ),
            Action::Upload
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn merged_metadata_not_written_back_keeps_remote_changes_for_next_merge() {
        use serde_json::json;
        let root = crate::notes::temp_dir("webdav-upload-merged-meta");
        let path = ".minipad.json";
        let original = br#"{"order":["a","b"],"icon":"book"}"#;
        let merged = br#"{"order":["a","b"],"icon":"star"}"#;
        let newer = br#"{"order":["a","b","c"],"icon":"book"}"#;
        fs::write(root.join(path), newer).unwrap();
        let (record, rescan, replaced) = finish_upload(
            &root,
            path,
            &content_hash(path, original),
            original,
            merged,
            Some("merged-etag".into()),
        )
        .unwrap();
        assert!(rescan);
        assert!(!replaced);
        assert_eq!(fs::read(root.join(path)).unwrap(), newer);
        assert_eq!(record.hash, content_hash(path, original));
        assert_eq!(record.etag, None);
        let entry = RemoteEntry {
            href: "/notes/.minipad.json".into(),
            etag: Some("merged-etag".into()),
            size: Some(merged.len() as u64),
            modified: None,
            directory: false,
        };
        assert!(!unchanged_remote(&entry, &record));
        assert_eq!(
            decide(
                Some(&record.hash),
                Some(&content_hash(path, newer)),
                Some(&content_hash(path, merged)),
            ),
            Action::Conflict
        );
        let ours: serde_json::Value = serde_json::from_slice(newer).unwrap();
        let theirs: serde_json::Value = serde_json::from_slice(merged).unwrap();
        let (result, conflicts) =
            merge_metadata(record.base_metadata.as_ref(), &ours, &theirs).unwrap();
        assert!(conflicts.is_empty());
        assert_eq!(result, json!({"order":["a","b","c"],"icon":"star"}));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn upload_must_recheck_local_contents_before_recording_completion() {
        let root = crate::notes::temp_dir("webdav-upload-race");
        let path = root.join("test.md");
        fs::write(&path, "同步前内容").unwrap();
        let original = content_hash("test.md", &fs::read(&path).unwrap());
        assert!(check_local(&root, "test.md", Some(&original)).is_ok());
        // 远端上传期间，编辑器可能把页面更新为另一个版本。
        fs::write(&path, "上传途中修改").unwrap();
        assert!(check_local(&root, "test.md", Some(&original))
            .unwrap_err()
            .contains("在扫描后被修改"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn emptied_notebook_waits_for_a_page_being_created_in_it() {
        let root = crate::notes::temp_dir("webdav-emptied-book");
        let dir = root.join("工作");
        fs::create_dir_all(&dir).unwrap();
        // 新建页面拿着写锁的时候同步来清这个空笔记本:要等新建完再看,看到新页面就不清
        let creating = WRITE_LOCK.lock().unwrap();
        let cleanup = {
            let root = root.clone();
            std::thread::spawn(move || trash_emptied_book(&root, "工作"))
        };
        std::thread::sleep(std::time::Duration::from_millis(200));
        let waited = !cleanup.is_finished();
        let created = crate::notes::create_note(&dir, "新页面");
        // 先放开写锁再判断:判断失败时不把写锁弄坏,别的测试照常跑
        drop(creating);
        assert!(waited, "清理没等写锁");
        assert_eq!(created, Ok("新页面".into()));
        assert_eq!(cleanup.join().unwrap(), Ok(false));
        assert!(dir.join("新页面.md").exists());
        assert!(crate::notes::list_trash(&root).unwrap().is_empty());
        // 真的一页都没有了才移进回收站
        fs::remove_file(dir.join("新页面.md")).unwrap();
        assert_eq!(trash_emptied_book(&root, "工作"), Ok(true));
        assert!(!dir.exists());
        assert_eq!(crate::notes::list_trash(&root).unwrap().len(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unchanged_local_snapshot_uses_journal_hash() {
        let root = crate::notes::temp_dir("webdav-cache");
        let path = root.join("note.md");
        fs::write(&path, b"initial").unwrap();
        let (size, mtime) = local_stamp(&path).unwrap();
        let journal = Journal {
            files: BTreeMap::from([(
                "note.md".into(),
                FileRecord {
                    hash: "cached-content-hash".into(),
                    local_size: Some(size),
                    local_modified_ns: Some(mtime),
                    ..FileRecord::default()
                },
            )]),
            ..Journal::default()
        };
        assert_eq!(
            local_files_cached(&root, false, Some(&journal)).unwrap()["note.md"],
            "cached-content-hash"
        );
        fs::write(&path, b"changed content has a different length").unwrap();
        assert_ne!(
            local_files_cached(&root, false, Some(&journal)).unwrap()["note.md"],
            "cached-content-hash"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_thousand_unchanged_pages_reuse_hashes_without_reading_contents() {
        let root = crate::notes::temp_dir("webdav-thousand-pages");
        let mut records = BTreeMap::new();
        for i in 0..1000 {
            let name = format!("note-{i:04}.md");
            let file = root.join(&name);
            fs::write(&file, b"content").unwrap();
            let (size, modified) = local_stamp(&file).unwrap();
            records.insert(
                name,
                FileRecord {
                    hash: "cached".into(),
                    local_size: Some(size),
                    local_modified_ns: Some(modified),
                    ..FileRecord::default()
                },
            );
        }
        let journal = Journal {
            files: records,
            ..Journal::default()
        };
        let found = local_files_cached(&root, false, Some(&journal)).unwrap();
        assert_eq!(found.len(), 1000);
        assert!(found.values().all(|hash| hash == "cached"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn local_scanning_excludes_trash_temporary_and_optional_images() {
        let root = crate::notes::temp_dir("webdav-files");
        fs::write(root.join("主页.md"), "hello").unwrap();
        fs::create_dir_all(root.join("工作/assets")).unwrap();
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::write(root.join("assets/默认笔记本 图片.png"), b"default-image").unwrap();
        fs::create_dir_all(root.join(".trash")).unwrap();
        fs::write(root.join(".trash/已删除.md"), "deleted").unwrap();
        fs::write(root.join("工作/页面.md"), "note").unwrap();
        fs::write(root.join("工作/assets/photo.png"), b"image").unwrap();
        fs::create_dir_all(root.join("工作/.history/页面")).unwrap();
        fs::write(root.join("工作/.history/页面/20261221-000000-01.md"), "old").unwrap();
        let normal = local_files(&root, false).unwrap();
        assert_eq!(normal.len(), 2);
        assert!(!normal.contains_key("工作/assets/photo.png"));
        assert!(!normal.contains_key("assets/默认笔记本 图片.png"));
        let with_images = local_files(&root, true).unwrap();
        assert_eq!(with_images.len(), 4);
        assert!(with_images.contains_key("assets/默认笔记本 图片.png"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn big_files_in_assets_are_hashed_while_reading_and_temp_files_never_sync() {
        let root = crate::notes::temp_dir("webdav-streamed");
        fs::create_dir_all(root.join("工作/assets")).unwrap();
        let big: Vec<u8> = (0..3_000_000u32).map(|i| (i * 7 % 251) as u8).collect();
        fs::write(root.join("工作/assets/录像.mp4"), &big).unwrap();
        fs::write(root.join("工作/页.md"), "[📎 录像.mp4](assets/录像.mp4)").unwrap();
        assert!(streamed("工作/assets/录像.mp4") && streamed("assets/图.png"));
        assert!(!streamed("工作/页.md") && !streamed("工作/.minipad.json") && !streamed("assets"));
        // 边读边算的哈希和整个读进来算的一样
        let files = local_files(&root, true).unwrap();
        assert_eq!(
            files["工作/assets/录像.mp4"],
            content_hash("工作/assets/录像.mp4", &big)
        );
        assert!(local_unchanged(
            &root,
            "工作/assets/录像.mp4",
            Some(&content_hash("x", &big))
        )
        .is_ok());
        assert!(local_unchanged(&root, "工作/assets/录像.mp4", Some("0"))
            .unwrap_err()
            .contains("在扫描后被修改"));
        assert!(local_unchanged(&root, "工作/assets/录像.mp4", None)
            .unwrap_err()
            .contains("在扫描后新建"));
        assert!(local_unchanged(&root, "工作/assets/没有.mp4", None).is_ok());
        // 同步临时文件夹:上次留下的开始时清掉,不算要同步的文件,用完整个删掉
        fs::create_dir_all(root.join(SYNC_TEMP_DIR)).unwrap();
        fs::write(root.join(SYNC_TEMP_DIR).join("0.tmp~"), b"left over").unwrap();
        let temp = SyncTemp::new(&root);
        assert!(!root.join(SYNC_TEMP_DIR).exists());
        let file = temp.file().unwrap();
        fs::write(&file, b"downloaded").unwrap();
        assert_ne!(temp.file().unwrap(), file);
        assert_eq!(local_files(&root, true).unwrap().len(), 2);
        crate::notes::move_into_place(&file, &root.join("工作/assets/下载.bin")).unwrap();
        assert_eq!(
            fs::read(root.join("工作/assets/下载.bin")).unwrap(),
            b"downloaded"
        );
        assert!(!file.exists());
        drop(temp);
        assert!(!root.join(SYNC_TEMP_DIR).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn simultaneous_metadata_edits_are_preserved_in_local_trash() {
        let root = crate::notes::temp_dir("webdav-metadata-conflict");
        let remote = r#"{"order":["远端"],"active":"a"}"#.as_bytes();
        let stored = backup_metadata_conflict(&root, ".minipad.json", remote).unwrap();
        assert_eq!(fs::read(stored).unwrap(), remote);
        let base = serde_json::json!({"order": ["旧"]});
        let local = serde_json::json!({"order": ["本机"]});
        let theirs = serde_json::json!({"order": ["远端"]});
        assert_eq!(
            merge_metadata(Some(&base), &local, &theirs).unwrap().1,
            vec!["order".to_string()]
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn conflicting_order_keeps_unrelated_remote_changes() {
        use serde_json::json;
        let base = json!({"order":["旧"], "icon":"book", "pinned":[]});
        let ours = json!({"order":["本地"], "icon":"book", "pinned":["重要"]});
        let theirs = json!({"order":["远端"], "icon":"star", "pinned":[]});
        let (merged, conflicts) = merge_metadata(Some(&base), &ours, &theirs).unwrap();
        assert_eq!(conflicts, vec!["order".to_string()]);
        assert_eq!(merged["order"], json!(["本地"]));
        assert_eq!(merged["icon"], "star");
        assert_eq!(merged["pinned"], json!(["重要"]));
    }

    #[test]
    fn page_navigation_changes_do_not_change_metadata_hash() {
        let a = r#"{"active":"页1","order":["页1"],"modes":{"页1":"edit"}}"#.as_bytes();
        let b = r#"{"active":"页2","order":["页1"],"modes":{"页1":"view"}}"#.as_bytes();
        assert_eq!(
            content_hash(".minipad.json", a),
            content_hash(".minipad.json", b)
        );
        assert_ne!(content_hash("页.md", a), content_hash("页.md", b));
    }

    #[test]
    fn three_way_table() {
        use Action::*;
        let cases = [
            (Some("a"), Some("a"), Some("a"), Skip),
            (Some("a"), Some("b"), Some("a"), Upload),
            (Some("a"), Some("a"), Some("b"), Download),
            (Some("a"), Some("b"), Some("b"), Skip),
            (Some("a"), Some("b"), Some("c"), Conflict),
            (None, Some("a"), None, Upload),
            (None, None, Some("a"), Download),
            (Some("a"), None, Some("a"), DeleteRemote),
            (Some("a"), Some("a"), None, DeleteLocal),
            (Some("a"), None, Some("b"), Download),
            (Some("a"), Some("b"), None, Upload),
            (Some("a"), None, None, Skip),
        ];
        for (base, local, remote, expected) in cases {
            assert_eq!(
                decide(base, local, remote),
                expected,
                "{base:?} {local:?} {remote:?}"
            );
        }
    }

    #[test]
    fn first_sync_modes() {
        use Action::*;
        assert_eq!(first_sync(Some("a"), Some("b"), FirstSync::Merge), Conflict);
        assert_eq!(
            first_sync(Some("a"), Some("b"), FirstSync::Remote),
            Download
        );
        assert_eq!(first_sync(Some("a"), Some("b"), FirstSync::Local), Upload);
        assert_eq!(first_sync(Some("a"), None, FirstSync::Remote), DeleteLocal);
        assert_eq!(first_sync(None, Some("a"), FirstSync::Local), DeleteRemote);
        assert_eq!(first_sync(Some("a"), None, FirstSync::Merge), Upload);
    }

    #[test]
    fn deletion_protection() {
        assert!(!deletion_needs_confirmation(0, 0));
        assert!(!deletion_needs_confirmation(20, 60));
        assert!(deletion_needs_confirmation(21, 100));
        assert!(deletion_needs_confirmation(11, 30));
        assert!(!deletion_needs_confirmation(10, 30));
    }

    #[test]
    fn configurable_delete_safety() {
        assert!(deletion_needs_confirmation_with(11, 100, 10, 3));
        assert!(!deletion_needs_confirmation_with(11, 100, 30, 3));
        assert!(deletion_needs_confirmation_with(11, 30, 30, 3));
        assert!(!deletion_needs_confirmation_with(11, 30, 30, 2));
    }

    #[test]
    fn file_scope_and_exclusions() {
        for p in [
            "页面.md",
            ".minipad.json",
            "工作/笔记.md",
            "工作/.minipad.json",
            ".minipad-colors.json",
        ] {
            assert!(should_sync(p, false), "{p}");
        }
        assert!(should_sync("工作/assets/图 片.png", true));
        assert!(should_sync("assets/图 片#1.png", true));
        assert!(!should_sync("assets/图 片#1.png", false));
        assert!(!should_sync("工作/assets/图 片.png", false));
        for p in [
            ".trash/x.md",
            ".import-old/x.md",
            ".tmp.md",
            "工作/深层/子/页.md",
            "assets/深层/图片.png",
            "assets/.minipad.json",
            "工作/.minipad-colors.json",
            "assets/.hidden.png",
            "../secret.md",
            "工作/../页.md",
            "设置.json",
            "工作/a.tmp",
            "工作\\文件.md",
            // 页面历史(0.5.14)只留在这台设备上
            ".history/页/20261221-000000-01.md",
            "工作/.history/页/20261221-000000-01.md",
        ] {
            assert!(!should_sync(p, true), "{p}");
        }
    }

    #[test]
    fn notebook_meta_merges_shared_fields_without_navigation() {
        use serde_json::json;
        let base = json!({"active": "甲", "modes": {"甲":"edit"}, "order":["甲"], "icon":"book", "pinned":[]});
        let local = json!({"active": "乙", "modes": {"甲":"read"}, "order":["甲","乙"], "icon":"book", "pinned":[]});
        let remote = json!({"active": "甲", "modes": {"甲":"edit"}, "order":["甲"], "icon":"star", "pinned":[]});
        let combined = merge_metadata(Some(&base), &local, &remote).unwrap().0;
        assert_eq!(combined["active"], "乙");
        assert_eq!(combined["modes"]["甲"], "read");
        assert_eq!(combined["order"], json!(["甲", "乙"]));
        assert_eq!(combined["icon"], "star");
    }

    #[test]
    fn notebook_meta_conflicts_are_not_silently_discarded() {
        use serde_json::json;
        let base = json!({"icon":"book", "active":"a"});
        let local = json!({"icon":"star", "active":"b"});
        let remote = json!({"icon":"heart", "active":"c"});
        assert_eq!(
            merge_metadata(Some(&base), &local, &remote).unwrap().1,
            vec!["icon".to_string()]
        );
        assert!(merge_metadata(None, &json!([]), &remote).is_err());
    }

    #[test]
    fn color_libraries_edited_on_both_devices_keep_every_new_color() {
        use serde_json::json;
        let base = json!({"color_library": ["#111111", "#222222", "#333333"],
            "material_library": null, "quick_colors": ["#111111"], "color_library_rev": 0});
        // 电脑删了 #222222、加了 #aaaaaa；手机加了 #bbbbbb，还改了材质库
        let desktop = json!({"color_library": ["#111111", "#333333", "#aaaaaa"],
            "material_library": null, "quick_colors": ["#111111"], "color_library_rev": 1});
        let phone = json!({"color_library": ["#bbbbbb", "#111111", "#222222", "#333333"],
            "material_library": ["#cccccc"], "quick_colors": ["#111111"], "color_library_rev": 0});
        let merged = merge_colors(Some(&base), &desktop, &phone);
        assert_eq!(
            merged["color_library"],
            json!(["#111111", "#333333", "#aaaaaa", "#bbbbbb"])
        );
        assert_eq!(merged["material_library"], json!(["#cccccc"]));
        assert_eq!(merged["quick_colors"], json!(["#111111"]));
        assert_eq!(merged["color_library_rev"], 1);
        // 第一次同步、两边早就各自改过：两边的颜色都留下
        let merged = merge_colors(None, &desktop, &phone);
        assert_eq!(
            merged["color_library"],
            json!(["#111111", "#333333", "#aaaaaa", "#bbbbbb", "#222222"])
        );
        // 记下的基准是整份颜色库
        let bytes = desktop.to_string().into_bytes();
        assert_eq!(shared_metadata(COLORS_FILE, &bytes), Some(desktop));
    }

    #[test]
    fn current_notebook_stays_on_each_device() {
        use serde_json::json;
        // 笔记文件夹根目录那份 .minipad.json 用 book 记着当前打开的笔记本
        let here = json!({"book": "工作", "order": ["甲"]});
        let there = json!({"book": "生活", "order": ["甲"]});
        let (a, b) = (
            here.to_string().into_bytes(),
            there.to_string().into_bytes(),
        );
        assert_eq!(
            content_hash(".minipad.json", &a),
            content_hash(".minipad.json", &b),
            "switching notebooks does not upload the root settings"
        );
        let base = json!({"order": ["甲"]});
        let (merged, conflicts) = merge_metadata(Some(&base), &here, &there).unwrap();
        assert!(conflicts.is_empty());
        assert_eq!(merged["book"], "工作");
        let downloaded: serde_json::Value =
            serde_json::from_slice(&preserve_navigation(&a, &b).unwrap()).unwrap();
        assert_eq!(downloaded["book"], "工作");
    }

    #[test]
    fn an_empty_snapshot_is_not_always_a_first_sync() {
        let base = BTreeMap::new();
        let local = BTreeMap::from([("note.md".into(), "text".into())]);
        let remote = BTreeMap::new();
        assert_eq!(
            plan(&base, &local, &remote, FirstSync::Remote, true),
            vec![("note.md".into(), Action::DeleteLocal)]
        );
        assert_eq!(
            plan(&base, &local, &remote, FirstSync::Remote, false),
            vec![("note.md".into(), Action::Upload)]
        );
    }

    #[test]
    fn stable_plan() {
        let base = BTreeMap::from([("a.md".into(), "a".into())]);
        let local = BTreeMap::from([("a.md".into(), "a".into()), ("b.md".into(), "b".into())]);
        let remote = BTreeMap::from([("a.md".into(), "c".into())]);
        assert_eq!(
            plan(&base, &local, &remote, FirstSync::Merge, false),
            vec![
                ("a.md".into(), Action::Download),
                ("b.md".into(), Action::Upload)
            ]
        );
    }
}
