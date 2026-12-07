use std::sync::Arc;
use std::time::Duration;

use russh::client::Msg;
use russh::{Channel as SshChannel, ChannelMsg};
use russh_sftp::client::SftpSession;
use serde::Serialize;
use tauri::ipc::{Channel as IpcChannel, InvokeResponseBody};
use tauri::{AppHandle, Emitter};
use futures::StreamExt;
use tokio::sync::{mpsc, oneshot};
use tokio::time::MissedTickBehavior;

use super::handler::ClientHandler;

/// Janela de coalescing do stream do terminal.
///
/// Sem isso, um `cat` de arquivo grande vira dezenas de milhares de mensagens de
/// IPC e o webview trava. 8 ms fica abaixo do limiar perceptível ao digitar
/// (um frame a 120 Hz) e derruba a taxa de mensagens em ordens de magnitude.
const FLUSH_INTERVAL: Duration = Duration::from_millis(8);
/// Descarrega antes do tick quando o buffer cresce demais, para não segurar
/// memória nem atrasar rajadas grandes.
const FLUSH_BYTES: usize = 64 * 1024;
/// Saída entregue e ainda não desenhada a partir da qual a sessão para de ler
/// o terminal, e o nível em que volta a ler.
///
/// Sem isso um comando que despeja texto mais rápido do que a tela desenha
/// enche uma fila sem teto no webview: o Ctrl-C mata o comando no servidor,
/// mas a tela ainda leva o tempo da fila inteira para mostrar isso.
const FLOW_HIGH: u64 = 512 * 1024;
const FLOW_LOW: u64 = 128 * 1024;
/// Sem nenhuma confirmação por este tempo, a sessão desiste de esperar a tela
/// e volta ao comportamento antigo — melhor uma fila do que um terminal mudo.
const FLOW_STALL: Duration = Duration::from_secs(5);
/// Comandos curtos (`Exec`) com canal aberto ao mesmo tempo, por sessão.
///
/// O OpenSSH aceita 10 canais de sessão por conexão (`MaxSessions`), e o
/// terminal, o SFTP e os streams longos (logs, compactação) já ocupam alguns.
/// Os comandos dos painéis esperam a vez aqui em vez de serem recusados.
const MAX_EXEC_CHANNELS: usize = 4;
/// Comandos longos (`ExecStream`: logs de container, compactação, exclusão de
/// pasta) com canal aberto ao mesmo tempo, por sessão.
const MAX_STREAM_CHANNELS: usize = 6;
/// Canais de comando (curtos + longos) que a sessão mantém abertos: os 10 do
/// `MaxSessions` padrão menos o terminal e o SFTP.
///
/// Com isso os comandos longos nunca tomam todas as vagas do servidor: sempre
/// sobram ao menos duas para os painéis, que esperam a vez em vez de falhar.
const MAX_COMMAND_CHANNELS: usize = 8;

/// Vagas de canal de uma sessão (veja as constantes acima).
#[derive(Clone)]
struct ChannelSlots {
    exec: Arc<tokio::sync::Semaphore>,
    stream: Arc<tokio::sync::Semaphore>,
    total: Arc<tokio::sync::Semaphore>,
}

type Slot = Option<tokio::sync::OwnedSemaphorePermit>;

impl ChannelSlots {
    fn new() -> Self {
        Self {
            exec: Arc::new(tokio::sync::Semaphore::new(MAX_EXEC_CHANNELS)),
            stream: Arc::new(tokio::sync::Semaphore::new(MAX_STREAM_CHANNELS)),
            total: Arc::new(tokio::sync::Semaphore::new(MAX_COMMAND_CHANNELS)),
        }
    }

    /// Vaga de comando curto: espera a vez.
    async fn exec(&self) -> (Slot, Slot) {
        let own = self.exec.clone().acquire_owned().await.ok();
        let total = self.total.clone().acquire_owned().await.ok();
        (own, total)
    }

    /// Vaga de comando longo. Não espera: um acompanhamento de logs pode durar
    /// horas, então o que não cabe é recusado com um motivo que dá para ler.
    async fn stream(&self) -> Result<(Slot, Slot), String> {
        let own = self.stream.clone().try_acquire_owned().map_err(|_| {
            format!(
                "já há {MAX_STREAM_CHANNELS} comandos longos nesta conexão (logs de container, \
                 compactações) — feche um deles para abrir outro"
            )
        })?;
        // Os curtos devolvem a vaga em instantes; por esta vale esperar.
        let total = self.total.clone().acquire_owned().await.ok();
        Ok((Some(own), total))
    }
}

/// Abre um canal de sessão, insistindo um pouco se o servidor recusar.
///
/// O sshd só devolve a vaga de um canal depois de encerrar o processo dele, um
/// instante depois de o cliente já ter dado o canal por fechado. Nessa janela
/// a conta do lado de cá diz que cabe e o servidor ainda diz que não.
async fn open_session<H: russh::client::Handler>(
    handle: &russh::client::Handle<H>,
) -> Result<SshChannel<Msg>, String> {
    let mut wait = Duration::from_millis(40);
    loop {
        match handle.channel_open_session().await {
            Ok(ch) => return Ok(ch),
            Err(russh::Error::ChannelOpenFailure(_)) if wait < Duration::from_millis(700) => {
                tokio::time::sleep(wait).await;
                wait *= 2;
            }
            Err(e) => return Err(open_error(e)),
        }
    }
}

