//! Explorador de arquivos unificado: Host (SSH, local nativo, WSL) e containers Docker.
//!
//! Usa SFTP em sessões SSH para o host, `tokio::fs` no host local nativo e
//! comandos `exec` (`ls`, `head`/`base64`, `docker exec`, `docker cp`) para WSL
//! e containers Docker — sem instalar agente nenhum no servidor ou container.

use std::io::SeekFrom;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use chrono::{Datelike, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use russh_sftp::protocol::OpenFlags;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel as IpcChannel;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::mpsc;

use super::sftp::{
    create_private_dir, write_private_file, EditSaved, EDIT_POLL, MAX_INLINE_EDIT,
};
use super::sys::quote;
use super::AppState;
use crate::error::{AppError, AppResult};
use crate::ssh::sftp::{self, RemoteEntry};
use crate::ssh::SessionHandle;

const UNIX_PATH_PREFIX: &str =
    r#"PATH="$PATH:/usr/local/bin:/snap/bin:/sbin:/usr/sbin"; export PATH"#;

/// Limite de leitura na pré-visualização inline de texto (256 KiB).
const PREVIEW_MAX_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExplorerTarget {
    Host,
    Docker {
        id: String,
        #[serde(default)]
        #[allow(dead_code)]
        name: String,
    },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExplorerDockerContainer {
    pub id: String,
    pub name: String,
    pub image: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsListResult {
    pub path: String,
    pub entries: Vec<RemoteEntry>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewResult {
    pub content: String,
    pub size: u64,
    pub truncated: bool,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ZipCpuLimit {
    /// nice 19, ionice idle, CPUQuota=20% (quando disponível), compressão -1.
    Low,
    /// nice 10, ionice best-effort 7, CPUQuota=50% (quando disponível), compressão -3.
    Balanced,
    /// Sem limite extra, compressão -6.
    Fast,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ZipDownloadProgress {
    /// preparing | scanning | zipping | downloading | done
    pub phase: String,
    pub files_done: u64,
    pub files_total: u64,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub streams: u32,
    pub current_file: String,
    pub throttle_info: String,
    pub done: bool,
    pub cancelled: bool,
    pub error: Option<String>,
}

enum SessionEnv {
    Ssh,
    NativeLocal,
    Wsl(Option<String>),
}

fn session_env(handle: &SessionHandle) -> SessionEnv {
    let cid = handle.info.connection_id.as_str();
    if cid == crate::local::LOCAL_CONNECTION_ID {
        SessionEnv::NativeLocal
    } else if cid == crate::local::WSL_CONNECTION_ID {
        SessionEnv::Wsl(None)
    } else if let Some(distro) = crate::local::wsl_distro_from_connection_id(cid) {
        SessionEnv::Wsl(Some(distro.to_string()))
    } else {
        SessionEnv::Ssh
    }
}

fn wsl_command(distro: Option<&str>) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(crate::local::resolve_wsl_executable());
    if let Some(d) = distro {
        cmd.args(["-d", d]);
    }
    #[cfg(target_os = "windows")]
    cmd.creation_flags(crate::local::CREATE_NO_WINDOW);
    cmd
}

fn is_win_local(handle: &SessionHandle) -> bool {
    cfg!(target_os = "windows") && handle.info.connection_id == crate::local::LOCAL_CONNECTION_ID
}

fn ps_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn validate_container_id(id: &str) -> AppResult<()> {
    if id.is_empty()
        || id.starts_with('-')
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        return Err(AppError::msg("identificador de container inválido"));
    }
    Ok(())
}

fn validate_file_name(name: &str) -> AppResult<()> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return Err(AppError::msg("nome de arquivo inválido"));
    }
    Ok(())
}

fn friendly_docker_error(raw: &str, fallback: &str) -> String {
    let msg = raw.trim();
    if msg.is_empty() {
        return fallback.to_string();
    }
    let lower = msg.to_ascii_lowercase();
    if lower.contains("executable file not found") && lower.contains("sh") {
        return "Este container não possui /bin/sh (imagem distroless/minimal)".to_string();
    }
    if lower.contains("is not running") {
        return "O container está parado; inicie-o para explorar os arquivos".to_string();
    }
    msg.to_string()
}

fn docker_exec_cmd(handle: &SessionHandle, id: &str, inner_sh: &str) -> String {
    if is_win_local(handle) {
        format!("docker exec {id} sh -c {} 2>&1", ps_quote(inner_sh))
    } else {
        format!(
            "{UNIX_PATH_PREFIX}; docker exec {id} sh -c {} 2>&1",
            quote(inner_sh)
        )
    }
}

fn docker_host_cmd(handle: &SessionHandle, args: &str) -> String {
    if is_win_local(handle) {
        format!("docker {args} 2>&1")
    } else {
        format!("{UNIX_PATH_PREFIX}; docker {args} 2>&1")
    }
}

fn join_path(base: &str, name: &str) -> String {
    let is_win = base.contains('\\') && !base.contains('/');
    let sep = if is_win { '\\' } else { '/' };
    let clean_name = if is_win {
        name.replace('/', "\\")
    } else {
        name.to_string()
    };
    if base.ends_with('/') || base.ends_with('\\') {
        format!("{base}{clean_name}")
    } else {
        format!("{base}{sep}{clean_name}")
    }
}

fn clean_win_path(p: &Path) -> String {
    let s = p.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    s
}

/// Lista containers Docker em execução para o seletor de origem do Explorador.
/// Retorna lista vazia se Docker não estiver instalado ou ativo no host.
#[tauri::command]
pub async fn fs_docker_containers(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<Vec<ExplorerDockerContainer>> {
    let handle = state.sessions.get(&session_id).await?;
    let cmd = if is_win_local(&handle) {
        r#"if (Get-Command docker -ErrorAction SilentlyContinue) { docker ps --format "{{.ID}}`t{{.Names}}`t{{.Image}}" 2>$null }"#.to_string()
    } else {
        format!(
            "{UNIX_PATH_PREFIX}; command -v docker >/dev/null 2>&1 && docker ps --format '{{{{.ID}}}}\t{{{{.Names}}}}\t{{{{.Image}}}}' 2>/dev/null || true"
        )
    };

    let Ok((exit_code, out)) = handle.exec(cmd).await else {
        return Ok(Vec::new());
    };
    if exit_code != 0 {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(&out);
    Ok(parse_explorer_docker_containers(&text))
}

fn parse_explorer_docker_containers(text: &str) -> Vec<ExplorerDockerContainer> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.splitn(3, '\t');
        let (Some(id), Some(name), Some(image)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        if id.trim().is_empty() || name.trim().is_empty() {
            continue;
        }
        out.push(ExplorerDockerContainer {
            id: id.trim().to_string(),
            name: name.trim().to_string(),
            image: image.trim().to_string(),
        });
    }
    out
}

/// Resolve o diretório inicial do alvo (home do usuário no Host ou `WorkingDir` do container).
#[tauri::command]
pub async fn fs_home(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
) -> AppResult<String> {
    let handle = state.sessions.get(&session_id).await?;
    match target {
        ExplorerTarget::Host => match session_env(&handle) {
            SessionEnv::Ssh => {
                let s = handle.sftp().await?;
                sftp::canonicalize(&s, ".").await
            }
            SessionEnv::NativeLocal => Ok(sftp::home_dir()),
            SessionEnv::Wsl(_) => {
                let (_code, out) = handle
                    .exec(r#"cd ~ 2>/dev/null && pwd -P || printf '%s\n' "${HOME:-/}""#.into())
                    .await?;
                let home = String::from_utf8_lossy(&out).trim().to_string();
                Ok(if home.starts_with('/') { home } else { "/".into() })
            }
        },
        ExplorerTarget::Docker { id, .. } => {
            validate_container_id(&id)?;
            let cmd = if is_win_local(&handle) {
                format!(r#"docker inspect --format "{{{{.Config.WorkingDir}}}}" {id} 2>$null"#)
            } else {
                format!(
                    "{UNIX_PATH_PREFIX}; docker inspect --format '{{{{.Config.WorkingDir}}}}' {id} 2>/dev/null"
                )
            };
            let (code, out) = handle.exec(cmd).await?;
            if code != 0 {
                return Ok("/".into());
            }
            let dir = String::from_utf8_lossy(&out)
                .lines()
                .next()
                .map(str::trim)
                .unwrap_or_default()
                .to_string();
            Ok(if dir.starts_with('/') { dir } else { "/".into() })
        }
    }
}

/// Lista um diretório no Host (SSH, local nativo, WSL) ou dentro de um container Docker.
#[tauri::command]
pub async fn fs_list(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    path: String,
) -> AppResult<FsListResult> {
    let handle = state.sessions.get(&session_id).await?;
    let clean_path = if path.trim().is_empty() {
        ".".to_string()
    } else {
        path
    };

    match target {
        ExplorerTarget::Host => match session_env(&handle) {
            SessionEnv::Ssh => {
                let s = handle.sftp().await?;
                let target_path = if clean_path == "~" { "." } else { &clean_path };
                let resolved = sftp::canonicalize(&s, target_path).await?;
                let entries = sftp::list(&s, &resolved).await?;
                Ok(FsListResult {
                    path: resolved,
                    entries,
                })
            }
            SessionEnv::NativeLocal => {
                let target_path = if clean_path == "~" {
                    ".".to_string()
                } else {
                    clean_path
                };
                tokio::task::spawn_blocking(move || list_native_local(&target_path))
                    .await
                    .map_err(|e| AppError::msg(e.to_string()))?
            }
            SessionEnv::Wsl(_) => {
                let target_arg = if clean_path == "." || clean_path == "~" {
                    "\"$HOME\"".to_string()
                } else {
                    quote(&clean_path)
                };
                let script = build_unix_ls_script(&target_arg);
                let (code, out) = handle.exec(script).await?;
                let text = String::from_utf8_lossy(&out);
                if code != 0 {
                    return Err(AppError::msg(
                        text.trim()
                            .lines()
                            .last()
                            .unwrap_or("não foi possível listar o diretório")
                            .to_string(),
                    ));
                }
                Ok(parse_ls_sections(&text, &clean_path))
            }
        },
        ExplorerTarget::Docker { id, .. } => {
            validate_container_id(&id)?;
            let target_arg = if clean_path == "~" || clean_path == "." {
                "\"${HOME:-/}\"".to_string()
            } else {
                quote(&clean_path)
            };
            let inner = build_unix_ls_script(&target_arg);
            let cmd = docker_exec_cmd(&handle, &id, &inner);
            let (code, out) = handle.exec(cmd).await?;
            let text = String::from_utf8_lossy(&out);
            if code != 0 {
                let err = text
                    .lines()
                    .filter(|l| !l.trim().starts_with("##"))
                    .collect::<Vec<_>>()
                    .join(" ");
                return Err(AppError::msg(friendly_docker_error(
                    &err,
                    "não foi possível listar o diretório do container",
                )));
            }
            Ok(parse_ls_sections(&text, &clean_path))
        }
    }
}

fn build_unix_ls_script(quoted_or_var_path: &str) -> String {
    format!(
        r#"cd -- {quoted_or_var_path} 2>&1 || exit 1
echo '##PWD'
pwd -P
echo '##LS'
LC_ALL=C ls -lA --time-style=+%s 2>/dev/null || LC_ALL=C ls -lA --full-time 2>/dev/null || LC_ALL=C ls -lA 2>/dev/null"#
    )
}

fn list_native_local(path: &str) -> AppResult<FsListResult> {
    let target = if path == "." {
        Path::new(&sftp::home_dir()).to_path_buf()
    } else {
        Path::new(path).to_path_buf()
    };
    let canonical = std::fs::canonicalize(&target)?;
    let canonical_str = clean_win_path(&canonical);

    let mut out = Vec::new();
    for item in std::fs::read_dir(&canonical)? {
        let entry = item?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == "." || name == ".." {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let ft = meta.file_type();
        let kind = if ft.is_symlink() {
            // Para symlinks em diretórios locais, preservamos "dir" se apontar para pasta
            // para facilitar navegação natural, ou "symlink" caso contrário.
            if std::fs::metadata(entry.path()).is_ok_and(|m| m.is_dir()) {
                "dir"
            } else {
                "symlink"
            }
        } else if ft.is_dir() {
            "dir"
        } else if ft.is_file() {
            "file"
        } else {
            "other"
        };

        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as u32);

        #[cfg(unix)]
        let (permissions, uid, gid) = {
            use std::os::unix::fs::MetadataExt;
            (Some(meta.mode() & 0o7777), Some(meta.uid()), Some(meta.gid()))
        };
        #[cfg(not(unix))]
        let (permissions, uid, gid) = (None, None, None);

        out.push(RemoteEntry {
            path: join_path(&canonical_str, &name),
            name,
            kind: kind.to_string(),
            size: meta.len(),
            permissions,
            mtime,
            uid,
            gid,
            user: None,
            group: None,
        });
    }

    sort_entries(&mut out);
    Ok(FsListResult {
        path: canonical_str,
        entries: out,
    })
}

fn sort_entries(entries: &mut [RemoteEntry]) {
    entries.sort_by(|a, b| {
        let da = (a.kind != "dir") as u8;
        let db = (b.kind != "dir") as u8;
        da.cmp(&db)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

fn parse_ls_sections(text: &str, fallback_path: &str) -> FsListResult {
    let sections = super::net::sections(text);
    let pwd = sections
        .get("PWD")
        .and_then(|s| s.lines().map(str::trim).find(|l| !l.is_empty()))
        .unwrap_or(fallback_path)
        .to_string();
    let ls_text = sections.get("LS").map(String::as_str).unwrap_or_default();
    let mut entries = parse_ls_output(&pwd, ls_text);
    sort_entries(&mut entries);
    FsListResult { path: pwd, entries }
}

fn parse_ls_output(base: &str, text: &str) -> Vec<RemoteEntry> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(entry) = parse_ls_line(base, line) {
            out.push(entry);
        }
    }
    out
}

fn parse_ls_line(base: &str, line: &str) -> Option<RemoteEntry> {
    let trimmed = line.trim_start();
    if trimmed.is_empty() || trimmed.starts_with("total ") {
        return None;
    }

    // Coleta pares (início, fim) de cada token separado por espaço para depois
    // fatiar o nome preservando múltiplos espaços internos intactos.
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        spans.push((start, i));
        if spans.len() >= 10 {
            break;
        }
    }

    if spans.len() < 7 {
        return None;
    }

    let tok = |idx: usize| -> &str { &line[spans[idx].0..spans[idx].1] };
    let mode_str = tok(0);
    if mode_str.len() < 10 {
        return None;
    }
    let first_ch = mode_str.chars().next()?;
    let kind = match first_ch {
        'd' => "dir",
        'l' => "symlink",
        '-' => "file",
        'b' | 'c' | 'p' | 's' => "other",
        _ => return None,
    };
    let permissions = parse_mode_string(mode_str);
    let user = tok(2).to_string();
    let group = tok(3).to_string();

    // Dispositivos em `/dev` (`c` ou `b`) mostram `major, minor` (2 tokens) no lugar de `size`.
    let is_dev = matches!(first_ch, 'b' | 'c') && tok(4).ends_with(',');
    let (size, date_idx) = if is_dev {
        (0u64, 6)
    } else {
        (tok(4).parse::<u64>().unwrap_or(0), 5)
    };

    if spans.len() <= date_idx {
        return None;
    }

    // Detecta o formato da data emitida pelo `ls`:
    // 1) GNU `--time-style=+%s` -> 1 token numérico (epoch)
    // 2) BusyBox `--full-time`  -> 3 tokens: YYYY-MM-DD HH:MM:SS[.ns] +ZZZZ
    // 3) POSIX padrão           -> 3 tokens: Mon DD (HH:MM | YYYY)
    let (mtime, last_header_idx) = if tok(date_idx).chars().all(|c| c.is_ascii_digit()) {
        let ts = tok(date_idx).parse::<u32>().ok();
        (ts, date_idx)
    } else if spans.len() > date_idx + 2 && is_iso_date(tok(date_idx)) {
        let ts = parse_iso_ls_time(tok(date_idx), tok(date_idx + 1), tok(date_idx + 2));
        (ts, date_idx + 2)
    } else if spans.len() > date_idx + 2 {
        let ts = parse_posix_ls_time(tok(date_idx), tok(date_idx + 1), tok(date_idx + 2));
        (ts, date_idx + 2)
    } else {
        return None;
    };

    let after_header = spans[last_header_idx].1;
    let raw_name = line[after_header..].trim_start_matches(' ');
    if raw_name.is_empty() {
        return None;
    }

    let name = if kind == "symlink" {
        raw_name
            .split_once(" -> ")
            .map(|(n, _)| n)
            .unwrap_or(raw_name)
    } else {
        raw_name
    };

    if name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return None;
    }

    Some(RemoteEntry {
        path: join_path(base, name),
        name: name.to_string(),
        kind: kind.to_string(),
        size,
        permissions,
        mtime,
        uid: user.parse::<u32>().ok(),
        gid: group.parse::<u32>().ok(),
        user: Some(user),
        group: Some(group),
    })
}

fn parse_mode_string(mode: &str) -> Option<u32> {
    let chars: Vec<char> = mode.chars().take(10).collect();
    if chars.len() < 10 {
        return None;
    }
    let mut bits = 0u32;
    if chars[1] == 'r' {
        bits |= 0o400;
    }
    if chars[2] == 'w' {
        bits |= 0o200;
    }
    match chars[3] {
        'x' => bits |= 0o100,
        's' => bits |= 0o4100,
        'S' => bits |= 0o4000,
        _ => {}
    }
    if chars[4] == 'r' {
        bits |= 0o040;
    }
    if chars[5] == 'w' {
        bits |= 0o020;
    }
    match chars[6] {
        'x' => bits |= 0o010,
        's' => bits |= 0o2010,
        'S' => bits |= 0o2000,
        _ => {}
    }
    if chars[7] == 'r' {
        bits |= 0o004;
    }
    if chars[8] == 'w' {
        bits |= 0o002;
    }
    match chars[9] {
        'x' => bits |= 0o001,
        't' => bits |= 0o1001,
        'T' => bits |= 0o1000,
        _ => {}
    }
    Some(bits)
}

fn is_iso_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..10].iter().all(u8::is_ascii_digit)
}

fn parse_iso_ls_time(date: &str, time: &str, tz: &str) -> Option<u32> {
    let d = NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    let time_no_frac = time.split('.').next().unwrap_or(time);
    let t = NaiveTime::parse_from_str(time_no_frac, "%H:%M:%S").ok()?;
    let ndt = NaiveDateTime::new(d, t);

    let offset_secs = if tz.len() == 5 && (tz.starts_with('+') || tz.starts_with('-')) {
        let sign = if tz.starts_with('-') { -1 } else { 1 };
        let hh = tz[1..3].parse::<i32>().ok()?;
        let mm = tz[3..5].parse::<i32>().ok()?;
        sign * (hh * 3600 + mm * 60)
    } else {
        0
    };
    let offset = FixedOffset::east_opt(offset_secs)?;
    let dt = offset.from_local_datetime(&ndt).single()?;
    u32::try_from(dt.timestamp().max(0)).ok()
}

fn parse_posix_ls_time(mon: &str, day: &str, time_or_year: &str) -> Option<u32> {
    let month = match mon {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let day_num: u32 = day.parse().ok()?;
    let now = Utc::now();

    let dt = if let Some((h, m)) = time_or_year.split_once(':') {
        let hour: u32 = h.parse().ok()?;
        let min: u32 = m.parse().ok()?;
        let mut year = now.year();
        let make = |y: i32| -> Option<chrono::DateTime<Utc>> {
            let d = NaiveDate::from_ymd_opt(y, month, day_num)?;
            let t = NaiveTime::from_hms_opt(hour, min, 0)?;
            Some(Utc.from_utc_datetime(&NaiveDateTime::new(d, t)))
        };
        let mut candidate = make(year).or_else(|| make(year - 1))?;
        if candidate.timestamp() > now.timestamp() + 86400 {
            year -= 1;
            if let Some(prev) = make(year) {
                candidate = prev;
            }
        }
        candidate
    } else {
        let year: i32 = time_or_year.parse().ok()?;
        let d = NaiveDate::from_ymd_opt(year, month, day_num)?;
        let t = NaiveTime::from_hms_opt(0, 0, 0)?;
        Utc.from_utc_datetime(&NaiveDateTime::new(d, t))
    };

    u32::try_from(dt.timestamp().max(0)).ok()
}

/// Lê os primeiros 256 KiB de um arquivo para pré-visualização inline de texto,
/// sem baixar o arquivo para o computador local.
#[tauri::command]
pub async fn fs_read_preview(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    path: String,
) -> AppResult<FilePreviewResult> {
    let handle = state.sessions.get(&session_id).await?;
    match target {
        ExplorerTarget::Host => match session_env(&handle) {
            SessionEnv::Ssh => {
                let s = handle.sftp().await?;
                let meta = s.metadata(path.clone()).await?;
                let total_size = meta.size.unwrap_or(0);
                let mut f = s.open(path).await?;
                let mut buf = Vec::with_capacity(PREVIEW_MAX_BYTES.min(total_size as usize + 1));
                let mut chunk = [0u8; 32 * 1024];
                let mut hit_cap = false;
                loop {
                    let left = PREVIEW_MAX_BYTES - buf.len();
                    if left == 0 {
                        // Confirma se há pelo menos mais 1 byte quando `size` não veio preenchido.
                        let extra = f.read(&mut chunk[..1]).await?;
                        hit_cap = extra > 0 || total_size > PREVIEW_MAX_BYTES as u64;
                        break;
                    }
                    let max_read = left.min(chunk.len());
                    let n = f.read(&mut chunk[..max_read]).await?;
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let final_size = if total_size > 0 {
                    total_size
                } else {
                    buf.len() as u64
                };
                Ok(build_preview_result(&buf, final_size, hit_cap))
            }
            SessionEnv::NativeLocal => read_preview_native_local(&path).await,
            SessionEnv::Wsl(_) => {
                let inner = build_preview_script(&path);
                let (code, out) = handle.exec(inner).await?;
                if code != 0 {
                    return Err(AppError::msg(
                        String::from_utf8_lossy(&out).trim().to_string(),
                    ));
                }
                parse_preview_output(&out)
            }
        },
        ExplorerTarget::Docker { id, .. } => {
            validate_container_id(&id)?;
            let inner = build_preview_script(&path);
            let cmd = docker_exec_cmd(&handle, &id, &inner);
            let (code, out) = handle.exec(cmd).await?;
            if code != 0 {
                let msg = String::from_utf8_lossy(&out);
                return Err(AppError::msg(friendly_docker_error(
                    &msg,
                    "não foi possível ler o arquivo no container",
                )));
            }
            parse_preview_output(&out)
        }
    }
}

async fn read_preview_native_local(path: &str) -> AppResult<FilePreviewResult> {
    let meta = tokio::fs::metadata(path).await?;
    if meta.is_dir() {
        return Err(AppError::msg("o caminho selecionado é um diretório"));
    }
    let total_size = meta.len();
    let mut f = tokio::fs::File::open(path).await?;
    let mut buf = Vec::with_capacity((PREVIEW_MAX_BYTES + 1).min(total_size as usize + 1));
    let mut chunk = [0u8; 32 * 1024];
    while buf.len() <= PREVIEW_MAX_BYTES {
        let to_read = (PREVIEW_MAX_BYTES + 1 - buf.len()).min(chunk.len());
        let n = f.read(&mut chunk[..to_read]).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let truncated = buf.len() > PREVIEW_MAX_BYTES;
    if truncated {
        buf.truncate(PREVIEW_MAX_BYTES);
    }
    Ok(build_preview_result(&buf, total_size, truncated))
}

fn build_preview_script(path: &str) -> String {
    let q = quote(path);
    format!(
        r#"f={q}
if [ -d "$f" ]; then echo "o caminho é um diretório" >&2; exit 1; fi
if [ ! -e "$f" ]; then echo "arquivo não encontrado" >&2; exit 1; fi
if [ ! -r "$f" ]; then head -c 1 -- "$f" >/dev/null; exit 1; fi
sz=$(wc -c < "$f" 2>/dev/null || echo 0)
printf '%s\n' "$sz"
if command -v base64 >/dev/null 2>&1; then
  echo '##B64'
  (head -c {PREVIEW_MAX_BYTES} -- "$f" 2>/dev/null || dd if="$f" bs=4096 count=64 2>/dev/null) | base64
else
  echo '##RAW'
  head -c {PREVIEW_MAX_BYTES} -- "$f" 2>/dev/null || dd if="$f" bs=4096 count=64 2>/dev/null
fi"#
    )
}

fn parse_preview_output(raw: &[u8]) -> AppResult<FilePreviewResult> {
    let Some(first_nl) = raw.iter().position(|&b| b == b'\n') else {
        return Err(AppError::msg("resposta inválida ao ler arquivo"));
    };
    let size = String::from_utf8_lossy(&raw[..first_nl])
        .trim()
        .parse::<u64>()
        .unwrap_or(0);
    let rest = &raw[first_nl + 1..];

    let bytes = if let Some(after_b64) = rest.strip_prefix(b"##B64\n") {
        let cleaned: Vec<u8> = after_b64
            .iter()
            .copied()
            .filter(|&b| b != b'\r' && b != b'\n')
            .collect();
        base64::engine::general_purpose::STANDARD
            .decode(cleaned)
            .map_err(|e| AppError::msg(format!("falha ao decodificar arquivo: {e}")))?
    } else if let Some(after_b64_cr) = rest.strip_prefix(b"##B64\r\n") {
        let cleaned: Vec<u8> = after_b64_cr
            .iter()
            .copied()
            .filter(|&b| b != b'\r' && b != b'\n')
            .collect();
        base64::engine::general_purpose::STANDARD
            .decode(cleaned)
            .map_err(|e| AppError::msg(format!("falha ao decodificar arquivo: {e}")))?
    } else if let Some(after_raw) = rest.strip_prefix(b"##RAW\n") {
        after_raw.to_vec()
    } else {
        rest.to_vec()
    };

    let final_size = if size > 0 { size } else { bytes.len() as u64 };
    let truncated = final_size > PREVIEW_MAX_BYTES as u64 || bytes.len() >= PREVIEW_MAX_BYTES && size > bytes.len() as u64;
    Ok(build_preview_result(&bytes, final_size, truncated))
}

fn build_preview_result(bytes: &[u8], total_size: u64, truncated: bool) -> FilePreviewResult {
    if bytes.contains(&0) {
        return FilePreviewResult {
            content: String::new(),
            size: total_size,
            truncated: false,
            is_binary: true,
        };
    }
    FilePreviewResult {
        content: String::from_utf8_lossy(bytes).into_owned(),
        size: total_size,
        truncated,
        is_binary: false,
    }
}

/// Cria diretório no Host ou dentro do container Docker.
#[tauri::command]
pub async fn fs_mkdir(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    path: String,
) -> AppResult<()> {
    let handle = state.sessions.get(&session_id).await?;
    match target {
        ExplorerTarget::Host => match session_env(&handle) {
            SessionEnv::Ssh => {
                handle.sftp().await?.create_dir(path).await?;
                Ok(())
            }
            SessionEnv::NativeLocal => {
                tokio::fs::create_dir(path).await?;
                Ok(())
            }
            SessionEnv::Wsl(_) => {
                exec_checked(&handle, format!("mkdir -- {} 2>&1", quote(&path)), "falha ao criar pasta").await
            }
        },
        ExplorerTarget::Docker { id, .. } => {
            validate_container_id(&id)?;
            let cmd = docker_exec_cmd(&handle, &id, &format!("mkdir -- {}", quote(&path)));
            exec_docker_checked(&handle, cmd, "falha ao criar pasta no container").await
        }
    }
}

/// Renomeia/move arquivo ou diretório no Host ou container Docker.
#[tauri::command]
pub async fn fs_rename(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    from: String,
    to: String,
) -> AppResult<()> {
    let handle = state.sessions.get(&session_id).await?;
    match target {
        ExplorerTarget::Host => match session_env(&handle) {
            SessionEnv::Ssh => {
                handle.sftp().await?.rename(from, to).await?;
                Ok(())
            }
            SessionEnv::NativeLocal => {
                tokio::fs::rename(from, to).await?;
                Ok(())
            }
            SessionEnv::Wsl(_) => {
                exec_checked(
                    &handle,
                    format!("mv -- {} {} 2>&1", quote(&from), quote(&to)),
                    "falha ao renomear",
                )
                .await
            }
        },
        ExplorerTarget::Docker { id, .. } => {
            validate_container_id(&id)?;
            let cmd = docker_exec_cmd(
                &handle,
                &id,
                &format!("mv -- {} {}", quote(&from), quote(&to)),
            );
            exec_docker_checked(&handle, cmd, "falha ao renomear no container").await
        }
    }
}

/// Remove arquivo ou diretório (com todo o conteúdo) no Host ou container.
///
/// `sudo` repete a exclusão com privilégio de administrador, para o que o
/// usuário da sessão não pode apagar. Sem `sudo_password` usa `sudo -n`, que
/// só passa onde não há pedido de senha; com ela, a senha vai pela entrada
/// padrão do comando — nunca pela linha de comando.
#[tauri::command]
pub async fn fs_remove(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    path: String,
    is_dir: bool,
    sudo: Option<bool>,
    sudo_password: Option<String>,
) -> AppResult<()> {
    let sudo = sudo.unwrap_or(false);
    let handle = state.sessions.get(&session_id).await?;
    // Apagar uma árvore inteira não tem volta: caminhos relativos, com `..` ou
    // que sejam um diretório de sistema são recusados antes de qualquer comando.
    if is_dir || sudo {
        guard_recursive_remove(&path, matches!(session_env(&handle), SessionEnv::NativeLocal))?;
    }
    // `-f` também nos arquivos: sem terminal o `rm` não pergunta nada, e com
    // `sudo` o arquivo protegido contra escrita é exatamente o caso de uso.
    let rm = format!("rm {} -- {}", if is_dir { "-rf" } else { "-f" }, quote(&path));

    match target {
        ExplorerTarget::Host => match session_env(&handle) {
            SessionEnv::Ssh if sudo => {
                // LC_ALL=C: as mensagens do sudo voltam em inglês, e é por elas
                // que a interface sabe se falta a senha ou se ela está errada.
                let (code, out) = match sudo_password {
                    Some(password) => {
                        let mut input = password.into_bytes();
                        input.push(b'\n');
                        handle
                            .exec_with_input(
                                format!("LC_ALL=C sudo -S -p '' {rm} 2>&1"),
                                input,
                                Duration::from_secs(600),
                            )
                            .await?
                    }
                    None => handle.exec(format!("LC_ALL=C sudo -n {rm} 2>&1")).await?,
                };
                if code != 0 {
                    let msg = String::from_utf8_lossy(&out).trim().to_string();
                    return Err(AppError::msg(if msg.is_empty() {
                        "falha ao excluir como administrador".to_string()
                    } else {
                        msg
                    }));
                }
                Ok(())
            }
            SessionEnv::Ssh if is_dir => {
                // Uma árvore grande passa do teto do exec comum; o stream não
                // tem limite de tempo e guarda só o começo da saída de erro.
                run_stream_checked(
                    &handle,
                    format!("LC_ALL=C {rm} 2>&1"),
                    Arc::new(AtomicBool::new(false)),
                    "falha ao excluir a pasta",
                )
                .await
            }
            SessionEnv::Ssh => {
                handle.sftp().await?.remove_file(path).await?;
                Ok(())
            }
            SessionEnv::NativeLocal => {
                if sudo {
                    return Err(AppError::msg(
                        "elevação não está disponível no terminal local — use `sudo` no terminal",
                    ));
                }
                if is_dir {
                    tokio::fs::remove_dir_all(path).await?;
                } else {
                    tokio::fs::remove_file(path).await?;
                }
                Ok(())
            }
            SessionEnv::Wsl(_) => {
                if sudo && sudo_password.is_some() {
                    return Err(AppError::msg(
                        "no WSL a elevação só funciona sem senha — use `sudo` no terminal",
                    ));
                }
                let prefix = if sudo { "sudo -n " } else { "" };
                exec_checked(
                    &handle,
                    format!("LC_ALL=C {prefix}{rm} 2>&1"),
                    "falha ao excluir",
                )
                .await
            }
        },
        ExplorerTarget::Docker { id, .. } => {
            validate_container_id(&id)?;
            let cmd = docker_exec_cmd(&handle, &id, &rm);
            exec_docker_checked(&handle, cmd, "falha ao excluir no container").await
        }
    }
}

/// Diretórios que nenhuma exclusão recursiva pode ter como alvo.
const PROTECTED_DIRS: &[&str] = &[
    "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/media", "/mnt",
    "/opt", "/proc", "/root", "/run", "/sbin", "/snap", "/srv", "/sys", "/tmp", "/usr",
    "/usr/bin", "/usr/lib", "/usr/local", "/usr/sbin", "/usr/share", "/var", "/var/lib",
    "/var/log",
];

fn guard_recursive_remove(path: &str, native_local: bool) -> AppResult<()> {
    // No Windows local os caminhos têm outra forma; ali a exclusão é a do
    // próprio sistema de arquivos, sem shell nem elevação.
    if native_local && cfg!(target_os = "windows") {
        return Ok(());
    }
    let trimmed = path.trim_end_matches('/');
    if !path.starts_with('/') || path.split('/').any(|part| part == ".." || part == ".") {
        return Err(AppError::msg("caminho inválido para exclusão"));
    }
    if trimmed.is_empty() || PROTECTED_DIRS.contains(&trimmed) {
        return Err(AppError::msg(format!(
            "{path} é um diretório de sistema e não pode ser excluído por aqui"
        )));
    }
    Ok(())
}

/// Altera permissões octais (`chmod`) no Host ou container Docker.
#[tauri::command]
pub async fn fs_chmod(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    path: String,
    mode: u32,
) -> AppResult<()> {
    let masked = mode & 0o7777;
    let handle = state.sessions.get(&session_id).await?;
    match target {
        ExplorerTarget::Host => match session_env(&handle) {
            SessionEnv::Ssh => {
                let s = handle.sftp().await?;
                let mut meta = s.metadata(path.clone()).await?;
                let type_bits = meta.permissions.unwrap_or(0) & !0o7777;
                meta.permissions = Some(type_bits | masked);
                s.set_metadata(path, meta).await?;
                Ok(())
            }
            SessionEnv::NativeLocal => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(masked))
                        .await?;
                    Ok(())
                }
                #[cfg(not(unix))]
                {
                    let _ = (path, masked);
                    Err(AppError::msg(
                        "permissões POSIX (chmod) não se aplicam ao sistema local do Windows",
                    ))
                }
            }
            SessionEnv::Wsl(_) => {
                exec_checked(
                    &handle,
                    format!("chmod {masked:o} -- {} 2>&1", quote(&path)),
                    "falha ao alterar permissões",
                )
                .await
            }
        },
        ExplorerTarget::Docker { id, .. } => {
            validate_container_id(&id)?;
            let cmd = docker_exec_cmd(&handle, &id, &format!("chmod {masked:o} -- {}", quote(&path)));
            exec_docker_checked(&handle, cmd, "falha ao alterar permissões no container").await
        }
    }
}

/// Baixa um arquivo do Host local/WSL ou de dentro de um container Docker para `local_path`.
#[tauri::command]
pub async fn fs_download(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    remote_path: String,
    local_path: String,
) -> AppResult<()> {
    let handle = state.sessions.get(&session_id).await?;
    if let Some(parent) = Path::new(&local_path).parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }

    match (target, session_env(&handle)) {
        (ExplorerTarget::Host, SessionEnv::NativeLocal) => {
            tokio::fs::copy(&remote_path, &local_path).await?;
            Ok(())
        }
        (ExplorerTarget::Host, SessionEnv::Wsl(distro)) => {
            wsl_copy_to_local(distro.as_deref(), &remote_path, &local_path).await
        }
        (ExplorerTarget::Host, SessionEnv::Ssh) => {
            let s = handle.sftp().await?;
            let mut rf = s.open(remote_path).await?;
            let mut lf = tokio::fs::File::create(&local_path).await?;
            tokio::io::copy(&mut rf, &mut lf).await?;
            lf.flush().await?;
            Ok(())
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::Ssh) => {
            validate_container_id(&id)?;
            let tmp_remote = format!("/tmp/fs-ssh-cp-{}", uuid::Uuid::new_v4());
            let copy_res = exec_docker_checked(
                &handle,
                docker_host_cmd(
                    &handle,
                    &format!("cp -L {id}:{} {}", quote(&remote_path), quote(&tmp_remote)),
                ),
                "falha ao copiar arquivo do container",
            )
            .await;
            if let Err(e) = copy_res {
                let _ = handle
                    .exec(format!("rm -rf -- {}", quote(&tmp_remote)))
                    .await;
                return Err(e);
            }

            let res = async {
                let s = handle.sftp().await?;
                let meta = s.metadata(tmp_remote.clone()).await?;
                if meta.is_dir() {
                    return Err(AppError::msg(
                        "baixe arquivos individuais (o caminho selecionado é uma pasta)",
                    ));
                }
                let mut rf = s.open(tmp_remote.clone()).await?;
                let mut lf = tokio::fs::File::create(&local_path).await?;
                tokio::io::copy(&mut rf, &mut lf).await?;
                lf.flush().await?;
                Ok(())
            }
            .await;

            let _ = handle
                .exec(format!("rm -rf -- {}", quote(&tmp_remote)))
                .await;
            res
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::NativeLocal) => {
            validate_container_id(&id)?;
            let cmd = if is_win_local(&handle) {
                format!(
                    "docker cp -L {}:{} {} 2>&1",
                    id,
                    ps_quote(&remote_path),
                    ps_quote(&local_path)
                )
            } else {
                format!(
                    "{UNIX_PATH_PREFIX}; docker cp -L {id}:{} {} 2>&1",
                    quote(&remote_path),
                    quote(&local_path)
                )
            };
            exec_docker_checked(&handle, cmd, "falha ao copiar arquivo do container").await
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::Wsl(distro)) => {
            validate_container_id(&id)?;
            let tmp_wsl = format!("/tmp/fs-ssh-cp-{}", uuid::Uuid::new_v4());
            let copy_res = exec_docker_checked(
                &handle,
                docker_host_cmd(
                    &handle,
                    &format!("cp -L {id}:{} {}", quote(&remote_path), quote(&tmp_wsl)),
                ),
                "falha ao copiar arquivo do container",
            )
            .await;
            if let Err(e) = copy_res {
                let _ = handle.exec(format!("rm -rf -- {}", quote(&tmp_wsl))).await;
                return Err(e);
            }
            let res = wsl_copy_to_local(distro.as_deref(), &tmp_wsl, &local_path).await;
            let _ = handle.exec(format!("rm -rf -- {}", quote(&tmp_wsl))).await;
            res
        }
    }
}

/// Baixa uma pasta (do Host ou de dentro de um container Docker) como `.zip`,
/// criando o arquivo com limitação de CPU selecionável e progresso em tempo real.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fs_download_zip(
    state: State<'_, AppState>,
    session_id: String,
    transfer_id: String,
    target: ExplorerTarget,
    remote_path: String,
    local_path: String,
    cpu_limit: ZipCpuLimit,
    on_progress: IpcChannel<ZipDownloadProgress>,
) -> AppResult<()> {
    let handle = state.sessions.get(&session_id).await?;
    let (parent_dir, folder_name) = split_parent_and_name(&remote_path)?;
    if let ExplorerTarget::Docker { ref id, .. } = target {
        validate_container_id(id)?;
    }

    if let Some(parent) = Path::new(&local_path).parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }

    let cancel = state.transfers.register(&transfer_id);
    let token = format!("fs-ssh-zip-{}", uuid::Uuid::new_v4());
    let env = session_env(&handle);
    let win_local = is_win_local(&handle);

    let mut tmp_stage: Option<String> = None;
    let mut tmp_zip_remote: Option<String> = None;

    let res: AppResult<()> = async {
        // 1) Se for container Docker, copia a pasta para um stage temporário no host.
        let (zip_parent, zip_folder) = match &target {
            ExplorerTarget::Host => (parent_dir.clone(), folder_name.clone()),
            ExplorerTarget::Docker { id, .. } => {
                let stage_dir = if win_local {
                    std::env::temp_dir()
                        .join(&token)
                        .to_string_lossy()
                        .into_owned()
                } else {
                    format!("/tmp/{token}-dir")
                };
                tmp_stage = Some(stage_dir.clone());

                let _ = on_progress.send(ZipDownloadProgress {
                    phase: "preparing".into(),
                    files_done: 0,
                    files_total: 0,
                    bytes_done: 0,
                    bytes_total: 0,
                    streams: 0,
                    current_file: format!("Copiando {folder_name} do container…"),
                    throttle_info: limit_label(cpu_limit).to_string(),
                    done: false,
                    cancelled: false,
                    error: None,
                });

                let cp_cmd = if win_local {
                    let stage_dest = join_path(&stage_dir, &folder_name);
                    format!(
                        "New-Item -ItemType Directory -Force -Path {} | Out-Null; docker cp -L {}:{} {} 2>&1",
                        ps_quote(&stage_dir),
                        id,
                        ps_quote(&remote_path),
                        ps_quote(&stage_dest),
                    )
                } else {
                    let stage_dest = format!("{stage_dir}/{folder_name}");
                    let prefix = match cpu_limit {
                        ZipCpuLimit::Low => "nice -n 19 ",
                        ZipCpuLimit::Balanced => "nice -n 10 ",
                        ZipCpuLimit::Fast => "",
                    };
                    format!(
                        "{UNIX_PATH_PREFIX}; mkdir -p -- {} && {prefix}docker cp -L {id}:{} {} 2>&1",
                        quote(&stage_dir),
                        quote(&remote_path),
                        quote(&stage_dest),
                    )
                };

                run_stream_checked(
                    &handle,
                    cp_cmd,
                    cancel.clone(),
                    "falha ao copiar pasta do container",
                )
                .await?;
                (stage_dir, folder_name.clone())
            }
        };

        // 2) Define onde o .zip nasce no host e executa compactação com streaming de progresso.
        let out_zip = match env {
            SessionEnv::NativeLocal => {
                let _ = tokio::fs::remove_file(&local_path).await;
                local_path.clone()
            }
            SessionEnv::Ssh | SessionEnv::Wsl(_) => {
                let p = format!("/tmp/{token}.zip");
                tmp_zip_remote = Some(p.clone());
                p
            }
        };

        let _ = on_progress.send(ZipDownloadProgress {
            phase: "scanning".into(),
            files_done: 0,
            files_total: 0,
            bytes_done: 0,
            bytes_total: 0,
            streams: 0,
            current_file: format!("Contando arquivos em {folder_name}…"),
            throttle_info: limit_label(cpu_limit).to_string(),
            done: false,
            cancelled: false,
            error: None,
        });

        let zip_script = if win_local {
            build_win_zip_script(&zip_parent, &zip_folder, &out_zip, cpu_limit)
        } else {
            build_unix_zip_script(&zip_parent, &zip_folder, &out_zip, cpu_limit)
        };

        let tracker = run_zip_stream(&handle, zip_script, cancel.clone(), &on_progress).await?;

        // 3) Em SSH ou WSL, transfere o .zip do host para `local_path` com progresso em bytes.
        match env {
            SessionEnv::NativeLocal => {}
            SessionEnv::Ssh => {
                download_zip_sftp(
                    &handle,
                    &out_zip,
                    &local_path,
                    &tracker,
                    cancel.clone(),
                    &on_progress,
                )
                .await?;
            }
            SessionEnv::Wsl(ref distro) => {
                download_zip_wsl(
                    distro.as_deref(),
                    &out_zip,
                    &local_path,
                    &tracker,
                    &cancel,
                    &on_progress,
                )
                .await?;
            }
        }

        Ok(())
    }
    .await;

    let cancelled = cancel.load(Ordering::Relaxed);
    state.transfers.finish(&transfer_id);

    // Limpeza garantida dos temporários em qualquer desfecho (sucesso, erro ou cancelamento).
    if win_local {
        if let Some(ref stage) = tmp_stage {
            let _ = tokio::fs::remove_dir_all(stage).await;
        }
    } else if tmp_stage.is_some() || tmp_zip_remote.is_some() || cancelled {
        let mut rm_parts = Vec::new();
        if let Some(ref z) = tmp_zip_remote {
            rm_parts.push(quote(z));
        }
        if let Some(ref s) = tmp_stage {
            rm_parts.push(quote(s));
        }
        let kill_prefix = if cancelled {
            format!("pkill -f {} 2>/dev/null || true; ", quote(&token))
        } else {
            String::new()
        };
        let rm_cmd = if rm_parts.is_empty() {
            kill_prefix
        } else {
            format!("{kill_prefix}rm -rf -- {}", rm_parts.join(" "))
        };
        if !rm_cmd.is_empty() {
            let _ = handle.exec(rm_cmd).await;
        }
    }

    if cancelled || res.is_err() {
        let _ = tokio::fs::remove_file(&local_path).await;
    }

    let err_msg = match &res {
        Ok(()) => None,
        Err(_) if cancelled => None,
        Err(e) => Some(e.to_string()),
    };
    let _ = on_progress.send(ZipDownloadProgress {
        phase: "done".into(),
        files_done: 0,
        files_total: 0,
        bytes_done: 0,
        bytes_total: 0,
        streams: 0,
        current_file: String::new(),
        throttle_info: String::new(),
        done: true,
        cancelled,
        error: err_msg,
    });

    res
}

