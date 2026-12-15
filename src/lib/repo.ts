/**
 * Repository: tutto l'accesso al DB passa da qui.
 * Ogni entità (post, media, account, impostazioni) è collegata a un utente:
 * le funzioni pubbliche ricevono `userId` e filtrano di conseguenza.
 * Le funzioni con suffisso `System` ignorano l'utente e sono a uso interno
 * (scheduler / publisher), che risalgono all'utente dal post stesso.
 */
import { getDb } from "./db";
import type {
  Account,
  Live,
  LiveStatus,
  MediaItem,
  MediaUsage,
  Platform,
  Post,
  PostStatus,
  PostTarget,
  TargetOptions,
  Template,
  TemplateKind,
} from "@/types";

// ---------- mapping righe DB -> tipi ----------

/** Le opzioni stanno in una colonna TEXT: un JSON corrotto non deve far cadere il post. */
function parseOptions(raw: string | null): TargetOptions | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TargetOptions;
  } catch {
    return null;
  }
}

function rowToTarget(r: Record<string, unknown>): PostTarget {
  return {
    id: r.id as number,
    postId: r.post_id as number,
    platform: r.platform as Platform,
    accountId: (r.account_id as number | null) ?? null,
    accountName: (r.account_label as string | null) ?? null,
    adaptedTitle: r.adapted_title as string | null,
    adaptedBody: r.adapted_body as string | null,
    postType: (r.post_type as string | null) ?? null,
    options: parseOptions(r.options as string | null),
    status: r.status as PostTarget["status"],
    externalId: r.external_id as string | null,
    externalUrl: r.external_url as string | null,
    error: r.error as string | null,
    publishedAt: r.published_at as string | null,
    attempts: r.attempts as number,
    nextRetryAt: r.next_retry_at as string | null,
  };
}

function rowToMedia(r: Record<string, unknown>): MediaItem {
  return {
    id: r.id as number,
    userId: r.user_id as number,
    filename: r.filename as string,
    originalName: r.original_name as string,
    mime: r.mime as string,
    size: r.size as number,
    folder: r.folder as string,
    tags: r.tags as string,
    reclaimAt: (r.reclaim_at as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}

/** Target con il nome dell'account, che l'interfaccia mostra accanto alla piattaforma. */
const TARGET_SELECT = `SELECT t.*, a.account_name AS account_label
  FROM post_targets t LEFT JOIN accounts a ON a.id = t.account_id`;

function rowToPost(r: Record<string, unknown>): Post {
  const db = getDb();
  const targets = (
    db.prepare(`${TARGET_SELECT} WHERE t.post_id = ? ORDER BY t.platform, t.id`).all(r.id) as
      Record<string, unknown>[]
  ).map(rowToTarget);
  const media = (
    db
      .prepare(
        `SELECT m.* FROM media m JOIN post_media pm ON pm.media_id = m.id
         WHERE pm.post_id = ? ORDER BY pm.sort`
      )
      .all(r.id) as Record<string, unknown>[]
  ).map(rowToMedia);
  return {
    id: r.id as number,
    userId: r.user_id as number,
    title: r.title as string,
    body: r.body as string,
    hashtags: r.hashtags as string,
    status: r.status as PostStatus,
    scheduledAt: r.scheduled_at as string | null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    targets,
    media,
  };
}

/**
 * Costruisce i Post di una lista di righe con 2 sole query (target e media di
 * tutti i post in blocco) invece di 2 query per post: la dashboard e il
 * calendario con centinaia di post facevano altrimenti centinaia di query.
 */
function hydratePosts(rows: Record<string, unknown>[]): Post[] {
  if (rows.length === 0) return [];
  const db = getDb();
  const ids = rows.map((r) => r.id as number);
  const inClause = `(${ids.map(() => "?").join(",")})`;

  const targets = new Map<number, PostTarget[]>();
  for (const r of db
    .prepare(`${TARGET_SELECT} WHERE t.post_id IN ${inClause} ORDER BY t.platform, t.id`)
    .all(...ids) as Record<string, unknown>[]) {
    const list = targets.get(r.post_id as number) ?? [];
    list.push(rowToTarget(r));
    targets.set(r.post_id as number, list);
  }

  const media = new Map<number, MediaItem[]>();
  for (const r of db
    .prepare(
      `SELECT pm.post_id AS _post_id, m.* FROM media m
       JOIN post_media pm ON pm.media_id = m.id
       WHERE pm.post_id IN ${inClause} ORDER BY pm.sort`
    )
    .all(...ids) as Record<string, unknown>[]) {
    const list = media.get(r._post_id as number) ?? [];
    list.push(rowToMedia(r));
    media.set(r._post_id as number, list);
  }

  return rows.map((r) => ({
    id: r.id as number,
    userId: r.user_id as number,
    title: r.title as string,
    body: r.body as string,
    hashtags: r.hashtags as string,
    status: r.status as PostStatus,
    scheduledAt: r.scheduled_at as string | null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    targets: targets.get(r.id as number) ?? [],
    media: media.get(r.id as number) ?? [],
  }));
}

// ---------- POSTS ----------

export interface PostInput {
  title: string;
  body: string;
  hashtags: string;
  scheduledAt: string | null;
  status: PostStatus;
  platforms: Platform[];
  /**
   * Account scelti (accounts.id), per pubblicare su più Pagine o profili della
   * stessa piattaforma. Una piattaforma in `platforms` senza account scelti
   * usa il suo primo account.
   */
  accountIds?: number[];
  mediaIds: number[];
  /** Tipo di pubblicazione per piattaforma, es. { instagram: "reel" }. */
  postTypes?: Partial<Record<Platform, string>>;
  targetOptions?: Partial<Record<Platform, TargetOptions>>;
}

export function listPosts(
  userId: number,
  filter?: { status?: PostStatus | PostStatus[]; platform?: Platform; q?: string }
): Post[] {
  const db = getDb();
  let sql = "SELECT * FROM posts WHERE user_id = ?";
  const params: unknown[] = [userId];
  if (filter?.status) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    sql += ` AND status IN (${statuses.map(() => "?").join(",")})`;
    params.push(...statuses);
  }
  if (filter?.q) {
    // ricerca full-text semplice su titolo, testo e hashtag
    sql += " AND (title LIKE ? OR body LIKE ? OR hashtags LIKE ?)";
    const like = `%${filter.q}%`;
    params.push(like, like, like);
  }
  sql += " ORDER BY COALESCE(scheduled_at, created_at) DESC";
  let posts = hydratePosts(db.prepare(sql).all(...params) as Record<string, unknown>[]);
  if (filter?.platform) {
    posts = posts.filter((p) => p.targets.some((t) => t.platform === filter.platform));
  }
  return posts;
}

function loadPost(id: number, userId?: number): Post | null {
  const row =
    userId == null
      ? (getDb().prepare("SELECT * FROM posts WHERE id = ?").get(id) as
          | Record<string, unknown>
          | undefined)
      : (getDb().prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").get(id, userId) as
          | Record<string, unknown>
          | undefined);
  return row ? rowToPost(row) : null;
}

/** Post di un utente specifico (usato dalle API). */
export function getPost(id: number, userId: number): Post | null {
  return loadPost(id, userId);
}

/** Post per id senza filtro utente (usato da scheduler/publisher). */
export function getPostSystem(id: number): Post | null {
  return loadPost(id);
}

/** Verifica che l'utente possieda i media indicati (evita di allegare media altrui). */
function ownedMediaIds(userId: number, mediaIds: number[]): number[] {
  if (mediaIds.length === 0) return [];
  const db = getDb();
  const placeholders = mediaIds.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT id FROM media WHERE user_id = ? AND id IN (${placeholders})`)
    .all(userId, ...mediaIds) as { id: number }[];
  const owned = new Set(rows.map((r) => r.id));
  return mediaIds.filter((id) => owned.has(id)); // mantiene l'ordine di selezione
}

export function createPost(userId: number, input: PostInput): Post {
  const db = getDb();
  const tx = db.transaction(() => {
    const info = db
      .prepare(
        "INSERT INTO posts (user_id, title, body, hashtags, status, scheduled_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(userId, input.title, input.body, input.hashtags, input.status, input.scheduledAt);
    const postId = info.lastInsertRowid as number;
    syncTargets(postId, resolveTargets(userId, input), input.postTypes, input.targetOptions);
    syncMedia(postId, ownedMediaIds(userId, input.mediaIds));
    return postId;
  });
  return getPost(tx(), userId)!;
}

export function updatePost(id: number, userId: number, input: PostInput): Post | null {
  const db = getDb();
  if (!getPost(id, userId)) return null;
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE posts SET title = ?, body = ?, hashtags = ?, status = ?, scheduled_at = ?,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND user_id = ?`
    ).run(input.title, input.body, input.hashtags, input.status, input.scheduledAt, id, userId);
    syncTargets(id, resolveTargets(userId, input), input.postTypes, input.targetOptions);
    syncMedia(id, ownedMediaIds(userId, input.mediaIds));
  });
  tx();
  return getPost(id, userId);
}

