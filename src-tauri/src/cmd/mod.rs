pub mod conn;
pub mod forward;
pub mod fs;
pub mod keys;
pub mod net;
pub mod record;
pub mod sftp;
pub mod ssh;
pub mod sys;

use std::path::PathBuf;
use std::sync::Arc;

use crate::ssh::SessionManager;
use crate::store::Db;

/// Estado compartilhado da aplicação, injetado nos comandos por `tauri::State`.
pub struct AppState {
    pub db: Arc<Db>,
    pub sessions: Arc<SessionManager>,
    /// Transferências SFTP em andamento — é por aqui que pausar/cancelar chega
    /// ao laço de cópia.
    pub transfers: Arc<crate::ssh::sftp::TransferRegistry>,
    /// Diretório de dados do app — banco, gravações e logs vivem aqui.
    pub data_dir: PathBuf,
}

/// Roda trabalho bloqueante (disco, SQLite pesado, processos) fora da thread
/// principal e fora dos workers assíncronos.
///
/// Comando Tauri síncrono executa na thread da interface: uma listagem de
/// pasta grande ou um backup congelava a janela inteira enquanto durava.
pub(crate) async fn blocking<T, F>(work: F) -> crate::error::AppResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> crate::error::AppResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| crate::error::AppError::msg(format!("tarefa interrompida: {e}")))?
}
