//! Android local-first note backend. Desktop-specific plugins and windows stay in desktop.rs.
//! WebDAV is deliberately a later, separate layer; local edits never depend on network access.
use crate::notes;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("notes");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

// Notebook and page names only. Page text is read one page at a time by mobile_read_note,
// so switching pages does not read every note in every notebook.
// The file commands run off the Android UI thread, one at a time (see notes::io_order).
#[tauri::command(async)]
fn mobile_list_books(app: AppHandle) -> Result<Vec<notes::BookIndex>, String> {
    let _order = notes::io_order();
    notes::index_books(&root(&app)?)
}

#[tauri::command(async)]
fn mobile_read_note(app: AppHandle, book: String, name: String) -> Result<notes::PageBody, String> {
    let _order = notes::io_order();
    notes::read_page_body(&root(&app)?, &book, &name)
}

#[tauri::command(async)]
fn mobile_create_book(app: AppHandle, name: String) -> Result<String, String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    notes::create_book(&root(&app)?, &name)
}

#[tauri::command(async)]
fn mobile_create_note(app: AppHandle, book: String, name: String) -> Result<String, String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    let dir = notes::book_dir(&root(&app)?, &book)?;
    if !dir.is_dir() {
        return Err("笔记本不存在".into());
    }
    notes::create_note(&dir, &name)
}

/// Deleting a page moves it into the notes folder's .trash, the same as on the desktop; the next
/// WebDAV sync then moves the cloud copy into the cloud's .trash.
#[tauri::command(async)]
fn mobile_delete_note(app: AppHandle, book: String, name: String) -> Result<(), String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    notes::move_to_trash(&root(&app)?, &book, &name)
}

// Notebook management, the same operations as the desktop's 笔记本管理. Each one holds the sync
// write lock, so a WebDAV sync never sees a notebook half renamed or a .minipad.json half written.
#[tauri::command(async)]
fn mobile_rename_book(app: AppHandle, old: String, new: String) -> Result<String, String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    notes::rename_book(&root(&app)?, &old, &new)
}

#[tauri::command(async)]
fn mobile_delete_book(app: AppHandle, name: String) -> Result<(), String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    notes::delete_book(&root(&app)?, &name)
}

#[tauri::command(async)]
fn mobile_set_book_appearance(
    app: AppHandle,
    book: String,
    icon: String,
    color: String,
) -> Result<(), String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    notes::set_book_appearance(&root(&app)?, &book, &icon, &color)
}

#[tauri::command(async)]
fn mobile_set_page_order(app: AppHandle, book: String, order: Vec<String>) -> Result<(), String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    notes::set_page_order(&root(&app)?, &book, order)
}

/// The color library shared with the desktop through the notes folder (and so through WebDAV).
#[tauri::command(async)]
fn mobile_read_colors(app: AppHandle) -> Result<Option<notes::SharedColors>, String> {
    let _order = notes::io_order();
    Ok(notes::read_colors(&root(&app)?))
}

/// Returns true when the file changed, so the caller knows a sync is worth scheduling.
#[tauri::command(async)]
fn mobile_write_colors(app: AppHandle, colors: notes::SharedColors) -> Result<bool, String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    notes::write_colors(&root(&app)?, &colors)
}

/// Pages that contain a [[ link at all (also the escaped \[\[ older versions wrote), with their text.
fn link_pages(root: &Path) -> Result<Vec<(String, String, String)>, String> {
    let mut found = Vec::new();
    for book in notes::index_books(root)? {
        let dir = notes::book_dir(root, &book.name)?;
        for name in book.notes {
            let Ok(bytes) = fs::read(notes::note_path(&dir, &name)) else {
                continue;
            };
            let text = notes::decode_text(&bytes);
            if text.contains("[[") || text.contains("\\[\\[") {
                found.push((book.name.clone(), name, text));
            }
        }
    }
    Ok(found)
}

/// After a notebook is renamed only the pages with links are read and rewritten, not every page over IPC.
#[tauri::command(async)]
fn mobile_link_pages(app: AppHandle) -> Result<Vec<(String, String)>, String> {
    let _order = notes::io_order();
    Ok(link_pages(&root(&app)?)?
        .into_iter()
        .map(|(book, name, _)| (book, name))
        .collect())
}

#[derive(Serialize)]
struct LinkBody {
    book: String,
    name: String,
    content: String,
}