/// Erro de abertura de canal em palavras que apontam a causa provável.
fn open_error(e: russh::Error) -> String {
    match e {
        russh::Error::ChannelOpenFailure(_) => "o servidor recusou abrir mais um canal nesta \
            conexão — o limite de sessões simultâneas dele (MaxSessions) foi atingido. \
            Feche uma janela de logs ou uma transferência e tente de novo"
            .to_string(),
        other => format!("abrir canal: {other}"),
    }
}

pub enum SessionCmd {
    Write(Vec<u8>),
    /// O terminal terminou de desenhar esta quantidade de bytes da saída.
    Ack(u64),
    Resize { cols: u32, rows: u32 },
    OpenSftp(oneshot::Sender<Result<Arc<SftpSession>, String>>),
    /// Executa um comando em um canal exec separado (fora do PTY do usuário) e
    /// devolve `(exit_status, stdout+stderr)`. Usado pela detecção de Docker.
    Exec {
        command: String,
        reply: oneshot::Sender<Result<(u32, Vec<u8>), String>>,
    },
    /// Como `Exec`, mas entrega `input` na entrada padrão do comando e fecha.
    /// É por onde a senha do `sudo -S` viaja: na linha de comando ela ficaria
    /// visível para qualquer usuário do servidor enquanto o comando roda.
    ExecInput {
        command: String,
        input: Vec<u8>,
        timeout: Duration,
        reply: oneshot::Sender<Result<(u32, Vec<u8>), String>>,
    },
    /// Executa um comando longo transmitindo saída em chunks e encerrando ao cancelar.
    ExecStream {
        command: String,
        cancel: Arc<std::sync::atomic::AtomicBool>,
        on_chunk: mpsc::Sender<Vec<u8>>,
        reply: oneshot::Sender<Result<u32, String>>,
    },
    /// Abre um canal direct-tcpip até `host:port` via servidor — uma conexão de
    /// um túnel local (-L).
    OpenDirectTcpip {
        host: String,
        port: u32,
        reply: oneshot::Sender<Result<SshChannel<Msg>, String>>,
    },
    /// Registra (`register = true`) ou cancela um túnel reverso (-R) no servidor.
    TcpipForward {
        address: String,
        port: u32,
        register: bool,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Liga (`Some(path)`) ou desliga (`None`) a gravação da saída do terminal.
    Record {
        path: Option<String>,
        /// `text` (legível) ou `cast` (asciinema v2, com timing).
        format: String,
        cols: u32,
        rows: u32,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Close,
}

/// Grava a saída do terminal, em um de dois formatos.
///
/// `text` remove as sequências de escape e produz um arquivo legível ("o que eu
/// rodei mesmo?"). `cast` é o asciinema v2: preserva tudo, com o tempo de cada
/// pedaço, e permite rever a sessão como ela aconteceu — que é o que auditoria
/// costuma exigir.
///
/// É público porque o terminal local usa exatamente a mesma gravação.
pub struct Recorder {
    file: Option<std::fs::File>,
    state: EscState,
    /// `true` quando o formato é asciinema.
    cast: bool,
    /// Marco zero dos tempos do `.cast`.
    started: Option<std::time::Instant>,
    /// Sobra de UTF-8 partido entre dois blocos do canal: emitir esses bytes
    /// isolados viraria "" no meio de um acento.
    pending: Vec<u8>,
}

enum EscState {
    Text,
    Esc,
    Csi,
    Osc,
    /// Dentro de OSC e o último byte foi ESC (fim é `ESC \`).
    OscEsc,
}

impl Recorder {
    /// Gravador desligado — o estado normal de uma sessão.
    pub fn none() -> Self {
        Recorder {
            file: None,
            state: EscState::Text,
            cast: false,
            started: None,
            pending: Vec::new(),
        }
    }

    /// Liga a gravação em `path` (fechando a anterior) ou desliga com `None`.
    pub fn set(
        &mut self,
        path: Option<String>,
        format: &str,
        cols: u32,
        rows: u32,
    ) -> Result<(), String> {
        let Some(path) = path else {
            self.finish();
            return Ok(());
        };
        let cast = format == "cast";
        match Self::create_file(&path, cast, cols, rows) {
            Ok(file) => {
                self.finish();
                self.file = Some(file);
                self.state = EscState::Text;
                self.cast = cast;
                self.started = Some(std::time::Instant::now());
                self.pending.clear();
                tracing::info!("gravação de sessão iniciada em {path} ({format})");
                Ok(())
            }
            Err(e) => Err(e.to_string()),
        }
    }

    fn create_file(
        path: &str,
        cast: bool,
        cols: u32,
        rows: u32,
    ) -> std::io::Result<std::fs::File> {
        use std::io::Write;
        if let Some(dir) = std::path::Path::new(path).parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).append(true);
        // A gravação pode conter tudo que passou pela tela, inclusive segredos
        // digitados ou exibidos: nasce 0600.
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(path)?;
        if cast {
            // Cabeçalho do asciicast v2: uma linha de JSON, e depois um evento
            // por linha. Qualquer player de asciinema abre o arquivo.
            let header = serde_json::json!({
                "version": 2,
                "width": cols.max(1),
                "height": rows.max(1),
                "timestamp": chrono::Utc::now().timestamp(),
                "env": { "TERM": "xterm-256color" },
            });
            writeln!(file, "{header}")?;
        } else {
            writeln!(
                file,
                "── gravação iniciada em {} ──",
                chrono::Local::now().format("%d/%m/%Y %H:%M:%S")
            )?;
        }
        Ok(file)
    }

    pub fn write(&mut self, data: &[u8]) {
        if self.file.is_none() {
            return;
        }
        if self.cast {
            self.write_cast(data);
        } else {
            self.write_text(data);
        }
    }

    /// Um evento `[tempo, "o", texto]` por bloco recebido do canal.
    fn write_cast(&mut self, data: &[u8]) {
        use std::io::Write;

        let elapsed = self.started.map(|s| s.elapsed().as_secs_f64()).unwrap_or(0.0);
        self.pending.extend_from_slice(data);

        // Só a parte completa vira texto; o rabo de um caractere multibyte
        // espera o próximo bloco.
        let valid = match std::str::from_utf8(&self.pending) {
            Ok(_) => self.pending.len(),
            Err(e) => e.valid_up_to(),
        };
        if valid == 0 {
            return;
        }
        let chunk = String::from_utf8_lossy(&self.pending[..valid]).into_owned();
        self.pending.drain(..valid);

        let line = serde_json::json!([elapsed, "o", chunk]);
        if let Some(file) = self.file.as_mut() {
            let _ = writeln!(file, "{line}");
        }
    }

    fn write_text(&mut self, data: &[u8]) {
        use std::io::Write;
        let mut out = Vec::with_capacity(data.len());
        for &b in data {
            match self.state {
                EscState::Text => match b {
                    0x1b => self.state = EscState::Esc,
                    b'\n' | b'\t' => out.push(b),
                    b'\r' => {}                            // CR isolado só move o cursor
                    0x20..=0x7e | 0x80..=0xff => out.push(b), // texto e UTF-8
                    _ => {}
                },
                EscState::Esc => {
                    self.state = match b {
                        b'[' => EscState::Csi,
                        b']' => EscState::Osc,
                        _ => EscState::Text, // ESC de 2 bytes: descarta e segue
                    }
                }
                // CSI termina no primeiro byte final (0x40..=0x7e).
                EscState::Csi => {
                    if (0x40..=0x7e).contains(&b) {
                        self.state = EscState::Text;
                    }
                }
                EscState::Osc => match b {
                    0x07 => self.state = EscState::Text,
                    0x1b => self.state = EscState::OscEsc,
                    _ => {}
                },
                EscState::OscEsc => {
                    self.state = if b == b'\\' { EscState::Text } else { EscState::Osc };
                }
            }
        }
        if let (Some(file), false) = (self.file.as_mut(), out.is_empty()) {
            let _ = file.write_all(&out);
        }
    }

    pub fn finish(&mut self) {
        use std::io::Write;
        let Some(file) = self.file.as_mut() else {
            return;
        };
        // No `.cast` o fim é o fim do arquivo: um rodapé em prosa quebraria o
        // formato para qualquer player.
        if !self.cast {
            let _ = writeln!(
                file,
                "\n── gravação encerrada em {} ──",
                chrono::Local::now().format("%d/%m/%Y %H:%M:%S")
            );
        }
        let _ = file.flush();
        self.file = None;
        self.pending.clear();
        self.started = None;
    }
}

/// Saída máxima de um exec — proteção contra um `docker ps` que nunca termina.
const EXEC_MAX_OUTPUT: usize = 2 * 1024 * 1024;
/// Tempo máximo de um exec.
const EXEC_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionClosed {
    session_id: String,
    exit_status: Option<u32>,
    reason: String,
}

/// Task dona da sessão SSH.
///
/// O `Handle` do russh não é `Clone` nem `Sync` de forma útil, então ele vive
/// aqui e todo mundo fala com esta task por `mpsc`. Isso evita um `Mutex` global
/// no caminho quente do terminal e elimina a possibilidade de o SFTP travar o
/// stream de saída (ou vice-versa).
#[allow(clippy::too_many_arguments)]
pub async fn run_session(
    handle: russh::client::Handle<ClientHandler>,
    // Mantido vivo apenas para o túnel do bastion não fechar embaixo da sessão.
    _jump: Option<russh::client::Handle<ClientHandler>>,
    channel: SshChannel<Msg>,
    rx: mpsc::Receiver<SessionCmd>,
    out: IpcChannel<InvokeResponseBody>,
    app: AppHandle,
    session_id: String,
) {
    let (exit_status, reason) = run_session_core(handle, channel, rx, move |payload| {
        // `Raw` chega no JS como ArrayBuffer, sem passar por JSON.parse.
        if let Err(e) = out.send(InvokeResponseBody::Raw(payload)) {
            tracing::debug!("canal de saída fechado: {e}");
        }
    })
    .await;

    let _ = app.emit(
        "session-closed",
        SessionClosed {
            session_id,
            exit_status,
            reason,
        },
    );
}

/// O laço da sessão, sem nada do Tauri: a saída do terminal vai para `out` e
/// o motivo do encerramento é devolvido. É o que permite exercitá-lo em teste
/// contra um servidor SSH de verdade.
async fn run_session_core<H, O>(
    handle: russh::client::Handle<H>,
    channel: SshChannel<Msg>,
    mut rx: mpsc::Receiver<SessionCmd>,
    mut out: O,
) -> (Option<u32>, String)
where
    H: russh::client::Handler,
    O: FnMut(Vec<u8>),
{
    let (mut read, write) = channel.split();

    let mut buf: Vec<u8> = Vec::with_capacity(FLUSH_BYTES);
    let mut ticker = tokio::time::interval(FLUSH_INTERVAL);
    ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);

