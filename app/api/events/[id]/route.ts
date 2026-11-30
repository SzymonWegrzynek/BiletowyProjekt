import { eventsCollection, reservationsCollection } from "@/lib/db";
import { apiError } from "@/lib/errors";
import { activeReservationFilter } from "@/lib/reservation";
import { advanceWaitlistQuietly } from "@/lib/waitlist-queue";
import { eventSeats } from "@/lib/waitlist";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!id.trim()) return apiError("NOT_FOUND", "Nie ma takiego spektaklu");

  const event = await eventsCollection().findOne(
    { _id: id },
    {
      projection: {
        _id: 1,
        title: 1,
        date: 1,
        time: 1,
        stage: 1,
        price: 1,
        seats: 1,
      },
    },
  );
  if (!event) return apiError("NOT_FOUND", "Nie ma takiego spektaklu");

  // Etap IV: zwolnione miejsca najpierw dostaje kolejka (bez crona — każdy
  // odczyt widowni przesuwa kolejkę). Dopiero potem liczymy takenSeats,
  // więc miejsce oddane w ofercie nie wygląda na wolne.
  await advanceWaitlistQuietly(id);

  const now = new Date();
  const taken = await reservationsCollection()
    .find(
      { eventId: id, ...activeReservationFilter(now) },
      { projection: { _id: 0, seatId: 1 } },
    )
    .toArray();

  const takenSeats = taken.map((r) => r.seatId);
  return Response.json(
    {
      event,
      takenSeats,
      soldOut: eventSeats(event).every((seat) => takenSeats.includes(seat)),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
