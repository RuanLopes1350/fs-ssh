use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel as IpcChannel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::error::{AppError, AppResult};

/// Menor bloco de transferência — o ponto de partida, e o tamanho usado
/// enquanto o link se mostra lento.
const MIN_BLOCK: usize = 32 * 1024;
/// Maior bloco: o teto de leitura/escrita do OpenSSH (`limits@openssh.com`).
/// Pedir mais não quebra — a biblioteca corta no limite do servidor.
const MAX_BLOCK: usize = 255 * 1024;
/// Leituras simultâneas no download; cada uma usa um handle próprio do arquivo.
const READ_WINDOW: usize = 8;
/// Escritas que a biblioteca mantém em voo no upload (`max_concurrent_writes`).
const WRITE_WINDOW: usize = 8;
/// Quanto de dados em voo é o alvo, em segundos de vazão medida. Curto o
/// bastante para um link lento não estourar o tempo limite por requisição.
const IN_FLIGHT_SECS: f64 = 1.5;
/// Tempo limite por requisição SFTP. O padrão da biblioteca (10 s) é justo
/// demais para blocos grandes em link ruim.
pub const REQUEST_TIMEOUT_SECS: u64 = 30;

/// Ajusta o tamanho do bloco e a janela à vazão que o link entrega.
///
/// Uma requisição por ida e volta limita a transferência a `bloco / latência`
/// — 32 KiB a 40 ms dá menos de 1 MiB/s, por mais banda que haja. A saída é
/// manter vários blocos em voo. Mas o quanto cabe em voo depende do link: num
/// link lento, megabytes pendentes estourariam o tempo limite. Então começa
/// pequeno e cresce conforme a vazão medida, como um slow start.
struct Pacer {
    since: tokio::time::Instant,
    bytes: u64,
    /// Bytes por segundo, média móvel.
    rate: f64,
}

impl Pacer {
    fn new() -> Self {
        Self { since: tokio::time::Instant::now(), bytes: 0, rate: 0.0 }
    }

    fn record(&mut self, n: usize) {
        self.bytes += n as u64;
        let dt = self.since.elapsed().as_secs_f64();
        if dt >= 0.2 {
            let now = self.bytes as f64 / dt;
            self.rate = if self.rate == 0.0 { now } else { self.rate * 0.5 + now * 0.5 };
            self.since = tokio::time::Instant::now();
            self.bytes = 0;
        }
    }

    /// `(tamanho do bloco, quantos em voo)` para uma janela de até `max_window`.
    fn plan(&self, max_window: usize) -> (usize, usize) {
        let floor = (2 * MIN_BLOCK) as f64;
        let ceil = (max_window * MAX_BLOCK) as f64;
        let in_flight = (self.rate * IN_FLIGHT_SECS).clamp(floor, ceil) as usize;
        let block = (in_flight / max_window).clamp(MIN_BLOCK, MAX_BLOCK);
        (block, (in_flight / block).clamp(1, max_window))
    }
}
/// Intervalo mínimo entre eventos de progresso — sem isso um arquivo de 1 GB
/// gera ~32 mil mensagens de IPC só para desenhar uma barra.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub name: String,
    pub path: String,
    pub kind: String, // dir | file | symlink | other
    pub size: u64,
    pub permissions: Option<u32>,
    pub mtime: Option<u32>,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    pub user: Option<String>,
    pub group: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub transferred: u64,
    pub total: u64,
    pub done: bool,
    pub error: Option<String>,
    /// Interrompida a pedido (pausa da fila). O que já chegou fica no disco e a
    /// retomada continua daí — por isso pausa não é erro.
    #[serde(default)]
    pub cancelled: bool,
}

/// Transferências em andamento, por id. Cada uma tem uma bandeira que o laço de
/// cópia consulta a cada bloco: é assim que pausar/cancelar chega até ela sem
/// derrubar a sessão nem o canal SFTP, que são compartilhados.
#[derive(Default)]
pub struct TransferRegistry {
    map: std::sync::Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>,
}

