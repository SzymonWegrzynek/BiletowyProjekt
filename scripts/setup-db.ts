import {
  SEED_EVENTS as EVENTS,
  createSeedReservations,
} from "../lib/seed-data.ts";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  reservationsCollection,
} from "../lib/db.ts";

async function setupDatabase() {
  const databaseName = process.env.MONGODB_DB ?? process.env.MONGODB_DB_TEST;
  if (!process.env.MONGODB_URI || !databaseName) {
    throw new Error(
      "Ustaw MONGODB_URI oraz MONGODB_DB (lub MONGODB_DB_TEST) w pliku .env",
    );
  }

  try {
    console.info(`Przygotowuję bazę: ${databaseName}`);
    await ensureIndexes();

    // Idempotentnie i bez czyszczenia: baza bywa wspólna (rezerwacje, bilety,
    // kolejka innych osób zostają). Spektakl z seeda dostaje aktualne pola
    // (np. cenę, plan miejsc), ale nic poza nim nie znika.
    const events = await eventsCollection().bulkWrite(
      EVENTS.map(({ _id, ...fields }) => ({
        updateOne: { filter: { _id }, update: { $set: fields }, upsert: true },
      })),
    );

    // Przykładowe bilety tylko na wolne miejsca: { eventId, seatId } już
    // zajęte (czyjaś rezerwacja albo bilet) zostaje nietknięte ($setOnInsert).
    const now = new Date();
    const reservations = await reservationsCollection().bulkWrite(
      createSeedReservations(now).map(({ eventId, seatId, ...fields }) => ({
        updateOne: {
          filter: { eventId, seatId },
          update: { $setOnInsert: fields },
          upsert: true,
        },
      })),
      { ordered: false },
    );

    console.info(
      `Gotowe: ${EVENTS.length} spektakli (nowe: ${events.upsertedCount}, zaktualizowane: ${events.modifiedCount}), nowe przykładowe bilety: ${reservations.upsertedCount}, indeksy.`,
    );
  } finally {
    await getClient().close();
  }
}

setupDatabase().catch((error: unknown) => {
  console.error("Nie udało się przygotować bazy danych:", error);
  process.exitCode = 1;
});
