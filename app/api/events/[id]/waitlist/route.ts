import { MongoServerError, ObjectId } from "mongodb";
import { eventsCollection, waitlistCollection } from "@/lib/db";
import { apiError } from "@/lib/errors";
import { clientIp, takeWaitlistSlot } from "@/lib/rate-limit";
import type { WaitlistEntry } from "@/lib/schemas";
import {
  eventAvailability,
  joinWaitlistBodySchema,
  NO_STORE,
} from "@/lib/waitlist-api";
import { advanceWaitlistQuietly, waitlistPosition } from "@/lib/waitlist-queue";

// Etap IV, karta A (Paweł) — zapis na listę oczekujących.
//
// POST /api/events/:id/waitlist { email, customerName }
//   → 201 { waitlistId, position } nowy wpis na końcu kolejki
//   → 200 { waitlistId, position } ten sam e-mail ma już aktywny wpis
//     (waiting / offered) na tym wydarzeniu — podwójny klik, retry, wolna sieć
//
// Idempotencji pilnuje baza: unikalny częściowy indeks { eventId, email }
// dla status ∈ { waiting, offered } (ensureIndexes). Nie sprawdzamy „czy już
// jest” przed zapisem — insertOne, a E11000 znaczy „już jesteś na liście”.
// Po done / missed / left indeks już nie obejmuje starego wpisu, więc
// ponowny zapis tworzy nowy wpis na końcu kolejki.

const DUPLICATE_KEY = 11000;
const EVENT_ID_MAX = 100;
const ACTIVE = ["waiting", "offered"] as const;

function joined(entry: WaitlistEntry, position: number, status: 200 | 201) {
  return Response.json(
    { waitlistId: entry._id.toHexString(), position },
    { status, headers: NO_STORE },
  );
}

function findActive(eventId: string, email: string) {
  return waitlistCollection().findOne({
    eventId,
    email,
    status: { $in: [...ACTIVE] },
  });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: eventId } = await params;
  const body = await request.json().catch(() => null);
  const parsed = joinWaitlistBodySchema.safeParse(body);
  if (!parsed.success) {
    return apiError("VALIDATION_ERROR", parsed.error.issues[0]?.message);
  }
  if (!eventId.trim() || eventId.length > EVENT_ID_MAX) {
    return apiError("NOT_FOUND", "Nie ma takiego spektaklu");
  }

  // Limit po walidacji, przed pierwszym zapytaniem o wydarzenie (wzór:
  // POST /api/reservations). Osobny licznik niż rezerwacje.
  const retryAfter = await takeWaitlistSlot(clientIp(request), new Date());
  if (retryAfter !== null) {
    return apiError(
      "RATE_LIMITED",
      "Za dużo prób zapisu na listę. Spróbuj ponownie za chwilę.",
      { "Retry-After": String(retryAfter) },
    );
  }

  const event = await eventsCollection().findOne(
    { _id: eventId },
    { projection: { _id: 1, seats: 1 } },
  );
  if (!event) return apiError("NOT_FOUND", "Nie ma takiego spektaklu");

  // Wyzwalacz kolejki (bez crona): przeterminowane oferty i wolne miejsca
  // rozdajemy, zanim ocenimy, czy wydarzenie jest wyprzedane.
  await advanceWaitlistQuietly(eventId);

  const { email, customerName } = parsed.data;
  const now = new Date();
  const { soldOut } = await eventAvailability(event, now);
  if (!soldOut) {
    // Wolne miejsce — zapis nie ma sensu, chyba że klient już jest na
    // liście (np. właśnie dostał ofertę): wtedy oddajemy jego wpis.
    const existing = await findActive(eventId, email);
    if (existing)
      return joined(existing, await waitlistPosition(existing), 200);
    return apiError("NOT_SOLD_OUT");
  }

  // Dwie próby: E11000, a potem aktywny wpis zdążył się zamknąć (np. ktoś
  // się wypisał w tej samej chwili) — wtedy zapisujemy od nowa.
  for (let attempt = 0; attempt < 2; attempt++) {
    const entry: WaitlistEntry = {
      _id: new ObjectId(),
      eventId,
      email,
      customerName,
      status: "waiting",
      joinedAt: new Date(),
    };
    try {
      await waitlistCollection().insertOne(entry);
      return joined(entry, await waitlistPosition(entry), 201);
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY))
        throw error;
    }
    const existing = await findActive(eventId, email);
    if (existing)
      return joined(existing, await waitlistPosition(existing), 200);
  }
  // Bardzo mało prawdopodobne (wpis zamykany przy każdej próbie) — niech
  // klient ponowi za chwilę, nic nie zostało zapisane podwójnie.
  return apiError(
    "RESERVATION_UNAVAILABLE",
    "Nie udało się zapisać na listę. Spróbuj ponownie.",
    { "Retry-After": "1" },
  );
}