    let mut exit_status: Option<u32> = None;
    let mut recorder = Recorder::none();
    let reason;

    // Pedidos em andamento (abrir canal, SFTP, túnel). Emprestam o `handle`,
    // por isso moram aqui e são descartados antes da desconexão.
    let handle = &handle;
    let mut jobs = futures::stream::FuturesUnordered::new();
    let slots = ChannelSlots::new();

    // Teclado e resize a caminho do servidor. Saem um de cada vez, em ordem,
    // sem prender o laço: ele precisa continuar atendendo as confirmações da
    // tela mesmo com um envio parado.
    enum Outgoing {
        Data(Vec<u8>),
        Resize(u32, u32),
    }
    let write = &write;
    let mut outbox: std::collections::VecDeque<Outgoing> = Default::default();
    let mut sending: Option<
        std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    > = None;

    // Contrapressão: bytes entregues à tela e ainda não confirmados.
    let mut unacked: u64 = 0;
    let mut paused = false;
    let mut last_ack = tokio::time::Instant::now();
    let mut flow_control = true;

    loop {
        if sending.is_none() {
            sending = outbox.pop_front().map(|item| {
                Box::pin(async move {
                    match item {
                        Outgoing::Data(data) => write.data_bytes(data).await.is_ok(),
                        Outgoing::Resize(cols, rows) => {
                            let _ = write.window_change(cols, rows, 0, 0).await;
                            true
                        }
                    }
                }) as std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>
            });
        }

        if flow_control {
            if !paused && unacked > FLOW_HIGH {
                paused = true;
                last_ack = tokio::time::Instant::now();
            } else if paused && unacked < FLOW_LOW {
                paused = false;
            } else if paused && last_ack.elapsed() > FLOW_STALL {
                tracing::warn!("terminal sem confirmar a saída; contrapressão desligada");
                flow_control = false;
                paused = false;
            }
        }
        // Com tecla a enviar a leitura segue mesmo em pausa: a biblioteca usa
        // uma task só para ler e escrever na conexão, e ela fica presa
        // enquanto ninguém lê este canal — o Ctrl-C nunca sairia.
        let reading = !paused || sending.is_some();

        tokio::select! {
            biased;

            cmd = rx.recv() => match cmd {
                Some(SessionCmd::Write(data)) => outbox.push_back(Outgoing::Data(data)),
                Some(SessionCmd::Resize { cols, rows }) => {
                    outbox.push_back(Outgoing::Resize(cols, rows));
                }
                Some(SessionCmd::Ack(n)) => {
                    unacked = unacked.saturating_sub(n);
                    last_ack = tokio::time::Instant::now();
                }
                Some(SessionCmd::Record { path, format, cols, rows, reply }) => {
                    let _ = reply.send(recorder.set(path, &format, cols, rows));
                }
                Some(SessionCmd::Close) => {
                    reason = "encerrada pelo usuário".to_string();
                    break;
                }
                None => {
                    reason = "handle descartado".to_string();
                    break;
                }
                // Tudo que abre canal ou espera resposta do servidor vai para
                // `jobs` e corre junto com o laço: feito aqui dentro, cada
                // pedido segurava teclado e tela por uma ida e volta inteira.
                Some(other) => jobs.push(run_job(handle, slots.clone(), other)),
            },

            Some(()) = jobs.next(), if !jobs.is_empty() => {}

            sent = async { sending.as_mut().expect("guardado pelo if").await }, if sending.is_some() => {
                sending = None;
                if !sent {
                    reason = "canal fechado na escrita".to_string();
                    break;
                }
            }

            msg = read.wait(), if reading => match msg {
                Some(ChannelMsg::Data { data }) => {
                    recorder.write(&data);
                    buf.extend_from_slice(&data);
                    if buf.len() >= FLUSH_BYTES {
                        unacked += buf.len() as u64;
                        flush(&mut out, &mut buf);
                    }
                }
                // stderr do PTY chega como extended data; no terminal os dois
                // fluxos são a mesma tela, então vão para o mesmo buffer.
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    recorder.write(&data);
                    buf.extend_from_slice(&data);
                    if buf.len() >= FLUSH_BYTES {
                        unacked += buf.len() as u64;
                        flush(&mut out, &mut buf);
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status: st }) => {
                    exit_status = Some(st);
                }
                Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) => {
                    reason = "canal encerrado pelo servidor".to_string();
                    break;
                }
                None => {
                    reason = "conexão perdida".to_string();
                    break;
                }
                Some(_) => {}
            },

