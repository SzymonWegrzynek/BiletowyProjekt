import { MongoClient, type Db } from "mongodb";
import type {
  CheckoutAttempt,
  Event,
  LoyaltyAccount,
  LoyaltyOperation,
  RateLimitWindow,
  Reservation,
  WaitlistEntry,
} from "./schemas.ts";

// Jeden klient na proces: hot reload w dev nie może otwierać nowych połączeń.
const globalForMongo = globalThis as typeof globalThis & {
  _mongoClient?: MongoClient;
};

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Brak zmiennej środowiskowej ${name}`);
  return value;
}

function resolveDatabaseName(): string {
  const isVitest =
    process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  if (isVitest && process.env.MONGODB_DB_TEST) {
    return process.env.MONGODB_DB_TEST;
  }

  return process.env.MONGODB_DB ?? requireEnv("MONGODB_DB");
}

export function getClient(): MongoClient {
  globalForMongo._mongoClient ??= new MongoClient(requireEnv("MONGODB_URI"));
  return globalForMongo._mongoClient;
}

export function getDb(): Db {
  return getClient().db(resolveDatabaseName());
}

export function eventsCollection() {
  return getDb().collection<Event>("events");
}

export function reservationsCollection() {
  return getDb().collection<Reservation>("reservations");
}

export function rateLimitsCollection() {
  return getDb().collection<RateLimitWindow>("rateLimits");
}

export function loyaltyAccountsCollection() {
  return getDb().collection<LoyaltyAccount>("loyaltyAccounts");
}

export function loyaltyOperationsCollection() {
  return getDb().collection<LoyaltyOperation>("loyaltyOperations");
}

export function checkoutAttemptsCollection() {
  return getDb().collection<CheckoutAttempt>("checkoutAttempts");
}

// Etap IV: lista oczekujących (CLAUDE.md, „Etap IV”).
export function waitlistCollection() {
  return getDb().collection<WaitlistEntry>("waitlist");
}

// Indeksy pilnują invariantów: jedno miejsce = jeden dokument, jeden kod = jeden bilet.
// createIndex jest idempotentne. Wołają to `pnpm db:setup` i testy.
export async function ensureIndexes(): Promise<void> {
  const reservations = reservationsCollection();
  await reservations.createIndex({ eventId: 1, seatId: 1 }, { unique: true });
  await reservations.createIndex(
    { code: 1 },
    { unique: true, partialFilterExpression: { code: { $exists: true } } },
  );
  // Zaległe rozliczenia punktów (pnpm loyalty:pending): szukamy po stanie.
  await loyaltyOperationsCollection().createIndex({ status: 1, updatedAt: 1 });
  // Dokańczanie przy odczycie salda: operacje jednego klienta.
  await loyaltyOperationsCollection().createIndex({ email: 1, status: 1 });
  await reservations.createIndex(
    { pointsEarnedStatus: 1, paidAt: 1 },
    { partialFilterExpression: { pointsEarnedStatus: "pending" } },
  );
  // Próby płatności z punktami do dokończenia (zwrot punktów) — po stanie.
  await checkoutAttemptsCollection().createIndex({ status: 1, updatedAt: 1 });
  // Etap IV — lista oczekujących.
  const waitlist = waitlistCollection();
  // Jeden aktywny wpis (waiting / offered) na e-mail i wydarzenie: ponowny
  // zapis trafia na E11000 i oddaje istniejący waitlistId (karta A). Po
  // done / missed / left można zapisać się znowu.
  await waitlist.createIndex(
    { eventId: 1, email: 1 },
    {
      unique: true,
      name: "waitlist_active_email",
      partialFilterExpression: { status: { $in: ["waiting", "offered"] } },
    },
  );
  // Kolejka: pierwsza osoba waiting (joinedAt, _id), pozycja, oferty
  // do zamknięcia — wszystko po { eventId, status }.
  await waitlist.createIndex({ eventId: 1, status: 1, joinedAt: 1, _id: 1 });
  // Webhook Stripe: opłacona rezerwacja → wpis "done".
  await waitlist.createIndex(
    { reservationId: 1 },
    { partialFilterExpression: { reservationId: { $exists: true } } },
  );
  // Webhook Resenda szuka oferty po id maila.
  await waitlist.createIndex(
    { "mail.messageId": 1 },
    { partialFilterExpression: { "mail.messageId": { $exists: true } } },
  );
  // Liczniki limitu sprząta TTL po końcu okna; limit działa i bez tego indeksu.
  await rateLimitsCollection().createIndex(
    { expiresAt: 1 },
    { expireAfterSeconds: 0 },
  );
}
