import { useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  FileInput,
  Folder as FolderIcon,
  FolderPlus,
  Inbox,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  Search,
  SquareSplitHorizontal,
  SquareSplitVertical,
  Trash2,
} from "lucide-react";

import { ContextMenu, type MenuPosition } from "../components/ContextMenu";
import { ConfirmDialog, InputDialog } from "../components/Dialogs";
import { ConnIcon } from "../components/Icon";
import { api } from "../lib/ipc";
import { isWindows, modKey } from "../lib/platform";
import {
  filterConnections,
  LOCAL_CONNECTION,
  WSL_CONNECTION,
  useAppStore,
} from "../store/useAppStore";
import type { Connection, Folder } from "../lib/types";

/** Id-sentinela da seção sem pasta, guardado junto com as pastas colapsadas. */
const SECTION_ROOT = "__sem_pasta__";

const AUTH_LABEL: Record<string, string> = {
  auto: "Automática",
  agent: "Agente SSH",
  key: "Chave",
  password: "Senha",
};

interface HomeProps {
  onConnect: (c: Connection) => void;
  /** Presente quando há sessão ativa para receber um split. */
  onConnectSplit?: (c: Connection, dir: "row" | "col") => void;
  onEdit: (c: Connection) => void;
  onDuplicate: (c: Connection) => void;
  onDelete: (c: Connection) => void;
  onNew: () => void;
  onImport: () => void;
}

/**
 * Tela inicial: o catálogo de servidores.
 *
 * É a única lista de conexões do app — o trilho lateral mostra só as sessões
 * abertas. Daqui se conecta, organiza em pastas (arrastando) e edita.
 */
