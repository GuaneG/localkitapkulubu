"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AdminButton } from "./components/admin-button";
import { AdminNotice } from "./components/admin-notice";
import { coverContentTypes, isCoverContentType, maxCoverInputBytes } from "@/server/monthly-read/contracts";
import styles from "./admin.module.css";

type UploadTarget = { coverId: string; uploadUrl: string; expiresAt: string; uploaded: boolean };
class CoverUploadError extends Error {}

async function uploadResponse(response: Response, fallback: string) {
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new CoverUploadError(typeof body?.message === "string" ? body.message : fallback);
  return body;
}

function uploadBytes(file: File, target: UploadTarget, signal: AbortSignal, progress: (value: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const cleanup = () => signal.removeEventListener("abort", abort);
    const failed = () => {
      cleanup();
      reject(new CoverUploadError("Kapak gönderilemedi. Bağlantınızı kontrol edip yeniden deneyin."));
    };
    signal.throwIfAborted();
    xhr.open("PUT", target.uploadUrl);
    xhr.timeout = 120_000;
    xhr.setRequestHeader("Content-Type", file.type);
    xhr.setRequestHeader("If-None-Match", "*");
    xhr.upload.addEventListener("progress", (event) => {
      if (!signal.aborted && event.lengthComputable) progress(Math.round(event.loaded / event.total * 100));
    });
    xhr.onload = () => {
      cleanup();
      if ((xhr.status >= 200 && xhr.status < 300) || xhr.status === 412) resolve();
      else failed();
    };
    xhr.onerror = xhr.ontimeout = failed;
    xhr.onabort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    xhr.send(file);
  });
}

