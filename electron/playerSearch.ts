import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { CHROME_UA } from "./auth";
import { hiveRoot, listSessions } from "./hive";

const SEA_PLACE_IDS = [12604352060, 15449776494] as const;
const SEA_PLACE_SET = new Set<number>(SEA_PLACE_IDS);
const PLACE_LABEL: Record<number, string> = {
  12604352060: "Bronze Sea",
  15449776494: "Nimbus Sea",
};
const PLACE_SEA_NAME: Record<number, string> = {
  12604352060: "The Bronze Sea",
  15449776494: "The Nimbus Sea",
};

const REQUEST_GAP_MS = 400;
const PAGE_GAP_MS = 500;
const BATCH_GAP_MS = 350;
const MAX_PAGES_PER_PLACE = 10;
const MAX_429_RETRIES = 5;

export type PlayerSearchMatch = {
  userId: number;
  username: string;
  displayName?: string;
  placeId: number;
  placeLabel: string;
  seaName: string;
  jobId: string;
  playing: number;
  maxPlayers: number;
  ping?: number;
};

type PublicServer = {
  id: string;
  playing: number;
  maxPlayers: number;
  playerTokens?: string[];
  ping?: number;
};

type ResolvedUser = { userId: number; username: string; displayName: string };

let lastRequestAt = 0;

async function throttle(minGapMs = REQUEST_GAP_MS): Promise<void> {
  const now = Date.now();
  const wait = minGapMs - (now - lastRequestAt);
  if (wait > 0) {
    await new Promise((r) => setTimeout(r, wait));
  }
  lastRequestAt = Date.now();
}

async function robloxJson<T>(url: string, init?: RequestInit): Promise<T> {
  let lastStatus = 0;
  for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt += 1) {
    await throttle();
    const res = await fetch(url, {
      ...init,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": CHROME_UA,
        ...(init?.headers || {}),
      },
    });
    lastStatus = res.status;
    if (res.status === 429) {
      const backoff = Math.min(12_000, 700 * 2 ** attempt);
      await new Promise((r) => setTimeout(r, backoff));
      continue;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }
  throw new Error(`HTTP ${lastStatus || 429}`);
}

/** Roblox CDN asset hash embedded in avatar thumbnail URLs (same for user-id and token thumbs). */
function extractThumbHash(imageUrl: string): string | null {
  if (!imageUrl) {
    return null;
  }
  const direct = imageUrl.match(/rbxcdn\.com\/(?:30DAY\/)?([a-f0-9]{32})/i);
  if (direct?.[1]) {
    return direct[1].toLowerCase();
  }
  const fallback = imageUrl.match(/\/([a-f0-9]{32})\//i);
  return fallback?.[1]?.toLowerCase() || null;
}

function urlHasThumbHash(imageUrl: string, hash: string): boolean {
  if (!imageUrl || !hash) {
    return false;
  }
  return imageUrl.toLowerCase().includes(hash.toLowerCase());
}

async function resolveUsername(query: string): Promise<ResolvedUser | null> {
  const name = query.trim().replace(/^@+/, "");
  if (!name) {
    return null;
  }
  const body = await robloxJson<{ data?: { id?: number; name?: string; displayName?: string }[] }>(
    "https://users.roblox.com/v1/usernames/users",
    {
      method: "POST",
      body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }),
    },
  );
  const row = body.data?.[0];
  if (!row?.id || !row.name) {
    return null;
  }
  return {
    userId: Math.floor(row.id),
    username: row.name,
    displayName: row.displayName || row.name,
  };
}

async function avatarHeadshotHash(userId: number): Promise<string | null> {
  const json = await robloxJson<{ data?: { imageUrl?: string; state?: string }[] }>(
    `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=150x150&format=Png&isCircular=false`,
  );
  const row = json.data?.[0];
  if (!row || row.state !== "Completed" || !row.imageUrl) {
    return null;
  }
  return extractThumbHash(row.imageUrl);
}

function matchFromHiveRecord(
  user: ResolvedUser,
  record: { placeId?: number; jobId?: string; username?: string; connected?: boolean; alive?: boolean },
): Omit<PlayerSearchMatch, "userId" | "username" | "displayName"> | null {
  const placeId = Number(record.placeId);
  const jobId = typeof record.jobId === "string" ? record.jobId.trim() : "";
  if (!jobId || !SEA_PLACE_SET.has(placeId)) {
    return null;
  }
  if (record.connected === false || record.alive === false) {
    return null;
  }
  return {
    placeId,
    placeLabel: PLACE_LABEL[placeId] || String(placeId),
    seaName: PLACE_SEA_NAME[placeId] || PLACE_LABEL[placeId] || "",
    jobId,
    playing: 0,
    maxPlayers: 20,
  };
}

