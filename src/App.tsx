import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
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
  Network,
  Plug,
  Radio,
  RotateCw,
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
import type { TabKey as ManageTab } from "./connections/ManagePanel";
import { api, asAppError } from "./lib/ipc";
import { isMac, modKey, modShiftKey, PLATFORM } from "./lib/platform";
import { isLocalConnection, WSL_CONNECTION_ID } from "./lib/types";
import type {
  AppError,
  AuthPrompt,
  Connection,
  HostKeyPrompt,
  SessionClosed,
} from "./lib/types";
import { TooltipProvider } from "./components/ui/tooltip";
import { useTransferQueue } from "./sftp/queue";
import { useZipQueue } from "./files/zipQueue";
import { HomeView } from "./home/HomeView";
import { useUiTheme } from "./lib/theme";
import { BroadcastBar, Rail, StatusBar } from "./shell/Shell";
import { HeadVitals } from "./system/HeadVitals";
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
  isBroadcastMember,
  resolveConnection,
  useAppStore,
  type Pane,
  type PaneLayout,
  type PanelKind,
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

// Os painéis só entram em cena quando o usuário os abre; carregá-los sob
// demanda tira esse código da partida do app.
const ManagePanel = lazy(() =>
  import("./connections/ManagePanel").then((m) => ({ default: m.ManagePanel })),
);
const FilesPanel = lazy(() => import("./files/FilesPanel").then((m) => ({ default: m.FilesPanel })));
const DockerPanel = lazy(() =>
  import("./docker/DockerPanel").then((m) => ({ default: m.DockerPanel })),
);
const NetworkPanel = lazy(() =>
  import("./network/NetworkPanel").then((m) => ({ default: m.NetworkPanel })),
);
const SystemPanel = lazy(() =>
  import("./system/SystemPanel").then((m) => ({ default: m.SystemPanel })),
);
const HistoryPanel = lazy(() =>
  import("./history/HistoryPanel").then((m) => ({ default: m.HistoryPanel })),
);
const TunnelsPanel = lazy(() =>
  import("./tunnels/TunnelsPanel").then((m) => ({ default: m.TunnelsPanel })),
);

const panelLoading = (
  <div className="panel-loading" role="status" aria-label="Carregando">
    <Spinner />
  </div>
);

