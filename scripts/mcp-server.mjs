#!/usr/bin/env node
/**
 * Server MCP di uSocial — permette a Claude Code (e a qualsiasi altro agente
 * che parli MCP) di caricare media, creare, programmare e pubblicare post
 * direttamente dalla CLI.
 *
 * Configurazione (due variabili d'ambiente):
 *   USOCIAL_URL      — es. https://usocial.example.com (default http://localhost:3000)
 *   USOCIAL_API_KEY  — chiave "usk_…" creata in uSocial → Impostazioni → Agenti IA
 *
 * Registrazione in Claude Code:
 *   claude mcp add usocial --env USOCIAL_URL=... --env USOCIAL_API_KEY=usk_... -- node scripts/mcp-server.mjs
 *
 * Nessuna dipendenza: JSON-RPC su stdio, come previsto dal transport stdio MCP.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Readable } from "node:stream";

const BASE = (process.env.USOCIAL_URL || "http://localhost:3000").replace(/\/$/, "");
const KEY = process.env.USOCIAL_API_KEY || "";
const PROTOCOL_VERSION = "2024-11-05";

/** MIME per estensione: il server rifiuta i tipi non supportati. */
const MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

async function call(method, urlPath, body) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${KEY}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

/** Upload di un file locale in streaming (nessun limite pratico di dimensione). */
async function uploadFile(filePath, folder) {
  const abs = path.resolve(filePath);
  const stat = await fs.promises.stat(abs);
  const mime = MIME[path.extname(abs).toLowerCase()];
  if (!mime) throw new Error(`Estensione non supportata: ${path.extname(abs)}`);
  const res = await fetch(`${BASE}/api/media`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": mime,
      "Content-Length": String(stat.size),
      "x-filename": encodeURIComponent(path.basename(abs)),
      ...(folder ? { "x-folder": folder } : {}),
    },
    body: Readable.toWeb(fs.createReadStream(abs)),
    duplex: "half",
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

/**
 * Recupera i media per id. Usa il filtro `?ids=` quando il server lo supporta e
 * ripiega su una pagina larga della libreria altrimenti: così il controllo
 * funziona anche contro un'istanza non ancora aggiornata, invece di dichiarare
 * inesistente ogni file fuori dalla prima pagina.
 */
async function resolveMedia(ids) {
  const wanted = new Set(ids);
  const pick = (r) => (r.items || []).filter((m) => wanted.has(m.id));
  let found = pick(await call("GET", `/api/media?ids=${ids.join(",")}`));
  if (found.length < ids.length) {
    const seen = new Set(found.map((m) => m.id));
    found = [...found, ...pick(await call("GET", "/api/media?limit=200")).filter((m) => !seen.has(m.id))];
  }
  return found;
}

/**
 * Controlla il post contro i limiti veri delle piattaforme PRIMA di crearlo.
 *
 * Perché: senza questo controllo l'agente creava allegramente un post con
 * Instagram selezionato e nessuna immagine, e l'errore ("Instagram richiede
 * almeno un media") saltava fuori solo aprendo l'editor nel browser, o peggio
 * al momento della pubblicazione programmata.
 *
 * Ritorna la lista dei problemi trovati (vuota = tutto a posto).
 */
async function checkPost({ platforms = [], accountIds = [], mediaIds = [], postTypes = {}, targetOptions = {}, body = "" }) {
  if (platforms.length === 0 && accountIds.length === 0) return [];
  const infos = await call("GET", "/api/platforms");
  const problems = [];
  // Un account scelto vale come la sua piattaforma, per i controlli sui limiti.
  platforms = [...platforms];
  for (const id of accountIds) {
    const owner = infos.find((x) => (x.accounts || []).some((a) => a.id === id));
    if (!owner) problems.push(`account ${id} inesistente o non collegato (vedi usocial_platforms → accounts).`);
    else if (!platforms.includes(owner.platform)) platforms.push(owner.platform);
  }
  const media = mediaIds.length ? await resolveMedia(mediaIds) : [];
  const kind = (m) => (m.mime.startsWith("video/") ? "video" : "image");
  const images = media.filter((m) => kind(m) === "image").length;
  const videos = media.length - images;

  for (const id of mediaIds) {
    if (!media.some((m) => m.id === id)) problems.push(`media ${id} inesistente o non tuo.`);
  }

  for (const name of platforms) {
    const p = infos.find((x) => x.platform === name);
    if (!p) {
      problems.push(`piattaforma sconosciuta: ${name}.`);
      continue;
    }
    const { limits } = p;
    if (!p.connected) problems.push(`${p.displayName}: account non collegato.`);
    if (limits.requiresMedia && media.length === 0) {
      problems.push(`${p.displayName} richiede almeno un media: carica un file con usocial_upload_media e passalo in mediaIds.`);
    }
    if (media.length > limits.maxMedia) {
      problems.push(`${p.displayName} accetta al massimo ${limits.maxMedia} media (ne hai ${media.length}).`);
    }
    if (limits.maxMediaByKind?.image !== undefined && images > limits.maxMediaByKind.image) {
      problems.push(`${p.displayName} accetta al massimo ${limits.maxMediaByKind.image} foto (ne hai ${images}).`);
    }
    if (limits.maxMediaByKind?.video !== undefined && videos > limits.maxMediaByKind.video) {
      problems.push(`${p.displayName} accetta al massimo ${limits.maxMediaByKind.video} video (ne hai ${videos}).`);
    }
    if (limits.noMixedMedia && images > 0 && videos > 0) {
      problems.push(`${p.displayName} non accetta foto e video nello stesso post.`);
    }
    for (const m of media) {
      if (!limits.mediaTypes.includes(kind(m))) {
        problems.push(`${p.displayName} non accetta ${kind(m) === "video" ? "video" : "immagini"} (${m.originalName}).`);
      } else if (limits.mimeTypes && !limits.mimeTypes.includes(m.mime)) {
        problems.push(`${p.displayName} non accetta ${m.mime} (${m.originalName}): ammessi ${limits.mimeTypes.join(", ")}.`);
      }
    }
    if (body.length > limits.maxChars) {
      problems.push(`${p.displayName}: testo troppo lungo (${body.length}/${limits.maxChars} caratteri).`);
    }
    const type = postTypes[name];
    if (type && limits.postTypes && !limits.postTypes.includes(type)) {
      problems.push(`${p.displayName}: tipo di post "${type}" non valido (ammessi: ${limits.postTypes.join(", ")}).`);
    }
    // TikTok: il Direct Post pretende che la privacy la scelga una persona.
    // Con postType "draft" la sceglie nell'app TikTok e qui non serve.
    if (name === "tiktok" && (type || limits.postTypes?.[0]) !== "draft" && !targetOptions.tiktok?.privacyLevel) {
      problems.push(
        'TikTok: il Direct Post richiede targetOptions.tiktok.privacyLevel (PUBLIC_TO_EVERYONE, MUTUAL_FOLLOW_FRIENDS, FOLLOWER_OF_CREATOR, SELF_ONLY). Per non sceglierla usa postTypes.tiktok = "draft".'
      );
    }
  }
  return problems;
}

/** Blocca la creazione se il post non è pubblicabile, elencando i motivi. */
async function assertPublishable(args) {
  const problems = await checkPost(args);
  if (problems.length > 0) {
    throw new Error(`Il post non è pubblicabile così:\n- ${problems.join("\n- ")}`);
  }
}

/** Schema condiviso da create/update per tipi di post e opzioni di piattaforma. */
const TARGET_PROPS = {
  accountIds: {
    type: "array",
    items: { type: "number" },
    description:
      "Su quali account pubblicare, per id (usocial_platforms → accounts). Serve quando una piattaforma ha più account collegati, es. due Pagine Facebook e un profilo Instagram: un target per account. Una piattaforma in platforms senza account scelti usa il suo primo account.",
  },
  postTypes: {
    type: "object",
    description:
      'Tipo di pubblicazione per piattaforma, es. {"tiktok":"draft","instagram":"carousel"}. Valori ammessi in usocial_platforms → limits.postTypes. TikTok: "video" (Direct Post video), "photo" (foto o carosello), "draft" (carica nelle bozze TikTok, non richiede audit né privacy).',
  },
  targetOptions: {
    type: "object",
    description:
      'Opzioni per piattaforma. Solo TikTok le usa: {"tiktok":{"privacyLevel":"PUBLIC_TO_EVERYONE","disableComment":false,"disableDuet":false,"disableStitch":false,"brandOrganic":false,"brandedContent":false}}. privacyLevel è obbligatorio per i Direct Post TikTok.',
  },
};

const TOOLS = [
  {
    name: "usocial_platforms",
    description:
      "Elenca le piattaforme social (Facebook, Instagram, Threads, TikTok, YouTube, LinkedIn) con stato di connessione e limiti: caratteri, MIME ammessi, numero massimo di media (anche per tipo) e tipi di pubblicazione validi per postTypes. Include `comments`, cioè se la piattaforma sa rispondere ai commenti e mandare messaggi privati, e `accounts` (id e nome) degli account collegati: Facebook e Instagram possono averne più d'uno, da scegliere con accountIds. Da consultare prima di creare un post o una regola di risposta automatica.",
    inputSchema: { type: "object", properties: {} },
    run: () => call("GET", "/api/platforms"),
  },
  {
    name: "usocial_list_posts",
    description: "Elenca i post dell'utente. Filtri opzionali: status (draft|scheduled|published|failed|partial), platform, q (ricerca testo).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string" },
        platform: { type: "string" },
        q: { type: "string" },
      },
    },
    run: (a) => {
      const p = new URLSearchParams();
      for (const k of ["status", "platform", "q"]) if (a[k]) p.set(k, a[k]);
      return call("GET", `/api/posts?${p}`);
    },
  },
  {
    name: "usocial_get_post",
    description: "Dettaglio di un post: testo, media, stato per ogni piattaforma, errori ed eventuale prossimo tentativo.",
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
    run: (a) => call("GET", `/api/posts/${a.id}`),
  },
  {
    name: "usocial_upload_media",
    description:
      "Carica un file locale (immagine o video) nella libreria di uSocial e ritorna il media con il suo id, da usare in mediaIds. Formati: jpg, png, gif, webp, mp4, mov, webm.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Percorso del file sul disco locale" },
        folder: { type: "string", description: "Cartella della libreria (opzionale)" },
      },
      required: ["path"],
    },
    run: (a) => uploadFile(a.path, a.folder),
  },
  {
    name: "usocial_list_media",
    description: "Elenca i media in libreria (id, nome, tipo, dimensione).",
    inputSchema: { type: "object", properties: { q: { type: "string" }, folder: { type: "string" } } },
    run: (a) => {
      const p = new URLSearchParams();
      for (const k of ["q", "folder"]) if (a[k]) p.set(k, a[k]);
      return call("GET", `/api/media?${p}`);
    },
  },
  {
    name: "usocial_create_post",
    description:
      "Crea un post. Con scheduledAt (ISO 8601) e status='scheduled' viene pubblicato automaticamente a quell'ora; con status='draft' resta bozza in uSocial. " +
      "Attenzione: status riguarda uSocial, non TikTok — per caricare il contenuto nelle BOZZE di TikTok serve postTypes.tiktok='draft'. " +
      "I limiti di piattaforma (media obbligatori, formati, numero massimo, privacy TikTok) sono verificati prima di creare: se qualcosa non torna il post non viene creato e l'errore dice cosa manca.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        hashtags: { type: "string" },
        platforms: { type: "array", items: { type: "string" } },
        mediaIds: { type: "array", items: { type: "number" } },
        scheduledAt: { type: "string", description: "Data/ora ISO 8601, es. 2026-09-01T18:30:00Z" },
        status: { type: "string", enum: ["draft", "scheduled"] },
        ...TARGET_PROPS,
      },
      required: ["body"],
    },
    run: async (a) => {
      const payload = {
        title: a.title || "",
        body: a.body,
        hashtags: a.hashtags || "",
        platforms: a.platforms || [],
        accountIds: a.accountIds || undefined,
        mediaIds: a.mediaIds || [],
        scheduledAt: a.scheduledAt || null,
        status: a.status || (a.scheduledAt ? "scheduled" : "draft"),
        postTypes: a.postTypes || undefined,
        targetOptions: a.targetOptions || undefined,
      };
      await assertPublishable({
        ...payload,
        // Gli hashtag finiscono in coda al testo al momento di pubblicare:
        // vanno contati adesso, o il limite di caratteri sfora dopo.
        body: [payload.body, payload.hashtags].filter(Boolean).join("\n\n"),
        postTypes: a.postTypes || {},
        targetOptions: a.targetOptions || {},
      });
      return call("POST", "/api/posts", payload);
    },
  },
  {
    name: "usocial_update_post",
    description: "Aggiorna un post esistente (stessi campi di usocial_create_post). I campi omessi restano invariati.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number" },
        title: { type: "string" },
        body: { type: "string" },
        hashtags: { type: "string" },
        platforms: { type: "array", items: { type: "string" } },
        mediaIds: { type: "array", items: { type: "number" } },
        scheduledAt: { type: "string" },
        status: { type: "string", enum: ["draft", "scheduled"] },
        ...TARGET_PROPS,
      },
      required: ["id"],
    },
    run: async (a) => {
      const current = await call("GET", `/api/posts/${a.id}`);
      // I tipi e le opzioni già scelti (nell'editor o in una chiamata
      // precedente) vanno conservati: un update parziale non deve azzerarli.
      const postTypes = {
        ...Object.fromEntries(current.targets.filter((t) => t.postType).map((t) => [t.platform, t.postType])),
        ...(a.postTypes || {}),
      };
      const targetOptions = {
        ...Object.fromEntries(current.targets.filter((t) => t.options).map((t) => [t.platform, t.options])),
        ...(a.targetOptions || {}),
      };
      const payload = {
        title: a.title ?? current.title,
        body: a.body ?? current.body,
        hashtags: a.hashtags ?? current.hashtags,
        platforms: a.platforms ?? current.targets.map((t) => t.platform),
        // Gli account dei target restano, tranne quelli di piattaforme tolte con `platforms`.
        accountIds:
          a.accountIds ??
          current.targets.flatMap((t) =>
            t.accountId && (!a.platforms || a.platforms.includes(t.platform)) ? [t.accountId] : []
          ),
        mediaIds: a.mediaIds ?? current.media.map((m) => m.id),
        scheduledAt: a.scheduledAt ?? current.scheduledAt,
        status: a.status ?? (current.status === "scheduled" ? "scheduled" : "draft"),
        postTypes,
        targetOptions,
      };
      await assertPublishable({
        ...payload,
        body: [payload.body, payload.hashtags].filter(Boolean).join("\n\n"),
      });
      return call("PUT", `/api/posts/${a.id}`, payload);
    },
  },
  {
    name: "usocial_publish_post",
    description: "Pubblica subito un post su tutte le piattaforme selezionate. Ritorna l'esito per piattaforma.",
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
    run: (a) => call("POST", `/api/posts/${a.id}/publish`),
  },
  {
    name: "usocial_delete_post",
    description: "Elimina un post.",
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
    run: (a) => call("DELETE", `/api/posts/${a.id}`),
  },
  {
    name: "usocial_stats",
    description:
      "Statistiche dei post pubblicati: totali, andamento giorno per giorno, confronto fra piattaforme, post migliori e peggiori e consigli ricavati dai dati. `refresh: true` rilegge prima i numeri dalle piattaforme (lento: chiama le API social); senza, risponde subito con l'ultima fotografia salvata.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "number", enum: [7, 30, 90], description: "Finestra in giorni (default 30)" },
        refresh: { type: "boolean", description: "Rilegge i numeri dalle piattaforme prima di rispondere" },
      },
    },
    run: (a) =>
      call(a.refresh ? "POST" : "GET", `/api/stats?days=${a.days || 30}`),
  },
  {
    name: "usocial_autoreply_rules",
    description:
      "Elenca le regole del risponditore automatico ai commenti e le ultime righe del registro (chi ha commentato, cosa è stato mandato, cosa è fallito).",
    inputSchema: { type: "object", properties: {} },
    run: () => call("GET", "/api/autoreply/rules"),
  },
  {
    name: "usocial_autoreply_create_rule",
    description:
      "Crea una regola del risponditore: quando un commento contiene la parola chiave, uSocial risponde pubblicamente e/o manda un messaggio privato a chi ha scritto. " +
      "⚠️ La regola nasce SPENTA se non passi enabled:true — una volta attiva scrive a persone vere, in automatico, ogni 5 minuti. " +
      "Prima di attivarla conviene provarla con usocial_autoreply_run (che di default non manda niente). " +
      "Serve almeno una fra publicReply e privateReply. Il messaggio privato funziona solo dove `comments.privateReply` è true in usocial_platforms (non su Threads e YouTube).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nome della regola, per ritrovarla" },
        keyword: { type: "string", description: 'Parola da riconoscere nel commento, es. "PAUSA". Maiuscole e minuscole sono equivalenti.' },
        matchMode: {
          type: "string",
          enum: ["word", "contains"],
          description: 'word (default) = parola intera, "PAUSA" non scatta su "pausapranzo"; contains = ovunque nel testo.',
        },
        platforms: {
          type: "array",
          items: { type: "string" },
          description: "Piattaforme su cui vale; omesso o vuoto = tutte quelle collegate.",
        },
        publicReply: { type: "string", description: "Risposta pubblica sotto al commento. {autore} diventa la menzione di chi ha scritto." },
        privateReply: { type: "string", description: "Messaggio privato. Meta lo accetta entro 7 giorni dal commento e una volta sola per commento." },
        enabled: { type: "boolean", description: "true = attiva subito (manda messaggi veri). Default false." },
      },
      required: ["keyword"],
    },
    run: (a) => call("POST", "/api/autoreply/rules", { enabled: false, ...a }),
  },
  {
    name: "usocial_autoreply_update_rule",
    description:
      "Modifica una regola esistente. I campi non passati restano come sono — compreso enabled, che quindi non si accende per sbaglio. Usa enabled:false per sospendere una regola senza cancellarla.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number" },
        name: { type: "string" },
        keyword: { type: "string" },
        matchMode: { type: "string", enum: ["word", "contains"] },
        platforms: { type: "array", items: { type: "string" } },
        publicReply: { type: "string" },
        privateReply: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["id"],
    },
    run: async (a) => {
      // Merge sul valore attuale: l'API riscrive la regola per intero, quindi
      // un aggiornamento parziale azzererebbe i campi non passati.
      const { rules } = await call("GET", "/api/autoreply/rules");
      const current = rules.find((r) => r.id === a.id);
      if (!current) throw new Error(`Regola ${a.id} non trovata.`);
      const { id, ...changes } = a;
      return call("PUT", `/api/autoreply/rules/${id}`, { ...current, ...changes });
    },
  },
  {
    name: "usocial_autoreply_delete_rule",
    description: "Elimina una regola del risponditore.",
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
    run: (a) => call("DELETE", `/api/autoreply/rules/${a.id}`),
  },
  {
    name: "usocial_autoreply_run",
    description:
      "Esegue subito un giro del risponditore sui commenti recenti. " +
      "DI DEFAULT NON MANDA NIENTE: risponde con l'anteprima di cosa verrebbe scritto e a chi (`preview`). " +
      "Per mandare davvero i messaggi serve simulate:false, e le regole devono essere attive. " +
      "Chiedi conferma all'utente prima di usare simulate:false: da lì partono commenti pubblici e messaggi privati a persone reali.",
    inputSchema: {
      type: "object",
      properties: {
        simulate: {
          type: "boolean",
          description: "true (default) = prova a vuoto, non invia nulla. false = invia davvero.",
        },
      },
    },
    run: (a) => {
      const simulate = a.simulate !== false;
      return call("POST", `/api/autoreply/run${simulate ? "?simulate=1" : ""}`);
    },
  },
  {
    name: "usocial_storage",
    description: "Spazio occupato dai media dell'utente e quota residua.",
    inputSchema: { type: "object", properties: {} },
    run: () => call("GET", "/api/storage"),
  },
];

// ---------- JSON-RPC su stdio ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { method, params } = msg;
  if (method === "initialize") {
    return {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "usocial", version: "1.0.0" },
    };
  }
  if (method === "tools/list") {
    return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
  }
  if (method === "tools/call") {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) throw new Error(`Tool sconosciuto: ${params?.name}`);
    if (!KEY) throw new Error("USOCIAL_API_KEY non impostata: crea una chiave in Impostazioni → Agenti IA.");
    const result = await tool.run(params.arguments || {});
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  }
  if (method === "ping") return {};
  throw new Error(`Metodo non supportato: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notifica (es. notifications/initialized): nessuna risposta
  try {
    send({ jsonrpc: "2.0", id: msg.id, result: await handle(msg) });
  } catch (err) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err?.message || err) } });
  }
});
