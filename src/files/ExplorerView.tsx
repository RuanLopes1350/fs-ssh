import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  Edit3,
  Eye,
  EyeOff,
  File as FileIcon,
  FileArchive,
  FileCode2,
  FileText,
  Folder,
  FolderPlus,
  Home,
  Link2,
  Lock,
  Maximize2,
  Minimize2,
  Pencil,
  RefreshCw,
  Search,
  SquareTerminal,
  Star,
  Trash2,
  Upload,
  WrapText,
  X,
} from "lucide-react";

import { ConfirmDialog, InputDialog, Modal, Spinner } from "../components/Dialogs";
import { ContextMenu, type MenuItem, type MenuPosition } from "../components/ContextMenu";
import { api, asAppError } from "../lib/ipc";
import type {
  EditSaved,
  ExplorerDockerContainer,
  ExplorerTarget,
  FilePreviewResult,
  RemoteEntry,
  SftpBookmark,
  ZipCpuLimit,
} from "../lib/types";
import { ChmodDialog } from "../sftp/SftpPanel";
import { useShallow } from "zustand/react/shallow";

import { useAppStore } from "../store/useAppStore";
import { useTransferQueue } from "../sftp/queue";
import { useZipQueue, type ZipJob } from "./zipQueue";
import {
  fileLanguageLabel,
  formatBytes,
  formatOctal,
  formatShortDate,
  isPreviewableTextFile,
  isWindowsPath,
  joinPath,
  parentPath,
  splitBreadcrumbs,
} from "./preview";

type SortKey = "name" | "permissions" | "mtime" | "size";
type SortDir = "asc" | "desc";

const encoder = new TextEncoder();

function targetKeyOf(target: ExplorerTarget): string {
  return target.kind === "docker" ? `docker:${target.id}` : "host";
}

/**
 * Chave da memória de pasta. Container entra pelo nome, não pelo id: o id muda
 * a cada recriação e a pasta lembrada se perderia no primeiro deploy.
 */
function pathMemoryKey(connectionId: string, target: ExplorerTarget): string {
  return target.kind === "docker" ? `${connectionId}|docker:${target.name}` : `${connectionId}|host`;
}

function safeName(name: string): string {
  return name.replaceAll("/", "_").replaceAll("\\", "_");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isArchiveName(name: string): boolean {
  return /\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar|zip|gz)$/i.test(name);
}

function isCodeOrConfigName(name: string): boolean {
  return (
    /\.(ya?ml|toml|jsonc?|conf|cfg|ini|env|sh|bash|zsh|py|jsx?|tsx?|rs|go|sql|xml|html?|css|scss|hcl|tf|service)$/i.test(
      name,
    ) || /^(dockerfile|makefile|caddyfile|procfile|\.env(\..+)?)$/i.test(name)
  );
}

function EntryIcon({ entry }: { entry: RemoteEntry }) {
  if (entry.kind === "dir") return <Folder size={14} color="var(--accent)" />;
  if (entry.kind === "symlink") return <Link2 size={14} color="var(--text-faint)" />;
  if (isArchiveName(entry.name)) return <FileArchive size={14} color="var(--warn)" />;
  if (isCodeOrConfigName(entry.name)) return <FileCode2 size={14} color="var(--accent)" />;
  if (isPreviewableTextFile(entry.name)) return <FileText size={14} color="var(--text-dim)" />;
  return <FileIcon size={14} color="var(--text-faint)" />;
}

/**
 * Explorador padrão unificado para Host (SSH, local, WSL) e containers Docker.
 */
