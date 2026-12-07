import { create } from "zustand";

import { api, asAppError } from "../lib/ipc";
import type { SysOverview } from "../lib/types";

/** Intervalo do retrato do host, no cabeçalho e na aba Sistema. */
export const OVERVIEW_INTERVAL = 5000;
/** Leitura mais nova que isto é reaproveitada em vez de consultar de novo. */
const FRESH_MS = 2000;

interface Entry {
  data: SysOverview | null;
  error: string | null;
  loading: boolean;
  at: number;
}

const EMPTY: Entry = { data: null, error: null, loading: false, at: 0 };

/**
 * Retrato do host por sessão, compartilhado entre o cabeçalho da conexão e a
 * aba Sistema: com os dois na tela, o servidor é consultado uma vez só.
 */
export const useOverviewStore = create<{ bySession: Record<string, Entry> }>(() => ({
  bySession: {},
}));

const inFlight = new Map<string, Promise<void>>();

function put(sessionId: string, patch: Partial<Entry>) {
  useOverviewStore.setState((s) => ({
    bySession: {
      ...s.bySession,
      [sessionId]: { ...(s.bySession[sessionId] ?? EMPTY), ...patch },
    },
  }));
}

/**
 * Atualiza o retrato da sessão. Pedidos simultâneos viram um só, e quem chega
 * logo depois de uma leitura fica com ela — a não ser com `force`.
 */
export function refreshOverview(sessionId: string, force = false): Promise<void> {
  const running = inFlight.get(sessionId);
  if (running) return running;
  const current = useOverviewStore.getState().bySession[sessionId];
  if (!force && current?.data && Date.now() - current.at < FRESH_MS) return Promise.resolve();

  put(sessionId, { loading: true });
  const task = api
    .sysOverview(sessionId)
    .then((data) => put(sessionId, { data, error: null, loading: false, at: Date.now() }))
    .catch((e) => put(sessionId, { error: asAppError(e).message, loading: false }))
    .finally(() => inFlight.delete(sessionId));
  inFlight.set(sessionId, task);
  return task;
}

export function useOverview(sessionId: string): Entry {
  return useOverviewStore((s) => s.bySession[sessionId]) ?? EMPTY;
}

export function pct(used: number, total: number) {
  return total > 0 ? (used / total) * 100 : 0;
}

export function humanUptime(secs: number) {
  if (secs <= 0) return "—";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d} dia${d > 1 ? "s" : ""}, ${h}h`;
  if (h > 0) return `${h}h ${m}min`;
  return `${m}min`;
}

export function humanSize(n: number) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}
