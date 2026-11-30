import { ObjectId } from "mongodb";
import { waitlistCollection } from "@/lib/db";
import { apiError } from "@/lib/errors";
import { waitlistIdSchema } from "@/lib/waitlist";
import {
  advanceWaitlistQuietly,
  leaveWaitlist,
  waitlistPosition,
} from "@/lib/waitlist-queue";

const headers = { "Cache-Control": "no-store" };
type Context = { params: Promise<{ id: string }> };
const missing = () => apiError("NOT_FOUND", "Nie ma takiego zapisu", headers);

export async function GET(_request: Request, { params }: Context) {
  const { id } = await params;
  if (!waitlistIdSchema.safeParse(id).success) return missing();
  const collection = waitlistCollection();
  const _id = new ObjectId(id);
  const before = await collection.findOne({ _id });
  if (!before) return missing();
  await advanceWaitlistQuietly(before.eventId);
  const entry = await collection.findOne({ _id });
  if (!entry) return missing();
  return Response.json(
    {
      status: entry.status,
      position: await waitlistPosition(entry),
      ...(["offered", "done"].includes(entry.status) && entry.reservationId
        ? { reservationId: entry.reservationId }
        : {}),
      ...(entry.status === "offered"
        ? {
            offerExpiresAt: entry.offerExpiresAt?.toISOString(),
            seatId: entry.seatId,
          }
        : {}),
    },
    { headers },
  );
}

export async function DELETE(_request: Request, { params }: Context) {
  const { id } = await params;
  if (!waitlistIdSchema.safeParse(id).success) return missing();
  const entry = await waitlistCollection().findOne({ _id: new ObjectId(id) });
  if (!entry) return missing();
  const status = await leaveWaitlist(id);
  if (!status) return missing();
  if (status === "done")
    return apiError(
      "ALREADY_PAID",
      "Oferta jest już opłacona. Bilet pozostaje ważny.",
      headers,
    );
  if (status === "waiting" || status === "offered")
    return apiError(
      "RESERVATION_UNAVAILABLE",
      "Nie udało się wypisać. Spróbuj ponownie.",
      { ...headers, "Retry-After": "1" },
    );
  await advanceWaitlistQuietly(entry.eventId);
  return Response.json({ status, position: 0 }, { headers });
}
