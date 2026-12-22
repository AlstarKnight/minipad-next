//! WebDAV PROPFIND Depth:1 响应解析（网络客户端会调用该模块）。
use quick_xml::events::Event;
use quick_xml::{Reader, XmlVersion};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteEntry {
    pub href: String,
    pub etag: Option<String>,
    pub size: Option<u64>,
    pub modified: Option<String>,
    pub directory: bool,
}

/// 不依赖 WebDAV 的 XML 前缀名称（D:、d:、其他自定义前缀）。
fn local(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

/// 每个 propstat 单独判断状态；404 的属性不能覆盖 200 的属性。
pub fn parse_multistatus(xml: &str) -> Result<Vec<RemoteEntry>, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut entries = Vec::new();
    let mut saw_multistatus = false;
    let mut item: Option<RemoteEntry> = None;
    let mut prop: Option<RemoteEntry> = None;
    let mut prop_ok = false;
    let mut field = String::new();
    loop {
        let event = reader
            .read_event()
            .map_err(|e| format!("WebDAV 列目录响应不是有效 XML：{e}"))?;
        match event {
            Event::Start(e) => {
                let name = local(e.name().as_ref()).to_string();
                match name.as_str() {
                    "multistatus" => saw_multistatus = true,
                    "response" => {
                        item = Some(RemoteEntry {
                            href: String::new(),
                            etag: None,
                            size: None,
                            modified: None,
                            directory: false,
                        });
                    }
                    "propstat" if item.is_some() => {
                        prop = Some(RemoteEntry {
                            href: String::new(),
                            etag: None,
                            size: None,
                            modified: None,
                            directory: false,
                        });
                        prop_ok = false;
                    }
                    "href" | "getetag" | "getcontentlength" | "getlastmodified" | "status" => {
                        field = name;
                    }
                    "collection" if prop.is_some() => {
                        if let Some(ref mut p) = prop {
                            p.directory = true;
                        }
                    }
                    _ => {}
                }
            }
            Event::Empty(e) => {
                if local(e.name().as_ref()) == "collection" {
                    if let Some(ref mut p) = prop {
                        p.directory = true;
                    }
                }
            }
            Event::Text(t) => {
                let value = t.xml_content(XmlVersion::Implicit1_0);
                if field == "href" && prop.is_none() {
                    if let Some(ref mut entry) = item {
                        entry.href.push_str(&value);
                    }
                } else if let Some(ref mut p) = prop {
                    match field.as_str() {
                        "getetag" => p.etag = Some(value.into_owned()),
                        "getcontentlength" => p.size = value.parse().ok(),
                        "getlastmodified" => p.modified = Some(value.into_owned()),
                        "status" => prop_ok = value.contains(" 200 "),
                        _ => {}
                    }
                }
            }
            Event::End(e) => match local(e.name().as_ref()) {
                "href" | "getetag" | "getcontentlength" | "getlastmodified" | "status" => {
                    field.clear()
                }
                "propstat" => {
                    if prop_ok {
                        if let (Some(ref mut entry), Some(p)) = (&mut item, &prop) {
                            entry.etag = p.etag.clone().or_else(|| entry.etag.clone());
                            entry.size = p.size.or(entry.size);
                            entry.modified = p.modified.clone().or_else(|| entry.modified.clone());
                            entry.directory |= p.directory;
                        }
                    }
                    prop = None;
                }
                "response" => {
                    if let Some(entry) = item.take() {
                        if !entry.href.is_empty() {
                            entries.push(entry);
                        }
                    }
                }
                _ => {}
            },
            Event::Eof => {
                if item.is_some() || prop.is_some() || !saw_multistatus {
                    return Err("WebDAV 列目录响应无效或提前结束".into());
                }
                break;
            }
            _ => {}
        }
    }
    Ok(entries)
}

use reqwest::blocking::{Body, Client, RequestBuilder, Response};
use reqwest::header::{HeaderValue, CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH};
use reqwest::{Method, StatusCode, Url};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 大文件(assets 里的附件,最大 200 MB)边读边传,整个请求的超时按大小放宽:
/// 平常的 300 秒,再加上按每秒 128 KB 传完要的时间;不知道大小时按 200 MB 算
fn transfer_timeout(size: Option<u64>) -> Duration {
    Duration::from_secs(300 + size.unwrap_or(200 * 1024 * 1024) / (128 * 1024))
}

/// 429/503 的服务器等待时间对连续触发的同步共享，避免下一次立即重复请求。
static RETRY_AFTER: OnceLock<Mutex<BTreeMap<String, Instant>>> = OnceLock::new();

fn retry_after_seconds(value: Option<&str>) -> u64 {
    let Some(value) = value else { return 60 };
    if let Ok(seconds) = value.trim().parse::<u64>() {
        return seconds.clamp(1, 3600);
    }
    if let Ok(date) = chrono::DateTime::parse_from_rfc2822(value) {
        return date
            .signed_duration_since(chrono::Utc::now())
            .num_seconds()
            .clamp(1, 3600) as u64;
    }
    60
}

fn retry_store() -> &'static Mutex<BTreeMap<String, Instant>> {
    RETRY_AFTER.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// 仅接受 HTTPS（局域网 HTTP 必须显式允许）；禁止重定向泄漏 Basic Auth。
pub struct WebdavClient {
    http: Client,
    root: Url,
    username: String,
    password: String,
}

