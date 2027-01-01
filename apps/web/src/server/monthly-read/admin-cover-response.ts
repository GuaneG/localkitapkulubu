import "server-only";
import { authConfig } from "../auth/auth";
import { errorResponse, privateResponse, requireOrigin } from "../http";

export async function adminCoverResponse(request: Request, handle: () => Promise<Response>) {
  try {
    requireOrigin(request, authConfig().origin);
    return privateResponse(await handle());
  } catch (error) { return errorResponse(error); }
}
