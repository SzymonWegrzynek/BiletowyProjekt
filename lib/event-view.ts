import { eventsCollection } from "@/lib/db";
import { deliverPartnerEventsInBackground } from "@/lib/partner-webhooks";
import { eventAvailability } from "@/lib/waitlist-api";
import { advanceWaitlistQuietly } from "@/lib/waitlist-queue";

// Etap V — odczyt repertuaru i widowni wspólny dla publicznego
// GET /api/events(/:id) i API partnera (/api/partner/v1/events(/:id)).
// Partner dostaje dokładnie te same dane; route wybiera tylko format błędu.

// seats: plan miejsc (Etap IV, np. waitlist-test ma dwa). Wydarzenie bez
// planu nie ma tego pola = dotychczasowe A–H × 1–10.
const EVENT_PROJECTION = {
  _id: 1,
  title: 1,
  date: 1,
  time: 1,
  stage: 1,
  price: 1,
  seats: 1,
} as const;

export function listEvents() {
  return eventsCollection()
    .find({}, { projection: EVENT_PROJECTION })
    .sort({ date: 1, time: 1 })
    .toArray();
}

// { event, takenSeats, soldOut } albo null (brak spektaklu → 404).
export async function readEventView(id: string) {
  if (!id.trim()) return null;
  const event = await eventsCollection().findOne(
    { _id: id },
    { projection: EVENT_PROJECTION },
  );
  if (!event) return null;

  // Etap IV: zwolnione miejsca najpierw dostaje kolejka (bez crona — każdy
  // odczyt widowni przesuwa kolejkę). Dopiero potem liczymy takenSeats,
  // więc miejsce oddane w ofercie nie wygląda na wolne.
  await advanceWaitlistQuietly(id);
  // Etap V, karta B: ruch na widowni wykrywa wygasłe rezerwacje partnera
  // i dokańcza wysyłkę zdarzeń — po odpowiedzi, bez crona.
  deliverPartnerEventsInBackground();

  // Etap IV: soldOut = każde miejsce z planu kupione albo z ważną
  // rezerwacją (ten sam filtr co takenSeats — wygasłe się nie liczą).
  // Oferta z kolejki to zwykła rezerwacja, więc też zajmuje miejsce.
  const { takenSeats, soldOut } = await eventAvailability(event, new Date());
  return { event, takenSeats, soldOut };
}