fn limit_label(limit: ZipCpuLimit) -> &'static str {
    match limit {
        ZipCpuLimit::Low => "CPU ≤ 20% / nice 19",
        ZipCpuLimit::Balanced => "CPU ≤ 50% / nice 10",
        ZipCpuLimit::Fast => "Sem limite",
    }
}

fn split_parent_and_name(remote_path: &str) -> AppResult<(String, String)> {
    let trimmed = remote_path.trim();
    if trimmed.is_empty() || trimmed == "/" || trimmed == "." || trimmed == ".." {
        return Err(AppError::msg(
            "não é permitido compactar o diretório raiz inteiro",
        ));
    }
    let is_win = (trimmed.len() >= 2
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':')
        || (trimmed.contains('\\') && !trimmed.contains('/'));

    if is_win {
        let clean = trimmed.trim_end_matches(['\\', '/']);
        if clean.len() == 2 && clean.as_bytes()[1] == b':' {
            return Err(AppError::msg(
                "não é permitido compactar o diretório raiz inteiro",
            ));
        }
        let sep_idx = clean.rfind(['\\', '/']).ok_or_else(|| {
            AppError::msg("caminho de pasta inválido para compactação")
        })?;
        let name = &clean[sep_idx + 1..];
        if name.is_empty() || name == "." || name == ".." {
            return Err(AppError::msg("nome de pasta inválido"));
        }
        let raw_parent = &clean[..sep_idx];
        let parent = if raw_parent.len() == 2 && raw_parent.ends_with(':') {
            format!("{raw_parent}\\")
        } else if raw_parent.is_empty() {
            "\\".to_string()
        } else {
            raw_parent.to_string()
        };
        Ok((parent, name.to_string()))
    } else {
        let clean = trimmed.trim_end_matches('/');
        if clean.is_empty() {
            return Err(AppError::msg(
                "não é permitido compactar o diretório raiz inteiro",
            ));
        }
        let Some(idx) = clean.rfind('/') else {
            return Ok((".".to_string(), clean.to_string()));
        };
        let name = &clean[idx + 1..];
        if name.is_empty() || name == "." || name == ".." {
            return Err(AppError::msg("nome de pasta inválido"));
        }
        let parent = if idx == 0 {
            "/".to_string()
        } else {
            clean[..idx].to_string()
        };
        Ok((parent, name.to_string()))
    }
}

