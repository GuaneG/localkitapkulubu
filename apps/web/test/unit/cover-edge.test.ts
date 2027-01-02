import assert from "node:assert/strict";
import test from "node:test";
import guard, { config } from "../../../../netlify/edge-functions/cover-cache.ts";

const cover = "/medya/ayin-kitabi/2027-01/993baf1c-f2bf-472d-9794-fcac59983111";
const request = (path: string) => new Request(new URL(path, "https://local.example"));

test("query variants redirect to the clean cover path before reaching the origin", () => {
  assert.ok(config.path.includes("/medya/ayin-kitabi/*"));
  assert.equal(guard(request(cover)), undefined);
  for (const query of ["?x=1", "?x=2&y=3", "?url=https://other.example"]) {
    const result = guard(request(cover + query));
    assert.equal(result?.status, 307);
    assert.equal(result.headers.get("location"), cover);
    assert.equal(result.headers.get("cache-control"), "no-store");
  }
});

for (const path of ["/_next/image", "/.netlify/images"]) {
  test(`${path} optimizes only static images and rejects ambiguous sources`, () => {
    assert.ok(config.path.includes(path));
    for (const file of ["club-demo.png", "goodies-demo.png"]) {
      assert.equal(guard(request(`${path}?url=%2Fimages%2F${file}&w=640&q=75`)), undefined);
    }
    for (const query of [
      `url=${cover}`, `url=${encodeURIComponent(cover)}&w=256&q=75`,
      `url=/images/club-demo.png&url=${cover}`, `url=/images/..${cover}`,
      `url=/images/%252e%252e${cover}`, "url=/images/demo.png%3Fextra", "w=256",
    ]) {
      const result = guard(request(`${path}?${query}`));
      assert.equal(result?.status, 400);
      assert.equal(result.headers.get("cache-control"), "no-store");
      assert.equal(result.body, null);
    }
  });
}
