import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Cable,
  Circle,
  Container,
  FileDown,
  FolderTree,
  Gauge,
  History,
  Lock,
  LockOpen,
  Maximize2,
  Minimize2,
  Minus,
  Network,
  PanelLeft,
  Plug,
  Plus,
  Radio,
  RotateCw,
  Settings as SettingsIcon,
  SquareSplitHorizontal,
  Terminal as TerminalIcon,
  TerminalSquare,
  TriangleAlert,
  X,
} from "lucide-react";

import { CommandPalette, type PaletteAction } from "./components/CommandPalette";
import { CopyPubkeyButton } from "./components/CopyPubkeyButton";
import { AuthDialog, ConfirmDialog, HostKeyDialog, Spinner } from "./components/Dialogs";
import { ConnIcon } from "./components/Icon";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { ConnectionSheet, EMPTY_CONNECTION } from "./connections/ConnectionSheet";
import { ManagePanel, type TabKey as ManageTab } from "./connections/ManagePanel";
import { DockerPanel } from "./docker/DockerPanel";
import { HistoryPanel } from "./history/HistoryPanel";
import { api, asAppError } from "./lib/ipc";
import { isMac, modKey, modShiftKey, PLATFORM } from "./lib/platform";
import { NetworkPanel } from "./network/NetworkPanel";
import { isLocalConnection, WSL_CONNECTION_ID } from "./lib/types";
import type {
  AppError,
  AuthPrompt,
  Connection,
  HostKeyPrompt,
  SessionClosed,
} from "./lib/types";
import { TooltipProvider } from "./components/ui/tooltip";
import { FilesPanel } from "./files/FilesPanel";
import { useTransferQueue } from "./sftp/queue";
import { useZipQueue } from "./files/zipQueue";
import { Sidebar } from "./sidebar/Sidebar";
import { SystemPanel } from "./system/SystemPanel";
import { TunnelsPanel } from "./tunnels/TunnelsPanel";
import {
  setCommandSink,
  setInputRouter,
  setShiftEnterMode,
  TerminalSession,
  terminals,
} from "./terminal/session";
import { PanePicker } from "./terminal/PanePicker";
import { TerminalSearchBar } from "./terminal/SearchBar";
import { TerminalView } from "./terminal/TerminalView";
import {
  activePaneOf,
  findPane,
  findPaneBySession,
  resolveConnection,
  useAppStore,
  type Pane,
  type PaneLayout,
  type SplitDir,
  type Tab,
} from "./store/useAppStore";

const encoder = new TextEncoder();

/** Backoff do auto-reconnect. Depois da última tentativa, desiste. */
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];

/** Tentativa de conexão em andamento, retomada depois de um diálogo. */
interface Pending {
  paneId: string;
  connection: Connection;
  secret?: string;
  jumpSecret?: string;
}

/** Onde o próximo painel entra: aba nova ou split da aba indicada. */
type Placement = { type: "newtab" } | { type: "split"; tabId: string; dir: SplitDir };

