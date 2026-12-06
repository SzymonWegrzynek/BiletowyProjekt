import { reservationsCollection } from "./db.ts";
import { activeReservationFilter } from "./reservation.ts";
import { seatIdSchema, type Event, type WaitlistEntry } from "./schemas.ts";
import { joinWaitlistSchema, eventSeats } from "./waitlist.ts";
import { waitlistPosition } from "./waitlist-queue.ts";

// Etap IV, karta A (Paweł) — wspólne kawałki endpointów listy oczekujących.

// Body POST /api/events/:id/waitlist. E-mail jak w programie punktów:
// trim + małe litery — „Jan@X.pl” i „jan@x.pl” to ten sam wpis, bo unikalny
// indeks { eventId, email } porównuje dokładnie.
export const joinWaitlistBodySchema = joinWaitlistSchema.extend({
  email: joinWaitlistSchema.shape.email.transform((email) =>
    email.toLowerCase(),
  ),
});

// waitlistId z URL: ObjectId (24 hex) — nie do zgadnięcia jak licznik.
// Wszystko inne → 404, nigdy 500.
export const WAITLIST_ID = /^[0-9a-f]{24}$/i;

// Odpowiedzi kolejki nie mogą trafić do cache przeglądarki ani CDN —
// pozycja i oferta zmieniają się bez udziału klienta.
export const NO_STORE = { "Cache-Control": "no-store" } as const;

// Plan miejsc do odczytu widowni i walidacji rezerwacji. Uszkodzony plan
// w bazie (np. zdublowane miejsce) nie może dać 500 na odczycie — bierzemy
// poprawne, unikalne miejsca i zostawiamy ślad w logach.
export function planSeats(event: Pick<Event, "_id" | "seats">): string[] {
  try {
    return eventSeats(event);
  } catch {
    console.error(`Spektakl ${event._id}: niepoprawny plan miejsc`);
    return [
      ...new Set(
        (event.seats ?? []).filter(
          (seat) => seatIdSchema.safeParse(seat).success,
        ),
      ),
    ];
  }
}

// Miejsca zajęte (kupione + ważne rezerwacje, w tym oferty z kolejki)
// i czy wydarzenie jest wyprzedane. Jeden filtr dla GET /api/events/:id
// i zapisu na listę, żeby oba mówiły to samo.
export async function eventAvailability(
  event: Pick<Event, "_id" | "seats">,
  now: Date,
): Promise<{ takenSeats: string[]; soldOut: boolean }> {
  const taken = await reservationsCollection()
    .find(
      { eventId: event._id, ...activeReservationFilter(now) },
      { projection: { _id: 0, seatId: 1 } },
    )
    .toArray();
  const takenSeats = taken.map((reservation) => reservation.seatId);
  const takenSet = new Set(takenSeats);
  const plan = planSeats(event);
  const soldOut =
    plan.length > 0 && plan.every((seatId) => takenSet.has(seatId));
  return { takenSeats, soldOut };
}

export type WaitlistStatusBody = {
  status: WaitlistEntry["status"];
  position: number;
  reservationId?: string;
  offerExpiresAt?: string;
  seatId?: string;
};

// Odpowiedź GET / DELETE /api/waitlist/:id. Bez e-maila i imienia.
// position: dla waiting liczba osób waiting przed klientem + 1, inaczej 0
// (waitlistPosition z karty B — A i B liczą tak samo).
export async function waitlistStatusBody(
  entry: Pick<
    WaitlistEntry,
    | "_id"
    | "eventId"
    | "status"
    | "joinedAt"
    | "reservationId"
    | "offerExpiresAt"
    | "seatId"
  >,
): Promise<WaitlistStatusBody> {
  const body: WaitlistStatusBody = {
    status: entry.status,
    position: await waitlistPosition(entry),
  };
  if (
    (entry.status === "offered" || entry.status === "done") &&
    entry.reservationId
  ) {
    body.reservationId = entry.reservationId;
  }
  if (entry.status === "offered" && entry.offerExpiresAt) {
    body.offerExpiresAt = entry.offerExpiresAt.toISOString();
    // Rozszerzenie (opcjonalne w kontrakcie frontu): które miejsce czeka.
    if (entry.seatId) body.seatId = entry.seatId;
  }
  return body;
}

// Pola wpisu potrzebne do odpowiedzi — bez danych osobowych.
export const WAITLIST_STATUS_PROJECTION = {
  _id: 1,
  eventId: 1,
  status: 1,
  joinedAt: 1,
  reservationId: 1,
  offerExpiresAt: 1,
  seatId: 1,
} as const;