type TargetKey = { platform: Platform; accountId: number | null };

/** Da piattaforme + account scelti alla lista dei target (uno per account). */
export function resolveTargets(
  userId: number,
  input: Pick<PostInput, "platforms" | "accountIds">
): TargetKey[] {
  const accounts = listAccounts(userId);
  const ids = new Set(input.accountIds ?? []);
  const out: TargetKey[] = accounts
    .filter((a) => ids.has(a.id!))
    .map((a) => ({ platform: a.platform, accountId: a.id! }));
  for (const platform of input.platforms) {
    if (out.some((t) => t.platform === platform)) continue;
    out.push({ platform, accountId: accounts.find((a) => a.platform === platform)?.id ?? null });
  }
  return out;
}

/** Allinea i target scelti senza perdere lo stato di quelli già pubblicati. */
function syncTargets(
  postId: number,
  wanted: TargetKey[],
  postTypes?: Partial<Record<Platform, string>>,
  options?: Partial<Record<Platform, TargetOptions>>
) {
  const db = getDb();
  const existing = db
    .prepare("SELECT id, platform, account_id FROM post_targets WHERE post_id = ?")
    .all(postId) as { id: number; platform: Platform; account_id: number | null }[];
  const keep = new Set<number>();
  for (const w of wanted) {
    // Stesso account, oppure un target nato senza account (prima dei
    // multi-account) della stessa piattaforma: lo si adotta invece di
    // ricrearlo, o si perderebbe lo stato di pubblicazione.
    const match =
      existing.find((e) => !keep.has(e.id) && e.platform === w.platform && e.account_id === w.accountId) ??
      existing.find((e) => !keep.has(e.id) && e.platform === w.platform && e.account_id == null);
    const p = w.platform;
    if (!match) {
      const info = db
        .prepare(
          "INSERT INTO post_targets (post_id, platform, account_id, post_type, options) VALUES (?, ?, ?, ?, ?)"
        )
        .run(postId, p, w.accountId, postTypes?.[p] ?? null, options?.[p] ? JSON.stringify(options[p]) : null);
      keep.add(info.lastInsertRowid as number);
      continue;
    }
    keep.add(match.id);
    if (match.account_id !== w.accountId) {
      db.prepare("UPDATE post_targets SET account_id = ? WHERE id = ?").run(w.accountId, match.id);
    }
    if (postTypes && p in postTypes) {
      db.prepare("UPDATE post_targets SET post_type = ? WHERE id = ?").run(postTypes[p] ?? null, match.id);
    }
    if (options && p in options) {
      db.prepare("UPDATE post_targets SET options = ? WHERE id = ?").run(
        options[p] ? JSON.stringify(options[p]) : null,
        match.id
      );
    }
  }
  for (const e of existing) {
    if (!keep.has(e.id)) db.prepare("DELETE FROM post_targets WHERE id = ?").run(e.id);
  }
}

function syncMedia(postId: number, mediaIds: number[]) {
  const db = getDb();
  db.prepare("DELETE FROM post_media WHERE post_id = ?").run(postId);
  mediaIds.forEach((mediaId, i) => {
    db.prepare("INSERT OR IGNORE INTO post_media (post_id, media_id, sort) VALUES (?, ?, ?)").run(
      postId,
      mediaId,
      i
    );
    // Il media torna in uso: annulla l'eventuale pulizia programmata da una
    // pubblicazione precedente, altrimenti sparirebbe da sotto a questo post.
    db.prepare("UPDATE media SET reclaim_at = NULL WHERE id = ?").run(mediaId);
  });
}

export function deletePost(id: number, userId: number): boolean {
  return getDb().prepare("DELETE FROM posts WHERE id = ? AND user_id = ?").run(id, userId).changes > 0;
}

export function duplicatePost(id: number, userId: number): Post | null {
  const src = getPost(id, userId);
  if (!src) return null;
  return createPost(userId, {
    title: src.title ? `${src.title} (copia)` : "",
    body: src.body,
    hashtags: src.hashtags,
    scheduledAt: null,
    status: "draft",
    platforms: src.targets.map((t) => t.platform),
    accountIds: src.targets.flatMap((t) => (t.accountId ? [t.accountId] : [])),
    mediaIds: src.media.map((m) => m.id),
  });
}

