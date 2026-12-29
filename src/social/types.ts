/**
 * Contratto che ogni modulo social deve implementare.
 * Per aggiungere una piattaforma: creare src/social/<nome>/index.ts
 * che esporta un `SocialModule` e registrarlo in src/social/registry.ts.
 */
import type { Account, Platform, TargetOptions } from "@/types";

/** Token restituiti dallo scambio OAuth. */
export interface TokenSet {
  accessToken: string;
  refreshToken?: string | null;
  /** Secondi di validità (se noto). */
  expiresIn?: number | null;
  scopes?: string;
}

/** Specifica OAuth2 della piattaforma (usata dall'helper generico in oauth.ts). */
export interface OAuthSpec {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  /** Nome del parametro client id (TikTok usa "client_key"). */
  clientIdParam?: string;
  /** Parametri extra sull'URL di autorizzazione (es. access_type=offline per Google). */
  extraAuthParams?: Record<string, string>;
  /** Separatore scope nell'URL (default: spazio). */
  scopeSeparator?: string;
}

/** Media pronto per la pubblicazione. */
export interface PublishMedia {
  /** Percorso assoluto del file su disco. */
  path: string;
  mime: string;
  size: number;
  /** URL pubblico (APP_URL/api/media/:id/file) — richiesto da Instagram. */
  url: string;
  kind: "image" | "video";
}

/** Contenuto finale da pubblicare (testo già adattato e completo di hashtag). */
export interface PublishInput {
  title: string;
  body: string;
  media: PublishMedia[];
  /** Tipo scelto dall'utente (`reel`, `story`, …); assente = predefinito della piattaforma. */
  postType?: string | null;
  /** Scelte fatte dall'utente nel pannello della piattaforma (TikTok: privacy, commenti…). */
  options?: TargetOptions | null;
  /** URL pubblico della copertina scelta (options.coverMediaId risolto dal publisher). */
  coverUrl?: string | null;
}

/**
 * Dati che una piattaforma impone di mostrare PRIMA di pubblicare.
 * TikTok li richiede esplicitamente nelle Content Sharing Guidelines: chi
 * pubblica deve vedere su quale account sta pubblicando e scegliere privacy e
 * interazioni, che l'app non può decidere per lui.
 */
export interface CreatorInfo {
  nickname: string;
  username?: string;
  avatarUrl?: string;
  /** Livelli di privacy ammessi per questo account, nell'ordine dato dall'API. */
  privacyLevels: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxDurationSec?: number;
}

export interface PublishResult {
  externalId: string;
  externalUrl?: string;
}

/** Vincoli della piattaforma, usati per validazione e prompt AI. */
export interface PlatformLimits {
  maxChars: number;
  requiresMedia: boolean;
  supportsTitle: boolean;
  mediaTypes: ("image" | "video")[];
  maxMedia: number;
  /**
   * Tetto per singolo tipo di media, quando la piattaforma ha regole diverse
   * per foto e video (TikTok: fino a 35 foto in un carosello, ma un solo
   * video per post). Se assente vale solo `maxMedia`.
   */
  maxMediaByKind?: Partial<Record<"image" | "video", number>>;
  /**
   * true = la piattaforma non accetta foto e video nello stesso post
   * (TikTok: un post è o un video o un carosello di foto).
   */
  noMixedMedia?: boolean;
  /**
   * MIME accettati dalla piattaforma. Serve alla UI per avvisare PRIMA della
   * pubblicazione (es. Instagram accetta solo JPEG, non PNG né WebP).
   * Se assente, si controlla solo `mediaTypes`.
   */
  mimeTypes?: string[];
  /**
   * Tipi di pubblicazione realmente supportati dal modulo (il primo è il
   * predefinito). Gli id sono tradotti nella UI con `postType.<id>`.
   * Si elencano SOLO quelli che il modulo sa davvero pubblicare: un tipo
   * mostrato ma non implementato produrrebbe un post sbagliato o un errore.
   */
  postTypes?: string[];
}

/**
 * Metriche di un post, normalizzate fra piattaforme.
 * Ogni campo è opzionale: quello che la piattaforma non espone resta assente
 * (≠ zero), così la pagina Statistiche può scrivere "non disponibile" invece
 * di far sembrare che un post non abbia avuto visualizzazioni.
 */
export interface PostMetrics {
  /** Visualizzazioni / impression (il nome cambia per piattaforma, il senso no). */
  views?: number;
  /** Account unici raggiunti, dove la piattaforma lo distingue dalle views. */
  reach?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  /** Salvataggi (Instagram) o preferiti. */
  saves?: number;
  /** Click sul post o sul link. */
  clicks?: number;
  /** Follower dell'account al momento della lettura: serve per il tasso di engagement. */
  followers?: number;
}

/**
 * La piattaforma non espone (o non espone più) le statistiche di quel
 * contenuto, e non c'è niente che l'utente possa fare: un profilo personale
 * LinkedIn, una storia Instagram scaduta.
 *
 * Va distinta da un errore qualunque: la pagina Statistiche altrimenti
 * consiglia di ricollegare l'account, cioè manda a sbattere contro un muro.
 */
export class InsightsUnavailableError extends Error {
  readonly unavailable = true;
  constructor(message: string) {
    super(message);
    this.name = "InsightsUnavailableError";
  }
}

/**
 * Il contenuto è stato consegnato, ma la piattaforma non ha confermato l'esito:
 * potrebbe uscire da solo più tardi. Il publisher non lo ritenta in automatico,
 * perché un secondo invio rischia di pubblicare un doppione.
 */
export class PublishUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishUnconfirmedError";
  }
}

