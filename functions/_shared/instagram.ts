import type { PlannerEnv } from "./planner";

// Lectura de los últimos posts publicados en @kanso.ar. Solo lectura: la
// función únicamente lista posts, aunque el token tenga otros permisos. Acepta
// dos tipos de token:
// - De usuario de Instagram (empieza con “IG”): vence a los 60 días y se renueva solo.
// - De usuario del sistema de Meta (inicio de sesión unificado): no vence.
// La respuesta se guarda en D1 para no consultar Instagram en cada visita.
// La usan el feed del planificador y la sincronización de la grilla.

const INSTAGRAM_GRAPH = "https://graph.instagram.com";
const FACEBOOK_GRAPH = "https://graph.facebook.com";
// ID de la cuenta de Instagram de @kanso.ar en Meta: se carga en INSTAGRAM_ACCOUNT_ID
// (no es secreto). Sin él se prueban las rutas que no lo necesitan.
const DEFAULT_ACCOUNT_ID = "";
const FEED_TTL_MS = 3 * 60 * 60 * 1000;
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
// Posts que se leen: alcanza para varias filas del perfil y para comparar
// piezas nuevas con lo ya publicado. Instagram entrega de a 25 por página.
const MAX_POSTS = 36;
const PAGE_SIZE = 25;
const MAX_PAGES = 3;

type InstagramMedia = {
  id: string;
  caption?: string;
  media_type: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM";
  media_url?: string;
  thumbnail_url?: string;
  permalink: string;
  timestamp: string;
};

export type PublishedPost = {
  id: string;
  type: "image" | "video" | "carousel";
  imageUrl: string;
  permalink: string;
  timestamp: string;
  caption: string;
};

type StoredToken = { token: string; refreshedAt: number; seed: string };
type StoredFeed = { fetchedAt: number; posts: PublishedPost[] };