export function HomeView(props: HomeProps) {
  const connections = useAppStore((s) => s.connections);
  const wslDistros = useAppStore((s) => s.wslDistros);
  const folders = useAppStore((s) => s.folders);
  const search = useAppStore((s) => s.search);
  const collapsedFolders = useAppStore((s) => s.collapsedFolders);
  const tabs = useAppStore((s) => s.tabs);
  const setSearch = useAppStore((s) => s.setSearch);
  const toggleFolderCollapsed = useAppStore((s) => s.toggleFolderCollapsed);
  const reloadFolders = useAppStore((s) => s.reloadFolders);
  const reloadConnections = useAppStore((s) => s.reloadConnections);
  const wslAvailable = useAppStore((s) => s.wslAvailable);
  const wslShell = useAppStore((s) => s.settings.wslShell);
  const showWslPref = useAppStore((s) => s.settings.showWslInSidebar !== false);

  const machine = useMemo(() => {
    const list = [LOCAL_CONNECTION];
    if (!showWslPref) return list;
    const custom = wslShell.trim() !== "";
    if (wslDistros.length > 0) return [...list, ...(custom ? [WSL_CONNECTION] : []), ...wslDistros];
    return wslAvailable || custom ? [...list, WSL_CONNECTION] : list;
  }, [showWslPref, wslShell, wslDistros, wslAvailable]);

  const [menu, setMenu] = useState<{ conn: Connection; at: MenuPosition } | null>(null);
  const [folderMenu, setFolderMenu] = useState<{ folder: Folder; at: MenuPosition } | null>(
    null,
  );
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [renamingFolder, setRenamingFolder] = useState<Folder | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<Folder | null>(null);
  const [dragConnId, setDragConnId] = useState<string | null>(null);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  /** Quantos painéis abertos cada conexão tem agora. */
  const openCount = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tabs) {
      for (const p of t.panes) {
        if (p.status === "open") map.set(p.connectionId, (map.get(p.connectionId) ?? 0) + 1);
      }
    }
    return map;
  }, [tabs]);

  const visible = useMemo(() => filterConnections(connections, search), [connections, search]);
  const filtering = search.trim().length > 0;
  const collapsed = (id: string) => collapsedFolders.includes(id) && !filtering;

  const recent = useMemo(
    () =>
      connections
        .filter((c) => c.lastUsedAt)
        .sort((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""))
        .slice(0, 4),
    [connections],
  );

  const byFolder = useMemo(() => {
    const map = new Map<string | null, Connection[]>();
    for (const c of visible) {
      const key = c.folderId ?? null;
      map.set(key, [...(map.get(key) ?? []), c]);
    }
    return map;
  }, [visible]);
  const rootConns = byFolder.get(null) ?? [];

  const focusRow = (index: number) => {
    const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-conn-row]");
    if (!rows?.length) return;
    const i = index < 0 ? rows.length + index : Math.min(index, rows.length - 1);
    rows[Math.max(0, i)]?.focus();
  };

  /** ↑ ↓ Home End navegam pelas linhas; da primeira, ↑ volta para a busca. */
  const onListKeyDown = (e: React.KeyboardEvent) => {
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>("[data-conn-row]") ?? [],
    );
    const current = rows.indexOf(document.activeElement as HTMLElement);
    if (current < 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(current + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (current === 0) document.querySelector<HTMLInputElement>("#home-search")?.focus();
      else focusRow(current - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusRow(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusRow(-1);
    }
  };

  const moveToFolder = async (connId: string, folderId: string | null) => {
    const conn = connections.find((c) => c.id === connId);
    if (!conn || conn.folderId === folderId) return;
    await api.connSave({ ...conn, folderId });
    await reloadConnections();
  };

  const folderDropProps = (target: string) => ({
    "data-drop": dropFolder === target,
    onDragOver: (e: React.DragEvent) => {
      if (!dragConnId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setDropFolder(target);
    },
    onDragLeave: () => setDropFolder((t) => (t === target ? null : t)),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      const id = dragConnId;
      setDragConnId(null);
      setDropFolder(null);
      if (id) void moveToFolder(id, target === SECTION_ROOT ? null : target);
    },
  });

  const saveFolder = async (name: string, folder?: Folder) => {
    await api.folderSave(
      folder ? { ...folder, name } : { id: "", name, parentId: null, sort: 0 },
    );
    await reloadFolders();
  };

  const row = (c: Connection) => {
    const open = openCount.get(c.id) ?? 0;
    return (
      <div
        key={c.id}
        className="srv-row"
        role="button"
        tabIndex={0}
        data-conn-row
        data-dragging={c.id === dragConnId}
        aria-label={`${c.name}, ${c.username}@${c.host}:${c.port}${c.isProduction ? ", produção" : ""}`}
        draggable
        onDragStart={(e) => {
          setDragConnId(c.id);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", c.id);
        }}
        onDragEnd={() => {
          setDragConnId(null);
          setDropFolder(null);
        }}
        onClick={() => props.onConnect(c)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            props.onConnect(c);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ conn: c, at: { x: e.clientX, y: e.clientY } });
        }}
      >
        <span className="srv-row__name">
          <ConnIcon name={c.icon} color={c.color} size={16} />
          <span className="srv-row__label">{c.name}</span>
          {c.isProduction && <span className="prod-badge">PROD</span>}
          {c.readOnly && <span className="srv-row__tag">leitura</span>}
        </span>
        <span className="srv-row__addr">
          {c.username}@{c.host}
          {c.port !== 22 ? `:${c.port}` : ""}
        </span>
        <span className="srv-row__dim">{AUTH_LABEL[c.authMethod] ?? c.authMethod}</span>
        <span className="srv-row__dim">{relativeTime(c.lastUsedAt)}</span>
        <span className="srv-row__state" data-open={open > 0}>
          <span className="srv-row__dot" />
          {open > 0 ? (open > 1 ? `${open} sessões` : "conectado") : "—"}
        </span>
        <span className="srv-row__actions">
          <button
            className="icon-btn"
            title={`Editar ${c.name}`}
            aria-label={`Editar ${c.name}`}
            onClick={(e) => {
              e.stopPropagation();
              props.onEdit(c);
            }}
          >
            <Pencil size={13} />
          </button>
          <button
            className="icon-btn"
            title="Mais ações"
            aria-label={`Mais ações para ${c.name}`}
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ conn: c, at: { x: r.left, y: r.bottom + 4 } });
            }}
          >
            <MoreHorizontal size={14} />
          </button>
        </span>
      </div>
    );
  };

  const group = (
    id: string,
    label: string,
    icon: React.ReactNode,
    conns: Connection[],
    folder?: Folder,
  ) => (
    <section key={id} className="srv-group" {...folderDropProps(id)}>
      <div
        className="srv-group__head"
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed(id)}
        onClick={() => toggleFolderCollapsed(id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleFolderCollapsed(id);
          }
        }}
        onContextMenu={
          folder
            ? (e) => {
                e.preventDefault();
                setFolderMenu({ folder, at: { x: e.clientX, y: e.clientY } });
              }
            : undefined
        }
      >
        {collapsed(id) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
        {icon}
        <span className="srv-group__label">{label}</span>
        <span className="srv-group__count">{conns.length}</span>
      </div>
      {!collapsed(id) && conns.map(row)}
      {!collapsed(id) && conns.length === 0 && (
        <div className="srv-group__empty">Arraste uma conexão para cá.</div>
      )}
    </section>
  );

  return (
    <div className="home">
      <div className="home__inner">
        <header className="home__head">
          <h1 className="home__title">Servidores</h1>
          <div className="home__search">
            <Search size={14} aria-hidden />
            <input
              id="home-search"
              type="search"
              aria-label="Buscar servidor"
              placeholder={`Buscar por nome, host, usuário ou notas (${modKey("L")})`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  focusRow(0);
                } else if (e.key === "Enter" && visible.length) {
                  e.preventDefault();
                  props.onConnect(visible[0]);
                }
              }}
            />
          </div>
          <button className="btn" onClick={props.onImport}>
            <FileInput size={13} /> Importar ~/.ssh/config
          </button>
          <button className="btn" onClick={() => setCreatingFolder(true)}>
            <FolderPlus size={13} /> Nova pasta
          </button>
          <button className="btn btn--primary" onClick={props.onNew}>
            <Plus size={13} /> Nova conexão
          </button>
        </header>

        {!filtering && (
          <section className="home__section">
            <h2 className="home__label">Nesta máquina</h2>
            <div className="home__cards">
              {machine.map((c) => (
                <button
                  key={c.id}
                  className="srv-card"
                  onClick={() => props.onConnect(c)}
                  title={
                    c.id === LOCAL_CONNECTION.id
                      ? isWindows
                        ? "Abrir PowerShell nesta máquina"
                        : "Abrir um shell nesta máquina"
                      : `Abrir ${c.name} (WSL)`
                  }
                >
                  <span className="srv-card__icon" style={{ color: c.color }}>
                    <ConnIcon name={c.icon} color={c.color} size={18} />
                  </span>
                  <span className="srv-card__body">
                    <span className="srv-card__name">{c.name}</span>
                    <span className="srv-card__sub">{c.host}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {!filtering && recent.length > 0 && (
          <section className="home__section">
            <h2 className="home__label">Recentes</h2>
            <div className="home__cards">
              {recent.map((c) => (
                <button key={c.id} className="srv-card" onClick={() => props.onConnect(c)}>
                  <span className="srv-card__icon" style={{ color: c.color }}>
                    <ConnIcon name={c.icon} color={c.color} size={18} />
                  </span>
                  <span className="srv-card__body">
                    <span className="srv-card__name">
                      {c.name}
                      {c.isProduction && <span className="prod-badge">PROD</span>}
                    </span>
                    <span className="srv-card__sub">
                      {c.username}@{c.host} · {relativeTime(c.lastUsedAt)}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        <section className="home__section">
          <h2 className="home__label">
            {filtering ? `Resultados (${visible.length})` : "Todas as conexões"}
          </h2>
          <div
            className="srv-table"
            ref={listRef}
            role="list"
            aria-label="Conexões"
            onKeyDown={onListKeyDown}
          >
            <div className="srv-row srv-row--head" aria-hidden>
              <span>Nome</span>
              <span>Endereço</span>
              <span>Autenticação</span>
              <span>Último acesso</span>
              <span>Estado</span>
              <span />
            </div>

            {folders.map((f) => {
              const conns = byFolder.get(f.id) ?? [];
              if (filtering && conns.length === 0) return null;
              return group(f.id, f.name, <FolderIcon size={13} />, conns, f);
            })}
            {(rootConns.length > 0 || (folders.length > 0 && !filtering)) &&
              group(
                SECTION_ROOT,
                folders.length ? "Sem pasta" : "Conexões",
                <Inbox size={13} />,
                rootConns,
              )}

            {visible.length === 0 && (
              <div className="srv-table__empty">
                {connections.length === 0 ? (
                  <>
                    Nenhuma conexão ainda. Crie a primeira ou importe as do seu{" "}
                    <code>~/.ssh/config</code>.
                  </>
                ) : (
                  "Nada corresponde à busca."
                )}
              </div>
            )}
          </div>
          {dragConnId && (
            <div className="muted" style={{ fontSize: 12 }}>
              Solte sobre uma pasta para mover a conexão.
            </div>
          )}
        </section>
      </div>

      {menu && (
        <ContextMenu
          position={menu.at}
          onClose={() => setMenu(null)}
          items={[
            {
              label: "Conectar",
              icon: <Plug size={13} />,
              onSelect: () => props.onConnect(menu.conn),
            },
            ...(props.onConnectSplit
              ? [
                  {
                    label: "Conectar em split (lado a lado)",
                    icon: <SquareSplitHorizontal size={13} />,
                    onSelect: () => props.onConnectSplit!(menu.conn, "row"),
                  },
                  {
                    label: "Conectar em split (empilhado)",
                    icon: <SquareSplitVertical size={13} />,
                    onSelect: () => props.onConnectSplit!(menu.conn, "col"),
                  },
                ]
              : []),
            {
              label: "Editar…",
              icon: <Pencil size={13} />,
              onSelect: () => props.onEdit(menu.conn),
            },
            {
              label: "Duplicar",
              icon: <Copy size={13} />,
              onSelect: () => props.onDuplicate(menu.conn),
            },
            {
              label: "Excluir",
              icon: <Trash2 size={13} />,
              danger: true,
              separatorBefore: true,
              onSelect: () => props.onDelete(menu.conn),
            },
          ]}
        />
      )}

      {folderMenu && (
        <ContextMenu
          position={folderMenu.at}
          onClose={() => setFolderMenu(null)}
          items={[
            {
              label: "Renomear…",
              icon: <Pencil size={13} />,
              onSelect: () => setRenamingFolder(folderMenu.folder),
            },
            {
              label: "Excluir pasta",
              icon: <Trash2 size={13} />,
              danger: true,
              separatorBefore: true,
              onSelect: () => setDeletingFolder(folderMenu.folder),
            },
          ]}
        />
      )}

      {creatingFolder && (
        <InputDialog
          title="Nova pasta"
          label="Nome da pasta"
          placeholder="clientes, produção, homelab…"
          confirmLabel="Criar"
          onSubmit={(name) => {
            setCreatingFolder(false);
            void saveFolder(name);
          }}
          onCancel={() => setCreatingFolder(false)}
        />
      )}

      {renamingFolder && (
        <InputDialog
          title={`Renomear ${renamingFolder.name}`}
          label="Novo nome"
          initial={renamingFolder.name}
          confirmLabel="Renomear"
          onSubmit={(name) => {
            const f = renamingFolder;
            setRenamingFolder(null);
            void saveFolder(name, f);
          }}
          onCancel={() => setRenamingFolder(null)}
        />
      )}

      {deletingFolder && (
        <ConfirmDialog
          title="Excluir pasta"
          danger
          confirmLabel="Excluir"
          message={
            <>
              Excluir a pasta <b>{deletingFolder.name}</b>? As conexões dentro dela não
              são apagadas — voltam para a lista sem pasta.
            </>
          }
          onConfirm={() => {
            const f = deletingFolder;
            setDeletingFolder(null);
            void (async () => {
              await api.folderDelete(f.id);
              await reloadFolders();
              await reloadConnections();
            })();
          }}
          onCancel={() => setDeletingFolder(null)}
        />
      )}
    </div>
  );
}

/** "há 5 min", "ontem", "12/03" — o bastante para reconhecer o que é recente. */
function relativeTime(iso: string | null): string {
  if (!iso) return "nunca";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const mins = Math.floor((Date.now() - then) / 60000);
  if (mins < 1) return "agora";
  if (mins < 60) return `há ${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "ontem";
  if (days < 30) return `há ${days} dias`;
  return new Date(iso).toLocaleDateString("pt-BR");
}
