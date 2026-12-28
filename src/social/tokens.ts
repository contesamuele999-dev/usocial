/**
 * Rinnovo dei token social.
 *
 * Perché serve: gli access token durano poco (TikTok 24 h, Google 1 h, Meta 60
 * giorni) mentre un post può essere programmato fra mesi. Il token si mantiene
 * vivo usando il refresh token PRIMA della scadenza: lo scheduler chiama
 * `refreshExpiringAccounts()` ogni ora, quindi al momento della pubblicazione
 * l'access token è sempre fresco anche se l'utente non tocca l'app da mesi.
 *
 * Limiti lato piattaforma (vanno rispettati, non aggirati):
 * - TikTok: il refresh token vale 365 giorni → una riconnessione all'anno.
 * - Google/YouTube: il refresh token è permanente SOLO se l'app OAuth è in
 *   stato "In produzione"; in "Testing" scade dopo 7 giorni.
 * - Meta (Facebook/Instagram): il token long-lived dura 60 giorni e si estende
 *   riscambiandolo; i page token derivati non scadono finché il token utente è valido.
 */
import { getSetting, setSetting } from "@/lib/db";
import { env } from "@/lib/env";
import { errorMessage } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { emailUser } from "@/lib/mail";
import { allAccountsSystem, saveAccount } from "@/lib/repo";
import type { Account, Platform } from "@/types";
import { getModule } from "./registry";
import { expiryIso } from "./oauth";

/**
 * Quanto prima della scadenza rinnovare, per piattaforma (ore).
 * Token corti → finestra corta (un rinnovo al giorno); token da 60 giorni →
 * finestra larga, così bastano pochi rinnovi l'anno.
 */
const RENEW_BEFORE_HOURS: Record<Platform, number> = {
  tiktok: 12,
  youtube: 12,
  facebook: 24 * 14,
  instagram: 24 * 14,
  threads: 24 * 14,
  linkedin: 24 * 14,
};

/** true se il token va rinnovato adesso (o è già scaduto). */
export function needsRefresh(account: Account, now = Date.now()): boolean {
  if (!account.expiresAt) return false; // token senza scadenza nota
  const windowMs = (RENEW_BEFORE_HOURS[account.platform] ?? 12) * 3600_000;
  return new Date(account.expiresAt).getTime() - now < windowMs;
}

/**
 * Rinnova il token di un account e lo salva. Ritorna true se rinnovato.
 * Non lancia: un fallimento viene loggato e la pubblicazione proverà comunque
 * col token attuale (potrebbe essere ancora valido).
 */
export async function refreshAccount(account: Account): Promise<boolean> {
  const mod = getModule(account.platform);
  if (!mod.refresh) {
    // Piattaforma senza rinnovo (LinkedIn: niente refresh token per le app
    // non partner): l'unica via è ricollegare, quindi avvisa prima della scadenza.
    await alertTokenFailure(
      account,
      mod.displayName,
      `${mod.displayName} non permette il rinnovo automatico: va ricollegato a ogni scadenza.`
    );
    return false;
  }
  try {
    const tokens = await mod.refresh(account);
    if (!tokens?.accessToken) return false;
    account.accessToken = tokens.accessToken;
    account.refreshToken = tokens.refreshToken ?? account.refreshToken;
    account.expiresAt = expiryIso(tokens.expiresIn) ?? account.expiresAt;
    saveAccount(account);
    logger.info(
      account.platform,
      `Token rinnovato automaticamente (valido fino al ${account.expiresAt || "—"})`,
      undefined,
      account.userId
    );
    return true;
  } catch (err) {
    logger.warn(
      account.platform,
      "Rinnovo token fallito: potrebbe servire riconnettere l'account dalle Impostazioni",
      errorMessage(err),
      account.userId
    );
    await alertTokenFailure(account, mod.displayName, errorMessage(err));
    return false;
  }
}

/**
 * Quante ore prima della scadenza avvisare (negativo = dopo): prima si lasciano
 * lavorare i retry orari. Per i token corti la soglia va stretta, altrimenti
 * basta un intoppo di rete di un minuto per mandare l'email: YouTube dura 1 h,
 * quindi si avvisa solo dopo circa 4 rinnovi falliti di fila; TikTok dura 24 h
 * e si rinnova da 12 h prima, quindi dopo circa 6.
 */
const ALERT_BEFORE_HOURS: Partial<Record<Platform, number>> = { youtube: -3, tiktok: 6 };
const DEFAULT_ALERT_BEFORE_HOURS = 24 * 3;

/**
 * true se va mandata l'email "ricollega l'account". Una sola volta per
 * collegamento: `connectedAt` cambia a ogni rinnovo riuscito o riconnessione,
 * e allora l'avviso si riarma.
 */
export function shouldAlertTokenFailure(account: Account, alerted: string, now = Date.now()): boolean {
  if (alerted === account.connectedAt) return false;
  if (!account.expiresAt) return true;
  const windowMs = (ALERT_BEFORE_HOURS[account.platform] ?? DEFAULT_ALERT_BEFORE_HOURS) * 3600_000;
  return new Date(account.expiresAt).getTime() - now < windowMs;
}

async function alertTokenFailure(account: Account, name: string, error: string) {
  const key = `token_alert:${account.platform}`;
  if (!shouldAlertTokenFailure(account, getSetting(account.userId, key))) return;
  const sent = await emailUser(
    account.userId,
    `uSocial: ricollega ${name}`,
    `Il collegamento di ${name}${account.accountName ? ` (${account.accountName})` : ""} sta per scadere ` +
      `e il rinnovo automatico non riesce. Senza ricollegarlo i post programmati non usciranno.\n\n` +
      `Errore: ${error}\n\nRicollega da Impostazioni: ${env.appUrl}/settings\n`
  );
  if (sent) setSetting(account.userId, key, account.connectedAt);
}

/**
 * Rinnova tutti gli account vicini alla scadenza (chiamato ogni ora dallo
 * scheduler). Ritorna quanti token sono stati rinnovati.
 */
export async function refreshExpiringAccounts(): Promise<number> {
  let renewed = 0;
  for (const account of allAccountsSystem()) {
    if (!needsRefresh(account)) continue;
    if (await refreshAccount(account)) renewed++;
  }
  return renewed;
}
