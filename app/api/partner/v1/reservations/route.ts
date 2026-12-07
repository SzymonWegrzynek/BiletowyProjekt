import { partnerError } from "@/lib/errors";
import { requirePartner } from "@/lib/partner-api";
import {
  idempotencyKeyProblem,
  requestFingerprint,
  withIdempotency,
} from "@/lib/partner-idempotency";
import { deliverPartnerEventsInBackground } from "@/lib/partner-webhooks";
import { createReservation } from "@/lib/reservation-service";
import { createReservationSchema } from "@/lib/schemas";

// Etap V, karta A — partner rezerwuje miejsce dla swojego klienta.
// Ta sama logika co publiczny POST /api/reservations (createReservation),
// z partnerId i kanałem "partner"; opcjonalnie Idempotency-Key.
export async function POST(request: Request) {
  const now = new Date();
  const partner = await requirePartner(request, now);
  if (partner instanceof Response) return partner;
  deliverPartnerEventsInBackground();

  const rawBody = await request.text();
  const run = async (): Promise<Response> => {
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = undefined;
    }
    const parsed = createReservationSchema.safeParse(body);
    if (!parsed.success) {
      return partnerError(
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Niepoprawne dane",
      );
    }
    const result = await createReservation(parsed.data, now, {
      partnerId: partner._id,
      channel: "partner",
    });
    if (!result.ok) return partnerError(result.code, result.message);
    const { reservation } = result;
    return Response.json(
      {
        reservationId: reservation.reservationId,
        expiresAt: reservation.expiresAt.toISOString(),
      },
      {
        status: result.created ? 201 : 200,
        headers: { "Cache-Control": "no-store" },
      },
    );
  };

  const key = request.headers.get("idempotency-key");
  if (key === null) return run();
  const problem = idempotencyKeyProblem(key);
  if (problem) return partnerError("VALIDATION_ERROR", problem);
  return withIdempotency(
    partner._id,
    key,
    requestFingerprint("POST /api/partner/v1/reservations", rawBody),
    now,
    run,
  );
}
