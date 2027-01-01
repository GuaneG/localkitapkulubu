import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { normalizeCover } from "../../src/server/monthly-read/cover-image";
import { parseCoverUpload } from "../../src/server/monthly-read/contracts";

test("cover upload accepts bounded JPEG, PNG and WebP declarations", () => {
  for (const contentType of ["image/jpeg", "image/png", "image/webp"]) {
    assert.deepEqual(parseCoverUpload({ contentType, byteLength: 10_000_000 }), { contentType, byteLength: 10_000_000 });
  }
  assert.throws(() => parseCoverUpload({ contentType: "image/jpeg", byteLength: 10_000_001 }), { status: 413 });
  assert.throws(() => parseCoverUpload({ contentType: "image/webp", byteLength: 0 }), { status: 422 });
  assert.throws(() => parseCoverUpload({ contentType: "image/svg+xml", byteLength: 10 }), { status: 422 });
  assert.throws(() => parseCoverUpload({ contentType: "image/png", byteLength: 10, key: "other" }), { status: 422 });
});

test("cover processing applies EXIF orientation, preserves aspect ratio and strips metadata", async () => {
  const original = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: "navy" } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const result = await normalizeCover(original, "image/jpeg");
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.format, "webp");
  assert.equal(metadata.width, 800);
  assert.equal(metadata.height, 1600);
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.icc, undefined);
  assert.ok(result.byteLength <= 2_000_000);
});

test("cover processing accepts PNG and WebP without upscaling and rejects spoofed, corrupt and oversized input", async () => {
  const fixture = sharp({ create: { width: 24, height: 18, channels: 4, background: "transparent" } });
  const png = await fixture.clone().png().toBuffer();
  const webp = await fixture.webp().toBuffer();
  for (const [input, type] of [[png, "image/png"], [webp, "image/webp"]] as const) {
    const metadata = await sharp(await normalizeCover(input, type)).metadata();
    assert.equal(metadata.width, 24);
    assert.equal(metadata.height, 18);
    assert.equal(metadata.hasAlpha, true);
  }
  await assert.rejects(normalizeCover(png, "image/jpeg"), { status: 422 });
  await assert.rejects(normalizeCover(png.subarray(0, 20), "image/png"), { status: 422 });
  await assert.rejects(normalizeCover(Buffer.alloc(10_000_001), "image/png"), { status: 413 });
  const large = await sharp({ create: { width: 5000, height: 4001, channels: 3, background: "white" } }).png().toBuffer();
  await assert.rejects(normalizeCover(large, "image/png"), { status: 422 });
});