function searchHiveSessions(user: ResolvedUser): Omit<PlayerSearchMatch, "userId" | "username" | "displayName"> | null {
  for (const session of listSessions()) {
    if (session.userId !== user.userId) {
      const uname = session.username?.toLowerCase();
      if (!uname || uname !== user.username.toLowerCase()) {
        continue;
      }
    }
    if (session.liveness === "offline") {
      continue;
    }
    const hit = matchFromHiveRecord(user, session);
    if (hit) {
      return hit;
    }
  }

  const path = join(hiveRoot(), "sessions", `${user.userId}.json`);
  if (!existsSync(path)) {
    return null;
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return matchFromHiveRecord(user, {
      placeId: Number(raw.placeId),
      jobId: typeof raw.jobId === "string" ? raw.jobId : undefined,
      username: typeof raw.username === "string" ? raw.username : undefined,
      connected: raw.connected !== false,
      alive: raw.alive !== false,
    });
  } catch {
    return null;
  }
}

async function fetchPublicPage(placeId: number, cursor?: string): Promise<{ servers: PublicServer[]; next?: string }> {
  let url = `https://games.roblox.com/v1/games/${placeId}/servers/Public?sortOrder=2&limit=100`;
  if (cursor) {
    url += `&cursor=${encodeURIComponent(cursor)}`;
  }
  const data = await robloxJson<{ data?: PublicServer[]; nextPageCursor?: string }>(url);
  return { servers: data.data || [], next: data.nextPageCursor || undefined };
}

async function tokenThumbUrls(tokens: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (tokens.length === 0) {
    return out;
  }
  const body = tokens.map((token, index) => ({
    requestId: String(index),
    token,
    type: "AvatarHeadShot",
    size: "150x150",
    format: "Png",
    isCircular: false,
  }));
  const json = await robloxJson<{ data?: { requestId?: string; state?: string; imageUrl?: string }[] }>(
    "https://thumbnails.roblox.com/v1/batch",
    { method: "POST", body: JSON.stringify(body) },
  );
  for (const row of json.data || []) {
    if (row.state !== "Completed" || !row.imageUrl) {
      continue;
    }
    const idx = Number(row.requestId);
    const token = tokens[idx];
    if (token) {
      out.set(token, row.imageUrl);
    }
  }
  return out;
}

async function searchPlace(
  targetHash: string,
  placeId: number,
  maxPages = MAX_PAGES_PER_PLACE,
): Promise<Omit<PlayerSearchMatch, "userId" | "username" | "displayName"> | null> {
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const { servers, next } = await fetchPublicPage(placeId, cursor);
    for (const server of servers) {
      const jobId = server.id;
      const playing = Number(server.playing) || 0;
      const maxPlayers = Number(server.maxPlayers) || 20;
      if (!jobId || playing <= 0) {
        continue;
      }
      const tokens = Array.isArray(server.playerTokens) ? server.playerTokens.filter(Boolean) : [];
      if (tokens.length === 0) {
        continue;
      }
      for (let i = 0; i < tokens.length; i += 100) {
        const batch = tokens.slice(i, i + 100);
        const urls = await tokenThumbUrls(batch);
        for (const [, imageUrl] of urls) {
          if (urlHasThumbHash(imageUrl, targetHash)) {
            return {
              placeId,
              placeLabel: PLACE_LABEL[placeId] || String(placeId),
              seaName: PLACE_SEA_NAME[placeId] || PLACE_LABEL[placeId] || "",
              jobId,
              playing,
              maxPlayers,
              ping: Number(server.ping) || undefined,
            };
          }
        }
        await throttle(BATCH_GAP_MS);
      }
    }
    if (!next) {
      break;
    }
    cursor = next;
    await throttle(PAGE_GAP_MS);
  }
  return null;
}

export async function searchPlayerPublic(query: string, signal?: AbortSignal): Promise<PlayerSearchMatch | null> {
  const user = await resolveUsername(query);
  if (!user) {
    return null;
  }
  if (signal?.aborted) {
    return null;
  }

  const hiveHit = searchHiveSessions(user);
  if (hiveHit) {
    return {
      userId: user.userId,
      username: user.username,
      displayName: user.displayName,
      ...hiveHit,
    };
  }

  const targetHash = await avatarHeadshotHash(user.userId);
  if (!targetHash) {
    return null;
  }

  for (const placeId of SEA_PLACE_IDS) {
    if (signal?.aborted) {
      return null;
    }
    const hit = await searchPlace(targetHash, placeId);
    if (hit) {
      return {
        userId: user.userId,
        username: user.username,
        displayName: user.displayName,
        ...hit,
      };
    }
  }
  return null;
}