            _ = ticker.tick() => {
                if !buf.is_empty() {
                    unacked += buf.len() as u64;
                    flush(&mut out, &mut buf);
                }
            }
        }
    }

    // Não perde o que ficou no buffer (mensagem de erro do shell, "logout", etc.).
    if !buf.is_empty() {
        flush(&mut out, &mut buf);
    }

    recorder.finish();

    drop(jobs);
    let _ = handle
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;

    (exit_status, reason)
}

/// Atende um pedido que depende de resposta do servidor.
///
/// Roda ao lado do laço da sessão (veja `jobs` em `run_session_core`), então
/// pode esperar à vontade sem segurar o terminal.
async fn run_job<H: russh::client::Handler>(
    handle: &russh::client::Handle<H>,
    slots: ChannelSlots,
    cmd: SessionCmd,
) {
    match cmd {
        SessionCmd::OpenSftp(reply) => {
            let _ = reply.send(open_sftp(handle).await);
        }
        SessionCmd::OpenDirectTcpip { host, port, reply } => {
            let r = handle
                .channel_open_direct_tcpip(host, port, "127.0.0.1", 0)
                .await
                .map_err(|e| e.to_string());
            let _ = reply.send(r);
        }
        SessionCmd::TcpipForward { address, port, register, reply } => {
            let r = if register {
                handle
                    .tcpip_forward(address, port)
                    .await
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            } else {
                handle
                    .cancel_tcpip_forward(address, port)
                    .await
                    .map_err(|e| e.to_string())
            };
            let _ = reply.send(r);
        }
        SessionCmd::Exec { command, reply } => {
            // A vaga fica presa até o comando terminar, não só até o canal
            // abrir: é o número de canais vivos que o servidor limita.
            let slot = slots.exec().await;
            match open_session(handle).await {
                Ok(ch) => {
                    tauri::async_runtime::spawn(async move {
                        run_exec(ch, command, reply).await;
                        drop(slot);
                    });
                }
                Err(e) => {
                    let _ = reply.send(Err(e));
                }
            }
        }
        SessionCmd::ExecInput { command, input, timeout, reply } => {
            let slot = slots.exec().await;
            match open_session(handle).await {
                Ok(ch) => {
                    tauri::async_runtime::spawn(async move {
                        let _slot = slot;
                        let result = tokio::time::timeout(
                            timeout,
                            exec_collect(ch, command, Some(input)),
                        )
                        .await;
                        let _ = reply.send(match result {
                            Ok(r) => r,
                            Err(_) => Err(format!(
                                "comando não terminou em {}s",
                                timeout.as_secs()
                            )),
                        });
                    });
                }
                Err(e) => {
                    let _ = reply.send(Err(e));
                }
            }
        }
        SessionCmd::ExecStream {
            command,
            cancel,
            on_chunk,
            reply,
        } => {
            let slot = match slots.stream().await {
                Ok(slot) => slot,
                Err(e) => {
                    let _ = reply.send(Err(e));
                    return;
                }
            };
            match open_session(handle).await {
                Ok(ch) => {
                    tauri::async_runtime::spawn(async move {
                        run_exec_stream(ch, command, cancel, on_chunk, reply).await;
                        drop(slot);
                    });
                }
                Err(e) => {
                    let _ = reply.send(Err(e));
                }
            }
        }
        // Escrita, resize, gravação e encerramento são atendidos no próprio
        // laço: dependem do canal do terminal ou do estado dele.
        SessionCmd::Write(_)
        | SessionCmd::Ack(_)
        | SessionCmd::Resize { .. }
        | SessionCmd::Record { .. }
        | SessionCmd::Close => {}
    }
}