fn build_unix_zip_script(
    parent_dir: &str,
    folder_name: &str,
    out_zip: &str,
    cpu_limit: ZipCpuLimit,
) -> String {
    let (nice_val, ionice_args, quota, level, py_sleep, py_chunk_limit) = match cpu_limit {
        ZipCpuLimit::Low => ("19", "-c 3", "20", "1", "0.015", "1048576"),
        ZipCpuLimit::Balanced => ("10", "-c 2 -n 7", "50", "3", "0.005", "2097152"),
        ZipCpuLimit::Fast => ("0", "", "", "6", "0", "0"),
    };

    let q_parent = quote(parent_dir);
    let q_folder = quote(folder_name);
    let q_out = quote(out_zip);

    let limit_setup = if cpu_limit == ZipCpuLimit::Fast {
        r#"WRAP=""
LIMIT_DESC="sem limite (compressão -6)""#
            .to_string()
    } else {
        format!(
            r#"WRAP=""
LIMIT_DESC=""
if command -v systemd-run >/dev/null 2>&1; then
  if [ "$(id -u)" = "0" ] && systemd-run --quiet --scope -p CPUQuota={quota}% true >/dev/null 2>&1; then
    WRAP="systemd-run --quiet --scope -p CPUQuota={quota}%"
    LIMIT_DESC="CPU ≤ {quota}% (cgroup)"
  elif systemd-run --user --quiet --scope -p CPUQuota={quota}% true >/dev/null 2>&1; then
    WRAP="systemd-run --user --quiet --scope -p CPUQuota={quota}%"
    LIMIT_DESC="CPU ≤ {quota}% (cgroup)"
  fi
fi
if command -v nice >/dev/null 2>&1 && nice -n {nice_val} true >/dev/null 2>&1; then
  WRAP="$WRAP nice -n {nice_val}"
  if [ -n "$LIMIT_DESC" ]; then
    LIMIT_DESC="$LIMIT_DESC + nice {nice_val}"
  else
    LIMIT_DESC="nice {nice_val}"
  fi
fi
if command -v ionice >/dev/null 2>&1 && ionice {ionice_args} true >/dev/null 2>&1; then
  WRAP="$WRAP ionice {ionice_args}"
  LIMIT_DESC="$LIMIT_DESC + ionice"
fi
if [ -z "$LIMIT_DESC" ]; then
  LIMIT_DESC="compressão rápida (-{level})"
fi"#
        )
    };

    let py_code = r#"import os, stat, sys, time, zipfile
out_zip, root_dir, level, sleep_s, chunk_lim = sys.argv[1], sys.argv[2], int(sys.argv[3]), float(sys.argv[4]), int(sys.argv[5])
acc = 0
with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=level) as zf:
    for dirpath, dirnames, filenames in os.walk(root_dir, followlinks=False):
        dirnames.sort()
        filenames.sort()
        if not dirnames and not filenames:
            zi = zipfile.ZipInfo(dirpath.rstrip('/') + '/')
            zi.external_attr = 0o755 << 16
            zf.writestr(zi, b'')
        for d in list(dirnames):
            full_d = os.path.join(dirpath, d)
            if os.path.islink(full_d):
                zi = zipfile.ZipInfo(full_d)
                zi.create_system = 3
                zi.external_attr = (stat.S_IFLNK | 0o777) << 16
                zf.writestr(zi, os.readlink(full_d))
                dirnames.remove(d)
        for name in filenames:
            full = os.path.join(dirpath, name)
            print('##FILE:' + full, flush=True)
            if os.path.islink(full):
                zi = zipfile.ZipInfo(full)
                zi.create_system = 3
                zi.external_attr = (stat.S_IFLNK | 0o777) << 16
                zf.writestr(zi, os.readlink(full))
                continue
            try:
                zi = zipfile.ZipInfo.from_file(full, full)
                with open(full, 'rb') as src, zf.open(zi, 'w') as dst:
                    while True:
                        buf = src.read(262144)
                        if not buf:
                            break
                        dst.write(buf)
                        if sleep_s > 0 and chunk_lim > 0:
                            acc += len(buf)
                            if acc >= chunk_lim:
                                time.sleep(sleep_s)
                                acc = 0
            except OSError as e:
                print('aviso: ' + full + ': ' + str(e), file=sys.stderr, flush=True)"#;

    let q_py = quote(py_code);

    format!(
        r###"{UNIX_PATH_PREFIX}
{limit_setup}
echo "##LIMIT:$LIMIT_DESC"
cd -- {q_parent} 2>&1 || exit 1
TOTAL=$(find -- {q_folder} -type f 2>/dev/null | wc -l | tr -d ' ')
echo "##TOTAL:$TOTAL"
if command -v zip >/dev/null 2>&1; then
  BUF=""
  if command -v stdbuf >/dev/null 2>&1; then BUF="stdbuf -oL"; fi
  $WRAP $BUF zip -{level} -ry -- {q_out} {q_folder} 2>&1
  rc=$?
  if [ "$rc" -ne 0 ] && [ "$rc" -ne 18 ]; then
    exit "$rc"
  fi
  [ -s {q_out} ] || exit 1
elif command -v python3 >/dev/null 2>&1; then
  $WRAP python3 -u -c {q_py} {q_out} {q_folder} {level} {py_sleep} {py_chunk_limit} 2>&1 || exit $?
else
  echo "instale 'zip' ou 'python3' no host para baixar pastas compactadas" >&2
  exit 1
fi
SIZE=$(wc -c < {q_out} 2>/dev/null | tr -d ' ')
echo "##ZIPSIZE:$SIZE""###
    )
}

