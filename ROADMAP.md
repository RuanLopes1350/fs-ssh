# Roadmap de Melhorias e Funcionalidades Futuras (`fs-ssh`)

Documento vivo com ideias de evolução e recursos planejados para o **fs-ssh**.

**Legenda de status:**
- `[x]` **`Completo`** — funcionalidade entregue e integrada ao app
- `[ ]` **`Parcial`** — base já funciona no projeto, com evoluções pendentes
- `[ ]` **`Não feito`** — sugestão planejada, ainda não iniciada

---

## Visão geral

| # | Ideia | Status | Progresso |
|---:|---|---|---|
| 1 | Painel unificado de Containers e Kubernetes | `Completo` | `[████████████████████] 100%` |
| 2 | Ações avançadas de Pods/Kubernetes e Compose | `Não feito` | `[░░░░░░░░░░░░░░░░░░░░] 0%` |
| 3 | Painel unificado de Arquivos (Explorador + SFTP) | `Completo` | `[████████████████████] 100%` |
| 4 | Explorador de arquivos para Podman, k3s e Kubernetes | `Não feito` | `[░░░░░░░░░░░░░░░░░░░░] 0%` |
| 5 | Pré-visualização avançada no Explorador | `Parcial` | `[██████████░░░░░░░░░░] 50%` |
| 6 | Edição rápida inline com salvamento e backup | `Parcial` | `[█████░░░░░░░░░░░░░░░] 25%` |
| 7 | Download de pastas `.zip` com limite de CPU e persistência | `Completo` | `[████████████████████] 100%` |
| 8 | Download segmentado multi-stream (estilo `aria2c`) global | `Parcial` | `[█████░░░░░░░░░░░░░░░] 25%` |
| 9 | Seleção múltipla e Drag & Drop direto no Explorador | `Parcial` | `[█████░░░░░░░░░░░░░░░] 25%` |
| 10 | Central unificada de tarefas em segundo plano | `Parcial` | `[██████████░░░░░░░░░░] 50%` |
| 11 | Backup criptografado / portátil de workspace | `Não feito` | `[░░░░░░░░░░░░░░░░░░░░] 0%` |
| 12 | Watchdog e reconexão automática de túneis | `Não feito` | `[░░░░░░░░░░░░░░░░░░░░] 0%` |
| 13 | Snippets inteligentes com variáveis dinâmicas | `Parcial` | `[██████████░░░░░░░░░░] 50%` |
| 14 | Gráficos de histórico no painel de Desempenho | `Parcial` | `[██████████░░░░░░░░░░] 50%` |
| 15 | Elevação controlada (`sudo`) no Explorador e ações de sistema | `Não feito` | `[░░░░░░░░░░░░░░░░░░░░] 0%` |
| 16 | Notificações nativas do sistema ao concluir tarefas longas | `Não feito` | `[░░░░░░░░░░░░░░░░░░░░] 0%` |

---

## 1. Containers e Orquestração

- [x] **1. Painel unificado de Containers e Kubernetes** — **`Completo`**
  - **Progresso:** `[████████████████████] 100%`
  - **Descrição:** Detecta e opera `Docker`, `Podman`, `k3s`, `MicroK8s` e `kubectl` em uma mesma interface (`⌘⇧C`), isolando cada runtime para não interferir nos demais e funcionando tanto em hosts SSH quanto no terminal local/WSL.
  - **Etapas:**
    - [x] Detecção automática de runtimes ativos na sessão (`container_runtimes`)
    - [x] Listagem e ações em containers e imagens para Docker e Podman
    - [x] Listagem de pods e imagens para k3s, MicroK8s e kubectl (`kube_pods`, `kube_images`)
    - [x] Atalhos de logs e shell interativo digitados no terminal da sessão