/// 谁链接了这页(0.5.6):有链接的页面连同内容,点开列表时才读一次;前端挑出链到那一页的那几行
#[tauri::command(async)]
fn mobile_link_bodies(app: AppHandle) -> Result<Vec<LinkBody>, String> {
    let _order = notes::io_order();
    Ok(link_pages(&root(&app)?)?
        .into_iter()
        .map(|(book, name, content)| LinkBody {
            book,
            name,
            content,
        })
        .collect())
}

/// 每次搜索正文加一。正在搜的那次看到它变了(又打了字、又搜了一次),就不再往下读页面(0.5.13)
static TEXT_SEARCH: AtomicU64 = AtomicU64::new(0);

/// 搜索正文(0.5.12):抽屉里的搜索框打字停一下以后,在全部笔记本的页面正文里找,当前笔记本在前
#[tauri::command(async)]
fn mobile_search_text(
    app: AppHandle,
    book: String,
    query: String,
) -> Result<Vec<notes::TextHit>, String> {
    // 先加一再排队拿锁:前面还在搜的那次马上就能看到,停下来把锁让出来
    let mine = TEXT_SEARCH.fetch_add(1, Ordering::SeqCst) + 1;
    let _order = notes::io_order();
    notes::search_text(&root(&app)?, &book, &query, 100, || {
        TEXT_SEARCH.load(Ordering::SeqCst) != mine
    })
}

/// 页面历史(0.5.14):一页留下的版本,新的在前
#[tauri::command(async)]
fn mobile_page_history(
    app: AppHandle,
    book: String,
    name: String,
) -> Result<Vec<notes::HistoryEntry>, String> {
    let _order = notes::io_order();
    notes::page_history(&root(&app)?, &book, &name)
}

/// 读一个历史版本的全文(点一个版本时先看看,再决定恢复不恢复)
#[tauri::command(async)]
fn mobile_read_history(
    app: AppHandle,
    book: String,
    name: String,
    stamp: String,
) -> Result<String, String> {
    let _order = notes::io_order();
    notes::read_history(&root(&app)?, &book, &name, &stamp)
}

/// 把一页恢复成历史里的一个版本(现在的内容先留一份);网页接着重读这一页
#[tauri::command(async)]
fn mobile_restore_history(
    app: AppHandle,
    book: String,
    name: String,
    stamp: String,
) -> Result<(), String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    notes::restore_history(&root(&app)?, &book, &name, &stamp)
}

#[derive(Serialize)]
struct SaveResult {
    conflict_name: Option<String>,
}

#[tauri::command(async)]
fn mobile_save_note(
    app: AppHandle,
    book: String,
    name: String,
    content: String,
    expected: String,
    page_history: bool,
) -> Result<SaveResult, String> {
    let _order = notes::io_order();
    let stamp = chrono::Local::now().format("%Y-%m-%d %H.%M").to_string();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    let conflict = notes::save_page(
        &root(&app)?,
        &book,
        &name,
        &content,
        Some(&expected),
        notes::Keep {
            both: true,
            history: page_history,
        },
        &stamp,
    )?;
    Ok(SaveResult {
        conflict_name: conflict.map(|(name, _)| name),
    })
}

// Android file picker sends a data URL (a small image) through Tauri IPC.
// The image is stored in the selected book's assets/ folder, as on desktop.
#[tauri::command(async)]
fn mobile_save_image(
    app: AppHandle,
    book: String,
    mime: String,
    data: String,
) -> Result<String, String> {
    use base64::Engine;
    let _order = notes::io_order();
    let ext = match mime.as_str() {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "image/avif" => "avif",
        _ => return Err("不支持的图片格式".into()),
    };
    if data.len() > 16 * 1024 * 1024 {
        return Err("图片过大（上限约 10 MB）".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| "图片数据无法解码")?;
    if bytes.len() > 10 * 1024 * 1024 {
        return Err("图片超过 10 MB".into());
    }
    let valid = match ext {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP",
        "bmp" => bytes.starts_with(b"BM"),
        "avif" => {
            bytes.len() >= 12 && (&bytes[4..12] == b"ftypavif" || &bytes[4..12] == b"ftypavis")
        }
        // svg 是文字:开头(前 1 KB 里)要有 <svg
        "svg" => String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]).contains("<svg"),
        _ => false,
    };
    if !valid {
        return Err("图片内容与格式不匹配".into());
    }
    let dir = notes::book_dir(&root(&app)?, &book)?;
    if !dir.is_dir() {
        return Err("笔记本不存在".into());
    }
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    crate::images::save(&dir, &bytes, ext, &stamp)
}

