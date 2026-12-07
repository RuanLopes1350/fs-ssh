import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { api } from "../lib/ipc";
import { isWindows } from "../lib/platform";
import { terminals } from "../terminal/registry";
import { isLocalConnection, LOCAL_CONNECTION_ID, WSL_CONNECTION_ID } from "../lib/types";
import type {
  Connection,
  ExplorerTarget,
  FilesPanelMode,
  Folder,
  Identity,
  Snippet,
  Theme,
  TerminalPalette,
  WslDistro,
} from "../lib/types";

/** Uma sessão SSH viva dentro de uma aba (a aba pode ter vários painéis). */
export interface Pane {
  /** Id do painel — também é a chave do `TerminalSession` no mapa de terminais. */
  id: string;
  connectionId: string;
  title: string;
  color: string;
  icon: string;
  isProduction: boolean;
  /** Sessão de observação: o backend recusa escrita enquanto estiver ligado. */
  readOnly?: boolean;
  /** `empty` = painel recém-dividido mostrando o seletor de servidor. */
  status: "empty" | "connecting" | "open" | "closed";
  sessionId: string | null;
  detail: string | null;
  /** Caminho da gravação em andamento, se houver. */
  recording?: string | null;
  /**
   * Painel lateral aberto nesta sessão.
   *
   * É por painel, não global: abrir os containers de um servidor não faz
   * sentido continuar aberto ao trocar para outro.
   */
  panel?: PanelKind;
  /** Aba interna do painel de arquivos (`explorer` ou `sftp`). */
  filesMode?: FilesPanelMode;
  /** Alvo selecionado no Explorador (host ou container Docker). */
  explorerTarget?: ExplorerTarget;
  /** Tentativa atual do auto-reconnect (0 = não está reconectando). */
  reconnectAttempt: number;
}

export type SplitDir = "row" | "col";

/** Painel lateral da sessão: arquivos, containers, rede, sistema, túneis ou histórico. */
export type PanelKind = "sftp" | "docker" | "net" | "sys" | "tunnels" | "history" | null;

/** Um comando digitado no terminal, guardado para ser rodado de novo. */
export interface CommandEntry {
  id: string;
  command: string;
  connectionId: string;
  /** Nome do servidor na hora em que o comando rodou (a conexão pode sumir). */
  connectionName: string;
  /** ISO de quando o comando foi digitado. */
  at: string;
}

/** Teto do histórico: acima disso o mais antigo sai. */
const HISTORY_LIMIT = 1000;

/** Árvore binária de layout: folha = painel, nó = divisão com proporção. */
export type PaneLayout =
  | { type: "leaf"; paneId: string }
  | { type: "split"; id: string; dir: SplitDir; ratio: number; a: PaneLayout; b: PaneLayout };

export interface Tab {
  id: string;
  panes: Pane[];
  layout: PaneLayout;
  activePaneId: string;
}

/** Modo de quebra de linha ao pressionar Shift+Enter no terminal. */
export type ShiftEnterMode = "auto" | "csi-u" | "alt-enter" | "paste-nl";

/** Preferências persistidas — a tela de configurações edita isto. */
export interface Settings {
  /** Reabrir as abas da última sessão ao iniciar (pergunta antes de conectar). */
  restoreTabs: boolean;
  /** Broadcast ignora abas marcadas como produção. */
  broadcastSkipProd: boolean;
  /** Reconectar sozinho quando a conexão cai (com backoff). */
  autoReconnect: boolean;
  /** Gravar a saída de toda sessão nova automaticamente. */
  autoRecord: boolean;
  /** Shell do terminal local; vazio usa o `$SHELL` do sistema (ou PowerShell no Windows). */
  localShell: string;
  /** Comando do WSL; vazio usa `wsl ~`. */
  wslShell: string;
  /** Exibir atalho dedicado ao WSL na barra lateral. */
  showWslInSidebar: boolean;
  /** Escurecer os painéis sem foco quando a aba está dividida. */
  dimInactivePanes: boolean;
  /** Guardar os comandos digitados no terminal (painel de histórico). */
  recordHistory: boolean;
  /**
   * Formato da gravação de sessão: `text` (legível) ou `cast` (asciinema, com
   * timing e replay no player embutido).
   */
  recordFormat: "text" | "cast";
  /** Sequência enviada ao pressionar Shift+Enter no terminal. */
  shiftEnterMode: ShiftEnterMode;
  /** Tema da interface (o terminal mantém a paleta de cada conexão). */
  uiTheme: UiTheme;
}

