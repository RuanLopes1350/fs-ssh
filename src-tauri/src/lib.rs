pub mod cmd;
pub mod error;
pub mod keys;
pub mod local;
pub mod ssh;
pub mod store;

use std::sync::Arc;

use tauri::Manager;

use cmd::AppState;
use ssh::SessionManager;
use store::Db;

/// Teto do arquivo de log. Passou disso, recomeça no boot — logs de um cliente
/// SSH desktop servem para depurar o dia, não para arquivar o ano.
const MAX_LOG_BYTES: u64 = 4 * 1024 * 1024;

/// Manda o `tracing` para `logs/fs-ssh.log` além do stdout, para a aba de logs
/// da UI ter o que mostrar em uma instalação normal (sem terminal à vista).
fn init_logging(data_dir: &std::path::Path) {
    let dir = cmd::record::logs_dir(data_dir);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("fs-ssh.log");
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > MAX_LOG_BYTES {
        let _ = std::fs::write(&path, b"");
    }

    let Ok(file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) else {
        return;
    };
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "fs_ssh_lib=info,russh=warn".into());

    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(false)
        .with_writer(move || file.try_clone().expect("clonar arquivo de log"))
        .try_init();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            // Sobras de crash de execuções anteriores podem conter segredos
            // (askpass, arquivos do "editar localmente").
            cmd::sftp::sweep_stale_temp_files();

            let dir = app.path().app_data_dir()?;
            init_logging(&dir);
            tracing::info!("fs-ssh iniciado (dados em {})", dir.display());

            let db = Arc::new(Db::open(&dir)?);
            app.manage(AppState {
                db,
                sessions: Arc::new(SessionManager::default()),
                transfers: Arc::new(Default::default()),
                data_dir: dir,
            });
            Ok(())
        })
        // As janelas de logs dependem das sessões da janela principal: fechar
        // a principal encerra o app em vez de deixar janelas órfãs abertas.
        .on_window_event(|window, event| {
            if !matches!(event, tauri::WindowEvent::Destroyed) {
                return;
            }
            if window.label() == "main" {
                window.app_handle().exit(0);
            } else if let Some(state) = window.try_state::<AppState>() {
                // Janela de logs fechada: encerra o `logs -f` dela no servidor.
                state.transfers.cancel_prefix(&format!("{}:", window.label()));
            }
        })
        .invoke_handler(tauri::generate_handler![
            // conexões, pastas, temas, snippets
            cmd::conn::conn_list,
            cmd::conn::conn_get,
            cmd::conn::conn_save,
            cmd::conn::conn_delete,
            cmd::conn::db_backup,
            cmd::conn::folder_list,
            cmd::conn::folder_save,
            cmd::conn::folder_delete,
            cmd::conn::theme_list,
            cmd::conn::theme_save,
            cmd::conn::theme_delete,
            cmd::conn::snippet_list,
            cmd::conn::snippet_save,
            cmd::conn::snippet_delete,
            cmd::conn::known_hosts_list,
            cmd::conn::known_hosts_forget,
            cmd::conn::host_key_trust,
            cmd::conn::sshconfig_read,
            cmd::conn::sshconfig_import,
            // sessões ssh
            cmd::ssh::ssh_connect,
            cmd::ssh::ssh_write,
            cmd::ssh::ssh_ack,
            cmd::ssh::ssh_resize,
            cmd::ssh::ssh_disconnect,
            cmd::ssh::ssh_sessions,
            cmd::ssh::ssh_broadcast,
            cmd::ssh::ssh_ping,
            cmd::ssh::ssh_set_read_only,
            cmd::ssh::local_open,
            cmd::ssh::wsl_list,
            cmd::ssh::wsl_info,
            cmd::ssh::ssh_exec,
            cmd::ssh::container_runtimes,
            cmd::ssh::docker_ps,
            cmd::ssh::docker_images,
            cmd::ssh::docker_action,
            cmd::ssh::container_logs,
            cmd::ssh::container_logs_stop,
            cmd::ssh::docker_image_rm,
            cmd::ssh::kube_pods,
            cmd::ssh::kube_pod_delete,
            cmd::ssh::kube_images,
            cmd::ssh::kube_image_rm,
            // rede e observabilidade do host
            cmd::net::net_info,
            cmd::sys::sys_overview,
            cmd::sys::sys_services,
            cmd::sys::sys_service_action,
            cmd::sys::sys_processes,
            cmd::sys::sys_kill,
            cmd::sys::sys_ports,
            cmd::sys::sys_updates,
            cmd::sys::sys_tail,
            // port forwarding
            cmd::forward::forward_list,
            cmd::forward::forward_save,
            cmd::forward::forward_delete,
            cmd::forward::forward_start,
            cmd::forward::forward_stop,
            cmd::forward::forward_active,
            cmd::forward::forward_autostart,
            // gravação de sessão e logs
            cmd::record::recording_start,
            cmd::record::recording_stop,
            cmd::record::recording_active,
            cmd::record::recording_list,
            cmd::record::recording_read,
            cmd::record::recording_delete,
            cmd::record::recordings_dir_path,
            cmd::record::export_text,
            cmd::record::log_list,
            cmd::record::log_clear,
            cmd::record::logs_read,
            cmd::record::logs_path,
            cmd::record::logs_clear,
            // sftp
            cmd::sftp::sftp_list,
            cmd::sftp::sftp_home,
            cmd::sftp::sftp_download,
            cmd::sftp::sftp_upload,
            cmd::sftp::sftp_mkdir,
            cmd::sftp::sftp_rename,
            cmd::sftp::sftp_remove,
            cmd::sftp::sftp_chmod,
            cmd::sftp::sftp_edit_local,
            cmd::sftp::sftp_cancel,
            cmd::sftp::sftp_mkdir_p,
            cmd::sftp::sftp_tree,
            cmd::sftp::local_tree,
            cmd::sftp::local_mkdir_p,
            cmd::sftp::sftp_find,
            cmd::sftp::sftp_checksum,
            cmd::sftp::sftp_archive,
            cmd::sftp::sftp_diff,
            cmd::sftp::transfer_list,
            cmd::sftp::transfer_clear,
            cmd::sftp::bookmark_list,
            cmd::sftp::bookmark_save,
            cmd::sftp::bookmark_delete,
            cmd::sftp::local_list,
            cmd::sftp::local_home,
            cmd::sftp::local_parent,
            cmd::sftp::local_read_text,
            // explorador unificado (host e containers docker)
            cmd::fs::fs_docker_containers,
            cmd::fs::fs_home,
            cmd::fs::fs_list,
            cmd::fs::fs_read_preview,
            cmd::fs::fs_mkdir,
            cmd::fs::fs_rename,
            cmd::fs::fs_remove,
            cmd::fs::fs_chmod,
            cmd::fs::fs_download,
            cmd::fs::fs_download_zip,
            cmd::fs::fs_upload,
            cmd::fs::fs_edit_local,
            // chaves
            cmd::keys::keys_list,
            cmd::keys::keys_import_file,
            cmd::keys::keys_generate,
            cmd::keys::keys_add_to_agent,
            cmd::keys::keys_install_on_host,
            cmd::keys::keys_remote_list,
        ])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar a aplicação");
}