async function settings(env: PlannerEnv) {
  await env.PLANNER_DB.prepare(
    "CREATE TABLE IF NOT EXISTS planner_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))",
  ).run();
  return {
    async get<T>(key: string): Promise<T | null> {
      const row = await env.PLANNER_DB.prepare("SELECT value FROM planner_settings WHERE key = ?").bind(key).first<{ value: string }>();
      return row ? JSON.parse(row.value) as T : null;
    },
    async set(key: string, value: unknown) {
      await env.PLANNER_DB.prepare(
        "INSERT INTO planner_settings (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).bind(key, JSON.stringify(value)).run();
    },
  };
}

// El secreto de Cloudflare es el token inicial; si se vuelve a autorizar la
// cuenta y se pega uno nuevo, reemplaza al renovado que estaba guardado.
async function currentToken(env: PlannerEnv, store: Awaited<ReturnType<typeof settings>>) {
  const initial = env.INSTAGRAM_ACCESS_TOKEN?.trim();
  if (!initial) return null;
  const seed = initial.slice(-12);
  let stored = await store.get<StoredToken>("instagram_token");
  if (!stored || stored.seed !== seed) {
    stored = { token: initial, refreshedAt: Date.now(), seed };
    await store.set("instagram_token", stored);
  }
  if (stored.token.startsWith("IG") && Date.now() - stored.refreshedAt > REFRESH_AFTER_MS) {
    const response = await fetch(`${INSTAGRAM_GRAPH}/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(stored.token)}`).catch(() => null);
    const refreshed = response?.ok ? await response.json() as { access_token?: string } : null;
    if (refreshed?.access_token) {
      stored = { token: refreshed.access_token, refreshedAt: Date.now(), seed };
      await store.set("instagram_token", stored);
    }
  }
  return stored.token;
}

function toPost(media: InstagramMedia): PublishedPost | null {
  const imageUrl = media.media_type === "VIDEO" ? media.thumbnail_url : media.media_url;
  if (!imageUrl) return null;
  return {
    id: media.id,
    type: media.media_type === "VIDEO" ? "video" : media.media_type === "CAROUSEL_ALBUM" ? "carousel" : "image",
    imageUrl,
    permalink: media.permalink,
    timestamp: media.timestamp,
    caption: (media.caption ?? "").slice(0, 140),
  };
}

export type InstagramFeed = { connected: boolean; posts: PublishedPost[]; attempts?: { route: string; status: number; message: string }[]; error?: string };

/** Posts publicados. Usa lo guardado en D1 si tiene menos de maxAgeMs. */
export async function loadInstagramPosts(env: PlannerEnv, maxAgeMs = FEED_TTL_MS): Promise<InstagramFeed> {
  if (!env.INSTAGRAM_ACCESS_TOKEN?.trim()) return { connected: false, posts: [] };

  const store = await settings(env);
  const cached = await store.get<StoredFeed>("instagram_feed");
  if (cached && Date.now() - cached.fetchedAt < maxAgeMs) return { connected: true, posts: cached.posts };

  const token = (await currentToken(env, store)) ?? "";
  const fields = "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp";
  const query = `fields=${fields}&limit=${PAGE_SIZE}&access_token=${encodeURIComponent(token)}`;
  const accountId = env.INSTAGRAM_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;

  // Según cómo se generó, el token sirve en la API de Instagram o en la de
  // Facebook. Se prueban los caminos posibles y se recuerda el que funcionó.
  const routes: Record<string, () => Promise<string | null>> = {
    instagram: async () => `${INSTAGRAM_GRAPH}/me/media?${query}`,
    facebook: async () => accountId ? `${FACEBOOK_GRAPH}/${accountId}/media?${query}` : null,
    pages: async () => {
      const pages = await fetch(`${FACEBOOK_GRAPH}/me/accounts?fields=instagram_business_account&access_token=${encodeURIComponent(token)}`).catch(() => null);
      const body = pages?.ok ? await pages.json() as { data?: { instagram_business_account?: { id: string } }[] } : null;
      const id = body?.data?.find((page) => page.instagram_business_account)?.instagram_business_account?.id;
      return id ? `${FACEBOOK_GRAPH}/${id}/media?${query}` : null;
    },
  };
  const remembered = await store.get<string>("instagram_route");
  const order = [remembered, "instagram", "facebook", "pages"].filter((name, index, list): name is string => Boolean(name && routes[name]) && list.indexOf(name) === index);
  const attempts: { route: string; status: number; message: string }[] = [];
  let response: Response | null = null;
  for (const name of order) {
    const url = await routes[name]();
    if (!url) { attempts.push({ route: name, status: 0, message: "sin cuenta de Instagram vinculada" }); continue; }
    const candidate = await fetch(url).catch(() => null);
    if (candidate?.ok) {
      response = candidate;
      if (name !== remembered) await store.set("instagram_route", name);
      break;
    }
    // Motivo que da Meta (nunca incluye el token).
    const reason = await candidate?.json().then((body: { error?: { message?: string } }) => body.error?.message ?? "").catch(() => "") ?? "";
    attempts.push({ route: name, status: candidate?.status ?? 0, message: reason });
  }
  if (!response) {
    // Diagnóstico sin datos sensibles: a quién pertenece el token y qué permisos tiene.
    const whoami = await fetch(`${FACEBOOK_GRAPH}/me?fields=id,name&access_token=${encodeURIComponent(token)}`).then((r) => r.json()).catch(() => null) as { id?: string; name?: string } | null;
    const granted = await fetch(`${FACEBOOK_GRAPH}/me/permissions?access_token=${encodeURIComponent(token)}`).then((r) => r.json()).catch(() => null) as { data?: { permission: string; status: string }[] } | null;
    attempts.push({ route: "diagnostico", status: 0, message: `usuario ${whoami?.name ?? "?"} (${whoami?.id ?? "?"}); permisos: ${(granted?.data ?? []).filter((item) => item.status === "granted").map((item) => item.permission).join(", ") || "ninguno"}` });
    // Si Instagram no responde, se muestra lo último guardado y se avisa.
    const rejected = attempts.some((attempt) => attempt.status === 400 || attempt.status === 401 || attempt.status === 403);
    return {
      connected: true,
      posts: cached?.posts ?? [],
      attempts,
      error: rejected
        ? "Instagram rechazó el token: hay que volver a autorizar la cuenta."
        : "Instagram no respondió; se muestran los últimos posts guardados.",
    };
  }
  // Se siguen las páginas siguientes hasta juntar MAX_POSTS. Si una página
  // falla, se usa lo que ya se leyó.
  type Page = { data?: InstagramMedia[]; paging?: { next?: string } };
  let page = await response.json() as Page;
  const media: InstagramMedia[] = [...(page.data ?? [])];
  for (let pages = 1; pages < MAX_PAGES && media.length < MAX_POSTS && page.paging?.next; pages++) {
    const next = await fetch(page.paging.next).catch(() => null);
    if (!next?.ok) break;
    page = await next.json() as Page;
    media.push(...(page.data ?? []));
  }
  const posts = media.slice(0, MAX_POSTS).map(toPost).filter((post): post is PublishedPost => Boolean(post));
  await store.set("instagram_feed", { fetchedAt: Date.now(), posts } satisfies StoredFeed);
  return { connected: true, posts };
}

// Colaboraciones: posts que publicó otra cuenta e invitó a @kanso.ar. Se ven en
// el perfil, pero /media no los devuelve. Se cargan a mano en la grilla con su
// “URL publicada” (instagram.com/<cuenta>/p/<código>/) y la imagen se busca en la
// cuenta que los publicó con Business Discovery de la API de Meta, que lee los
// posts públicos de otra cuenta profesional. Necesita un token de Facebook
// (usuario del sistema) y el ID de la cuenta de Instagram de KANSO.

const OWN_USERNAME = "kanso.ar";
const DISCOVERY_PAGES = 4;
const DISCOVERY_FIELDS = "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp";

/** Código del post (lo que va después de /p/ o /reel/), igual con o sin la cuenta en el link. */
export function shortcode(url: string | null | undefined) {
  return (url ?? "").match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/)?.[1] ?? "";
}