export function ExplorerView({
  sessionId,
  connectionId,
  local = false,
  target,
  onTargetChange,
}: {
  sessionId: string;
  connectionId: string;
  local?: boolean;
  target: ExplorerTarget;
  onTargetChange: (next: ExplorerTarget) => void;
}) {
  const [dockerContainers, setDockerContainers] = useState<ExplorerDockerContainer[]>([]);
  const [bookmarks, setBookmarks] = useState<SftpBookmark[]>([]);

  const [nav, setNav] = useState<{ history: string[]; idx: number }>({
    history: ["/"],
    idx: 0,
  });
  const currentPath = nav.history[nav.idx] ?? "/";
  const [homePath, setHomePath] = useState<string>("/");

  const [rawEntries, setRawEntries] = useState<RemoteEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("/");
  const [quickOpen, setQuickOpen] = useState(false);

  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(true);
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [previewEntry, setPreviewEntry] = useState<RemoteEntry | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<FilePreviewResult | null>(null);
  const [wrapLines, setWrapLines] = useState(false);
  const [copiedPreview, setCopiedPreview] = useState(false);

  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [renaming, setRenaming] = useState<RemoteEntry | null>(null);
  const [removing, setRemoving] = useState<RemoteEntry | null>(null);
  /** Exclusão barrada por permissão, esperando a decisão de usar `sudo`. */
  const [elevating, setElevating] = useState<
    | { entry: RemoteEntry; step: "offer"; detail: string }
    | { entry: RemoteEntry; step: "password"; wrong: boolean }
    | null
  >(null);
  const [chmoding, setChmoding] = useState<RemoteEntry | null>(null);
  const [zipTargetDir, setZipTargetDir] = useState<{ path: string; name: string } | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ pos: MenuPosition; entry: RemoteEntry } | null>(null);

  const noticeTimer = useRef<number | null>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const dirReqRef = useRef(0);
  const previewReqRef = useRef(0);

  // Só números saem das filas para este componente: assinar a fila inteira
  // redesenhava o explorador todo (lista de arquivos inclusa) a cada tique de
  // progresso. Quem desenha o progresso é o `ExplorerTransfers`, lá embaixo.
  const runningZipCount = useZipQueue(
    (s) => s.jobs.filter((j) => j.sessionId === sessionId && j.status === "running").length,
  );
  const settledCount = useTransferQueue(
    (s) => s.items.filter((t) => t.sessionId === sessionId && t.status === "done").length,
  );

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimer.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    };
  }, []);

  const loadDockerContainers = useCallback(async () => {
    try {
      setDockerContainers(await api.fsDockerContainers(sessionId));
    } catch {
      setDockerContainers([]);
    }
  }, [sessionId]);

  const loadBookmarks = useCallback(async () => {
    if (local) {
      setBookmarks([]);
      return;
    }
    try {
      const all = await api.bookmarkList(connectionId);
      setBookmarks(all.filter((b) => b.side === "remote"));
    } catch {
      setBookmarks([]);
    }
  }, [connectionId, local]);

  useEffect(() => {
    void loadDockerContainers();
  }, [loadDockerContainers]);

  useEffect(() => {
    void loadBookmarks();
  }, [loadBookmarks]);

  // Feedback do save-back do "editar localmente".
  useEffect(() => {
    const un = listen<EditSaved>("edit-saved", (e) => {
      if (e.payload.sessionId !== sessionId) return;
      const name = e.payload.remote.split(/[/\\]/).pop() ?? e.payload.remote;
      if (e.payload.ok) {
        flashNotice(`Alterações salvas em ${name}`);
      } else {
        setError(e.payload.error ?? `falha ao salvar ${name}`);
      }
    });
    return () => {
      void un.then((f) => f());
    };
  }, [sessionId, flashNotice]);

  const fetchDir = useCallback(
    async (
      reqTarget: ExplorerTarget,
      dirPath: string,
      mode: "push" | "replace" | "jump",
      jumpIdx?: number,
    ) => {
      const reqId = ++dirReqRef.current;
      setLoading(true);
      setError(null);
      setEditingPath(false);
      setQuickOpen(false);
      try {
        const res = await api.fsList(sessionId, reqTarget, dirPath);
        if (dirReqRef.current !== reqId) return true;
        // Guarda onde o usuário está, por host e alvo: reabrir o explorador
        // volta para a mesma pasta em vez de recomeçar do diretório inicial.
        useAppStore.getState().setExplorerPath(pathMemoryKey(connectionId, reqTarget), res.path);
        setRawEntries(res.entries);
        setSelectedPath(null);
        setNav((prev) => {
          if (mode === "replace") {
            return { history: [res.path], idx: 0 };
          }
          if (mode === "jump" && jumpIdx !== undefined) {
            const next = [...prev.history];
            next[jumpIdx] = res.path;
            return { history: next, idx: jumpIdx };
          }
          const cur = prev.history[prev.idx];
          if (cur === res.path) return prev;
          return {
            history: [...prev.history.slice(0, prev.idx + 1), res.path],
            idx: prev.idx + 1,
          };
        });
        return true;
      } catch (e) {
        if (dirReqRef.current !== reqId) return false;
        setError(asAppError(e).message);
        return false;
      } finally {
        if (dirReqRef.current === reqId) setLoading(false);
      }
    },
    [sessionId, connectionId],
  );

  // Inicializa o diretório inicial ao trocar de sessão ou de origem (Host ↔ Container).
  const targetKey = targetKeyOf(target);
  useEffect(() => {
    let cancelled = false;
    setRawEntries([]);
    setSelectedPath(null);
    setFilter("");
    setEditingPath(false);
    setQuickOpen(false);
    setPreviewEntry(null);
    setPreviewOpen(false);
    setPreviewExpanded(false);
    setPreviewData(null);
    setPreviewError(null);
    setError(null);
    setLoading(true);

    void (async () => {
      let initial = "/";
      try {
        initial = await api.fsHome(sessionId, target);
      } catch {
        initial = "/";
      }
      if (cancelled) return;
      setHomePath(initial);
      // A última pasta visitada neste host tem preferência; se ela sumiu ou
      // perdeu permissão, cai no diretório inicial sem deixar o erro na tela.
      const saved = useAppStore.getState().explorerPaths[pathMemoryKey(connectionId, target)];
      if (saved && saved !== initial) {
        if (await fetchDir(target, saved, "replace")) return;
        if (cancelled) return;
      }
      await fetchDir(target, initial, "replace");
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, targetKey, fetchDir]);

  // Recarrega pasta atual quando uma transferência SFTP iniciada aqui termina.
  useEffect(() => {
    if (settledCount === 0) return;
    if (target.kind === "host" && !local) {
      void fetchDir(target, currentPath, "jump", nav.idx);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settledCount]);

  /**
   * Exclui uma entrada. Sem permissão no host, oferece repetir com `sudo`:
   * primeiro sem senha e, se o servidor exigir, pedindo a senha.
   */
  const removeEntry = async (entry: RemoteEntry, elevate?: { password?: string }) => {
    let failure: string | null = null;
    try {
      await api.fsRemove(sessionId, target, entry.path, entry.kind === "dir", elevate);
      if (previewEntry?.path === entry.path) {
        setPreviewEntry(null);
        setPreviewOpen(false);
        setPreviewData(null);
      }
      flashNotice(`${entry.name} excluído`);
    } catch (e) {
      const message = asAppError(e).message;
      const canElevate = target.kind === "host" && !local;
      if (!elevate && canElevate && /permission denied|operation not permitted/i.test(message)) {
        setElevating({ entry, step: "offer", detail: message.split("\n").slice(0, 3).join("\n") });
      } else if (elevate && /incorrect password|try again|no password was provided/i.test(message)) {
        setElevating({ entry, step: "password", wrong: true });
      } else if (elevate && !elevate.password && /password is required|terminal is required/i.test(message)) {
        setElevating({ entry, step: "password", wrong: false });
      } else if (elevate && /not in the sudoers|not allowed to (run|execute)/i.test(message)) {
        failure = "Este usuário não tem permissão para usar sudo neste servidor.";
      } else {
        failure = message;
      }
    }
    // Uma exclusão recursiva pode falhar no meio: a listagem mostra o que sobrou.
    // Recarregar limpa o erro da tela, então a falha entra depois.
    await fetchDir(target, currentPath, "jump", nav.idx);
    if (failure) setError(failure);
  };

  useEffect(() => {
    if (editingPath) {
      setPathDraft(currentPath);
      window.setTimeout(() => {
        pathInputRef.current?.focus();
        pathInputRef.current?.select();
      }, 0);
    }
  }, [editingPath, currentPath]);

  const navigate = (nextPath: string) => {
    const trimmed = nextPath.trim();
    if (!trimmed) return;
    void fetchDir(target, trimmed, "push");
  };

  const goBack = () => {
    if (nav.idx <= 0) return;
    const prevIdx = nav.idx - 1;
    void fetchDir(target, nav.history[prevIdx], "jump", prevIdx);
  };

  const goForward = () => {
    if (nav.idx >= nav.history.length - 1) return;
    const nextIdx = nav.idx + 1;
    void fetchDir(target, nav.history[nextIdx], "jump", nextIdx);
  };

  const goUp = () => {
    const up = parentPath(currentPath);
    if (up !== currentPath) navigate(up);
  };

  const goHome = () => navigate(homePath);

  const refreshAll = () => {
    void loadDockerContainers();
    void fetchDir(target, currentPath, "jump", nav.idx);
    if (previewOpen && previewEntry) {
      void loadPreview(previewEntry);
    }
  };

  const loadPreview = useCallback(
    async (entry: RemoteEntry) => {
      const reqId = ++previewReqRef.current;
      setSelectedPath(entry.path);
      setPreviewEntry(entry);
      setPreviewOpen(true);
      setPreviewLoading(true);
      setPreviewError(null);
      setPreviewData(null);
      try {
        const res = await api.fsReadPreview(sessionId, target, entry.path);
        if (previewReqRef.current !== reqId) return;
        setPreviewData(res);
      } catch (e) {
        if (previewReqRef.current !== reqId) return;
        setPreviewError(asAppError(e).message);
      } finally {
        if (previewReqRef.current === reqId) setPreviewLoading(false);
      }
    },
    [sessionId, target],
  );

  const entries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const filtered = rawEntries.filter((e) => {
      if (!showHidden && e.name.startsWith(".")) return false;
      if (q && !e.name.toLowerCase().includes(q)) return false;
      return true;
    });

    const dirRank = (e: RemoteEntry) => (e.kind === "dir" ? 0 : 1);
    const factor = sortDir === "asc" ? 1 : -1;

    return [...filtered].sort((a, b) => {
      const dr = dirRank(a) - dirRank(b);
      if (dr !== 0) return dr;
      let cmp = 0;
      if (sortKey === "name") cmp = a.name.localeCompare(b.name, "pt-BR");
      else if (sortKey === "size") cmp = a.size - b.size;
      else if (sortKey === "mtime") cmp = (a.mtime ?? 0) - (b.mtime ?? 0);
      else if (sortKey === "permissions") cmp = (a.permissions ?? 0) - (b.permissions ?? 0);
      if (cmp === 0) cmp = a.name.localeCompare(b.name, "pt-BR");
      return cmp * factor;
    });
  }, [rawEntries, showHidden, filter, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const handleRowClick = (entry: RemoteEntry) => {
    setSelectedPath(entry.path);
    if (previewOpen && entry.kind !== "dir") {
      void loadPreview(entry);
    }
  };

  const handleRowDoubleClick = (entry: RemoteEntry) => {
    if (entry.kind === "dir") {
      navigate(entry.path);
    } else {
      void loadPreview(entry);
    }
  };

  const copyText = async (value: string, label: string) => {
    try {
      await writeText(value);
      flashNotice(label);
    } catch {
      flashNotice("Não foi possível copiar para a área de transferência.");
    }
  };

  const openInTerminal = (dirPath: string) => {
    const cmd =
      target.kind === "docker"
        ? `docker exec -it -w ${shellQuote(dirPath)} ${target.name} sh -c 'command -v bash >/dev/null && exec bash || exec sh'`
        : `cd ${shellQuote(dirPath)}`;
    void api
      .sshWrite(sessionId, Array.from(encoder.encode(`${cmd}\n`)))
      .then(() => flashNotice(`Terminal posicionado em ${dirPath}`))
      .catch((e) => setError(asAppError(e).message));
  };

  const downloadFile = async (entry: RemoteEntry) => {
    try {
      const dest = await saveDialog({ defaultPath: entry.name });
      if (!dest) return;
      if (target.kind === "host" && !local) {
        useTransferQueue.getState().enqueue({
          sessionId,
          direction: "down",
          remote: entry.path,
          local: dest,
          label: entry.name,
        });
        flashNotice(`Baixando ${entry.name}…`);
      } else {
        flashNotice(`Copiando ${entry.name}…`);
        await api.fsDownload(sessionId, target, entry.path, dest);
        flashNotice(`Salvo em ${dest}`);
      }
    } catch (e) {
      setError(asAppError(e).message);
    }
  };

  const downloadFolderZip = async (folder: { path: string; name: string }, cpuLimit: ZipCpuLimit) => {
    try {
      const dest = await saveDialog({
        defaultPath: `${safeName(folder.name)}.zip`,
        filters: [{ name: "Arquivo ZIP", extensions: ["zip"] }],
      });
      if (!dest) return;

      useZipQueue.getState().start({
        sessionId,
        target,
        remotePath: folder.path,
        folderName: folder.name,
        localPath: dest,
        cpuLimit,
        onSettled: (job) => {
          if (job.status === "done") {
            flashNotice(`Salvo: ${job.folderName}.zip`);
          } else if (job.status === "cancelled") {
            flashNotice(`Download de ${job.folderName}.zip cancelado`);
          } else if (job.error) {
            setError(job.error);
          }
        },
      });
    } catch (e) {
      setError(asAppError(e).message);
    }
  };

  const uploadFiles = async () => {
    try {
      const chosen = await openDialog({ multiple: true });
      if (!chosen) return;
      const paths = Array.isArray(chosen) ? chosen : [chosen];
      for (const localPath of paths) {
        const name = safeName(localPath.split(/[/\\]/).pop() || "arquivo");
        if (target.kind === "host" && !local) {
          useTransferQueue.getState().enqueue({
            sessionId,
            direction: "up",
            local: localPath,
            remote: joinPath(currentPath, name),
            label: name,
          });
        } else {
          flashNotice(`Enviando ${name}…`);
          await api.fsUpload(sessionId, target, localPath, currentPath, name);
        }
      }
      if (target.kind !== "host" || local) {
        await fetchDir(target, currentPath, "jump", nav.idx);
        flashNotice(`${paths.length} ${paths.length === 1 ? "arquivo enviado" : "arquivos enviados"}`);
      } else {
        flashNotice(`Enviando ${paths.length} ${paths.length === 1 ? "arquivo" : "arquivos"}…`);
      }
    } catch (e) {
      setError(asAppError(e).message);
    }
  };

  const editLocally = async (entry: RemoteEntry) => {
    try {
      const localTmp = await api.fsEditLocal(sessionId, target, entry.path);
      await openPath(localTmp);
      flashNotice(`Aberto no editor local: ${entry.name}`);
    } catch (e) {
      setError(asAppError(e).message);
    }
  };

  const toggleBookmark = async () => {
    if (target.kind !== "host" || local) return;
    const existing = bookmarks.find((b) => b.path === currentPath);
    try {
      if (existing) {
        await api.bookmarkDelete(existing.id);
        flashNotice("Removido dos favoritos");
      } else {
        await api.bookmarkSave({
          connectionId,
          side: "remote",
          path: currentPath,
          label: currentPath.split(/[/\\]/).pop() || currentPath,
        });
        flashNotice("Pasta favoritada");
      }
      await loadBookmarks();
    } catch {
      // Silencioso caso falhe o banco.
    }
  };

  const sourceOptions = useMemo(() => {
    const list = [...dockerContainers];
    if (target.kind === "docker" && !list.some((c) => c.id === target.id)) {
      list.unshift({ id: target.id, name: target.name, image: "container" });
    }
    return list;
  }, [dockerContainers, target]);

  const quickPaths = useMemo(() => {
    const list: { label: string; path: string }[] = [];
    const seen = new Set<string>();
    const push = (label: string, path: string) => {
      if (!path || seen.has(path)) return;
      seen.add(path);
      list.push({ label, path });
    };

    push(`Inicial (${homePath})`, homePath);
    if (!isWindowsPath(homePath)) {
      push("Raiz (/)", "/");
      if (target.kind === "docker") {
        push("App (/app)", "/app");
        push("Configs (/etc)", "/etc");
        push("Logs (/var/log)", "/var/log");
      } else {
        push("Configs (/etc)", "/etc");
        push("Logs (/var/log)", "/var/log");
        push("Opt (/opt)", "/opt");
      }
    }
    return list;
  }, [homePath, target.kind]);

  const breadcrumbs = useMemo(() => splitBreadcrumbs(currentPath), [currentPath]);

  const selectedEntry = useMemo(
    () => entries.find((e) => e.path === selectedPath) ?? null,
    [entries, selectedPath],
  );

  const previewLines = useMemo(
    () => (previewData && !previewData.isBinary ? previewData.content.split("\n") : []),
    [previewData],
  );

  const isBookmarked =
    target.kind === "host" && !local && bookmarks.some((b) => b.path === currentPath);

  const contextItems = (entry: RemoteEntry): MenuItem[] => {
    const items: MenuItem[] = [];
    if (entry.kind === "dir") {
      items.push({
        label: "Abrir pasta",
        icon: <Folder size={13} />,
        onSelect: () => navigate(entry.path),
      });
      items.push({
        label: "Baixar como .zip…",
        icon: <FileArchive size={13} />,
        disabled: runningZipCount >= 2,
        onSelect: () => setZipTargetDir({ path: entry.path, name: entry.name }),
      });
      items.push({
        label: "Abrir pasta no terminal",
        icon: <SquareTerminal size={13} />,
        onSelect: () => openInTerminal(entry.path),
      });
    } else {
      items.push({
        label: "Visualizar conteúdo",
        icon: <Eye size={13} />,
        onSelect: () => void loadPreview(entry),
      });
      items.push({
        label: "Abrir no editor local",
        icon: <Pencil size={13} />,
        onSelect: () => void editLocally(entry),
      });
      items.push({
        label: "Baixar arquivo…",
        icon: <Download size={13} />,
        onSelect: () => void downloadFile(entry),
      });
    }

    items.push({
      label: "Copiar caminho",
      icon: <Copy size={13} />,
      separatorBefore: true,
      onSelect: () => void copyText(entry.path, `Caminho copiado: ${entry.path}`),
    });

    items.push({
      label: "Renomear",
      icon: <Edit3 size={13} />,
      separatorBefore: true,
      onSelect: () => setRenaming(entry),
    });
    if (!(local && isWindowsPath(entry.path))) {
      items.push({
        label: "Permissões (chmod)",
        icon: <Lock size={13} />,
        onSelect: () => setChmoding(entry),
      });
    }
    items.push({
      label: "Excluir",
      icon: <Trash2 size={13} />,
      danger: true,
      onSelect: () => setRemoving(entry),
    });

    return items;
  };

  const dirCount = entries.filter((e) => e.kind === "dir").length;
  const fileCount = entries.length - dirCount;
  const showPreviewPane = previewOpen && previewEntry !== null;
  const atRoot = currentPath === "/" || /^[A-Za-z]:\\?$/.test(currentPath);

  return (
    <div className="explorer">
      {/* Barra de origem (Host vs Docker) + ações rápidas */}
      <div className="explorer__toolbar">
        <select
          className="explorer__source-select"
          aria-label="Origem do explorador"
          value={target.kind === "host" ? "host" : `docker:${target.id}`}
          onChange={(e) => {
            const val = e.target.value;
            if (val === "host") {
              onTargetChange({ kind: "host" });
            } else if (val.startsWith("docker:")) {
              const id = val.slice("docker:".length);
              const found = sourceOptions.find((c) => c.id === id);
              onTargetChange({
                kind: "docker",
                id,
                name: found?.name ?? id,
              });
            }
          }}
        >
          <option value="host">Host ({local ? "máquina local" : "servidor SSH"})</option>
          {sourceOptions.length > 0 && (
            <optgroup label="Containers Docker">
              {sourceOptions.map((c) => (
                <option key={c.id} value={`docker:${c.id}`}>
                  {c.name} ({c.image})
                </option>
              ))}
            </optgroup>
          )}
        </select>

        {target.kind === "docker" && <span className="explorer__badge">DOCKER</span>}
        {loading && <Spinner />}

        <div className="spacer" />

        <button
          className="icon-btn"
          title="Abrir pasta atual no terminal"
          onClick={() => openInTerminal(currentPath)}
        >
          <SquareTerminal size={14} />
        </button>
        <button
          className="icon-btn"
          disabled={atRoot || runningZipCount >= 2}
          title={
            atRoot
              ? "Não é possível compactar a raiz inteira"
              : "Baixar pasta atual como .zip…"
          }
          onClick={() => {
            const name =
              currentPath.replace(/[\\/]+$/, "").split(/[/\\]/).pop() || "pasta";
            setZipTargetDir({ path: currentPath, name });
          }}
        >
          <FileArchive size={14} />
        </button>
        <button
          className="icon-btn"
          title="Nova pasta"
          onClick={() => setMkdirOpen(true)}
        >
          <FolderPlus size={14} />
        </button>
        <button
          className="icon-btn"
          title="Enviar arquivo para esta pasta"
          onClick={() => void uploadFiles()}
        >
          <Upload size={14} />
        </button>
        <button
          className="icon-btn"
          data-active={showHidden}
          title={showHidden ? "Ocultar arquivos iniciados por ." : "Mostrar arquivos ocultos"}
          onClick={() => setShowHidden((v) => !v)}
        >
          {showHidden ? <Eye size={14} /> : <EyeOff size={14} />}
        </button>
        <button
          className="icon-btn"
          data-active={previewOpen}
          title={previewOpen ? "Fechar pré-visualização" : "Alternar painel de pré-visualização"}
          onClick={() => {
            if (previewOpen) {
              setPreviewOpen(false);
            } else if (selectedEntry && selectedEntry.kind !== "dir") {
              void loadPreview(selectedEntry);
            } else if (previewEntry) {
              setPreviewOpen(true);
            } else {
              const firstText = entries.find(
                (e) => e.kind !== "dir" && isPreviewableTextFile(e.name),
              );
              if (firstText) void loadPreview(firstText);
              else flashNotice("Selecione um arquivo para pré-visualizar.");
            }
          }}
        >
          <FileCode2 size={14} />
        </button>
        <button
          className="icon-btn"
          title="Recarregar diretório e lista de containers"
          onClick={refreshAll}
        >
          <RefreshCw size={14} />
        </button>
      </div>

      {/* Navegação + Breadcrumbs clicáveis / editáveis + Atalhos/Favoritos */}
      <div className="explorer__nav">
        <button
          className="icon-btn"
          title="Voltar"
          disabled={nav.idx <= 0}
          onClick={goBack}
        >
          <ArrowLeft size={14} />
        </button>
        <button
          className="icon-btn"
          title="Avançar"
          disabled={nav.idx >= nav.history.length - 1}
          onClick={goForward}
        >
          <ArrowRight size={14} />
        </button>
        <button
          className="icon-btn"
          title="Subir um nível"
          disabled={atRoot}
          onClick={goUp}
        >
          <ChevronUp size={14} />
        </button>
        <button className="icon-btn" title="Ir para pasta inicial" onClick={goHome}>
          <Home size={14} />
        </button>

        {editingPath ? (
          <input
            ref={pathInputRef}
            className="explorer__path-input"
            aria-label="Caminho do diretório"
            value={pathDraft}
            onChange={(e) => setPathDraft(e.target.value)}
            onBlur={() => setEditingPath(false)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                navigate(pathDraft);
              } else if (e.key === "Escape") {
                setEditingPath(false);
              }
            }}
          />
        ) : (
          <div
            className="explorer__crumbs"
            title="Clique em um segmento para navegar ou na área livre para editar o caminho"
            onClick={(e) => {
              if (e.target === e.currentTarget) setEditingPath(true);
            }}
          >
            {breadcrumbs.map((seg, i) => (
              <span key={seg.path} className="explorer__crumb-wrap">
                {i > 0 && <ChevronRight size={11} className="explorer__crumb-sep" />}
                <button
                  className="explorer__crumb"
                  data-current={i === breadcrumbs.length - 1}
                  onClick={() => navigate(seg.path)}
                >
                  {seg.label}
                </button>
              </span>
            ))}
            <button
              className="explorer__edit-path"
              title="Digitar caminho"
              aria-label="Digitar caminho"
              onClick={() => setEditingPath(true)}
            >
              <Pencil size={11} />
            </button>
          </div>
        )}

        <span style={{ position: "relative", display: "inline-flex" }}>
          <button
            className="icon-btn"
            data-active={quickOpen}
            title="Favoritos e atalhos rápidos"
            onClick={() => setQuickOpen((v) => !v)}
          >
            <Star size={14} fill={isBookmarked ? "currentColor" : "none"} />
          </button>
          {quickOpen && (
            <div className="bookmarks" onMouseLeave={() => setQuickOpen(false)}>
              {target.kind === "host" && !local && (
                <button
                  className="bookmarks__item"
                  style={{ color: "var(--accent)", fontWeight: 600 }}
                  onClick={() => {
                    setQuickOpen(false);
                    void toggleBookmark();
                  }}
                >
                  {isBookmarked ? "★ Tirar dos favoritos" : "☆ Favoritar pasta atual"}
                </button>
              )}
              {target.kind === "host" &&
                !local &&
                bookmarks.map((b) => (
                  <button
                    key={b.id}
                    className="bookmarks__item"
                    title={b.path}
                    onClick={() => navigate(b.path)}
                  >
                    ★ {b.label || b.path}
                  </button>
                ))}
              {quickPaths.map((qp) => (
                <button
                  key={qp.path}
                  className="bookmarks__item"
                  title={qp.path}
                  onClick={() => navigate(qp.path)}
                >
                  {qp.label}
                </button>
              ))}
            </div>
          )}
        </span>
      </div>

      {/* Filtro rápido */}
      <div className="explorer__filterbar">
        <Search size={13} className="muted" style={{ flex: "none" }} />
        <input
          placeholder="Filtrar nesta pasta..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {filter && (
          <button
            className="icon-btn"
            title="Limpar filtro"
            onClick={() => setFilter("")}
            style={{ width: 22, height: 22 }}
          >
            <X size={12} />
          </button>
        )}
      </div>

      {/* Cabeçalho de colunas ordenáveis */}
      <div className="explorer__cols">
        <button
          className="explorer__col explorer__col--name"
          data-active={sortKey === "name"}
          onClick={() => toggleSort("name")}
        >
          Nome
          {sortKey === "name" &&
            (sortDir === "asc" ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
        </button>
        <button
          className="explorer__col explorer__col--perm"
          data-active={sortKey === "permissions"}
          onClick={() => toggleSort("permissions")}
        >
          Perm.
          {sortKey === "permissions" &&
            (sortDir === "asc" ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
        </button>
        <button
          className="explorer__col explorer__col--date"
          data-active={sortKey === "mtime"}
          onClick={() => toggleSort("mtime")}
        >
          Modificado
          {sortKey === "mtime" &&
            (sortDir === "asc" ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
        </button>
        <button
          className="explorer__col explorer__col--size"
          data-active={sortKey === "size"}
          onClick={() => toggleSort("size")}
        >
          Tamanho
          {sortKey === "size" &&
            (sortDir === "asc" ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
        </button>
      </div>

      {error && (
        <div className="alert alert--danger" style={{ margin: 8, fontSize: 11 }}>
          {error}
        </div>
      )}

      {/* Lista + Painel de pré-visualização inline */}
      <div className="explorer__body">
        {!(showPreviewPane && previewExpanded) && (
          <div className="explorer__list">
            {!loading && !error && entries.length === 0 ? (
              <div className="muted" style={{ padding: 20, textAlign: "center", fontSize: 12 }}>
                {filter ? "Nenhum arquivo corresponde ao filtro." : "Diretório vazio."}
              </div>
            ) : (
              entries.map((entry) => {
                const previewable = entry.kind !== "dir" && isPreviewableTextFile(entry.name);
                const selected = selectedPath === entry.path;
                return (
                  <div
                    key={entry.path}
                    className="explorer__row"
                    role="button"
                    tabIndex={0}
                    data-selected={selected}
                    title={`${entry.path}${entry.user ? ` · ${entry.user}:${entry.group ?? "?"}` : ""}`}
                    onClick={() => handleRowClick(entry)}
                    onDoubleClick={() => handleRowDoubleClick(entry)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleRowDoubleClick(entry);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelectedPath(entry.path);
                      setCtxMenu({ pos: { x: e.clientX, y: e.clientY }, entry });
                    }}
                  >
                    <EntryIcon entry={entry} />
                    <span className="file__name">{entry.name}</span>
                    {previewable && (
                      <span className="explorer__ext">{fileLanguageLabel(entry.name)}</span>
                    )}
                    <span className="explorer__cell explorer__cell--perm">
                      {entry.permissions != null ? formatOctal(entry.permissions) : "—"}
                    </span>
                    <span className="explorer__cell explorer__cell--date">
                      {entry.mtime != null ? formatShortDate(entry.mtime) : "—"}
                    </span>
                    <span className="explorer__cell explorer__cell--size">
                      {entry.kind === "dir" ? "—" : formatBytes(entry.size)}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        )}

        {showPreviewPane && previewEntry && (
          <div className="explorer__preview" data-expanded={previewExpanded}>
            <div className="explorer__preview-head">
              <EntryIcon entry={previewEntry} />
              <span className="file__name" title={previewEntry.path}>
                {previewEntry.name}
              </span>
              <span className="explorer__ext">
                {previewData?.isBinary ? "BINÁRIO" : fileLanguageLabel(previewEntry.name)}
              </span>
              <span className="muted" style={{ fontSize: 10, flex: "none" }}>
                {formatBytes(previewData?.size ?? previewEntry.size)}
              </span>

              <button
                className="icon-btn"
                data-active={wrapLines}
                title={wrapLines ? "Desativar quebra de linha" : "Quebrar linhas longas"}
                onClick={() => setWrapLines((v) => !v)}
              >
                <WrapText size={13} />
              </button>
              <button
                className="icon-btn"
                disabled={!previewData || previewData.isBinary}
                title="Copiar conteúdo"
                onClick={() => {
                  if (!previewData || previewData.isBinary) return;
                  void writeText(previewData.content).then(() => {
                    setCopiedPreview(true);
                    window.setTimeout(() => setCopiedPreview(false), 1500);
                  });
                }}
              >
                {copiedPreview ? <Check size={13} color="var(--ok)" /> : <Copy size={13} />}
              </button>
              <button
                className="icon-btn"
                title="Baixar arquivo…"
                onClick={() => void downloadFile(previewEntry)}
              >
                <Download size={13} />
              </button>
              <button
                className="icon-btn"
                title="Abrir no editor local"
                onClick={() => void editLocally(previewEntry)}
              >
                <Pencil size={13} />
              </button>
              <button
                className="icon-btn"
                title={previewExpanded ? "Restaurar altura" : "Expandir pré-visualização"}
                onClick={() => setPreviewExpanded((v) => !v)}
              >
                {previewExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
              <button
                className="icon-btn"
                title="Fechar pré-visualização"
                onClick={() => {
                  setPreviewOpen(false);
                  setPreviewExpanded(false);
                }}
              >
                <X size={13} />
              </button>
            </div>

            {previewData?.truncated && (
              <div className="explorer__trunc">
                Prévia limitada aos primeiros 256 KB (arquivo total:{" "}
                {formatBytes(previewData.size)}). Use <b>Baixar</b> para ver completo.
              </div>
            )}

            <div className="explorer__preview-body">
              {previewLoading && (
                <div className="explorer__binary">
                  <Spinner size={18} />
                  <span>Lendo {previewEntry.name}…</span>
                </div>
              )}

              {!previewLoading && previewError && (
                <div className="alert alert--warn" style={{ margin: 8, fontSize: 11 }}>
                  {previewError}
                </div>
              )}

              {!previewLoading && !previewError && previewData && !previewData.isBinary && (
                <div className="explorer__code" data-wrap={wrapLines}>
                  {previewLines.map((line, idx) => (
                    <div key={idx} className="explorer__codeline">
                      <span className="explorer__lineno">{idx + 1}</span>
                      <span className="explorer__linetext">{line || " "}</span>
                    </div>
                  ))}
                </div>
              )}

              {!previewLoading && !previewError && previewData?.isBinary && (
                <div className="explorer__binary">
                  <FileArchive size={22} className="muted" />
                  <div>
                    <strong>{previewEntry.name}</strong> é um arquivo binário ({formatBytes(previewData.size)}).
                  </div>
                  <button
                    className="btn"
                    style={{ fontSize: 11, padding: "4px 10px" }}
                    onClick={() => void downloadFile(previewEntry)}
                  >
                    <Download size={12} style={{ verticalAlign: -2, marginRight: 5 }} />
                    Baixar arquivo…
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <ExplorerTransfers sessionId={sessionId} />

      {/* Barra de status */}
      <div className="explorer__status">
        <span className="file__name">
          {notice
            ? notice
            : `${entries.length} ${entries.length === 1 ? "item" : "itens"} · ${dirCount} ${
                dirCount === 1 ? "pasta" : "pastas"
              }, ${fileCount} ${fileCount === 1 ? "arquivo" : "arquivos"}`}
        </span>
        <span className="muted" style={{ flex: "none" }}>
          {selectedEntry
            ? `${selectedEntry.permissions != null ? formatOctal(selectedEntry.permissions) : "—"} · ${
                selectedEntry.user ?? selectedEntry.uid ?? "—"
              }:${selectedEntry.group ?? selectedEntry.gid ?? "—"} · ${
                selectedEntry.kind === "dir" ? "pasta" : formatBytes(selectedEntry.size)
              }`
            : target.kind === "docker"
              ? `container: ${target.name}`
              : local
                ? "sessão local"
                : "sessão SSH"}
        </span>
      </div>

      {ctxMenu && (
        <ContextMenu
          position={ctxMenu.pos}
          items={contextItems(ctxMenu.entry)}
          onClose={() => setCtxMenu(null)}
        />
      )}

      {mkdirOpen && (
        <InputDialog
          title="Nova pasta"
          label={`Criar em ${currentPath}`}
          placeholder="nome-da-pasta"
          confirmLabel="Criar"
          onSubmit={(name) => {
            setMkdirOpen(false);
            void (async () => {
              try {
                await api.fsMkdir(sessionId, target, joinPath(currentPath, safeName(name)));
                await fetchDir(target, currentPath, "jump", nav.idx);
                flashNotice(`Pasta ${safeName(name)} criada`);
              } catch (e) {
                setError(asAppError(e).message);
              }
            })();
          }}
          onCancel={() => setMkdirOpen(false)}
        />
      )}

      {renaming && (
        <InputDialog
          title={`Renomear ${renaming.name}`}
          label="Novo nome"
          initial={renaming.name}
          confirmLabel="Renomear"
          onSubmit={(name) => {
            const entry = renaming;
            setRenaming(null);
            const clean = safeName(name);
            if (!clean || clean === entry.name) return;
            void (async () => {
              try {
                await api.fsRename(sessionId, target, entry.path, joinPath(currentPath, clean));
                await fetchDir(target, currentPath, "jump", nav.idx);
                flashNotice(`Renomeado para ${clean}`);
              } catch (e) {
                setError(asAppError(e).message);
              }
            })();
          }}
          onCancel={() => setRenaming(null)}
        />
      )}

      {removing && (
        <ConfirmDialog
          title="Excluir"
          danger
          confirmLabel={removing.kind === "dir" ? "Excluir pasta e conteúdo" : "Excluir"}
          message={
            removing.kind === "dir" ? (
              <>
                Excluir a pasta <b>{removing.name}</b> de {currentPath}{" "}
                <b>com tudo o que há dentro dela</b>? Não há lixeira: a exclusão não pode
                ser desfeita.
              </>
            ) : (
              <>
                Excluir <b>{removing.name}</b> de {currentPath}?
              </>
            )
          }
          onConfirm={() => {
            const entry = removing;
            setRemoving(null);
            void removeEntry(entry);
          }}
          onCancel={() => setRemoving(null)}
        />
      )}

      {elevating?.step === "offer" && (
        <ConfirmDialog
          title="Sem permissão para excluir"
          danger
          confirmLabel="Excluir como administrador"
          message={
            <>
              O usuário desta sessão não pode excluir <b>{elevating.entry.name}</b>
              {elevating.entry.kind === "dir" && " (ou parte do conteúdo)"}:
              <div className="history__preview" style={{ margin: "8px 0" }}>
                {elevating.detail}
              </div>
              Repetir com <code>sudo</code>? Isso apaga{" "}
              <code>{elevating.entry.path}</code> com privilégio de administrador.
            </>
          }
          onConfirm={() => {
            const entry = elevating.entry;
            setElevating(null);
            void removeEntry(entry, {});
          }}
          onCancel={() => setElevating(null)}
        />
      )}

      {elevating?.step === "password" && (
        <InputDialog
          title={elevating.wrong ? "Senha incorreta — tente de novo" : "Senha do sudo"}
          label={`Senha do seu usuário neste servidor, para excluir ${elevating.entry.name}`}
          password
          confirmLabel="Excluir"
          onSubmit={(password) => {
            const entry = elevating.entry;
            setElevating(null);
            void removeEntry(entry, { password });
          }}
          onCancel={() => setElevating(null)}
        />
      )}

      {chmoding && (
        <ChmodDialog
          entry={chmoding}
          onSubmit={(mode) => {
            const entry = chmoding;
            setChmoding(null);
            void (async () => {
              try {
                await api.fsChmod(sessionId, target, entry.path, mode);
                await fetchDir(target, currentPath, "jump", nav.idx);
                flashNotice(`Permissões atualizadas (${formatOctal(mode)})`);
              } catch (e) {
                setError(asAppError(e).message);
              }
            })();
          }}
          onCancel={() => setChmoding(null)}
        />
      )}

      {zipTargetDir && (
        <ZipDownloadDialog
          folder={zipTargetDir}
          isDocker={target.kind === "docker"}
          onConfirm={(limit) => {
            const folder = zipTargetDir;
            setZipTargetDir(null);
            void downloadFolderZip(folder, limit);
          }}
          onCancel={() => setZipTargetDir(null)}
        />
      )}
    </div>
  );
}

const ZIP_LIMIT_OPTIONS: { value: ZipCpuLimit; title: string; desc: string }[] = [
  {
    value: "low",
    title: "Mínimo (CPU ≤ 20%)",
    desc: "Prioridade ociosa (nice 19 + ionice), compressão rápida (-1). Protege servidores em produção.",
  },
  {
    value: "balanced",
    title: "Moderado (CPU ≤ 50%)",
    desc: "Prioridade reduzida (nice 10), compressão equilibrada (-3).",
  },
  {
    value: "fast",
    title: "Máximo (sem limite)",
    desc: "Velocidade máxima do host, compressão padrão (-6).",
  },
];

function ZipDownloadDialog({
  folder,
  isDocker,
  onConfirm,
  onCancel,
}: {
  folder: { path: string; name: string };
  isDocker: boolean;
  onConfirm: (limit: ZipCpuLimit) => void;
  onCancel: () => void;
}) {
  const [limit, setLimit] = useState<ZipCpuLimit>("low");

  return (
    <Modal
      title="Baixar pasta como .zip"
      icon={<FileArchive size={16} color="var(--accent)" />}
      onClose={onCancel}
      footer={
        <>
          <button className="btn" onClick={onCancel}>
            Cancelar
          </button>
          <button className="btn btn--primary" onClick={() => onConfirm(limit)}>
            Escolher destino e baixar…
          </button>
        </>
      }
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
        {isDocker && <span className="explorer__badge">DOCKER</span>}
        <code className="hash" style={{ flex: 1 }}>
          {folder.path}
        </code>
      </div>

      <div className="field">
        <label>Limite de processamento no host</label>
        <div className="zip-limit" role="radiogroup" aria-label="Limite de CPU para criação do zip">
          {ZIP_LIMIT_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={limit === opt.value}
              className="zip-limit__opt"
              data-active={limit === opt.value}
              onClick={() => setLimit(opt.value)}
            >
              <span className="zip-limit__title">{opt.title}</span>
              <span className="zip-limit__desc">{opt.desc}</span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

/**
 * Progresso de compactações e transferências do explorador.
 *
 * Componente à parte de propósito: é o único trecho que muda a cada tique de
 * progresso, então é o único que assina as filas.
 */
function ExplorerTransfers({ sessionId }: { sessionId: string }) {
  const sessionZipJobs = useZipQueue(
    useShallow((s) => s.jobs.filter((j) => j.sessionId === sessionId)),
  );
  const activeTransfers = useTransferQueue(
    useShallow((s) =>
      s.items.filter(
        (t) => t.sessionId === sessionId && (t.status === "running" || t.status === "queued"),
      ),
    ),
  );

  return (
    <>
      {/* Progresso persistente de compactação (.zip) + download segmentado de pastas */}
      {sessionZipJobs.map((job) => (
        <ZipProgressBar
          key={job.id}
          job={job}
          onCancel={() => useZipQueue.getState().cancel(job.id)}
          onDismiss={() => useZipQueue.getState().dismiss(job.id)}
        />
      ))}

      {/* Progresso compacto de transferências SFTP disparadas pelo Explorador */}
      {activeTransfers.length > 0 && (
        <div className="explorer__transfer">
          <Spinner size={11} />
          <span className="file__name">
            {activeTransfers[0].direction === "up" ? "Enviando" : "Baixando"}{" "}
            {activeTransfers[0].label}
            {activeTransfers.length > 1 ? ` (+${activeTransfers.length - 1})` : ""}
          </span>
          <span className="muted">
            {activeTransfers[0].total > 0
              ? `${Math.round((activeTransfers[0].transferred / activeTransfers[0].total) * 100)}%`
              : formatBytes(activeTransfers[0].transferred)}
          </span>
        </div>
      )}
    </>
  );
}

function ZipProgressBar({
  job,
  onCancel,
  onDismiss,
}: {
  job: ZipJob;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const p = job.progress;
  let phaseLabel = `Preparando ${job.folderName}…`;
  let counter = "";
  let percent: number | null = null;

  if (job.status === "done") {
    phaseLabel = `Concluído: ${job.folderName}.zip`;
    percent = 100;
    counter = p.bytesTotal > 0 ? formatBytes(p.bytesTotal) : "";
  } else if (job.status === "error") {
    phaseLabel = `Falha em ${job.folderName}.zip`;
  } else if (job.status === "cancelled") {
    phaseLabel = `Cancelado: ${job.folderName}.zip`;
  } else if (p.phase === "preparing") {
    phaseLabel = `Copiando ${job.folderName} do container…`;
  } else if (p.phase === "scanning") {
    phaseLabel = `Contando arquivos em ${job.folderName}…`;
  } else if (p.phase === "zipping") {
    phaseLabel = `Compactando ${job.folderName}.zip`;
    if (p.filesTotal > 0) {
      const pct = Math.min(100, Math.round((p.filesDone / p.filesTotal) * 100));
      percent = pct;
      counter = `${p.filesDone}/${p.filesTotal} (${pct}%)`;
    } else if (p.filesDone > 0) {
      counter = `${p.filesDone} arquivos`;
    }
  } else if (p.phase === "downloading") {
    phaseLabel = `Baixando ${job.folderName}.zip`;
    if (p.bytesTotal > 0) {
      const pct = Math.min(100, Math.round((p.bytesDone / p.bytesTotal) * 100));
      percent = pct;
      counter = `${formatBytes(p.bytesDone)} / ${formatBytes(p.bytesTotal)} (${pct}%)`;
    } else {
      counter = formatBytes(p.bytesDone);
    }
  }

  const streamLabel =
    p.phase === "downloading" && p.streams > 1
      ? `${p.streams} fluxos paralelos`
      : p.phase === "downloading"
        ? "Transferindo arquivo compactado…"
        : "";
  const speedText =
    job.status === "running" && p.phase === "downloading" && job.bytesPerSec > 0
      ? `${formatBytes(job.bytesPerSec)}/s`
      : "";
  const leftMeta =
    job.status === "error"
      ? job.error || "Erro desconhecido"
      : job.status === "done"
        ? job.localPath
        : p.currentFile || [streamLabel, speedText].filter(Boolean).join(" · ");

  return (
    <div className="explorer__zipbar" data-status={job.status}>
      <div className="explorer__zipbar-head">
        {job.status === "running" ? (
          <Spinner size={11} />
        ) : job.status === "done" ? (
          <Check size={12} color="var(--ok)" />
        ) : (
          <X size={12} color={job.status === "error" ? "var(--danger)" : "var(--text-dim)"} />
        )}
        <span className="file__name">{phaseLabel}</span>
        {counter && <span className="muted">{counter}</span>}
        <button
          className="icon-btn"
          title={
            job.status === "running"
              ? "Cancelar criação/download do .zip"
              : "Fechar notificação"
          }
          onClick={job.status === "running" ? onCancel : onDismiss}
          style={{ width: 20, height: 20 }}
        >
          <X size={12} />
        </button>
      </div>
      {job.status === "running" && (
        <div className={percent === null ? "progress progress--indeterminate" : "progress"}>
          <div style={percent === null ? undefined : { width: `${percent}%` }} />
        </div>
      )}
      {(leftMeta || p.throttleInfo) && (
        <div className="explorer__zipbar-meta">
          <span className="file__name" title={leftMeta || undefined}>
            {leftMeta}
          </span>
          {job.status === "running" && p.throttleInfo && (
            <span className="muted">{p.throttleInfo}</span>
          )}
        </div>
      )}
    </div>
  );
}
