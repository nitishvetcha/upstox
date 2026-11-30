export const dynamic = "force-dynamic";

import { handleSwingCheck } from "./swingCheckHandler.ts";

export async function POST(request: Request): Promise<Response> {
  return handleSwingCheck(request);
}
