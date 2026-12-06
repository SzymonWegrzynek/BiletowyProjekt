import { partnerError } from "@/lib/errors";
import { requirePartner } from "@/lib/partner-api";
import {
  deliverPartnerEventsInBackground,
  disableWebhook,
} from "@/lib/partner-webhooks";

// Etap V, karta B — wyłączenie adresu. 200 { webhookId, active: false };
// ponowne DELETE → ta sama odpowiedź; cudzy / nieistniejący adres → 404.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const partner = await requirePartner(request);
  if (partner instanceof Response) return partner;
  deliverPartnerEventsInBackground();

  const { id } = await params;
  const disabled = await disableWebhook(partner._id, id);
  if (!disabled) return partnerError("NOT_FOUND", "Nie ma takiego webhooka");
  return Response.json(disabled, { headers: { "Cache-Control": "no-store" } });
}