export function setPostStatus(id: number, status: PostStatus) {
  getDb()
    .prepare(
      "UPDATE posts SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"
    )
    .run(status, id);
}

/** Sposta un post nel calendario mantenendo l'orario se già presente. */
export function reschedulePost(id: number, userId: number, scheduledAt: string | null) {
  getDb()
    .prepare(
      `UPDATE posts SET scheduled_at = ?,
       status = CASE WHEN ? IS NULL THEN 'draft' WHEN status = 'draft' THEN 'scheduled' ELSE status END,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND user_id = ?`
    )
    .run(scheduledAt, scheduledAt, id, userId);
}

/** Salva l'adattamento AI per una piattaforma. */
export function saveAdaptedText(
  postId: number,
  platform: Platform,
  adaptedTitle: string | null,
  adaptedBody: string | null
) {
  getDb()
    .prepare(
      "UPDATE post_targets SET adapted_title = ?, adapted_body = ? WHERE post_id = ? AND platform = ?"
    )
    .run(adaptedTitle, adaptedBody, postId, platform);
}

export function updateTarget(
  targetId: number,
  patch: Partial<
    Pick<PostTarget, "status" | "externalId" | "externalUrl" | "error" | "publishedAt" | "nextRetryAt">
  > & {
    incrementAttempts?: boolean;
  }
) {
  const db = getDb();
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.status !== undefined) (sets.push("status = ?"), params.push(patch.status));
  if (patch.externalId !== undefined) (sets.push("external_id = ?"), params.push(patch.externalId));
  if (patch.externalUrl !== undefined)
    (sets.push("external_url = ?"), params.push(patch.externalUrl));
  if (patch.error !== undefined) (sets.push("error = ?"), params.push(patch.error));
  if (patch.publishedAt !== undefined)
    (sets.push("published_at = ?"), params.push(patch.publishedAt));
  if (patch.nextRetryAt !== undefined)
    (sets.push("next_retry_at = ?"), params.push(patch.nextRetryAt));
  if (patch.incrementAttempts) sets.push("attempts = attempts + 1");
  if (!sets.length) return;
  params.push(targetId);
  db.prepare(`UPDATE post_targets SET ${sets.join(", ")} WHERE id = ?`).run(...params);
}

/** Post programmati (di TUTTI gli utenti) la cui ora è arrivata — usato dallo scheduler. */
export function duePosts(now: Date): Post[] {
  const rows = getDb()
    .prepare("SELECT * FROM posts WHERE status = 'scheduled' AND scheduled_at <= ?")
    .all(now.toISOString()) as Record<string, unknown>[];
  return hydratePosts(rows);
}

/**
 * Target falliti pronti per un nuovo tentativo (next_retry_at scaduto), raggruppati
 * per post → mappa postId ⇒ elenco targetId. Usato dallo scheduler per il retry.
 */
export function dueRetryTargetsByPost(now: Date): Map<number, number[]> {
  const rows = getDb()
    .prepare(
      `SELECT id, post_id FROM post_targets
       WHERE status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= ?`
    )
    .all(now.toISOString()) as { id: number; post_id: number }[];
  const byPost = new Map<number, number[]>();
  for (const r of rows) {
    const list = byPost.get(r.post_id) ?? [];
    list.push(r.id);
    byPost.set(r.post_id, list);
  }
  return byPost;
}

/**
 * Recupero dopo un riavvio: i target rimasti in "publishing" (pubblicazione
 * interrotta a metà da un crash/riavvio) vengono rimessi in coda per un nuovo
 * tentativo immediato. Ritorna gli id dei post coinvolti (per ricalcolarne lo stato).
 */
export function recoverInterruptedTargets(now: Date): number[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT DISTINCT post_id FROM post_targets WHERE status = 'publishing'")
    .all() as { post_id: number }[];
  db.prepare(
    `UPDATE post_targets
     SET status = 'failed', next_retry_at = ?, error = 'Pubblicazione interrotta da un riavvio: riprovo'
     WHERE status = 'publishing'`
  ).run(now.toISOString());
  // i post bloccati in "publishing" tornano coerenti col nuovo stato dei target
  db.prepare("UPDATE posts SET status = 'partial' WHERE status = 'publishing'").run();
  return rows.map((r) => r.post_id);
}

// ---------- MEDIA ----------

export interface MediaFilter {
  q?: string;
  folder?: string;
  /** Solo foto o solo video: il selettore dell'editor filtra per tipo. */
  kind?: "image" | "video";
  /**
   * Recupera esattamente questi id, ignorando la posizione che avrebbero nella
   * libreria. Serve a chi conosce già i media che gli interessano (l'editor,
   * per i file allegati al post) e non può contare sul fatto che rientrino
   * nella prima pagina.
   */
  ids?: number[];
  /** Quanti elementi restituire. Assente = tutti (usato solo da script/export). */
  limit?: number;
  offset?: number;
}

/** Clausola WHERE condivisa fra il conteggio e la pagina di risultati. */
function mediaWhere(userId: number, filter?: MediaFilter): { sql: string; params: unknown[] } {
  let sql = " FROM media WHERE user_id = ?";
  const params: unknown[] = [userId];
  if (filter?.q) {
    sql += " AND (original_name LIKE ? OR tags LIKE ?)";
    params.push(`%${filter.q}%`, `%${filter.q}%`);
  }
  if (filter?.folder) {
    sql += " AND folder = ?";
    params.push(filter.folder);
  }
  if (filter?.kind) {
    sql += " AND mime LIKE ?";
    params.push(`${filter.kind}/%`);
  }
  if (filter?.ids) {
    // Lista vuota: nessun risultato (senza questo `IN ()` sarebbe SQL non valido).
    sql += ` AND id IN (${filter.ids.map(() => "?").join(",") || "NULL"})`;
    params.push(...filter.ids);
  }
  return { sql, params };
}

/**
 * Pagina di media + totale che soddisfa il filtro.
 *
 * La paginazione non è cosmetica: prima la Libreria restituiva TUTTI gli
 * elementi e la griglia ne montava uno per ciascuno, quindi una richiesta HTTP
 * per file. Con `limit` il browser apre poche connessioni per volta.
 */
export function listMedia(
  userId: number,
  filter?: MediaFilter
): { items: MediaItem[]; total: number } {
  const { sql, params } = mediaWhere(userId, filter);
  const total = (
    getDb().prepare(`SELECT COUNT(*) AS n${sql}`).get(...params) as { n: number }
  ).n;

  let query = `SELECT *${sql} ORDER BY created_at DESC`;
  const queryParams = [...params];
  if (filter?.limit && filter.limit > 0) {
    query += " LIMIT ? OFFSET ?";
    queryParams.push(filter.limit, Math.max(0, filter.offset || 0));
  }
  const items = (getDb().prepare(query).all(...queryParams) as Record<string, unknown>[]).map(rowToMedia);
  return { items, total };
}