/// Executa `command` no canal já aberto e coleta a saída até EOF.
async fn run_exec(
    channel: SshChannel<Msg>,
    command: String,
    reply: oneshot::Sender<Result<(u32, Vec<u8>), String>>,
) {
    let result = tokio::time::timeout(EXEC_TIMEOUT, exec_collect(channel, command, None)).await;
    let _ = reply.send(match result {
        Ok(r) => r,
        Err(_) => Err(format!("comando não terminou em {}s", EXEC_TIMEOUT.as_secs())),
    });
}

async fn exec_collect(
    mut channel: SshChannel<Msg>,
    command: String,
    input: Option<Vec<u8>>,
) -> Result<(u32, Vec<u8>), String> {
    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("exec: {e}"))?;
    if let Some(input) = input {
        channel
            .data(&input[..])
            .await
            .map_err(|e| format!("entrada do comando: {e}"))?;
        channel.eof().await.map_err(|e| format!("eof: {e}"))?;
    }

    let mut out = Vec::new();
    let mut status = 0u32;
    while let Some(msg) = channel.wait().await {
        match msg {
            ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                if out.len() + data.len() > EXEC_MAX_OUTPUT {
                    return Err("saída do comando grande demais".into());
                }
                out.extend_from_slice(&data);
            }
            ChannelMsg::ExitStatus { exit_status } => status = exit_status,
            ChannelMsg::Eof | ChannelMsg::Close => break,
            _ => {}
        }
    }
    Ok((status, out))
}

async fn run_exec_stream(
    mut channel: SshChannel<Msg>,
    command: String,
    cancel: Arc<std::sync::atomic::AtomicBool>,
    on_chunk: mpsc::Sender<Vec<u8>>,
    reply: oneshot::Sender<Result<u32, String>>,
) {
    let res = exec_stream_inner(&mut channel, command, cancel, on_chunk).await;
    let _ = reply.send(res);
}