/** Cuenta que publicó el post según su link, si el link la incluye. */
export function linkOwner(url: string | null | undefined) {
  const owner = (url ?? "").match(/instagram\.com\/([A-Za-z0-9._]+)\/(?:p|reel|reels|tv)\//)?.[1]?.toLowerCase() ?? "";
  return owner === OWN_USERNAME ? "" : owner;
}

type StoredCollabs = { fetchedAt: number; key: string; posts: PublishedPost[] };
export type CollabFeed = { posts: PublishedPost[]; errors: string[] };

async function businessAccountId(env: PlannerEnv, store: Awaited<ReturnType<typeof settings>>, token: string) {
  const configured = env.INSTAGRAM_ACCOUNT_ID?.trim() || DEFAULT_ACCOUNT_ID;
  if (configured) return configured;
  const saved = await store.get<string>("instagram_business_id");
  if (saved) return saved;
  const pages = await fetch(`${FACEBOOK_GRAPH}/me/accounts?fields=instagram_business_account&access_token=${encodeURIComponent(token)}`).catch(() => null);
  const body = pages?.ok ? await pages.json() as { data?: { instagram_business_account?: { id: string } }[] } : null;
  const id = body?.data?.find((page) => page.instagram_business_account)?.instagram_business_account?.id ?? "";
  if (id) await store.set("instagram_business_id", id);
  return id;
}

type DiscoveryPage = { business_discovery?: { media?: { data?: InstagramMedia[]; paging?: { cursors?: { after?: string } } } }; error?: { message?: string } };

/** Portadas de las colaboraciones cargadas en la grilla. Usa lo guardado en D1 si tiene menos de maxAgeMs. */
export async function loadCollabPosts(env: PlannerEnv, links: string[], maxAgeMs = FEED_TTL_MS): Promise<CollabFeed> {
  const wanted = new Map<string, Set<string>>();
  for (const link of links) {
    const owner = linkOwner(link);
    const code = shortcode(link);
    if (!owner || !code) continue;
    if (!wanted.has(owner)) wanted.set(owner, new Set());
    wanted.get(owner)?.add(code);
  }
  if (!wanted.size || !env.INSTAGRAM_ACCESS_TOKEN?.trim()) return { posts: [], errors: [] };

  const key = [...wanted].map(([owner, codes]) => `${owner}:${[...codes].sort().join(",")}`).sort().join("|");
  const store = await settings(env);
  const cached = await store.get<StoredCollabs>("instagram_collabs");
  if (cached && cached.key === key && Date.now() - cached.fetchedAt < maxAgeMs) return { posts: cached.posts, errors: [] };

  const token = (await currentToken(env, store)) ?? "";
  const accountId = await businessAccountId(env, store, token);
  if (!accountId) return { posts: cached?.posts ?? [], errors: ["Falta el ID de la cuenta de Instagram de KANSO (INSTAGRAM_ACCOUNT_ID) para leer las colaboraciones."] };

  const posts: PublishedPost[] = [];
  const errors: string[] = [];
  // Si Meta no acepta la portada de los videos (thumbnail_url) en esta consulta, se pide sin ella.
  let fields = DISCOVERY_FIELDS;
  for (const [owner, codes] of wanted) {
    const pending = new Set(codes);
    let after = "";
    for (let page = 0; page < DISCOVERY_PAGES && pending.size; page++) {
      const request = async () => {
        const media = `media.limit(50)${after ? `.after(${after})` : ""}{${fields}}`;
        const url = `${FACEBOOK_GRAPH}/${accountId}?fields=${encodeURIComponent(`business_discovery.username(${owner}){${media}}`)}&access_token=${encodeURIComponent(token)}`;
        const response = await fetch(url).catch(() => null);
        return { response, body: await response?.json().catch(() => null) as DiscoveryPage | null };
      };
      let { response, body } = await request();
      if (!response?.ok && fields.includes("thumbnail_url") && /thumbnail_url/.test(body?.error?.message ?? "")) {
        fields = fields.replace(",thumbnail_url", "");
        ({ response, body } = await request());
      }
      if (!response?.ok || !body?.business_discovery) {
        errors.push(`@${owner}: ${body?.error?.message ?? "Instagram no respondió"}`);
        break;
      }
      for (const item of body.business_discovery.media?.data ?? []) {
        const code = shortcode(item.permalink);
        if (!pending.has(code)) continue;
        const post = toPost(item);
        if (post) posts.push(post);
        pending.delete(code);
      }
      after = body.business_discovery.media?.paging?.cursors?.after ?? "";
      if (!after) break;
    }
  }
  // Si Meta falla, se siguen mostrando las portadas de la última lectura buena.
  if (errors.length && !posts.length) return { posts: cached?.posts ?? [], errors };
  await store.set("instagram_collabs", { fetchedAt: Date.now(), key, posts } satisfies StoredCollabs);
  return { posts, errors };
}