export default function App() {
  const tabs = useAppStore((s) => s.tabs);
  const connections = useAppStore((s) => s.connections);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const broadcast = useAppStore((s) => s.broadcast);
  const fontSize = useAppStore((s) => s.fontSize);
  const wslDistros = useAppStore((s) => s.wslDistros);
  const screen = useAppStore((s) => s.screen);
  const broadcastExcluded = useAppStore((s) => s.broadcastExcluded);
  const broadcastSkipProd = useAppStore((s) => s.settings.broadcastSkipProd);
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

  useUiTheme();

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
    // Pedir uma conexão leva ao workspace, venha o pedido da tela inicial, dos
    // ajustes ou da paleta. A reconexão automática não passa por aqui — ela
    // não pode tirar o usuário de onde está.
    setManaging(null);
    if (where && useAppStore.getState().tabs.length) useAppStore.getState().setScreen("work");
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
        // Vai para o painel de servidores com a busca em foco — dali as setas
        // já navegam pela lista de conexões.
        e.preventDefault();
        setManaging(null);
        store.setScreen("home");
        window.setTimeout(() => {
          document.querySelector<HTMLInputElement>("#home-search")?.focus();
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
        // ⌘B alterna entre o painel de servidores e a sessão em que se estava.
        e.preventDefault();
        setManaging(null);
        store.setScreen(store.screen === "home" && store.tabs.length ? "work" : "home");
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
    let chain: Promise<void> = Promise.resolve();
    setInputRouter((origin, bytes) => {
      const { tabs: current, settings, broadcastExcluded: excluded } = useAppStore.getState();
      const ids = current
        .flatMap((t) => t.panes)
        .filter((p) => isBroadcastMember(p, excluded, settings.broadcastSkipProd))
        .map((p) => p.sessionId as string);
      // Digitar num painel fora do grupo é digitar só nele: tirar uma sessão do
      // broadcast não pode deixá-la muda nem fazê-la comandar as outras.
      // Um envio por vez: pedidos simultâneos não têm ordem garantida no
      // backend, e aqui a ordem é a das teclas.
      const send = async () => {
        if (ids.includes(origin)) await api.sshBroadcast(ids, bytes);
        else await api.sshWrite(origin, bytes);
      };
      chain = chain.then(send).catch(() => {});
    });
    return () => setInputRouter(null);
  }, [broadcast]);

  /** Um painel (folha da árvore): terminal + overlays de estado + foco. */
  const renderPane = (tab: Tab, paneId: string, visible: boolean) => {
    const pane = tab.panes.find((p) => p.id === paneId);
    if (!pane) return null;
    const multi = tab.panes.length > 1;
    const focused = tab.activePaneId === pane.id;
    const inGroup = isBroadcastMember(pane, broadcastExcluded, broadcastSkipProd);
    const canJoin = !pane.readOnly && !(broadcastSkipProd && pane.isProduction);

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
        data-bcast={broadcast && inGroup}
        onMouseDownCapture={() => {
          if (!focused) useAppStore.getState().setActivePane(tab.id, pane.id);
        }}
      >
        <TerminalView paneId={pane.id} visible={visible} />

        {/* Como no Termius: com o broadcast ligado, cada painel mostra se está
            no grupo e deixa entrar ou sair dali mesmo, sem ir até a barra. */}
        {broadcast && pane.status === "open" && (
          <button
            className="pane-bcast"
            data-on={inGroup}
            aria-pressed={inGroup}
            disabled={!canJoin}
            title={
              !canJoin
                ? "Fora do broadcast (produção protegida ou somente leitura)"
                : inGroup
                  ? "Recebendo broadcast — clique para tirar este painel do grupo"
                  : "Fora do broadcast — clique para incluir este painel"
            }
            onClick={() => useAppStore.getState().toggleBroadcastPane(pane.id)}
          >
            <Radio size={12} />
            {inGroup ? "no grupo" : "fora"}
          </button>
        )}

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

  /** Tela em cena: ajustes têm precedência; sem sessão, só existe o início. */
  const shellScreen: "home" | "work" | "settings" =
    managing !== null ? "settings" : screen === "home" || tabs.length === 0 ? "home" : "work";

  const paneConnection = activePane
    ? resolveConnection(connections, wslDistros, activePane.connectionId)
    : undefined;
  const paneAddress = !paneConnection
    ? ""
    : isLocalPane
      ? paneConnection.host
      : `${paneConnection.username}@${paneConnection.host}${
          paneConnection.port !== 22 ? `:${paneConnection.port}` : ""
        }`;

  return (
    // O provider precisa envolver a árvore inteira: o Radix Tooltip lança se
    // um `Tooltip.Root` (sidebar recolhida) renderizar sem ele.
    <TooltipProvider delayDuration={250} skipDelayDuration={400}>
    <div
      className="app"
      data-platform={PLATFORM}
      data-focus={focusMode}
      data-dim-panes={dimPanes}
    >
      <div className="app__body">
        {!focusMode && (
          <Rail
            screen={shellScreen}
            onHome={() => {
              setManaging(null);
              useAppStore.getState().setScreen("home");
            }}
            onSettings={() => setManaging((v) => (v ? null : "prefs"))}
            onNewSession={() => setPaletteOpen(true)}
            onCloseTab={(id) => void closeTab(id)}
            onSelectTab={(id) => {
              setManaging(null);
              useAppStore.getState().setActiveTab(id);
            }}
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

          {shellScreen === "settings" && managing !== null && (
            <Suspense fallback={panelLoading}>
              <ManagePanel
                activeSessionId={activePane?.status === "open" ? activePane.sessionId : null}
                activeSessionTitle={activePane?.title ?? null}
                initialTab={managing}
                onClose={() => setManaging(null)}
              />
            </Suspense>
          )}

          {shellScreen === "home" && (
            <HomeView
              onConnect={requestConnect}
              onConnectSplit={activeTab ? connectInSplit : undefined}
              onEdit={setEditing}
              onDuplicate={(c) => void duplicate(c)}
              onDelete={setDeleting}
              onNew={() => setEditing({ ...EMPTY_CONNECTION })}
              onImport={() => setManaging("import")}
            />
          )}

          {/* O workspace fica montado mesmo fora de cena: os terminais vivem
              aqui, e desmontar perderia o anexo do xterm ao voltar. */}
          <div
            className="workspace"
            style={{ display: shellScreen === "work" ? "flex" : "none" }}
          >
            {activePane && (
              <header className="ws-head" data-tauri-drag-region>
                <span className="ws-head__icon" style={{ color: activePane.color }}>
                  <ConnIcon name={activePane.icon} size={20} color={activePane.color} />
                </span>
                <div className="ws-head__id">
                  <span className="ws-head__title">
                    {activePane.title}
                    {activePane.isProduction && <span className="prod-badge">PROD</span>}
                    {activeTab && activeTab.panes.length > 1 && (
                      <span className="ws-head__panes">
                        painel {activeTab.panes.findIndex((p) => p.id === activePane.id) + 1} de{" "}
                        {activeTab.panes.length}
                      </span>
                    )}
                  </span>
                  <span className="ws-head__sub">
                    <span className="ws-head__addr">{paneAddress}</span>
                    <span className="ws-head__state" data-status={activePane.status}>
                      <span className="ws-head__dot" />
                      {activePane.status === "open"
                        ? "conectado"
                        : activePane.status === "connecting"
                          ? "conectando…"
                          : activePane.status === "empty"
                            ? "escolha um servidor"
                            : "desconectado"}
                    </span>
                  </span>
                </div>

                {activePane.status === "open" && activePane.sessionId && shellScreen === "work" && (
                  <HeadVitals
                    key={activePane.sessionId}
                    sessionId={activePane.sessionId}
                    onOpen={() => useAppStore.getState().setPanel("sys")}
                  />
                )}

                <div className="ws-head__actions">
                  <button
                    className="btn btn--sm ws-action"
                    title={`Dividir painel (${modKey("D")} lado a lado, ${modShiftKey("D")} empilhado)`}
                    onClick={() => {
                      useAppStore.getState().setPanel(null);
                      splitActive("row");
                    }}
                  >
                    <SquareSplitHorizontal size={14} />
                    <span>Dividir</span>
                  </button>
                  <button
                    className="btn btn--sm ws-action"
                    data-active={broadcast}
                    aria-pressed={broadcast}
                    title="Replicar o que eu digitar em várias sessões ao mesmo tempo"
                    onClick={toggleBroadcast}
                  >
                    <Radio size={14} />
                    <span>Broadcast</span>
                  </button>
                  <button
                    className="btn btn--sm ws-action"
                    data-recording={!!activePane.recording}
                    aria-pressed={!!activePane.recording}
                    disabled={!activePane.sessionId}
                    title={
                      activePane.recording
                        ? `Gravando em ${activePane.recording} — clique para parar`
                        : `Gravar a saída desta sessão em arquivo (${modShiftKey("R")})`
                    }
                    onClick={toggleRecording}
                  >
                    <Circle size={13} fill={activePane.recording ? "currentColor" : "none"} />
                    <span>{activePane.recording ? "Gravando" : "Gravar"}</span>
                  </button>
                  <button
                    className="btn btn--sm ws-action"
                    data-active={!!activePane.readOnly}
                    aria-pressed={!!activePane.readOnly}
                    disabled={!activePane.sessionId}
                    title={
                      activePane.readOnly
                        ? "Somente leitura: nada do que você digitar é enviado — clique para destravar"
                        : "Travar a sessão em somente leitura (nem teclado nem broadcast escrevem)"
                    }
                    onClick={toggleReadOnly}
                  >
                    {activePane.readOnly ? <Lock size={14} /> : <LockOpen size={14} />}
                    <span>Somente leitura</span>
                  </button>

                  <span className="ws-head__sep" />

                  <button
                    className="icon-btn"
                    aria-label="Snippets"
                    disabled={!activePane.sessionId}
                    title={`Snippets — comandos salvos, digitados na sessão ativa (${modKey("K")})`}
                    onClick={() => {
                      setPaletteSnippets(true);
                      setPaletteOpen(true);
                    }}
                  >
                    <TerminalSquare size={15} />
                  </button>
                  <button
                    className="icon-btn"
                    aria-label="Exportar a sessão em HTML"
                    disabled={!activePane.sessionId}
                    title="Exportar o que está na tela (scrollback) em HTML, com cores"
                    onClick={exportScrollback}
                  >
                    <FileDown size={15} />
                  </button>
                  <CopyPubkeyButton
                    key={activePane.sessionId ?? "none"}
                    sessionId={activePane.sessionId}
                    local={isLocalPane}
                  />
                  <button
                    className="icon-btn"
                    aria-label="Focus mode"
                    title={`Focus mode — tela cheia só com o terminal (${modShiftKey("F")})`}
                    onClick={() => void setFocus(true)}
                  >
                    <Maximize2 size={15} />
                  </button>
                  <button
                    className="icon-btn"
                    aria-label="Fechar sessão"
                    title={`Fechar este painel (${modKey("W")})`}
                    onClick={() => void closePane(activePane.id)}
                  >
                    <X size={15} />
                  </button>
                </div>
              </header>
            )}

            {activePane && (
              <div className="ws-tabs" role="tablist" aria-label="Áreas do servidor">
                {VIEWS.map((v) => {
                  const disabled =
                    v.kind !== null &&
                    (!activePane.sessionId || (v.kind === "tunnels" && isLocalPane));
                  return (
                    <button
                      key={v.kind ?? "terminal"}
                      className="ws-tab"
                      role="tab"
                      aria-selected={openPanel === v.kind}
                      data-active={openPanel === v.kind}
                      disabled={disabled}
                      title={
                        v.kind === "tunnels" && isLocalPane
                          ? "Túneis exigem sessão SSH"
                          : v.hint
                      }
                      onClick={() => useAppStore.getState().setPanel(v.kind)}
                    >
                      <v.icon size={14} />
                      {v.label}
                      {v.kind === "sftp" && <FilesActivity sessionId={activePane.sessionId} />}
                    </button>
                  );
                })}
              </div>
            )}

            {broadcast && <BroadcastBar onStop={toggleBroadcast} />}

            <div className="workarea" data-view={openPanel ?? "terminal"}>
              <div className="workarea__terms" style={{ display: openPanel ? "none" : "flex" }}>
                {tabs.map((t) => {
                  const shown = t.id === activeTabId && shellScreen === "work" && !openPanel;
                  return (
                    <div
                      key={t.id}
                      className="term-slot"
                      style={{ display: t.id === activeTabId ? "flex" : "none" }}
                    >
                      {renderLayout(t, t.layout, shown)}
                    </div>
                  );
                })}
              </div>

              <Suspense fallback={panelLoading}>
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
              </Suspense>
            </div>
          </div>
        </main>
      </div>

      {!focusMode && (
        <StatusBar
          onOpenFiles={() => {
            setManaging(null);
            const st = useAppStore.getState();
            if (st.tabs.length) {
              st.setScreen("work");
              st.setPanel("sftp");
            }
          }}
        />
      )}

      {editing && <ConnectionSheet initial={editing} onClose={() => setEditing(null)} />}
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

/** Áreas do workspace, na ordem das abas. `null` é o terminal. */
const VIEWS: {
  kind: PanelKind;
  label: string;
  hint: string;
  icon: typeof TerminalIcon;
}[] = [
  { kind: null, label: "Terminal", hint: "Terminal da sessão", icon: TerminalIcon },
  { kind: "sftp", label: "Arquivos", hint: `Explorador e SFTP (${modKey("E")})`, icon: FolderTree },
  {
    kind: "docker",
    label: "Containers",
    hint: `Docker, Podman e Kubernetes (${modShiftKey("C")})`,
    icon: Container,
  },
  {
    kind: "sys",
    label: "Sistema",
    hint: `Carga, memória, disco, serviços e portas (${modShiftKey("S")})`,
    icon: Gauge,
  },
  { kind: "net", label: "Rede", hint: `IP, máscara, gateway e DNS (${modShiftKey("N")})`, icon: Network },
  { kind: "tunnels", label: "Túneis", hint: `Port forwarding (${modShiftKey("T")})`, icon: Cable },
  {
    kind: "history",
    label: "Histórico",
    hint: `Comandos já digitados (${modShiftKey("H")})`,
    icon: History,
  },
];

/** Contador na aba Arquivos: transferências e compactações em andamento. */
function FilesActivity({ sessionId }: { sessionId?: string | null }) {
  const transfers = useTransferQueue((s) =>
    sessionId
      ? s.items.filter(
          (t) =>
            t.sessionId === sessionId && (t.status === "running" || t.status === "queued"),
        ).length
      : 0,
  );
  const zips = useZipQueue((s) =>
    sessionId
      ? s.jobs.filter((j) => j.sessionId === sessionId && j.status === "running").length
      : 0,
  );
  const count = transfers + zips;
  if (count === 0) return null;
  return (
    <span className="ws-tab__count" title={`${count} em andamento`}>
      {count}
    </span>
  );
}