/**
 * Per ogni media: i post ancora in coda (bozza/programmato/in corso/parziale)
 * che lo useranno. Serve alla Libreria per dire quali file sono in attesa di
 * essere pubblicati e quali si possono cancellare senza rovinare nulla.
 * Una sola query per tutta la libreria.
 */
export function mediaPendingUsage(userId: number): Record<number, MediaUsage[]> {
  const rows = getDb()
    .prepare(
      `SELECT pm.media_id AS mediaId, p.id AS postId, p.title, p.status, p.scheduled_at AS scheduledAt
       FROM post_media pm
       JOIN posts p ON p.id = pm.post_id
       WHERE p.user_id = ? AND p.status IN ('draft','scheduled','publishing','partial')
       ORDER BY p.scheduled_at`
    )
    .all(userId) as (MediaUsage & { mediaId: number })[];
  const out: Record<number, MediaUsage[]> = {};
  for (const { mediaId, ...usage } of rows) {
    (out[mediaId] ??= []).push(usage);
  }
  return out;
}

/** Spazio totale occupato dai media di un utente, in byte. */
export function mediaUsage(userId: number): number {
  const row = getDb()
    .prepare("SELECT COALESCE(SUM(size), 0) AS total FROM media WHERE user_id = ?")
    .get(userId) as { total: number };
  return Number(row.total) || 0;
}

/** Numero di file media di un utente. */
export function mediaCount(userId: number): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM media WHERE user_id = ?")
    .get(userId) as { n: number };
  return Number(row.n) || 0;
}

/** Spazio occupato per cartella (per capire cosa sta pesando di più). */
export function mediaUsageByFolder(userId: number): { folder: string; bytes: number; files: number }[] {
  return (
    getDb()
      .prepare(
        `SELECT COALESCE(NULLIF(folder, ''), 'senza cartella') AS folder,
                COALESCE(SUM(size), 0) AS bytes,
                COUNT(*) AS files
         FROM media WHERE user_id = ?
         GROUP BY folder ORDER BY bytes DESC`
      )
      .all(userId) as { folder: string; bytes: number; files: number }[]
  ).map((r) => ({ folder: r.folder, bytes: Number(r.bytes), files: Number(r.files) }));
}

export function getMedia(id: number, userId: number): MediaItem | null {
  const row = getDb()
    .prepare("SELECT * FROM media WHERE id = ? AND user_id = ?")
    .get(id, userId) as Record<string, unknown> | undefined;
  return row ? rowToMedia(row) : null;
}

/**
 * Media per id senza filtro utente: usato SOLO per servire il file binario,
 * perché Instagram/Facebook scaricano i media da un URL pubblico e non possono
 * inviare il cookie di sessione. La sola gestione (lista/modifica) resta per-utente.
 */