// ---- 分享来的图片和文件(0.5.6) ----
// 安卓那边(android-share/MainActivity.kt)趁着有读取权限,把分享来的文件边读边写复制到 cache/share;
// 这里把它们移进目标笔记本的 assets(起名字、去重名),页面怎么写由前端决定。页面没写成时前端再叫 mobile_remove_assets 删掉

/// 安卓那边放分享来的文件的临时文件夹(只认这里面的文件)
fn share_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("share");
    dir.canonicalize()
        .map_err(|_| "找不到分享来的文件".to_string())
}

#[derive(Deserialize)]
struct SharedFile {
    path: String,
    name: String,
    #[serde(default)]
    mime: String,
}

#[derive(Serialize)]
struct PlacedFile {
    /// 页面里写的相对路径(assets/…),没存成时是空的
    rel: String,
    image: bool,
    size: u64,
    name: String,
    /// 没存成的原因
    error: Option<String>,
}

#[tauri::command(async)]
fn mobile_place_shared(
    app: AppHandle,
    book: String,
    files: Vec<SharedFile>,
    max_mb: u64,
) -> Result<Vec<PlacedFile>, String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    let dir = notes::book_dir(&root(&app)?, &book)?;
    if !dir.is_dir() {
        return Err("笔记本不存在".into());
    }
    let temp_dir = share_dir(&app)?;
    let max = max_mb.clamp(1, 200) * 1024 * 1024;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    Ok(files
        .into_iter()
        .map(|f| {
            let temp = Path::new(&f.path)
                .canonicalize()
                .ok()
                .filter(|t| t.starts_with(&temp_dir) && t.is_file());
            let placed = temp
                .as_deref()
                .ok_or("找不到分享来的文件".to_string())
                .and_then(|temp| {
                    let size = fs::metadata(temp).map_err(|e| e.to_string())?.len();
                    let (name, image) =
                        crate::images::shared_target(&f.name, &f.mime, size, max, &stamp)?;
                    Ok((crate::images::place(&dir, temp, &name)?, image, size))
                });
            match placed {
                Ok((rel, image, size)) => PlacedFile {
                    rel,
                    image,
                    size,
                    name: f.name,
                    error: None,
                },
                Err(error) => {
                    if let Some(temp) = temp {
                        let _ = fs::remove_file(temp);
                    }
                    PlacedFile {
                        rel: String::new(),
                        image: false,
                        size: 0,
                        name: f.name,
                        error: Some(error),
                    }
                }
            }
        })
        .collect())
}

/// 页面没写成:刚放进 assets 的文件删掉,不留没人用的文件(只删 assets 里的)
#[tauri::command(async)]
fn mobile_remove_assets(app: AppHandle, book: String, paths: Vec<String>) -> Result<(), String> {
    let _order = notes::io_order();
    let _write = crate::syncer::WRITE_LOCK
        .lock()
        .map_err(|e| e.to_string())?;
    let dir = notes::book_dir(&root(&app)?, &book)?;
    for rel in paths {
        if let Some(file) = crate::images::resolve_asset(&dir, &rel) {
            let _ = fs::remove_file(file);
        }
    }
    Ok(())
}

/// 点页面里的附件链接 [📎 文件](assets/…):这个笔记本 assets 里的那个文件在手机上的完整路径,交给安卓那边打开
#[tauri::command(async)]
fn mobile_attachment_path(app: AppHandle, book: String, path: String) -> Result<String, String> {
    let dir = notes::book_dir(&root(&app)?, &book)?;
    crate::images::find_asset(&dir, &path)
        .map(|(_, file)| file.to_string_lossy().into_owned())
        .ok_or_else(|| "找不到这个附件,可能已经删掉或者改了名字".into())
}

#[derive(Clone, Deserialize)]
#[serde(default)]
struct MobileWebdavConfig {
    enabled: bool,
    server: String,
    user: String,
    folder: String,
    allow_http: bool,
    images: bool,
    first_mode: String,
    delete_limit: usize,
    delete_divisor: usize,
}
impl Default for MobileWebdavConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            server: String::new(),
            user: String::new(),
            folder: "/MinipadNext/".into(),
            allow_http: false,
            images: true,
            first_mode: "merge".into(),
            delete_limit: 20,
            delete_divisor: 3,
        }
    }
}

fn password_file(config: &MobileWebdavConfig, folder: &str) -> Result<String, String> {
    let id = crate::syncer::journal_path(Path::new(""), &config.server, &config.user, folder);
    let name = id
        .file_stem()
        .and_then(|v| v.to_str())
        .ok_or("账号标识无效")?;
    Ok(format!("{name}.password"))
}