/**
 * Meta (Facebook, Instagram, Threads) non trova più il post:
 * "Unsupported get request. Object with ID '…' does not exist, cannot be loaded
 * due to missing permissions, or does not support this operation (100)".
 *
 * È un post eliminato, oppure pubblicato con un account o una Pagina diversi
 * da quelli collegati adesso. Un permesso mancante ha un codice suo (10, 200):
 * ricollegare l'account non riporterebbe questi numeri.
 */
export function isMetaPostGone(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /does not exist, cannot be loaded/.test(message) && /\(100\)$/.test(message);
}

export function postGoneError(platform: string): InsightsUnavailableError {
  return new InsightsUnavailableError(
    `${platform} non trova più questo post: è stato eliminato, oppure è stato pubblicato con un account diverso da quello collegato ora.`
  );
}

/** Contesto del post di cui si chiedono le metriche (il tipo cambia l'endpoint). */
export interface InsightsContext {
  /** `feed`, `reel`, `story`, … così come scelto al momento della pubblicazione. */
  postType?: string | null;
}

/** Un commento (o una risposta) letto da una piattaforma. */
export interface SocialComment {
  id: string;
  text: string;
  /** Nome o username mostrato accanto al commento. */
  author: string;
  /**
   * Id dell'autore sulla piattaforma. Serve a NON rispondere a se stessi: la
   * risposta pubblica che scriviamo è a sua volta un commento, e senza questo
   * controllo il risponditore si innescherebbe da solo all'infinito.
   */
  authorId?: string;
  createdAt: string;
}

/** Cosa sa fare una piattaforma con i commenti (assente = niente). */
export interface CommentCapabilities {
  /** Risposta pubblica sotto al commento. */
  publicReply: boolean;
  /** Messaggio privato agganciato al commento (il "private reply" di Meta). */
  privateReply: boolean;
  /**
   * Entro quante ore dal commento la piattaforma accetta ancora il messaggio
   * privato. Meta: 7 giorni, e uno solo per commento.
   */
  privateReplyWindowHours?: number;
}

export interface VerifyResult {
  ok: boolean;
  message: string;
}

export interface SocialModule {
  platform: Platform;
  displayName: string;
  /** Colore usato nell'interfaccia (badge, calendario). */
  color: string;
  limits: PlatformLimits;
  oauth: OAuthSpec;
  /** Dopo lo scambio OAuth: recupera id/nome account e metadati (es. page_id). */
  fetchAccount(
    tokens: TokenSet,
    userId: number
  ): Promise<{
    accountId: string;
    accountName: string;
    meta: Record<string, unknown>;
    /** Pagine di altri account uSocial che questo consenso ha tolto (solo Meta). */
    lost?: string[];
  }>;
  /** Pubblica il contenuto. Deve lanciare Error con messaggio chiaro in caso di fallimento. */
  publish(input: PublishInput, account: Account): Promise<PublishResult>;
  /** Verifica che il token sia ancora valido. */
  verifyToken(account: Account): Promise<VerifyResult>;
  /** Opzioni di pubblicazione da mostrare all'utente (solo dove la piattaforma le impone). */
  creatorInfo?(account: Account): Promise<CreatorInfo>;
  /** Rinnova il token (solo per piattaforme con refresh token). */
  refresh?(account: Account): Promise<TokenSet | null>;
  /**
   * Metriche di un post già pubblicato (`externalId` è l'id restituito da
   * `publish`). Assente = la piattaforma non espone statistiche utilizzabili.
   * Può lanciare: la pagina Statistiche registra l'errore e mostra il post
   * senza numeri, invece di fallire in blocco.
   */
  insights?(
    account: Account,
    externalId: string,
    context?: InsightsContext
  ): Promise<PostMetrics>;

  /** Cosa sa fare con i commenti; assente = il risponditore la salta. */
  comments?: CommentCapabilities;
  /** Commenti di un post pubblicato (`externalId` è l'id restituito da `publish`). */
  listComments?(account: Account, externalId: string): Promise<SocialComment[]>;
  /** Risponde pubblicamente sotto al commento. */
  replyToComment?(account: Account, commentId: string, message: string): Promise<void>;
  /**
   * Primo commento sotto un post appena pubblicato, scritto dallo stesso
   * account. Chi lo implementa lo fa con i permessi che ha già (Instagram:
   * instagram_manage_comments, Threads: threads_manage_replies).
   */
  firstComment?(account: Account, externalId: string, message: string): Promise<void>;
  /** Manda un messaggio privato alla persona che ha scritto il commento. */
  privateReply?(account: Account, comment: SocialComment, message: string): Promise<void>;
}

/**
 * JSON.parse che lascia come stringa gli interi oltre 2^53. TikTok manda gli id
 * dei post come int64 a 19 cifre: da numero perderebbero le ultime, e l'id
 * arrotondato non corrisponde a nessun video.
 */
function parseJson(text: string): Record<string, unknown> {
  const keepBigInts = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? "")
      ? context!.source
      : value;
  return JSON.parse(text, keepBigInts);
}

/** Helper: fetch con errore leggibile se la risposta non è 2xx. */
export async function apiFetch(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(url, init);
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? parseJson(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const error = json.error as { message?: string; code?: string | number } | undefined;
    const detail =
      error?.message ||
      (json as { error_description?: string }).error_description ||
      (json as { message?: string }).message ||
      text.slice(0, 500);
    // Il codice è la parte diagnostica: TikTok mette in `message` un rimando
    // generico alle linee guida e la causa vera solo in `error.code`.
    const code = error?.code !== undefined && error.code !== "ok" ? ` (${error.code})` : "";
    throw new Error(`HTTP ${res.status}: ${detail}${code}`);
  }
  return json;
}