impl TransferRegistry {
    pub fn register(&self, id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut m) = self.map.lock() {
            m.insert(id.to_string(), flag.clone());
        }
        flag
    }

    /// Marca a transferência para parar. `false` se ela já tinha terminado.
    pub fn cancel(&self, id: &str) -> bool {
        let Ok(m) = self.map.lock() else { return false };
        match m.get(id) {
            Some(flag) => {
                flag.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }

    /// Para tudo cujo id começa com `prefix` — os streams de uma janela que
    /// fechou sem ter tempo de avisar.
    pub fn cancel_prefix(&self, prefix: &str) {
        if let Ok(m) = self.map.lock() {
            for (id, flag) in m.iter() {
                if id.starts_with(prefix) {
                    flag.store(true, Ordering::Relaxed);
                }
            }
        }
    }

    pub fn finish(&self, id: &str) {
        if let Ok(mut m) = self.map.lock() {
            m.remove(id);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEntry {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: u64,
}

pub async fn list(sftp: &SftpSession, path: &str) -> AppResult<Vec<RemoteEntry>> {
    let base = sftp.canonicalize(path).await?;
    let mut out = Vec::new();

    for entry in sftp.read_dir(base.clone()).await? {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        // Nome de entrada nunca deveria conter separador de caminho. Um servidor
        // hostil pode listar `../../.ssh/authorized_keys` para fazer o download
        // escrever fora do diretório escolhido (zip-slip) — descarta e avisa.
        if name.contains('/') || name.contains('\\') || name.contains('\0') {
            tracing::warn!("entrada SFTP com nome suspeito ignorada: {name:?}");
            continue;
        }
        let meta = entry.metadata();
        let kind = match entry.file_type() {
            t if t.is_dir() => "dir",
            t if t.is_symlink() => "symlink",
            t if t.is_file() => "file",
            _ => "other",
        };
        out.push(RemoteEntry {
            path: join(&base, &name),
            name,
            kind: kind.to_string(),
            size: meta.size.unwrap_or(0),
            permissions: meta.permissions.map(|p| p & 0o7777),
            mtime: meta.mtime,
            uid: meta.uid,
            gid: meta.gid,
            user: meta.user.clone(),
            group: meta.group.clone(),
        });
    }

    // Diretórios primeiro, depois alfabético — o mesmo critério do Finder.
    out.sort_by(|a, b| {
        let da = (a.kind != "dir") as u8;
        let db = (b.kind != "dir") as u8;
        da.cmp(&db)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

pub async fn canonicalize(sftp: &SftpSession, path: &str) -> AppResult<String> {
    Ok(sftp.canonicalize(path).await?)
}

/// Baixa um arquivo remoto, reportando progresso.
///
/// Retoma de onde parou quando o arquivo local já existe e é menor que o remoto:
/// abre o remoto com seek e o local em append.
pub async fn download(
    sftp: Arc<SftpSession>,
    remote: String,
    local: String,
    resume: bool,
    cancel: Arc<AtomicBool>,
    on_progress: IpcChannel<Progress>,
) -> AppResult<u64> {
    download_with(&sftp, remote, local, resume, cancel, move |p| {
        let _ = on_progress.send(p);
    })
    .await
}

/// Baixa um arquivo inteiro, sem progresso nem pausa — para as cópias
/// pontuais do explorador, que ganham a mesma leitura em janela.
pub async fn download_plain(sftp: &SftpSession, remote: String, local: String) -> AppResult<u64> {
    download_with(sftp, remote, local, false, Arc::new(AtomicBool::new(false)), |_| {}).await
}

/// Envia um arquivo inteiro, sem progresso nem pausa (veja `download_plain`).
pub async fn upload_plain(sftp: &SftpSession, local: String, remote: String) -> AppResult<u64> {
    upload_with(sftp, local, remote, false, Arc::new(AtomicBool::new(false)), |_| {}).await
}

/// O download em si, com o progresso entregue a uma função — é o que permite
/// exercitá-lo em teste sem uma janela do Tauri do outro lado.
pub async fn download_with<F>(
    sftp: &SftpSession,
    remote: String,
    local: String,
    resume: bool,
    cancel: Arc<AtomicBool>,
    on_progress: F,
) -> AppResult<u64>
where
    F: Fn(Progress) + Send + Sync,
{
    let meta = sftp.metadata(remote.clone()).await?;
    let total = meta.size.unwrap_or(0);

    let mut offset = 0u64;
    if resume {
        if let Ok(m) = tokio::fs::metadata(&local).await {
            if m.len() < total {
                offset = m.len();
            }
        }
    }

    let mut lf = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(offset > 0)
        .truncate(offset == 0)
        .open(&local)
        .await?;

    let r = pump_download(sftp, &remote, &mut lf, offset, total, &cancel, &on_progress).await;
    lf.flush().await?;
    report_end(&on_progress, offset, total, r)
}

/// Envia um arquivo local para o servidor.
pub async fn upload(
    sftp: Arc<SftpSession>,
    local: String,
    remote: String,
    resume: bool,
    cancel: Arc<AtomicBool>,
    on_progress: IpcChannel<Progress>,
) -> AppResult<u64> {
    upload_with(&sftp, local, remote, resume, cancel, move |p| {
        let _ = on_progress.send(p);
    })
    .await
}

/// O upload em si, com o progresso entregue a uma função (veja `download_with`).
pub async fn upload_with<F>(
    sftp: &SftpSession,
    local: String,
    remote: String,
    resume: bool,
    cancel: Arc<AtomicBool>,
    on_progress: F,
) -> AppResult<u64>
where
    F: Fn(Progress) + Send + Sync,
{
    let total = tokio::fs::metadata(&local).await?.len();

    let mut offset = 0u64;
    if resume {
        if let Ok(m) = sftp.metadata(remote.clone()).await {
            let existing = m.size.unwrap_or(0);
            if existing < total {
                offset = existing;
            }
        }
    }

    let flags = if offset > 0 {
        OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::APPEND
    } else {
        OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE
    };
    let mut rf = sftp.open_with_flags(remote, flags).await?;

    let mut lf = tokio::fs::File::open(&local).await?;
    if offset > 0 {
        use tokio::io::AsyncSeekExt;
        lf.seek(std::io::SeekFrom::Start(offset)).await?;
    }

    let r = pump_upload(&mut lf, &mut rf, offset, total, &cancel, &on_progress).await;
    rf.flush().await?;
    let _ = rf.shutdown().await;
    report_end(&on_progress, offset, total, r)
}

/// Baixa `remote` a partir de `start`, com várias leituras em voo.
///
/// As leituras correm em paralelo (um handle do arquivo por leitura), mas os
/// blocos são gravados **na ordem**: o arquivo local é sempre um prefixo exato
/// do remoto. É o que mantém pausa, queda e retomada simples — o tamanho do
/// arquivo parcial continua sendo o ponto de onde continuar.
///
/// Devolve `(bytes, interrompida)`.
async fn pump_download<W, F>(
    sftp: &SftpSession,
    remote: &str,
    dst: &mut W,
    start: u64,
    total: u64,
    cancel: &AtomicBool,
    on_progress: &F,
) -> std::io::Result<(u64, bool)>
where
    W: tokio::io::AsyncWrite + Unpin,
    F: Fn(Progress),
{
    use futures::stream::{FuturesOrdered, StreamExt};
    use tokio::io::AsyncSeekExt;

    let io_err = |e: russh_sftp::client::error::Error| std::io::Error::other(e.to_string());

    // Arquivo pequeno não paga a abertura de vários handles.
    let remaining = total.saturating_sub(start);
    let handles = (remaining / MIN_BLOCK as u64).clamp(1, READ_WINDOW as u64) as usize;
    let opened = futures::future::try_join_all((0..handles).map(|_| sftp.open(remote.to_string())))
        .await
        .map_err(io_err)?;
    let pool = std::sync::Mutex::new(opened);
    let pool = &pool;

    /// Lê `len` bytes a partir de `off`; menos que isso só no fim do arquivo.
    async fn read_block(
        pool: &std::sync::Mutex<Vec<russh_sftp::client::fs::File>>,
        off: u64,
        len: usize,
    ) -> std::io::Result<Vec<u8>> {
        // Nunca há mais leituras em voo do que handles: o `pop` sempre acha um.
        let mut f = pool
            .lock()
            .ok()
            .and_then(|mut p| p.pop())
            .ok_or_else(|| std::io::Error::other("sem handle SFTP livre"))?;
        f.seek(std::io::SeekFrom::Start(off)).await?;
        let mut buf = vec![0u8; len];
        let mut got = 0;
        while got < len {
            let n = f.read(&mut buf[got..]).await?;
            if n == 0 {
                break;
            }
            got += n;
        }
        buf.truncate(got);
        if let Ok(mut p) = pool.lock() {
            p.push(f);
        }
        Ok(buf)
    }

    let mut pacer = Pacer::new();
    let mut in_flight = FuturesOrdered::new();
    let mut next = start;
    let mut transferred = start;
    let mut last = tokio::time::Instant::now();
    let mut truncated = false;

    loop {
        // A checagem vem antes de esperar a rede: pausar não deve aguardar
        // mais um bloco chegar para fazer efeito.
        if cancel.load(Ordering::Relaxed) {
            return Ok((transferred, true));
        }

        let (block, window) = pacer.plan(handles);
        while !truncated && in_flight.len() < window && next < total {
            let len = (total - next).min(block as u64) as usize;
            in_flight.push_back(async move { (len, read_block(pool, next, len).await) });
            next += len as u64;
        }

        let Some((asked, data)) = in_flight.next().await else {
            break;
        };
        let data = data?;
        dst.write_all(&data).await?;
        transferred += data.len() as u64;
        pacer.record(data.len());
        if data.len() < asked {
            // O arquivo encolheu no servidor durante o download: o que vinha
            // depois deste ponto não existe mais.
            truncated = true;
            in_flight.clear();
        }

        if last.elapsed() >= PROGRESS_INTERVAL {
            on_progress(Progress {
                transferred,
                total,
                done: false,
                error: None,
                cancelled: false,
            });
            last = tokio::time::Instant::now();
        }
    }
    drop(in_flight);

    // O tamanho veio de um `stat` do começo; se o arquivo cresceu desde então
    // (um log, por exemplo), o resto vem em sequência até o fim de verdade.
    if !truncated {
        if let Some(mut f) = pool.lock().ok().and_then(|mut p| p.pop()) {
            f.seek(std::io::SeekFrom::Start(transferred)).await?;
            let mut buf = vec![0u8; MAX_BLOCK];
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Ok((transferred, true));
                }
                let n = f.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await?;
                transferred += n as u64;
            }
        }
    }
    Ok((transferred, false))
}

/// Envia `src` para o arquivo remoto já aberto em `dst`.
///
/// A biblioteca mantém até `WRITE_WINDOW` escritas em voo; aqui se decide o
/// tamanho de cada uma, crescendo com a vazão medida (veja `Pacer`).
///
/// Devolve `(bytes, interrompida)`.
async fn pump_upload<R, W, F>(
    src: &mut R,
    dst: &mut W,
    start: u64,
    total: u64,
    cancel: &AtomicBool,
    on_progress: &F,
) -> std::io::Result<(u64, bool)>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
    F: Fn(Progress),
{
    let mut buf = vec![0u8; MAX_BLOCK];
    let mut pacer = Pacer::new();
    let mut transferred = start;
    let mut last = tokio::time::Instant::now();

    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok((transferred, true));
        }
        let (block, _) = pacer.plan(WRITE_WINDOW);
        let n = src.read(&mut buf[..block]).await?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).await?;
        transferred += n as u64;
        pacer.record(n);

        if last.elapsed() >= PROGRESS_INTERVAL {
            on_progress(Progress {
                transferred,
                total,
                done: false,
                error: None,
                cancelled: false,
            });
            last = tokio::time::Instant::now();
        }
    }
    Ok((transferred, false))
}

fn report_end<F: Fn(Progress)>(
    on_progress: &F,
    start: u64,
    total: u64,
    r: std::io::Result<(u64, bool)>,
) -> AppResult<u64> {
    match r {
        Ok((transferred, cancelled)) => {
            on_progress(Progress {
                transferred,
                total,
                done: true,
                error: None,
                cancelled,
            });
            Ok(transferred)
        }
        Err(e) => {
            on_progress(Progress {
                transferred: start,
                total,
                done: true,
                error: Some(e.to_string()),
                cancelled: false,
            });
            Err(AppError::Io(e))
        }
    }
}

/// SHA-256 de um arquivo local, lido em blocos — o par local do `sha256sum`
/// remoto na conferência de cópia.
pub async fn sha256_local(path: &str) -> AppResult<String> {
    use sha2::{Digest, Sha256};

    let mut f = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; MAX_BLOCK];
    loop {
        let n = f.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Lê um arquivo remoto inteiro na memória. Usado pelo "editar localmente" —
/// por isso o teto: abrir um core dump de 4 GB no editor não é o caso de uso.
pub async fn read_all(sftp: &SftpSession, path: &str, max: u64) -> AppResult<Vec<u8>> {
    let meta = sftp.metadata(path.to_string()).await?;
    if meta.size.unwrap_or(0) > max {
        return Err(AppError::msg(format!(
            "arquivo maior que {} MiB — use download",
            max / (1024 * 1024)
        )));
    }
    Ok(sftp.read(path.to_string()).await?)
}

/// Uma entrada achada por uma varredura de diretório, com o caminho relativo à
/// raiz varrida — é a chave que casa os dois lados na comparação de pastas e o
/// que a transferência de pasta inteira usa para remontar a árvore do outro lado.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkEntry {
    pub rel: String,
    pub size: u64,
    pub mtime: u64,
    /// Só vem preenchido quando a varredura pede os diretórios (`include_dirs`).
    pub is_dir: bool,
}

/// Percorre um diretório remoto inteiro. Iterativo, não recursivo: cada nível é
/// um round-trip SFTP, e uma pilha explícita deixa o teto de entradas óbvio.
///
/// `include_dirs` acrescenta os diretórios à lista: a comparação de pastas só
/// quer arquivos, mas copiar uma pasta precisa recriar a árvore vazia também.
pub async fn walk_remote(
    sftp: &SftpSession,
    base: &str,
    max: usize,
    include_dirs: bool,
) -> AppResult<Vec<WalkEntry>> {
    let base = sftp.canonicalize(base.to_string()).await?;
    let mut out = Vec::new();
    let mut stack = vec![String::new()];

    while let Some(rel_dir) = stack.pop() {
        let dir = if rel_dir.is_empty() {
            base.clone()
        } else {
            join(&base, &rel_dir)
        };
        for entry in sftp.read_dir(dir).await? {
            let name = entry.file_name();
            if name == "." || name == ".." || name.contains('/') || name.contains('\0') {
                continue;
            }
            let rel = if rel_dir.is_empty() {
                name.clone()
            } else {
                format!("{rel_dir}/{name}")
            };
            let meta = entry.metadata();
            if entry.file_type().is_dir() {
                if include_dirs {
                    out.push(WalkEntry {
                        rel: rel.clone(),
                        size: 0,
                        mtime: meta.mtime.unwrap_or(0) as u64,
                        is_dir: true,
                    });
                }
                stack.push(rel);
            } else if entry.file_type().is_file() {
                out.push(WalkEntry {
                    rel,
                    size: meta.size.unwrap_or(0),
                    mtime: meta.mtime.unwrap_or(0) as u64,
                    is_dir: false,
                });
                if out.len() > max {
                    return Err(AppError::msg(format!(
                        "diretório remoto com mais de {max} arquivos — compare uma pasta menor"
                    )));
                }
            }
        }
    }
    Ok(out)
}

/// Mesma varredura, do lado local. Links simbólicos não são seguidos: um link
/// para `/` transformaria a comparação numa varredura do disco inteiro.
pub fn walk_local(base: &str, max: usize, include_dirs: bool) -> AppResult<Vec<WalkEntry>> {
    let root = Path::new(base);
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_symlink() {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            if meta.is_dir() {
                if include_dirs {
                    if let Ok(rel) = path.strip_prefix(root) {
                        out.push(WalkEntry {
                            rel: rel.to_string_lossy().replace('\\', "/"),
                            size: 0,
                            mtime,
                            is_dir: true,
                        });
                    }
                }
                stack.push(path);
                continue;
            }
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            out.push(WalkEntry {
                rel: rel.to_string_lossy().replace('\\', "/"),
                size: meta.len(),
                mtime,
                is_dir: false,
            });
            if out.len() > max {
                return Err(AppError::msg(format!(
                    "diretório local com mais de {max} arquivos — compare uma pasta menor"
                )));
            }
        }
    }
    Ok(out)
}

pub fn local_list(path: &str) -> AppResult<Vec<LocalEntry>> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let meta = entry.metadata()?;
        let kind = if meta.is_dir() {
            "dir"
        } else if meta.is_symlink() {
            "symlink"
        } else {
            "file"
        };
        out.push(LocalEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry.path().to_string_lossy().into_owned(),
            kind: kind.into(),
            size: meta.len(),
        });
    }
    out.sort_by(|a, b| {
        let da = (a.kind != "dir") as u8;
        let db = (b.kind != "dir") as u8;
        da.cmp(&db)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

pub fn home_dir() -> String {
    dirs::home_dir()
        .unwrap_or_else(|| {
            #[cfg(windows)]
            {
                Path::new(r"C:\").to_path_buf()
            }
            #[cfg(not(windows))]
            {
                Path::new("/").to_path_buf()
            }
        })
        .to_string_lossy()
        .into_owned()
}

fn join(base: &str, name: &str) -> String {
    if base.ends_with('/') {
        format!("{base}{name}")
    } else {
        format!("{base}/{name}")
    }
}

/// Medição e conferência das transferências contra um servidor SSH de verdade.
///
/// Fica fora da suíte normal (`#[ignore]`) porque precisa de um servidor:
///
/// ```text
/// FS_SSH_BENCH_ADDR=127.0.0.1:2299 FS_SSH_BENCH_KEY=/caminho/da/chave \
/// FS_SSH_BENCH_DIR=/tmp/bench cargo test --release sftp_bench -- --ignored --nocapture
/// ```
///
/// `FS_SSH_BENCH_DIR` precisa ser o mesmo diretório visto pelo servidor e por
/// este processo (servidor na própria máquina): é assim que a integridade do
/// que subiu é conferida sem depender do próprio SFTP.
#[cfg(test)]
mod bench {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::sync::atomic::AtomicU64;

    struct AnyHost;
    impl russh::client::Handler for AnyHost {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _key: &russh::keys::ssh_key::PublicKey,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    async fn connect() -> (russh::client::Handle<AnyHost>, Arc<SftpSession>) {
        let addr = std::env::var("FS_SSH_BENCH_ADDR").expect("FS_SSH_BENCH_ADDR");
        let key = std::env::var("FS_SSH_BENCH_KEY").expect("FS_SSH_BENCH_KEY");
        let user = std::env::var("FS_SSH_BENCH_USER")
            .or_else(|_| std::env::var("USER"))
            .expect("usuário");
        let mut handle =
            russh::client::connect(Arc::new(russh::client::Config::default()), addr, AnyHost)
                .await
                .expect("conectar");
        let key = russh::keys::load_secret_key(key, None).expect("chave");
        let key = russh::keys::PrivateKeyWithHashAlg::new(Arc::new(key), None);
        assert!(handle.authenticate_publickey(user, key).await.expect("auth").success());
        let ch = handle.channel_open_session().await.expect("canal");
        ch.request_subsystem(true, "sftp").await.expect("subsistema");
        let sftp = SftpSession::new(ch.into_stream()).await.expect("sftp");
        (handle, Arc::new(sftp))
    }

    fn sha(path: &str) -> String {
        let mut h = Sha256::new();
        let mut f = std::fs::File::open(path).expect("abrir");
        std::io::copy(&mut f, &mut h).expect("ler");
        format!("{:x}", h.finalize())
    }

    fn make_file(path: &str, mib: usize) {
        use std::io::Write;
        let mut f = std::fs::File::create(path).expect("criar");
        // Conteúdo que não se repete por bloco: um bloco gravado no lugar
        // errado muda o hash.
        let mut x = 0x9e3779b97f4a7c15u64;
        let mut block = vec![0u8; 1024 * 1024];
        for _ in 0..mib {
            for chunk in block.chunks_mut(8) {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                chunk.copy_from_slice(&x.to_le_bytes()[..chunk.len()]);
            }
            f.write_all(&block).expect("escrever");
        }
        // Tamanho que não é múltiplo de nenhum bloco de transferência.
        f.write_all(&block[..12_345]).expect("escrever");
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "precisa de um servidor SSH (veja o comentário do módulo)"]
    async fn sftp_bench() {
        let dir = std::env::var("FS_SSH_BENCH_DIR").expect("FS_SSH_BENCH_DIR");
        let mib: usize = std::env::var("FS_SSH_BENCH_MIB")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(64);
        std::fs::create_dir_all(&dir).expect("dir");
        let src = format!("{dir}/origem.bin");
        let down = format!("{dir}/baixado.bin");
        let up = format!("{dir}/enviado.bin");
        let part = format!("{dir}/retomado.bin");
        for f in [&down, &up, &part] {
            let _ = std::fs::remove_file(f);
        }
        make_file(&src, mib);
        let want = sha(&src);
        let size = std::fs::metadata(&src).expect("meta").len();
        let mbs = |d: std::time::Duration| size as f64 / 1048576.0 / d.as_secs_f64();

        let (_handle, sftp) = connect().await;
        let never = || Arc::new(AtomicBool::new(false));

        let t = std::time::Instant::now();
        let n = download_with(&sftp, src.clone(), down.clone(), false, never(), |_| {})
            .await
            .expect("download");
        let d = t.elapsed();
        assert_eq!(n, size);
        assert_eq!(sha(&down), want, "download corrompido");
        println!("download: {:.1} MiB/s ({:.2}s)", mbs(d), d.as_secs_f64());

        let t = std::time::Instant::now();
        let n = upload_with(&sftp, src.clone(), up.clone(), false, never(), |_| {})
            .await
            .expect("upload");
        let d = t.elapsed();
        assert_eq!(n, size);
        assert_eq!(sha(&up), want, "upload corrompido");
        println!("upload:   {:.1} MiB/s ({:.2}s)", mbs(d), d.as_secs_f64());

        // Pausa no meio e retomada: o arquivo final tem de ser idêntico.
        let cancel = never();
        let seen = Arc::new(AtomicU64::new(0));
        let (c, s) = (cancel.clone(), seen.clone());
        let n = download_with(&sftp, src.clone(), part.clone(), false, cancel, move |p| {
            s.store(p.transferred, Ordering::Relaxed);
            if p.transferred > size / 3 {
                c.store(true, Ordering::Relaxed);
            }
        })
        .await
        .expect("download parcial");
        let on_disk = std::fs::metadata(&part).expect("meta").len();
        assert!(n < size, "a pausa não chegou a tempo (aumente FS_SSH_BENCH_MIB)");
        assert_eq!(on_disk, n, "o arquivo parcial precisa ser um prefixo exato");
        let n = download_with(&sftp, src.clone(), part.clone(), true, never(), |_| {})
            .await
            .expect("retomada");
        assert_eq!(n, size);
        assert_eq!(sha(&part), want, "retomada corrompida");
        println!("pausa em {} MiB + retomada: íntegro", on_disk / 1048576);
    }
}
