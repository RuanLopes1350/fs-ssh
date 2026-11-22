export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  sort: number;
}

export interface Identity {
  id: string;
  label: string;
  /** `host` (achada em ~/.ssh), `generated` (criada aqui), `imported` (arquivo `-i` apontado) ou `agent` (só no agente). */
  source: "host" | "generated" | "imported" | "agent";
  path: string | null;
  pubkey: string;
  fingerprint: string;
  keyType: string;
  hasPassphrase: boolean;
  comment: string;
  inAgent: boolean;
}

/** Paleta no formato ITheme do xterm.js — vai direto em `term.options.theme`. */
export interface TerminalPalette {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent?: string;
  selectionBackground?: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface Theme {
  id: string;
  name: string;
  isBuiltin: boolean;
  json: TerminalPalette;
}

/**
 * Id da "conexão" sintética do terminal local. Não existe no banco: serve para
 * o resto da UI tratar o shell da máquina como mais uma conexão.
 */
export const LOCAL_CONNECTION_ID = "__local__";

/**
 * Id da "conexão" sintética do WSL genérico (usado quando configurado manualmente
 * ou como fallback quando nenhuma distribuição específica é listada).
 */
export const WSL_CONNECTION_ID = "__wsl__";

/**
 * Prefixo das conexões sintéticas do WSL no Windows (`__wsl__:<distro>`).
 */
export const WSL_CONNECTION_PREFIX = "__wsl__:";

/** Distribuição WSL instalada localmente, retornada por `wsl_list`. */
export interface WslDistro {
  id: string;
  name: string;
  icon: string;
}

/**
 * Indica se o id representa qualquer sessão local — seja o shell nativo da
 * máquina (`__local__`), WSL genérico (`__wsl__`) ou uma distribuição WSL (`__wsl__:<distro>`).
 */
export function isLocalConnection(id: string | null | undefined): boolean {
  return (
    id === LOCAL_CONNECTION_ID ||
    id === WSL_CONNECTION_ID ||
    (typeof id === "string" && id.startsWith(WSL_CONNECTION_PREFIX))
  );
}

/** Indica se o id representa uma sessão WSL. */
export function isWslConnection(id: string | null | undefined): boolean {
  return (
    id === WSL_CONNECTION_ID ||
    (typeof id === "string" && id.startsWith(WSL_CONNECTION_PREFIX))
  );
}

/** Extrai o nome da distribuição WSL a partir do `connectionId`, ou `null`. */
export function wslDistroName(id: string | null | undefined): string | null {
  if (typeof id === "string" && id.startsWith(WSL_CONNECTION_PREFIX)) {
    return id.slice(WSL_CONNECTION_PREFIX.length) || null;
  }
  return null;
}

export type AuthMethod = "auto" | "agent" | "key" | "password";

export interface Connection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  identityId: string | null;
  jumpHostId: string | null;
  folderId: string | null;
  color: string;
  icon: string;
  themeId: string | null;
  isProduction: boolean;
  /** Abre a sessão travada para escrita — só olhar, sem digitar. */
  readOnly: boolean;
  notes: string;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
}

export interface SessionInfo {
  sessionId: string;
  connectionId: string;
  host: string;
  username: string;
  fingerprint: string;
  banner: string | null;
  /** Sessão aberta em modo somente leitura (vem da conexão). */
  readOnly: boolean;
}

export interface SessionClosed {
  sessionId: string;
  exitStatus: number | null;
  reason: string;
}

/** Chave pública no `~/.ssh` do host da sessão. */
export interface RemotePubkey {
  path: string;
  keyType: string;
  fingerprint: string;
  comment: string;
  /** Linha OpenSSH completa. */
  pubkey: string;
}

export interface KnownHost {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  pubkey: string;
  firstSeen: string;
  lastSeen: string;
}

export interface Snippet {
  id: string;
  name: string;
  body: string;
  tagScope: string | null;
}