/// 密码放在 Android 的 no_backup 目录，系统自动备份和换机迁移都不会带走它。
fn mobile_webdav_password_path(
    app: &AppHandle,
    config: &MobileWebdavConfig,
) -> Result<PathBuf, String> {
    let dir = app.path().data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("no_backup").join(password_file(config, "")?))
}

/// 旧版本放在会被自动备份的应用目录里：按账号的一份，和更早按文件夹的一份。
fn legacy_password_paths(
    app: &AppHandle,
    config: &MobileWebdavConfig,
) -> Result<[PathBuf; 2], String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok([
        dir.join(password_file(config, "")?),
        dir.join(password_file(config, &config.folder)?),
    ])
}

fn remove_if_exists(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn read_mobile_webdav_password(
    app: &AppHandle,
    config: &MobileWebdavConfig,
) -> Result<String, String> {
    let stable = mobile_webdav_password_path(app, config)?;
    if let Ok(password) = fs::read_to_string(&stable) {
        return Ok(password);
    }
    for legacy in legacy_password_paths(app, config)? {
        if let Ok(password) = fs::read_to_string(&legacy) {
            crate::notes::write_atomic(&stable, &password)?;
            remove_if_exists(&legacy)?;
            return Ok(password);
        }
    }
    Err("请先保存 WebDAV 应用密码".into())
}

#[tauri::command]
fn mobile_webdav_set_password(
    app: AppHandle,
    config: MobileWebdavConfig,
    password: String,
) -> Result<(), String> {
    if config.server.trim().is_empty() || config.user.trim().is_empty() {
        return Err("请先输入服务器地址和用户名".into());
    }
    crate::notes::write_atomic(&mobile_webdav_password_path(&app, &config)?, &password)?;
    for legacy in legacy_password_paths(&app, &config)? {
        remove_if_exists(&legacy)?;
    }
    Ok(())
}

/// 测试表单里还没保存的设置；密码框为空时用已保存的密码。
#[tauri::command]
async fn mobile_webdav_test(
    app: AppHandle,
    config: MobileWebdavConfig,
    password: Option<String>,
) -> Result<String, String> {
    let password = match password.filter(|p| !p.is_empty()) {
        Some(password) => password,
        None => read_mobile_webdav_password(&app, &config)
            .map_err(|_| "请先保存 WebDAV 应用密码".to_string())?,
    };
    tauri::async_runtime::spawn_blocking(move || {
        let client = crate::webdav::WebdavClient::new(
            &config.server,
            &config.user,
            &password,
            &config.folder,
            config.allow_http,
        )?;
        client.test_connection()?;
        Ok::<_, String>("连接与写入测试成功".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn mobile_webdav_status() -> crate::syncer::WebdavStatus {
    crate::syncer::status()
}

#[tauri::command]
fn mobile_webdav_forget(app: AppHandle, config: MobileWebdavConfig) -> Result<(), String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let journal = crate::syncer::journal_path_for_root(
        &data,
        &root(&app)?,
        &config.server,
        &config.user,
        &config.folder,
    );
    let [account, folder] = legacy_password_paths(&app, &config)?;
    for path in [
        journal,
        mobile_webdav_password_path(&app, &config)?,
        account,
        folder,
    ] {
        remove_if_exists(&path)?;
    }
    crate::syncer::update_status("off", "已断开，手机笔记没有被删除");
    Ok(())
}

#[tauri::command]
async fn mobile_webdav_sync_now(
    app: AppHandle,
    config: MobileWebdavConfig,
    confirm_deletes: bool,
    page_history: bool,
) -> Result<crate::syncer::SyncReport, String> {
    if !config.enabled {
        return Err("请先开启 WebDAV 同步".into());
    }
    let password = read_mobile_webdav_password(&app, &config)
        .map_err(|_| "请先保存 WebDAV 应用密码".to_string())?;
    let dir = root(&app)?;
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let journal = crate::syncer::journal_path_for_root(
        &data,
        &root(&app)?,
        &config.server,
        &config.user,
        &config.folder,
    );
    let mode = match config.first_mode.as_str() {
        "remote" => crate::syncer::FirstSync::Remote,
        "local" => crate::syncer::FirstSync::Local,
        _ => crate::syncer::FirstSync::Merge,
    };
    let options = crate::syncer::SyncOptions {
        images: config.images,
        first_mode: mode,
        conflict_copy: true,
        confirm_deletes,
        delete_limit: config.delete_limit.clamp(1, 1000),
        delete_divisor: config.delete_divisor.clamp(1, 10),
        page_history,
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _run = crate::syncer::RUN_LOCK.lock().map_err(|e| e.to_string())?;
        crate::syncer::update_status("syncing", "正在同步手机笔记");
        let client = crate::webdav::WebdavClient::new(
            &config.server,
            &config.user,
            &password,
            &config.folder,
            config.allow_http,
        )?;
        crate::syncer::sync_once(&client, &dir, &journal, &options, || Ok(()))
    })
    .await
    .map_err(|e| e.to_string())?;
    match &result {
        Ok(report) => {
            let state = if report.conflicts > 0 {
                "conflict"
            } else {
                "synced"
            };
            let text = format!(
                "同步完成：上传 {}，下载 {}，冲突 {}，回收站 {}",
                report.uploaded, report.downloaded, report.conflicts, report.deleted,
            );
            crate::syncer::update_status(state, &text);
            if !report.changed.is_empty() {
                use tauri::Emitter;
                let _ = app.emit("webdav-changed", &report.changed);
            }
        }
        Err(e) if e.starts_with("WEB_DAV_CONFIRM_DELETE:") => {
            crate::syncer::update_status("confirm", "删除数量过多，需要用户确认");
        }
        Err(e) => {
            let kind = if e.contains("离线") || e.contains("超时") {
                "offline"
            } else {
                "error"
            };
            crate::syncer::update_status(kind, e);
        }
    }
    result
}

/// 能交给手机打开的链接:网页、邮件、电话。别的(相对路径、file:、javascript: 等)一律不开
fn external_link(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    ["http://", "https://", "mailto:", "tel:"]
        .iter()
        .any(|scheme| lower.starts_with(scheme))
}

/// 点页面里的链接:网页用系统浏览器或应用内浏览器(Custom Tabs)打开,邮件、电话交给对应的应用
#[tauri::command]
async fn mobile_open_url(app: AppHandle, url: String, in_app: bool) -> Result<(), String> {
    if !external_link(&url) {
        return Err("这个链接不能在手机上打开".into());
    }
    // 应用内浏览器只能开网页
    let with = (in_app && url.to_ascii_lowercase().starts_with("http")).then_some("inAppBrowser");
    tauri::async_runtime::spawn_blocking(move || app.opener().open_url(url, with))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// 兜底:WebView 要离开应用自己的页面(tauri.localhost)时一律拦下,网页、邮件、电话链接转交系统打开。
/// 页面里哪里漏拦了链接,也不会把整个应用换成那个网页
fn link_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("link-guard")
        .on_navigation(|webview, url| {
            if tauri::is_dev()
                || url.host_str() == Some("tauri.localhost")
                || url.scheme() == "about"
            {
                return true;
            }
            if external_link(url.as_str()) {
                let app = webview.app_handle().clone();
                let url = url.to_string();
                // 这里在 Android 的界面线程上,而 opener 要等界面线程回话,所以换个线程去开
                std::thread::spawn(move || {
                    let _ = app.opener().open_url(url, None::<&str>);
                });
            }
            false
        })
        .build()
}

pub fn run() {
    tauri::Builder::default()
        // 链接交给系统打开;opener 自带的点击拦截脚本不要(页面自己处理点链接)
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(link_guard())
        // 页面里的图片和电脑一样按地址读(note 协议,只能读笔记本 assets 里的图片),不再整张转成 base64 经 IPC 传
        .register_uri_scheme_protocol("note", |ctx, request| match root(ctx.app_handle()) {
            Ok(dir) => crate::images::protocol_response(&dir, request.uri()),
            Err(_) => tauri::http::Response::builder()
                .status(404)
                .body(Vec::new())
                .unwrap(),
        })
        .invoke_handler(tauri::generate_handler![
            mobile_list_books,
            mobile_read_note,
            mobile_create_book,
            mobile_create_note,
            mobile_delete_note,
            mobile_rename_book,
            mobile_delete_book,
            mobile_set_book_appearance,
            mobile_set_page_order,
            mobile_link_pages,
            mobile_link_bodies,
            mobile_search_text,
            mobile_page_history,
            mobile_read_history,
            mobile_restore_history,
            mobile_read_colors,
            mobile_write_colors,
            mobile_save_note,
            mobile_save_image,
            mobile_place_shared,
            mobile_remove_assets,
            mobile_attachment_path,
            mobile_open_url,
            mobile_webdav_set_password,
            mobile_webdav_test,
            mobile_webdav_status,
            mobile_webdav_sync_now,
            mobile_webdav_forget
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Minipad Next Android");
}
