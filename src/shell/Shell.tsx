import { useState } from "react";
import {
  ArrowDownUp,
  Circle,
  LayoutGrid,
  Lock,
  Minus,
  Plus,
  Radio,
  Settings as SettingsIcon,
  X,
} from "lucide-react";

import { ContextMenu, type MenuPosition } from "../components/ContextMenu";
import { ConnIcon } from "../components/Icon";
import { Tooltip } from "../components/ui/tooltip";
import { useZipQueue } from "../files/zipQueue";
import { modKey } from "../lib/platform";
import { useTransferQueue } from "../sftp/queue";
import {
  activePaneOf,
  isBroadcastMember,
  useAppStore,
  type Pane,
  type Tab,
} from "../store/useAppStore";

function tabStatus(t: Tab): "open" | "connecting" | "closed" {
  if (t.panes.some((p) => p.status === "open")) return "open";
  if (t.panes.some((p) => p.status === "connecting")) return "connecting";
  return "closed";
}

/**
 * Trilho lateral: início, sessões abertas e ajustes.
 *
 * Cada item é uma sessão (aba) já aberta — o catálogo completo mora na tela
 * inicial. Arrastar reordena; botão do meio ou o menu de contexto fecham.
 */
export function Rail({
  screen,
  onHome,
  onSettings,
  onNewSession,
  onCloseTab,
  onSelectTab,
}: {
  screen: "home" | "work" | "settings";
  onHome: () => void;
  onSettings: () => void;
  onNewSession: () => void;
  onCloseTab: (tabId: string) => void;
  onSelectTab: (tabId: string) => void;
}) {
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const [dragTabId, setDragTabId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ tabId: string; at: MenuPosition } | null>(null);

  return (
    <nav className="rail" aria-label="Áreas e sessões abertas">
      <div className="rail__drag" data-tauri-drag-region />

      <Tooltip content="Servidores">
        <button
          className="rail__btn"
          aria-label="Início — servidores"
          data-active={screen === "home"}
          onClick={onHome}
        >
          <LayoutGrid size={18} />
        </button>
      </Tooltip>

      {tabs.length > 0 && <div className="rail__sep" />}

      <div className="rail__sessions" role="tablist" aria-label="Sessões abertas">
        {tabs.map((t, i) => {
          const pane = activePaneOf(t) ?? t.panes[0];
          const status = tabStatus(t);
          const active = screen === "work" && t.id === activeTabId;
          const prod = t.panes.some((p) => p.isProduction);
          return (
            <Tooltip
              key={t.id}
              content={
                <span className="whitespace-nowrap">
                  <b>{pane?.title}</b>
                  {t.panes.length > 1 && ` · ${t.panes.length} painéis`}
                  {i < 9 && <span className="text-faint"> {modKey(String(i + 1))}</span>}
                </span>
              }
            >
              <button
                className="rail__btn rail__session"
                role="tab"
                aria-selected={active}
                aria-label={`${pane?.title ?? "sessão"}${prod ? ", produção" : ""}`}
                data-active={active}
                data-dragging={dragTabId === t.id}
                draggable
                onDragStart={(e) => {
                  setDragTabId(t.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", t.id);
                }}
                onDragOver={(e) => {
                  if (!dragTabId || dragTabId === t.id) return;
                  e.preventDefault();
                  useAppStore.getState().moveTab(dragTabId, t.id);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragTabId(null);
                }}
                onDragEnd={() => setDragTabId(null)}
                onClick={() => onSelectTab(t.id)}
                onAuxClick={(e) => {
                  if (e.button === 1) onCloseTab(t.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ tabId: t.id, at: { x: e.clientX, y: e.clientY } });
                }}
              >
                <ConnIcon name={pane?.icon ?? "server"} size={18} color={pane?.color} />
                <span className="rail__status" data-status={status} />
                {prod && <span className="rail__prod" />}
                {t.panes.length > 1 && <span className="rail__count">{t.panes.length}</span>}
              </button>
            </Tooltip>
          );
        })}
      </div>

      <Tooltip content={`Nova sessão (${modKey("K")})`}>
        <button className="rail__btn" aria-label="Nova sessão" onClick={onNewSession}>
          <Plus size={18} />
        </button>
      </Tooltip>

      <div className="rail__spacer" data-tauri-drag-region />

      <Tooltip content={`Ajustes (${modKey(",")})`}>
        <button
          className="rail__btn"
          aria-label="Ajustes"
          data-active={screen === "settings"}
          onClick={onSettings}
        >
          <SettingsIcon size={18} />
        </button>
      </Tooltip>

      {menu && (
        <ContextMenu
          position={menu.at}
          onClose={() => setMenu(null)}
          items={[
            {
              label: "Fechar sessão",
              icon: <X size={13} />,
              danger: true,
              onSelect: () => onCloseTab(menu.tabId),
            },
          ]}
        />
      )}
    </nav>
  );
}

/**
 * Barra de broadcast, no espírito do Termius: fica visível enquanto o modo
 * está ligado e mostra exatamente quem recebe o que for digitado. Cada sessão
 * é um botão — clicar tira ou devolve o painel ao grupo.
 */
