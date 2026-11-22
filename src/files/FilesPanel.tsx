import { ArrowLeftRight, FolderOpen } from "lucide-react";

import { SftpPanel } from "../sftp/SftpPanel";
import { activePaneOf, useAppStore } from "../store/useAppStore";
import { ExplorerView } from "./ExplorerView";

/**
 * Painel unificado de Arquivos (`⌘E`), separando em abas internas:
 * - **Explorador**: navegação padrão no host (SSH ou local) e dentro de containers Docker,
 *   com pré-visualização inline de arquivos de texto.
 * - **SFTP**: painel dual-pane clássico para transferências, fila e comparação de pastas.
 */
export function FilesPanel({
  sessionId,
  connectionId,
  local = false,
}: {
  sessionId: string;
  connectionId: string;
  local?: boolean;
}) {
  const activePane = useAppStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return activePaneOf(tab);
  });
  const setFilesMode = useAppStore((s) => s.setFilesMode);
  const setExplorerTarget = useAppStore((s) => s.setExplorerTarget);

  const rawMode = activePane?.filesMode ?? "explorer";
  const mode = local ? "explorer" : rawMode;
  const target = activePane?.explorerTarget ?? { kind: "host" as const };

  return (
    <div className="files-panel">
      <div className="files__head">
        <div className="files__tabs" role="tablist" aria-label="Modo de arquivos">
          <button
            role="tab"
            aria-selected={mode === "explorer"}
            className="files__tab"
            data-active={mode === "explorer"}
            onClick={() => setFilesMode("explorer")}
          >
            <FolderOpen size={13} />
            Explorador
          </button>
          <button
            role="tab"
            aria-selected={mode === "sftp"}
            className="files__tab"
            data-active={mode === "sftp"}
            disabled={local}
            title={
              local
                ? "SFTP exige uma sessão SSH"
                : "Transferência dual-pane (Local ↔ Remoto) via SFTP"
            }
            onClick={() => !local && setFilesMode("sftp")}
          >
            <ArrowLeftRight size={13} />
            SFTP
          </button>
        </div>
        <span className="files__env">{local ? "Local" : "SSH"}</span>
      </div>

      {mode === "explorer" ? (
        <ExplorerView
          sessionId={sessionId}
          connectionId={connectionId}
          local={local}
          target={target}
          onTargetChange={setExplorerTarget}
        />
      ) : (
        <SftpPanel sessionId={sessionId} connectionId={connectionId} embedded />
      )}
    </div>
  );
}
