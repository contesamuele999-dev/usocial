/**
 * Modulo Instagram — Content Publishing API (Meta Graph).
 * Richiede un account Instagram Business/Creator collegato a una Pagina Facebook.
 * ⚠️ Instagram scarica i media da un URL pubblico: APP_URL deve essere
 * raggiungibile da internet (es. tramite tunnel/reverse proxy) per pubblicare media.
 */
import type { Account } from "@/types";
import {
  apiFetch,
  InsightsUnavailableError,
  isMetaPostGone,
  postGoneError,
  type PostMetrics,
  type SocialComment,
  type PublishInput,
  type PublishResult,
  type SocialModule,
  type TokenSet,
} from "../types";
import { env } from "@/lib/env";
import { pickPage } from "../meta-pages";

const GRAPH = "https://graph.facebook.com/v21.0";

/**
 * I permessi sui MESSAGGI non esistono finché l'app Meta non ha il prodotto
 * **Messenger**: chiederli comunque fa rispondere a Facebook
 * "Invalid Scopes: pages_messaging" alla schermata di consenso. Il login
 * prosegue (Meta ignora i permessi non validi), ma l'avviso comparirebbe a
 * ogni connessione — e il messaggio privato non funzionerebbe lo stesso.
 *
 * Quindi sono opt-in: aggiungi Messenger all'app, poi metti
 * META_SCOPE_MESSAGING=true nel .env e ricollega. Senza, il risponditore usa
 * la sola risposta pubblica, che non richiede nulla di tutto questo.
 */
const MESSAGING = process.env.META_SCOPE_MESSAGING === "true";

function igAuth(account: Account): { igUserId: string; token: string } {
  const meta = JSON.parse(account.meta || "{}");
  if (!meta.igUserId) {
    throw new Error(
      "Nessun account Instagram Business collegato alla Pagina: riconnetti l'account nelle Impostazioni."
    );
  }
  return { igUserId: meta.igUserId, token: account.accessToken };
}

/** Attende che un container media sia pronto (necessario per i video). */
async function waitContainer(containerId: string, token: string, timeoutMs = 120_000) {
  const start = Date.now();
  for (;;) {
    const st = await apiFetch(`${GRAPH}/${containerId}?fields=status_code&access_token=${token}`);
    if (st.status_code === "FINISHED") return;
    if (st.status_code === "ERROR") throw new Error("Instagram: elaborazione media fallita.");
    if (Date.now() - start > timeoutMs) throw new Error("Instagram: timeout elaborazione media.");
    await new Promise((r) => setTimeout(r, 3000));
  }
}