export function BroadcastBar({ onStop }: { onStop: () => void }) {
  const tabs = useAppStore((s) => s.tabs);
  const excluded = useAppStore((s) => s.broadcastExcluded);
  const skipProd = useAppStore((s) => s.settings.broadcastSkipProd);
  const toggle = useAppStore((s) => s.toggleBroadcastPane);

  const panes = tabs.flatMap((t) => t.panes).filter((p) => p.status === "open" && p.sessionId);
  const members = panes.filter((p) => isBroadcastMember(p, excluded, skipProd));

  const blocked = (p: Pane) =>
    p.readOnly ? "somente leitura" : skipProd && p.isProduction ? "produção protegida" : null;

  return (
    <div className="bcast" role="region" aria-label="Broadcast de entrada">
      <span className="bcast__title">
        <Radio size={14} />
        Broadcast
      </span>
      <span className="bcast__hint">
        {members.length < 2
          ? "Menos de duas sessões no grupo — nada do que você digitar é replicado."
          : `O que você digitar em qualquer uma destas ${members.length} sessões vai para todas:`}
      </span>
      <div className="bcast__chips">
        {panes.map((p) => {
          const why = blocked(p);
          const on = isBroadcastMember(p, excluded, skipProd);
          return (
            <button
              key={p.id}
              className="bcast__chip"
              aria-pressed={on}
              data-on={on}
              disabled={!!why}
              title={
                why
                  ? `${p.title}: fora do broadcast (${why})`
                  : on
                    ? `Tirar ${p.title} do broadcast`
                    : `Incluir ${p.title} no broadcast`
              }
              onClick={() => toggle(p.id)}
            >
              <ConnIcon name={p.icon} size={12} color={p.color} />
              {p.title}
              {p.isProduction && <span className="prod-badge">PROD</span>}
            </button>
          );
        })}
      </div>
      <button className="btn btn--sm" onClick={onStop}>
        Desligar
      </button>
    </div>
  );
}

/** Barra de status: o que está acontecendo no app inteiro, sempre à vista. */
export function StatusBar({ onOpenFiles }: { onOpenFiles: () => void }) {
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const broadcast = useAppStore((s) => s.broadcast);
  const excluded = useAppStore((s) => s.broadcastExcluded);
  const skipProd = useAppStore((s) => s.settings.broadcastSkipProd);
  const fontSize = useAppStore((s) => s.fontSize);
  const setFontSize = useAppStore((s) => s.setFontSize);

  const transfers = useTransferQueue(
    (s) => s.items.filter((t) => t.status === "running" || t.status === "queued").length,
  );
  const zips = useZipQueue((s) => s.jobs.filter((j) => j.status === "running").length);

  const panes = tabs.flatMap((t) => t.panes);
  const open = panes.filter((p) => p.status === "open").length;
  const down = panes.filter((p) => p.status === "closed").length;
  const recording = panes.filter((p) => p.recording).length;
  const active = activePaneOf(tabs.find((t) => t.id === activeTabId));
  const members = panes.filter((p) => isBroadcastMember(p, excluded, skipProd)).length;
  const moving = transfers + zips;

  return (
    <footer className="statusbar">
      <span className="statusbar__item">
        <span className="statusbar__dot" data-on={open > 0} />
        {open === 0
          ? "Nenhuma sessão aberta"
          : `${open} ${open === 1 ? "sessão aberta" : "sessões abertas"}`}
        {down > 0 && ` · ${down} ${down === 1 ? "caída" : "caídas"}`}
      </span>
      {moving > 0 && (
        <button className="statusbar__item statusbar__link" onClick={onOpenFiles}>
          <ArrowDownUp size={12} />
          {moving} {moving === 1 ? "transferência" : "transferências"}
        </button>
      )}
      {recording > 0 && (
        <span className="statusbar__item statusbar__item--danger">
          <Circle size={9} fill="currentColor" />
          {recording === 1 ? "gravando 1 sessão" : `gravando ${recording} sessões`}
        </span>
      )}
      {broadcast && (
        <span className="statusbar__item statusbar__item--warn">
          <Radio size={12} />
          broadcast para {members} {members === 1 ? "sessão" : "sessões"}
        </span>
      )}
      {active?.readOnly && (
        <span className="statusbar__item statusbar__item--warn">
          <Lock size={11} />
          somente leitura
        </span>
      )}

      <span className="statusbar__spacer" />

      <span className="statusbar__item">
        <button
          className="statusbar__step"
          aria-label="Diminuir fonte do terminal"
          title={`Diminuir fonte (${modKey("−")})`}
          onClick={() => setFontSize(fontSize - 1)}
        >
          <Minus size={11} />
        </button>
        {fontSize} px
        <button
          className="statusbar__step"
          aria-label="Aumentar fonte do terminal"
          title={`Aumentar fonte (${modKey("+")})`}
          onClick={() => setFontSize(fontSize + 1)}
        >
          <Plus size={11} />
        </button>
      </span>
    </footer>
  );
}
