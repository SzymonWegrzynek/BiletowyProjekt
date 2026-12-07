import { listEvents } from "@/lib/event-view";
import { requirePartner } from "@/lib/partner-api";
import { deliverPartnerEventsInBackground } from "@/lib/partner-webhooks";

// Etap V, karta A — repertuar dla partnera: to samo co GET /api/events.
export async function GET(request: Request) {
  const partner = await requirePartner(request);
  if (partner instanceof Response) return partner;
  deliverPartnerEventsInBackground();
  return Response.json(await listEvents());
}