fn build_win_zip_script(
    parent_dir: &str,
    folder_name: &str,
    out_zip: &str,
    cpu_limit: ZipCpuLimit,
) -> String {
    let (prio, comp_level, sleep_ms, chunk_limit, desc) = match cpu_limit {
        ZipCpuLimit::Low => ("Idle", "Fastest", 12, 1_048_576, "Idle + Fastest"),
        ZipCpuLimit::Balanced => ("BelowNormal", "Fastest", 4, 2_097_152, "BelowNormal + Fastest"),
        ZipCpuLimit::Fast => ("Normal", "Optimal", 0, 0, "Sem limite"),
    };

    format!(
        r###"$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {{ [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = [System.Diagnostics.ProcessPriorityClass]::{prio} }} catch {{}}
Write-Output '##LIMIT:{desc}'
$parent = {q_parent}
$folder = {q_folder}
$outZip = {q_out}
$rootFull = Join-Path $parent $folder
if (-not (Test-Path -LiteralPath $rootFull -PathType Container)) {{
  Write-Error "Pasta não encontrada: $rootFull"
  exit 1
}}
$files = Get-ChildItem -LiteralPath $rootFull -Recurse -File -Force -ErrorAction SilentlyContinue
Write-Output ("##TOTAL:" + $files.Count)
$parentNorm = $parent.TrimEnd('\', '/')
$acc = 0
$buf = New-Object byte[] 262144
$fsOut = [System.IO.File]::Open($outZip, [System.IO.FileMode]::Create)
try {{
  $zip = New-Object System.IO.Compression.ZipArchive($fsOut, [System.IO.Compression.ZipArchiveMode]::Create, $false)
  try {{
    $lvl = [System.IO.Compression.CompressionLevel]::{comp_level}
    foreach ($f in $files) {{
      $rel = $f.FullName.Substring($parentNorm.Length).TrimStart('\', '/').Replace('\', '/')
      Write-Output ("##FILE:" + $rel)
      try {{
        $entry = $zip.CreateEntry($rel, $lvl)
        $es = $entry.Open()
        $fsIn = [System.IO.File]::OpenRead($f.FullName)
        try {{
          while (($n = $fsIn.Read($buf, 0, $buf.Length)) -gt 0) {{
            $es.Write($buf, 0, $n)
            if ({sleep_ms} -gt 0 -and {chunk_limit} -gt 0) {{
              $acc += $n
              if ($acc -ge {chunk_limit}) {{
                Start-Sleep -Milliseconds {sleep_ms}
                $acc = 0
              }}
            }}
          }}
        }} finally {{
          $fsIn.Dispose()
          $es.Dispose()
        }}
      }} catch {{}}
    }}
  }} finally {{
    $zip.Dispose()
  }}
}} finally {{
  $fsOut.Dispose()
}}
$zLen = (Get-Item -LiteralPath $outZip).Length
Write-Output ("##ZIPSIZE:" + $zLen)"###,
        q_parent = ps_quote(parent_dir),
        q_folder = ps_quote(folder_name),
        q_out = ps_quote(out_zip),
    )
}

#[derive(Debug, Default)]
struct ZipProgressTracker {
    files_done: u64,
    files_total: u64,
    zip_size: u64,
    current_file: String,
    throttle_info: String,
    started_zipping: bool,
    tail_lines: Vec<String>,
}

impl ZipProgressTracker {
    fn feed_line(&mut self, raw: &str) {
        let line = raw.trim();
        if line.is_empty() {
            return;
        }
        if let Some(desc) = line.strip_prefix("##LIMIT:") {
            self.throttle_info = desc.trim().to_string();
            return;
        }
        if let Some(tot) = line.strip_prefix("##TOTAL:") {
            if let Ok(n) = tot.trim().parse::<u64>() {
                self.files_total = n;
            }
            self.started_zipping = true;
            return;
        }
        if let Some(file) = line.strip_prefix("##FILE:") {
            self.started_zipping = true;
            self.files_done += 1;
            self.current_file = file.trim().to_string();
            return;
        }
        if let Some(sz) = line.strip_prefix("##ZIPSIZE:") {
            if let Ok(n) = sz.trim().parse::<u64>() {
                self.zip_size = n;
            }
            return;
        }
        if let Some(rest) = line.strip_prefix("adding: ") {
            self.started_zipping = true;
            let name = match rest.rfind(" (") {
                Some(idx) => &rest[..idx],
                None => rest,
            };
            let name = name.trim();
            if !name.is_empty() && !name.ends_with('/') {
                self.files_done += 1;
                self.current_file = name.to_string();
            }
            return;
        }
        self.tail_lines.push(line.to_string());
        if self.tail_lines.len() > 8 {
            self.tail_lines.remove(0);
        }
    }

    fn error_summary(&self, fallback: &str) -> String {
        if self.tail_lines.is_empty() {
            fallback.to_string()
        } else {
            self.tail_lines.join(" | ")
        }
    }
}

async fn run_stream_checked(
    handle: &SessionHandle,
    cmd: String,
    cancel: Arc<AtomicBool>,
    fallback: &str,
) -> AppResult<()> {
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(32);
    let collector = tokio::spawn(async move {
        let mut buf = Vec::new();
        while let Some(chunk) = rx.recv().await {
            if buf.len() < 8192 {
                let take = (8192 - buf.len()).min(chunk.len());
                buf.extend_from_slice(&chunk[..take]);
            }
        }
        buf
    });

    let code_res = handle.exec_stream(cmd, cancel, tx).await;
    let tail = collector.await.unwrap_or_default();
    let code = code_res?;
    if code != 0 {
        let msg = String::from_utf8_lossy(&tail);
        return Err(AppError::msg(friendly_docker_error(&msg, fallback)));
    }
    Ok(())
}

async fn run_zip_stream(
    handle: &SessionHandle,
    script: String,
    cancel: Arc<AtomicBool>,
    on_progress: &IpcChannel<ZipDownloadProgress>,
) -> AppResult<ZipProgressTracker> {
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
    let progress = on_progress.clone();

    let consumer = tokio::spawn(async move {
        let mut tracker = ZipProgressTracker::default();
        let mut pending = Vec::new();
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut last_phase = String::from("scanning");

        while let Some(chunk) = rx.recv().await {
            pending.extend_from_slice(&chunk);
            while let Some(pos) = pending.iter().position(|&b| b == b'\n' || b == b'\r') {
                let line_bytes: Vec<u8> = pending.drain(..=pos).collect();
                let line = String::from_utf8_lossy(&line_bytes);
                tracker.feed_line(&line);
            }

            let phase = if tracker.started_zipping {
                "zipping"
            } else {
                "scanning"
            };
            if phase != last_phase || last_emit.elapsed() >= Duration::from_millis(100) {
                last_phase = phase.to_string();
                last_emit = Instant::now();
                let _ = progress.send(ZipDownloadProgress {
                    phase: phase.to_string(),
                    files_done: tracker.files_done,
                    files_total: tracker.files_total,
                    bytes_done: 0,
                    bytes_total: 0,
                    streams: 0,
                    current_file: tracker.current_file.clone(),
                    throttle_info: tracker.throttle_info.clone(),
                    done: false,
                    cancelled: false,
                    error: None,
                });
            }
        }

        if !pending.is_empty() {
            let line = String::from_utf8_lossy(&pending);
            tracker.feed_line(&line);
        }
        tracker
    });

    let code_res = handle.exec_stream(script, cancel, tx).await;
    let tracker = consumer
        .await
        .map_err(|e| AppError::msg(e.to_string()))?;
    let code = code_res?;
    if code != 0 {
        return Err(AppError::msg(tracker.error_summary(
            "falha ao compactar a pasta no host",
        )));
    }
    Ok(tracker)
}

const ZIP_SEG_MIN_BYTES: u64 = 512 * 1024;
const ZIP_SEG_MID_BYTES: u64 = 4 * 1024 * 1024;
const ZIP_MAX_STREAMS: usize = 4;
const ZIP_STREAM_CHUNK: usize = 128 * 1024;

fn target_zip_streams(total: u64) -> usize {
    if total < ZIP_SEG_MIN_BYTES {
        1
    } else if total < ZIP_SEG_MID_BYTES {
        2
    } else {
        ZIP_MAX_STREAMS
    }
}

fn compute_segments(total: u64, streams: usize) -> Vec<(u64, u64)> {
    if total == 0 {
        return Vec::new();
    }
    let count = streams.max(1).min(total as usize);
    let base = total / count as u64;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let start = i as u64 * base;
        let end = if i + 1 == count {
            total
        } else {
            (i as u64 + 1) * base
        };
        out.push((start, end));
    }
    out
}

fn emit_zip_download_progress(
    on_progress: &IpcChannel<ZipDownloadProgress>,
    tracker: &ZipProgressTracker,
    bytes_done: u64,
    total: u64,
    streams: u32,
) {
    let _ = on_progress.send(ZipDownloadProgress {
        phase: "downloading".into(),
        files_done: tracker.files_done,
        files_total: tracker.files_total.max(tracker.files_done),
        bytes_done,
        bytes_total: total.max(bytes_done),
        streams,
        current_file: String::new(),
        throttle_info: tracker.throttle_info.clone(),
        done: false,
        cancelled: false,
        error: None,
    });
}

async fn download_zip_sftp(
    handle: &SessionHandle,
    remote_zip: &str,
    local_path: &str,
    tracker: &ZipProgressTracker,
    cancel: Arc<AtomicBool>,
    on_progress: &IpcChannel<ZipDownloadProgress>,
) -> AppResult<()> {
    let primary = handle.sftp().await?;
    let total = primary
        .metadata(remote_zip.to_string())
        .await
        .ok()
        .and_then(|m| m.size)
        .unwrap_or(tracker.zip_size);

    let desired = target_zip_streams(total);
    let mut channels = Vec::with_capacity(desired);
    channels.push(primary);
    for _ in 1..desired {
        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::msg("cancelado pelo usuário"));
        }
        match handle.open_extra_sftp().await {
            Ok(extra) => channels.push(extra),
            Err(_) => break,
        }
    }

    let actual_streams = channels.len() as u32;
    if actual_streams <= 1 || total == 0 {
        emit_zip_download_progress(on_progress, tracker, 0, total, 1);
        let mut rf = channels[0].open(remote_zip.to_string()).await?;
        let mut lf = tokio::fs::File::create(local_path).await?;
        pump_zip_bytes(&mut rf, &mut lf, total, tracker, &cancel, on_progress).await?;
        lf.flush().await?;
        return Ok(());
    }

    let segments = compute_segments(total, channels.len());
    let prealloc = tokio::fs::File::create(local_path).await?;
    prealloc.set_len(total).await?;
    drop(prealloc);

    emit_zip_download_progress(on_progress, tracker, 0, total, actual_streams);

    let bytes_done = Arc::new(AtomicU64::new(0));
    let worker_abort = Arc::new(AtomicBool::new(false));
    let mut join_set: tokio::task::JoinSet<AppResult<()>> = tokio::task::JoinSet::new();

    for (chan, (start, end)) in channels.into_iter().zip(segments) {
        let remote = remote_zip.to_string();
        let local = local_path.to_string();
        let bytes_done = bytes_done.clone();
        let cancel = cancel.clone();
        let worker_abort = worker_abort.clone();

        join_set.spawn(async move {
            let mut rf = chan.open(remote).await?;
            if start > 0 {
                rf.seek(SeekFrom::Start(start)).await?;
            }
            let mut lf = tokio::fs::OpenOptions::new()
                .write(true)
                .open(&local)
                .await?;
            if start > 0 {
                lf.seek(SeekFrom::Start(start)).await?;
            }

            let mut buf = vec![0u8; ZIP_STREAM_CHUNK];
            let mut pos = start;
            while pos < end {
                if cancel.load(Ordering::Relaxed) || worker_abort.load(Ordering::Relaxed) {
                    return Err(AppError::msg("cancelado pelo usuário"));
                }
                let max_read = ((end - pos) as usize).min(buf.len());
                let n = rf.read(&mut buf[..max_read]).await?;
                if n == 0 {
                    return Err(AppError::msg(
                        "EOF inesperado ao baixar segmento do .zip",
                    ));
                }
                lf.write_all(&buf[..n]).await?;
                pos += n as u64;
                bytes_done.fetch_add(n as u64, Ordering::Relaxed);
            }
            lf.flush().await?;
            Ok(())
        });
    }

    let mut tick = tokio::time::interval(Duration::from_millis(100));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let mut first_err: Option<AppError> = None;
    while !join_set.is_empty() {
        tokio::select! {
            _ = tick.tick() => {
                if cancel.load(Ordering::Relaxed) {
                    worker_abort.store(true, Ordering::Relaxed);
                    join_set.abort_all();
                    first_err.get_or_insert_with(|| AppError::msg("cancelado pelo usuário"));
                    break;
                }
                let done = bytes_done.load(Ordering::Relaxed).min(total);
                emit_zip_download_progress(on_progress, tracker, done, total, actual_streams);
            }
            res = join_set.join_next() => {
                match res {
                    Some(Ok(Ok(()))) => {}
                    Some(Ok(Err(e))) => {
                        worker_abort.store(true, Ordering::Relaxed);
                        join_set.abort_all();
                        first_err.get_or_insert(e);
                        break;
                    }
                    Some(Err(join_err)) => {
                        worker_abort.store(true, Ordering::Relaxed);
                        join_set.abort_all();
                        first_err.get_or_insert_with(|| AppError::msg(join_err.to_string()));
                        break;
                    }
                    None => break,
                }
            }
        }
    }
    // Aguarda todas as tasks abortadas soltarem os handles locais antes da limpeza.
    while join_set.join_next().await.is_some() {}

    if let Some(err) = first_err {
        return Err(err);
    }

    emit_zip_download_progress(on_progress, tracker, total, total, actual_streams);
    Ok(())
}

