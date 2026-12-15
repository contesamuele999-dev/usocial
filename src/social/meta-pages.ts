/**
 * Quale Pagina collegare quando lo stesso profilo Facebook gestisce più brand.
 *
 * Meta tiene UNA sola autorizzazione per persona e app: due account uSocial
 * (un brand ciascuno) collegati con lo stesso profilo Facebook condividono il
 * consenso. Due conseguenze:
 *
 *  1. `/me/accounts` restituisce le Pagine di entrambi i brand, e prendere la
 *     prima collegava il brand sbagliato. Si salta quella già usata da un altro
 *     account uSocial.
 *  2. Se in "Modifica accesso" si spunta solo la Pagina del brand nuovo, Meta
 *     toglie l'accesso a quella dell'altro, e lì la pubblicazione muore con
 *     `(190) ... before impersonating a user's page`. Non si può impedire da
 *     qui: si avvisa subito, invece di scoprirlo alla prima storia fallita.
 */
import { AppError, NotFoundError } from "@/lib/errors";
import { allAccountsSystem, deleteAccount, listAccounts, saveAccount } from "@/lib/repo";
import type { Account, Platform } from "@/types";
import { apiFetch } from "./types";

const pageOf = (a: Account): string | undefined => JSON.parse(a.meta || "{}").pageId;

export function pickPage<T extends { id: string }>(
  /** Tutte le Pagine concesse in questo consenso. */
  pages: T[],
  platform: Platform,
  userId: number,
  /** Id Facebook della persona che ha appena fatto il login. */
  metaUserId: string,
  usable: (page: T) => boolean = () => true
): { page: T | undefined; lost: string[] } {
  const all = allAccountsSystem()
    .filter((a) => a.platform === platform)
    .map((a) => ({ account: a, meta: JSON.parse(a.meta || "{}") }));
  const taken = new Set(all.filter((o) => o.account.userId !== userId).map((o) => o.meta.pageId as string));
  // Ricollegando, si rinnova una Pagina che l'utente ha già invece di aggiungerne una a caso.
  const mine = new Set(all.filter((o) => o.account.userId === userId).map((o) => o.meta.pageId as string));
  const candidates = pages.filter(usable);
  const granted = new Set(pages.map((p) => p.id));

  return {
    page:
      candidates.find((p) => mine.has(p.id)) ??
      candidates.find((p) => !taken.has(p.id)) ??
      candidates[0],
    lost: all
      .filter(
        (o) =>
          (o.meta.metaUserId ?? o.account.accountId) === metaUserId &&
          o.meta.pageId &&
          !granted.has(o.meta.pageId)
      )
      .map((o) => (o.meta.pageName as string) || o.account.accountName),
  };
}

// ---------------------------------------------------------------------------
// Scelta a mano, dalle Impostazioni: l'utente spunta quali Pagine (o profili
// Instagram) collegare fra quelle concesse, senza rifare il login. Ognuna
// diventa un account a sé, con il proprio page token.

const GRAPH = "https://graph.facebook.com/v21.0";

interface GrantedPage {
  id: string;
  name: string;
  access_token: string;
  instagram_business_account?: { id: string; username: string };
}

async function grantedPages(account: Account): Promise<GrantedPage[]> {
  const res = await apiFetch(
    `${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${account.accessToken}`
  );
  const pages = (res.data as GrantedPage[] | undefined) || [];
  return account.platform === "instagram" ? pages.filter((p) => p.instagram_business_account) : pages;
}

const label = (platform: Platform, p: GrantedPage) =>
  platform === "instagram" ? `@${p.instagram_business_account!.username}` : p.name;

/**
 * Account Meta dell'utente su quella piattaforma, e quello col token più
 * recente (l'ultimo login): è lui a dire quali Pagine sono concesse.
 */
function metaAccounts(userId: number, platform: Platform) {
  if (platform !== "facebook" && platform !== "instagram") {
    throw new AppError("La scelta della Pagina vale solo per Facebook e Instagram.");
  }
  const current = listAccounts(userId).filter((a) => a.platform === platform);
  const base = [...current].sort((a, b) => b.connectedAt.localeCompare(a.connectedAt))[0];
  if (!base) throw new NotFoundError("Account non connesso");
  return { current, base };
}

/** Pagine (o account Instagram) concesse, con quelle collegate segnate. */
export async function listPages(userId: number, platform: Platform) {
  const { current, base } = metaAccounts(userId, platform);
  const connected = new Set(current.map(pageOf));
  return (await grantedPages(base)).map((p) => ({
    id: p.id,
    name: label(platform, p),
    selected: connected.has(p.id),
  }));
}

/**
 * Collega esattamente le Pagine indicate: crea gli account nuovi, rinnova
 * token e nomi di quelli già presenti (stesso id: i post programmati restano
 * legati) e scollega quelli tolti.
 */
export async function setPages(userId: number, platform: Platform, pageIds: string[]): Promise<Account[]> {
  const { current, base } = metaAccounts(userId, platform);
  const chosen = (await grantedPages(base)).filter((p) => pageIds.includes(p.id));
  if (chosen.length === 0) {
    throw new AppError(
      "Nessuna delle Pagine scelte è fra quelle concesse: ricollega e spuntale in «Modifica accesso»."
    );
  }
  const baseMeta = JSON.parse(base.meta || "{}");
  const person = base.accountName.split(" → ")[0];

  const saved: Account[] = [];
  for (const page of chosen) {
    const account: Account = { ...base, id: current.find((a) => pageOf(a) === page.id)?.id };
    const meta = { pageId: page.id, pageToken: page.access_token, pageName: label(platform, page), metaUserId: baseMeta.metaUserId };
    if (platform === "instagram") {
      const ig = page.instagram_business_account!;
      Object.assign(meta, { igUserId: ig.id, username: ig.username });
      account.accountId = ig.id;
      account.accountName = `@${ig.username}`;
    } else {
      account.accountName = `${person} → ${page.name}`;
    }
    account.meta = JSON.stringify(meta);
    account.id = saveAccount(account);
    saved.push(account);
  }
  for (const a of current) {
    if (!chosen.some((p) => p.id === pageOf(a))) deleteAccount(userId, platform, a.id);
  }
  return saved;
}
