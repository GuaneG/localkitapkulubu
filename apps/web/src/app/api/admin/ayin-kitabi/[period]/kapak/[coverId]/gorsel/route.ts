import { adminCoverResponse } from "@/server/monthly-read/admin-cover-response";
import { coverResponse, getAdminCover } from "@/server/monthly-read/cover-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ period: string; coverId: string }> }) {
  return adminCoverResponse(request, async () => {
    const { period, coverId } = await params;
    return coverResponse(await getAdminCover(request.headers, period, coverId));
  });
}
