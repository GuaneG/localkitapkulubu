export const config = {
  path: ["/medya/ayin-kitabi/*", "/_next/image", "/_next/image/", "/.netlify/images", "/.netlify/images/"],
};

// Run before the edge cache. Returning undefined lets Netlify serve the request normally.
export default function guard(request: Request): Response | undefined {
  const { pathname, search, searchParams } = new URL(request.url);
  if (pathname.startsWith("/medya/ayin-kitabi/")) {
    if (!search) return;
    return new Response(null, {
      status: 307,
      headers: { "Location": pathname, "Cache-Control": "no-store" },
    });
  }

  // Netlify's Image CDN can serve both paths without consulting Next's localPatterns.
  const sources = searchParams.getAll("url");
  if (sources.length === 1 && /^\/images\/(?:[\w-]+\/)*[\w-][\w.-]*\.(?:png|jpe?g|webp|gif|avif)$/i.test(sources[0])) return;
  return new Response(null, { status: 400, headers: { "Cache-Control": "no-store" } });
}
