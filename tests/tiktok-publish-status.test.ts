/**
 * Esito dei video TikTok: finito l'upload, TikTok può ancora rifiutare il video
 * o tenerlo fermo in elaborazione. Il target non va segnato "pubblicato" prima
 * della conferma, e un esito incerto non va ritentato da solo (doppione).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "@/types";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usocial-tiktok-"));
process.env.DATA_DIR = dir;
const file = path.join(dir, "v.mp4");
fs.writeFileSync(file, "video");

const { tiktokModule } = await import("@/social/tiktok");
const { PublishUnconfirmedError } = await import("@/social/types");
const { getModule } = await import("@/social/registry");
const { publishPost } = await import("@/social/publisher");
const { getDb } = await import("@/lib/db");
const repo = await import("@/lib/repo");

const account = { accessToken: "t", scopes: "video.publish,video.upload" } as unknown as Account;

/** Pubblica un video; `statuses` sono le risposte successive, l'ultima si ripete. */
function publishVideo(statuses: (Record<string, string> | Error)[], postType: "video" | "draft" = "video") {
  let polls = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/init/")) {
      return Response.json({ data: { publish_id: "p1", upload_url: "https://up.test/x" }, error: { code: "ok" } });
    }
    if (url.includes("/status/fetch/")) {
      const s = statuses[Math.min(polls++, statuses.length - 1)];
      if (s instanceof Error) throw s;
      return Response.json({ data: s, error: { code: "ok" } });
    }
    return new Response(null, { status: 201 });
  });
  const result = tiktokModule
    .publish(
      {
        title: "",
        body: "ciao",
        media: [{ path: file, mime: "video/mp4", size: 5, url: "", kind: "video" }],
        postType,
        options: { privacyLevel: "PUBLIC_TO_EVERYONE" },
      },
      account
    )
    .catch((e: Error) => e);
  return { result, polls: () => polls };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("esito dei video TikTok", () => {
  it("aspetta la conferma prima di dirsi pubblicato", async () => {
    const { result, polls } = publishVideo([{ status: "PROCESSING_UPLOAD" }, { status: "PUBLISH_COMPLETE" }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ externalId: "p1" });
    expect(polls()).toBe(2);
  });

  it("aspetta anche la consegna delle bozze", async () => {
    const { result, polls } = publishVideo([{ status: "PROCESSING_UPLOAD" }, { status: "SEND_TO_USER_INBOX" }], "draft");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ externalId: "p1" });
    expect(polls()).toBe(2);
  });

  it("riporta il rifiuto di TikTok come errore ritentabile", async () => {
    const { result } = publishVideo([{ status: "FAILED", fail_reason: "internal" }]);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await result;
    expect(String(err)).toContain("internal");
    expect(err).not.toBeInstanceOf(PublishUnconfirmedError);
  });

  it("un video fermo in elaborazione è un esito non confermato", async () => {
    const { result } = publishVideo([{ status: "PROCESSING_UPLOAD" }]);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const err = await result;
    expect(err).toBeInstanceOf(PublishUnconfirmedError);
    expect(String(err)).toContain("PROCESSING_UPLOAD");
  });

  it("un errore di rete durante l'attesa non fa fallire il post", async () => {
    const { result } = publishVideo([new Error("fetch failed"), { status: "PUBLISH_COMPLETE" }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ externalId: "p1" });
  });
});

describe("nuovi tentativi", () => {
  async function publishFailingWith(err: Error) {
    const db = getDb();
    db.prepare("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (1, 'a@x.it', 'x')").run();
    repo.saveAccount({
      userId: 1,
      platform: "facebook",
      accountName: "P",
      accountId: "fb",
      accessToken: "t",
      refreshToken: null,
      expiresAt: null,
      scopes: "",
      connectedAt: "",
      meta: JSON.stringify({ pageId: "p", pageToken: "t" }),
    });
    const post = repo.createPost(1, {
      title: "",
      body: "x",
      hashtags: "",
      scheduledAt: null,
      status: "draft",
      platforms: ["facebook"],
      mediaIds: [],
    });
    vi.spyOn(getModule("facebook"), "publish").mockRejectedValue(err);
    return (await publishPost(post.id))!.targets[0];
  }

  it("non ritenta un esito non confermato", async () => {
    const target = await publishFailingWith(new PublishUnconfirmedError("boh"));
    expect(target).toMatchObject({ status: "failed", error: "boh", nextRetryAt: null });
  });

  it("ritenta un errore normale", async () => {
    const target = await publishFailingWith(new Error("no"));
    expect(target.status).toBe("failed");
    expect(target.nextRetryAt).not.toBeNull();
  });
});