export type UiTheme = "system" | "light" | "dark";

/** Tela em primeiro plano: o painel de servidores ou o workspace da sessão. */
export type Screen = "home" | "work";

/** Conexão sintética do terminal local — nunca vai para o banco. */
export const LOCAL_CONNECTION: Connection = {
  id: LOCAL_CONNECTION_ID,
  name: "Terminal local",
  host: isWindows ? "PowerShell" : "shell desta máquina",
  port: 0,
  username: "",
  authMethod: "auto",
  identityId: null,
  jumpHostId: null,
  folderId: null,
  color: "#8b95a7",
  icon: "laptop",
  themeId: null,
  isProduction: false,
  readOnly: false,
  notes: "",
  createdAt: "",
  lastUsedAt: null,
  useCount: 0,
};

/** Conexão sintética do WSL genérico (fallback / comando customizado) — nunca vai para o banco. */
export const WSL_CONNECTION: Connection = {
  id: WSL_CONNECTION_ID,
  name: "WSL (Linux)",
  host: "WSL",
  port: 0,
  username: "",
  authMethod: "auto",
  identityId: null,
  jumpHostId: null,
  folderId: null,
  color: "#f97316",
  icon: "wsl:linux",
  themeId: null,
  isProduction: false,
  readOnly: false,
  notes: "Subsistema Windows para Linux",
  createdAt: "",
  lastUsedAt: null,
  useCount: 0,
};

const WSL_ICON_COLORS: Record<string, string> = {
  ubuntu: "#e95420",
  debian: "#d70a53",
  alpine: "#0d597f",
  arch: "#1793d1",
  fedora: "#51a2da",
  kali: "#367bf0",
  opensuse: "#73ba25",
  rocky: "#10b981",
  alma: "#0f9d58",
  redhat: "#ee0000",
  centos: "#932279",
  nixos: "#5277c3",
};

/** Converte uma distribuição WSL em `Connection` sintética para a UI. */
export function wslDistroToConnection(d: WslDistro): Connection {
  return {
    ...LOCAL_CONNECTION,
    id: d.id,
    name: d.name,
    host: "WSL",
    color: WSL_ICON_COLORS[d.icon] ?? "#f97316",
    // Prefixo `wsl:`: o ícone da distro com a marca do WSL no canto, para
    // um "Ubuntu" do WSL não se confundir com um servidor Ubuntu por SSH.
    icon: `wsl:${d.icon || "linux"}`,
  };
}

/** Resolve uma conexão pelo id entre SSH salvas, terminal local e distros WSL. */
export function resolveConnection(
  connections: Connection[],
  wslDistros: Connection[],
  id: string,
): Connection | undefined {
  if (id === LOCAL_CONNECTION_ID) return LOCAL_CONNECTION;
  if (id === WSL_CONNECTION_ID) return WSL_CONNECTION;
  return wslDistros.find((d) => d.id === id) ?? connections.find((c) => c.id === id);
}
export const FALLBACK_PALETTE: TerminalPalette = {
  background: "#11141b",
  foreground: "#d8dee9",
  cursor: "#7dd3fc",
  selectionBackground: "#334155cc",
  black: "#1e222a",
  red: "#f87171",
  green: "#86efac",
  yellow: "#fde68a",
  blue: "#93c5fd",
  magenta: "#d8b4fe",
  cyan: "#a5f3fc",
  white: "#e2e8f0",
  brightBlack: "#475569",
  brightRed: "#fca5a5",
  brightGreen: "#bbf7d0",
  brightYellow: "#fef3c7",
  brightBlue: "#bfdbfe",
  brightMagenta: "#e9d5ff",
  brightCyan: "#cffafe",
  brightWhite: "#f8fafc",
};

// ------------------------------------------------- manipulação da árvore

function replaceLeaf(node: PaneLayout, paneId: string, next: PaneLayout): PaneLayout {
  if (node.type === "leaf") return node.paneId === paneId ? next : node;
  return {
    ...node,
    a: replaceLeaf(node.a, paneId, next),
    b: replaceLeaf(node.b, paneId, next),
  };
}

