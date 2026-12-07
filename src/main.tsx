import React from "react";
import ReactDOM from "react-dom/client";

// Uma entrada só: `tailwind.css` importa o CSS do xterm e o do app já dentro
// das camadas certas (veja o comentário lá).
import "./tailwind.css";
import { logTargetFromUrl } from "./docker/logWindows";

// Cada janela carrega só a sua metade: a de logs não precisa do terminal nem
// dos painéis, e a principal não precisa do visualizador de logs.
const App = React.lazy(() => import("./App"));
const LogWindow = React.lazy(() =>
  import("./docker/LogWindow").then((m) => ({ default: m.LogWindow })),
);

/**
 * Desliga o menu de contexto nativo do WKWebView.
 *
 * Num app de desktop ele só oferece "Recarregar"/"Inspecionar" e disputa espaço
 * com os menus da própria aplicação. Campos de texto ficam de fora — ali o menu
 * do sistema (copiar, colar, corrigir) é o comportamento certo.
 */
document.addEventListener("contextmenu", (e) => {
  const el = e.target as HTMLElement | null;
  if (el?.closest("input, textarea, [contenteditable='true'], .xterm")) return;
  e.preventDefault();
});

// A mesma página serve a janela principal e as de logs de containers; o que
// decide é a URL com que a janela foi aberta.
const logTarget = logTargetFromUrl();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <React.Suspense fallback={null}>
      {logTarget ? <LogWindow target={logTarget} /> : <App />}
    </React.Suspense>
  </React.StrictMode>,
);
