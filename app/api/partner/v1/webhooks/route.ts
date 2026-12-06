import { partnerError } from "@/lib/errors";
import { readJson, requirePartner } from "@/lib/partner-api";
import {
  deliverPartnerEventsInBackground,
  registerWebhook,
  webhookUrlProblem,
} from "@/lib/partner-webhooks";
import { registerWebhookSchema } from "@/lib/schemas";

// Etap V, karta B — partner rejestruje adres na zdarzenia.
// 201 { webhookId, secret }; sekret widać tylko w tej odpowiedzi.
export async function POST(request: Request) {
  const partner = await requirePartner(request);
  if (partner instanceof Response) return partner;
  deliverPartnerEventsInBackground();

  const parsed = registerWebhookSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return partnerError(
      "VALIDATION_ERROR",
      parsed.error.issues[0]?.message ?? "Niepoprawne dane",
    );
  }
  const problem = webhookUrlProblem(parsed.data.url);
  if (problem) return partnerError("VALIDATION_ERROR", problem);

  const webhook = await registerWebhook(partner._id, parsed.data.url);
  return Response.json(webhook, {
    status: 201,
    headers: { "Cache-Control": "no-store" },
  });
}