export function CoverUploadField({
  period,
  coverId,
  savedVersion,
  disabled,
  onCoverChange,
  onPendingChange,
  onPreviewChange,
}: {
  period: string;
  coverId: string | null;
  savedVersion: number | null;
  disabled: boolean;
  onCoverChange: (id: string | null) => void;
  onPendingChange: (pending: boolean) => void;
  onPreviewChange: (preview: string | null) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const target = useRef<UploadTarget | null>(null);
  const previousCover = useRef(coverId);
  const previousSavedVersion = useRef(savedVersion);
  const previewUrl = useRef<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState(0);
  const [state, setState] = useState<"idle" | "uploading" | "processing" | "ready">("idle");
  const [error, setError] = useState("");
  const [retryable, setRetryable] = useState(false);

  useEffect(() => {
    return () => {
      active.current?.abort();
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    };
  }, []);

  const clearPreview = useCallback(() => {
    target.current = null;
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = null;
    setFile(null);
    setProgress(0);
  }, []);

  useEffect(() => {
    if (previousSavedVersion.current === savedVersion) return;
    previousSavedVersion.current = savedVersion;
    previousCover.current = coverId;
    clearPreview();
    onPreviewChange(null);
    setError("");
    setState("idle");
    onPendingChange(false);
  }, [clearPreview, coverId, onPendingChange, onPreviewChange, savedVersion]);

  async function upload(nextFile: File) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setError("");
    setRetryable(true);
    try {
      let uploadTarget = target.current;
      if (!uploadTarget?.uploaded) {
        setProgress(0);
        setState("uploading");
        if (!uploadTarget || Date.parse(uploadTarget.expiresAt) <= Date.now()) {
          const response = await fetch(`/api/admin/ayin-kitabi/${period}/kapak`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contentType: nextFile.type, byteLength: nextFile.size }), cache: "no-store", signal,
          });
          const start = await uploadResponse(response, "Kapak yüklemesi başlatılamadı. Yeniden deneyin.");
          signal.throwIfAborted();
          uploadTarget = { coverId: start.coverId, uploadUrl: start.uploadUrl, expiresAt: start.expiresAt, uploaded: false };
          target.current = uploadTarget;
        }
        await uploadBytes(nextFile, uploadTarget, signal, setProgress);
        signal.throwIfAborted();
        uploadTarget = { ...uploadTarget, uploaded: true };
        target.current = uploadTarget;
      }
      setState("processing");
      const completeResponse = await fetch(`/api/admin/ayin-kitabi/${period}/kapak/${uploadTarget.coverId}/tamamla`, {
        method: "POST", cache: "no-store", signal,
      });
      signal.throwIfAborted();
      if ([404, 410, 413, 422].includes(completeResponse.status)) setRetryable(false);
      await uploadResponse(completeResponse, "Kapak hazırlanamadı. Yeniden deneyin.");
      signal.throwIfAborted();
      onCoverChange(uploadTarget.coverId);
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = null;
      onPreviewChange(null);
      onPendingChange(false);
      setProgress(100);
      setState("ready");
    } catch (cause) {
      if (!signal.aborted) {
        setError(cause instanceof CoverUploadError ? cause.message : "Kapak yüklenemedi. Bağlantınızı kontrol edip yeniden deneyin.");
        setState("idle");
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  function choose(nextFile?: File) {
    if (!nextFile || disabled || state === "uploading" || state === "processing") return;
    if (!isCoverContentType(nextFile.type)) {
      setError("JPEG, PNG veya WebP türünde bir görsel seçin.");
      return;
    }
    if (nextFile.size < 1 || nextFile.size > maxCoverInputBytes) {
      setError("Kapak dosyası 10 MB veya daha küçük olmalıdır.");
      return;
    }
    clearPreview();
    const objectUrl = URL.createObjectURL(nextFile);
    previewUrl.current = objectUrl;
    setFile(nextFile);
    onPreviewChange(objectUrl);
    onCoverChange(coverId);
    previousCover.current = coverId;
    onPendingChange(true);
    void upload(nextFile);
  }

  function cancel() {
    active.current?.abort();
    active.current = null;
    onCoverChange(previousCover.current);
    onPendingChange(false);
    clearPreview();
    onPreviewChange(null);
    setError("");
    setState("idle");
  }

  function remove() {
    clearPreview();
    onPreviewChange(null);
    setError("");
    setState("idle");
    onCoverChange(null);
    onPendingChange(false);
  }

  const transferring = state === "uploading" || state === "processing";
  const label = state === "uploading" ? "Kapak yükleniyor…" : state === "processing" ? "Kapak hazırlanıyor…" : state === "ready" ? "Kapak hazır. Taslak henüz kaydedilmedi." : file ? "Kapak işlemi tamamlanamadı." : coverId ? "Kapak seçili" : "Kapak henüz eklenmedi";

  return <fieldset className={styles.coverField} disabled={disabled}>
    <legend>Kitap kapağı</legend>
    <p id="cover-help" className={styles.caption}>Türkçe ve İngilizce için ortak. JPEG, PNG veya WebP, en fazla 10 MB.</p>
    <div className={styles.coverDrop} onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
      event.preventDefault();
      choose(event.dataTransfer.files[0]);
    }}>
      <span>{file ? file.name : "Dosyayı buraya bırakın veya seçin"}</span>
      <input hidden ref={fileInput} type="file" accept={coverContentTypes.join(",")} onChange={(event) => { choose(event.target.files?.[0]); event.currentTarget.value = ""; }} />
      <AdminButton disabled={transferring} aria-describedby="cover-help cover-status" onClick={() => fileInput.current?.click()}>{coverId ? "Kapağı değiştir" : "Kapak seç"}</AdminButton>
    </div>
    <p id="cover-status" className={styles.caption} aria-live="polite">{label}</p>
    {state === "uploading" && <progress aria-label="Kapak yükleme ilerlemesi" max={100} value={progress} />}
    {(transferring || (state === "idle" && file && error)) && <AdminButton onClick={cancel}>{transferring ? "İptal" : "Yüklemeden vazgeç"}</AdminButton>}
    {error && <AdminNotice kind="error"><p>{error}</p>{file && retryable && state === "idle" && <AdminButton onClick={() => void upload(file)}>Yeniden dene</AdminButton>}</AdminNotice>}
    {coverId && <AdminButton disabled={disabled || state === "uploading" || state === "processing"} onClick={remove}>Kapağı kaldır</AdminButton>}
  </fieldset>;
}