async fn exec_stream_inner(
    channel: &mut SshChannel<Msg>,
    command: String,
    cancel: Arc<std::sync::atomic::AtomicBool>,
    on_chunk: mpsc::Sender<Vec<u8>>,
) -> Result<u32, String> {
    use std::sync::atomic::Ordering;

    if cancel.load(Ordering::Relaxed) {
        return Err("cancelado pelo usuário".into());
    }
    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("exec: {e}"))?;

    let mut status = 0u32;
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            biased;

            _ = tick.tick() => {
                if cancel.load(Ordering::Relaxed) {
                    let _ = channel.close().await;
                    return Err("cancelado pelo usuário".into());
                }
            }

            msg = channel.wait() => match msg {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    let _ = on_chunk.send(data.to_vec()).await;
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => status = exit_status,
                Some(ChannelMsg::Eof | ChannelMsg::Close) | None => break,
                Some(_) => {}
            }
        }
    }
    Ok(status)
}

async fn open_sftp<H: russh::client::Handler>(
    handle: &russh::client::Handle<H>,
) -> Result<Arc<SftpSession>, String> {
    let ch = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("abrir canal: {e}"))?;
    ch.request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("subsistema sftp: {e}"))?;
    let session = SftpSession::new(ch.into_stream())
        .await
        .map_err(|e| format!("handshake sftp: {e}"))?;
    session.set_timeout(crate::ssh::sftp::REQUEST_TIMEOUT_SECS);
    Ok(Arc::new(session))
}

