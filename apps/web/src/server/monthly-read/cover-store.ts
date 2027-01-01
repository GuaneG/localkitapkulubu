import "server-only";
import type { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { HttpError, maxCoverOutputBytes, type CoverContentType } from "./contracts";

const rawKey = (id: string) => `monthly-read/raw/${id}`;
const finalKey = (id: string) => `monthly-read/covers/${id}.webp`;
const storageTimeout = () => AbortSignal.timeout(7000);

export function coverStorageConfig() {
  const { R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
  if (!R2_ENDPOINT || !R2_BUCKET || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) throw new Error("Cover storage configuration is missing");
  const endpoint = new URL(R2_ENDPOINT);
  const loopback = endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && R2_BUCKET === "local-cover-test";
  const r2 = endpoint.protocol === "https:" && !endpoint.port && /^[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/.test(endpoint.hostname);
  if (!loopback && !r2) throw new Error("Invalid cover storage endpoint");
  if (endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash) throw new Error("Invalid cover storage endpoint");
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(R2_BUCKET)) throw new Error("Invalid cover storage bucket");
  return { endpoint: endpoint.origin, bucket: R2_BUCKET, credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY } };
}

function missing(error: unknown) {
  return !!error && typeof error === "object" && "$metadata" in error
    && (error.$metadata as { httpStatusCode?: number } | undefined)?.httpStatusCode === 404;
}

async function readSized(body: Readable | undefined, size: number, invalid: () => Error): Promise<Buffer> {
  if (!body) throw invalid();
  let total = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of body) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.byteLength;
      if (total > size) throw invalid();
      chunks.push(bytes);
    }
    if (total !== size) throw invalid();
    return Buffer.concat(chunks, total);
  } finally { body.destroy(); }
}

function canonicalSize(data: { ContentLength?: number; ContentType?: string; Metadata?: Record<string, string> }, id: string) {
  if (data.ContentType !== "image/webp" || data.Metadata?.["write-id"] !== id || !data.ContentLength || data.ContentLength > maxCoverOutputBytes) {
    throw new Error("Invalid stored cover metadata");
  }
  return data.ContentLength;
}

let store: ReturnType<typeof createCoverStore> | undefined;
export function getCoverStore() { return store ??= createCoverStore(); }

function createCoverStore() {
  const { endpoint, bucket: Bucket, credentials } = coverStorageConfig();
  const client = new S3Client({ endpoint, credentials, region: "auto", forcePathStyle: true, maxAttempts: 1, requestChecksumCalculation: "WHEN_REQUIRED" });

  async function hasCover(id: string) {
    try {
      const result = await client.send(new HeadObjectCommand({ Bucket, Key: finalKey(id) }), { abortSignal: storageTimeout() });
      canonicalSize(result, id);
      return true;
    } catch (error) { if (missing(error)) return false; throw error; }
  }

  return {
    signUpload(id: string, contentType: CoverContentType, byteLength: number) {
      return getSignedUrl(client, new PutObjectCommand({ Bucket, Key: rawKey(id), ContentType: contentType, ContentLength: byteLength, IfNoneMatch: "*" }), {
        expiresIn: 300, signableHeaders: new Set(["content-type", "content-length", "if-none-match"]),
      });
    },
    async readRaw(id: string, contentType: CoverContentType, byteLength: number) {
      let result;
      try {
        result = await client.send(new GetObjectCommand({ Bucket, Key: rawKey(id) }), { abortSignal: storageTimeout() });
      } catch (error) {
        if (missing(error)) throw new HttpError(409, "Yükleme henüz ulaşmadı. Aynı kapakla yeniden deneyin.");
        throw error;
      }
      const body = result.Body as Readable | undefined;
      const invalid = () => new HttpError(422, "Dosyanın boyutu veya türü değişti. Kapağı yeniden seçin.");
      if (result.ContentLength !== byteLength || result.ContentType !== contentType) { body?.destroy(); throw invalid(); }
      return readSized(body, byteLength, invalid);
    },
    async writeCover(id: string, bytes: Buffer) {
      try {
        await client.send(new PutObjectCommand({ Bucket, Key: finalKey(id), Body: bytes, ContentType: "image/webp", ContentLength: bytes.byteLength, IfNoneMatch: "*", Metadata: { "write-id": id } }), { abortSignal: storageTimeout() });
      } catch (error) { if (!await hasCover(id)) throw error; }
    },
    hasCover,
    async readCover(id: string) {
      const result = await client.send(new GetObjectCommand({ Bucket, Key: finalKey(id) }), { abortSignal: storageTimeout() });
      const body = result.Body as Readable | undefined;
      let size: number;
      try { size = canonicalSize(result, id); }
      catch (error) { body?.destroy(); throw error; }
      return readSized(body, size, () => new Error("Invalid cover response size"));
    },
    async deleteCover(id: string) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: finalKey(id) }), { abortSignal: storageTimeout() });
    },
    close() { client.destroy(); },
  };
}
