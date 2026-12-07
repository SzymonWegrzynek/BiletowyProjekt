import { partnerError } from "@/lib/errors";
import { requirePartner } from "@/lib/partner-api";
import { deliverPartnerEventsInBackground } from "@/lib/partner-webhooks";
import { findPartnerReservation } from "@/lib/reservation-service";

// Etap V, karta A — stan rezerwacji partnera: { status, expiresAt, code? }.
// Cudza, publiczna albo nieistniejąca → 404 (nie zdradzamy, że istnieje).
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const now = new Date();
  const partner = await requirePartner(request, now);
  if (partner instanceof Response) return partner;
  deliverPartnerEventsInBackground();

  const { id } = await params;
  const view = await findPartnerReservation(partner._id, id, now);
  if (!view) return partnerError("NOT_FOUND", "Nie ma takiej rezerwacji");
  return Response.json(view, { headers: { "Cache-Control": "no-store" } });
}
