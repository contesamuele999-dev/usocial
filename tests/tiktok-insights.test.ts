/**
 * Gli id TikTok sono int64 a 19 cifre e lo stato della pubblicazione li manda
 * come numeri: letti con un JSON.parse normale perdono le ultime cifre, e
 * `video/query` risponde "nessun video" per ogni post.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { tiktokModule } from "@/social/tiktok";
import type { Account } from "@/types";

const VIDEO_ID = "7580123456789012345";
const account = { accessToken: "test", scopes: "video.list" } as unknown as Account;

afterEach(() => vi.unstubAllGlobals());

describe("statistiche TikTok", () => {
  it("chiede il video con l'id esatto, senza arrotondarlo", async () => {
    let asked: unknown;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/status/fetch/")) {
        return new Response(
          `{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[${VIDEO_ID}]},"error":{"code":"ok"}}`
        );
      }
      asked = JSON.parse(String(init.body)).filters.video_ids;
      return new Response(
        '{"data":{"videos":[{"view_count":42,"like_count":3,"comment_count":0,"share_count":1}]},"error":{"code":"ok"}}'
      );
    });

    const metrics = await tiktokModule.insights!(account, "v_pub_file~v2-1.123");
    expect(asked).toEqual([VIDEO_ID]);
    // I numeri normali devono restare numeri.
    expect(metrics.views).toBe(42);
  });
});