- [ ] **2. Ações avançadas de Pods/Kubernetes e Compose** — **`Não feito`**
  - **Progresso:** `[░░░░░░░░░░░░░░░░░░░░] 0%`
  - **Descrição:** Expandir o painel de containers para diagnosticar pods com falha e gerenciar stacks `docker compose` / `podman-compose` sem sair da UI, evitando digitar comandos repetitivos manualmente.
  - **Etapas:**
    - [ ] Aba/modal de `kubectl describe pod` e visualização de eventos recentes de erro (`CrashLoopBackOff`, `ImagePullBackOff`)
    - [ ] Seletor de container específico dentro de pods multi-container para logs e shell (`-c`)
    - [ ] Filtro/namespace padrão memorizado por conexão
    - [ ] Descoberta e ações (`up`, `down`, `restart`, `logs`) por projeto `Compose`

---

## 2. Explorador de Arquivos e SFTP

- [x] **3. Painel unificado de Arquivos (Explorador + SFTP)** — **`Completo`**
  - **Progresso:** `[████████████████████] 100%`
  - **Descrição:** Unifica no atalho `⌘E` duas visões complementares: **Explorador** (navegação estilo gerenciador de arquivos no Host e dentro de containers Docker) e **SFTP** (transferência clássica em dois painéis).
  - **Etapas:**
    - [x] Abas separadas (`Explorador` e `SFTP`) no painel lateral com estado por aba/sessão
    - [x] Navegação no Host (SSH, local nativo e WSL) e containers Docker em execução
    - [x] Operações básicas no Explorador (`mkdir`, renomear, excluir, `chmod`, favoritos e abrir pasta no terminal)

- [ ] **4. Explorador de arquivos para Podman, k3s e Kubernetes** — **`Não feito`**
  - **Progresso:** `[░░░░░░░░░░░░░░░░░░░░] 0%`
  - **Descrição:** Estender o seletor de origem do **Explorador** (que hoje cobre Host e Docker) para navegar, pré-visualizar, baixar e enviar arquivos dentro de containers **Podman** (`podman exec` / `podman cp`) e **pods Kubernetes** (`kubectl exec` / `kubectl cp`), permitindo escolher namespace e container quando houver múltiplos.
  - **Etapas:**
    - [ ] Estender `ExplorerTarget` para incluir `Podman` e `Kubernetes { namespace, pod, container }`
    - [ ] Implementar listagem, preview e operações de arquivo via `podman exec` e `podman cp`
    - [ ] Implementar listagem, preview e operações de arquivo via `kubectl exec` e `kubectl cp`
    - [ ] Suporte a download `.zip` de pastas internas de Podman e pods Kubernetes

- [ ] **5. Pré-visualização avançada no Explorador** — **`Parcial`**
  - **Progresso:** `[██████████░░░░░░░░░░] 50%`
  - **Descrição:** Aprimorar o visualizador embutido para inspecionar logs grandes, arquivos de configuração e assets visuais diretamente no app, sem precisar baixar nada para a máquina local.
  - **Etapas:**
    - [x] Leitura inline até `256 KiB` sem download (`fs_read_preview`), com detecção automática de binários
    - [x] Quebra de linha configurável, cópia rápida e badge de formato (`YAML`, `TOML`, `LOG`, `JSON`, `CONF`, `ENV`, etc.)
    - [ ] Realce de sintaxe (syntax highlighting) e busca interna (`Ctrl+F`) no texto pré-visualizado
    - [ ] Modo *follow/tail* automático para arquivos `.log` e visualização inline de imagens (`PNG`, `JPG`, `SVG`, `WebP`)

- [ ] **6. Edição rápida inline com salvamento e backup** — **`Parcial`**
  - **Progresso:** `[█████░░░░░░░░░░░░░░░] 25%`
  - **Descrição:** Permitir corrigir rapidamente um `.env`, `nginx.conf` ou `compose.yml` direto no painel de preview quando não valer a pena abrir um editor externo, exibindo as alterações antes de gravar no servidor.
  - **Etapas:**
    - [x] Fluxo completo "Abrir no editor local" com reenvio automático ao salvar (`fs_edit_local`)
    - [ ] Botão "Editar aqui" dentro do painel de pré-visualização para arquivos de texto pequenos
    - [ ] Prévia de diff (antes × depois) antes de confirmar a gravação
    - [ ] Opção de criar backup `.bak` automático antes de sobrescrever

