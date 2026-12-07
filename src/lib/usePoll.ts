import { useEffect, useRef } from "react";

/**
 * Repete `task` enquanto `enabled`, esperando `intervalMs` depois de cada
 * execução terminar.
 *
 * Diferente de um `setInterval`: uma consulta lenta não se empilha sobre a
 * seguinte (cada uma ocupa um canal da sessão SSH), e nada é consultado com a
 * janela escondida ou minimizada. Ao voltar a ficar visível, consulta na hora.
 * A primeira execução fica por conta de quem chama.
 */
export function usePoll(task: () => Promise<unknown>, intervalMs: number, enabled = true) {
  // A função muda a cada render de quem chama; o laço usa sempre a mais nova
  // sem precisar recomeçar.
  const latest = useRef(task);
  latest.current = task;

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let running = false;
    let timer: number | undefined;

    const schedule = () => {
      window.clearTimeout(timer);
      if (stopped || document.hidden) return;
      timer = window.setTimeout(() => void run(), intervalMs);
    };
    const run = async () => {
      if (stopped || running) return;
      running = true;
      try {
        await latest.current();
      } catch {
        // Quem chama já trata o erro; aqui só importa seguir o ciclo.
      } finally {
        running = false;
        schedule();
      }
    };
    const onVisibility = () => {
      if (document.hidden) window.clearTimeout(timer);
      else void run();
    };

    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, enabled]);
}