/** Remove a folha; o split pai colapsa para o irmão. `null` = árvore vazia. */
function removeLeaf(node: PaneLayout, paneId: string): PaneLayout | null {
  if (node.type === "leaf") return node.paneId === paneId ? null : node;
  const a = removeLeaf(node.a, paneId);
  const b = removeLeaf(node.b, paneId);
  if (a === null) return b;
  if (b === null) return a;
  return { ...node, a, b };
}

function setRatio(node: PaneLayout, splitId: string, ratio: number): PaneLayout {
  if (node.type === "leaf") return node;
  if (node.id === splitId) return { ...node, ratio };
  return { ...node, a: setRatio(node.a, splitId, ratio), b: setRatio(node.b, splitId, ratio) };
}

// -------------------------------------------------------------- helpers

export function findPane(tabs: Tab[], paneId: string): { tab: Tab; pane: Pane } | null {
  for (const tab of tabs) {
    const pane = tab.panes.find((p) => p.id === paneId);
    if (pane) return { tab, pane };
  }
  return null;
}

export function findPaneBySession(
  tabs: Tab[],
  sessionId: string,
): { tab: Tab; pane: Pane } | null {
  for (const tab of tabs) {
    const pane = tab.panes.find((p) => p.sessionId === sessionId);
    if (pane) return { tab, pane };
  }
  return null;
}

export function activePaneOf(tab: Tab | null | undefined): Pane | null {
  if (!tab) return null;
  return tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0] ?? null;
}

/**
 * Conexões de todos os painéis abertos — base da restauração de sessão.
 * O terminal local fica de fora: abrir um shell novo no boot não é o que se
 * espera de "restaurar a sessão anterior".
 */
function snapshotSession(tabs: Tab[]): string[] {
  return [
    ...new Set(
      tabs
        .flatMap((t) => t.panes.map((p) => p.connectionId))
        .filter((id) => id && !isLocalConnection(id)),
    ),
  ];
}

interface AppStore {
  connections: Connection[];
  /** Distribuições WSL disponíveis localmente no Windows (vazio fora dele). */
  wslDistros: Connection[];
  folders: Folder[];
  themes: Theme[];
  identities: Identity[];
  snippets: Snippet[];

  tabs: Tab[];
  activeTabId: string | null;
  /** Tela em primeiro plano. Sem sessão aberta, vale sempre o início. */
  screen: Screen;

  search: string;
  fontSize: number;
  broadcast: boolean;
  /**
   * Painéis que o usuário tirou do broadcast. Guardar as exceções (e não os
   * membros) faz todo painel novo entrar no grupo sem passo extra.
   */
  broadcastExcluded: string[];
  /** Último diretório visitado no explorador, por host e alvo. */
  explorerPaths: Record<string, string>;
  /** Focus mode: tela cheia, sem trilho nem barra de status. */
  focusMode: boolean;
  collapsedFolders: string[];
  settings: Settings;

  /** Comandos digitados, do mais recente para o mais antigo (como o `history`). */
  history: CommandEntry[];

  /** Conexões abertas na última sessão do app — base da restauração. */
  lastSessionConnectionIds: string[];

  /** Disponibilidade de WSL no sistema (detectada via backend). */
  wslAvailable: boolean;

  loadAll: () => Promise<void>;
  reloadConnections: () => Promise<void>;
  reloadFolders: () => Promise<void>;
  reloadIdentities: () => Promise<void>;

  paletteFor: (connectionId: string) => TerminalPalette;
  /** Reaplica o tema de cada painel aberto — chamado após salvar/importar temas. */
  applyPalettes: () => void;
  /**
   * Aplica uma conexão só em memória (pré-visualização do Sheet de edição):
   * atualiza o catálogo e os painéis abertos sem tocar no banco.
   */
  previewConnection: (conn: Connection) => void;

