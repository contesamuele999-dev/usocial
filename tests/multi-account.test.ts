/**
 * Più Pagine Facebook e più profili Instagram con lo stesso login Meta.
 *
 * Parte da un DB con lo schema di prima (UNIQUE per piattaforma) per provare
 * la migrazione su dati veri, poi collega una seconda Pagina e crea un post
 * su due Pagine Facebook e un profilo Instagram.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { beforeAll, expect, it } from "vitest";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "usocial-multi-"));
process.env.DATA_DIR = dataDir;

// Schema di prima, ridotto alle tabelle che la migrazione tocca.
const old = new Database(path.join(dataDir, "usocial.db"));
old.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
  CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', hashtags TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft', scheduled_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
  CREATE TABLE post_targets (id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, platform TEXT NOT NULL,
    adapted_title TEXT, adapted_body TEXT, post_type TEXT, options TEXT,
    status TEXT NOT NULL DEFAULT 'pending', external_id TEXT, external_url TEXT, error TEXT,
    published_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT,
    UNIQUE(post_id, platform));
  CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, platform TEXT NOT NULL,
    account_name TEXT NOT NULL DEFAULT '', account_id TEXT NOT NULL DEFAULT '', access_token TEXT NOT NULL,
    refresh_token TEXT, expires_at TEXT, scopes TEXT NOT NULL DEFAULT '',
    connected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    meta TEXT NOT NULL DEFAULT '{}', UNIQUE(user_id, platform));
  CREATE TABLE post_metrics (target_id INTEGER PRIMARY KEY REFERENCES post_targets(id) ON DELETE CASCADE,
    post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id INTEGER, platform TEXT NOT NULL,
    views INTEGER, reach INTEGER, likes INTEGER, comments INTEGER, shares INTEGER, saves INTEGER,
    clicks INTEGER, followers INTEGER, error TEXT, unavailable INTEGER NOT NULL DEFAULT 0,
    fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));

  INSERT INTO users (id, email, password_hash) VALUES (1, 'a@x.it', 'x');
  INSERT INTO accounts (id, user_id, platform, account_name, account_id, access_token, meta) VALUES
    (10, 1, 'facebook', 'Samuele → uMaster', 'fb-person', 'user-token',
      '{"pageId":"p-umaster","pageToken":"tok-umaster","pageName":"uMaster","metaUserId":"fb-person"}'),
    (11, 1, 'instagram', '@umaster', 'ig-umaster', 'user-token',
      '{"igUserId":"ig-umaster","pageId":"p-umaster","pageToken":"tok-umaster"}'),
    (12, 1, 'linkedin', 'Samuele', 'li-1', 'li-token', 'non è json');
  INSERT INTO posts (id, user_id, body, status) VALUES (5, 1, 'ciao', 'published');
  INSERT INTO post_targets (id, post_id, platform, status, external_id, published_at) VALUES
    (40, 5, 'facebook', 'published', 'fb-post', '2026-12-01T10:00:00Z'),
    (41, 5, 'instagram', 'published', 'ig-post', '2026-12-01T10:00:00Z'),
    (42, 5, 'tiktok', 'failed', NULL, NULL);
  INSERT INTO post_metrics (target_id, post_id, user_id, platform, views) VALUES (40, 5, 1, 'facebook', 123);
`);
old.close();

type Repo = typeof import("@/lib/repo");
let repo: Repo;
let db: Database.Database;

beforeAll(async () => {
  db = (await import("@/lib/db")).getDb();
  repo = await import("@/lib/repo");
});

it("la migrazione conserva account, target e metriche", () => {
  const accounts = db.prepare("SELECT id, platform, page_id FROM accounts ORDER BY id").all();
  expect(accounts).toEqual([
    { id: 10, platform: "facebook", page_id: "p-umaster" },
    { id: 11, platform: "instagram", page_id: "ig-umaster" },
    { id: 12, platform: "linkedin", page_id: "" },
  ]);
  const targets = db.prepare("SELECT id, platform, account_id, status FROM post_targets ORDER BY id").all();
  expect(targets).toEqual([
    { id: 40, platform: "facebook", account_id: 10, status: "published" },
    { id: 41, platform: "instagram", account_id: 11, status: "published" },
    // nessun account TikTok: resta legato alla sola piattaforma
    { id: 42, platform: "tiktok", account_id: null, status: "failed" },
  ]);
  expect(db.prepare("SELECT views FROM post_metrics WHERE target_id = 40").get()).toEqual({ views: 123 });
  expect(db.pragma("foreign_key_check")).toEqual([]);
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
});

it("un utente con un account per piattaforma pubblica come prima", () => {
  const post = repo.createPost(1, {
    title: "",
    body: "x",
    hashtags: "",
    scheduledAt: null,
    status: "draft",
    platforms: ["facebook", "instagram"],
    mediaIds: [],
  });
  expect(post.targets.map((t) => [t.platform, t.accountId])).toEqual([
    ["facebook", 10],
    ["instagram", 11],
  ]);
});

it("due Pagine Facebook e un profilo Instagram creano tre target distinti", () => {
  const shuiId = repo.saveAccount({
    userId: 1,
    platform: "facebook",
    accountName: "Samuele → Shui Taiji",
    accountId: "fb-person",
    accessToken: "user-token",
    refreshToken: null,
    expiresAt: null,
    scopes: "",
    connectedAt: new Date().toISOString(),
    meta: JSON.stringify({ pageId: "p-shui", pageToken: "tok-shui", pageName: "Shui Taiji" }),
  });
  expect(shuiId).not.toBe(10);

  const input = {
    title: "",
    body: "stesso post",
    hashtags: "",
    scheduledAt: null,
    status: "draft" as const,
    platforms: ["facebook" as const, "instagram" as const],
    accountIds: [10, shuiId, 11],
    mediaIds: [],
  };
  const post = repo.createPost(1, input);
  expect(post.targets).toHaveLength(3);
  expect(post.targets.map((t) => [t.platform, t.accountId, t.accountName])).toEqual([
    ["facebook", 10, "Samuele → uMaster"],
    ["facebook", shuiId, "Samuele → Shui Taiji"],
    ["instagram", 11, "@umaster"],
  ]);

  // ogni target pubblica con la propria Pagina
  const tokens = post.targets.map((t) => JSON.parse(repo.accountForTarget(1, t)!.meta).pageToken);
  expect(tokens).toEqual(["tok-umaster", "tok-shui", "tok-umaster"]);

  // risalvare non ricrea i target (lo stato di pubblicazione resta)
  const ids = post.targets.map((t) => t.id);
  expect(repo.updatePost(post.id, 1, input)!.targets.map((t) => t.id)).toEqual(ids);

  // togliere una Pagina toglie solo il suo target
  const less = repo.updatePost(post.id, 1, { ...input, accountIds: [shuiId, 11] })!;
  expect(less.targets.map((t) => t.accountId)).toEqual([shuiId, 11]);
});

it("ricollegando la stessa Pagina si aggiorna l'account, non se ne crea un altro", () => {
  const before = repo.listAccounts(1).length;
  const id = repo.saveAccount({
    userId: 1,
    platform: "facebook",
    accountName: "Samuele → uMaster",
    accountId: "fb-person",
    accessToken: "new-token",
    refreshToken: null,
    expiresAt: null,
    scopes: "",
    connectedAt: new Date().toISOString(),
    meta: JSON.stringify({ pageId: "p-umaster", pageToken: "tok-2", pageName: "uMaster" }),
  });
  expect(id).toBe(10);
  expect(repo.listAccounts(1)).toHaveLength(before);
});

it("una Pagina scollegata non fa finire il post su un'altra Pagina", () => {
  const target = { platform: "facebook" as const, accountId: 9999 };
  expect(repo.accountForTarget(1, target)).toBeNull();
});

it("dalle Impostazioni si spuntano le Pagine: una nuova, una tolta, ids conservati", async () => {
  const { vi } = await import("vitest");
  const { listPages, setPages } = await import("@/social/meta-pages");
  const pages = [
    { id: "p-umaster", name: "uMaster", access_token: "tok-u3", instagram_business_account: { id: "ig-umaster", username: "umaster" } },
    { id: "p-shui", name: "Shui Taiji", access_token: "tok-s3" },
    { id: "p-dj", name: "Shui DJ", access_token: "tok-d3", instagram_business_account: { id: "ig-dj", username: "shuidj" } },
  ];
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: pages })));
  try {
    expect((await listPages(1, "facebook")).map((p) => [p.id, p.selected])).toEqual([
      ["p-umaster", true],
      ["p-shui", true],
      ["p-dj", false],
    ]);
    const saved = await setPages(1, "facebook", ["p-umaster", "p-dj"]);
    expect(saved.map((a) => a.accountName)).toEqual(["Samuele → uMaster", "Samuele → Shui DJ"]);
    expect(saved[0].id).toBe(10);
    const fb = repo.listAccounts(1).filter((a) => a.platform === "facebook");
    expect(fb.map((a) => JSON.parse(a.meta).pageId)).toEqual(["p-umaster", "p-dj"]);

    // Instagram: solo le Pagine con un profilo collegato
    expect((await listPages(1, "instagram")).map((p) => p.name)).toEqual(["@umaster", "@shuidj"]);
    await setPages(1, "instagram", ["p-umaster", "p-dj"]);
    expect(repo.listAccounts(1).filter((a) => a.platform === "instagram").map((a) => [a.id, a.accountId])).toEqual([
      [11, "ig-umaster"],
      [expect.any(Number), "ig-dj"],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
