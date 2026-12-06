import { ObjectId } from "mongodb";
import { waitlistCollection } from "@/lib/db";
import { apiError } from "@/lib/errors";
import {
  NO_STORE,
  WAITLIST_ID,
  WAITLIST_STATUS_PROJECTION,
  waitlistStatusBody,
} from "@/lib/waitlist-api";
import { advanceWaitlistQuietly, leaveWaitlist } from "@/lib/waitlist-queue";

// Etap IV, karta A (Paweł) — stan wpisu i wypisanie z listy oczekujących.
//
// GET    /api/waitlist/:id → 200 { status, position, reservationId?, offerExpiresAt? }
// DELETE /api/waitlist/:id → 200 { status, position } (left; ponownie — to samo)
//                            409 ALREADY_PAID, gdy oferta jest opłacona (bilet zostaje)
// Złe / nieistniejące id → 404. Odpowiedzi bez e-maila i imienia, no-store.

const NOT_FOUND_MESSAGE = "Nie ma takiego zapisu na liście oczekujących";

function readEntry(_id: ObjectId) {
  return waitlistCollection().findOne(
    { _id },
    { projection: WAITLIST_STATUS_PROJECTION },
  );
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!WAITLIST_ID.test(id)) return apiError("NOT_FOUND", NOT_FOUND_MESSAGE);
  const _id = new ObjectId(id);

  let entry = await readEntry(_id);
  if (!entry) return apiError("NOT_FOUND", NOT_FOUND_MESSAGE);

  // Wyzwalacz kolejki: strona kolejki odpytuje co kilka sekund, więc
  // przeterminowana oferta przechodzi dalej, a wolne miejsce trafia do
  // pierwszej osoby bez crona. Potem czytamy stan jeszcze raz.
  if (entry.status === "waiting" || entry.status === "offered") {
    await advanceWaitlistQuietly(entry.eventId);
    entry = (await readEntry(_id)) ?? entry;
  }

  return Response.json(await waitlistStatusBody(entry), { headers: NO_STORE });
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!WAITLIST_ID.test(id)) return apiError("NOT_FOUND", NOT_FOUND_MESSAGE);

  // leaveWaitlist (karta B) robi przejście warunkowo: waiting → left,
  // offered → left razem ze zwolnieniem rezerwacji i ofertą dla następnej
  // osoby w jednej transakcji. Wyścig z nadaniem oferty kończy się albo
  // left, albo offered → left — nigdy „zawieszonym” miejscem.
  const status = await leaveWaitlist(id);
  if (status === null) return apiError("NOT_FOUND", NOT_FOUND_MESSAGE);
  if (status === "done") {
    // Opłacona oferta: biletu nie cofamy. Ponowne DELETE — to samo 409.
    return apiError(
      "ALREADY_PAID",
      "Masz już bilet na to miejsce — z opłaconej oferty nie można się wypisać",
      NO_STORE,
    );
  }

  const entry = await readEntry(new ObjectId(id));
  if (!entry) return apiError("NOT_FOUND", NOT_FOUND_MESSAGE);
  // Wypisanie mogło zwolnić miejsce — przesuwamy kolejkę od razu (np. mail
  // z ofertą dla następnej osoby). Błąd tylko w logach.
  await advanceWaitlistQuietly(entry.eventId);

  const { status: current, position } = await waitlistStatusBody(entry);
  return Response.json({ status: current, position }, { headers: NO_STORE });
}
