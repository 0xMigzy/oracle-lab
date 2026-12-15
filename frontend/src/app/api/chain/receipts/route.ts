import { json } from "@/lib/auth";
import { ChainError, chainHistory } from "@/lib/chain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return json(await chainHistory());
  } catch (error) {
    if (error instanceof ChainError) return json({ error: error.message }, error.status);
    return json({ error: "On-chain history could not be read." }, 502);
  }
}