- [x] **7. Download de pastas `.zip` com limite de CPU e persistência** — **`Completo`**
  - **Progresso:** `[████████████████████] 100%`
  - **Descrição:** Compacta diretórios do Host ou de containers Docker para `.zip` com controle de consumo de CPU escolhível (`Mínimo`, `Equilibrado`, `Máximo`) e barra de progresso em tempo real que continua executando normalmente ao trocar de painel lateral.
  - **Etapas:**
    - [x] Seletor de limite de CPU (`systemd-run`, `nice`, `ionice` e nível de compressão)
    - [x] Indicador de progresso por etapa (`preparando`, `escaneando`, `compactando`, `baixando`)
    - [x] Fila global (`useZipQueue`) independente do painel aberto + indicador no botão de Arquivos na barra superior

- [ ] **8. Download segmentado multi-stream (estilo `aria2c`) global** — **`Parcial`**
  - **Progresso:** `[█████░░░░░░░░░░░░░░░] 25%`
  - **Descrição:** Dividir transferências grandes em faixas de bytes baixadas simultaneamente por múltiplos canais SFTP dentro da mesma conexão SSH, acelerando downloads em links com latência alta — estendendo o mecanismo já usado no `.zip` para transferências individuais do SFTP e permitindo retomada por segmento.
  - **Etapas:**
    - [x] Download segmentado em até 4 canais SFTP paralelos para arquivos `.zip` via SSH (com fallback automático se o servidor limitar `MaxSessions`)
    - [ ] Aplicá-lo também a arquivos individuais grandes em `sftp_download` / `fs_download` acima de um tamanho mínimo configurável
    - [ ] Salvar metadados de faixas pendentes (estilo `.part`/`.aria2`) para retomar downloads segmentados após pausa ou queda
    - [ ] Seletor opcional de número máximo de streams por conexão (ex.: `2`, `4`, `6`)

- [ ] **9. Seleção múltipla e Drag & Drop direto no Explorador** — **`Parcial`**
  - **Progresso:** `[█████░░░░░░░░░░░░░░░] 25%`
  - **Descrição:** Tornar a manipulação no **Explorador** tão rápida quanto no gerenciador nativo do sistema operacional, permitindo selecionar vários arquivos/pastas de uma vez e arrastá-los do computador diretamente para o servidor ou container.
  - **Etapas:**
    - [x] Upload/download individual e ações de contexto no Explorador + drag & drop no SFTP clássico
    - [ ] Seleção múltipla com `Shift+Click`, `Ctrl/⌘+Click` e `Ctrl/⌘+A`
    - [ ] Ações em lote (baixar selecionados em um único `.zip`, excluir ou alterar permissões)
    - [ ] Drag & drop de arquivos/pastas externos direto sobre o diretório atual no Explorador

- [ ] **10. Central unificada de tarefas em segundo plano** — **`Parcial`**
  - **Progresso:** `[██████████░░░░░░░░░░] 50%`
  - **Descrição:** Reunir em um popover discreto (ou aba única) todas as operações ativas da sessão — uploads, downloads SFTP e compactações/downloads `.zip` — permitindo pausar, cancelar ou abrir a pasta salva sem precisar voltar ao painel de origem.
  - **Etapas:**
    - [x] Persistência global da fila SFTP (`useTransferQueue`) e da fila `.zip` (`useZipQueue`) com ponto indicador na barra
    - [ ] Popover na barra superior listando todas as tarefas ativas com velocidade, ETA e botão de cancelar/abrir destino

---

## 3. Terminal, Rede, Túneis e Segurança

