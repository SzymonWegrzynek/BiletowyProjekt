import { seedDatabase } from "../lib/seed-db.ts";
import { ensureIndexes, getClient } from "../lib/db.ts";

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
    await seedDatabase();
    console.info(
      "Gotowe: uzupełniono brakujące dane przykładowe i indeksy. Istniejące dane zachowano.",
    );
  } finally {
    await getClient().close();
  }
}

setupDatabase().catch((error: unknown) => {
  console.error("Nie udało się przygotować bazy danych:", error);
  process.exitCode = 1;
});