  addTab: (pane: Pane) => void;
  /** Divide o painel ativo da aba, colocando `pane` na nova metade. */
  splitPane: (tabId: string, dir: SplitDir, pane: Pane) => void;
  updatePane: (paneId: string, patch: Partial<Pane>) => void;
  /** Remove o painel; se era o último da aba, a aba vai junto. */
  removePane: (paneId: string) => void;
  closeTab: (id: string) => void;
  /** Move a aba arrastada para a posição da aba sob o cursor. */
  moveTab: (dragId: string, overId: string) => void;
  setActiveTab: (id: string | null) => void;
  setScreen: (screen: Screen) => void;
  /** Troca a área do painel ativo (`null` = terminal). */
  setPanel: (kind: PanelKind) => void;
  /** Põe ou tira um painel do grupo de broadcast. */
  toggleBroadcastPane: (paneId: string) => void;
  setExplorerPath: (key: string, path: string) => void;
  setActivePane: (tabId: string, paneId: string) => void;
  setSplitRatio: (tabId: string, splitId: string, ratio: number) => void;

  setSearch: (s: string) => void;
  setFontSize: (n: number) => void;
  /** Abre/fecha o painel lateral do painel ativo da aba ativa. */
  togglePanel: (kind: Exclude<PanelKind, null>) => void;
  /** Alterna entre Explorador e SFTP no painel de arquivos do painel ativo. */
  setFilesMode: (mode: FilesPanelMode) => void;
  /** Define o alvo (host ou container Docker) do Explorador no painel ativo. */
  setExplorerTarget: (target: ExplorerTarget) => void;
  /** Abre o painel de arquivos em modo Explorador apontando para um container Docker. */
  openExplorerForDocker: (container: { id: string; name: string }) => void;
  toggleBroadcast: () => void;
  /** Alterna entre sidebar completa e recolhida (só ícones). */
  setFocusMode: (v: boolean) => void;
  toggleFolderCollapsed: (id: string) => void;
  setSettings: (patch: Partial<Settings>) => void;
  clearLastSession: () => void;

  /** Registra um comando digitado, no topo da lista. */
  recordCommand: (connectionId: string, command: string) => void;
  removeCommand: (id: string) => void;
  /** Limpa o histórico todo, ou só o de um servidor. */
  clearHistory: (connectionId?: string) => void;
}

function mapActivePane(
  tabs: Tab[],
  activeTabId: string | null,
  fn: (pane: Pane) => Pane,
): Tab[] {
  return tabs.map((t) =>
    t.id === activeTabId
      ? {
          ...t,
          panes: t.panes.map((p) => (p.id === t.activePaneId ? fn(p) : p)),
        }
      : t,
  );
}

/**
 * Armazenamento do `persist` que só toca o disco quando precisa.
 *
 * O padrão do zustand serializa e grava o estado persistido a cada `set` do
 * store — inclusive os que não mexem em nada persistido, como arrastar o
 * divisor de painéis (um `set` por movimento do mouse) ou cada mudança de
 * status de uma sessão. Com o histórico de comandos no pacote, isso era
 * serializar até mil entradas e gravar no localStorage, de forma síncrona,
 * dezenas de vezes por segundo.
 *
 * Aqui a gravação é pulada quando nenhum campo persistido mudou (comparação
 * por referência, sem serializar) e, quando mudou, as mudanças de uma rajada
 * viram uma gravação só.
 */
function lazyLocalStorage<S extends object>(delayMs = 400): PersistStorage<S> {
  let lastState: S | null = null;
  let pending: { name: string; value: StorageValue<S> } | null = null;
  let timer: number | undefined;

  const flush = () => {
    window.clearTimeout(timer);
    timer = undefined;
    if (!pending) return;
    const { name, value } = pending;
    pending = null;
    try {
      localStorage.setItem(name, JSON.stringify(value));
    } catch {
      // Cota cheia ou armazenamento indisponível: as preferências seguem
      // valendo nesta execução, só não sobrevivem ao fechamento.
    }
  };

  // O que estiver esperando a vez é gravado antes de a janela sumir.
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });

  return {
    getItem: (name) => {
      try {
        const raw = localStorage.getItem(name);
        return raw ? (JSON.parse(raw) as StorageValue<S>) : null;
      } catch {
        return null;
      }
    },
    setItem: (name, value) => {
      const state = value.state;
      const prev = lastState;
      if (
        prev &&
        (Object.keys(state) as (keyof S)[]).every((k) => Object.is(prev[k], state[k]))
      ) {
        return;
      }
      lastState = state;
      pending = { name, value };
      // Sem reiniciar o relógio a cada mudança: uma rajada longa não adia a
      // gravação indefinidamente.
      timer ??= window.setTimeout(flush, delayMs);
    },
    removeItem: (name) => {
      pending = null;
      lastState = null;
      localStorage.removeItem(name);
    },
  };
}

