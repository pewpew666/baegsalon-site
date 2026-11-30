/**
 * 배그살롱 클랜 홈페이지 · 디스코드 실시간 멤버 명단 API
 * ------------------------------------------------------------
 * Netlify Function (Node 18+ / ES module, 외부 npm 패키지 0개)
 *   GET /.netlify/functions/members
 *
 * 필요한 환경변수 (Netlify > Site configuration > Environment variables)
 *   DISCORD_BOT_TOKEN   디스코드 봇 토큰 (Developer Portal > Bot > Reset Token)
 *   DISCORD_GUILD_ID    서버(길드) ID
 *
 * 선택 환경변수 (쉼표로 구분, 없으면 아래 DEFAULT_ROLE_NAMES 사용)
 *   ADMIN_ROLE_NAMES    관리자로 볼 역할 이름들
 *   CLAN_ROLE_NAMES     클랜원으로 볼 역할 이름들
 *   SERVER_ROLE_NAMES   서버원으로 볼 역할 이름들
 *
 * 분류 규칙 (한 사람은 한 곳에만 들어감: 관리자 > 클랜원 > 서버원)
 *   admins : 서버 소유자 / Administrator 권한 / ADMIN_ROLE_NAMES 역할
 *   clan   : CLAN_ROLE_NAMES 역할
 *   server : SERVER_ROLE_NAMES 역할 또는 위 어디에도 안 걸린 나머지 구성원
 *   봇 계정(user.bot)은 전부 제외
 */

const DISCORD_API = "https://discord.com/api/v10";
const ADMINISTRATOR_BIT = 8n;
const PAGE_LIMIT = 1000;
const MAX_PAGES = 10;
const CACHE_HEADER = "public, max-age=60, s-maxage=60";

export const DEFAULT_ROLE_NAMES = {
  ADMIN_ROLE_NAMES: "클랜장,운영진,관리자,매니저,Admin,Administrator,Manager,Staff,Owner",
  CLAN_ROLE_NAMES: "클랜원,클랜 멤버,클랜멤버,멤버,Clan,Clan Member,Member",
  SERVER_ROLE_NAMES: "서버원,서버 멤버,서버멤버,Server,Server Member,Guest,게스트",
  HIDDEN_ROLE_NAMES: "Salon",
};

export class DiscordError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "DiscordError";
    this.status = status;
    this.body = body;
  }
}

/* ── 환경변수 읽기 (Netlify / Node / 테스트 공용) ───────────────── */
export function readEnv() {
  const env = {};
  if (typeof process !== "undefined" && process && process.env) {
    Object.assign(env, process.env);
  }
  if (typeof Netlify !== "undefined" && Netlify && Netlify.env) {
    if (typeof Netlify.env.toObject === "function") {
      Object.assign(env, Netlify.env.toObject());
    } else if (typeof Netlify.env.get === "function") {
      for (const key of Object.keys(DEFAULT_ROLE_NAMES).concat([
        "DISCORD_BOT_TOKEN",
        "DISCORD_GUILD_ID",
      ])) {
        const value = Netlify.env.get(key);
        if (value !== undefined) env[key] = value;
      }
    }
  }
  return env;
}

