import { partnerError } from "@/lib/errors";
import { requirePartner } from "@/lib/partner-api";
import { deliverPartnerEventsInBackground } from "@/lib/partner-webhooks";
import { confirmPartnerSale } from "@/lib/reservation-service";

// Etap V, karta A — partner potwierdza sprzedaż swojej rezerwacji (bez
// płatności Stripe, rozliczenie miesięczne) → { code }. Ponowienie oddaje
// ten sam kod. Zdarzenie ticket.purchased idzie do partnera w tle.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const now = new Date();
  const partner = await requirePartner(request, now);
  if (partner instanceof Response) return partner;

  const { id } = await params;
  const result = await confirmPartnerSale(partner._id, id, now);
  // Po zapisie biletu i zdarzenia: wysyłka ticket.purchased po odpowiedzi.
  deliverPartnerEventsInBackground();
  if (!result.ok) return partnerError(result.code, result.message);
  return Response.json(
    { code: result.code },
    { headers: { "Cache-Control": "no-store" } },
  );
}
