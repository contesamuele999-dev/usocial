/**
 * GET /api/platforms — elenco piattaforme con limiti e stato connessione
 * per l'utente loggato.
 */
import { NextResponse } from "next/server";
import { withUser } from "@/lib/api";
import { getModule, platformInfo } from "@/social/registry";
import { listAccounts } from "@/lib/repo";

export const dynamic = "force-dynamic";

export const GET = withUser("platforms", async (_req, _ctx, user) => {
  const all = listAccounts(user.id);
  const info = platformInfo().map((p) => {
    const mine = all.filter((a) => a.platform === p.platform);
    const account = mine[0];
    const mod = getModule(p.platform);
    return {
      ...p,
      connected: !!account,
      accountName: mine.map((a) => a.accountName).join(", ") || null,
      /** Account collegati: più d'uno quando si pubblica su più Pagine o profili. */
      accounts: mine.map((a) => ({ id: a.id!, name: a.accountName })),
      expiresAt: account?.expiresAt || null,
      /**
       * true = lo scheduler rinnova il token da solo prima della scadenza,
       * quindi si può programmare un post anche a mesi di distanza.
       */
      /** true = l'editor offre il campo "primo commento". */
      firstComment: !!mod.firstComment,
      autoRenew: !!account && !!mod.refresh && (!!account.refreshToken || p.platform === "facebook" || p.platform === "instagram"),
    };
  });
  return NextResponse.json(info);
});