/// 按 rustls 的错误类型区分证书问题和其他 TLS 握手失败，两者都不当成离线。
fn tls_failure(error: &reqwest::Error) -> Option<&'static str> {
    use std::error::Error;
    // rustls 的错误包在一层或多层 io::Error 里，io::Error 的 source() 会跳过它，要用 get_ref() 取出。
    fn rustls_error<'a>(error: &'a (dyn Error + 'static)) -> Option<&'a rustls::Error> {
        if let Some(tls) = error.downcast_ref::<rustls::Error>() {
            return Some(tls);
        }
        rustls_error(error.downcast_ref::<std::io::Error>()?.get_ref()?)
    }
    let mut cause: Option<&(dyn Error + 'static)> = Some(error);
    while let Some(current) = cause {
        match rustls_error(current) {
            Some(rustls::Error::InvalidCertificate(_)) => {
                return Some("TLS 证书不受信任或已过期；此版本不支持自签名证书");
            }
            Some(_) => return Some("TLS 握手失败，请确认服务器地址的 https 和端口正确"),
            None => cause = current.source(),
        }
    }
    None
}

fn valid_part(part: &str) -> bool {
    !part.is_empty()
        && part != "."
        && part != ".."
        && !part.chars().any(|c| c == '\\' || c == '/' || c == '\0')
        && !part.chars().any(char::is_control)
}

impl WebdavClient {
    pub fn new(
        server: &str,
        username: &str,
        password: &str,
        folder: &str,
        allow_http: bool,
    ) -> Result<Self, String> {
        let mut root = Url::parse(server.trim()).map_err(|_| "WebDAV 服务器地址不正确")?;
        if root.scheme() != "https" && !(allow_http && root.scheme() == "http") {
            return Err("WebDAV 默认只允许 HTTPS；局域网 HTTP 需手动允许".into());
        }
        if root.host_str().is_none()
            || !root.username().is_empty()
            || root.password().is_some()
            || root.query().is_some()
            || root.fragment().is_some()
        {
            return Err("服务器地址不能包含账号密码、查询参数或片段".into());
        }
        let parts: Vec<&str> = folder.trim_matches('/').split('/').collect();
        if parts.iter().any(|part| !valid_part(part)) {
            return Err("远程文件夹路径不正确".into());
        }
        root.set_query(None);
        {
            let mut segments = root.path_segments_mut().map_err(|_| "无效的服务器路径")?;
            segments.pop_if_empty();
            for part in &parts {
                segments.push(part);
            }
            segments.push("");
        }
        // 使用内置 Mozilla 根证书，绕开 Android 需要 JNI 初始化的平台校验器。
        let certs = webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .map(|cert| reqwest::tls::Certificate::from_der(cert.as_ref()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "WebDAV 内置根证书加载失败")?;
        // reqwest 不自带加密库(见 Cargo.toml):第一次建连接前装上 ring,已经装过时什么也不做。
        // rustls 0.23.48 起把 ring 标成过时(它没有后量子密钥交换),连接照样是 TLS 1.2/1.3 加密;
        // 换成 aws-lc 程序要大约 0.8 MB,先不换
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(300))
            .redirect(reqwest::redirect::Policy::none())
            .tls_backend_rustls()
            .tls_certs_only(certs)
            .build()
            .map_err(|e| format!("创建 WebDAV 连接失败：{e}"))?;
        Ok(Self {
            http,
            root,
            username: username.into(),
            password: password.into(),
        })
    }

    /// 所有远程路径都作为单独的 URL 段编码，避免 #、%、中文和空格被解释成 URL 结构。
    pub fn url_for(&self, path: &str) -> Result<Url, String> {
        let mut url = self.root.clone();
        if path.is_empty() {
            return Ok(url);
        }
        let directory = path.ends_with('/');
        let segments = path.trim_end_matches('/');
        if segments.split('/').any(|part| !valid_part(part)) {
            return Err("WebDAV 文件路径不安全".into());
        }
        {
            let mut parts = url.path_segments_mut().map_err(|_| "WebDAV 根路径无效")?;
            parts.pop_if_empty();
            for part in segments.split('/') {
                parts.push(part);
            }
            if directory {
                parts.push("");
            }
        }
        Ok(url)
    }

    fn request(&self, method: Method, url: Url) -> RequestBuilder {
        self.http
            .request(method, url)
            .basic_auth(&self.username, Some(&self.password))
    }

    fn result(response: Response, accepted: &[StatusCode]) -> Result<Response, String> {
        let status = response.status();
        if accepted.contains(&status) {
            return Ok(response);
        }
        let text = match status.as_u16() {
            401 => "账号或应用密码错误",
            403 => "服务器拒绝访问，请检查写入权限",
            404 => "WebDAV 文件或文件夹不存在",
            405 => "WebDAV 服务端不支持此操作",
            409 => "远程目录不存在或写入发生冲突",
            412 => "远程文件在同步期间已修改，稍后重试",
            423 => "文件被服务端锁定",
            429 | 503 => "请求太频繁，请稍后再同步",
            507 => "网盘存储空间不足",
            _ => "WebDAV 请求失败",
        };
        Err(format!("{text}（HTTP {status}）"))
    }

    fn send(&self, req: RequestBuilder, accepted: &[StatusCode]) -> Result<Response, String> {
        let key = self.root.as_str().to_string();
        let now = Instant::now();
        let mut retry = retry_store()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // 账号或服务器地址切换较多时，过期的退避项不应无限留在全局表中。
        retry.retain(|_, until| *until > now);
        if let Some(until) = retry.get(&key).copied() {
            if let Some(remaining) = until.checked_duration_since(Instant::now()) {
                return Err(format!(
                    "WebDAV 请求太频繁，请 {} 秒后重试",
                    remaining.as_secs().max(1)
                ));
            }
        }
        drop(retry);
        let response = req.send().map_err(|e| {
            if let Some(message) = tls_failure(&e) {
                message.to_string()
            } else if e.is_timeout() {
                "WebDAV 连接超时，请检查网络".to_string()
            } else if e.is_connect() {
                "WebDAV 离线或无法连接服务器".to_string()
            } else {
                "WebDAV 网络请求失败，请检查服务器地址与连接".to_string()
            }
        })?;
        if matches!(
            response.status(),
            StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
        ) {
            let seconds = retry_after_seconds(
                response
                    .headers()
                    .get("Retry-After")
                    .and_then(|value| value.to_str().ok()),
            );
            retry_store()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(key, Instant::now() + Duration::from_secs(seconds));
            return Err(format!(
                "WebDAV 请求太频繁（HTTP {}），请 {seconds} 秒后重试",
                response.status()
            ));
        }
        Self::result(response, accepted)
    }

    /// 按解码后的 URL 路径段比较，兼容服务端大小写不同的百分号编码。
    pub fn relative_href(&self, href: &str) -> Result<String, String> {
        fn decode(url: &Url) -> Result<Vec<String>, String> {
            let mut result = Vec::new();
            for part in url.path_segments().ok_or("WebDAV 文件地址格式错误")? {
                if part.is_empty() {
                    continue;
                }
                let name = percent_encoding::percent_decode_str(part)
                    .decode_utf8()
                    .map_err(|_| "WebDAV 路径不是 UTF-8")?;
                if !valid_part(&name) {
                    return Err("WebDAV 返回了不安全的文件名".into());
                }
                result.push(name.into_owned());
            }
            Ok(result)
        }
        let url = self
            .root
            .join(href)
            .map_err(|_| "WebDAV 返回了无效的文件地址")?;
        if url.scheme() != self.root.scheme()
            || url.host() != self.root.host()
            || url.port_or_known_default() != self.root.port_or_known_default()
        {
            return Err("WebDAV 返回的文件地址不在同步目录内".into());
        }
        let root_parts = decode(&self.root)?;
        let parts = decode(&url)?;
        if !parts.starts_with(&root_parts) {
            return Err("WebDAV 返回的文件地址不在同步目录内".into());
        }
        let suffix = &parts[root_parts.len()..];
        let mut path = suffix.join("/");
        if !path.is_empty() && url.path().ends_with('/') {
            path.push('/');
        }
        Ok(path)
    }

    /// 每级目录只请求 Depth:1，不使用多数网盘不兼容的 infinity。
    pub fn list(&self, folder: &str) -> Result<Vec<(String, RemoteEntry)>, String> {
        let url = self.url_for(folder)?;
        let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
        let body = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>"#;
        let reply = self.send(
            self.request(propfind, url)
                .header("Depth", "1")
                .header(CONTENT_TYPE, "application/xml; charset=utf-8")
                .body(body),
            &[StatusCode::MULTI_STATUS],
        )?;
        let xml = reply
            .text()
            .map_err(|e| format!("WebDAV 列目录读取失败：{e}"))?;
        // 有的服务端给文件夹的 href 末尾不带 /:补上,免得把里面的文件当成“跨了层”
        let folder = if folder.is_empty() || folder.ends_with('/') {
            folder.to_string()
        } else {
            format!("{folder}/")
        };
        let folder = folder.as_str();
        let mut entries = Vec::new();
        for entry in parse_multistatus(&xml)? {
            let mut path = self.relative_href(&entry.href)?;
            if entry.directory && !path.is_empty() && !path.ends_with('/') {
                path.push('/');
            }
            if !path.is_empty() && path.starts_with(folder) {
                let rest = &path[folder.len()..];
                // 服务端应当尊重 Depth:1；拒绝异常的跨层文件名。
                if rest.trim_end_matches('/').contains('/') {
                    return Err("WebDAV 服务端返回了超出 Depth:1 的文件".into());
                }
                entries.push((path, entry));
            }
        }
        Ok(entries)
    }

    pub fn get(&self, path: &str) -> Result<(Vec<u8>, Option<String>), String> {
        let reply = self.send(
            self.request(Method::GET, self.url_for(path)?),
            &[StatusCode::OK],
        )?;
        let etag = reply
            .headers()
            .get(ETAG)
            .and_then(|h| h.to_str().ok())
            .map(str::to_string);
        let data = reply
            .bytes()
            .map_err(|e| format!("读取 WebDAV 文件失败：{e}"))?;
        Ok((data.to_vec(), etag))
    }

    /// 大文件:边下载边写进 out,不整个放进内存;size 是列目录时看到的大小(用来放宽超时)。
    /// 连接中途断了、收到的比服务端说的少,都算失败
    pub fn get_to(
        &self,
        path: &str,
        size: Option<u64>,
        out: &mut dyn Write,
    ) -> Result<Option<String>, String> {
        let mut reply = self.send(
            self.request(Method::GET, self.url_for(path)?)
                .timeout(transfer_timeout(size)),
            &[StatusCode::OK],
        )?;
        let etag = reply
            .headers()
            .get(ETAG)
            .and_then(|h| h.to_str().ok())
            .map(str::to_string);
        let expected = reply.content_length();
        let received =
            std::io::copy(&mut reply, out).map_err(|e| format!("读取 WebDAV 文件失败：{e}"))?;
        if expected.is_some_and(|n| n != received) {
            return Err("读取 WebDAV 文件失败：没有收完整".into());
        }
        Ok(etag)
    }

    /// 上传已存在的文件要求 ETag 或 Last-Modified 条件保护。
    pub fn put(
        &self,
        path: &str,
        bytes: Vec<u8>,
        existing: Option<&RemoteEntry>,
    ) -> Result<Option<String>, String> {
        self.put_body(
            self.request(Method::PUT, self.url_for(path)?).body(bytes),
            existing,
        )
    }

    /// 大文件:从 reader 边读边传(len 是长度),不整个读进内存。条件保护和 put 一样
    pub fn put_from(
        &self,
        path: &str,
        reader: impl Read + Send + 'static,
        len: u64,
        existing: Option<&RemoteEntry>,
    ) -> Result<Option<String>, String> {
        self.put_body(
            self.request(Method::PUT, self.url_for(path)?)
                .timeout(transfer_timeout(Some(len)))
                .body(Body::sized(reader, len)),
            existing,
        )
    }

    fn put_body(
        &self,
        mut request: RequestBuilder,
        existing: Option<&RemoteEntry>,
    ) -> Result<Option<String>, String> {
        match existing {
            Some(old) if old.etag.is_some() => {
                let value = HeaderValue::from_str(old.etag.as_deref().unwrap())
                    .map_err(|_| "WebDAV ETag 无效")?;
                request = request.header(IF_MATCH, value);
            }
            Some(old) if old.modified.is_some() => {
                request = request.header(
                    "If-Unmodified-Since",
                    HeaderValue::from_str(old.modified.as_deref().unwrap())
                        .map_err(|_| "WebDAV 修改时间无效")?,
                );
            }
            Some(_) => return Err("服务端未提供 ETag 或修改时间，拒绝无条件覆盖".into()),
            None => request = request.header(IF_NONE_MATCH, "*"),
        }
        let response = self.send(
            request,
            &[StatusCode::CREATED, StatusCode::NO_CONTENT, StatusCode::OK],
        )?;
        Ok(response
            .headers()
            .get(ETAG)
            .and_then(|h| h.to_str().ok())
            .map(str::to_string))
    }

    pub fn mkcol(&self, path: &str) -> Result<(), String> {
        let mkcol = Method::from_bytes(b"MKCOL").map_err(|e| e.to_string())?;
        let directory = if path.ends_with('/') || path.is_empty() {
            path.to_string()
        } else {
            format!("{path}/")
        };
        let response = self.send(
            self.request(mkcol, self.url_for(&directory)?),
            &[
                StatusCode::CREATED,
                StatusCode::OK,
                StatusCode::METHOD_NOT_ALLOWED,
            ],
        )?;
        if response.status() == StatusCode::METHOD_NOT_ALLOWED {
            // 405 可能表示目录已经存在，必须再核对。
            self.list(&directory)?;
            return Ok(());
        }
        Ok(())
    }

    /// MOVE 也附带远程版本条件，避免扫描后别人刚改过文件就被移入回收站。
    pub fn move_file(&self, from: &str, to: &str, previous: &RemoteEntry) -> Result<(), String> {
        let method = Method::from_bytes(b"MOVE").map_err(|e| e.to_string())?;
        let dest = self.url_for(to)?;
        let mut request = self
            .request(method, self.url_for(from)?)
            .header("Destination", dest.as_str())
            .header("Overwrite", "F");
        if let Some(etag) = previous.etag.as_deref() {
            request = request.header(
                IF_MATCH,
                HeaderValue::from_str(etag).map_err(|_| "WebDAV ETag 无效")?,
            );
        } else if let Some(modified) = previous.modified.as_deref() {
            request = request.header(
                "If-Unmodified-Since",
                HeaderValue::from_str(modified).map_err(|_| "WebDAV 修改时间无效")?,
            );
        } else {
            return Err("服务端未提供文件版本，暂不执行远端删除".into());
        }
        self.send(request, &[StatusCode::CREATED, StatusCode::NO_CONTENT])?;
        Ok(())
    }

    pub fn delete_probe(&self, path: &str) -> Result<(), String> {
        self.send(
            self.request(Method::DELETE, self.url_for(path)?),
            &[StatusCode::NO_CONTENT, StatusCode::OK],
        )?;
        Ok(())
    }

    /// 先确认账户能列目录，再试创建、写入、删除一个专用小文件。
    pub fn test_connection(&self) -> Result<(), String> {
        match self.list("") {
            Ok(_) => {}
            Err(error) if error.contains("HTTP 404") => {
                self.mkcol("")?;
                self.list("")?;
            }
            Err(error) => return Err(error),
        }
        let id = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let name = format!(".minipad-test-{id}.txt");
        self.put(&name, b"MinipadNext test".to_vec(), None)?;
        self.delete_probe(&name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoded_root_and_href_compare_after_decoding() {
        let client = WebdavClient::new(
            "https://example.com/dav/%40staff/",
            "user",
            "password",
            "/中文 文件夹/",
            false,
        )
        .unwrap();
        let root = client.root.path().to_string();
        assert!(client
            .relative_href(&(root.clone() + "页面%23a.md"))
            .is_ok());
        let encoded = root.replace("%E4", "%e4");
        assert_eq!(
            client.relative_href(&(encoded + "页面%23a.md")).unwrap(),
            "页面#a.md"
        );
        assert!(client.relative_href(&(root + "%2Fsecret.md")).is_err());
    }

    #[test]
    fn https_client_uses_embedded_roots_without_platform_initialization() {
        let client = WebdavClient::new(
            "https://dav.jianguoyun.com/dav/",
            "tester",
            "test-password",
            "/MinipadNext/",
            false,
        )
        .expect("创建 HTTPS 客户端不应要求 Android 平台初始化");
        assert_eq!(client.root.scheme(), "https");
    }

    #[test]
    fn parses_namespaced_webdav_multistatus() {
        let xml = r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/MinipadNext/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          <d:response><d:href>/MinipadNext/中文%20笔记.md</d:href><d:propstat><d:prop>
            <d:getetag>"abc"</d:getetag><d:getcontentlength>31</d:getcontentlength>
            <d:getlastmodified>Sun, 18 Oct 2026 10:00:00 GMT</d:getlastmodified>
          </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          </d:multistatus>"#;
        let entries = parse_multistatus(xml).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries[0].directory);
        assert_eq!(entries[1].href, "/MinipadNext/中文%20笔记.md");
        assert_eq!(entries[1].size, Some(31));
        assert!(entries[1]
            .modified
            .as_deref()
            .unwrap()
            .starts_with("Sun, 18 Oct"));
        assert_eq!(entries[1].etag.as_deref(), Some(r#""abc""#));
    }

    #[test]
    fn failed_property_status_does_not_hide_successful_metadata() {
        let xml = r#"<d:multistatus xmlns:d="DAV:">
        <d:response><d:href>/MinipadNext/文件.md</d:href>
          <d:propstat><d:prop><d:getetag>"ok"</d:getetag><d:getcontentlength>12</d:getcontentlength></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status></d:propstat>
          <d:propstat><d:prop><d:unknown/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>
        </d:response></d:multistatus>"#;
        let entry = parse_multistatus(xml).unwrap().pop().unwrap();
        assert_eq!(entry.etag.as_deref(), Some(r#""ok""#));
        assert_eq!(entry.size, Some(12));
    }

    #[test]
    fn encodes_chinese_spaces_hash_percent_without_escaping_folder() {
        let client = WebdavClient::new(
            "https://cloud.example.com/remote.php/dav/files/user/",
            "user",
            "secret",
            "/MinipadNext/",
            false,
        )
        .unwrap();
        let url = client.url_for("工作/文 件#%笔记.md").unwrap();
        assert!(url.path().contains("MinipadNext/%E5%B7%A5%E4%BD%9C/"));
        assert!(url.path().contains("%20"));
        assert!(url.path().contains("%23%25"));
        assert_eq!(
            client.relative_href(url.as_str()).unwrap(),
            "工作/文 件#%笔记.md"
        );
        assert!(client
            .relative_href("https://evil.example.com/MinipadNext/secret.md")
            .is_err());
        assert!(client
            .relative_href("/remote.php/dav/files/user/MinipadNext/%2Fsecret.md")
            .is_err());
        assert!(client.url_for("../outside.md").is_err());
    }

    #[test]
    fn http_requires_explicit_insecure_opt_in() {
        assert!(
            WebdavClient::new("http://localhost:8080", "a", "b", "/MinipadNext/", false).is_err()
        );
        assert!(
            WebdavClient::new("http://localhost:8080", "a", "b", "/MinipadNext/", true).is_ok()
        );
        assert!(WebdavClient::new("https://example.com", "a", "b", "/../", false).is_err());
    }

    #[test]
    fn https_to_a_plain_http_port_is_a_tls_error_not_offline() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0u8; 1024]);
            let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
        });
        let client = WebdavClient::new(
            &format!("https://127.0.0.1:{port}/"),
            "tester",
            "test-password",
            "/MinipadNext/",
            false,
        )
        .unwrap();
        let error = client.list("").unwrap_err();
        server.join().unwrap();
        assert!(error.contains("TLS 握手失败"), "{error}");
        assert!(
            !error.contains("离线") && !error.contains("证书"),
            "{error}"
        );
    }

    /// 有的服务端列目录时,文件夹的 href 末尾不带 /(比如 /MinipadNext/默认):
    /// 列这个文件夹里面的文件时不能被当成“超出 Depth:1”。
    #[test]
    fn folders_listed_without_a_trailing_slash_still_list_their_children() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let multistatus = |entries: &str| {
            format!(
                r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">{entries}</d:multistatus>"#
            )
        };
        let folder = |href: &str| {
            format!(
                "<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
            )
        };
        let file = |href: &str| {
            format!(
                "<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>\"1\"</d:getetag><d:getcontentlength>2</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
            )
        };
        let root_reply =
            multistatus(&(folder("/MinipadNext") + &folder("/MinipadNext/%E9%BB%98%E8%AE%A4")));
        let book_reply = multistatus(
            &(folder("/MinipadNext/%E9%BB%98%E8%AE%A4")
                + &file("/MinipadNext/%E9%BB%98%E8%AE%A4/a.md")
                + &folder("/MinipadNext/%E9%BB%98%E8%AE%A4/assets")),
        );
        let server = std::thread::spawn(move || {
            for reply in [root_reply, book_reply] {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = stream.read(&mut [0u8; 4096]);
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                        reply.len()
                    )
                    .as_bytes(),
                );
            }
        });
        let client = WebdavClient::new(
            &format!("http://127.0.0.1:{port}/"),
            "tester",
            "test-password",
            "/MinipadNext/",
            true,
        )
        .unwrap();
        let roots = client.list("").unwrap();
        // 没带 / 的文件夹 href 也按文件夹处理
        let book = roots
            .iter()
            .map(|(path, _)| path.as_str())
            .find(|path| path.starts_with('默'))
            .unwrap();
        assert_eq!(book, "默认/");
        let children = client.list("默认").unwrap();
        let mut paths: Vec<&str> = children.iter().map(|(path, _)| path.as_str()).collect();
        paths.sort_unstable();
        assert_eq!(paths, ["默认/", "默认/a.md", "默认/assets/"]);
        server.join().unwrap();
    }

    #[test]
    fn a_big_file_cut_off_while_downloading_leaves_no_half_file() {
        use crate::syncer::{self, FirstSync, SyncOptions};
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let entry = |href: &str, folder: bool| {
            let kind = if folder {
                "<d:resourcetype><d:collection/></d:resourcetype>".to_string()
            } else {
                "<d:resourcetype/><d:getetag>\"1\"</d:getetag><d:getcontentlength>1000000</d:getcontentlength>".to_string()
            };
            format!("<d:response><d:href>{href}</d:href><d:propstat><d:prop>{kind}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>")
        };
        let listing = |entries: &[(&str, bool)]| {
            let body: String = entries.iter().map(|(h, f)| entry(h, *f)).collect();
            let xml = format!(
                r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">{body}</d:multistatus>"#
            );
            format!("HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}", xml.len())
        };
        let replies = vec![
            listing(&[("/Big/", true), ("/Big/book/", true)]),
            listing(&[("/Big/book/", true), ("/Big/book/assets/", true)]),
            listing(&[
                ("/Big/book/assets/", true),
                ("/Big/book/assets/big.bin", false),
            ]),
            // 说好 1000000 字节,只发了 10 个就断了
            "HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\nConnection: close\r\n\r\n0123456789"
                .to_string(),
        ];
        let server = std::thread::spawn(move || {
            for reply in replies {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = stream.read(&mut [0u8; 4096]);
                let _ = stream.write_all(reply.as_bytes());
            }
        });
        let client = WebdavClient::new(
            &format!("http://127.0.0.1:{port}/"),
            "tester",
            "pw",
            "/Big/",
            true,
        )
        .unwrap();
        let root = crate::notes::temp_dir("webdav-cut-off");
        let records = crate::notes::temp_dir("webdav-cut-off-records");
        let opts = SyncOptions {
            images: true,
            first_mode: FirstSync::Merge,
            conflict_copy: true,
            confirm_deletes: false,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: false,
        };
        let error = syncer::sync_once(&client, &root, &records.join("j.json"), &opts, || Ok(()))
            .unwrap_err();
        assert!(error.contains("读取 WebDAV 文件失败"), "{error}");
        server.join().unwrap();
        assert!(
            !root.join("book").exists(),
            "nothing is placed in the notebook"
        );
        assert!(
            !root.join(".sync-tmp").exists(),
            "the half download is removed"
        );
        for path in [root, records] {
            std::fs::remove_dir_all(path).unwrap();
        }
    }

    #[test]
    fn tls_test_server_does_not_get_implicit_trust() {
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_TLS_URL") else {
            return;
        };
        let client =
            WebdavClient::new(&server, "tester", "test-password", "/MinipadNext/", false).unwrap();
        let error = client.list("").unwrap_err();
        assert!(error.contains("证书不受信任"), "{error}");
    }

    #[test]
    fn two_devices_sync_via_local_webdav() {
        // Only the dedicated CI job provides a real WebDAV URL.
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_URL") else {
            return;
        };
        use crate::syncer::{self, FirstSync, SyncOptions};
        use std::fs;
        let first = crate::notes::temp_dir("webdav-device-one");
        let second = crate::notes::temp_dir("webdav-device-two");
        let records = crate::notes::temp_dir("webdav-device-records");
        let c =
            WebdavClient::new(&server, "tester", "test-password", "/MinipadNext/", true).unwrap();
        let opts = SyncOptions {
            images: true,
            first_mode: FirstSync::Merge,
            conflict_copy: true,
            confirm_deletes: false,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: true,
        };
        let journal_a = records.join("device-a.json");
        let journal_b = records.join("device-b.json");
        fs::write(first.join("笔记.md"), "设备甲初稿").unwrap();
        syncer::sync_once(&c, &first, &journal_a, &opts, || Ok(())).unwrap();
        syncer::sync_once(&c, &second, &journal_b, &opts, || Ok(())).unwrap();
        assert_eq!(
            fs::read_to_string(second.join("笔记.md")).unwrap(),
            "设备甲初稿"
        );

        fs::write(first.join("笔记.md"), "设备甲初稿").unwrap();
        let same_content = syncer::sync_once(&c, &first, &journal_a, &opts, || Ok(())).unwrap();
        assert!(!same_content.rescan_needed);
        assert_eq!(same_content.uploaded, 0);

        fs::write(first.join("笔记.md"), "设备甲版本二").unwrap();
        fs::write(second.join("笔记.md"), "设备乙版本二").unwrap();
        syncer::sync_once(&c, &first, &journal_a, &opts, || Ok(())).unwrap();
        let changed = syncer::sync_once(&c, &second, &journal_b, &opts, || Ok(())).unwrap();
        assert_eq!(changed.conflicts, 1);
        assert_eq!(
            fs::read_to_string(second.join("笔记.md")).unwrap(),
            "设备乙版本二"
        );
        assert!(fs::read_dir(&second)
            .unwrap()
            .flatten()
            .any(|f| f.file_name().to_string_lossy().contains("冲突")));

        syncer::sync_once(&c, &first, &journal_a, &opts, || Ok(())).unwrap();
        assert_eq!(
            fs::read_to_string(first.join("笔记.md")).unwrap(),
            "设备乙版本二"
        );
        // 页面历史(0.5.14):网盘上的版本盖掉本机的页面之前,本机的内容留了一份
        let kept = crate::notes::page_history(&first, "", "笔记").unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(
            crate::notes::read_history(&first, "", "笔记", &kept[0].stamp).unwrap(),
            "设备甲版本二"
        );
        // 设置里没打开(默认)的那台:照样换成网盘上的版本,什么都不留
        let mut off = opts.clone();
        off.page_history = false;
        fs::write(first.join("笔记.md"), "设备甲版本三").unwrap();
        syncer::sync_once(&c, &first, &journal_a, &opts, || Ok(())).unwrap();
        syncer::sync_once(&c, &second, &journal_b, &off, || Ok(())).unwrap();
        assert_eq!(
            fs::read_to_string(second.join("笔记.md")).unwrap(),
            "设备甲版本三"
        );
        assert!(!second.join(".history").exists());
        fs::remove_file(second.join("笔记.md")).unwrap();
        assert!(syncer::sync_once(&c, &second, &journal_b, &opts, || Ok(()))
            .unwrap_err()
            .starts_with("WEB_DAV_CONFIRM_DELETE:"));
        assert_eq!(c.get("笔记.md").unwrap().0, "设备甲版本三".as_bytes());
        let mut approved = opts.clone();
        approved.confirm_deletes = true;
        let delete = syncer::sync_once(&c, &second, &journal_b, &approved, || Ok(())).unwrap();
        assert_eq!(delete.deleted, 1);
        syncer::sync_once(&c, &first, &journal_a, &approved, || Ok(())).unwrap();
        assert!(!first.join("笔记.md").exists());
        assert!(fs::read_dir(first.join(".trash")).unwrap().next().is_some());
        // 同步删掉的页面,历史也跟着进了回收站
        assert!(!first.join(".history/笔记").exists());
        assert!(first.join(".trash/.history").is_dir());
        // 别的设备删掉了整个笔记本:这边的页面删掉以后,空下来的笔记本也进回收站
        fs::create_dir_all(second.join("工作")).unwrap();
        fs::write(second.join("工作/周报.md"), "本周").unwrap();
        syncer::sync_once(&c, &second, &journal_b, &approved, || Ok(())).unwrap();
        syncer::sync_once(&c, &first, &journal_a, &approved, || Ok(())).unwrap();
        assert!(first.join("工作/周报.md").exists());
        fs::remove_dir_all(second.join("工作")).unwrap();
        syncer::sync_once(&c, &second, &journal_b, &approved, || Ok(())).unwrap();
        let emptied = syncer::sync_once(&c, &first, &journal_a, &approved, || Ok(())).unwrap();
        assert!(emptied.changed.contains(&"工作/".to_string()));
        assert!(!first.join("工作").exists());
        // 在应用外面删掉的页面留下了历史版本:别的设备同步来一个同名的新页面,不接手那些历史(0.5.16)
        fs::create_dir_all(first.join(".history/计划")).unwrap();
        fs::write(first.join(".history/计划/20200101-000000-01.md"), "旧页面").unwrap();
        fs::write(second.join("计划.md"), "新页面").unwrap();
        syncer::sync_once(&c, &second, &journal_b, &approved, || Ok(())).unwrap();
        syncer::sync_once(&c, &first, &journal_a, &approved, || Ok(())).unwrap();
        assert_eq!(fs::read_to_string(first.join("计划.md")).unwrap(), "新页面");
        assert!(crate::notes::page_history(&first, "", "计划")
            .unwrap()
            .is_empty());
        for path in [first, second, records] {
            fs::remove_dir_all(path).unwrap();
        }
    }

    #[test]
    fn color_library_edited_on_two_devices_ends_up_the_same_on_both() {
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_URL") else {
            return;
        };
        use crate::notes::{read_colors, write_colors, SharedColors};
        use crate::syncer::{self, FirstSync, SyncOptions};
        let desktop = crate::notes::temp_dir("webdav-colors-desktop");
        let phone = crate::notes::temp_dir("webdav-colors-phone");
        let records = crate::notes::temp_dir("webdav-colors-records");
        let c =
            WebdavClient::new(&server, "tester", "test-password", "/MinipadColors/", true).unwrap();
        let opts = SyncOptions {
            images: false,
            first_mode: FirstSync::Merge,
            conflict_copy: true,
            confirm_deletes: false,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: false,
        };
        let (journal_a, journal_b) = (records.join("a.json"), records.join("b.json"));
        let library = |colors: &[&str]| SharedColors {
            color_library: Some(colors.iter().map(|c| c.to_string()).collect()),
            ..SharedColors::default()
        };
        write_colors(&desktop, &library(&["#111111", "#222222"])).unwrap();
        syncer::sync_once(&c, &desktop, &journal_a, &opts, || Ok(())).unwrap();
        let got = syncer::sync_once(&c, &phone, &journal_b, &opts, || Ok(())).unwrap();
        assert!(got.changed.contains(&crate::notes::COLORS_FILE.to_string()));
        assert_eq!(read_colors(&phone), read_colors(&desktop));

        // 电脑删掉 #222222，手机加了 #333333，各自同步两轮
        write_colors(&desktop, &library(&["#111111"])).unwrap();
        write_colors(&phone, &library(&["#111111", "#222222", "#333333"])).unwrap();
        syncer::sync_once(&c, &desktop, &journal_a, &opts, || Ok(())).unwrap();
        let merged = syncer::sync_once(&c, &phone, &journal_b, &opts, || Ok(())).unwrap();
        assert_eq!(
            merged.conflicts, 0,
            "no conflict copies for the color library"
        );
        syncer::sync_once(&c, &desktop, &journal_a, &opts, || Ok(())).unwrap();
        let want = Some(vec!["#111111".to_string(), "#333333".to_string()]);
        assert_eq!(read_colors(&phone).unwrap().color_library, want);
        assert_eq!(read_colors(&desktop).unwrap().color_library, want);
        assert_eq!(std::fs::read_dir(&phone).unwrap().count(), 1);
        for path in [desktop, phone, records] {
            std::fs::remove_dir_all(path).unwrap();
        }
    }

    #[test]
    fn upload_changed_while_put_finishes_retries_without_false_conflict() {
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_URL") else {
            return;
        };
        use crate::syncer::{self, FirstSync, SyncOptions};
        use std::fs;
        use std::time::{Duration, Instant};

        let client = WebdavClient::new(
            &server,
            "tester",
            "test-password",
            "/MinipadUploadRace/",
            true,
        )
        .unwrap();
        let root = crate::notes::temp_dir("webdav-upload-race-live");
        let journal = root.parent().unwrap().join(format!(
            "{}-state.json",
            root.file_name().unwrap().to_string_lossy()
        ));
        fs::write(root.join("page.md"), "older").unwrap();
        let opts = SyncOptions {
            images: false,
            first_mode: FirstSync::Merge,
            conflict_copy: true,
            confirm_deletes: true,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: false,
        };

        // PUT runs while the save lock is held; release only after the server has the old version.
        let save_lock = syncer::WRITE_LOCK.lock().unwrap();
        let server_for_thread = server.clone();
        let root_for_thread = root.clone();
        let journal_for_thread = journal.clone();
        let opts_for_thread = opts.clone();
        let handle = std::thread::spawn(move || {
            let worker = WebdavClient::new(
                &server_for_thread,
                "tester",
                "test-password",
                "/MinipadUploadRace/",
                true,
            )
            .unwrap();
            syncer::sync_once(
                &worker,
                &root_for_thread,
                &journal_for_thread,
                &opts_for_thread,
                || Ok(()),
            )
        });
        let until = Instant::now() + Duration::from_secs(15);
        let mut uploaded = false;
        while Instant::now() < until {
            if client
                .get("page.md")
                .is_ok_and(|(bytes, _)| bytes.as_slice() == b"older")
            {
                uploaded = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if uploaded {
            fs::write(root.join("page.md"), "newer").unwrap();
        }
        drop(save_lock);
        let first = handle.join().unwrap().unwrap();
        assert!(uploaded, "first upload did not reach WebDAV before timeout");
        assert!(first.rescan_needed);
        let (record, is_first) = syncer::read_journal(&journal).unwrap();
        assert!(!is_first);
        assert_eq!(record.files["page.md"].local_size, None);

        let second = syncer::sync_once(&client, &root, &journal, &opts, || Ok(())).unwrap();
        assert_eq!(second.uploaded, 1);
        assert_eq!(second.conflicts, 0);
        assert_eq!(client.get("page.md").unwrap().0, b"newer");
        assert!(!fs::read_dir(&root)
            .unwrap()
            .flatten()
            .any(|file| file.file_name().to_string_lossy().contains("冲突")));
        fs::remove_dir_all(root).unwrap();
        fs::remove_file(journal).unwrap();
    }

    #[test]
    fn rescan_skips_changed_file_but_syncs_others_and_ends_first_mode() {
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_URL") else {
            return;
        };
        use crate::syncer::{self, FirstSync, SyncOptions};
        use std::fs;

        let client =
            WebdavClient::new(&server, "tester", "test-password", "/MinipadRescan/", true).unwrap();
        let local = crate::notes::temp_dir("webdav-rescan-local");
        let journal = local.parent().unwrap().join(format!(
            "{}-state.json",
            local.file_name().unwrap().to_string_lossy()
        ));
        fs::write(local.join("a.md"), "before scan").unwrap();
        fs::write(local.join("z.md"), "untouched").unwrap();
        let opts = SyncOptions {
            images: false,
            first_mode: FirstSync::Merge,
            conflict_copy: true,
            confirm_deletes: true,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: false,
        };
        let first = syncer::sync_once(&client, &local, &journal, &opts, || {
            fs::write(local.join("a.md"), "edited after scan").map_err(|e| e.to_string())
        })
        .unwrap();
        assert!(first.rescan_needed);
        assert_eq!(first.uploaded, 1);
        assert_eq!(client.get("z.md").unwrap().0, b"untouched");
        assert_eq!(
            fs::read_to_string(local.join("a.md")).unwrap(),
            "edited after scan"
        );
        assert!(!syncer::read_journal(&journal).unwrap().1);
        let next = syncer::sync_once(&client, &local, &journal, &opts, || Ok(())).unwrap();
        assert_eq!(next.uploaded, 1);
        assert_eq!(next.conflicts, 0);
        assert_eq!(client.get("a.md").unwrap().0, b"edited after scan");
        fs::remove_dir_all(local).unwrap();
        fs::remove_file(journal).unwrap();
    }

    #[test]
    fn first_remote_mode_does_not_delete_new_page_on_followup_rescan() {
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_URL") else {
            return;
        };
        use crate::syncer::{self, FirstSync, SyncOptions};
        use std::fs;

        let client = WebdavClient::new(
            &server,
            "tester",
            "test-password",
            "/MinipadRemoteRescan/",
            true,
        )
        .unwrap();
        client.mkcol("").unwrap();
        client.put("z.md", b"from remote".to_vec(), None).unwrap();
        let local = crate::notes::temp_dir("webdav-remote-rescan");
        let journal = local.parent().unwrap().join(format!(
            "{}-state.json",
            local.file_name().unwrap().to_string_lossy()
        ));
        fs::write(local.join("a.md"), "initial").unwrap();
        let opts = SyncOptions {
            images: false,
            first_mode: FirstSync::Remote,
            conflict_copy: true,
            confirm_deletes: true,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: false,
        };
        let first = syncer::sync_once(&client, &local, &journal, &opts, || {
            fs::write(local.join("a.md"), "created during sync").map_err(|e| e.to_string())
        })
        .unwrap();
        assert!(first.rescan_needed);
        assert_eq!(first.downloaded, 1);
        assert!(local.join("a.md").exists());
        assert!(!syncer::read_journal(&journal).unwrap().1);
        let next = syncer::sync_once(&client, &local, &journal, &opts, || Ok(())).unwrap();
        assert_eq!(next.uploaded, 1);
        assert_eq!(client.get("a.md").unwrap().0, b"created during sync");
        fs::remove_dir_all(local).unwrap();
        fs::remove_file(journal).unwrap();
    }

    #[test]
    fn webdav_live_default_notebook_assets_transfer_between_devices() {
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_URL") else {
            return;
        };
        use crate::syncer::{self, FirstSync, SyncOptions};
        use std::fs;

        let client = WebdavClient::new(
            &server,
            "tester",
            "test-password",
            "/MinipadDefaultAssets/",
            true,
        )
        .unwrap();
        let first = crate::notes::temp_dir("webdav-root-assets-one");
        let second = crate::notes::temp_dir("webdav-root-assets-two");
        let records = crate::notes::temp_dir("webdav-root-assets-records");
        fs::create_dir(first.join("assets")).unwrap();
        let image = "assets/图片 #1%.png";
        fs::write(first.join(image), b"image bytes").unwrap();
        fs::write(first.join("首页.md"), "![图](assets/图片%20%231%25.png)").unwrap();
        let opts = SyncOptions {
            images: true,
            first_mode: FirstSync::Merge,
            conflict_copy: true,
            confirm_deletes: false,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: false,
        };
        let journal_a = records.join("first.json");
        let journal_b = records.join("second.json");
        syncer::sync_once(&client, &first, &journal_a, &opts, || Ok(())).unwrap();
        assert_eq!(client.get(image).unwrap().0, b"image bytes");
        syncer::sync_once(&client, &second, &journal_b, &opts, || Ok(())).unwrap();
        assert_eq!(fs::read(second.join(image)).unwrap(), b"image bytes");
        fs::write(first.join(image), b"image updated").unwrap();
        syncer::sync_once(&client, &first, &journal_a, &opts, || Ok(())).unwrap();
        syncer::sync_once(&client, &second, &journal_b, &opts, || Ok(())).unwrap();
        assert_eq!(fs::read(second.join(image)).unwrap(), b"image updated");
        for path in [first, second, records] {
            fs::remove_dir_all(path).unwrap();
        }
    }

    #[test]
    fn webdav_live_large_attachment_streams_between_devices() {
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_URL") else {
            return;
        };
        use crate::syncer::{self, FirstSync, SyncOptions};
        use sha2::{Digest, Sha256};
        use std::fs;

        let client = WebdavClient::new(
            &server,
            "tester",
            "test-password",
            "/MinipadLargeFiles/",
            true,
        )
        .unwrap();
        let first = crate::notes::temp_dir("webdav-large-one");
        let second = crate::notes::temp_dir("webdav-large-two");
        let records = crate::notes::temp_dir("webdav-large-records");
        let video = "工作/assets/录像 1.mp4";
        let size = 48 * 1024 * 1024 + 123;
        let content = |seed: u32| -> Vec<u8> {
            (0..size as u32)
                .map(|i| (i.wrapping_mul(2_654_435_761).wrapping_add(seed) >> 13) as u8)
                .collect()
        };
        let digest = |bytes: &[u8]| syncer::hex_digest(&Sha256::digest(bytes));
        fs::create_dir_all(first.join("工作/assets")).unwrap();
        fs::write(first.join(video), content(1)).unwrap();
        fs::write(
            first.join("工作/页.md"),
            "[📎 录像 1.mp4](<assets/录像 1.mp4>)",
        )
        .unwrap();
        let opts = SyncOptions {
            images: true,
            first_mode: FirstSync::Merge,
            conflict_copy: true,
            confirm_deletes: false,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: false,
        };
        let journal_a = records.join("first.json");
        let journal_b = records.join("second.json");
        let up = syncer::sync_once(&client, &first, &journal_a, &opts, || Ok(())).unwrap();
        assert_eq!(up.uploaded, 2);
        let listed = client.list("工作/assets/").unwrap();
        let remote = listed.iter().find(|(p, _)| p == video).expect("uploaded");
        assert_eq!(remote.1.size, Some(size as u64));
        let down = syncer::sync_once(&client, &second, &journal_b, &opts, || Ok(())).unwrap();
        assert_eq!(down.downloaded, 2);
        assert_eq!(
            digest(&fs::read(second.join(video)).unwrap()),
            digest(&content(1))
        );
        assert!(!second.join(".sync-tmp").exists());
        // 没改过:两边都不再传
        for (root, journal) in [(&first, &journal_a), (&second, &journal_b)] {
            let again = syncer::sync_once(&client, root, journal, &opts, || Ok(())).unwrap();
            assert_eq!((again.uploaded, again.downloaded), (0, 0));
        }
        // 改了:带着 ETag 条件上传,另一边换成新的
        fs::write(first.join(video), content(2)).unwrap();
        let up = syncer::sync_once(&client, &first, &journal_a, &opts, || Ok(())).unwrap();
        assert_eq!(up.uploaded, 1);
        let down = syncer::sync_once(&client, &second, &journal_b, &opts, || Ok(())).unwrap();
        assert_eq!(down.downloaded, 1);
        assert_eq!(
            digest(&fs::read(second.join(video)).unwrap()),
            digest(&content(2))
        );
        // 两边都改了:本机的传上去,网盘那份留成冲突副本
        fs::write(first.join(video), content(3)).unwrap();
        fs::write(second.join(video), content(4)).unwrap();
        syncer::sync_once(&client, &first, &journal_a, &opts, || Ok(())).unwrap();
        let both = syncer::sync_once(&client, &second, &journal_b, &opts, || Ok(())).unwrap();
        assert_eq!(both.conflicts, 1);
        let copy = fs::read_dir(second.join("工作/assets"))
            .unwrap()
            .flatten()
            .find(|f| f.file_name().to_string_lossy().contains("冲突"))
            .expect("conflict copy");
        assert_eq!(digest(&fs::read(copy.path()).unwrap()), digest(&content(3)));
        let mut buffer = Vec::new();
        client.get_to(video, None, &mut buffer).unwrap();
        assert_eq!(digest(&buffer), digest(&content(4)));
        // 一边删了:另一边移进回收站
        fs::remove_file(second.join(video)).unwrap();
        fs::remove_file(copy.path()).unwrap();
        syncer::sync_once(&client, &second, &journal_b, &opts, || Ok(())).unwrap();
        syncer::sync_once(&client, &first, &journal_a, &opts, || Ok(())).unwrap();
        assert!(!first.join(video).exists());
        assert!(!first.join(".sync-tmp").exists());
        for path in [first, second, records] {
            fs::remove_dir_all(path).unwrap();
        }
    }

    #[test]
    fn webdav_live_first_sync_modes_rename_and_offline_resume() {
        let Ok(server) = std::env::var("MINIPAD_TEST_WEBDAV_URL") else {
            return;
        };
        use crate::syncer::{self, FirstSync, SyncOptions};
        use std::fs;

        let remote = WebdavClient::new(
            &server,
            "tester",
            "test-password",
            "/MinipadModeRemote/",
            true,
        )
        .unwrap();
        remote.mkcol("").unwrap();
        remote
            .put("shared.md", b"server version".to_vec(), None)
            .unwrap();
        remote
            .put("remote-only.md", b"from server".to_vec(), None)
            .unwrap();
        let local = crate::notes::temp_dir("webdav-first-remote");
        fs::write(local.join("shared.md"), "local version").unwrap();
        fs::write(local.join("local-only.md"), "local extra").unwrap();
        let journal = local.parent().unwrap().join(format!(
            "{}-state.json",
            local.file_name().unwrap().to_string_lossy()
        ));
        let settings = SyncOptions {
            images: true,
            first_mode: FirstSync::Remote,
            conflict_copy: true,
            confirm_deletes: true,
            delete_limit: 20,
            delete_divisor: 3,
            page_history: false,
        };
        syncer::sync_once(&remote, &local, &journal, &settings, || Ok(())).unwrap();
        assert_eq!(
            fs::read_to_string(local.join("shared.md")).unwrap(),
            "server version"
        );
        assert_eq!(
            fs::read_to_string(local.join("remote-only.md")).unwrap(),
            "from server"
        );
        assert!(!local.join("local-only.md").exists());
        assert!(local.join(".trash").exists());
        let trash = crate::notes::list_trash(&local).unwrap();
        assert!(trash.iter().any(|item| item.name == "shared"));
        let saved = trash.iter().find(|item| item.name == "shared").unwrap();
        assert_eq!(
            fs::read_to_string(local.join(".trash").join(&saved.id)).unwrap(),
            "local version"
        );

        let online = WebdavClient::new(
            &server,
            "tester",
            "test-password",
            "/MinipadModeLocal/",
            true,
        )
        .unwrap();
        online.mkcol("").unwrap();
        online
            .put("shared.md", b"server version".to_vec(), None)
            .unwrap();
        online
            .put("remote-only.md", b"from server".to_vec(), None)
            .unwrap();
        let local2 = crate::notes::temp_dir("webdav-first-local");
        fs::write(local2.join("shared.md"), "local version").unwrap();
        fs::write(local2.join("local-only.md"), "only local").unwrap();
        let journal2 = local2.parent().unwrap().join(format!(
            "{}-state.json",
            local2.file_name().unwrap().to_string_lossy()
        ));
        let offline = WebdavClient::new(
            "http://127.0.0.1:1/",
            "tester",
            "test-password",
            "/MinipadModeLocal/",
            true,
        )
        .unwrap();
        let local_mode = SyncOptions {
            first_mode: FirstSync::Local,
            ..settings.clone()
        };
        let offline_error =
            syncer::sync_once(&offline, &local2, &journal2, &local_mode, || Ok(())).unwrap_err();
        assert!(offline_error.contains("离线"), "{offline_error}");
        assert_eq!(
            fs::read_to_string(local2.join("shared.md")).unwrap(),
            "local version"
        );
        assert!(
            !journal2.exists(),
            "offline attempts do not create a misleading baseline"
        );
        syncer::sync_once(&online, &local2, &journal2, &local_mode, || Ok(())).unwrap();
        assert_eq!(online.get("shared.md").unwrap().0, b"local version");
        assert_eq!(online.get("local-only.md").unwrap().0, b"only local");
        assert!(
            online.get("remote-only.md").is_err(),
            "local-first moves extra remote files to trash"
        );
        let archived = online.list(".trash/").unwrap();
        assert!(!archived.is_empty());
        let old = archived
            .iter()
            .find(|(path, _)| path.contains("shared"))
            .unwrap();
        assert_eq!(online.get(&old.0).unwrap().0, b"server version");

        fs::rename(local2.join("local-only.md"), local2.join("renamed.md")).unwrap();
        syncer::sync_once(&online, &local2, &journal2, &local_mode, || Ok(())).unwrap();
        assert_eq!(online.get("renamed.md").unwrap().0, b"only local");
        assert!(
            online.get("local-only.md").is_err(),
            "rename moves old remote path to trash"
        );

        let merged = WebdavClient::new(
            &server,
            "tester",
            "test-password",
            "/MinipadModeMerge/",
            true,
        )
        .unwrap();
        merged.mkcol("").unwrap();
        merged
            .put("shared.md", b"remote draft".to_vec(), None)
            .unwrap();
        let local3 = crate::notes::temp_dir("webdav-first-merge");
        fs::write(local3.join("shared.md"), "local draft").unwrap();
        let journal3 = local3.parent().unwrap().join(format!(
            "{}-state.json",
            local3.file_name().unwrap().to_string_lossy()
        ));
        let merge_mode = SyncOptions {
            first_mode: FirstSync::Merge,
            ..settings
        };
        let result =
            syncer::sync_once(&merged, &local3, &journal3, &merge_mode, || Ok(())).unwrap();
        assert_eq!(result.conflicts, 1);
        assert_eq!(merged.get("shared.md").unwrap().0, b"local draft");
        assert!(
            fs::read_dir(&local3)
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().contains("冲突")),
            "both versions must exist after first merge"
        );
        for folder in [local, local2, local3] {
            fs::remove_dir_all(folder).unwrap();
        }
        for file in [journal, journal2, journal3] {
            fs::remove_file(file).unwrap();
        }
    }

    #[test]
    fn respects_retry_after_seconds_and_falls_back_safely() {
        assert_eq!(retry_after_seconds(Some("120")), 120);
        assert_eq!(retry_after_seconds(Some("99999")), 3600);
        assert_eq!(retry_after_seconds(Some("0")), 1);
        assert_eq!(retry_after_seconds(None), 60);
        assert_eq!(retry_after_seconds(Some("invalid")), 60);
    }

    #[test]
    fn rejects_malformed_xml() {
        assert!(parse_multistatus("<d:response>").is_err());
        assert!(parse_multistatus("<html><body>error</body></html>").is_err());
        assert!(parse_multistatus("").is_err());
    }
}
