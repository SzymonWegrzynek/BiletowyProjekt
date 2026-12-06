import { apiError } from "@/lib/errors";
import { clientIp, takeReservationSlot } from "@/lib/rate-limit";
import { createReservation } from "@/lib/reservation-service";
import { createReservationSchema } from "@/lib/schemas";

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const parsed = createReservationSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("VALIDATION_ERROR", parsed.error.issues[0]?.message);
  }

  // Limit po walidacji (ta nie dotyka bazy), a przed jakimkolwiek zapytaniem
  // o spektakl czy miejsce — nadmiar ruchu odpada najtaniej, jak się da.
  const now = new Date();
  const retryAfter = await takeReservationSlot(clientIp(request), now);
  if (retryAfter !== null) {
    return apiError("RATE_LIMITED", undefined, {
      "Retry-After": String(retryAfter),
    });
  }

  // Etap V: ta sama logika co API partnera i MCP (lib/reservation-service.ts).
  const result = await createReservation(parsed.data, now);
  if (!result.ok) return apiError(result.code, result.message);

  const { reservation } = result;
  return Response.json(
    {
      reservationId: reservation.reservationId,
      expiresAt: reservation.expiresAt.toISOString(),
      amount: reservation.amount,
    },
    { status: result.created ? 201 : 200 },
  );
}
