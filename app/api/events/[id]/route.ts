import { eventsCollection } from "@/lib/db";
import { apiError } from "@/lib/errors";
import { eventAvailability } from "@/lib/waitlist-api";
import { deliverPartnerEventsInBackground } from "@/lib/partner-webhooks";
import { advanceWaitlistQuietly } from "@/lib/waitlist-queue";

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
  // Etap V, karta B: ruch na widowni wykrywa wygasłe rezerwacje partnera
  // i dokańcza wysyłkę zdarzeń — po odpowiedzi, bez crona.
  deliverPartnerEventsInBackground();

  // Etap IV: soldOut = każde miejsce z planu kupione albo z ważną
  // rezerwacją (ten sam filtr co takenSeats — wygasłe się nie liczą).
  // Oferta z kolejki to zwykła rezerwacja, więc też zajmuje miejsce.
  const { takenSeats, soldOut } = await eventAvailability(event, new Date());

  return Response.json({ event, takenSeats, soldOut });
}
