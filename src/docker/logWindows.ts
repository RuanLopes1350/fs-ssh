import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

export interface LogTarget {
  sessionId: string;
  /** Nome do container ou do Pod. */
  container: string;
  /** Presente quando o alvo é um Pod. */
  namespace?: string;
  /** Runtime selecionado no painel (`docker`, `podman`, `k3s`…). */
  engine?: string;
  /** Nome do servidor, para o título da janela. */
  host: string;
}

/**
 * Abre uma janela do sistema acompanhando os logs do alvo.
 *
 * Cada chamada cria uma janela nova — inclusive para o mesmo container —, e
 * cada janela tem o próprio stream: dá para pôr várias lado a lado.
 */
export function openLogWindow(target: LogTarget): Promise<void> {
  const label = `logs-${crypto.randomUUID().slice(0, 8)}`;
  // Só entra o que tem valor: `URLSearchParams` escreveria um campo ausente
  // como o texto "undefined", e um container viraria Pod do namespace
  // "undefined" do outro lado.
  const params = new URLSearchParams({ logs: label });
  for (const [key, value] of Object.entries(target)) {
    if (value) params.set(key, value);
  }
  const name = target.namespace ? `${target.namespace}/${target.container}` : target.container;

  return new Promise((resolve, reject) => {
    const win = new WebviewWindow(label, {
      url: `index.html?${params.toString()}`,
      title: `${name} — logs · ${target.host}`,
      width: 980,
      height: 620,
      minWidth: 520,
      minHeight: 280,
    });
    void win.once("tauri://created", () => resolve());
    void win.once("tauri://error", (e) => reject(new Error(String(e.payload))));
  });
}

/** Lê o alvo da URL da janela de logs; `null` na janela principal. */
export function logTargetFromUrl(): (LogTarget & { label: string }) | null {
  const q = new URLSearchParams(window.location.search);
  const label = q.get("logs");
  const sessionId = q.get("sessionId");
  const container = q.get("container");
  if (!label || !sessionId || !container) return null;
  return {
    label,
    sessionId,
    container,
    namespace: q.get("namespace") ?? undefined,
    engine: q.get("engine") ?? undefined,
    host: q.get("host") ?? "",
  };
}
