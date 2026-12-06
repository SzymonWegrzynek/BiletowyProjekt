import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { partnerError } from "@/lib/errors";
import { registerTheatreTools } from "@/lib/mcp-tools";
import { authenticatePartner, findPartnerByKey } from "@/lib/partners";
import { deliverPartnerEventsInBackground } from "@/lib/partner-webhooks";
import { takePartnerSlot } from "@/lib/rate-limit";

// Etap V, karta C — serwer MCP (Streamable HTTP) dla asystentów AI.
// Klucz partnera w `Authorization: Bearer <klucz>`, jak w API partnera.
// Limit 60 żądań na minutę na klucz — wspólny licznik z /api/partner/v1.

type AuthContext = {
  http?: { authInfo?: { extra?: { partnerId?: unknown } } };
};

function partnerOf(ctx: unknown): string | undefined {
  const partnerId = (ctx as AuthContext | undefined)?.http?.authInfo?.extra
    ?.partnerId;
  return typeof partnerId === "string" ? partnerId : undefined;
}

const mcpHandler = createMcpHandler(
  (server) => registerTheatreTools(server, partnerOf),
  {
    serverInfo: { name: "kasa-teatru", version: "1.0.0" },
    instructions:
      "Kasa biletowa teatru. Szukaj spektakli (search_events), sprawdzaj wolne miejsca (get_seats), rezerwuj (reserve_seat) i sprawdzaj stan (get_reservation). Nie możesz płacić: po rezerwacji przekaż użytkownikowi paymentUrl.",
  },
);

// Partnera daje klucz z nagłówka; narzędzia dostają go w ctx.http.authInfo.
const authedHandler = withMcpAuth(
  mcpHandler,
  async (_request, bearer) => {
    const partner = await findPartnerByKey(bearer ?? null);
    if (!partner) return undefined;
    return {
      token: bearer ?? "",
      clientId: partner._id,
      scopes: [],
      extra: { partnerId: partner._id },
    };
  },
  { required: true },
);

async function handle(request: Request): Promise<Response> {
  // 401 i 429 w formacie API partnera, zanim cokolwiek trafi do MCP.
  const partner = await authenticatePartner(request);
  if (!partner) {
    return partnerError("UNAUTHORIZED", undefined, {
      "WWW-Authenticate": 'Bearer realm="kasa-teatru"',
    });
  }
  const retryAfter = await takePartnerSlot(partner._id, new Date());
  if (retryAfter !== null) {
    return partnerError(
      "RATE_LIMITED",
      "Limit 60 żądań na minutę dla tego klucza. Spróbuj ponownie za chwilę.",
      { "Retry-After": String(retryAfter) },
    );
  }
  // Karta B: każde żądanie partnera dokańcza wysyłkę zdarzeń (bez crona).
  deliverPartnerEventsInBackground();
  return authedHandler(request);
}

export { handle as GET, handle as POST, handle as DELETE };