/* ── 역할 이름 목록 파싱 ───────────────────────────────────────── */
export function parseNameList(raw, fallback) {
  const source = typeof raw === "string" && raw.trim() ? raw : fallback;
  const set = new Set();
  String(source || "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
    .forEach((name) => set.add(name));
  return set;
}

/* ── 표시 이름 / 아바타 ────────────────────────────────────────── */
export function displayName(member) {
  const user = (member && member.user) || {};
  const nick = typeof member?.nick === "string" ? member.nick.trim() : "";
  const globalName = typeof user.global_name === "string" ? user.global_name.trim() : "";
  const username = typeof user.username === "string" ? user.username.trim() : "";
  return nick || globalName || username || "이름없음";
}

export function avatarUrl(user) {
  if (!user || !user.id) return "";
  if (user.avatar) {
    const ext = String(user.avatar).startsWith("a_") ? "gif" : "png";
    return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=128`;
  }
  let index = 0;
  try {
    index = Number((BigInt(user.id) >> 22n) % 6n);
  } catch {
    index = 0;
  }
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

/* ── 역할 색상 ────────────────────────────────────────────────── */
export function roleColorHex(color) {
  const value = Number(color);
  if (!Number.isFinite(value) || value <= 0) return null;
  return `#${(value & 0xffffff).toString(16).padStart(6, "0")}`;
}

export function hasAdminPermission(permissions) {
  if (permissions === undefined || permissions === null || permissions === "") return false;
  try {
    return (BigInt(permissions) & ADMINISTRATOR_BIT) === ADMINISTRATOR_BIT;
  } catch {
    return false;
  }
}

export function memberHasAdminBit(member) {
  return hasAdminPermission(member && member.permissions);
}

/* ── 멤버 분류 (순수 함수, 테스트 대상) ────────────────────────── */
export function categorizeMembers({ guild, roles, members, roleNames }) {
  const guildId = (guild && guild.id) || "";
  const ownerId = (guild && guild.owner_id) || "";
  const rolesById = new Map();
  (roles || []).forEach((role) => {
    if (role && role.id) rolesById.set(role.id, role);
  });

  const adminNames = parseNameList(roleNames?.ADMIN_ROLE_NAMES, DEFAULT_ROLE_NAMES.ADMIN_ROLE_NAMES);
  const clanNames = parseNameList(roleNames?.CLAN_ROLE_NAMES, DEFAULT_ROLE_NAMES.CLAN_ROLE_NAMES);
  const serverNames = parseNameList(roleNames?.SERVER_ROLE_NAMES, DEFAULT_ROLE_NAMES.SERVER_ROLE_NAMES);
  const hiddenNames = parseNameList(roleNames?.HIDDEN_ROLE_NAMES, DEFAULT_ROLE_NAMES.HIDDEN_ROLE_NAMES);

  const admins = [];
  const clan = [];
  const server = [];

  (members || []).forEach((member) => {
    const user = member && member.user;
    if (!member || !user || user.bot) return;

    const memberRoles = (member.roles || [])
      .map((roleId) => rolesById.get(roleId))
      .filter((role) => role && role.id !== guildId && role.name !== "@everyone");

    const sorted = memberRoles.slice().sort((a, b) => (b.position || 0) - (a.position || 0));
    const topRole = sorted[0] || null;
    const roleNameList = memberRoles.map((role) => String(role.name || "").toLowerCase());

    const isOwner = Boolean(ownerId) && user.id === ownerId;
    const isAdminRole = roleNameList.some((name) => adminNames.has(name));
    const isClanRole = roleNameList.some((name) => clanNames.has(name));
    const isServerRole = roleNameList.some((name) => serverNames.has(name));
    const isHiddenRole = roleNameList.some((name) => hiddenNames.has(name));
    const hasAdminBit =
      memberRoles.some((role) => hasAdminPermission(role.permissions)) ||
      memberHasAdminBit(member);
    const isAdmin = isOwner || isAdminRole || hasAdminBit;
    if (!isAdmin && isHiddenRole) return;

    const entry = {
      id: user.id,
      name: displayName(member),
      username: typeof user.username === "string" ? user.username : "",
      avatar: avatarUrl(user),
      roleName: topRole ? String(topRole.name || "").trim() : "",
      roleColor: topRole ? roleColorHex(topRole.color) : null,
      rolePosition: topRole ? Number(topRole.position) || 0 : 0,
      isOwner,
      isAdmin,
      isClan: !isAdmin && isClanRole,
      isServerOnly: !isAdmin && !isClanRole && isServerRole,
    };

    if (isAdmin) {
      if (!entry.roleName) entry.roleName = "클랜장";
      admins.push(entry);
    } else if (isClanRole) {
      if (!entry.roleName) entry.roleName = "클랜원";
      clan.push(entry);
    } else {
      if (!entry.roleName) entry.roleName = "서버원";
      server.push(entry);
    }
  });

  const byName = (a, b) => a.name.localeCompare(b.name, "ko");
  admins.sort((a, b) => {
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    if (b.rolePosition !== a.rolePosition) return b.rolePosition - a.rolePosition;
    return byName(a, b);
  });
  clan.sort(byName);
  server.sort(byName);

  return {
    admins,
    clan,
    server,
    counts: {
      all: admins.length + clan.length + server.length,
      admins: admins.length,
      clan: clan.length,
      server: server.length,
    },
  };
}

/* ── 디스코드 REST 호출 ────────────────────────────────────────── */
export async function discordGet(path, token, fetchImpl) {
  const doFetch = fetchImpl || (typeof fetch === "function" ? fetch : null);
  if (!doFetch) throw new DiscordError("fetch is not available", 0, null);

  const res = await doFetch(`${DISCORD_API}${path}`, {
    headers: {
      Authorization: `Bot ${token}`,
      "User-Agent": "BaegsalonHomepage/1.0 (Netlify Function)",
    },
  });

  if (!res || !res.ok) {
    let body = null;
    try {
      body = res && typeof res.json === "function" ? await res.json() : null;
    } catch {
      body = null;
    }
    const status = (res && res.status) || 0;
    const detail =
      (body && (body.message || body.error)) ||
      (status === 401 ? "봇 토큰이 올바르지 않습니다." : `Discord API 응답 오류 (${status})`);
    throw new DiscordError(detail, status, body);
  }
  return res.json();
}

/* ── 멤버 페이지네이션 (after 커서, 최대 1,000명/페이지) ───────── */
export async function fetchAllMembers(guildId, token, fetchImpl, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || PAGE_LIMIT, 1), 1000);
  const maxPages = Math.max(Number(options.maxPages) || MAX_PAGES, 1);
  const all = [];
  let after = "0";
  let truncated = false;

  for (let page = 0; page < maxPages; page += 1) {
    const batch = await discordGet(
      `/guilds/${guildId}/members?limit=${limit}&after=${after}`,
      token,
      fetchImpl
    );
    if (!Array.isArray(batch)) {
      throw new DiscordError("멤버 목록 응답 형식이 올바르지 않습니다.", 0, batch);
    }
    batch.forEach((member) => {
      if (member && member.user && member.user.id) all.push(member);
    });
    if (batch.length < limit) return { members: all, truncated };
    const last = batch[batch.length - 1];
    if (!last || !last.user || !last.user.id || last.user.id === after) {
      truncated = true;
      return { members: all, truncated };
    }
    after = last.user.id;
    if (page === maxPages - 1) truncated = true;
  }
  return { members: all, truncated };
}

