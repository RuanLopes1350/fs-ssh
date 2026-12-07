import { useEffect } from "react";

import { usePoll } from "../lib/usePoll";
import {
  humanSize,
  humanUptime,
  OVERVIEW_INTERVAL,
  pct,
  refreshOverview,
  useOverview,
} from "./overview";

const SIZE = 34;
const STROKE = 3;
const RADIUS = (SIZE - STROKE) / 2;
const LENGTH = 2 * Math.PI * RADIUS;

/** Uptime em até três caracteres, para caber dentro do círculo. */
function shortUptime(secs: number) {
  if (secs <= 0) return "—";
  const d = Math.floor(secs / 86400);
  if (d > 0) return `${d}d`;
  const h = Math.floor(secs / 3600);
  if (h > 0) return `${h}h`;
  return `${Math.max(1, Math.floor(secs / 60))}m`;
}

function Ring({
  label,
  value,
  percent,
  title,
}: {
  label: string;
  value: string;
  /** `null` desenha o círculo inteiro, sem medida (uptime). */
  percent: number | null;
  title: string;
}) {
  const p = percent == null ? 100 : Math.min(100, Math.max(0, percent));
  const level = percent == null ? "plain" : p >= 90 ? "danger" : p >= 75 ? "warn" : "ok";
  return (
    <span className="vital" data-level={level} title={title}>
      <span className="vital__ring">
        <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden>
          <circle className="vital__track" cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} strokeWidth={STROKE} />
          <circle
            className="vital__arc"
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            strokeWidth={STROKE}
            strokeDasharray={LENGTH}
            strokeDashoffset={LENGTH * (1 - p / 100)}
            transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
          />
        </svg>
        <span className="vital__value">{value}</span>
      </span>
      <span className="vital__label">{label}</span>
    </span>
  );
}

/**
 * Sinais vitais do host no cabeçalho da conexão: CPU, memória e uptime.
 *
 * Só existe para a sessão em foco e com o workspace na tela, então há no
 * máximo uma consulta por intervalo — e nenhuma com a janela escondida.
 * Clicar abre a aba Sistema, que mostra o resto.
 */
export function HeadVitals({ sessionId, onOpen }: { sessionId: string; onOpen: () => void }) {
  const { data } = useOverview(sessionId);

  useEffect(() => {
    void refreshOverview(sessionId);
  }, [sessionId]);
  usePoll(() => refreshOverview(sessionId), OVERVIEW_INTERVAL);

  // Sem leitura (host que não respondeu, primeira consulta em curso) o
  // cabeçalho fica como era, em vez de mostrar círculos vazios.
  if (!data) return null;

  const mem = pct(data.memUsed, data.memTotal);
  return (
    <button
      type="button"
      className="vitals"
      aria-label={`Sistema: ${
        data.cpuPercent != null ? `CPU ${data.cpuPercent.toFixed(0)}%, ` : ""
      }memória ${mem.toFixed(0)}%, ligado há ${humanUptime(data.uptimeSecs)}. Abrir a aba Sistema`}
      onClick={onOpen}
    >
      {data.cpuPercent != null && (
        <Ring
          label="CPU"
          value={`${data.cpuPercent.toFixed(0)}%`}
          percent={data.cpuPercent}
          title={`CPU em ${data.cpuPercent.toFixed(0)}%${
            data.cpuCount ? ` · ${data.cpuCount} núcleos` : ""
          }${data.load.length === 3 ? ` · carga ${data.load.map((l) => l.toFixed(2)).join(" ")}` : ""}`}
        />
      )}
      {data.memTotal > 0 && (
        <Ring
          label="RAM"
          value={`${mem.toFixed(0)}%`}
          percent={mem}
          title={`Memória: ${humanSize(data.memUsed)} de ${humanSize(data.memTotal)}`}
        />
      )}
      <Ring
        label="UP"
        value={shortUptime(data.uptimeSecs)}
        percent={null}
        title={`Ligado há ${humanUptime(data.uptimeSecs)}`}
      />
    </button>
  );
}
