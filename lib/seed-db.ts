import { eventsCollection, reservationsCollection } from "./db.ts";
import { SEED_EVENTS, createSeedReservations } from "./seed-data.ts";
import type { Event, Reservation } from "./schemas.ts";

// Ponowne uruchomienie zachowuje bilety, rezerwacje i istniejące wydarzenia.
// Filtry unikalnych indeksów i $setOnInsert rozstrzygają także równoległy seed.
export async function seedDatabase(
  events: Event[] = SEED_EVENTS,
  reservations: Reservation[] = createSeedReservations(new Date()),
) {
  for (const event of events) {
    await eventsCollection().updateOne(
      { _id: event._id },
      { $setOnInsert: event },
      { upsert: true },
    );
  }
  for (const reservation of reservations) {
    await reservationsCollection().updateOne(
      { eventId: reservation.eventId, seatId: reservation.seatId },
      { $setOnInsert: reservation },
      { upsert: true },
    );
  }
}