export const useAppStore = create<AppStore>()(
  persist(
    (set, get) => ({
      connections: [],
      wslDistros: [],
      folders: [],
      themes: [],
      identities: [],
      snippets: [],

      tabs: [],
      activeTabId: null,
      screen: "home",

      search: "",
      fontSize: 13,
      broadcast: false,
      broadcastExcluded: [],
      explorerPaths: {},
      focusMode: false,
      collapsedFolders: [],
      settings: {
        restoreTabs: true,
        broadcastSkipProd: true,
        autoReconnect: true,
        autoRecord: false,
        localShell: "",
        wslShell: "",
        showWslInSidebar: true,
        dimInactivePanes: true,
        recordHistory: true,
        recordFormat: "text",
        shiftEnterMode: "auto",
        uiTheme: "system",
      },
      history: [],
      lastSessionConnectionIds: [],
      wslAvailable: false,

      loadAll: async () => {
        const [connections, folders, themes, snippets, distros] = await Promise.all([
          api.connList(),
          api.folderList(),
          api.themeList(),
          api.snippetList(),
          api.wslList().catch(() => [] as WslDistro[]),
        ]);
        set({
          connections,
          wslDistros: distros.map(wslDistroToConnection),
          // Havendo distros, cada uma aparece por conta própria; sem nenhuma,
          // não há WSL para oferecer.
          wslAvailable: distros.length > 0,
          folders,
          themes,
          snippets,
        });
        // A varredura de chaves toca o disco e o agente; fica fora do Promise.all
        // para não atrasar a primeira pintura da lista de conexões.
        void get().reloadIdentities();
      },

      reloadConnections: async () => {
        set({ connections: await api.connList() });
      },
      reloadFolders: async () => {
        set({ folders: await api.folderList() });
      },
      reloadIdentities: async () => {
        try {
          set({ identities: await api.keysList() });
        } catch {
          set({ identities: [] });
        }
      },

      paletteFor: (connectionId) => {
        const { connections, themes } = get();
        const conn = connections.find((c) => c.id === connectionId);
        const theme = themes.find((t) => t.id === conn?.themeId);
        return (theme?.json as TerminalPalette | undefined) ?? FALLBACK_PALETTE;
      },

      applyPalettes: () => {
        for (const tab of get().tabs) {
          for (const pane of tab.panes) {
            terminals.get(pane.id)?.setPalette(get().paletteFor(pane.connectionId));
          }
        }
      },

      previewConnection: (conn) =>
        set((s) => ({
          connections: s.connections.map((c) => (c.id === conn.id ? { ...c, ...conn } : c)),
          tabs: s.tabs.map((t) => ({
            ...t,
            panes: t.panes.map((p) =>
              p.connectionId === conn.id
                ? {
                    ...p,
                    title: conn.name,
                    color: conn.color,
                    icon: conn.icon,
                    isProduction: conn.isProduction,
                  }
                : p,
            ),
          })),
        })),

      addTab: (pane) =>
        set((s) => {
          const tab: Tab = {
            id: crypto.randomUUID(),
            panes: [pane],
            layout: { type: "leaf", paneId: pane.id },
            activePaneId: pane.id,
          };
          const tabs = [...s.tabs, tab];
          return {
            tabs,
            activeTabId: tab.id,
            screen: "work",
            lastSessionConnectionIds: snapshotSession(tabs),
          };
        }),

      splitPane: (tabId, dir, pane) =>
        set((s) => {
          const tabs = s.tabs.map((t) => {
            if (t.id !== tabId) return t;
            const target = t.activePaneId;
            const split: PaneLayout = {
              type: "split",
              id: crypto.randomUUID(),
              dir,
              ratio: 0.5,
              a: { type: "leaf", paneId: target },
              b: { type: "leaf", paneId: pane.id },
            };
            return {
              ...t,
              panes: [...t.panes, pane],
              layout: replaceLeaf(t.layout, target, split),
              activePaneId: pane.id,
            };
          });
          return { tabs, lastSessionConnectionIds: snapshotSession(tabs) };
        }),

      updatePane: (paneId, patch) =>
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.panes.some((p) => p.id === paneId)
              ? {
                  ...t,
                  panes: t.panes.map((p) => (p.id === paneId ? { ...p, ...patch } : p)),
                }
              : t,
          ),
        })),

      removePane: (paneId) =>
        set((s) => {
          const tabs: Tab[] = [];
          for (const t of s.tabs) {
            if (!t.panes.some((p) => p.id === paneId)) {
              tabs.push(t);
              continue;
            }
            const layout = removeLeaf(t.layout, paneId);
            if (layout === null) continue; // último painel: a aba sai junto
            const panes = t.panes.filter((p) => p.id !== paneId);
            const activePaneId =
              t.activePaneId === paneId ? (panes[panes.length - 1]?.id ?? "") : t.activePaneId;
            tabs.push({ ...t, panes, layout, activePaneId });
          }
          const activeTabId = tabs.some((t) => t.id === s.activeTabId)
            ? s.activeTabId
            : (tabs[tabs.length - 1]?.id ?? null);
          return {
            tabs,
            activeTabId,
            screen: tabs.length ? s.screen : "home",
            broadcastExcluded: s.broadcastExcluded.filter((id) => id !== paneId),
            lastSessionConnectionIds: snapshotSession(tabs),
          };
        }),

      closeTab: (id) =>
        set((s) => {
          const tabs = s.tabs.filter((t) => t.id !== id);
          const activeTabId =
            s.activeTabId === id ? (tabs[tabs.length - 1]?.id ?? null) : s.activeTabId;
          return {
            tabs,
            activeTabId,
            screen: tabs.length ? s.screen : "home",
            lastSessionConnectionIds: snapshotSession(tabs),
          };
        }),

      moveTab: (dragId, overId) =>
        set((s) => {
          const from = s.tabs.findIndex((t) => t.id === dragId);
          const to = s.tabs.findIndex((t) => t.id === overId);
          if (from < 0 || to < 0 || from === to) return {};
          const tabs = [...s.tabs];
          const [moved] = tabs.splice(from, 1);
          tabs.splice(to, 0, moved);
          return { tabs };
        }),

      setActiveTab: (id) => set(id ? { activeTabId: id, screen: "work" } : { activeTabId: id }),
      setScreen: (screen) => set({ screen }),
      setPanel: (kind) =>
        set((s) => ({
          tabs: mapActivePane(s.tabs, s.activeTabId, (p) => ({ ...p, panel: kind })),
        })),
      toggleBroadcastPane: (paneId) =>
        set((s) => ({
          broadcastExcluded: s.broadcastExcluded.includes(paneId)
            ? s.broadcastExcluded.filter((id) => id !== paneId)
            : [...s.broadcastExcluded, paneId],
        })),
      setExplorerPath: (key, path) =>
        set((s) =>
          s.explorerPaths[key] === path
            ? {}
            : { explorerPaths: { ...s.explorerPaths, [key]: path } },
        ),
      setActivePane: (tabId, paneId) =>
        set((s) => ({
          tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, activePaneId: paneId } : t)),
        })),
      setSplitRatio: (tabId, splitId, ratio) =>
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === tabId ? { ...t, layout: setRatio(t.layout, splitId, ratio) } : t,
          ),
        })),

      setSearch: (search) => set({ search }),
      setFontSize: (fontSize) => set({ fontSize: Math.min(24, Math.max(9, fontSize)) }),
      togglePanel: (kind) =>
        set((s) => ({
          tabs: mapActivePane(s.tabs, s.activeTabId, (p) => ({
            ...p,
            panel: p.panel === kind ? null : kind,
          })),
        })),
      setFilesMode: (filesMode) =>
        set((s) => ({
          tabs: mapActivePane(s.tabs, s.activeTabId, (p) => ({ ...p, filesMode })),
        })),
      setExplorerTarget: (explorerTarget) =>
        set((s) => ({
          tabs: mapActivePane(s.tabs, s.activeTabId, (p) => ({ ...p, explorerTarget })),
        })),
      openExplorerForDocker: (container) =>
        set((s) => ({
          tabs: mapActivePane(s.tabs, s.activeTabId, (p) => ({
            ...p,
            panel: "sftp",
            filesMode: "explorer",
            explorerTarget: { kind: "docker", id: container.id, name: container.name },
          })),
        })),
      // Cada vez que o broadcast liga, o grupo recomeça completo: uma exclusão
      // esquecida de ontem não pode deixar um servidor de fora em silêncio.
      toggleBroadcast: () => set((s) => ({ broadcast: !s.broadcast, broadcastExcluded: [] })),
      setFocusMode: (focusMode) => set({ focusMode }),
      toggleFolderCollapsed: (id) =>
        set((s) => ({
          collapsedFolders: s.collapsedFolders.includes(id)
            ? s.collapsedFolders.filter((f) => f !== id)
            : [...s.collapsedFolders, id],
        })),
      setSettings: (patch) => set((s) => ({ settings: { ...s.settings, ...patch } })),
      clearLastSession: () => set({ lastSessionConnectionIds: [] }),

      recordCommand: (connectionId, command) =>
        set((s) => {
          if (!s.settings.recordHistory) return {};
          const at = new Date().toISOString();
          const last = s.history[0];
          // Como o `history` do shell com `ignoredups`: a lista é cronológica,
          // do mais recente para o mais antigo, e repetir o comando só atualiza
          // a hora da linha do topo em vez de empilhar `ls` três vezes.
          if (last && last.command === command && last.connectionId === connectionId) {
            return { history: [{ ...last, at }, ...s.history.slice(1)] };
          }
          const entry: CommandEntry = {
            id: crypto.randomUUID(),
            command,
            connectionId,
            connectionName:
              resolveConnection(s.connections, s.wslDistros, connectionId)?.name ?? "servidor",
            at,
          };
          return { history: [entry, ...s.history].slice(0, HISTORY_LIMIT) };
        }),

      removeCommand: (id) => set((s) => ({ history: s.history.filter((h) => h.id !== id) })),

      clearHistory: (connectionId) =>
        set((s) => ({
          history: connectionId
            ? s.history.filter((h) => h.connectionId !== connectionId)
            : [],
        })),
    }),
    {
      name: "fs-ssh-ui",
      storage: lazyLocalStorage(),
      // Só preferências, o snapshot da sessão e o histórico de comandos — nunca
      // dados do catálogo (vêm do SQLite) nem segredos. O histórico guarda o que
      // foi digitado no prompt (senha não passa por aqui: o terminal só registra
      // linha que apareceu na tela) e pode ser desligado/limpo nas configurações.
      partialize: (s) => ({
        fontSize: s.fontSize,
        collapsedFolders: s.collapsedFolders,
        settings: s.settings,
        history: s.history,
        explorerPaths: s.explorerPaths,
        lastSessionConnectionIds: s.lastSessionConnectionIds,
      }),
      // O merge padrão do persist é raso: o `settings` gravado por uma versão
      // antiga do app substituía o objeto inteiro, e toda preferência nova
      // nascia `undefined` — foi o que apagou o `recordHistory` de quem já
      // tinha o app instalado (o painel abria dizendo que estava desligado).
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<AppStore>;
        return {
          ...current,
          ...saved,
          settings: { ...current.settings, ...saved.settings },
          // Linhas gravadas antes de o histórico virar cronológico traziam
          // `lastAt` em vez de `at`; sem isto elas apareceriam sem data.
          history: (saved.history ?? []).map((h) => ({
            ...h,
            at: h.at ?? (h as { lastAt?: string }).lastAt ?? new Date().toISOString(),
          })),
        };
      },
    },
  ),
);

/** Filtro da sidebar: busca por nome, host, usuário ou notas. */
export function filterConnections(connections: Connection[], search: string): Connection[] {
  const q = search.trim().toLowerCase();
  return connections.filter((c) => {
    if (!q) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.host.toLowerCase().includes(q) ||
      c.username.toLowerCase().includes(q) ||
      c.notes.toLowerCase().includes(q)
    );
  });
}

/**
 * Um painel recebe o broadcast quando está aberto, não foi tirado do grupo e
 * não é produção com a proteção ligada.
 */
export function isBroadcastMember(
  pane: Pane,
  excluded: string[],
  skipProd: boolean,
): boolean {
  return (
    pane.status === "open" &&
    !!pane.sessionId &&
    !pane.readOnly &&
    !excluded.includes(pane.id) &&
    !(skipProd && pane.isProduction)
  );
}