async fn download_zip_wsl(
    distro: Option<&str>,
    wsl_zip: &str,
    local_path: &str,
    tracker: &ZipProgressTracker,
    cancel: &AtomicBool,
    on_progress: &IpcChannel<ZipDownloadProgress>,
) -> AppResult<()> {
    let mut cmd = wsl_command(distro);
    cmd.args(["--", "cat", "--", wsl_zip])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn()?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::msg("sem stdout ao baixar .zip do WSL"))?;
    let mut lf = tokio::fs::File::create(local_path).await?;

    let pump_res = pump_zip_bytes(
        &mut stdout,
        &mut lf,
        tracker.zip_size,
        tracker,
        cancel,
        on_progress,
    )
    .await;
    if pump_res.is_err() {
        let _ = child.kill().await;
    }
    let out = child.wait_with_output().await?;
    pump_res?;
    lf.flush().await?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(AppError::msg(if err.is_empty() {
            "falha ao transferir .zip do WSL".to_string()
        } else {
            err
        }));
    }
    Ok(())
}

async fn pump_zip_bytes<R, W>(
    src: &mut R,
    dst: &mut W,
    total: u64,
    tracker: &ZipProgressTracker,
    cancel: &AtomicBool,
    on_progress: &IpcChannel<ZipDownloadProgress>,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; 32 * 1024];
    let mut bytes_done = 0u64;
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::msg("cancelado pelo usuário"));
        }
        let n = src.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).await?;
        bytes_done += n as u64;

        if last_emit.elapsed() >= Duration::from_millis(100) {
            last_emit = Instant::now();
            emit_zip_download_progress(on_progress, tracker, bytes_done, total, 1);
        }
    }
    Ok(())
}