fn flush(out: &mut impl FnMut(Vec<u8>), buf: &mut Vec<u8>) {
    out(std::mem::replace(buf, Vec::with_capacity(FLUSH_BYTES)));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(ext: &str) -> String {
        std::env::temp_dir()
            .join(format!("fs-ssh-unit-{}.{ext}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn cast_sai_no_formato_do_asciinema() {
        let path = temp("cast");
        let mut r = Recorder::none();
        r.set(Some(path.clone()), "cast", 120, 40).unwrap();
        r.write(b"\x1b[32mok\x1b[0m\r\n");
        r.finish();

        let text = std::fs::read_to_string(&path).unwrap();
        let mut lines = text.lines();

        let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(header["version"], 2);
        assert_eq!(header["width"], 120);
        assert_eq!(header["height"], 40);

        // Evento: [tempo, "o", texto] — com as sequências de escape preservadas,
        // que é o que distingue o replay do arquivo de texto.
        let event: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert!(event[0].as_f64().unwrap() >= 0.0);
        assert_eq!(event[1], "o");
        assert_eq!(event[2], "\u{1b}[32mok\u{1b}[0m\r\n");
        assert!(lines.next().is_none(), "o .cast não leva rodapé em prosa");

        let _ = std::fs::remove_file(path);
    }

    /// Um caractere multibyte partido entre dois blocos do canal não pode virar
    /// "" no arquivo: o resto espera o próximo pedaço.
    #[test]
    fn cast_espera_o_utf8_partido_entre_blocos() {
        let path = temp("cast");
        let mut r = Recorder::none();
        r.set(Some(path.clone()), "cast", 80, 24).unwrap();

        let ch = "ç".as_bytes(); // 2 bytes
        r.write(&[b'a', ch[0]]);
        r.write(&[ch[1], b'b']);
        r.finish();

        let text = std::fs::read_to_string(&path).unwrap();
        let chunks: Vec<String> = text
            .lines()
            .skip(1)
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .map(|v| v[2].as_str().unwrap_or_default().to_string())
            .collect();
        assert_eq!(chunks.concat(), "açb");
        assert!(!chunks.concat().contains('\u{fffd}'));

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn texto_continua_sem_sequencias_de_escape() {
        let path = temp("log");
        let mut r = Recorder::none();
        r.set(Some(path.clone()), "text", 80, 24).unwrap();
        r.write(b"\x1b[32mok\x1b[0m\r\n\x1b]0;titulo\x07fim\n");
        r.finish();

        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("ok\nfim"), "saiu: {text:?}");
        assert!(!text.contains('\u{1b}'));

        let _ = std::fs::remove_file(path);
    }
}

/// Mede o que o usuário sente ao digitar enquanto os painéis disparam comandos.
///
/// Fora da suíte normal (`#[ignore]`): precisa de um servidor SSH. As variáveis
/// são as mesmas do `sftp_bench` (`FS_SSH_BENCH_ADDR`, `FS_SSH_BENCH_KEY`).
#[cfg(test)]
mod bench {
    use super::*;
    use std::time::Instant;

    /// Manda `echo` de uma conta e espera o resultado aparecer na saída.
    async fn echo_roundtrip(
        tx: &mpsc::Sender<SessionCmd>,
        out: &mut mpsc::UnboundedReceiver<Vec<u8>>,
        n: u32,
    ) -> Duration {
        // O resultado da conta não aparece no que foi digitado: só a resposta
        // do shell casa, não o eco do PTY.
        let want = format!("{}", 700_000 + n);
        let t = Instant::now();
        tx.send(SessionCmd::Write(format!("echo $((700000+{n}))\n").into_bytes()))
            .await
            .expect("write");
        let mut seen = String::new();
        loop {
            let chunk = tokio::time::timeout(Duration::from_secs(20), out.recv())
                .await
                .expect("eco não voltou em 20 s")
                .expect("sessão caiu");
            seen.push_str(&String::from_utf8_lossy(&chunk));
            if seen.contains(&want) {
                return t.elapsed();
            }
        }
    }

    /// Avisa o laço de que a "tela" terminou de desenhar `n` bytes.
    async fn ack(tx: &mpsc::Sender<SessionCmd>, n: usize) {
        tx.send(SessionCmd::Ack(n as u64)).await.expect("ack");
    }

    /// O caso do `seq 1 20000000`: a saída chega mais rápido do que a tela
    /// desenha, e o usuário aperta Ctrl-C no meio.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "precisa de um servidor SSH (veja o comentário do módulo)"]
    async fn flood_bench() {
        /// Velocidade da tela simulada, em bytes por segundo.
        const SCREEN: f64 = 2.0 * 1024.0 * 1024.0;

        let handle = crate::ssh::test_server::connect().await;
        let channel = handle.channel_open_session().await.expect("canal");
        channel
            .request_pty(true, "xterm-256color", 120, 40, 0, 0, &[])
            .await
            .expect("pty");
        channel.request_shell(true).await.expect("shell");

        let (tx, rx) = mpsc::channel(256);
        let (out_tx, mut out) = mpsc::unbounded_channel::<Vec<u8>>();
        let queued = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let q = queued.clone();
        let task = tokio::spawn(run_session_core(handle, channel, rx, move |b| {
            q.fetch_add(b.len(), std::sync::atomic::Ordering::Relaxed);
            let _ = out_tx.send(b);
        }));

        tx.send(SessionCmd::Write(b"seq 1 400000000\n".to_vec())).await.expect("write");

        let started = Instant::now();
        let mut pressed: Option<Instant> = None;
        let mut drawn = 0usize;
        let mut drawn_at_press = 0usize;
        let mut peak = 0usize;
        let mut tail = String::new();
        let mut panel: Option<tokio::task::JoinHandle<Duration>> = None;
        let stopped = loop {
            let chunk = tokio::time::timeout(Duration::from_secs(90), out.recv())
                .await
                .expect("a saída não parou em 90 s")
                .expect("sessão caiu");
            // A "tela": leva tempo proporcional ao que recebeu.
            tokio::time::sleep(Duration::from_secs_f64(chunk.len() as f64 / SCREEN)).await;
            let waiting = queued.fetch_sub(chunk.len(), std::sync::atomic::Ordering::Relaxed);
            peak = peak.max(waiting);
            drawn += chunk.len();
            ack(&tx, chunk.len()).await;

            if pressed.is_none() && started.elapsed() > Duration::from_secs(4) {
                tx.send(SessionCmd::Write(vec![0x03])).await.expect("ctrl-c");
                tx.send(SessionCmd::Write(b"echo fim-$((700000+1))\n".to_vec()))
                    .await
                    .expect("write");
                pressed = Some(Instant::now());
                drawn_at_press = drawn;
            }
            // Um painel pedindo algo no meio da enxurrada.
            if panel.is_none() && started.elapsed() > Duration::from_secs(2) {
                let (reply, rx) = oneshot::channel();
                tx.send(SessionCmd::Exec { command: "true".into(), reply }).await.expect("exec");
                let t = Instant::now();
                panel = Some(tokio::spawn(async move {
                    rx.await.expect("reply").expect("exec");
                    t.elapsed()
                }));
            }
            tail.push_str(&String::from_utf8_lossy(&chunk));
            if tail.contains("fim-700001") {
                break pressed.expect("ctrl-c").elapsed();
            }
            let keep = tail.len().saturating_sub(64);
            let keep = (keep..=tail.len()).find(|&i| tail.is_char_boundary(i)).unwrap_or(0);
            tail.drain(..keep);
        };
        println!("do Ctrl-C até a tela parar:      {:>7.1} s", stopped.as_secs_f64());
        println!(
            "desenhado depois do Ctrl-C:      {:>7.1} MiB",
            (drawn - drawn_at_press) as f64 / 1048576.0
        );
        println!("fila máxima esperando a tela:    {:>7.1} MiB", peak as f64 / 1048576.0);
        let panel = tokio::time::timeout(Duration::from_secs(20), panel.expect("exec"))
            .await
            .expect("o comando do painel não voltou")
            .expect("task");
        println!("comando de painel na enxurrada:  {:>7.2} s", panel.as_secs_f64());

        tx.send(SessionCmd::Close).await.expect("close");
        let _ = task.await;
    }

    /// Uma tela que nunca confirma nada (janela travada, frontend antigo) não
    /// pode deixar o terminal mudo: depois de `FLOW_STALL` a saída volta.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "precisa de um servidor SSH (veja o comentário do módulo)"]
    async fn flood_without_acks_bench() {
        let handle = crate::ssh::test_server::connect().await;
        let channel = handle.channel_open_session().await.expect("canal");
        channel
            .request_pty(true, "xterm-256color", 120, 40, 0, 0, &[])
            .await
            .expect("pty");
        channel.request_shell(true).await.expect("shell");
        let (tx, rx) = mpsc::channel(256);
        let (out_tx, mut out) = mpsc::unbounded_channel::<Vec<u8>>();
        let task = tokio::spawn(run_session_core(handle, channel, rx, move |b| {
            let _ = out_tx.send(b);
        }));

        // ~3,5 MiB: bem acima de FLOW_HIGH.
        tx.send(SessionCmd::Write(b"seq 1 500000; echo fim-$((700000+2))\n".to_vec()))
            .await
            .expect("write");
        let t = Instant::now();
        let mut tail = String::new();
        loop {
            let chunk = tokio::time::timeout(Duration::from_secs(30), out.recv())
                .await
                .expect("o terminal ficou mudo sem confirmações")
                .expect("sessão caiu");
            tail.push_str(&String::from_utf8_lossy(&chunk));
            if tail.contains("fim-700002") {
                break;
            }
            let keep = tail.len().saturating_sub(64);
            let keep = (keep..=tail.len()).find(|&i| tail.is_char_boundary(i)).unwrap_or(0);
            tail.drain(..keep);
        }
        println!("sem confirmações, saída completa em {:.1} s", t.elapsed().as_secs_f64());
        tx.send(SessionCmd::Close).await.expect("close");
        let _ = task.await;
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "precisa de um servidor SSH (veja o comentário do módulo)"]
    async fn session_bench() {
        let handle = crate::ssh::test_server::connect().await;
        let channel = handle.channel_open_session().await.expect("canal");
        channel
            .request_pty(true, "xterm-256color", 120, 40, 0, 0, &[])
            .await
            .expect("pty");
        channel.request_shell(true).await.expect("shell");

        let (tx, rx) = mpsc::channel(256);
        let (out_tx, mut out) = mpsc::unbounded_channel::<Vec<u8>>();
        let task = tokio::spawn(run_session_core(handle, channel, rx, move |b| {
            let _ = out_tx.send(b);
        }));

        // Deixa o shell subir (motd, prompt) antes de medir.
        echo_roundtrip(&tx, &mut out, 1).await;
        let mut idle = Vec::new();
        for i in 2..7 {
            idle.push(echo_roundtrip(&tx, &mut out, i).await);
        }
        idle.sort();
        println!("eco com a sessão ociosa:        {:>6.0} ms", idle[2].as_secs_f64() * 1e3);

        // Um painel abrindo: 20 comandos de uma vez, e o usuário digita junto.
        const BURST: usize = 20;
        let t = Instant::now();
        let mut replies = Vec::new();
        for _ in 0..BURST {
            let (reply, rx) = oneshot::channel();
            tx.send(SessionCmd::Exec { command: "true".into(), reply })
                .await
                .expect("exec");
            replies.push(rx);
        }
        let typed = echo_roundtrip(&tx, &mut out, 99).await;
        for r in replies {
            let (code, _) = r.await.expect("reply").expect("exec");
            assert_eq!(code, 0);
        }
        println!("eco durante {BURST} comandos:        {:>6.0} ms", typed.as_secs_f64() * 1e3);
        println!("os {BURST} comandos, do 1º ao último: {:>6.0} ms", t.elapsed().as_secs_f64() * 1e3);

        // Janelas de logs: seis acompanhamentos abertos mais o SFTP, e os
        // painéis ainda conseguem rodar comandos sem o servidor recusar nada.
        let (sftp, sftp_rx) = oneshot::channel();
        tx.send(SessionCmd::OpenSftp(sftp)).await.expect("sftp");
        let _sftp = sftp_rx.await.expect("reply").expect("sftp");

        let stream = |tx: mpsc::Sender<SessionCmd>| async move {
            let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let (on_chunk, chunks) = mpsc::channel(8);
            let (reply, rx) = oneshot::channel();
            tx.send(SessionCmd::ExecStream {
                command: "echo pronto; sleep 60".into(),
                cancel: cancel.clone(),
                on_chunk,
                reply,
            })
            .await
            .expect("stream");
            (cancel, chunks, rx)
        };
        let mut streams = Vec::new();
        for _ in 0..MAX_STREAM_CHANNELS {
            let (cancel, mut chunks, rx) = stream(tx.clone()).await;
            let first = tokio::time::timeout(Duration::from_secs(10), chunks.recv())
                .await
                .expect("stream não começou");
            assert!(first.is_some());
            streams.push((cancel, chunks, rx));
        }
        let (_c, _chunks, refused) = stream(tx.clone()).await;
        let refused = refused.await.expect("reply").expect_err("o 7º devia ser recusado");
        println!("7º comando longo: {refused}");

        let t = Instant::now();
        let mut replies = Vec::new();
        for _ in 0..BURST {
            let (reply, rx) = oneshot::channel();
            tx.send(SessionCmd::Exec { command: "true".into(), reply })
                .await
                .expect("exec");
            replies.push(rx);
        }
        for r in replies {
            let (code, _) = r.await.expect("reply").expect("exec com 6 comandos longos abertos");
            assert_eq!(code, 0);
        }
        println!(
            "{BURST} comandos com {MAX_STREAM_CHANNELS} longos abertos: {:>6.0} ms, nenhum recusado",
            t.elapsed().as_secs_f64() * 1e3
        );

        // Fechar um libera a vaga para o próximo.
        let (cancel, _chunks, rx) = streams.pop().expect("stream");
        cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = tokio::time::timeout(Duration::from_secs(10), rx).await.expect("cancelar");
        let (_c, mut chunks, _rx) = stream(tx.clone()).await;
        let first = tokio::time::timeout(Duration::from_secs(10), chunks.recv())
            .await
            .expect("vaga não foi liberada");
        assert!(first.is_some());
        println!("vaga liberada ao fechar um: ok");

        tx.send(SessionCmd::Close).await.expect("close");
        let (_, reason) = task.await.expect("task");
        assert_eq!(reason, "encerrada pelo usuário");
    }
}

