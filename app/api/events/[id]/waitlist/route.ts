import { MongoServerError, ObjectId } from "mongodb";
import {
  eventsCollection,
  getClient,
  reservationsCollection,
  waitlistCollection,
} from "@/lib/db";
import { apiError } from "@/lib/errors";
import { clientIp, takeWaitlistSlot } from "@/lib/rate-limit";
import { activeReservationFilter } from "@/lib/reservation";
import type { WaitlistEntry } from "@/lib/schemas";
import { eventSeats, joinWaitlistSchema } from "@/lib/waitlist";
import { advanceWaitlistQuietly, waitlistPosition } from "@/lib/waitlist-queue";

class NotSoldOut extends Error {}
const headers = { "Cache-Control": "no-store" };

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!id.trim() || id.length > 100)
    return apiError("NOT_FOUND", "Nie ma takiego spektaklu", headers);
  const parsed = joinWaitlistSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success)
    return apiError(
      "VALIDATION_ERROR",
      parsed.error.issues[0]?.message,
      headers,
    );
  const retryAfter = await takeWaitlistSlot(clientIp(request), new Date());
  if (retryAfter !== null)
    return apiError(
      "RATE_LIMITED",
      "Za dużo prób zapisu. Spróbuj ponownie za chwilę.",
      { ...headers, "Retry-After": String(retryAfter) },
    );
  const event = await eventsCollection().findOne({ _id: id });
  if (!event) return apiError("NOT_FOUND", "Nie ma takiego spektaklu", headers);
  await advanceWaitlistQuietly(id);
  const filter = {
    eventId: id,
    email: parsed.data.email.toLowerCase(),
    status: { $in: ["waiting", "offered"] as WaitlistEntry["status"][] },
  };
  const collection = waitlistCollection();
  let result: { entry: WaitlistEntry; created: boolean };
  try {
    result = await getClient().withSession((session) =>
      session.withTransaction(async () => {
        // Retry aktywnego zapisu działa także, gdy zmieniła się dostępność.
        // O jednym wpisie rozstrzyga atomowy upsert i unikalny indeks, nie ten odczyt.
        const existing = await collection.findOne(filter, { session });
        if (existing) return { entry: existing, created: false };
        const now = new Date();
        const taken = await reservationsCollection()
          .find(
            { eventId: id, ...activeReservationFilter(now) },
            { session, projection: { seatId: 1 } },
          )
          .toArray();
        if (
          !eventSeats(event).every((seat) =>
            taken.some((r) => r.seatId === seat),
          )
        )
          throw new NotSoldOut();
        const entry: WaitlistEntry = {
          _id: new ObjectId(),
          eventId: id,
          ...parsed.data,
          email: filter.email,
          status: "waiting",
          joinedAt: now,
        };
        const saved = await collection.findOneAndUpdate(
          filter,
          { $setOnInsert: entry },
          {
            session,
            upsert: true,
            returnDocument: "after",
            includeResultMetadata: true,
          },
        );
        return {
          entry: saved.value!,
          created: !saved.lastErrorObject?.updatedExisting,
        };
      }),
    );
  } catch (error) {
    if (error instanceof NotSoldOut)
      return apiError("NOT_SOLD_OUT", undefined, headers);
    if (!(error instanceof MongoServerError && error.code === 11000))
      throw error;
    const winner = await collection.findOne(filter);
    if (!winner)
      return apiError(
        "RESERVATION_UNAVAILABLE",
        "Stan kolejki się zmienił. Ponów zapis.",
        { ...headers, "Retry-After": "1" },
      );
    result = { entry: winner, created: false };
  }
  await advanceWaitlistQuietly(id);
  const current =
    (await collection.findOne({ _id: result.entry._id })) ?? result.entry;
  return Response.json(
    {
      waitlistId: current._id.toHexString(),
      position: await waitlistPosition(current),
    },
    { status: result.created ? 201 : 200, headers },
  );
}