export function getMediaSystem(id: number): MediaItem | null {
  const row = getDb().prepare("SELECT * FROM media WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToMedia(row) : null;
}

export function createMedia(
  userId: number,
  item: Omit<MediaItem, "id" | "userId" | "createdAt" | "reclaimAt">
): MediaItem {
  const info = getDb()
    .prepare(
      "INSERT INTO media (user_id, filename, original_name, mime, size, folder, tags) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(userId, item.filename, item.originalName, item.mime, item.size, item.folder, item.tags);
  return getMedia(info.lastInsertRowid as number, userId)!;
}

export function updateMediaMeta(id: number, userId: number, folder: string, tags: string): MediaItem | null {
  getDb()
    .prepare("UPDATE media SET folder = ?, tags = ? WHERE id = ? AND user_id = ?")
    .run(folder, tags, id, userId);
  return getMedia(id, userId);
}

/**
 * Titoli dei post ancora "in coda" (bozza/programmato/in pubblicazione/parziale)
 * che usano questo media. Se non è vuoto, il media non andrebbe cancellato:
 * un post programmato lo pubblicherebbe senza allegato (o fallirebbe).
 */
export function postsUsingMedia(id: number, userId: number): string[] {
  const rows = getDb()
    .prepare(
      `SELECT p.title, p.id FROM posts p
       JOIN post_media pm ON pm.post_id = p.id
       WHERE pm.media_id = ? AND p.user_id = ?
         AND p.status IN ('draft','scheduled','publishing','partial')`
    )
    .all(id, userId) as { title: string; id: number }[];
  return rows.map((r) => r.title || `Post #${r.id}`);
}

export function deleteMedia(id: number, userId: number): MediaItem | null {
  const item = getMedia(id, userId);
  if (item) getDb().prepare("DELETE FROM media WHERE id = ? AND user_id = ?").run(id, userId);
  return item;
}

/**
 * Media del post che nessun altro contenuto ancora in coda sta usando.
 * Dopo una pubblicazione riuscita possono essere tolti dal disco: il contenuto
 * ormai vive sulla piattaforma e lo spazio della VM è la risorsa più scarsa.
 */
export function reclaimablePostMedia(postId: number): MediaItem[] {
  const rows = getDb()
    .prepare(
      `SELECT m.* FROM media m
       JOIN post_media pm ON pm.media_id = m.id
       WHERE pm.post_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM post_media pm2
           JOIN posts p2 ON p2.id = pm2.post_id
           WHERE pm2.media_id = m.id
             AND p2.status IN ('draft','scheduled','publishing','partial')
         )`
    )
    .all(postId) as Record<string, unknown>[];
  return rows.map(rowToMedia);
}

/**
 * Programma (non esegue) la rimozione dei media di un post pubblicato: scrive
 * `reclaim_at` sui media che nessun contenuto in coda sta usando.
 *
 * Perché non si cancella subito: un post pubblicato su Instagram e Facebook
 * portava via il file mentre il post TikTok delle ore successive era ancora da
 * creare (o era stato creato dall'MCP un istante dopo), e la pubblicazione
 * falliva con "TikTok richiede almeno un media". Con 24 ore di margine il file
 * resta a disposizione per tutto il tempo in cui può ancora servire.
 *
 * Ritorna quanti media sono stati marcati.
 */
export function scheduleMediaReclaim(postId: number, at: Date): number {
  const iso = at.toISOString();
  const db = getDb();
  let marked = 0;
  for (const media of reclaimablePostMedia(postId)) {
    // COALESCE: se una pubblicazione precedente aveva già fissato una scadenza
    // più vicina la si tiene, così il conto alla rovescia non riparte da capo.
    const info = db
      .prepare("UPDATE media SET reclaim_at = COALESCE(reclaim_at, ?) WHERE id = ?")
      .run(iso, media.id);
    marked += info.changes;
  }
  return marked;
}

/**
 * Media la cui scadenza è passata e che nessun contenuto in coda sta più
 * usando: la pulizia automatica può toglierli dal disco. Il secondo controllo
 * è necessario perché fra la programmazione e adesso il file può essere stato
 * allegato a una nuova bozza.
 */
export function dueReclaimableMedia(now: Date): MediaItem[] {
  const rows = getDb()
    .prepare(
      `SELECT m.* FROM media m
       WHERE m.reclaim_at IS NOT NULL
         AND m.reclaim_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM post_media pm
           JOIN posts p ON p.id = pm.post_id
           WHERE pm.media_id = m.id
             AND p.status IN ('draft','scheduled','publishing','partial')
         )
       ORDER BY m.reclaim_at`
    )
    .all(now.toISOString()) as Record<string, unknown>[];
  return rows.map(rowToMedia);
}

/** Elimina un media senza controllo utente (usato dalla pulizia post-pubblicazione). */
export function deleteMediaSystem(id: number): void {
  getDb().prepare("DELETE FROM media WHERE id = ?").run(id);
}

export function listFolders(userId: number): string[] {
  const rows = getDb()
    .prepare("SELECT DISTINCT folder FROM media WHERE user_id = ? AND folder != '' ORDER BY folder")
    .all(userId) as { folder: string }[];
  return rows.map((r) => r.folder);
}

// ---------- ACCOUNTS ----------

function rowToAccount(r: Record<string, unknown>): Account {
  return {
    id: r.id as number,
    userId: r.user_id as number,
    platform: r.platform as Platform,
    accountName: r.account_name as string,
    accountId: r.account_id as string,
    accessToken: r.access_token as string,
    refreshToken: r.refresh_token as string | null,
    expiresAt: r.expires_at as string | null,
    scopes: r.scopes as string,
    connectedAt: r.connected_at as string,
    meta: r.meta as string,
  };
}

/** Primo account della piattaforma (il più vecchio): quello "predefinito". */
export function getAccount(userId: number, platform: Platform): Account | null {
  const r = getDb()
    .prepare("SELECT * FROM accounts WHERE user_id = ? AND platform = ? ORDER BY id LIMIT 1")
    .get(userId, platform) as Record<string, unknown> | undefined;
  return r ? rowToAccount(r) : null;
}

export function getAccountById(userId: number, id: number): Account | null {
  const r = getDb()
    .prepare("SELECT * FROM accounts WHERE id = ? AND user_id = ?")
    .get(id, userId) as Record<string, unknown> | undefined;
  return r ? rowToAccount(r) : null;
}

/**
 * Account su cui pubblicare un target (o leggerne metriche e commenti).
 * Senza account scelto vale il primo della piattaforma, come prima dei
 * multi-account. Se l'account scelto è stato scollegato si ripiega solo
 * quando la piattaforma ne ha uno solo (scollega e ricollega la stessa
 * Pagina): con più Pagine il post finirebbe sulla Pagina sbagliata.
 */
export function accountForTarget(
  userId: number,
  target: { platform: Platform; accountId: number | null }
): Account | null {
  if (target.accountId == null) return getAccount(userId, target.platform);
  const account = getAccountById(userId, target.accountId);
  if (account?.platform === target.platform) return account;
  const same = listAccounts(userId).filter((a) => a.platform === target.platform);
  return same.length === 1 ? same[0] : null;
}

export function listAccounts(userId: number): Account[] {
  const rows = getDb()
    .prepare("SELECT * FROM accounts WHERE user_id = ? ORDER BY id")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToAccount);
}

/** Tutti gli account di tutti gli utenti (usato dal rinnovo token dello scheduler). */
export function allAccountsSystem(): Account[] {
  const rows = getDb().prepare("SELECT * FROM accounts ORDER BY id").all() as Record<string, unknown>[];
  return rows.map(rowToAccount);
}

/** Cosa distingue due account della stessa piattaforma: la Pagina o il profilo Instagram. */
export function pageKey(account: Pick<Account, "platform" | "accountId" | "meta">): string {
  if (account.platform === "instagram") return account.accountId;
  if (account.platform !== "facebook") return "";
  try {
    return (JSON.parse(account.meta || "{}").pageId as string) || "";
  } catch {
    return "";
  }
}

/**
 * Salva un account e ne ritorna l'id. Con `id` aggiorna quella riga (rinnovo
 * token); senza, la stessa Pagina dello stesso utente si aggiorna invece di
 * duplicarsi.
 */
export function saveAccount(account: Account): number {
  const db = getDb();
  const row = { ...account, pageId: pageKey(account) } as unknown as Record<string, unknown>;
  if (account.id) {
    db.prepare(
      `UPDATE accounts SET account_name = @accountName, account_id = @accountId, page_id = @pageId,
         access_token = @accessToken, refresh_token = @refreshToken, expires_at = @expiresAt,
         scopes = @scopes, meta = @meta, connected_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = @id`
    ).run(row);
    return account.id;
  }
  const r = db
    .prepare(
      `INSERT INTO accounts (user_id, platform, account_name, account_id, page_id, access_token, refresh_token, expires_at, scopes, meta)
       VALUES (@userId, @platform, @accountName, @accountId, @pageId, @accessToken, @refreshToken, @expiresAt, @scopes, @meta)
       ON CONFLICT(user_id, platform, page_id) DO UPDATE SET
         account_name = @accountName, account_id = @accountId, access_token = @accessToken,
         refresh_token = @refreshToken, expires_at = @expiresAt, scopes = @scopes, meta = @meta,
         connected_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       RETURNING id`
    )
    .get(row) as { id: number };
  return r.id;
}

/**
 * Account collegati il cui id sulla piattaforma è quello dato.
 *
 * Serve ai callback di Meta ("disinstalla" e "cancella i dati"), che
 * identificano la persona con l'id che LA PIATTAFORMA le ha assegnato: non
 * sanno nulla dell'utente uSocial, quindi si risale da lì.
 */
export function accountsByExternalId(accountId: string): Account[] {
  const rows = getDb()
    .prepare("SELECT * FROM accounts WHERE account_id = ?")
    .all(accountId) as Record<string, unknown>[];
  return rows.map(rowToAccount);
}

/** Scollega un account (con `id`) o tutti quelli della piattaforma. */
export function deleteAccount(userId: number, platform: Platform, id?: number): boolean {
  const db = getDb();
  const info =
    id == null
      ? db.prepare("DELETE FROM accounts WHERE user_id = ? AND platform = ?").run(userId, platform)
      : db
          .prepare("DELETE FROM accounts WHERE user_id = ? AND platform = ? AND id = ?")
          .run(userId, platform, id);
  return info.changes > 0;
}

// ---------- LOGS ----------

/** Log dell'utente + log di sistema (user_id NULL). */
export function listLogs(userId: number, limit = 200) {
  return getDb()
    .prepare(
      `SELECT id, level, scope, message, detail, created_at as createdAt
       FROM logs WHERE user_id = ? OR user_id IS NULL ORDER BY id DESC LIMIT ?`
    )
    .all(userId, limit);
}

// ---------- TEMPLATE (post e caroselli) ----------

function rowToTemplate(r: Record<string, unknown>): Template {
  let data: Template["data"];
  try {
    data = JSON.parse((r.data as string) || "{}");
  } catch {
    data = {} as Template["data"];
  }
  return {
    id: r.id as number,
    userId: r.user_id as number,
    name: r.name as string,
    kind: r.kind as TemplateKind,
    data,
    createdAt: r.created_at as string,
  };
}

export function listTemplates(userId: number, kind?: TemplateKind): Template[] {
  const db = getDb();
  const rows = (
    kind
      ? db.prepare("SELECT * FROM templates WHERE user_id = ? AND kind = ? ORDER BY name")
          .all(userId, kind)
      : db.prepare("SELECT * FROM templates WHERE user_id = ? ORDER BY kind, name").all(userId)
  ) as Record<string, unknown>[];
  return rows.map(rowToTemplate);
}

export function getTemplate(id: number, userId: number): Template | null {
  const r = getDb()
    .prepare("SELECT * FROM templates WHERE id = ? AND user_id = ?")
    .get(id, userId) as Record<string, unknown> | undefined;
  return r ? rowToTemplate(r) : null;
}

export function createTemplate(
  userId: number,
  name: string,
  kind: TemplateKind,
  data: Template["data"]
): Template {
  const info = getDb()
    .prepare("INSERT INTO templates (user_id, name, kind, data) VALUES (?, ?, ?, ?)")
    .run(userId, name, kind, JSON.stringify(data));
  return getTemplate(info.lastInsertRowid as number, userId)!;
}

export function updateTemplate(
  id: number,
  userId: number,
  name: string,
  data: Template["data"]
): Template | null {
  if (!getTemplate(id, userId)) return null;
  getDb()
    .prepare("UPDATE templates SET name = ?, data = ? WHERE id = ? AND user_id = ?")
    .run(name, JSON.stringify(data), id, userId);
  return getTemplate(id, userId);
}

export function deleteTemplate(id: number, userId: number): boolean {
  return (
    getDb().prepare("DELETE FROM templates WHERE id = ? AND user_id = ?").run(id, userId).changes > 0
  );
}

// ---------- LIVE (dirette) ----------

function rowToLive(r: Record<string, unknown>): Live {
  return {
    id: r.id as number,
    userId: r.user_id as number,
    platform: r.platform as Platform,
    title: r.title as string,
    description: r.description as string,
    broadcastId: r.broadcast_id as string,
    ingestUrl: r.ingest_url as string,
    streamKey: r.stream_key as string,
    watchUrl: r.watch_url as string,
    accountId: (r.account_id as number | null) ?? null,
    status: r.status as LiveStatus,
    createdAt: r.created_at as string,
  };
}

export function listLives(userId: number): Live[] {
  const rows = getDb()
    .prepare("SELECT * FROM lives WHERE user_id = ? ORDER BY id DESC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToLive);
}

export function getLive(id: number, userId: number): Live | null {
  const r = getDb()
    .prepare("SELECT * FROM lives WHERE id = ? AND user_id = ?")
    .get(id, userId) as Record<string, unknown> | undefined;
  return r ? rowToLive(r) : null;
}

export function createLive(
  userId: number,
  data: Pick<
    Live,
    "platform" | "title" | "description" | "broadcastId" | "ingestUrl" | "streamKey" | "watchUrl" | "accountId"
  >
): Live {
  const info = getDb()
    .prepare(
      `INSERT INTO lives (user_id, platform, title, description, broadcast_id, ingest_url, stream_key, watch_url, account_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'created')`
    )
    .run(
      userId,
      data.platform,
      data.title,
      data.description,
      data.broadcastId,
      data.ingestUrl,
      data.streamKey,
      data.watchUrl,
      data.accountId
    );
  return getLive(info.lastInsertRowid as number, userId)!;
}

export function setLiveStatus(id: number, userId: number, status: LiveStatus): void {
  getDb().prepare("UPDATE lives SET status = ? WHERE id = ? AND user_id = ?").run(status, id, userId);
}

export function deleteLive(id: number, userId: number): boolean {
  return getDb().prepare("DELETE FROM lives WHERE id = ? AND user_id = ?").run(id, userId).changes > 0;
}

// ---------- CANCELLAZIONE ACCOUNT (GDPR / Meta data deletion) ----------

/**
 * Cancella un utente e TUTTI i suoi dati. Grazie ai vincoli ON DELETE CASCADE,
 * eliminare la riga `users` propaga a posts (→ post_targets, post_media), media,
 * accounts, settings e sessions. I log (senza FK) e i file media su disco vanno
 * rimossi a parte: ritorna i filename dei media così che il chiamante li cancelli.
 */
export function deleteUser(userId: number): string[] {
  const db = getDb();
  const files = (
    db.prepare("SELECT filename FROM media WHERE user_id = ?").all(userId) as { filename: string }[]
  ).map((r) => r.filename);
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM logs WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  });
  tx();
  return files;
}