export interface RemoteEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink" | "other";
  size: number;
  permissions: number | null;
  mtime: number | null;
  uid: number | null;
  gid: number | null;
  user: string | null;
  group: string | null;
}

export interface LocalEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink";
  size: number;
}

export interface Progress {
  transferred: number;
  total: number;
  done: boolean;
  error: string | null;
  /** Interrompida a pedido (pausa): o que chegou fica, e a retomada continua. */
  cancelled: boolean;
}

export interface SshConfigHost {
  alias: string;
  hostname: string;
  user: string | null;
  port: number | null;
  identityFile: string | null;
  proxyJump: string | null;
  forwardAgent: boolean;
}

/** Erro estruturado vindo do Rust. `kind` decide qual diálogo abrir. */
export interface AppError {
  kind:
    | "error"
    | "db"
    | "io"
    | "sftp"
    | "no_session"
    | "host_key_unknown"
    | "host_key_changed"
    | "auth_required"
    | "auth_failed";
  message: string;
  data: Record<string, unknown> | null;
}

export interface HostKeyPrompt {
  host: string;
  port: number;
  fingerprint: string;
  algorithm: string;
  knownFingerprint?: string;
  changed: boolean;
}

export interface AuthPrompt {
  authKind: "passphrase" | "password";
  prompt: string;
  /** O segredo pedido é do jump host (bastion), não do destino. */
  forJump: boolean;
}

export interface PortForward {
  id: string;
  connectionId: string;
  /** `local` (-L), `remote` (-R) ou `dynamic` (-D, proxy SOCKS5). */
  kind: "local" | "remote" | "dynamic";
  label: string;
  bindAddr: string;
  /** -L: porta local escutada; -R: porta exposta no servidor. */
  localPort: number;
  /** -L: destino alcançado pelo servidor; -R: destino na máquina local. */
  remoteHost: string;
  remotePort: number;
  autoStart: boolean;
}

export interface LogEntry {
  id: number;
  /** RFC3339 em UTC. */
  ts: string;
  level: "info" | "warn" | "error";
  kind: string;
  connectionId: string | null;
  connection: string;
  message: string;
}

/** Filtros da tela de logs. Datas em `YYYY-MM-DD`. */
export interface LogQuery {
  from?: string;
  to?: string;
  connectionId?: string;
  level?: string;
  search?: string;
  limit?: number;
}

export interface Recording {
  name: string;
  path: string;
  size: number;
  /** Epoch em segundos. */
  modified: number;
  /** `text` (legível) ou `cast` (asciinema, com replay). */
  format: "text" | "cast";
}

export interface AutostartResult {
  started: string[];
  errors: string[];
}

export interface ExecResult {
  exitCode: number;
  output: string;
}

export type ContainerEngineKind = "docker" | "podman" | "k3s" | "microk8s" | "kubectl";

export interface ContainerRuntime {
  kind: ContainerEngineKind;
  /** Rótulo curto para a UI ("Docker", "Podman", "k3s", "MicroK8s", "Kubernetes"). */
  label: string;
  /** Comando base para interações no PTY (ex: "docker", "podman", "k3s kubectl", "sudo k3s kubectl", "kubectl"). */
  cli: string;
  /** Indica se o socket/configuração do runtime está ativo no host. */
  active: boolean;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  status: string;
  ports: string;
  running: boolean;
}

export interface DockerImage {
  id: string;
  repository: string;
  tag: string;
  size: string;
  created: string;
}

export interface KubePod {
  namespace: string;
  name: string;
  ready: string;
  status: string;
  restarts: string;
  age: string;
  image: string;
  node: string;
  running: boolean;
}

/** Um endereço de uma interface, com prefixo e (em IPv4) máscara decimal. */
export interface NetAddr {
  addr: string;
  prefix: number;
  /** "255.255.255.0" — vazio em IPv6, onde só o prefixo se usa. */
  netmask: string;
}

