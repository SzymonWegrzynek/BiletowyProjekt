import { partnerError } from "@/lib/errors";
import { readEventView } from "@/lib/event-view";
import { requirePartner } from "@/lib/partner-api";

// Etap V, karta A — widownia dla partnera: to samo co GET /api/events/:id
// ({ event, takenSeats, soldOut }), błędy w formacie partnera.
// Wysyłkę zdarzeń w tle uruchamia readEventView().
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const partner = await requirePartner(request);
  if (partner instanceof Response) return partner;
  const { id } = await params;
  const view = await readEventView(id);
  if (!view) return partnerError("NOT_FOUND", "Nie ma takiego spektaklu");
  return Response.json(view);
}
