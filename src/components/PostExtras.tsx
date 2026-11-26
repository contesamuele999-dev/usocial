"use client";
/**
 * Opzioni extra di una piattaforma nell'editor: primo commento automatico e
 * copertina del reel (solo Instagram). Si salvano in `TargetOptions`.
 */
import { useEffect, useState } from "react";
import { api } from "@/lib/client";
import { useI18n } from "@/lib/i18n";
import type { MediaItem, TargetOptions } from "@/types";
import { mediaUrl } from "./MediaPicker";

export function PostExtras({
  value,
  onChange,
  firstComment,
  cover,
}: {
  value: TargetOptions;
  onChange: (next: TargetOptions) => void;
  /** Mostra il campo "primo commento". */
  firstComment: boolean;
  /** Mostra la scelta della copertina del reel. */
  cover: boolean;
}) {
  const { t } = useI18n();
  const [images, setImages] = useState<MediaItem[]>([]);
  const set = (patch: Partial<TargetOptions>) => onChange({ ...value, ...patch });

  useEffect(() => {
    if (!cover) return;
    // Instagram accetta solo JPEG anche come copertina.
    api<{ items: MediaItem[] }>("/api/media?kind=image&limit=200")
      .then((r) => setImages(r.items.filter((m) => m.mime === "image/jpeg")))
      .catch(() => {});
  }, [cover]);

  const chosen = images.find((m) => m.id === value.coverMediaId);

  return (
    <div className="mt-2 space-y-2">
      {firstComment && (
        <label className="block text-xs">
          <span className="text-gray-500">{t("editor.firstComment")}</span>
          <textarea
            className="input mt-1 min-h-14 py-1 text-xs"
            placeholder={t("editor.firstCommentHint")}
            value={value.firstComment || ""}
            onChange={(e) => set({ firstComment: e.target.value || undefined })}
          />
        </label>
      )}
      {cover && (
        <div className="space-y-1 text-xs">
          <span className="text-gray-500">{t("editor.cover")}</span>
          <select
            className="input py-1 text-xs"
            value={value.coverMediaId ?? ""}
            onChange={(e) => set({ coverMediaId: e.target.value ? Number(e.target.value) : undefined })}
          >
            <option value="">{t("editor.coverFrame")}</option>
            {images.map((m) => (
              <option key={m.id} value={m.id}>
                {m.originalName}
              </option>
            ))}
          </select>
          {chosen ? (
            <img src={mediaUrl(chosen)} alt="" className="h-20 rounded object-cover" />
          ) : (
            <label className="flex items-center gap-2">
              <span className="text-gray-500">{t("editor.coverSecond")}</span>
              <input
                type="number"
                min={0}
                step={0.5}
                className="input w-20 py-1 text-xs"
                value={value.thumbOffsetMs != null ? value.thumbOffsetMs / 1000 : ""}
                onChange={(e) =>
                  set({
                    thumbOffsetMs: e.target.value === "" ? undefined : Math.round(Number(e.target.value) * 1000),
                  })
                }
              />
            </label>
          )}
        </div>
      )}
    </div>
  );
}
