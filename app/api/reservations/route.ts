import { MongoServerError, ObjectId } from "mongodb";
import {
  eventsCollection,
  getClient,
  reservationsCollection,
  waitlistCollection,
} from "@/lib/db";
import { apiError } from "@/lib/errors";
import { clientIp, takeReservationSlot } from "@/lib/rate-limit";
import { reservationExpiresAt } from "@/lib/reservation";
import { createReservationSchema, type Reservation } from "@/lib/schemas";
import { planSeats } from "@/lib/waitlist-api";
import { advanceWaitlistQuietly } from "@/lib/waitlist-queue";

const DUPLICATE_KEY = 11000;

// Etap IV: ktoś czeka na liście tego wydarzenia, więc wolne miejsce należy
// do kolejki, nie do zwykłej rezerwacji.
class SeatBelongsToWaitlist extends Error {}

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

  const { eventId, seatId } = parsed.data;
  const event = await eventsCollection().findOne(
    { _id: eventId },
    { projection: { _id: 1, price: 1, seats: 1 } },
  );
  if (!event) return apiError("NOT_FOUND", "Nie ma takiego spektaklu");
  // Etap IV: miejsce musi być w planie wydarzenia (waitlist-test ma tylko
  // A1 i A2). Spoza planu → 400, nic nie zapisujemy.
  if (!planSeats(event).includes(seatId)) {
    return apiError(
      "VALIDATION_ERROR",
      "Na tym spektaklu nie ma takiego miejsca",
    );
  }
  // Spektakle sprzed migracji cen mogą nie mieć price — rezerwacja działa,
  // a „Zapłać” odpowie 503, dopóki seed nie doda ceny.
  const amount = Number.isInteger(event.price) ? event.price : undefined;
  if (amount === undefined) {
    console.warn(
      `Spektakl ${eventId} nie ma ceny (price) — rezerwacja bez amount`,
    );
  }

  // Etap IV: zwolnione miejsca najpierw zamieniamy w oferty dla kolejki.
  await advanceWaitlistQuietly(eventId);

  const reservation: Reservation = {
    _id: new ObjectId(),
    ...parsed.data,
    status: "held",
    expiresAt: reservationExpiresAt(now),
    // Cena kopiowana w chwili rezerwacji — późniejsza zmiana ceny spektaklu
    // nie zmienia kwoty, którą zapłaci klient.
    ...(amount === undefined ? {} : { amount }),
    createdAt: now,
  };

  // Nie sprawdzamy "czy wolne" przed zapisem — konflikt rozstrzyga unikalny
  // indeks { eventId, seatId }. Wygasłe "held" usuwamy w tej samej transakcji,
  // żeby nie blokowało indeksu; kupione zostaje na zawsze.
  const reservations = reservationsCollection();
  try {
    await getClient().withSession((session) =>
      session.withTransaction(async () => {
        await reservations.deleteOne(
          { eventId, seatId, status: "held", expiresAt: { $lte: now } },
          { session },
        );
        // Ktoś czeka na liście → wolne miejsce jest kolejki (karta B odda
        // je pierwszej osobie). Odczyt w tej samej transakcji; zapis na liście
        // jest możliwy tylko na wyprzedanym wydarzeniu, więc gdy jest wolne
        // miejsce, nikt równolegle nie dopisze się do kolejki.
        const queued = await waitlistCollection().findOne(
          { eventId, status: "waiting" },
          { session, projection: { _id: 1 } },
        );
        if (queued) throw new SeatBelongsToWaitlist();
        await reservations.insertOne(reservation, { session });
      }),
    );
  } catch (error) {
    if (
      error instanceof SeatBelongsToWaitlist ||
      (error instanceof MongoServerError && error.code === DUPLICATE_KEY)
    ) {
      // Miejsce już zajęte — ale jeśli to ten sam klient ponawia tę samą
      // rezerwację (podwójny klik, retry po timeoucie), oddajemy mu ją zamiast
      // 409. Zapis już rozstrzygnął indeks, to tylko odczyt zwycięzcy.
      const same = await reservations.findOne(
        {
          eventId,
          seatId,
          customerName: parsed.data.customerName,
          email: parsed.data.email,
          status: "held",
          expiresAt: { $gt: now },
        },
        { projection: { expiresAt: 1, amount: 1 } },
      );
      if (same) {
        return Response.json(
          {
            reservationId: same._id.toHexString(),
            expiresAt: same.expiresAt.toISOString(),
            amount: same.amount,
          },
          { status: 200 },
        );
      }
      return apiError("SEAT_TAKEN");
    }
    throw error;
  }

  return Response.json(
    {
      reservationId: reservation._id.toHexString(),
      expiresAt: reservation.expiresAt.toISOString(),
      amount: reservation.amount,
    },
    { status: 201 },
  );
}
