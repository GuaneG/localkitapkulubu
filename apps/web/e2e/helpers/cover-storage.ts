import { once } from "node:events";
import { createServer } from "node:http";

type Stored = { bytes: Buffer; type: string; writeId?: string };
type Upload = { length: string | undefined; type: string | undefined; condition: string | undefined; signed: string | null };

export async function coverStorage(endpoint: URL, appOrigin: string) {
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port) {
    throw new Error("Cover acceptance requires the isolated loopback S3 endpoint");
  }
  const objects = new Map<string, Stored>();
  const uploads: Upload[] = [];
  let preflights = 0;
  let writeFailures = 0;
  let headFailures = 0;
  let lostRawResponses = 0;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", endpoint);
      const key = url.pathname;
      if (!/^\/local-cover-test\/monthly-read\/(?:raw\/[0-9a-f-]+|covers\/[0-9a-f-]+\.webp)$/.test(key)) {
        response.writeHead(404).end();
        return;
      }
      const existing = objects.get(key);
      if (request.headers.origin === appOrigin) response.setHeader("Access-Control-Allow-Origin", appOrigin);
      if (request.method === "OPTIONS") {
        if (request.headers.origin !== appOrigin || request.headers["access-control-request-method"] !== "PUT") {
          response.writeHead(403).end();
          return;
        }
        preflights++;
        response.writeHead(204, { "Access-Control-Allow-Methods": "PUT", "Access-Control-Allow-Headers": "Content-Type, If-None-Match" }).end();
      } else if (request.method === "PUT") {
        const raw = key.includes("/raw/");
        if (raw) {
          const signed = url.searchParams.get("X-Amz-SignedHeaders");
          uploads.push({ length: request.headers["content-length"], type: request.headers["content-type"], condition: request.headers["if-none-match"], signed });
          if (request.headers.origin !== appOrigin || signed !== "content-length;content-type;host;if-none-match" || request.headers["if-none-match"] !== "*" || !url.searchParams.has("X-Amz-Signature")) {
            response.writeHead(403).end();
            return;
          }
        } else if (writeFailures > 0) {
          writeFailures--;
          response.writeHead(503).end();
          return;
        }
        if (existing && request.headers["if-none-match"] === "*") { response.writeHead(412).end(); return; }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        if (String(bytes.byteLength) !== request.headers["content-length"]) { response.writeHead(400).end(); return; }
        objects.set(key, { bytes, type: request.headers["content-type"] ?? "", writeId: request.headers["x-amz-meta-write-id"] as string | undefined });
        // The object committed, but an intermediary reports an unsuccessful response.
        if (raw && lostRawResponses > 0) { lostRawResponses--; response.writeHead(503).end(); return; }
        response.writeHead(200).end();
      } else if (request.method === "HEAD" || request.method === "GET") {
        if (request.method === "HEAD" && headFailures > 0) { headFailures--; response.writeHead(503).end(); return; }
        if (!existing) { response.writeHead(404).end(); return; }
        response.setHeader("Content-Type", existing.type);
        response.setHeader("Content-Length", existing.bytes.byteLength);
        if (existing.writeId) response.setHeader("x-amz-meta-write-id", existing.writeId);
        response.writeHead(200).end(request.method === "GET" ? existing.bytes : undefined);
      } else {
        response.writeHead(405).end();
      }
    } catch { if (!response.headersSent) response.writeHead(500); response.end(); }
  });
  server.listen(Number(endpoint.port), endpoint.hostname);
  await once(server, "listening");
  return {
    uploads,
    get preflights() { return preflights; },
    get pendingHeadFailures() { return headFailures; },
    failNextCanonicalWrite() { writeFailures++; },
    failNextHead() { headFailures++; },
    clearHeadFailures() { headFailures = 0; },
    loseNextRawResponse() { lostRawResponses++; },
    close() { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}
