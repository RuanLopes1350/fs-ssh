import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { save } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  ArrowDownToLine,
  Copy,
  Download,
  Eraser,
  Pause,
  Play,
  RotateCw,
  Search,
  WrapText,
} from "lucide-react";

import { api, asAppError, Channel } from "../lib/ipc";
import { useUiTheme } from "../lib/theme";
import { useAppStore } from "../store/useAppStore";
import type { LogTarget } from "./logWindows";

/** Teto de linhas em memória; as mais antigas saem primeiro. */
const MAX_LINES = 50_000;
const TAILS = [100, 500, 1000, 5000];

// Sequências de cor e de cursor: aqui o texto vai para uma lista, não para um
// terminal, então elas só sujariam a linha.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

type Status =
  | { kind: "live" }
  | { kind: "paused" }
  | { kind: "ended"; code: number }
  | { kind: "error"; message: string };

function levelOf(line: string): "error" | "warn" | undefined {
  if (/\b(error|erro|fatal|panic|exception|traceback|critical)\b/i.test(line)) return "error";
  if (/\b(warn|warning|aviso)\b/i.test(line)) return "warn";
  return undefined;
}

/**
 * Janela de logs de um container ou Pod.
 *
 * Roda numa janela própria do sistema, com um stream só dela: fechar a janela
 * encerra o acompanhamento no servidor. O terminal da sessão não é tocado.
 */