- [ ] **11. Backup criptografado / portátil de workspace** — **`Não feito`**
  - **Progresso:** `[░░░░░░░░░░░░░░░░░░░░] 0%`
  - **Descrição:** Exportar e importar todo o catálogo (conexões, pastas, temas customizados, snippets, bookmarks SFTP e configurações de túneis) em um único pacote protegido por senha, facilitando migrar para outro computador sem depender de nuvem.
  - **Etapas:**
    - [ ] Formato de exportação JSON/SQLite criptografado com senha derivada (Argon2/PBKDF2 + AES-GCM ou ChaCha20-Poly1305)
    - [ ] Tela de importação com pré-visualização de conflitos (mesclar, sobrescrever ou ignorar duplicatas)

- [ ] **12. Watchdog e reconexão automática de túneis** — **`Não feito`**
  - **Progresso:** `[░░░░░░░░░░░░░░░░░░░░] 0%`
  - **Descrição:** Monitorar túneis `-L`, `-R` e `-D` ativos para detectar portas que pararam de responder após suspensão do notebook ou microquedas de rede e reativá-los automaticamente quando a sessão SSH reconectar.
  - **Etapas:**
    - [ ] Verificação periódica leve do socket/canal de cada túnel ativo
    - [ ] Contador de bytes trafegados e latência básica por túnel no painel
    - [ ] Reativação automática pós-reconexão da sessão principal

- [ ] **13. Snippets inteligentes com variáveis dinâmicas** — **`Parcial`**
  - **Progresso:** `[██████████░░░░░░░░░░] 50%`
  - **Descrição:** Evoluir os snippets atuais para suportar placeholders interativos (ex.: `{{SERVICO}}`, `{{CONTAINER}}`, `{{PORTA}}`) que abrem um formulário rápido antes de injetar ou executar o comando no terminal ativo ou no broadcast.
  - **Etapas:**
    - [x] CRUD completo de snippets com disparo via paleta rápida `⌘K` ou painel de gerenciamento
    - [ ] Parser de variáveis `{{NOME}}` / `{{NOME|padrao}}` com formulário de preenchimento na execução

- [ ] **14. Gráficos de histórico no painel de Desempenho** — **`Parcial`**
  - **Progresso:** `[██████████░░░░░░░░░░] 50%`
  - **Descrição:** Adicionar mini gráficos em série temporal (últimos 2–5 minutos em memória) para CPU, memória e tráfego no painel de Sistema (`⌘⇧S`), ajudando a identificar picos momentâneos durante deploys ou compactações.
  - **Etapas:**
    - [x] Painel completo com leitura periódica de CPU, memória, swap, discos, processos, serviços, portas e log tail
    - [ ] Buffer circular em memória no frontend com sparklines leves (SVG) nas abas de Resumo e Rede

- [ ] **15. Elevação controlada (`sudo`) no Explorador e ações de sistema** — **`Não feito`**
  - **Progresso:** `[░░░░░░░░░░░░░░░░░░░░] 0%`
  - **Descrição:** Permitir acessar diretórios restritos (como `/etc/nginx`, `/var/log/private`) ou reiniciar serviços `systemd` quando conectado com usuário comum usando `sudo` sob demanda, solicitando a senha na memória apenas para aquela operação.
  - **Etapas:**
    - [ ] Modo opcional "Executar com sudo" por sessão ou por pasta no Explorador/Sistema
    - [ ] Prompt seguro pontual sem gravar senha em disco nem no histórico de comandos

- [ ] **16. Notificações nativas do sistema ao concluir tarefas longas** — **`Não feito`**
  - **Progresso:** `[░░░░░░░░░░░░░░░░░░░░] 0%`
  - **Descrição:** Emitir notificação discreta do sistema operacional (Linux/macOS/Windows) quando um `.zip` grande, uma sincronização SFTP ou uma ação longa finalizar enquanto a janela estiver minimizada ou em segundo plano.
  - **Etapas:**
    - [ ] Preferência configurável para ativar/desativar notificações de conclusão e falha
    - [ ] Disparo quando a janela não estiver em foco ao terminar tarefas de longa duração