export const instagramModule: SocialModule = {
  platform: "instagram",
  displayName: "Instagram",
  color: "#E1306C",
  limits: {
    maxChars: 2200,
    requiresMedia: true,
    supportsTitle: false,
    mediaTypes: ["image", "video"],
    maxMedia: 10,
    // La Graph API accetta solo JPEG per le foto e MP4/MOV per i video:
    // PNG, GIF e WebP vanno convertiti prima di pubblicare.
    mimeTypes: ["image/jpeg", "video/mp4", "video/quicktime"],
    postTypes: ["feed", "carousel", "reel", "story"],
  },
  oauth: {
    authorizeUrl: "https://www.facebook.com/v21.0/dialog/oauth",
    tokenUrl: `${GRAPH}/oauth/access_token`,
    scopes: [
      "instagram_basic",
      "instagram_content_publish",
      // Serve alla pagina Statistiche. È lo stesso permesso che Meta concede
      // insieme agli altri: aggiungerlo obbliga però a ricollegare l'account.
      "instagram_manage_insights",
      // Risponditore automatico ai commenti.
      "instagram_manage_comments",
      // `pages_manage_metadata` è nei prerequisiti Meta per la messaggistica
      // Instagram, insieme al permesso sui messaggi: senza, la chiamata viene
      // rifiutata anche col token giusto.
      //
      // `pages_messaging` sembra fuori posto in una connessione Instagram, e
      // invece è quello che mancava: il messaggio privato non passa dalle API
      // Instagram ma dalla Messenger Platform, col token della Pagina. Senza,
      // Meta risponde "(#3) Application does not have the capability to make
      // this API call" — un errore che parla dell'app e fa cercare il guasto
      // nella dashboard, mentre il permesso mancante è nel token.
      ...(MESSAGING
        ? ["instagram_manage_messages", "pages_manage_metadata", "pages_messaging"]
        : []),
      "pages_show_list",
      "business_management",
    ],
    scopeSeparator: ",",
  },

  async fetchAccount(tokens: TokenSet, userId: number) {
    const { clientId, clientSecret } = env.oauth("instagram");
    const ll = await apiFetch(
      `${GRAPH}/oauth/access_token?grant_type=fb_exchange_token&client_id=${clientId}&client_secret=${clientSecret}&fb_exchange_token=${tokens.accessToken}`
    );
    tokens.accessToken = (ll.access_token as string) || tokens.accessToken;
    tokens.expiresIn = (ll.expires_in as number) || 60 * 24 * 3600;

    // `access_token` fra i campi: è il token DELLA PAGINA, e serve ai messaggi
    // privati (l'API dei messaggi Instagram passa dalla Pagina collegata, non
    // dal token utente). Va preso qui: dopo non c'è più il consenso fresco.
    const pages = await apiFetch(
      `${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${tokens.accessToken}`
    );
    const me = await apiFetch(`${GRAPH}/me?fields=id&access_token=${tokens.accessToken}`);
    const { page: withIg, lost } = pickPage(
      (pages.data as {
        id: string;
        name: string;
        access_token?: string;
        instagram_business_account?: { id: string; username: string };
      }[] | undefined) || [],
      "instagram",
      userId,
      me.id as string,
      (p) => !!p.instagram_business_account
    );
    if (!withIg) {
      throw new Error("Nessun account Instagram Business collegato alle tue Pagine Facebook.");
    }
    const ig = withIg.instagram_business_account!;
    return {
      accountId: ig.id,
      accountName: `@${ig.username}`,
      meta: {
        igUserId: ig.id,
        username: ig.username,
        pageId: withIg.id,
        pageName: `@${ig.username}`,
        pageToken: withIg.access_token || "",
        metaUserId: me.id,
      },
      lost,
    };
  },

  async publish(input: PublishInput, account: Account): Promise<PublishResult> {
    const { igUserId, token } = igAuth(account);
    if (input.media.length === 0) {
      throw new Error("Instagram richiede almeno un'immagine o un video.");
    }
    const caption = input.body;

    // Tipo scelto dall'utente; se manca si deduce dai media (più di uno =
    // carosello, un video = reel, un'immagine = post nel feed).
    const type =
      input.postType ||
      (input.media.length > 1 ? "carousel" : input.media[0].kind === "video" ? "reel" : "feed");

    if (type === "carousel" && input.media.length < 2) {
      throw new Error("Il carosello richiede almeno 2 media.");
    }
    if (type === "reel" && input.media[0].kind !== "video") {
      throw new Error("Un reel richiede un video.");
    }

    // helper: crea un container per un singolo media
    const createContainer = async (m: PublishInput["media"][number], extra: Record<string, string> = {}) => {
      const params = new URLSearchParams({ access_token: token, ...extra });
      if (m.kind === "video") {
        // STORIES per le storie, REELS per tutto il resto: i video nel feed
        // vengono comunque pubblicati come reel da Instagram.
        params.set("media_type", type === "story" ? "STORIES" : "REELS");
        params.set("video_url", m.url);
        // Copertina scelta dall'utente: vale solo per i reel singoli.
        if (type === "reel") {
          if (input.coverUrl) params.set("cover_url", input.coverUrl);
          else if (input.options?.thumbOffsetMs) params.set("thumb_offset", String(input.options.thumbOffsetMs));
        }
      } else {
        if (type === "story") params.set("media_type", "STORIES");
        params.set("image_url", m.url);
      }
      const json = await apiFetch(`${GRAPH}/${igUserId}/media`, { method: "POST", body: params });
      return json.id as string;
    };

    let creationId: string;

    if (type !== "carousel" && input.media.length >= 1) {
      const m = input.media[0];
      // Le storie non accettano didascalia.
      creationId = await createContainer(m, type === "story" ? {} : { caption });
      if (m.kind === "video") await waitContainer(creationId, token);
    } else {
      // Carosello: container per ogni elemento + container CAROUSEL
      const children: string[] = [];
      for (const m of input.media.slice(0, 10)) {
        const id = await createContainer(m, { is_carousel_item: "true" });
        if (m.kind === "video") await waitContainer(id, token);
        children.push(id);
      }
      const params = new URLSearchParams({
        media_type: "CAROUSEL",
        children: children.join(","),
        caption,
        access_token: token,
      });
      const json = await apiFetch(`${GRAPH}/${igUserId}/media`, { method: "POST", body: params });
      creationId = json.id as string;
    }

    const pub = await apiFetch(`${GRAPH}/${igUserId}/media_publish`, {
      method: "POST",
      body: new URLSearchParams({ creation_id: creationId, access_token: token }),
    });
    return {
      externalId: pub.id as string,
      externalUrl: `https://www.instagram.com/`,
    };
  },

  async verifyToken(account: Account) {
    try {
      const meta = JSON.parse(account.meta || "{}");
      const me = await apiFetch(
        `${GRAPH}/${meta.igUserId}?fields=username&access_token=${account.accessToken}`
      );
      return { ok: true, message: `Token valido (@${me.username})` };
    } catch (err) {
      return { ok: false, message: String(err) };
    }
  },

  /**
   * Metriche di un post Instagram.
   *
   * Tre chiamate indipendenti, ognuna con la sua rete di sicurezza: i
   * contatori pubblici stanno sul media, copertura e salvataggi sotto
   * `/insights`, i follower sul profilo. Prima bastava che una fallisse per
   * perdere anche le altre — ed è quello che succedeva sulle storie, che non
   * hanno `like_count`.
   */
  async insights(account: Account, externalId: string, context): Promise<PostMetrics> {
    const { igUserId, token } = igAuth(account);
    const out: PostMetrics = {};
    const isStory = context?.postType === "story";
    let letto = false;

    if (!isStory) {
      try {
        const base = await apiFetch(
          `${GRAPH}/${externalId}?fields=like_count,comments_count&access_token=${token}`
        );
        out.likes = (base.like_count as number) ?? undefined;
        out.comments = (base.comments_count as number) ?? undefined;
        letto = true;
      } catch {
        /* media senza contatori pubblici: restano gli insight */
      }
    }

    try {
      // `views` ha sostituito `impressions`, deprecata per i contenuti creati
      // dopo luglio 2024: chiederla ancora farebbe fallire tutta la chiamata.
      // Le storie hanno un elenco di metriche loro (niente salvataggi).
      const metrics = isStory ? "views,reach,replies" : "views,reach,saved,shares";
      const res = await apiFetch(
        `${GRAPH}/${externalId}/insights?metric=${metrics}&access_token=${token}`
      );
      const data = (res.data as { name: string; values?: { value: number }[] }[]) || [];
      const val = (n: string) => data.find((d) => d.name === n)?.values?.[0]?.value;
      out.views = val("views");
      out.reach = val("reach");
      out.saves = val("saved");
      out.shares = val("shares");
      if (isStory) out.comments = val("replies");
      letto = true;
    } catch (err) {
      // Le storie spariscono dall'API dopo 24 ore: non è un permesso mancante
      // e non serve ricollegare l'account, quindi va detto per quello che è.
      if (!letto && isStory) {
        throw new InsightsUnavailableError(
          "Instagram non espone più le statistiche di una storia dopo 24 ore dalla pubblicazione."
        );
      }
      if (!letto) throw isMetaPostGone(err) ? postGoneError("Instagram") : err;
    }

    try {
      const prof = await apiFetch(
        `${GRAPH}/${igUserId}?fields=followers_count&access_token=${token}`
      );
      out.followers = (prof.followers_count as number) ?? undefined;
    } catch {
      /* niente follower: il tasso di engagement non verrà calcolato */
    }
    return out;
  },

  comments: {
    publicReply: true,
    // Senza il permesso non ha senso offrire il messaggio privato nella UI:
    // si prometterebbe qualcosa che poi fallisce a ogni commento.
    privateReply: MESSAGING,
    // Meta accetta il messaggio privato entro 7 giorni dal commento, e uno
    // solo per commento: oltre, risponde con un errore e basta.
    privateReplyWindowHours: 24 * 7,
  },

  async listComments(account: Account, externalId: string): Promise<SocialComment[]> {
    const { token } = igAuth(account);
    const res = await apiFetch(
      `${GRAPH}/${externalId}/comments?fields=id,text,timestamp,username,from{id,username}&limit=100&access_token=${token}`
    );
    const data = (res.data as Record<string, unknown>[]) || [];
    return data.map((c) => {
      const from = c.from as { id?: string; username?: string } | undefined;
      return {
        id: c.id as string,
        text: (c.text as string) || "",
        author: (c.username as string) || from?.username || "",
        authorId: from?.id,
        createdAt: (c.timestamp as string) || new Date().toISOString(),
      };
    });
  },

  /** Primo commento: si commenta il media appena pubblicato (`/{media}/comments`). */
  async firstComment(account: Account, externalId: string, message: string) {
    const { token } = igAuth(account);
    await apiFetch(`${GRAPH}/${externalId}/comments`, {
      method: "POST",
      body: new URLSearchParams({ message, access_token: token }),
    });
  },

  async replyToComment(account: Account, commentId: string, message: string) {
    const { token } = igAuth(account);
    await apiFetch(`${GRAPH}/${commentId}/replies`, {
      method: "POST",
      body: new URLSearchParams({ message, access_token: token }),
    });
  },

  /**
   * Messaggio privato agganciato al commento ("private reply").
   * Non serve conoscere l'id del destinatario: si indica il commento e Meta
   * recapita a chi l'ha scritto — è il motivo per cui funziona anche con
   * persone che non ti hanno mai scritto in DM.
   */
  async privateReply(account: Account, comment: SocialComment, message: string) {
    // ⚠️ Qui NON va il token utente: l'API dei messaggi Instagram vuole il
    // token della Pagina collegata. Col token utente risponde che mancano i
    // permessi, e sembra un problema di scope quando non lo è.
    // E l'endpoint è quello della PAGINA, come su Facebook: `/{ig-user-id}/messages`
    // è la forma del login Instagram (graph.instagram.com); qui, col login
    // Facebook, risponde `(100) Invalid parameter` (visto il 19/10/2026).
    const meta = JSON.parse(account.meta || "{}") as { pageId?: string; pageToken?: string };
    if (!meta.pageId || !meta.pageToken) {
      throw new Error(
        "Instagram: manca il token della Pagina, necessario per i messaggi privati. Ricollega l'account Instagram dalle Impostazioni."
      );
    }
    await apiFetch(`${GRAPH}/${meta.pageId}/messages?access_token=${meta.pageToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient: { comment_id: comment.id },
        message: { text: message },
      }),
    });
  },

  /** Come Facebook: il token long-lived si estende riscambiandolo (vedi social/tokens.ts). */
  async refresh(account: Account): Promise<TokenSet> {
    const { clientId, clientSecret } = env.oauth("instagram");
    const r = await apiFetch(
      `${GRAPH}/oauth/access_token?grant_type=fb_exchange_token&client_id=${clientId}&client_secret=${clientSecret}&fb_exchange_token=${account.accessToken}`
    );
    return {
      accessToken: r.access_token as string,
      refreshToken: account.refreshToken,
      expiresIn: (r.expires_in as number) || 60 * 24 * 3600,
    };
  },
};
