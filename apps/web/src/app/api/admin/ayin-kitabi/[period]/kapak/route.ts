import { readJson } from "@/server/http";
import { adminCoverResponse } from "@/server/monthly-read/admin-cover-response";
import { startAdminCoverUpload } from "@/server/monthly-read/cover-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ period: string }> }) {
  return adminCoverResponse(request, async () => {
    const { period } = await params;
    return Response.json(await startAdminCoverUpload(request.headers, period, await readJson(request)), { status: 201 });
  });
}
