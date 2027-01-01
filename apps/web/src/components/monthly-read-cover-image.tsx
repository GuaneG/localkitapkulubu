"use client";

import { useEffect, useState, type ReactNode } from "react";
import styles from "./monthly-read.module.css";

type CoverImageProps = {
  src?: string;
  localPreview?: string;
  coverId?: string;
  period?: string;
  fallback?: ReactNode;
};

export function MonthlyReadCoverImage({ src, localPreview, coverId, period, fallback }: CoverImageProps) {
  const [privateSrc, setPrivateSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!coverId || !period || src || localPreview) return;

    const controller = new AbortController();
    let objectUrl: string | null = null;
    void fetch(`/api/admin/ayin-kitabi/${period}/kapak/${coverId}/gorsel`, {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error("Kapak yüklenemedi.");
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setPrivateSrc(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setPrivateSrc(null);
        setFailed(true);
      }
    });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [coverId, localPreview, period, src]);

  const imageSrc = localPreview ?? src ?? privateSrc;
  if (failed) return fallback ?? <span className={styles.coverLoading} role="status">Kapak yüklenemedi.</span>;
  if (!imageSrc) return <span className={styles.coverLoading} role="status">Kapak yükleniyor…</span>;
  // The server already normalizes the WebP. Use the same URL for delivery and cache policy.
  // eslint-disable-next-line @next/next/no-img-element
  return <img className={styles.coverImage} src={imageSrc} width={1600} height={2400} loading="lazy" decoding="async" alt="" onError={() => setFailed(true)} />;
}
