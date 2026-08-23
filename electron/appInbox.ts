import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { debugMonitor } from "./debugGate";
import { hiveRoot, hiveWorkspacePath } from "./hive";
import { searchPlayerPublic, type PlayerSearchMatch } from "./playerSearch";
import type { AppSettings } from "../shared/types";

type AppRequest = {
  v?: number;
  id?: string;
  op?: string;
  payload?: Record<string, unknown>;
};

type AppResponse = {
  v: 1;
  id: string;
  ok: boolean;
  status: "searching" | "done" | "error";
  error?: string;
  data?: PlayerSearchMatch;
};

let pollTimer: ReturnType<typeof setInterval> | null = null;
let aliveTimer: ReturnType<typeof setInterval> | null = null;
const inflight = new Set<string>();

function ensureDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true });
  }
}

function appDirs(settings?: AppSettings): { inboxRoot: string; outboxRoot: string; alivePath: string } {
  const root = hiveRoot(settings);
  return {
    inboxRoot: join(root, "app-inbox"),
    outboxRoot: join(root, "app-outbox"),
    alivePath: join(root, "app-alive.json"),
  };
}

function writeAlive(settings?: AppSettings): void {
  const { alivePath } = appDirs(settings);
  ensureDir(hiveRoot(settings));
  writeFileSync(
    alivePath,
    JSON.stringify({ v: 1, at: Date.now(), pid: process.pid, app: "Account Manager" }),
    "utf8",
  );
}

function writeResponse(userId: number, response: AppResponse, settings?: AppSettings): void {
  const { outboxRoot } = appDirs(settings);
  const dir = join(outboxRoot, String(userId));
  ensureDir(dir);
  writeFileSync(join(dir, `${response.id}.json`), JSON.stringify(response), "utf8");
}

async function handlePlayerSearch(userId: number, req: AppRequest, settings?: AppSettings): Promise<void> {
  const id = String(req.id || "");
  if (!id) {
    return;
  }
  const query = String(req.payload?.query || req.payload?.username || "").trim();
  if (!query) {
    writeResponse(userId, { v: 1, id, ok: false, status: "error", error: "invalid_query" }, settings);
    return;
  }
  writeResponse(userId, { v: 1, id, ok: true, status: "searching" }, settings);
  const started = Date.now();
  try {
    const match = await searchPlayerPublic(query);
    if (!match) {
      writeResponse(userId, { v: 1, id, ok: false, status: "done", error: "not_found" }, settings);
      debugMonitor().record("app-inbox", `player.search miss (${query})`, {
        durationMs: Date.now() - started,
        detail: { userId, query },
      });
      return;
    }
    writeResponse(userId, { v: 1, id, ok: true, status: "done", data: match }, settings);
    debugMonitor().record("app-inbox", `player.search hit @${match.username}`, {
      durationMs: Date.now() - started,
      detail: { userId, query, jobId: match.jobId, placeId: match.placeId },
    });
  } catch (err) {
    writeResponse(
      userId,
      { v: 1, id, ok: false, status: "error", error: String((err as Error)?.message || err || "search_failed") },
      settings,
    );
    debugMonitor().record("app-inbox", `player.search error (${query})`, {
      level: "error",
      durationMs: Date.now() - started,
      detail: { userId, query, error: String(err) },
    });
  }
}

function processRequestFile(filePath: string, settings?: AppSettings): void {
  let parsed: AppRequest;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as AppRequest;
  } catch {
    try {
      unlinkSync(filePath);
    } catch {
      /* ignore */
    }
    return;
  }
  const userId = Number(parsed.payload?.robloxUserId ?? parsed.payload?.userId);
  const parts = filePath.split(/[/\\]/);
  const userIdFromPath = Number(parts[parts.length - 2]);
  const uid = Number.isFinite(userId) && userId > 0 ? Math.floor(userId) : userIdFromPath;
  const id = String(parsed.id || "");
  const key = `${uid}:${id}`;
  if (!uid || !id || inflight.has(key)) {
    return;
  }
  inflight.add(key);
  try {
    unlinkSync(filePath);
  } catch {
    /* ignore */
  }
  void (async () => {
    try {
      if (parsed.op === "player.search") {
        await handlePlayerSearch(uid, parsed, settings);
      } else {
        writeResponse(uid, { v: 1, id, ok: false, status: "error", error: "unknown_op" }, settings);
      }
    } finally {
      inflight.delete(key);
    }
  })();
}

function scanInbox(settings?: AppSettings): void {
  const { inboxRoot } = appDirs(settings);
  if (!existsSync(inboxRoot)) {
    return;
  }
  let userDirs: string[] = [];
  try {
    userDirs = readdirSync(inboxRoot);
  } catch {
    return;
  }
  for (const userDir of userDirs) {
    const uid = Number(userDir);
    if (!Number.isFinite(uid) || uid <= 0) {
      continue;
    }
    const dir = join(inboxRoot, userDir);
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".json"));
    } catch {
      continue;
    }
    for (const name of files) {
      const filePath = join(dir, name);
      try {
        statSync(filePath);
      } catch {
        continue;
      }
      processRequestFile(filePath, settings);
    }
  }
}

export function startAppInboxWatcher(getSettings: () => AppSettings): void {
  if (pollTimer) {
    clearInterval(pollTimer);
  }
  if (aliveTimer) {
    clearInterval(aliveTimer);
  }
  writeAlive(getSettings());
  aliveTimer = setInterval(() => writeAlive(getSettings()), 1000);
  scanInbox(getSettings());
  pollTimer = setInterval(() => scanInbox(getSettings()), 400);
}

export function reloadAppInboxWatcher(getSettings: () => AppSettings): void {
  writeAlive(getSettings());
  scanInbox(getSettings());
}

export function appInboxWorkspace(): string {
  return hiveWorkspacePath();
}