// ---------- EXPORT ----------

/** Esporta i dati dell'utente (backup JSON). I token degli account sono esclusi. */
export function exportAll(userId: number) {
  const db = getDb();
  const posts = db.prepare("SELECT * FROM posts WHERE user_id = ?").all(userId) as { id: number }[];
  const postIds = posts.map((p) => p.id);
  const inClause = postIds.length ? `(${postIds.map(() => "?").join(",")})` : "(NULL)";
  return {
    exportedAt: new Date().toISOString(),
    posts,
    post_targets: db
      .prepare(`SELECT * FROM post_targets WHERE post_id IN ${inClause}`)
      .all(...postIds),
    media: db.prepare("SELECT * FROM media WHERE user_id = ?").all(userId),
    post_media: db.prepare(`SELECT * FROM post_media WHERE post_id IN ${inClause}`).all(...postIds),
    settings: db
      .prepare("SELECT key, value FROM settings WHERE user_id = ? AND key != 'ai_api_key'")
      .all(userId),
  };
}

// ---------- METRICHE (statistiche dei post pubblicati) ----------

/** Un target pubblicato di cui si possono leggere le metriche dalla piattaforma. */
export interface MetricTarget {
  targetId: number;
  postId: number;
  userId: number;
  platform: Platform;
  /** Account che ha pubblicato (null = il solo account della piattaforma). */
  accountId: number | null;
  externalId: string;
  publishedAt: string;
  /** Tipo scelto alla pubblicazione: cambia l'endpoint delle metriche (le storie). */
  postType: string | null;
}

