const TEXT_EXTENSIONS = new Set([
  "yml",
  "yaml",
  "txt",
  "log",
  "toml",
  "json",
  "jsonc",
  "conf",
  "cfg",
  "ini",
  "env",
  "sh",
  "bash",
  "zsh",
  "fish",
  "md",
  "markdown",
  "xml",
  "csv",
  "tsv",
  "sql",
  "py",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "css",
  "scss",
  "html",
  "htm",
  "rs",
  "go",
  "java",
  "c",
  "h",
  "cpp",
  "hpp",
  "service",
  "socket",
  "timer",
  "properties",
  "hcl",
  "tf",
  "tfvars",
  "lock",
  "example",
  "sample",
]);

const TEXT_FILENAMES = new Set([
  "dockerfile",
  "makefile",
  "readme",
  "license",
  "changelog",
  "hosts",
  "fstab",
  "crontab",
  "resolv.conf",
  "caddyfile",
  "procfile",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zshrc",
  ".vimrc",
  ".gitconfig",
]);

const LANGUAGE_LABELS: Record<string, string> = {
  yml: "YAML",
  yaml: "YAML",
  toml: "TOML",
  log: "LOG",
  txt: "TEXT",
  md: "MD",
  markdown: "MD",
  json: "JSON",
  jsonc: "JSON",
  conf: "CONF",
  cfg: "CONF",
  ini: "INI",
  env: "ENV",
  sh: "SHELL",
  bash: "SHELL",
  zsh: "SHELL",
  fish: "SHELL",
  xml: "XML",
  csv: "CSV",
  tsv: "TSV",
  sql: "SQL",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  scss: "CSS",
  js: "JS",
  mjs: "JS",
  cjs: "JS",
  ts: "TS",
  tsx: "TSX",
  jsx: "JSX",
  py: "PYTHON",
  rs: "RUST",
  go: "GO",
  hcl: "HCL",
  tf: "TF",
  service: "UNIT",
  properties: "PROPS",
};

function getExtension(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot <= 0 || dot === lower.length - 1) return "";
  return lower.slice(dot + 1);
}

/** Indica se o arquivo é reconhecido pelo nome/extensão como texto para badges da lista. */
export function isPreviewableTextFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (TEXT_FILENAMES.has(lower)) return true;
  if (lower.startsWith(".env.") || lower === ".env") return true;
  if (lower.startsWith("dockerfile.")) return true;
  const ext = getExtension(lower);
  return ext !== "" && TEXT_EXTENSIONS.has(ext);
}

/** Rótulo curto da linguagem/formato para badges na listagem e preview. */
export function fileLanguageLabel(name: string): string {
  const lower = name.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) return "ENV";
  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return "DOCKER";
  if (lower === "makefile") return "MAKE";
  if (TEXT_FILENAMES.has(lower)) return "TEXT";
  const ext = getExtension(lower);
  if (ext && LANGUAGE_LABELS[ext]) return LANGUAGE_LABELS[ext];
  if (ext && TEXT_EXTENSIONS.has(ext)) return "TEXT";
  return "TEXTO";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export function formatShortDate(epochSecs: number): string {
  const d = new Date(epochSecs * 1000);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  }
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "short" });
  }
  return d.toLocaleDateString("pt-BR", { month: "short", year: "numeric" });
}

export function formatOctal(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, "0");
}

export function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(path) || path.startsWith("\\\\") || (path.includes("\\") && !path.includes("/"));
}

export function joinPath(base: string, name: string): string {
  const win = isWindowsPath(base);
  const sep = win ? "\\" : "/";
  const cleanName = win ? name.replaceAll("/", "\\") : name;
  if (!base) return cleanName;
  return base.endsWith("/") || base.endsWith("\\") ? `${base}${cleanName}` : `${base}${sep}${cleanName}`;
}

export function parentPath(path: string): string {
  if (isWindowsPath(path)) {
    const clean = path.replace(/[\\/]+$/, "");
    if (/^[A-Za-z]:$/.test(clean)) return `${clean}\\`;
    const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
    if (idx < 0) return path;
    const up = clean.slice(0, idx);
    return /^[A-Za-z]:$/.test(up) ? `${up}\\` : up;
  }
  return parentPosix(path);
}

export function splitBreadcrumbs(path: string): { label: string; path: string }[] {
  if (isWindowsPath(path)) {
    const norm = path.replaceAll("/", "\\").replace(/\\+$/, "");
    const m = /^([A-Za-z]:)(?:\\(.*))?$/.exec(norm);
    if (m) {
      const root = `${m[1]}\\`;
      const segs = [{ label: root, path: root }];
      const rest = (m[2] ?? "").split("\\").filter(Boolean);
      let acc = m[1];
      for (const part of rest) {
        acc += `\\${part}`;
        segs.push({ label: part, path: acc });
      }
      return segs;
    }
    return [{ label: path, path }];
  }
  const clean = normalizePosix(path);
  if (clean === "/") return [{ label: "/", path: "/" }];
  const parts = clean.split("/").filter(Boolean);
  const segs = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc += `/${part}`;
    segs.push({ label: part, path: acc });
  }
  return segs;
}

export function joinPosix(base: string, name: string): string {
  const cleanBase = base === "/" ? "/" : base.replace(/\/+$/, "");
  const cleanName = name.replace(/^\/+/, "");
  if (!cleanName) return cleanBase || "/";
  return cleanBase === "/" ? `/${cleanName}` : `${cleanBase}/${cleanName}`;
}

export function parentPosix(path: string): string {
  const normalized = normalizePosix(path);
  if (normalized === "/") return "/";
  const idx = normalized.lastIndexOf("/");
  return idx <= 0 ? "/" : normalized.slice(0, idx);
}

export function normalizePosix(path: string): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed === "/") return "/";
  const parts: string[] = [];
  for (const part of trimmed.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}