export default function App() {
  const tabs = useAppStore((s) => s.tabs);
  const connections = useAppStore((s) => s.connections);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const broadcast = useAppStore((s) => s.broadcast);
  const fontSize = useAppStore((s) => s.fontSize);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const sidebarRail = useAppStore((s) => s.sidebarRail);
  const focusMode = useAppStore((s) => s.focusMode);
  const dimPanes = useAppStore((s) => s.settings.dimInactivePanes);
  const shiftEnterMode = useAppStore((s) => s.settings.shiftEnterMode ?? "auto");
  const loadAll = useAppStore((s) => s.loadAll);

  const [editing, setEditing] = useState<Connection | null>(null);
  /** Aba da tela de configurações; `null` = fechada (⌘, e ⌘⇧M abrem em abas diferentes). */
  const [managing, setManaging] = useState<ManageTab | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** Quando ligado, a paleta abre listando só snippets (botão da toolbar). */
  const [paletteSnippets, setPaletteSnippets] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** Aba sendo arrastada na barra (reordenamento). */
  const [dragTabId, setDragTabId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [hostKey, setHostKey] = useState<HostKeyPrompt | null>(null);
  const [authPrompt, setAuthPrompt] = useState<AuthPrompt | null>(null);
  const [prodConfirm, setProdConfirm] = useState<Connection | null>(null);
  const [deleting, setDeleting] = useState<Connection | null>(null);
  const [broadcastConfirm, setBroadcastConfirm] = useState(false);
  const [restoreOffer, setRestoreOffer] = useState<Connection[] | null>(null);
  const pending = useRef<Pending | null>(null);
  const placement = useRef<Placement | null>(null);
  const reconnectTimers = useRef(new Map<string, number>());
  const activeTabRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void (async () => {
      // Snapshot ANTES do loadAll: abrir abas sobrescreve a lista persistida.
      const wanted = useAppStore.getState().lastSessionConnectionIds;
      await loadAll();
      const { settings, connections } = useAppStore.getState();
      if (!settings.restoreTabs || wanted.length === 0) return;
      const found = wanted
        .map((id) => connections.find((c) => c.id === id))
        .filter((c): c is Connection => !!c);
      if (found.length) setRestoreOffer(found);
    })();
  }, [loadAll]);

  /**
   * Focus mode: tela cheia do sistema + esconde sidebar e barra de abas.
   * Só o terminal fica, com uma saída discreta no canto.
   */
  const setFocus = useCallback(async (on: boolean) => {
    useAppStore.getState().setFocusMode(on);
    try {
      await getCurrentWindow().setFullscreen(on);
    } catch {
      // Sem permissão de fullscreen o modo ainda vale dentro da janela.
    }
    // O terminal precisa remedir depois que o layout assenta.
    window.setTimeout(() => window.dispatchEvent(new Event("resize")), 120);
  }, []);

  const cancelReconnect = useCallback((paneId: string) => {
    const timer = reconnectTimers.current.get(paneId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      reconnectTimers.current.delete(paneId);
    }
  }, []);

  const startConnect = useCallback(
    async (connection: Connection, secret?: string, jumpSecret?: string) => {
      const store = useAppStore.getState();
      const existingPaneId = pending.current?.paneId;
      const paneId = existingPaneId ?? crypto.randomUUID();

      if (!existingPaneId) {
        const pane: Pane = {
          id: paneId,
          connectionId: connection.id,
          title: connection.name,
          color: connection.color,
          icon: connection.icon,
          isProduction: connection.isProduction,
          status: "connecting",
          sessionId: null,
          detail: null,
          reconnectAttempt: 0,
        };
        const shell =
          connection.id === WSL_CONNECTION_ID
            ? store.settings.wslShell?.trim() || "wsl ~"
            : store.settings.localShell;
        terminals.set(
          paneId,
          new TerminalSession(
            connection.id,
            store.paletteFor(connection.id),
            store.fontSize,
            shell,
          ),
        );
        const where = placement.current ?? { type: "newtab" as const };
        placement.current = null;
        if (where.type === "split") {
          store.splitPane(where.tabId, where.dir, pane);
        } else {
          store.addTab(pane);
        }
      } else {
        // Retry ou painel vazio do split escolhendo servidor: garante o
        // terminal e assume a identidade visual da conexão escolhida.
        if (!terminals.has(paneId)) {
          const shell =
            connection.id === WSL_CONNECTION_ID
              ? store.settings.wslShell?.trim() || "wsl ~"
              : store.settings.localShell;
          terminals.set(
            paneId,
            new TerminalSession(
              connection.id,
              store.paletteFor(connection.id),
              store.fontSize,
              shell,
            ),
          );
        }
        store.updatePane(paneId, {
          connectionId: connection.id,
          title: connection.name,
          color: connection.color,
          icon: connection.icon,
          isProduction: connection.isProduction,
          status: "connecting",
          detail: null,
        });
      }

      pending.current = { paneId, connection, secret, jumpSecret };

      try {
        const session = terminals.get(paneId)!;
        const info = await session.connect(secret, jumpSecret);
        // A trava de somente leitura vem da conexão; o terminal já nasce sabendo
        // para não mandar tecla que o backend vai recusar.
        session.readOnly = info.readOnly;
        useAppStore.getState().updatePane(paneId, {
          status: "open",
          sessionId: info.sessionId,
          detail: null,
          reconnectAttempt: 0,
          readOnly: info.readOnly,
        });
        pending.current = null;
        // Túneis marcados como auto-início sobem junto com a sessão; falhas
        // (porta ocupada etc.) aparecem no próprio terminal, sem bloquear nada.
        void api.forwardAutostart(info.sessionId).then((r) => {
          if (r.errors.length) {
            terminals
              .get(paneId)
              ?.term.write(`\r\n\x1b[33m── túneis: ${r.errors.join("; ")} ──\x1b[0m\r\n`);
          }
        });
        if (useAppStore.getState().settings.autoRecord) {
          const term = terminals.get(paneId)?.term;
          void api
            .recordingStart(
              info.sessionId,
              useAppStore.getState().settings.recordFormat,
              term?.cols ?? 80,
              term?.rows ?? 24,
            )
            .then((path) => useAppStore.getState().updatePane(paneId, { recording: path }))
            .catch(() => {});
        }
      } catch (raw) {
        const e = asAppError(raw);
        if (!handleConnectError(e)) {
          // O erro fica preso ao painel que falhou. Um banner global não diria
          // de qual servidor é a falha quando há vários abertos.
          useAppStore.getState().updatePane(paneId, { status: "closed", detail: e.message });
          terminals.get(paneId)?.markClosed(e.message);
          pending.current = null;
          // Se esta tentativa fazia parte de um auto-reconnect, agenda a próxima.
          const found = findPane(useAppStore.getState().tabs, paneId);
          if (found && found.pane.reconnectAttempt > 0) scheduleReconnect(paneId);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /** Agenda a próxima tentativa de reconexão do painel, com backoff. */
  const scheduleReconnect = useCallback(
    (paneId: string) => {
      const { tabs: current, updatePane } = useAppStore.getState();
      const found = findPane(current, paneId);
      if (!found) return;
      const attempt = found.pane.reconnectAttempt + 1;
      if (attempt > RECONNECT_DELAYS_MS.length) {
        updatePane(paneId, { reconnectAttempt: 0 });
        return;
      }
      updatePane(paneId, { reconnectAttempt: attempt });

      const timer = window.setTimeout(() => {
        reconnectTimers.current.delete(paneId);
        const st = useAppStore.getState();
        const f = findPane(st.tabs, paneId);
        const connection = f
          ? resolveConnection(st.connections, st.wslDistros, f.pane.connectionId)
          : undefined;
        if (!f || !connection || f.pane.status !== "closed") return;
        pending.current = { paneId, connection };
        void startConnect(connection);
      }, RECONNECT_DELAYS_MS[attempt - 1]);
      reconnectTimers.current.set(paneId, timer);
    },
    [startConnect],
  );

  // O backend avisa quando o canal cai (logout, rede, kill). Sem isso o painel
  // ficaria "aberto" para sempre depois de um `exit`.
  useEffect(() => {
    const un = listen<SessionClosed>("session-closed", (e) => {
      const { sessionId, reason, exitStatus } = e.payload;
      const { tabs: current, updatePane, settings } = useAppStore.getState();
      const found = findPaneBySession(current, sessionId);
      if (!found) return;
      const wasOpen = found.pane.status === "open";
      terminals
        .get(found.pane.id)
        ?.markClosed(exitStatus != null ? `${reason} (código ${exitStatus})` : reason);
      // A gravação morre com a sessão; o backend já fechou o arquivo.
      updatePane(found.pane.id, { status: "closed", detail: reason, recording: null });
      // Fila de transferências de um servidor que caiu não tem para onde ir.
      useTransferQueue.getState().dropSession(sessionId);
      useZipQueue.getState().dropSession(sessionId);

      // Auto-reconnect só para queda inesperada: `exit` limpo (exitStatus
      // preenchido) e fechamento pelo usuário não contam.
      const unexpected =
        wasOpen && exitStatus == null && reason !== "encerrada pelo usuário";
      if (unexpected && settings.autoReconnect) scheduleReconnect(found.pane.id);
    });
    return () => {
      void un.then((f) => f());
    };
  }, [scheduleReconnect]);

  /** Retorna true quando o erro virou um diálogo (fluxo continua). */
  const handleConnectError = (e: AppError): boolean => {
    const d = (e.data ?? {}) as Record<string, string | number | boolean>;
    if (e.kind === "host_key_unknown" || e.kind === "host_key_changed") {
      setHostKey({
        host: String(d.host),
        port: Number(d.port),
        fingerprint: String(d.fingerprint),
        algorithm: String(d.algorithm),
        knownFingerprint: d.knownFingerprint ? String(d.knownFingerprint) : undefined,
        changed: e.kind === "host_key_changed",
      });
      return true;
    }
    if (e.kind === "auth_required") {
      setAuthPrompt({
        authKind: d.authKind === "passphrase" ? "passphrase" : "password",
        prompt: String(d.prompt),
        forJump: d.forJump === true,
      });
      return true;
    }
    return false;
  };

  const requestConnect = (connection: Connection, where?: Placement) => {
    pending.current = null;
    placement.current = where ?? null;
    if (connection.isProduction) {
      setProdConfirm(connection);
      return;
    }
    void startConnect(connection);
  };

  /**
   * Divide o painel ativo abrindo um painel VAZIO com o seletor de servidor —
   * a sessão de origem vem pré-selecionada (Enter duplica), Esc desfaz o split.
   */
  const splitActive = (dir: SplitDir) => {
    const st = useAppStore.getState();
    const tab = st.tabs.find((t) => t.id === st.activeTabId);
    const origin = activePaneOf(tab);
    if (!tab || !origin) return;
    st.splitPane(tab.id, dir, {
      id: crypto.randomUUID(),
      connectionId: origin.connectionId,
      title: "Novo painel",
      color: origin.color,
      icon: origin.icon,
      isProduction: false,
      status: "empty",
      sessionId: null,
      detail: null,
      reconnectAttempt: 0,
    });
  };

  /** Servidor escolhido no seletor de um painel vazio. */
  const choosePane = (pane: Pane, connection: Connection) => {
    pending.current = { paneId: pane.id, connection };
    placement.current = null;
    if (connection.isProduction) {
      setProdConfirm(connection);
      return;
    }
    void startConnect(connection);
  };

  /** Tenta de novo no mesmo painel, reaproveitando o terminal e o scrollback. */
  const retry = (pane: Pane) => {
    cancelReconnect(pane.id);
    useAppStore.getState().updatePane(pane.id, { reconnectAttempt: 0 });
    const st = useAppStore.getState();
    const connection = resolveConnection(st.connections, st.wslDistros, pane.connectionId);
    if (!connection) return;
    pending.current = { paneId: pane.id, connection };
    void startConnect(connection);
  };

  const closePane = useCallback(
    async (paneId: string) => {
      cancelReconnect(paneId);
      const session = terminals.get(paneId);
      await session?.disconnect();
      session?.dispose();
      terminals.delete(paneId);
      useAppStore.getState().removePane(paneId);
    },
    [cancelReconnect],
  );

  const closeTab = useCallback(
    async (tabId: string) => {
      const tab = useAppStore.getState().tabs.find((t) => t.id === tabId);
      if (!tab) return;
      for (const pane of tab.panes) {
        cancelReconnect(pane.id);
        const session = terminals.get(pane.id);
        await session?.disconnect();
        session?.dispose();
        terminals.delete(pane.id);
      }
      useAppStore.getState().closeTab(tabId);
    },
    [cancelReconnect],
  );

  const duplicate = async (c: Connection) => {
    const copy = await api.connSave({
      ...c,
      id: "",
      name: `${c.name} (cópia)`,
      createdAt: "",
      lastUsedAt: null,
      useCount: 0,
    });
    await useAppStore.getState().reloadConnections();
    setEditing(copy);
  };

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const activePane = activePaneOf(activeTab);
  /** SFTP e túneis exigem canais SSH; containers valem também para a máquina local e WSL. */
  const isLocalPane = isLocalConnection(activePane?.connectionId);
  const remoteSessionId =
    activePane?.sessionId && !isLocalPane ? activePane.sessionId : null;
  /** Painel lateral desta sessão — cada aba/painel guarda o seu. */
  const openPanel = activePane?.panel ?? null;

  /** Abre a conexão num split da aba ativa (nova aba se não houver nenhuma). */
  const connectInSplit = (connection: Connection, dir: SplitDir) => {
    const st = useAppStore.getState();
    const tab = st.tabs.find((t) => t.id === st.activeTabId);
    requestConnect(connection, tab ? { type: "split", tabId: tab.id, dir } : undefined);
  };

  const runPalette = (action: PaletteAction, split: boolean) => {
    setPaletteOpen(false);
    setPaletteSnippets(false);
    if (action.type === "connect") {
      if (split) connectInSplit(action.connection, "row");
      else requestConnect(action.connection);
      return;
    }
    if (!activePane?.sessionId) return;
    const body = action.snippet.body.endsWith("\n")
      ? action.snippet.body
      : `${action.snippet.body}\n`;
    void api.sshWrite(activePane.sessionId, Array.from(encoder.encode(body)));
  };

  /** Liga/desliga a gravação da sessão do painel ativo. */
  const toggleRecording = () => {
    if (!activePane?.sessionId) return;
    const { id, sessionId, recording } = activePane;
    void (async () => {
      try {
        if (recording) {
          await api.recordingStop(sessionId);
          useAppStore.getState().updatePane(id, { recording: null });
        } else {
          // O asciicast guarda as dimensões no cabeçalho: quem for rever precisa
          // do mesmo tamanho de tela para o desenho bater.
          const term = terminals.get(id)?.term;
          const path = await api.recordingStart(
            sessionId,
            useAppStore.getState().settings.recordFormat,
            term?.cols ?? 80,
            term?.rows ?? 24,
          );
          useAppStore.getState().updatePane(id, { recording: path });
        }
      } catch {
        // Sessão que morreu no meio: o painel já mostra o estado real.
      }
    })();
  };

  /** Trava/destrava a escrita da sessão do painel ativo. */
  const toggleReadOnly = () => {
    if (!activePane?.sessionId) return;
    const { id, sessionId, readOnly } = activePane;
    const next = !readOnly;
    void (async () => {
      try {
        await api.sshSetReadOnly(sessionId, next);
        const session = terminals.get(id);
        if (session) session.readOnly = next;
        useAppStore.getState().updatePane(id, { readOnly: next });
      } catch {
        // Sessão encerrada: o estado real já aparece no painel.
      }
    })();
  };

  /** Exporta o scrollback do painel ativo em HTML, com cores. */
  const exportScrollback = () => {
    if (!activePane) return;
    const session = terminals.get(activePane.id);
    if (!session) return;
    void (async () => {
      try {
        const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
        const dest = await save({
          defaultPath: `${activePane.title.replaceAll("/", "-")}-${stamp}.html`,
        });
        if (!dest) return;
        await api.exportText(dest, session.exportHtml(activePane.title));
      } catch {
        // Diálogo cancelado ou disco cheio: nada a fazer aqui.
      }
    })();
  };

  /** Liga o broadcast, pedindo confirmação quando painéis PROD receberiam input. */
  const toggleBroadcast = () => {
    const { broadcast: on, tabs: current, settings } = useAppStore.getState();
    const hasProdOpen = current.some((t) =>
      t.panes.some((p) => p.isProduction && p.status === "open"),
    );
    if (!on && !settings.broadcastSkipProd && hasProdOpen) {
      setBroadcastConfirm(true);
      return;
    }
    useAppStore.getState().toggleBroadcast();
  };

  // Atalhos globais.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const meta = isMac ? e.metaKey : e.ctrlKey;
      // Esc sai do focus mode: sem barra de abas visível, o botão de sair é a
      // única saída — e teclado tem que bastar.
      if (!meta && e.key === "Escape" && useAppStore.getState().focusMode) {
        e.preventDefault();
        void setFocus(false);
        return;
      }
      if (!meta) return;
      const store = useAppStore.getState();

      // ⌘⌥←→↑↓ — circula o foco entre os painéis da aba ativa.
      if (e.altKey && e.key.startsWith("Arrow")) {
        const tab = store.tabs.find((t) => t.id === store.activeTabId);
        if (tab && tab.panes.length > 1) {
          e.preventDefault();
          const i = tab.panes.findIndex((p) => p.id === tab.activePaneId);
          const dir = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
          const next = tab.panes[(i + dir + tab.panes.length) % tab.panes.length];
          store.setActivePane(tab.id, next.id);
          terminals.get(next.id)?.term.focus();
        }
        return;
      }

      // ⌘1…⌘9 — vai direto para a aba N (⌘9 = última, como nos navegadores).
      if (!e.shiftKey && e.key >= "1" && e.key <= "9") {
        const idx = e.key === "9" ? store.tabs.length - 1 : Number(e.key) - 1;
        const tab = store.tabs[idx];
        if (tab) {
          e.preventDefault();
          store.setActiveTab(tab.id);
        }
        return;
      }

      // ⌘⇧[ / ⌘⇧] — aba anterior/seguinte.
      if (e.shiftKey && (e.key === "[" || e.key === "]" || e.key === "{" || e.key === "}")) {
        const list = store.tabs;
        if (list.length > 1 && store.activeTabId) {
          e.preventDefault();
          const i = list.findIndex((t) => t.id === store.activeTabId);
          const dir = e.key === "[" || e.key === "{" ? -1 : 1;
          const next = list[(i + dir + list.length) % list.length];
          store.setActiveTab(next.id);
        }
        return;
      }

      if (e.key === "n") {
        e.preventDefault();
        setEditing({ ...EMPTY_CONNECTION });
      } else if (e.key === "/" || e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      } else if (e.key === "l") {
        // Foca a busca da barra lateral (abrindo-a se preciso) — dali as setas
        // já navegam pela lista de conexões.
        e.preventDefault();
        if (!store.sidebarOpen || store.sidebarRail) {
          useAppStore.setState({ sidebarOpen: true, sidebarRail: false });
        }
        window.setTimeout(() => {
          document.querySelector<HTMLInputElement>("#sidebar-search")?.focus();
        }, 30);
      } else if (e.key === "r" && !e.shiftKey) {
        const pane = activePaneOf(
          store.tabs.find((t) => t.id === store.activeTabId),
        );
        if (pane && pane.status !== "connecting") {
          e.preventDefault();
          retry(pane);
        }
      } else if ((e.key === "r" || e.key === "R") && e.shiftKey) {
        e.preventDefault();
        toggleRecording();
      } else if (e.key === "e") {
        e.preventDefault();
        store.togglePanel("sftp");
      } else if ((e.key === "c" || e.key === "C") && e.shiftKey) {
        e.preventDefault();
        store.togglePanel("docker");
      } else if (e.key === "N" && e.shiftKey) {
        // ⌘N (sem shift) já é "nova conexão" — a rede fica no ⌘⇧N.
        e.preventDefault();
        store.togglePanel("net");
      } else if ((e.key === "s" || e.key === "S") && e.shiftKey) {
        e.preventDefault();
        store.togglePanel("sys");
      } else if ((e.key === "t" || e.key === "T") && e.shiftKey) {
        e.preventDefault();
        store.togglePanel("tunnels");
      } else if ((e.key === "h" || e.key === "H") && e.shiftKey) {
        e.preventDefault();
        store.togglePanel("history");
      } else if ((e.key === "m" || e.key === "M") && e.shiftKey) {
        e.preventDefault();
        setManaging((v) => (v ? null : "keys"));
      } else if (e.key === "d" || e.key === "D") {
        // ⌘D divide lado a lado; ⌘⇧D divide empilhado (como no iTerm).
        e.preventDefault();
        splitActive(e.shiftKey ? "col" : "row");
      } else if (e.key === "k" || e.key === "t") {
        // ⌘T abre a paleta: "nova aba" aqui é escolher a que servidor conectar.
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (e.key === "w") {
        // Fecha o painel ativo; se for o último da aba, a aba vai junto.
        const tab = store.tabs.find((t) => t.id === store.activeTabId);
        if (tab) {
          e.preventDefault();
          void closePane(tab.activePaneId);
        }
      } else if (e.key === "f") {
        if (store.activeTabId) {
          e.preventDefault();
          setSearchOpen((v) => !v);
        }
      } else if (e.key === "b" || e.key === "B") {
        e.preventDefault();
        if (e.shiftKey) {
          // ⌘⇧B esconde de vez, para quem quer a tela toda.
          useAppStore.setState({ sidebarOpen: !store.sidebarOpen });
        } else if (!store.sidebarOpen) {
          useAppStore.setState({ sidebarOpen: true });
        } else {
          // ⌘B recolhe para a faixa de ícones — as conexões continuam à mão.
          store.toggleSidebar();
        }
      } else if ((e.key === "f" || e.key === "F") && e.shiftKey) {
        e.preventDefault();
        void setFocus(!useAppStore.getState().focusMode);
      } else if (e.key === ",") {
        e.preventDefault();
        setManaging((v) => (v ? null : "prefs"));
      } else if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        store.setFontSize(store.fontSize + 1);
      } else if (e.key === "-") {
        e.preventDefault();
        store.setFontSize(store.fontSize - 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closePane, setFocus]);

  // A busca é do painel ativo; trocar de aba/painel fecha a barra para não
  // buscar "no terminal errado" sem perceber.
  useEffect(() => setSearchOpen(false), [activeTabId, activeTab?.activePaneId]);

  // Com muitas abas a ativa pode estar fora da área visível — trocar por ⌘1-9
  // ou ⌘⇧[] traria o terminal sem mostrar de qual aba é.
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeTabId]);

  // Todo comando digitado em qualquer terminal vai para o histórico (o próprio
  // store respeita a preferência de não registrar).
  useEffect(() => {
    setCommandSink((connectionId, command) =>
      useAppStore.getState().recordCommand(connectionId, command),
    );
    return () => setCommandSink(null);
  }, []);

  // Zoom aplicado a todos os terminais abertos.
  useEffect(() => {
    terminals.forEach((t) => t.setFontSize(fontSize));
  }, [fontSize]);

  // Comportamento do Shift+Enter aplicado imediatamente a todos os terminais.
  useEffect(() => {
    setShiftEnterMode(shiftEnterMode);
  }, [shiftEnterMode]);

  // Broadcast: o que for digitado em qualquer painel vai para todas as sessões
  // abertas. Um único `ssh_broadcast` no backend evita N round-trips de IPC por
  // tecla.
  useEffect(() => {
    if (!broadcast) {
      setInputRouter(null);
      return;
    }
    setInputRouter((_origin, bytes) => {
      const { tabs: current, settings } = useAppStore.getState();
      const ids = current
        .flatMap((t) => t.panes)
        .filter(
          (p) =>
            p.status === "open" &&
            p.sessionId &&
            !(settings.broadcastSkipProd && p.isProduction),
        )
        .map((p) => p.sessionId as string);
      if (ids.length) void api.sshBroadcast(ids, bytes).catch(() => {});
    });
    return () => setInputRouter(null);
  }, [broadcast]);

  /** Um painel (folha da árvore): terminal + overlays de estado + foco. */
  const renderPane = (tab: Tab, paneId: string, visible: boolean) => {
    const pane = tab.panes.find((p) => p.id === paneId);
    if (!pane) return null;
    const multi = tab.panes.length > 1;
    const focused = tab.activePaneId === pane.id;

    if (pane.status === "empty") {
      return (
        <div
          className="pane-slot"
          data-multi={multi}
          data-focused={multi && focused}
          style={{ "--pane-accent": pane.color } as React.CSSProperties}
          onMouseDownCapture={() => {
            if (!focused) useAppStore.getState().setActivePane(tab.id, pane.id);
          }}
        >
          <PanePicker
            connections={connections}
            currentId={pane.connectionId || null}
            onChoose={(c) => choosePane(pane, c)}
            onCancel={() => void closePane(pane.id)}
          />
        </div>
      );
    }

    return (
      <div
        className="pane-slot"
        data-multi={multi}
        data-focused={multi && focused}
        // O anel de foco herda a identidade da conexão (vermelho em produção),
        // não o azul do sistema: com dois painéis lado a lado é o que diz de
        // qual servidor é a metade em foco.
        style={
          {
            "--pane-accent": pane.isProduction ? "var(--danger)" : pane.color,
          } as React.CSSProperties
        }
        onMouseDownCapture={() => {
          if (!focused) useAppStore.getState().setActivePane(tab.id, pane.id);
        }}
      >
        <TerminalView paneId={pane.id} visible={visible} />

        {/* `key` inclui o id do painel focado para a etiqueta reanimar a cada
            troca de foco — sem isso ela apareceria só na primeira vez. */}
        {multi && focused && (
          <div className="pane-badge" key={`badge-${tab.activePaneId}`}>
            <span className="pane-badge__dot" />
            <span className="pane-badge__name">{pane.title}</span>
            {pane.isProduction && <span className="prod-badge">PROD</span>}
          </div>
        )}

        {searchOpen && visible && focused && (
          <TerminalSearchBar paneId={pane.id} onClose={() => setSearchOpen(false)} />
        )}

        {pane.status === "connecting" && (
          <div className="term-overlay term-overlay--quiet">
            <Plug size={20} />
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Spinner />
              Conectando a {pane.title}…
            </div>
          </div>
        )}

        {pane.status === "closed" && pane.reconnectAttempt > 0 && (
          <div className="term-overlay term-overlay--quiet">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Spinner />
              Reconectando a {pane.title} — tentativa {pane.reconnectAttempt}/
              {RECONNECT_DELAYS_MS.length}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                className="btn"
                onClick={() => {
                  cancelReconnect(pane.id);
                  useAppStore.getState().updatePane(pane.id, { reconnectAttempt: 0 });
                }}
              >
                Cancelar
              </button>
              <button className="btn btn--primary" onClick={() => retry(pane)}>
                Agora
              </button>
            </div>
          </div>
        )}

        {pane.status === "closed" && pane.reconnectAttempt === 0 && pane.detail && (
          <div className="term-overlay" onMouseDown={(e) => e.stopPropagation()}>
            <div className="term-overlay__card">
              <div className="term-overlay__title">
                <TriangleAlert size={16} color="var(--danger)" />
                <span style={{ flex: 1 }}>
                  Não foi possível manter a sessão com {pane.title}
                </span>
                <button
                  className="icon-btn"
                  title="Fechar painel"
                  aria-label="Fechar painel"
                  onClick={() => void closePane(pane.id)}
                >
                  <X size={14} />
                </button>
              </div>
              <div className="term-overlay__msg">{pane.detail}</div>
              <div className="term-overlay__actions">
                <button className="btn" onClick={() => void closePane(pane.id)}>
                  Fechar painel
                </button>
                <button className="btn btn--primary" onClick={() => retry(pane)}>
                  <RotateCw size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                  Tentar de novo
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  /** Render recursivo da árvore de splits de uma aba. */
  const renderLayout = (tab: Tab, node: PaneLayout, visible: boolean): React.ReactNode => {
    if (node.type === "leaf") return renderPane(tab, node.paneId, visible);
    return (
      <SplitView
        key={node.id}
        dir={node.dir}
        ratio={node.ratio}
        onRatio={(r) => useAppStore.getState().setSplitRatio(tab.id, node.id, r)}
        a={renderLayout(tab, node.a, visible)}
        b={renderLayout(tab, node.b, visible)}
      />
    );
  };

  /** Resumo visual da aba a partir dos seus painéis. */
  const tabSummary = (t: Tab) => {
    const first = t.panes[0];
    const status = t.panes.some((p) => p.status === "open")
      ? "open"
      : t.panes.some((p) => p.status === "connecting")
        ? "connecting"
        : "closed";
    return {
      title: first?.title ?? "",
      extra: t.panes.length > 1 ? t.panes.length : 0,
      color: first?.color ?? "var(--accent)",
      icon: first?.icon ?? "server",
      isProduction: t.panes.some((p) => p.isProduction),
      status,
      detail: activePaneOf(t)?.detail ?? null,
    };
  };

  return (
    // O provider precisa envolver a árvore inteira: o Radix Tooltip lança se
    // um `Tooltip.Root` (sidebar recolhida) renderizar sem ele.
    <TooltipProvider delayDuration={250} skipDelayDuration={400}>
    <div
      className="app"
      data-platform={PLATFORM}
      data-sidebar={sidebarOpen && !focusMode}
      data-rail={sidebarRail}
      data-focus={focusMode}
      data-dim-panes={dimPanes}
    >
      {sidebarOpen && !focusMode && (
        <Sidebar
          onConnect={requestConnect}
          onConnectSplit={activeTab ? connectInSplit : undefined}
          onEdit={setEditing}
          onDuplicate={(c) => void duplicate(c)}
          onDelete={setDeleting}
          onNew={() => setEditing({ ...EMPTY_CONNECTION })}
          onManage={() => setManaging("keys")}
        />
      )}

      <main className="main">
        {focusMode && (
          <button
            className="focus-exit"
            title={`Sair do focus mode (${modShiftKey("F")} ou Esc)`}
            onClick={() => void setFocus(false)}
          >
            <Minimize2 size={13} /> sair do foco
          </button>
        )}

        <div className="tabbar">
          {/* Um único botão, sempre o mesmo ícone e sem estado "ligado": ele
              alterna a barra lateral, e quem mostra o estado é a própria
              barra estar visível ou não. */}
          <button
            className="icon-btn tabbar__toggle"
            aria-label="Alternar barra lateral"
            title={
              !sidebarOpen
                ? `Mostrar barra lateral (${modKey("B")})`
                : sidebarRail
                  ? `Expandir barra lateral (${modKey("B")}) — ${modShiftKey("B")} esconde`
                  : `Recolher para ícones (${modKey("B")}) — ${modShiftKey("B")} esconde`
            }
            onClick={() => {
              const s = useAppStore.getState();
              if (!s.sidebarOpen) useAppStore.setState({ sidebarOpen: true });
              else s.toggleSidebar();
            }}
          >
            <PanelLeft size={14} />
          </button>

          {/* Só as abas rolam; o botão de recolher e a barra de ações ficam
              fixos nas pontas. */}
          <div className="tabbar__tabs" role="tablist" aria-label="Sessões abertas">
          {tabs.map((t) => {
            const s = tabSummary(t);
            return (
              <div
                key={t.id}
                ref={t.id === activeTabId ? activeTabRef : undefined}
                className="tab"
                role="tab"
                tabIndex={t.id === activeTabId ? 0 : -1}
                aria-selected={t.id === activeTabId}
                data-active={t.id === activeTabId}
                data-dragging={dragTabId === t.id}
                draggable
                // Reordena ao passar por cima, como nos navegadores: a aba
                // arrastada troca de lugar na hora, sem marcador de inserção.
                onDragStart={(e) => {
                  setDragTabId(t.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", t.id);
                }}
                onDragOver={(e) => {
                  if (!dragTabId || dragTabId === t.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  useAppStore.getState().moveTab(dragTabId, t.id);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragTabId(null);
                }}
                onDragEnd={() => setDragTabId(null)}
                style={{ borderTopColor: t.id === activeTabId ? s.color : "transparent" }}
                onClick={() => useAppStore.getState().setActiveTab(t.id)}
              >
                <span
                  className="tab__status"
                  style={{
                    background:
                      s.status === "open"
                        ? "var(--ok)"
                        : s.status === "connecting"
                          ? "var(--warn)"
                          : "var(--danger)",
                  }}
                />
                <ConnIcon name={s.icon} size={13} color={s.color} />
                <span
                  style={{ overflow: "hidden", textOverflow: "ellipsis" }}
                  title={s.detail ?? undefined}
                >
                  {s.title}
                </span>
                {s.extra > 0 && <span className="tab__panes">⊞{s.extra}</span>}
                {s.isProduction && <span className="prod-badge">PROD</span>}
                <span
                  className="tab__close"
                  role="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void closeTab(t.id);
                  }}
                >
                  <X size={12} />
                </span>
              </div>
            );
          })}
          </div>

          <div className="toolbar">
            {broadcast && <span className="broadcast-badge">BROADCAST</span>}
            <button
              className="icon-btn"
              aria-label={`Dividir painel (${modKey("D")} lado a lado, ${modShiftKey("D")} empilhado)`}
              title={`Dividir painel (${modKey("D")} lado a lado, ${modShiftKey("D")} empilhado)`}
              disabled={!activePane}
              onClick={() => splitActive("row")}
            >
              <SquareSplitHorizontal size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label={`Diminuir fonte (${modKey("−")})`}
              title={`Diminuir fonte (${modKey("−")})`}
              onClick={() => useAppStore.getState().setFontSize(fontSize - 1)}
            >
              <Minus size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label={`Aumentar fonte (${modKey("+")})`}
              title={`Aumentar fonte (${modKey("+")})`}
              onClick={() => useAppStore.getState().setFontSize(fontSize + 1)}
            >
              <Plus size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label="Enviar o que eu digitar para todas as sessões abertas"
              data-active={broadcast}
              title="Enviar o que eu digitar para todas as sessões abertas"
              onClick={toggleBroadcast}
            >
              <Radio size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label={`Snippets — comandos salvos, digitados na sessão ativa (${modKey("K")})`}
              disabled={!activePane?.sessionId}
              title={`Snippets — comandos salvos, digitados na sessão ativa (${modKey("K")})`}
              onClick={() => {
                setPaletteSnippets(true);
                setPaletteOpen(true);
              }}
            >
              <TerminalSquare size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label="Gravar a sessão"
              data-recording={!!activePane?.recording}
              disabled={!activePane?.sessionId}
              title={
                activePane?.recording
                  ? `Gravando em ${activePane.recording} — clique para parar`
                  : "Gravar a saída desta sessão em arquivo"
              }
              onClick={toggleRecording}
            >
              <Circle size={14} fill={activePane?.recording ? "currentColor" : "none"} />
            </button>
            <button
              className="icon-btn"
              aria-label="Modo somente leitura"
              data-active={!!activePane?.readOnly}
              disabled={!activePane?.sessionId}
              title={
                activePane?.readOnly
                  ? "Somente leitura: nada do que você digitar é enviado — clique para destravar"
                  : "Travar a sessão em somente leitura (nem teclado nem broadcast escrevem)"
              }
              onClick={toggleReadOnly}
            >
              {activePane?.readOnly ? <Lock size={14} /> : <LockOpen size={14} />}
            </button>
            <button
              className="icon-btn"
              aria-label="Exportar a sessão em HTML"
              disabled={!activePane?.sessionId}
              title="Exportar o que está na tela (scrollback) em HTML, com cores"
              onClick={exportScrollback}
            >
              <FileDown size={14} />
            </button>
            <FilesToolbarButton
              open={openPanel === "sftp"}
              sessionId={activePane?.sessionId}
              isLocal={isLocalPane}
            />
            <button
              className="icon-btn"
              aria-label={`Containers e Kubernetes (${modShiftKey("C")})`}
              data-active={openPanel === "docker"}
              disabled={!activePane?.sessionId}
              title={
                isLocalPane
                  ? `Containers e Kubernetes desta máquina: Docker, Podman, k3s (${modShiftKey("C")})`
                  : `Containers e Kubernetes deste host: Docker, Podman, k3s (${modShiftKey("C")})`
              }
              onClick={() => useAppStore.getState().togglePanel("docker")}
            >
              <Container size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label={`Rede do host (${modShiftKey("N")})`}
              data-active={openPanel === "net"}
              disabled={!activePane?.sessionId}
              title={
                isLocalPane
                  ? `Rede desta máquina: IP, máscara, gateway e DNS (${modShiftKey("N")})`
                  : `Rede deste host: IP, máscara, gateway e DNS (${modShiftKey("N")})`
              }
              onClick={() => useAppStore.getState().togglePanel("net")}
            >
              <Network size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label={`Sistema do host (${modShiftKey("S")})`}
              data-active={openPanel === "sys"}
              disabled={!activePane?.sessionId}
              title={
                isLocalPane
                  ? `Sistema desta máquina: carga, memória, disco, processos (${modShiftKey("S")})`
                  : `Sistema deste host: carga, memória, disco, serviços, portas (${modShiftKey("S")})`
              }
              onClick={() => useAppStore.getState().togglePanel("sys")}
            >
              <Gauge size={14} />
            </button>
            <CopyPubkeyButton
              key={activePane?.sessionId ?? "none"}
              sessionId={activePane?.sessionId}
              local={isLocalPane}
            />
            <button
              className="icon-btn"
              aria-label="Painel de túneis"
              data-active={openPanel === "tunnels"}
              disabled={isLocalPane || !activePane?.sessionId}
              title={
                isLocalPane
                  ? "Túneis exigem sessão SSH"
                  : "Túneis desta conexão (port forwarding)"
              }
              onClick={() => useAppStore.getState().togglePanel("tunnels")}
            >
              <Cable size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label={`Histórico de comandos (${modShiftKey("H")})`}
              data-active={openPanel === "history"}
              disabled={!activePane?.sessionId}
              title={`Comandos digitados nesta sessão — clique para rodar de novo (${modShiftKey("H")})`}
              onClick={() => useAppStore.getState().togglePanel("history")}
            >
              <History size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label={`Focus mode — tela cheia só com o terminal (${modShiftKey("F")})`}
              data-active={focusMode}
              title={`Focus mode — tela cheia só com o terminal (${modShiftKey("F")})`}
              onClick={() => void setFocus(!focusMode)}
            >
              <Maximize2 size={14} />
            </button>
            <button
              className="icon-btn"
              aria-label={`Configurações (${modKey(",")})`}
              title={`Configurações (${modKey(",")})`}
              onClick={() => setManaging("prefs")}
            >
              <SettingsIcon size={14} />
            </button>
          </div>
        </div>

        {activePane && (
          <div
            className="session-strip"
            data-production={activePane.isProduction}
            style={activePane.isProduction ? undefined : { background: activePane.color }}
          >
            {activePane.readOnly && <span className="session-strip__tag">somente leitura</span>}
          </div>
        )}

        <div className="workarea" data-broadcast={broadcast}>
          {tabs.length === 0 ? (
            <div className="empty">
              <TerminalIcon size={30} />
              <div>Escolha um servidor na barra lateral para conectar.</div>
              <div>
                <span className="kbd">{modKey("K")}</span> abre a busca rápida ·{" "}
                <span className="kbd">{modKey("D")}</span> divide o painel
              </div>
            </div>
          ) : (
            tabs.map((t) => (
              <div
                key={t.id}
                className="term-slot"
                style={{ display: t.id === activeTabId ? "flex" : "none" }}
              >
                {renderLayout(t, t.layout, t.id === activeTabId)}
              </div>
            ))
          )}

          {openPanel === "sftp" && activePane?.sessionId && (
            <FilesPanel
              key={activePane.sessionId}
              sessionId={activePane.sessionId}
              connectionId={activePane.connectionId}
              local={isLocalPane}
            />
          )}
          {openPanel === "docker" && activePane?.sessionId && (
            <DockerPanel
              key={activePane.sessionId}
              sessionId={activePane.sessionId}
              local={isLocalPane}
            />
          )}
          {openPanel === "net" && activePane?.sessionId && (
            <NetworkPanel
              key={activePane.sessionId}
              sessionId={activePane.sessionId}
              local={isLocalPane}
            />
          )}
          {openPanel === "sys" && activePane?.sessionId && (
            <SystemPanel
              key={activePane.sessionId}
              sessionId={activePane.sessionId}
              connectionId={activePane.connectionId}
              local={isLocalPane}
            />
          )}
          {openPanel === "history" && activePane?.sessionId && (
            <HistoryPanel
              sessionId={activePane.sessionId}
              connectionId={activePane.connectionId}
              connectionName={activePane.title}
              isProduction={activePane.isProduction}
            />
          )}
          {openPanel === "tunnels" && remoteSessionId && activePane && (
            <TunnelsPanel
              key={remoteSessionId}
              sessionId={remoteSessionId}
              connectionId={activePane.connectionId}
            />
          )}
        </div>
      </main>

      {editing && <ConnectionSheet initial={editing} onClose={() => setEditing(null)} />}
      {managing !== null && (
        <ManagePanel
          activeSessionId={activePane?.status === "open" ? activePane.sessionId : null}
          activeSessionTitle={activePane?.title ?? null}
          initialTab={managing}
          onClose={() => setManaging(null)}
        />
      )}
      {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
      {paletteOpen && (
        <CommandPalette
          hasSession={!!activePane?.sessionId}
          canSplit={!!activeTab}
          only={paletteSnippets ? "snippets" : undefined}
          onRun={runPalette}
          onClose={() => {
            setPaletteOpen(false);
            setPaletteSnippets(false);
          }}
        />
      )}

      {restoreOffer && (
        <ConfirmDialog
          title="Restaurar sessão anterior"
          confirmLabel={`Reconectar (${restoreOffer.length})`}
          message={
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <History size={15} color="var(--accent)" />
                Estas conexões estavam abertas quando o app foi fechado:
              </div>
              <ul style={{ margin: 0, paddingLeft: 20 }}>
                {restoreOffer.map((c) => (
                  <li key={c.id}>
                    {c.name}
                    {c.isProduction && (
                      <span className="prod-badge" style={{ marginLeft: 6 }}>
                        PROD
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          }
          onConfirm={() => {
            const list = restoreOffer;
            setRestoreOffer(null);
            for (const c of list) {
              pending.current = null;
              placement.current = null;
              void startConnect(c);
            }
          }}
          onCancel={() => setRestoreOffer(null)}
        />
      )}

      {broadcastConfirm && (
        <ConfirmDialog
          title="Broadcast com sessões de produção"
          danger
          confirmLabel="Ligar mesmo assim"
          message={
            <>
              Há sessões <b>PROD</b> abertas e a opção de ignorá-las está desligada. Tudo
              o que você digitar será enviado <b>também para produção</b>.
            </>
          }
          onConfirm={() => {
            setBroadcastConfirm(false);
            useAppStore.getState().toggleBroadcast();
          }}
          onCancel={() => setBroadcastConfirm(false)}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title="Excluir conexão"
          danger
          confirmLabel="Excluir"
          message={
            <>
              Excluir <b>{deleting.name}</b> ({deleting.username}@{deleting.host})? As
              sessões já abertas continuam funcionando.
            </>
          }
          onConfirm={() => {
            const c = deleting;
            setDeleting(null);
            void (async () => {
              await api.connDelete(c.id);
              await useAppStore.getState().reloadConnections();
            })();
          }}
          onCancel={() => setDeleting(null)}
        />
      )}

      {prodConfirm && (
        <ConfirmDialog
          title="Conectar em produção"
          danger
          confirmLabel="Conectar"
          message={
            <>
              <b>{prodConfirm.name}</b> está marcado como produção (
              {prodConfirm.username}@{prodConfirm.host}). O painel vai ficar com faixa
              vermelha enquanto a sessão estiver aberta.
            </>
          }
          onConfirm={() => {
            const c = prodConfirm;
            setProdConfirm(null);
            void startConnect(c);
          }}
          onCancel={() => {
            setProdConfirm(null);
            placement.current = null;
          }}
        />
      )}

      {hostKey && (
        <HostKeyDialog
          prompt={hostKey}
          onTrust={() => {
            const p = pending.current;
            const hk = hostKey;
            setHostKey(null);
            void (async () => {
              await api.hostKeyTrust(hk.host, hk.port, hk.algorithm, hk.fingerprint);
              if (p) await startConnect(p.connection, p.secret, p.jumpSecret);
            })();
          }}
          onCancel={() => {
            setHostKey(null);
            const p = pending.current;
            if (p) {
              useAppStore.getState().updatePane(p.paneId, {
                status: "closed",
                detail: "host key recusada",
              });
              terminals.get(p.paneId)?.markClosed("host key recusada");
            }
            pending.current = null;
          }}
        />
      )}

      {authPrompt && (
        <AuthDialog
          prompt={authPrompt}
          onSubmit={(secret) => {
            const p = pending.current;
            const forJump = authPrompt.forJump;
            setAuthPrompt(null);
            if (!p) return;
            // Segredo do bastion e do destino viajam separados — reaproveitar o
            // mesmo campo fazia o diálogo entrar em loop com bastion por senha.
            if (forJump) void startConnect(p.connection, p.secret, secret);
            else void startConnect(p.connection, secret, p.jumpSecret);
          }}
          onCancel={() => {
            setAuthPrompt(null);
            const p = pending.current;
            if (p) {
              useAppStore.getState().updatePane(p.paneId, {
                status: "closed",
                detail: "autenticação cancelada",
              });
              terminals.get(p.paneId)?.markClosed("autenticação cancelada");
            }
            pending.current = null;
          }}
        />
      )}
    </div>
    </TooltipProvider>
  );
}

/**
 * Divisão com divisor arrastável. `ratio` é a fração da primeira metade;
 * arrastar chama `onRatio` e os terminais se reajustam pelo ResizeObserver.
 */
function SplitView({
  dir,
  ratio,
  onRatio,
  a,
  b,
}: {
  dir: SplitDir;
  ratio: number;
  onRatio: (r: number) => void;
  a: React.ReactNode;
  b: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const move = (ev: MouseEvent) => {
      const frac =
        dir === "row"
          ? (ev.clientX - rect.left) / rect.width
          : (ev.clientY - rect.top) / rect.height;
      onRatio(Math.min(0.85, Math.max(0.15, frac)));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <div ref={ref} className={`split split--${dir}`}>
      <div className="split__cell" style={{ flexGrow: ratio }}>
        {a}
      </div>
      <div className="split__divider" onMouseDown={onMouseDown} />
      <div className="split__cell" style={{ flexGrow: 1 - ratio }}>
        {b}
      </div>
    </div>
  );
}

function FilesToolbarButton({
  open,
  sessionId,
  isLocal,
}: {
  open: boolean;
  sessionId?: string | null;
  isLocal: boolean;
}) {
  const runningTransfers = useTransferQueue((s) =>
    sessionId
      ? s.items.filter(
          (t) =>
            t.sessionId === sessionId && (t.status === "running" || t.status === "queued"),
        ).length
      : 0,
  );
  const runningZipCount = useZipQueue((s) =>
    sessionId
      ? s.jobs.filter((j) => j.sessionId === sessionId && j.status === "running").length
      : 0,
  );
  const firstZipPct = useZipQueue((s) => {
    if (!sessionId) return null;
    const job = s.jobs.find((j) => j.sessionId === sessionId && j.status === "running");
    if (!job) return null;
    const p = job.progress;
    if (p.phase === "downloading" && p.bytesTotal > 0) {
      return Math.min(100, Math.round((p.bytesDone / p.bytesTotal) * 100));
    }
    if (p.phase === "zipping" && p.filesTotal > 0) {
      return Math.min(100, Math.round((p.filesDone / p.filesTotal) * 100));
    }
    return null;
  });
  const activeCount = runningTransfers + runningZipCount;

  const baseTitle = isLocal
    ? `Explorador de arquivos desta máquina e Docker (${modKey("E")})`
    : `Arquivos deste host: Explorador e SFTP (${modKey("E")})`;

  let bgSuffix = "";
  if (activeCount > 0) {
    const pctText = firstZipPct !== null ? ` (${firstZipPct}%)` : "";
    bgSuffix = ` — ${activeCount} ${activeCount === 1 ? "tarefa ativa" : "tarefas ativas"}${pctText}`;
  }

  return (
    <button
      className="icon-btn"
      aria-label={`Arquivos: Explorador e SFTP (${modKey("E")})`}
      data-active={open}
      disabled={!sessionId}
      title={`${baseTitle}${bgSuffix}`}
      onClick={() => useAppStore.getState().togglePanel("sftp")}
    >
      <FolderTree size={14} />
      {activeCount > 0 && !open && <span className="icon-btn__dot" aria-hidden="true" />}
    </button>
  );
}