/// Envia um arquivo local para um diretório no Host local/WSL ou dentro de um container Docker.
#[tauri::command]
pub async fn fs_upload(
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    local_path: String,
    remote_dir: String,
    file_name: String,
) -> AppResult<String> {
    validate_file_name(&file_name)?;
    let handle = state.sessions.get(&session_id).await?;
    let dest = join_path(&remote_dir, &file_name);

    match (target, session_env(&handle)) {
        (ExplorerTarget::Host, SessionEnv::NativeLocal) => {
            tokio::fs::copy(&local_path, &dest).await?;
            Ok(dest)
        }
        (ExplorerTarget::Host, SessionEnv::Wsl(distro)) => {
            wsl_copy_from_local(distro.as_deref(), &local_path, &dest).await?;
            Ok(dest)
        }
        (ExplorerTarget::Host, SessionEnv::Ssh) => {
            let s = handle.sftp().await?;
            upload_file_sftp(&s, &local_path, &dest).await?;
            Ok(dest)
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::Ssh) => {
            validate_container_id(&id)?;
            let tmp_remote = format!("/tmp/fs-ssh-up-{}", uuid::Uuid::new_v4());
            let s = handle.sftp().await?;
            if let Err(e) = upload_file_sftp(&s, &local_path, &tmp_remote).await {
                let _ = handle
                    .exec(format!("rm -f -- {}", quote(&tmp_remote)))
                    .await;
                return Err(e);
            }
            let cp = exec_docker_checked(
                &handle,
                docker_host_cmd(
                    &handle,
                    &format!("cp {} {id}:{}", quote(&tmp_remote), quote(&dest)),
                ),
                "falha ao enviar arquivo para o container",
            )
            .await;
            let _ = handle
                .exec(format!("rm -f -- {}", quote(&tmp_remote)))
                .await;
            cp?;
            Ok(dest)
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::NativeLocal) => {
            validate_container_id(&id)?;
            let cmd = if is_win_local(&handle) {
                format!(
                    "docker cp {} {}:{} 2>&1",
                    ps_quote(&local_path),
                    id,
                    ps_quote(&dest)
                )
            } else {
                format!(
                    "{UNIX_PATH_PREFIX}; docker cp {} {id}:{} 2>&1",
                    quote(&local_path),
                    quote(&dest)
                )
            };
            exec_docker_checked(&handle, cmd, "falha ao enviar arquivo para o container").await?;
            Ok(dest)
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::Wsl(distro)) => {
            validate_container_id(&id)?;
            let tmp_wsl = format!("/tmp/fs-ssh-up-{}", uuid::Uuid::new_v4());
            wsl_copy_from_local(distro.as_deref(), &local_path, &tmp_wsl).await?;
            let cp = exec_docker_checked(
                &handle,
                docker_host_cmd(
                    &handle,
                    &format!("cp {} {id}:{}", quote(&tmp_wsl), quote(&dest)),
                ),
                "falha ao enviar arquivo para o container",
            )
            .await;
            let _ = handle.exec(format!("rm -f -- {}", quote(&tmp_wsl))).await;
            cp?;
            Ok(dest)
        }
    }
}

