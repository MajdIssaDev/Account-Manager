import { createHash } from "crypto";
import { CHROME_UA } from "./auth";

const SEA_PLACE_IDS = [12604352060, 15449776494] as const;
const PLACE_LABEL: Record<number, string> = {
  12604352060: "Bronze Sea",
  15449776494: "Nimbus Sea",
};
const PLACE_SEA_NAME: Record<number, string> = {
  12604352060: "The Bronze Sea",
  15449776494: "The Nimbus Sea",
};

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

type TokenThumbRequest = {
  token: string;
  type: "AvatarHeadshot";
  size: "150x150";
  requestId: string;
};

async function robloxJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": CHROME_UA,
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

async function resolveUsername(query: string): Promise<{ userId: number; username: string; displayName: string } | null> {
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

async function avatarHeadshotUrl(userId: number): Promise<string | null> {
  const json = await robloxJson<{ data?: { imageUrl?: string; state?: string }[] }>(
    `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=150x150&format=Png&isCircular=false`,
  );
  const row = json.data?.[0];
  if (!row || row.state !== "Completed" || !row.imageUrl) {
    return null;
  }
  return row.imageUrl;
}

async function imageSha256(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": CHROME_UA } });
    if (!res.ok) {
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 32) {
      return null;
    }
    return createHash("sha256").update(buf).digest("hex");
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

async function tokenThumbHashes(tokens: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (tokens.length === 0) {
    return out;
  }
  const body: TokenThumbRequest[] = tokens.map((token, index) => ({
    token,
    type: "AvatarHeadshot",
    size: "150x150",
    requestId: String(index),
  }));
  const json = await robloxJson<{ data?: { requestId?: string; state?: string; imageUrl?: string }[] }>(
    "https://thumbnails.roblox.com/v1/games/multiget/thumbnails?size=150x150&format=Png&isCircular=false",
    { method: "POST", body: JSON.stringify(body) },
  );
  const urls: { token: string; url: string }[] = [];
  for (const row of json.data || []) {
    if (row.state !== "Completed" || !row.imageUrl) {
      continue;
    }
    const idx = Number(row.requestId);
    const token = tokens[idx];
    if (token) {
      urls.push({ token, url: row.imageUrl });
    }
  }
  await Promise.all(
    urls.map(async ({ token, url }) => {
      const hash = await imageSha256(url);
      if (hash) {
        out.set(token, hash);
      }
    }),
  );
  return out;
}

async function searchPlace(targetHash: string, placeId: number, maxPages = 4): Promise<Omit<PlayerSearchMatch, "userId" | "username" | "displayName"> | null> {
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const { servers, next } = await fetchPublicPage(placeId, cursor);
    for (const server of servers) {
      const jobId = server.id;
      const playing = Number(server.playing) || 0;
      const maxPlayers = Number(server.maxPlayers) || 20;
      if (!jobId || playing <= 0 || playing >= maxPlayers) {
        continue;
      }
      const tokens = Array.isArray(server.playerTokens) ? server.playerTokens.filter(Boolean) : [];
      if (tokens.length === 0) {
        continue;
      }
      for (let i = 0; i < tokens.length; i += 50) {
        const batch = tokens.slice(i, i + 50);
        const hashes = await tokenThumbHashes(batch);
        for (const [, hash] of hashes) {
          if (hash === targetHash) {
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
      }
    }
    if (!next) {
      break;
    }
    cursor = next;
    await new Promise((r) => setTimeout(r, 60));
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
  const avatarUrl = await avatarHeadshotUrl(user.userId);
  if (!avatarUrl) {
    return null;
  }
  const targetHash = await imageSha256(avatarUrl);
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
