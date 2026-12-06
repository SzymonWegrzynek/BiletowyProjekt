import { timingSafeEqual } from "node:crypto";
import { deliverPartnerEvents } from "@/lib/partner-webhooks";

// Etap V, karta B — zapas dla wyzwalaczy w żądaniach: Vercel Cron (darmowy
// plan: raz dziennie, vercel.json) dokańcza wygaśnięcia i ponowienia, gdy
// przez dłuższy czas nikt nie korzystał z systemu. Vercel wysyła nagłówek
// `Authorization: Bearer <CRON_SECRET>`; bez sekretu endpoint jest zamknięty.
const CRON_BATCH = 50;

export const dynamic = "force-dynamic";

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function GET(request: Request) {
  if (!authorized(request)) {
    return Response.json(
      { error: { code: "UNAUTHORIZED", message: "Brak dostępu" } },
      { status: 401 },
    );
  }
  const report = await deliverPartnerEvents({ limit: CRON_BATCH });
  return Response.json(report, { headers: { "Cache-Control": "no-store" } });
}