/// Abre um arquivo no editor local do sistema. Para SSH, WSL e containers Docker,
/// baixa em arquivo temporário privado (0700/0600) e devolve alterações ao salvar.
#[tauri::command]
pub async fn fs_edit_local(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    target: ExplorerTarget,
    path: String,
) -> AppResult<String> {
    let handle = state.sessions.get(&session_id).await?;
    let env = session_env(&handle);

    if matches!((&target, &env), (ExplorerTarget::Host, SessionEnv::NativeLocal)) {
        let meta = tokio::fs::metadata(&path).await?;
        if meta.len() > MAX_INLINE_EDIT {
            return Err(AppError::msg(format!(
                "arquivo maior que {} MiB",
                MAX_INLINE_EDIT / (1024 * 1024)
            )));
        }
        return Ok(path);
    }

    if matches!((&target, &env), (ExplorerTarget::Host, SessionEnv::Ssh)) {
        return super::sftp::sftp_edit_local(app, state, session_id, path).await;
    }

    // Valida tamanho máximo (8 MiB) antes de baixar para edição inline.
    let size = match &target {
        ExplorerTarget::Host => {
            let (_code, out) = handle
                .exec(format!("wc -c < {} 2>/dev/null || echo 0", quote(&path)))
                .await?;
            String::from_utf8_lossy(&out)
                .trim()
                .parse::<u64>()
                .unwrap_or(0)
        }
        ExplorerTarget::Docker { id, .. } => {
            validate_container_id(id)?;
            let cmd = docker_exec_cmd(
                &handle,
                id,
                &format!("wc -c < {} 2>/dev/null || echo 0", quote(&path)),
            );
            let (_code, out) = handle.exec(cmd).await?;
            String::from_utf8_lossy(&out)
                .trim()
                .parse::<u64>()
                .unwrap_or(0)
        }
    };
    if size > MAX_INLINE_EDIT {
        return Err(AppError::msg(format!(
            "arquivo maior que {} MiB — use download",
            MAX_INLINE_EDIT / (1024 * 1024)
        )));
    }

    let name = path.rsplit(['/', '\\']).next().unwrap_or("arquivo");
    let dir = std::env::temp_dir().join(format!("fs-ssh-edit-{}", uuid::Uuid::new_v4()));
    create_private_dir(&dir)?;
    let local = dir.join(name);
    let local_str = local.to_string_lossy().into_owned();

    // Cria arquivo vazio 0600 antes de preencher para evitar janela sem permissão restrita.
    write_private_file(&local, &[])?;

    if let Err(e) = fs_download(
        state.clone(),
        session_id.clone(),
        target.clone(),
        path.clone(),
        local_str.clone(),
    )
    .await
    {
        let _ = std::fs::remove_file(&local);
        let _ = std::fs::remove_dir(&dir);
        return Err(e);
    }

    let sessions = state.sessions.clone();
    tauri::async_runtime::spawn(watch_and_upload_target(
        app,
        sessions,
        session_id,
        target,
        path,
        local,
    ));

    Ok(local_str)
}

async fn watch_and_upload_target(
    app: AppHandle,
    sessions: std::sync::Arc<crate::ssh::SessionManager>,
    session_id: String,
    target: ExplorerTarget,
    remote: String,
    local: std::path::PathBuf,
) {
    let mut last_mtime = std::fs::metadata(&local).ok().and_then(|m| m.modified().ok());

    loop {
        tokio::time::sleep(EDIT_POLL).await;

        let Ok(meta) = tokio::fs::metadata(&local).await else {
            break;
        };
        let mtime = meta.modified().ok();
        if mtime == last_mtime {
            if sessions.get(&session_id).await.is_err() {
                break;
            }
            continue;
        }
        last_mtime = mtime;

        let result = write_back_target(&sessions, &session_id, &target, &remote, &local).await;
        let (ok, error) = match result {
            Ok(()) => (true, None),
            Err(e) => (false, Some(e.to_string())),
        };
        let fatal = !ok && sessions.get(&session_id).await.is_err();
        let _ = app.emit(
            "edit-saved",
            EditSaved {
                session_id: session_id.clone(),
                remote: remote.clone(),
                local: local.to_string_lossy().into_owned(),
                ok,
                error,
            },
        );
        if fatal {
            break;
        }
    }

    let _ = std::fs::remove_file(&local);
    if let Some(dir) = local.parent() {
        let _ = std::fs::remove_dir(dir);
    }
}

async fn write_back_target(
    sessions: &crate::ssh::SessionManager,
    session_id: &str,
    target: &ExplorerTarget,
    remote: &str,
    local: &Path,
) -> AppResult<()> {
    let handle = sessions.get(session_id).await?;
    let local_str = local.to_string_lossy().into_owned();
    let meta = tokio::fs::metadata(local).await?;
    if meta.len() > MAX_INLINE_EDIT {
        return Err(AppError::msg("arquivo excedeu o limite de 8 MiB"));
    }

    match (target, session_env(&handle)) {
        (ExplorerTarget::Host, SessionEnv::Wsl(distro)) => {
            wsl_copy_from_local(distro.as_deref(), &local_str, remote).await
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::Ssh) => {
            validate_container_id(id)?;
            let tmp_remote = format!("/tmp/fs-ssh-up-{}", uuid::Uuid::new_v4());
            let s = handle.sftp().await?;
            // SFTP cria com modo 0600 no /tmp do servidor; depois gravamos no inode
            // existente dentro do container para preservar permissões e dono originais.
            if let Err(e) = upload_file_sftp_private(&s, &local_str, &tmp_remote).await {
                let _ = handle
                    .exec(format!("rm -f -- {}", quote(&tmp_remote)))
                    .await;
                return Err(e);
            }
            let write_cmd = format!(
                "{UNIX_PATH_PREFIX}; docker exec -i {id} sh -c {} < {} 2>&1 || docker cp {} {id}:{} 2>&1",
                quote(&format!("cat > {}", quote(remote))),
                quote(&tmp_remote),
                quote(&tmp_remote),
                quote(remote),
            );
            let res = exec_docker_checked(&handle, write_cmd, "falha ao salvar no container").await;
            let _ = handle
                .exec(format!("rm -f -- {}", quote(&tmp_remote)))
                .await;
            res
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::NativeLocal) => {
            validate_container_id(id)?;
            let cmd = if is_win_local(&handle) {
                // Em Windows PowerShell, `docker cp` lida com bytes crus de forma direta e confiável.
                format!(
                    "docker cp {} {}:{} 2>&1",
                    ps_quote(&local_str),
                    id,
                    ps_quote(remote)
                )
            } else {
                format!(
                    "{UNIX_PATH_PREFIX}; docker exec -i {id} sh -c {} < {} 2>&1 || docker cp {} {id}:{} 2>&1",
                    quote(&format!("cat > {}", quote(remote))),
                    quote(&local_str),
                    quote(&local_str),
                    quote(remote),
                )
            };
            exec_docker_checked(&handle, cmd, "falha ao salvar no container").await
        }
        (ExplorerTarget::Docker { id, .. }, SessionEnv::Wsl(distro)) => {
            validate_container_id(id)?;
            let tmp_wsl = format!("/tmp/fs-ssh-up-{}", uuid::Uuid::new_v4());
            wsl_copy_from_local(distro.as_deref(), &local_str, &tmp_wsl).await?;
            let write_cmd = format!(
                "{UNIX_PATH_PREFIX}; docker exec -i {id} sh -c {} < {} 2>&1 || docker cp {} {id}:{} 2>&1",
                quote(&format!("cat > {}", quote(remote))),
                quote(&tmp_wsl),
                quote(&tmp_wsl),
                quote(remote),
            );
            let res = exec_docker_checked(&handle, write_cmd, "falha ao salvar no container").await;
            let _ = handle.exec(format!("rm -f -- {}", quote(&tmp_wsl))).await;
            res
        }
        _ => Ok(()),
    }
}

async fn upload_file_sftp(
    s: &russh_sftp::client::SftpSession,
    local_path: &str,
    remote_path: &str,
) -> AppResult<()> {
    let mut lf = tokio::fs::File::open(local_path).await?;
    let mut rf = s
        .open_with_flags(
            remote_path.to_string(),
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
        )
        .await?;
    tokio::io::copy(&mut lf, &mut rf).await?;
    rf.flush().await?;
    rf.shutdown().await?;
    Ok(())
}

