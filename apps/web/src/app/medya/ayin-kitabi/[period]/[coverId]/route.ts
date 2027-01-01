import { HttpError } from "@/server/monthly-read/contracts";
import { coverResponse, getPublicCover } from "@/server/monthly-read/cover-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ period: string; coverId: string }> }) {
  let status = 404;
  try {
    const { period, coverId } = await params;
    const image = await getPublicCover(period, coverId);
    if (image) {
      const response = coverResponse(image);
      response.headers.set("Cache-Control", "public, max-age=0, must-revalidate");
      response.headers.set("Netlify-CDN-Cache-Control", "public, s-maxage=300, must-revalidate");
      return response;
    }
  } catch (error) { status = error instanceof HttpError && error.status < 500 ? 404 : 503; }
  return new Response(null, { status, headers: { "Cache-Control": "no-store", "Netlify-CDN-Cache-Control": "no-store" } });
}