/* ── 응답 본문 조립 ───────────────────────────────────────────── */
export function buildPayload({ guild, roles, members, roleNames, truncated = false }) {
  const grouped = categorizeMembers({ guild, roles, members, roleNames });
  return {
    ok: true,
    refreshedAt: new Date().toISOString(),
    guild: {
      id: (guild && guild.id) || "",
      name: (guild && guild.name) || "",
      icon: guild && guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=128` : "",
    },
    counts: grouped.counts,
    admins: grouped.admins,
    clan: grouped.clan,
    server: grouped.server,
    truncated: Boolean(truncated),
    note: "봇 계정은 제외됩니다. 1분마다 자동 갱신됩니다.",
  };
}

/* ── 응답 헬퍼 ────────────────────────────────────────────────── */
function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };
const CACHED = {
  "Cache-Control": CACHE_HEADER,
  "Netlify-CDN-Cache-Control": "public, max-age=60, stale-while-revalidate=300",
};

/* ── 핸들러 공장 (테스트에서 env/fetch 주입) ───────────────────── */
export function createHandler({ fetchImpl, env } = {}) {
  return async function handler(request) {
    const method = (request && request.method) || "GET";
    if (method !== "GET" && method !== "HEAD") {
      return jsonResponse(
        { ok: false, reason: "method_not_allowed" },
        405,
        { ...NO_STORE, Allow: "GET, HEAD" }
      );
    }

    const currentEnv = env || readEnv();
    const token = String(currentEnv.DISCORD_BOT_TOKEN || "").trim();
    const guildId = String(currentEnv.DISCORD_GUILD_ID || "").trim();

    if (!token || !guildId) {
      return jsonResponse(
        {
          ok: false,
          reason: "not_configured",
          message:
            "DISCORD_BOT_TOKEN 또는 DISCORD_GUILD_ID 환경변수가 설정되지 않았습니다. Netlify 사이트 설정에서 추가해 주세요.",
          missing: [
            !token ? "DISCORD_BOT_TOKEN" : null,
            !guildId ? "DISCORD_GUILD_ID" : null,
          ].filter(Boolean),
        },
        200,
        NO_STORE
      );
    }

    const doFetch = fetchImpl || (typeof fetch === "function" ? fetch : null);

    try {
      const [guild, roles] = await Promise.all([
        discordGet(`/guilds/${encodeURIComponent(guildId)}`, token, doFetch),
        discordGet(`/guilds/${encodeURIComponent(guildId)}/roles`, token, doFetch),
      ]);
      const { members, truncated } = await fetchAllMembers(guildId, token, doFetch, {
        limit: PAGE_LIMIT,
        maxPages: MAX_PAGES,
      });

      const payload = buildPayload({
        guild,
        roles,
        members,
        roleNames: currentEnv,
        truncated,
      });
      return jsonResponse(payload, 200, CACHED);
    } catch (error) {
      const status = error instanceof DiscordError ? error.status : 0;
      const reason =
        status === 401 || status === 403
          ? "discord_auth_failed"
          : status === 404
            ? "guild_not_found"
            : status === 429
              ? "discord_rate_limited"
              : "discord_request_failed";

      return jsonResponse(
        {
          ok: false,
          reason,
          status,
          message: error && error.message ? error.message : "디스코드 명단을 불러오지 못했습니다.",
          hint:
            status === 401
              ? "봇 토큰을 다시 복사해 넣어 주세요."
              : status === 403
                ? "Developer Portal > Bot에서 SERVER MEMBERS INTENT가 켜져 있는지, 봇이 서버에 초대되었는지 확인해 주세요."
                : status === 404
                  ? "DISCORD_GUILD_ID가 맞는지 확인해 주세요."
                  : status === 429
                    ? "디스코드 요청 한도에 걸렸습니다. 1분 뒤 자동으로 다시 시도합니다."
                    : "잠시 뒤 새로고침을 눌러 주세요.",
        },
        200,
        NO_STORE
      );
    }
  };
}

export default createHandler();