async fn upload_file_sftp_private(
    s: &russh_sftp::client::SftpSession,
    local_path: &str,
    remote_path: &str,
) -> AppResult<()> {
    upload_file_sftp(s, local_path, remote_path).await?;
    if let Ok(mut meta) = s.metadata(remote_path.to_string()).await {
        let type_bits = meta.permissions.unwrap_or(0) & !0o7777;
        meta.permissions = Some(type_bits | 0o600);
        let _ = s.set_metadata(remote_path.to_string(), meta).await;
    }
    Ok(())
}

async fn wsl_copy_to_local(
    distro: Option<&str>,
    wsl_path: &str,
    local_path: &str,
) -> AppResult<()> {
    let mut cmd = wsl_command(distro);
    cmd.args(["--", "cat", "--", wsl_path])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn()?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::msg("sem stdout ao ler arquivo do WSL"))?;
    let mut lf = tokio::fs::File::create(local_path).await?;
    tokio::io::copy(&mut stdout, &mut lf).await?;
    lf.flush().await?;

    let status = child.wait_with_output().await?;
    if !status.status.success() {
        let err = String::from_utf8_lossy(&status.stderr).trim().to_string();
        return Err(AppError::msg(if err.is_empty() {
            "falha ao ler arquivo do WSL".to_string()
        } else {
            err
        }));
    }
    Ok(())
}

async fn wsl_copy_from_local(
    distro: Option<&str>,
    local_path: &str,
    wsl_dest: &str,
) -> AppResult<()> {
    let mut cmd = wsl_command(distro);
    cmd.args(["--", "sh", "-c", &format!("cat > {}", quote(wsl_dest))])
        .stdin(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn()?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| AppError::msg("sem stdin ao enviar arquivo para o WSL"))?;
    let mut lf = tokio::fs::File::open(local_path).await?;
    tokio::io::copy(&mut lf, &mut stdin).await?;
    stdin.flush().await?;
    drop(stdin);

    let out = child.wait_with_output().await?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(AppError::msg(if err.is_empty() {
            "falha ao enviar arquivo para o WSL".to_string()
        } else {
            err
        }));
    }
    Ok(())
}

async fn exec_checked(handle: &SessionHandle, cmd: String, fallback: &str) -> AppResult<()> {
    let (code, out) = handle.exec(cmd).await?;
    if code != 0 {
        let msg = String::from_utf8_lossy(&out).trim().to_string();
        return Err(AppError::msg(if msg.is_empty() {
            fallback.to_string()
        } else {
            msg
        }));
    }
    Ok(())
}

async fn exec_docker_checked(
    handle: &SessionHandle,
    cmd: String,
    fallback: &str,
) -> AppResult<()> {
    let (code, out) = handle.exec(cmd).await?;
    if code != 0 {
        let msg = String::from_utf8_lossy(&out);
        return Err(AppError::msg(friendly_docker_error(&msg, fallback)));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recursive_remove_refuses_system_and_odd_paths() {
        for bad in ["/", "//", "/etc", "/etc/", "/usr/local", "relativo/x", "/a/../etc", "/a/./b", ""] {
            assert!(guard_recursive_remove(bad, false).is_err(), "{bad} deveria ser recusado");
        }
        for ok in ["/srv/app", "/home/ana/tmp", "/var/www/site", "/etc/nginx/old"] {
            assert!(guard_recursive_remove(ok, false).is_ok(), "{ok} deveria passar");
        }
    }

    #[test]
    fn parses_gnu_ls_output_with_spaces_symlinks_and_devices() {
        let out = "##PWD\n/etc/nginx\n##LS\n\
                   total 24\n\
                   drwxr-xr-x 2 root root 4096 1732291200 .\n\
                   drwxr-xr-x 3 root root 4096 1732291200 ..\n\
                   drwxr-xr-x 2 root root 4096 1732291200 conf.d\n\
                   -rw-r--r-- 1 www-data adm 1490 1732291200 nginx.conf\n\
                   -rw------- 1 1000 1000 284 1732291200 my  spaced file.env\n\
                   lrwxrwxrwx 1 root root 14 1732291200 current.log -> /var/log/a.log\n\
                   crw-rw-rw- 1 root root 1, 3 1732291200 null\n";
        let res = parse_ls_sections(out, "/");
        assert_eq!(res.path, "/etc/nginx");
        assert_eq!(res.entries.len(), 5);

        assert_eq!(res.entries[0].name, "conf.d");
        assert_eq!(res.entries[0].kind, "dir");
        assert_eq!(res.entries[0].permissions, Some(0o755));

        assert_eq!(res.entries[1].name, "current.log");
        assert_eq!(res.entries[1].kind, "symlink");
        assert_eq!(res.entries[1].path, "/etc/nginx/current.log");

        assert_eq!(res.entries[2].name, "my  spaced file.env");
        assert_eq!(res.entries[2].uid, Some(1000));
        assert_eq!(res.entries[2].permissions, Some(0o600));

        assert_eq!(res.entries[3].name, "nginx.conf");
        assert_eq!(res.entries[3].size, 1490);
        assert_eq!(res.entries[3].mtime, Some(1732291200));
        assert_eq!(res.entries[3].user.as_deref(), Some("www-data"));

        assert_eq!(res.entries[4].name, "null");
        assert_eq!(res.entries[4].kind, "other");
        assert_eq!(res.entries[4].size, 0);
    }

    #[test]
    fn parses_busybox_full_time_and_posix_ls() {
        let out = "##PWD\n/app\n##LS\n\
                   total 12\n\
                   drwxr-sr-x    2 root     root          4096 2026-11-22 14:30:05.123456789 +0000 sub\n\
                   -rw-r--r--    1 root     root           845 2026-11-22 14:30:05 +0000 app.toml\n\
                   -rw-r--r--    1 root     root           120 Jan 15  2025 legacy.txt\n";
        let res = parse_ls_sections(out, "/");
        assert_eq!(res.entries.len(), 3);
        assert_eq!(res.entries[0].name, "sub");
        assert_eq!(res.entries[0].permissions, Some(0o2755));

        assert_eq!(res.entries[1].name, "app.toml");
        assert_eq!(res.entries[1].size, 845);
        assert!(res.entries[1].mtime.is_some());

        assert_eq!(res.entries[2].name, "legacy.txt");
        assert!(res.entries[2].mtime.is_some());
    }

    #[test]
    fn parses_preview_base64_and_detects_binary() {
        let b64 = base64::engine::general_purpose::STANDARD.encode(b"port = 8080\nhost = \"0.0.0.0\"\n");
        let raw = format!("28\n##B64\n{b64}\n");
        let parsed = parse_preview_output(raw.as_bytes()).unwrap();
        assert!(!parsed.is_binary);
        assert!(!parsed.truncated);
        assert_eq!(parsed.size, 28);
        assert!(parsed.content.contains("port = 8080"));

        let bin_b64 = base64::engine::general_purpose::STANDARD.encode(b"\x7fELF\x00\x01\x02");
        let bin_raw = format!("7\n##B64\n{bin_b64}\n");
        let bin_parsed = parse_preview_output(bin_raw.as_bytes()).unwrap();
        assert!(bin_parsed.is_binary);
        assert!(bin_parsed.content.is_empty());
    }

    #[test]
    fn parses_explorer_docker_containers() {
        let out = "abc123\tnginx-proxy\tnginx:1.27-alpine\r\n\ndef456\tapi\tnode:22\n";
        let list = parse_explorer_docker_containers(out);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "abc123");
        assert_eq!(list[0].name, "nginx-proxy");
        assert_eq!(list[1].image, "node:22");
    }

    #[test]
    fn splits_parent_and_name_rejecting_roots() {
        assert!(split_parent_and_name("/").is_err());
        assert!(split_parent_and_name("///").is_err());
        assert!(split_parent_and_name(r"C:\").is_err());
        assert!(split_parent_and_name("C:").is_err());

        assert_eq!(
            split_parent_and_name("/etc/nginx").unwrap(),
            ("/etc".into(), "nginx".into())
        );
        assert_eq!(
            split_parent_and_name("/etc/nginx/").unwrap(),
            ("/etc".into(), "nginx".into())
        );
        assert_eq!(
            split_parent_and_name("/opt").unwrap(),
            ("/".into(), "opt".into())
        );
        assert_eq!(
            split_parent_and_name(r"C:\Users\app").unwrap(),
            (r"C:\Users".into(), "app".into())
        );
        assert_eq!(
            split_parent_and_name(r"C:\app\").unwrap(),
            (r"C:\".into(), "app".into())
        );
    }

    #[test]
    fn tracks_zip_progress_from_cli_and_python_markers() {
        let mut t = ZipProgressTracker::default();
        t.feed_line("##LIMIT:CPU ≤ 20% (cgroup) + nice 19 + ionice");
        t.feed_line("##TOTAL:3");
        t.feed_line("  adding: nginx/ (stored 0%)");
        t.feed_line("  adding: nginx/nginx.conf (deflated 45%)");
        t.feed_line("  adding: nginx/my (v2).conf (deflated 12%)");
        t.feed_line("##FILE:nginx/extra.yml");
        t.feed_line("##ZIPSIZE:4096");

        assert_eq!(t.throttle_info, "CPU ≤ 20% (cgroup) + nice 19 + ionice");
        assert_eq!(t.files_total, 3);
        assert_eq!(t.files_done, 3);
        assert_eq!(t.current_file, "nginx/extra.yml");
        assert_eq!(t.zip_size, 4096);
    }

    #[test]
    fn builds_unix_zip_script_with_cpu_limits_and_symlink_flag() {
        let low = build_unix_zip_script("/etc", "nginx", "/tmp/out.zip", ZipCpuLimit::Low);
        assert!(low.contains("CPUQuota=20%"));
        assert!(low.contains("nice -n 19"));
        assert!(low.contains("ionice -c 3"));
        assert!(low.contains("zip -1 -ry"));

        let balanced =
            build_unix_zip_script("/etc", "nginx", "/tmp/out.zip", ZipCpuLimit::Balanced);
        assert!(balanced.contains("CPUQuota=50%"));
        assert!(balanced.contains("nice -n 10"));
        assert!(balanced.contains("zip -3 -ry"));

        let fast = build_unix_zip_script("/etc", "nginx", "/tmp/out.zip", ZipCpuLimit::Fast);
        assert!(!fast.contains("CPUQuota="));
        assert!(fast.contains("zip -6 -ry"));
    }

    #[test]
    fn computes_segmented_download_ranges() {
        assert_eq!(target_zip_streams(0), 1);
        assert_eq!(target_zip_streams(200 * 1024), 1);
        assert_eq!(target_zip_streams(2 * 1024 * 1024), 2);
        assert_eq!(target_zip_streams(20 * 1024 * 1024), 4);

        assert!(compute_segments(0, 4).is_empty());
        assert_eq!(compute_segments(1000, 1), vec![(0, 1000)]);
        assert_eq!(
            compute_segments(10, 4),
            vec![(0, 2), (2, 4), (4, 6), (6, 10)]
        );
        let segs = compute_segments(20 * 1024 * 1024 + 13, 4);
        assert_eq!(segs.len(), 4);
        assert_eq!(segs[0].0, 0);
        for w in segs.windows(2) {
            assert_eq!(w[0].1, w[1].0);
        }
        assert_eq!(segs.last().unwrap().1, 20 * 1024 * 1024 + 13);
    }
}
