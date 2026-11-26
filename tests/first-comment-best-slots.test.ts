/**
 * Primo commento (non deve mai far fallire un post già uscito) e orari
 * migliori del calendario.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "usocial-test-"));
const { postFirstComment } = await import("@/social/publisher");
const { bestSlots } = await import("@/lib/client");

type Args = Parameters<typeof postFirstComment>;
const account = { userId: 1, platform: "instagram" } as Args[1];
const target = (options: object, postType: string | null = null) =>
  ({ platform: "instagram", postType, options }) as Args[2];

describe("primo commento", () => {
  it("scrive il testo ripulito sotto il post pubblicato", async () => {
    const firstComment = vi.fn(async () => {});
    await postFirstComment({ firstComment } as unknown as Args[0], account, target({ firstComment: "  #ciao " }), "m1", 1);
    expect(firstComment).toHaveBeenCalledWith(account, "m1", "#ciao");
  });

  it("un errore della piattaforma non risale (niente retry, niente doppione)", async () => {
    const firstComment = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(
      postFirstComment({ firstComment } as unknown as Args[0], account, target({ firstComment: "x" }), "m1", 1)
    ).resolves.toBeUndefined();
  });

  it("salta storie e commenti vuoti", async () => {
    const firstComment = vi.fn(async () => {});
    const mod = { firstComment } as unknown as Args[0];
    await postFirstComment(mod, account, target({ firstComment: "x" }, "story"), "m1", 1);
    await postFirstComment(mod, account, target({ firstComment: "   " }), "m1", 1);
    expect(firstComment).not.toHaveBeenCalled();
  });
});

describe("orari migliori", () => {
  // Lunedì 2 novembre 2026 in ora locale: il test non dipende dal fuso.
  const at = (day: number, hour: number) => new Date(2026, 10, 2 + day, hour).toISOString();

  it("sceglie per ogni giorno la fascia sopra la media con almeno 2 post", () => {
    const slots = bestSlots([
      { at: at(0, 19), engagement: 50 },
      { at: at(7, 20), engagement: 70 }, // lunedì dopo, stessa fascia 18–21
      { at: at(0, 9), engagement: 5 },
      { at: at(7, 10), engagement: 5 },
      { at: at(2, 12), engagement: 100 }, // mercoledì: un solo post, ignorato
    ]);
    expect(slots.get(0)).toEqual({ from: 18, avg: 60 });
    expect(slots.has(2)).toBe(false);
  });

  it("con meno di 5 post non suggerisce nulla", () => {
    expect(bestSlots([{ at: at(0, 19), engagement: 50 }]).size).toBe(0);
  });
});