/**
 * Target pubblicati (con id esterno) dopo `sinceIso`, per cui ha senso
 * interrogare la piattaforma. Serve al refresh delle statistiche.
 */
export function metricTargets(sinceIso: string, userId?: number): MetricTarget[] {
  const rows = getDb()
    .prepare(
      `SELECT t.id AS target_id, t.post_id, p.user_id, t.platform, t.account_id, t.external_id, t.published_at, t.post_type
         FROM post_targets t
         JOIN posts p ON p.id = t.post_id
        WHERE t.status = 'published'
          AND t.external_id IS NOT NULL AND t.external_id != ''
          AND t.published_at >= ?
          ${userId ? "AND p.user_id = ?" : ""}
        ORDER BY t.published_at DESC`
    )
    .all(...(userId ? [sinceIso, userId] : [sinceIso])) as Record<string, unknown>[];
  return rows.map((r) => ({
    targetId: r.target_id as number,
    postId: r.post_id as number,
    userId: r.user_id as number,
    platform: r.platform as Platform,
    accountId: (r.account_id as number | null) ?? null,
    externalId: r.external_id as string,
    publishedAt: r.published_at as string,
    postType: (r.post_type as string | null) ?? null,
  }));
}

/** Metriche salvate per un post pubblicato, così come le legge la pagina Statistiche. */
export interface MetricRow {
  targetId: number;
  postId: number;
  platform: Platform;
  title: string;
  body: string;
  hashtags: string;
  postType: string | null;
  externalUrl: string | null;
  publishedAt: string;
  /** Quanti media aveva il post e di che tipo (serve a confrontare i formati). */
  mediaCount: number;
  hasVideo: boolean;
  views: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  clicks: number | null;
  followers: number | null;
  error: string | null;
  /** true = la piattaforma non espone quelle statistiche: non c'è nulla da sistemare. */
  unavailable: boolean;
  fetchedAt: string | null;
}

/**
 * Scrive (o sovrascrive) la fotografia delle metriche di un target.
 * `metrics` a null = la lettura è fallita: si conserva solo il motivo.
 */
export function saveMetrics(
  target: MetricTarget,
  metrics: Partial<Record<
    "views" | "reach" | "likes" | "comments" | "shares" | "saves" | "clicks" | "followers",
    number | undefined
  >> | null,
  error?: string,
  unavailable = false
): void {
  const m = metrics || {};
  const num = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  getDb()
    .prepare(
      `INSERT INTO post_metrics
         (target_id, post_id, user_id, platform, views, reach, likes, comments, shares, saves,
          clicks, followers, error, unavailable, fetched_at)
       VALUES (@targetId, @postId, @userId, @platform, @views, @reach, @likes, @comments, @shares,
               @saves, @clicks, @followers, @error, @unavailable, @fetchedAt)
       ON CONFLICT(target_id) DO UPDATE SET
         views = excluded.views, reach = excluded.reach, likes = excluded.likes,
         comments = excluded.comments, shares = excluded.shares, saves = excluded.saves,
         clicks = excluded.clicks, followers = excluded.followers,
         error = excluded.error, unavailable = excluded.unavailable,
         fetched_at = excluded.fetched_at`
    )
    .run({
      targetId: target.targetId,
      postId: target.postId,
      userId: target.userId,
      platform: target.platform,
      views: num(m.views),
      reach: num(m.reach),
      likes: num(m.likes),
      comments: num(m.comments),
      shares: num(m.shares),
      saves: num(m.saves),
      clicks: num(m.clicks),
      followers: num(m.followers),
      error: error ? error.slice(0, 500) : null,
      unavailable: unavailable ? 1 : 0,
      fetchedAt: new Date().toISOString(),
    });
}

/**
 * Tutti i post pubblicati dell'utente nel periodo, con le metriche note.
 * Il LEFT JOIN è voluto: un post appena pubblicato compare comunque, con i
 * numeri vuoti, così l'utente vede che esiste e che i dati devono ancora arrivare.
 */
export function metricRows(userId: number, sinceIso: string): MetricRow[] {
  const rows = getDb()
    .prepare(
      `SELECT t.id AS target_id, t.post_id, t.platform, t.post_type, t.external_url,
              t.published_at, p.title, p.body, p.hashtags,
              m.views, m.reach, m.likes, m.comments, m.shares, m.saves, m.clicks,
              m.followers, m.error, m.unavailable, m.fetched_at,
              (SELECT COUNT(*) FROM post_media pm WHERE pm.post_id = p.id) AS media_count,
              (SELECT COUNT(*) FROM post_media pm JOIN media md ON md.id = pm.media_id
                WHERE pm.post_id = p.id AND md.mime LIKE 'video/%') AS video_count
         FROM post_targets t
         JOIN posts p ON p.id = t.post_id
         LEFT JOIN post_metrics m ON m.target_id = t.id
        WHERE p.user_id = ? AND t.status = 'published' AND t.published_at >= ?
        ORDER BY t.published_at DESC`
    )
    .all(userId, sinceIso) as Record<string, unknown>[];
  return rows.map((r) => ({
    targetId: r.target_id as number,
    postId: r.post_id as number,
    platform: r.platform as Platform,
    title: (r.title as string) || "",
    body: (r.body as string) || "",
    hashtags: (r.hashtags as string) || "",
    postType: (r.post_type as string | null) ?? null,
    externalUrl: (r.external_url as string | null) ?? null,
    publishedAt: r.published_at as string,
    mediaCount: (r.media_count as number) || 0,
    hasVideo: ((r.video_count as number) || 0) > 0,
    views: (r.views as number | null) ?? null,
    reach: (r.reach as number | null) ?? null,
    likes: (r.likes as number | null) ?? null,
    comments: (r.comments as number | null) ?? null,
    shares: (r.shares as number | null) ?? null,
    saves: (r.saves as number | null) ?? null,
    clicks: (r.clicks as number | null) ?? null,
    followers: (r.followers as number | null) ?? null,
    error: (r.error as string | null) ?? null,
    unavailable: !!(r.unavailable as number | null),
    fetchedAt: (r.fetched_at as string | null) ?? null,
  }));
}

/** Momento dell'ultimo aggiornamento delle metriche dell'utente (ISO), se c'è. */
export function lastMetricsFetch(userId: number): string | null {
  const row = getDb()
    .prepare("SELECT MAX(fetched_at) AS last FROM post_metrics WHERE user_id = ?")
    .get(userId) as { last: string | null } | undefined;
  return row?.last ?? null;
}

