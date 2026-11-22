import { create } from "zustand";
import { api, asAppError, Channel } from "../lib/ipc";
import type { ExplorerTarget, ZipCpuLimit, ZipDownloadProgress } from "../lib/types";

export interface ZipJob {
  id: string;
  sessionId: string;
  folderName: string;
  remotePath: string;
  localPath: string;
  target: ExplorerTarget;
  cpuLimit: ZipCpuLimit;
  status: "running" | "done" | "error" | "cancelled";
  progress: ZipDownloadProgress;
  bytesPerSec: number;
  error?: string;
  at: number;
}

interface ZipQueueState {
  jobs: ZipJob[];
  start: (opts: {
    sessionId: string;
    target: ExplorerTarget;
    remotePath: string;
    folderName: string;
    localPath: string;
    cpuLimit: ZipCpuLimit;
    onSettled?: (job: ZipJob) => void;
  }) => string;
  cancel: (id: string) => void;
  dismiss: (id: string) => void;
  clearFinished: (sessionId: string) => void;
  dropSession: (sessionId: string) => void;
}

const MAX_SETTLED_PER_SESSION = 5;

function trimSettled(jobs: ZipJob[], sessionId: string): ZipJob[] {
  let keptSettled = 0;
  return jobs.filter((j) => {
    if (j.sessionId !== sessionId || j.status === "running") return true;
    keptSettled += 1;
    return keptSettled <= MAX_SETTLED_PER_SESSION;
  });
}

function updateJob(
  set: (fn: (s: ZipQueueState) => Partial<ZipQueueState>) => void,
  id: string,
  patch: Partial<ZipJob> | ((cur: ZipJob) => ZipJob),
) {
  set((s) => ({
    jobs: s.jobs.map((j) =>
      j.id === id ? (typeof patch === "function" ? patch(j) : { ...j, ...patch }) : j,
    ),
  }));
}

/**
 * Fila global de downloads de pastas como `.zip`.
 *
 * Vive fora do `ExplorerView` (React) para que trocar para Desempenho,
 * Docker, Rede ou outra aba mantenha o canal IPC e a tarefa vivos em
 * segundo plano até concluírem ou serem explicitamente cancelados.
 */
export const useZipQueue = create<ZipQueueState>((set, get) => ({
  jobs: [],

  start: ({ sessionId, target, remotePath, folderName, localPath, cpuLimit, onSettled }) => {
    const id = crypto.randomUUID();
    const initialProgress: ZipDownloadProgress = {
      phase: target.kind === "docker" ? "preparing" : "scanning",
      filesDone: 0,
      filesTotal: 0,
      bytesDone: 0,
      bytesTotal: 0,
      streams: 0,
      currentFile: "",
      throttleInfo: "",
      done: false,
      cancelled: false,
      error: null,
    };

    const job: ZipJob = {
      id,
      sessionId,
      folderName,
      remotePath,
      localPath,
      target,
      cpuLimit,
      status: "running",
      progress: initialProgress,
      bytesPerSec: 0,
      at: Date.now(),
    };

    set((s) => ({ jobs: trimSettled([job, ...s.jobs], sessionId) }));

    const ch = new Channel<ZipDownloadProgress>();
    let latest = initialProgress;
    let dlLastAt = 0;
    let dlLastBytes = 0;
    let smoothedRate = 0;

    ch.onmessage = (p) => {
      latest = p;
      const now = performance.now();
      let nextRate = 0;
      if (p.phase === "downloading") {
        if (dlLastAt === 0) {
          dlLastAt = now;
          dlLastBytes = p.bytesDone;
        } else {
          const dt = (now - dlLastAt) / 1000;
          if (dt >= 0.35 && p.bytesDone >= dlLastBytes) {
            const inst = (p.bytesDone - dlLastBytes) / dt;
            smoothedRate = smoothedRate > 0 ? smoothedRate * 0.55 + inst * 0.45 : inst;
            dlLastAt = now;
            dlLastBytes = p.bytesDone;
          }
          nextRate = smoothedRate;
        }
      }

      updateJob(set, id, (cur) => ({
        ...cur,
        progress: p.done ? { ...cur.progress, done: true, cancelled: p.cancelled, error: p.error } : p,
        bytesPerSec: p.phase === "downloading" ? nextRate || cur.bytesPerSec : cur.bytesPerSec,
      }));
    };

    void (async () => {
      try {
        await api.fsDownloadZip(
          sessionId,
          id,
          target,
          remotePath,
          localPath,
          cpuLimit,
          ch,
        );
        updateJob(set, id, (cur) => ({
          ...cur,
          status: "done",
          progress: {
            ...cur.progress,
            phase: "done",
            done: true,
            cancelled: false,
            error: null,
          },
        }));
      } catch (e) {
        const msg = asAppError(e).message;
        const wasCancelled = latest.cancelled || msg.toLowerCase().includes("cancelado");
        updateJob(set, id, (cur) => ({
          ...cur,
          status: wasCancelled ? "cancelled" : "error",
          error: wasCancelled ? undefined : msg,
          progress: {
            ...cur.progress,
            done: true,
            cancelled: wasCancelled,
            error: wasCancelled ? null : msg,
          },
        }));
      } finally {
        const settled = get().jobs.find((j) => j.id === id);
        if (settled && onSettled) onSettled(settled);
      }
    })();

    return id;
  },

  cancel: (id) => {
    void api.sftpCancel(id);
  },

  dismiss: (id) => {
    set((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) }));
  },

  clearFinished: (sessionId) => {
    set((s) => ({
      jobs: s.jobs.filter((j) => j.sessionId !== sessionId || j.status === "running"),
    }));
  },

  dropSession: (sessionId) => {
    for (const j of get().jobs) {
      if (j.sessionId === sessionId && j.status === "running") {
        void api.sftpCancel(j.id);
      }
    }
    set((s) => ({ jobs: s.jobs.filter((j) => j.sessionId !== sessionId) }));
  },
}));
