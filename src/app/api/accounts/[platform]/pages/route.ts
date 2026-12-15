/**
 * /api/accounts/:platform/pages — solo Facebook e Instagram.
 * GET — Pagine (o account Instagram) concesse al login, con quelle collegate
 * PUT — { pageIds } collega esattamente queste Pagine, un account ciascuna
 *
 * Il consenso Meta è uno solo e contiene tutte le Pagine concesse: qui
 * l'utente spunta quali usare, e può pubblicare su tutte insieme.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { withUser } from "@/lib/api";
import { logger } from "@/lib/logger";
import { listPages, setPages } from "@/social/meta-pages";
import type { Platform } from "@/types";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ platform: string }> };

export const GET = withUser<Ctx>("accounts", async (_req, { params }, user) => {
  return NextResponse.json(await listPages(user.id, (await params).platform as Platform));
});

export const PUT = withUser<Ctx>("accounts", async (req, { params }, user) => {
  const { pageIds } = z.object({ pageIds: z.array(z.string()).min(1) }).parse(await req.json());
  const platform = (await params).platform as Platform;
  const accounts = await setPages(user.id, platform, pageIds);
  const names = accounts.map((a) => a.accountName);
  logger.info(platform, `Pagine collegate: ${names.join(", ")}`, undefined, user.id);
  return NextResponse.json({ ok: true, accounts: names });
});