export function LogWindow({ target }: { target: LogTarget & { label: string } }) {
  useUiTheme();

  const [tail, setTail] = useState(500);
  const [timestamps, setTimestamps] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [filter, setFilter] = useState("");
  const [follow, setFollow] = useState(true);
  const [status, setStatus] = useState<Status>({ kind: "live" });
  /** Sobe a cada lote de linhas novas; as linhas em si ficam fora do estado. */
  const [version, setVersion] = useState(0);
  /** Trocar este número reinicia o stream. */
  const [run, setRun] = useState(0);
  const [copied, setCopied] = useState(false);

  const linesRef = useRef<string[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<string | null>(null);

  const name = target.namespace ? `${target.namespace}/${target.container}` : target.container;

  // As preferências moram no localStorage, compartilhado entre as janelas:
  // trocar o tema na principal reflete aqui sem recarregar.
  useEffect(() => {
    const onStorage = () => void useAppStore.persist.rehydrate();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (status.kind === "paused") return;

    // Id único por execução do efeito: reaproveitar o mesmo faria o "parar"
    // de um stream antigo atingir o novo (o modo estrito do React em dev
    // monta, desmonta e monta de novo).
    const streamId = `${target.label}:${crypto.randomUUID()}`;
    streamRef.current = streamId;
    linesRef.current = [];
    setVersion((v) => v + 1);
    setStatus({ kind: "live" });

    const decoder = new TextDecoder();
    let partial = "";
    let frame = 0;
    const alive = () => streamRef.current === streamId;

    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = (chunk) => {
      if (!alive()) return;
      const parts = (partial + decoder.decode(chunk, { stream: true })).split("\n");
      partial = parts.pop() ?? "";
      const lines = linesRef.current;
      for (const raw of parts) {
        // Barras de progresso reescrevem a linha com \r: vale o último trecho.
        const cr = raw.lastIndexOf("\r", raw.length - 2);
        lines.push((cr >= 0 ? raw.slice(cr + 1) : raw).replace(/\r$/, "").replace(ANSI, ""));
      }
      if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
      // Um render por quadro, por mais que o container despeje linhas.
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          setVersion((v) => v + 1);
        });
      }
    };

    api
      .containerLogs(
        {
          sessionId: target.sessionId,
          streamId,
          container: target.container,
          namespace: target.namespace ?? null,
          engine: target.engine ?? null,
          tail,
          timestamps,
        },
        channel,
      )
      .then((code) => {
        if (alive()) setStatus({ kind: "ended", code });
      })
      .catch((e) => {
        if (alive()) setStatus({ kind: "error", message: asAppError(e).message });
      });

    return () => {
      streamRef.current = null;
      if (frame) cancelAnimationFrame(frame);
      void api.containerLogsStop(streamId).catch(() => {});
    };
    // `status.kind` entra só para o par pausar/retomar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, tail, timestamps, run, status.kind === "paused"]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const all = linesRef.current;
    return q ? all.filter((l) => l.toLowerCase().includes(q)) : all.slice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, version]);

  const rows = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 18,
    overscan: 30,
  });

  // Seguir o fim: a cada lote novo, enquanto o usuário não tiver subido.
  useEffect(() => {
    if (follow && visible.length) rows.scrollToIndex(visible.length - 1, { align: "end" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, follow, wrap]);

  /** Rolar para cima solta o "seguir"; voltar ao fim religa. */
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setFollow((f) => (f === atEnd ? f : atEnd));
  }, []);

  const copy = () => {
    void writeText(visible.join("\n")).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  const download = () => {
    void (async () => {
      try {
        const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
        const dest = await save({
          defaultPath: `${name.replaceAll("/", "-")}-${stamp}.log`,
        });
        if (dest) await api.exportText(dest, `${visible.join("\n")}\n`);
      } catch (e) {
        setStatus({ kind: "error", message: asAppError(e).message });
      }
    })();
  };

  const total = linesRef.current.length;
  const stopped = status.kind !== "live";

  return (
    <div className="logwin">
      <header className="logwin__bar">
        <div className="logwin__id">
          <span className="logwin__name" title={name}>
            {name}
          </span>
          <span className="logwin__host">{target.host}</span>
        </div>

        <div className="logwin__filter">
          <Search size={13} aria-hidden />
          <input
            type="search"
            aria-label="Filtrar linhas"
            placeholder="Filtrar linhas…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>

        <select
          aria-label="Linhas iniciais"
          title="Quantas linhas anteriores carregar ao abrir"
          value={tail}
          onChange={(e) => setTail(Number(e.target.value))}
        >
          {TAILS.map((n) => (
            <option key={n} value={n}>
              últimas {n}
            </option>
          ))}
        </select>

        <label className="logwin__check" title="Mostrar o horário de cada linha (do runtime)">
          <input
            type="checkbox"
            checked={timestamps}
            onChange={(e) => setTimestamps(e.target.checked)}
          />
          Horários
        </label>

        <button
          className="icon-btn"
          data-active={wrap}
          aria-pressed={wrap}
          aria-label="Quebrar linhas longas"
          title="Quebrar linhas longas"
          onClick={() => setWrap((w) => !w)}
        >
          <WrapText size={15} />
        </button>
        <button
          className="icon-btn"
          aria-label={stopped ? "Retomar" : "Pausar"}
          title={
            stopped
              ? "Retomar o acompanhamento (recarrega as últimas linhas)"
              : "Pausar: para de receber linhas novas"
          }
          onClick={() => {
            if (status.kind === "live") setStatus({ kind: "paused" });
            else {
              setStatus({ kind: "live" });
              setRun((r) => r + 1);
            }
          }}
        >
          {status.kind === "live" ? (
            <Pause size={15} />
          ) : status.kind === "paused" ? (
            <Play size={15} />
          ) : (
            <RotateCw size={15} />
          )}
        </button>
        <button
          className="icon-btn"
          aria-label="Limpar a tela"
          title="Limpar a tela (o log do container não é apagado)"
          onClick={() => {
            linesRef.current = [];
            setVersion((v) => v + 1);
          }}
        >
          <Eraser size={15} />
        </button>
        <button
          className="icon-btn"
          aria-label="Copiar"
          title={copied ? "Copiado" : "Copiar as linhas exibidas"}
          onClick={copy}
        >
          <Copy size={15} />
        </button>
        <button
          className="icon-btn"
          aria-label="Salvar em arquivo"
          title="Salvar as linhas exibidas em arquivo"
          onClick={download}
        >
          <Download size={15} />
        </button>
      </header>

      <div className="logwin__scroll" ref={scrollRef} onScroll={onScroll} data-wrap={wrap}>
        <div style={{ height: rows.getTotalSize(), position: "relative", minWidth: "100%" }}>
          {rows.getVirtualItems().map((item) => {
            const line = visible[item.index];
            return (
              <div
                key={item.key}
                ref={wrap ? rows.measureElement : undefined}
                data-index={item.index}
                className="logwin__line"
                data-level={levelOf(line)}
                style={{ transform: `translateY(${item.start}px)` }}
              >
                {line || " "}
              </div>
            );
          })}
        </div>
        {visible.length === 0 && (
          <div className="logwin__empty">
            {total > 0
              ? "Nenhuma linha corresponde ao filtro."
              : status.kind === "live"
                ? "Aguardando saída do container…"
                : "Sem linhas."}
          </div>
        )}
      </div>

      <footer className="logwin__status" data-kind={status.kind}>
        <span className="logwin__dot" />
        <span className="logwin__state">
          {status.kind === "live" && "ao vivo"}
          {status.kind === "paused" && "pausado"}
          {status.kind === "ended" &&
            (status.code === 0
              ? "o acompanhamento terminou"
              : `o acompanhamento terminou (código ${status.code}) — veja as últimas linhas`)}
          {status.kind === "error" && status.message}
        </span>
        <span className="logwin__count">
          {filter.trim() ? `${visible.length} de ${total} linhas` : `${total} linhas`}
          {total >= MAX_LINES && " (as mais antigas foram descartadas)"}
        </span>
        {!follow && (
          <button
            className="btn btn--sm"
            onClick={() => {
              setFollow(true);
              rows.scrollToIndex(visible.length - 1, { align: "end" });
            }}
          >
            <ArrowDownToLine size={13} /> Ir para o fim
          </button>
        )}
      </footer>
    </div>
  );
}
