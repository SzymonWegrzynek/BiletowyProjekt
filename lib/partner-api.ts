import { partnerError } from "@/lib/errors";
import { authenticatePartner, type AuthenticatedPartner } from "@/lib/partners";
import { takePartnerSlot } from "@/lib/rate-limit";

// Etap V — wejście do /api/partner/v1: klucz (401) i limit 60/min (429),
// w formacie błędów partnera. Ten sam porządek co w /api/mcp: limit liczony
// dopiero po uwierzytelnieniu, więc zły klucz nie zużywa limitu partnera.
export async function requirePartner(
  request: Request,
  now = new Date(),
): Promise<AuthenticatedPartner | Response> {
  const partner = await authenticatePartner(request);
  if (!partner) {
    return partnerError("UNAUTHORIZED", undefined, {
      "WWW-Authenticate": 'Bearer realm="kasa-teatru"',
    });
  }
  const retryAfter = await takePartnerSlot(partner._id, now);
  if (retryAfter !== null) {
    return partnerError(
      "RATE_LIMITED",
      "Limit 60 żądań na minutę dla tego klucza. Spróbuj ponownie za chwilę.",
      { "Retry-After": String(retryAfter) },
    );
  }
  return partner;
}

// Body JSON albo undefined (zły JSON → walidacja zod zwróci 400).
export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}
