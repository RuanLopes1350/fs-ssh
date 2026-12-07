import { useEffect } from "react";

import { useAppStore } from "../store/useAppStore";

/**
 * Aplica o tema da interface na raiz do documento: claro, escuro ou o do
 * sistema (acompanhando a troca ao vivo). O terminal fica de fora — a paleta
 * dele é a da conexão.
 */
export function useUiTheme() {
  const uiTheme = useAppStore((s) => s.settings.uiTheme ?? "system");

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = uiTheme === "dark" || (uiTheme === "system" && media.matches);
      document.documentElement.dataset.theme = dark ? "dark" : "light";
    };
    apply();
    if (uiTheme !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [uiTheme]);
}