// ---------- RISPONDITORE AUTOMATICO AI COMMENTI ----------

export type MatchMode = "word" | "contains";

export interface AutoReplyRule {
  id: number;
  userId: number;
  name: string;
  keyword: string;
  matchMode: MatchMode;
  /** Piattaforme su cui vale; vuoto = tutte quelle collegate. */
  platforms: Platform[];
  publicReply: string;
  privateReply: string;
  enabled: boolean;
  createdAt: string;
}

export interface AutoReplyRuleInput {
  name: string;
  keyword: string;
  matchMode: MatchMode;
  platforms: Platform[];
  publicReply: string;
  privateReply: string;
  enabled: boolean;
}

function rowToRule(r: Record<string, unknown>): AutoReplyRule {
  const raw = (r.platforms as string) || "";
  return {
    id: r.id as number,
    userId: r.user_id as number,
    name: (r.name as string) || "",
    keyword: r.keyword as string,
    matchMode: ((r.match_mode as string) || "word") as MatchMode,
    platforms: raw ? (raw.split(",").filter(Boolean) as Platform[]) : [],
    publicReply: (r.public_reply as string) || "",
    privateReply: (r.private_reply as string) || "",
    enabled: !!(r.enabled as number),
    createdAt: r.created_at as string,
  };
}

export function listAutoReplyRules(userId: number): AutoReplyRule[] {
  const rows = getDb()
    .prepare("SELECT * FROM autoreply_rules WHERE user_id = ? ORDER BY id")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToRule);
}

export function createAutoReplyRule(userId: number, input: AutoReplyRuleInput): AutoReplyRule {
  const info = getDb()
    .prepare(
      `INSERT INTO autoreply_rules
         (user_id, name, keyword, match_mode, platforms, public_reply, private_reply, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      userId,
      input.name,
      input.keyword,
      input.matchMode,
      input.platforms.join(","),
      input.publicReply,
      input.privateReply,
      input.enabled ? 1 : 0
    );
  return listAutoReplyRules(userId).find((r) => r.id === Number(info.lastInsertRowid))!;
}

export function updateAutoReplyRule(
  id: number,
  userId: number,
  input: AutoReplyRuleInput
): AutoReplyRule | null {
  const changed = getDb()
    .prepare(
      `UPDATE autoreply_rules
          SET name = ?, keyword = ?, match_mode = ?, platforms = ?,
              public_reply = ?, private_reply = ?, enabled = ?
        WHERE id = ? AND user_id = ?`
    )
    .run(
      input.name,
      input.keyword,
      input.matchMode,
      input.platforms.join(","),
      input.publicReply,
      input.privateReply,
      input.enabled ? 1 : 0,
      id,
      userId
    ).changes;
  return changed ? listAutoReplyRules(userId).find((r) => r.id === id) || null : null;
}

export function deleteAutoReplyRule(id: number, userId: number): boolean {
  return (
    getDb().prepare("DELETE FROM autoreply_rules WHERE id = ? AND user_id = ?").run(id, userId)
      .changes > 0
  );
}

export type CommentReplyStatus = "replied" | "skipped" | "failed" | "simulated";

export interface CommentReplyRow {
  platform: Platform;
  commentId: string;
  ruleId: number | null;
  postId: number | null;
  author: string;
  text: string;
  status: CommentReplyStatus;
  detail: string | null;
  createdAt: string;
}

/**
 * Id dei commenti già esaminati su una piattaforma, per non riesaminarli.
 * È il cuore dell'idempotenza: il motore rilegge gli stessi commenti a ogni
 * giro e senza questo insieme scriverebbe di nuovo alla stessa persona.
 */
export function seenCommentIds(
  userId: number,
  platform: Platform,
  includeSkipped = true
): Set<string> {
  const rows = getDb()
    .prepare(
      "SELECT comment_id FROM comment_replies WHERE user_id = ? AND platform = ?" +
        (includeSkipped ? "" : " AND status != 'skipped'")
    )
    .all(userId, platform) as { comment_id: string }[];
  return new Set(rows.map((r) => r.comment_id));
}

/**
 * Registra l'esito per un commento. Se due esecuzioni si accavallassero, la
 * prima vince e la seconda non scrive un doppione. Unica eccezione: un
 * "skipped" si sovrascrive, perché l'invio scelto a mano dall'anteprima può
 * rispondere a un commento su cui nessuna regola accesa era scattata.
 */
export function recordCommentReply(row: {
  userId: number;
  platform: Platform;
  commentId: string;
  ruleId: number | null;
  targetId: number | null;
  postId: number | null;
  author: string;
  text: string;
  status: CommentReplyStatus;
  detail?: string | null;
}): boolean {
  return (
    getDb()
      .prepare(
        `INSERT INTO comment_replies
           (platform, comment_id, user_id, rule_id, target_id, post_id, author, text, status, detail)
         VALUES (@platform, @commentId, @userId, @ruleId, @targetId, @postId, @author, @text, @status, @detail)
         ON CONFLICT(platform, comment_id) DO UPDATE SET
           rule_id = excluded.rule_id, status = excluded.status, detail = excluded.detail,
           created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE comment_replies.status = 'skipped'`
      )
      .run({
        ...row,
        text: row.text.slice(0, 500),
        detail: row.detail ? row.detail.slice(0, 500) : null,
      }).changes > 0
  );
}

/** Ultime righe del registro del risponditore (pagina Risposte automatiche). */
export function listCommentReplies(userId: number, limit = 50): CommentReplyRow[] {
  const rows = getDb()
    .prepare(
      `SELECT platform, comment_id, rule_id, post_id, author, text, status, detail, created_at
         FROM comment_replies WHERE user_id = ?
        ORDER BY created_at DESC LIMIT ?`
    )
    .all(userId, Math.min(200, limit)) as Record<string, unknown>[];
  return rows.map((r) => ({
    platform: r.platform as Platform,
    commentId: r.comment_id as string,
    ruleId: (r.rule_id as number | null) ?? null,
    postId: (r.post_id as number | null) ?? null,
    author: (r.author as string) || "",
    text: (r.text as string) || "",
    status: r.status as CommentReplyStatus,
    detail: (r.detail as string | null) ?? null,
    createdAt: r.created_at as string,
  }));
}

/** Cancella le righe di una simulazione, così una prova non blocca il giro vero. */
export function clearSimulatedReplies(userId: number): number {
  return getDb()
    .prepare("DELETE FROM comment_replies WHERE user_id = ? AND status = 'simulated'")
    .run(userId).changes;
}
