/**
 * /api/accounts/:platform
 * POST   — verifica il token dell'account dell'utente (chiama l'API della piattaforma)
 * DELETE — disconnette l'account (rimuove i token dal DB)
 * Con ?id=N agiscono su quell'account (una delle Pagine Facebook); senza, sul
 * primo (POST) o su tutti quelli della piattaforma (DELETE).
 */
import { NextResponse } from "next/server";
import { AppError, NotFoundError } from "@/lib/errors";
import { withUser } from "@/lib/api";
import { deleteAccount, getAccount, getAccountById } from "@/lib/repo";
import { getModule } from "@/social/registry";
import { PLATFORMS, type Platform } from "@/types";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ platform: string }> };

function parsePlatform(p: string): Platform {
  if (!PLATFORMS.includes(p as Platform)) throw new AppError(`Piattaforma sconosciuta: ${p}`);
  return p as Platform;
}

function accountId(req: Request): number | undefined {
  const id = Number(new URL(req.url).searchParams.get("id"));
  return id > 0 ? id : undefined;
}

export const POST = withUser<Ctx>("accounts", async (req, { params }, user) => {
  const platform = parsePlatform((await params).platform);
  const id = accountId(req);
  const account = id ? getAccountById(user.id, id) : getAccount(user.id, platform);
  if (!account || account.platform !== platform) throw new NotFoundError("Account non connesso");
  const result = await getModule(platform).verifyToken(account);
  return NextResponse.json(result);
});

export const DELETE = withUser<Ctx>("accounts", async (req, { params }, user) => {
  const platform = parsePlatform((await params).platform);
  if (!deleteAccount(user.id, platform, accountId(req))) throw new NotFoundError("Account non connesso");
  logger.info(platform, "Account disconnesso", undefined, user.id);
  return NextResponse.json({ ok: true });
});