export interface NetInterface {
  name: string;
  mac: string;
  /** Interface com a flag `UP`. */
  up: boolean;
  ipv4: NetAddr[];
  ipv6: NetAddr[];
}

export interface NetRoute {
  gateway: string;
  /** Interface por onde a rota sai; vazio quando o sistema não informa. */
  iface: string;
}

/** Configuração de rede do host da sessão, lida por um exec só. */
export interface NetInfo {
  hostname: string;
  interfaces: NetInterface[];
  gateways: NetRoute[];
  dns: string[];
  search: string[];
}

/** Uma transferência encerrada, como fica no histórico do banco. */
export interface Transfer {
  id: string;
  ts: string;
  connectionId: string | null;
  connection: string;
  direction: "up" | "down";
  local: string;
  remote: string;
  bytes: number;
  total: number;
  /** done | error | cancelled */
  status: string;
  error: string;
}

export interface SftpBookmark {
  id: string;
  connectionId: string;
  side: "remote" | "local";
  label: string;
  path: string;
}

/** Origem exibida no Explorador de arquivos: filesystem do host ou interno de um container Docker. */
export type ExplorerTarget =
  | { kind: "host" }
  | { kind: "docker"; id: string; name: string };

/** Modo ativo dentro do painel unificado de Arquivos (`⌘E`). */
export type FilesPanelMode = "explorer" | "sftp";

export interface ExplorerDockerContainer {
  id: string;
  name: string;
  image: string;
}

export interface FsListResult {
  path: string;
  entries: RemoteEntry[];
}

export interface FilePreviewResult {
  content: string;
  size: number;
  truncated: boolean;
  isBinary: boolean;
}

export type ZipCpuLimit = "low" | "balanced" | "fast";

export interface ZipDownloadProgress {
  phase: "preparing" | "scanning" | "zipping" | "downloading" | "done";
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  streams: number;
  currentFile: string;
  throttleInfo: string;
  done: boolean;
  cancelled: boolean;
  error: string | null;
}

/** Uma entrada da árvore de um diretório, com o caminho relativo à raiz. */
export interface WalkEntry {
  rel: string;
  size: number;
  mtime: number;
  isDir: boolean;
}

export interface Checksum {
  remote: string;
  local: string;
  equal: boolean;
}

/** Uma diferença entre a pasta local e a remota. */
export interface DiffEntry {
  rel: string;
  status: "onlyLocal" | "onlyRemote" | "differs" | "equal";
  localSize: number;
  remoteSize: number;
  localMtime: number;
  remoteMtime: number;
}

export interface SysDisk {
  filesystem: string;
  mount: string;
  total: number;
  used: number;
  percent: number;
}

/** Retrato do host: carga, memória, disco e o de sempre do `uptime`. */
export interface SysOverview {
  os: string;
  kernel: string;
  uptimeSecs: number;
  /** Carga de 1, 5 e 15 minutos. */
  load: number[];
  cpuCount: number;
  /** `null` quando o host não deu como medir. */
  cpuPercent: number | null;
  memTotal: number;
  memUsed: number;
  swapTotal: number;
  swapUsed: number;
  disks: SysDisk[];
}

export interface SysService {
  unit: string;
  /** active | inactive | failed | activating… */
  active: string;
  /** running | exited | dead… */
  sub: string;
  description: string;
  enabled: boolean;
}

export interface SysProcess {
  pid: number;
  user: string;
  cpu: number;
  mem: number;
  elapsed: string;
  command: string;
}

export interface SysPort {
  proto: string;
  address: string;
  port: number;
  process: string;
  pid: number | null;
}

export interface SysUpdates {
  manager: string;
  packages: string[];
  rebootRequired: boolean;
}

/** Evento `edit-saved`: o watcher do "editar localmente" gravou no servidor. */
export interface EditSaved {
  sessionId: string;
  remote: string;
  local: string;
  ok: boolean;
  error: string | null;
}
