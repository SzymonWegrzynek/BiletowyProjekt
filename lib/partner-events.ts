import { ObjectId, type ClientSession } from "mongodb";
import { partnerEventsCollection, reservationsCollection } from "@/lib/db";
import type {
  PartnerEvent,
  PartnerEventType,
  Reservation,
} from "@/lib/schemas";

// Etap V — skąd karta B (Olek) wie, co wysłać partnerowi. Outbox w bazie,
// kolekcja `partnerEvents`. Karta B wysyła tylko zdarzenia `pending`;
// zapisuje je wyłącznie ten moduł, w chwili zmiany stanu rezerwacji:
//
// - ticket.purchased — potwierdzenie przez partnera (POST /confirm, karta A)
//   albo webhook Stripe'a dla rezerwacji partnera / MCP: enqueueTicketPurchased.
// - reservation.expired — zapisane jako `scheduled` RAZEM z rezerwacją
//   (schedulePartnerExpiry); po expiresAt promoteDueExpiries rozstrzyga:
//   bilet jest → cancelled, nie ma → pending + partnerExpiredAt w rezerwacji.
//
// _id zdarzenia = "<type>:<reservationId>", więc każde zdarzenie istnieje
// najwyżej raz, a ponowienia (webhook Stripe'a 10×) nie tworzą duplikatów.

export function partnerEventId(
  type: PartnerEventType,
  reservationId: string,
): string {
  return `${type}:${reservationId}`;
}

// W transakcji tworzenia rezerwacji partnera (lib/reservation-service.ts).
export async function schedulePartnerExpiry(
  reservation: Reservation,
  session: ClientSession,
): Promise<void> {
  if (!reservation.partnerId) return;
  const reservationId = reservation._id.toHexString();
  const now = reservation.createdAt;
  await partnerEventsCollection().insertOne(
    {
      _id: partnerEventId("reservation.expired", reservationId),
      partnerId: reservation.partnerId,
      type: "reservation.expired",
      reservationId,
      data: {
        reservationId,
        eventId: reservation.eventId,
        seatId: reservation.seatId,
      },
      status: "scheduled",
      dueAt: reservation.expiresAt,
      createdAt: now,
      attempts: 0,
      updatedAt: now,
    },
    { session },
  );
}

// Po zapisie biletu (status "purchased" z kodem). Idempotentne: drugi raz
// nic nie zmienia. Rezerwacja publiczna (bez partnerId) → nic.
// Woła: POST /api/partner/v1/reservations/:id/confirm, webhook Stripe'a
// (także gałąź ponowienia tej samej sesji), stary /purchase.
export async function enqueueTicketPurchased(
  reservationId: string,
  now = new Date(),
): Promise<boolean> {
  const reservation = await reservationsCollection().findOne(
    { _id: new ObjectId(reservationId), status: "purchased" },
    { projection: { partnerId: 1, eventId: 1, seatId: 1, code: 1 } },
  );
  if (!reservation?.partnerId || !reservation.code) return false;

  await partnerEventsCollection().updateOne(
    { _id: partnerEventId("ticket.purchased", reservationId) },
    {
      $setOnInsert: {
        partnerId: reservation.partnerId,
        type: "ticket.purchased",
        reservationId,
        data: {
          reservationId,
          eventId: reservation.eventId,
          seatId: reservation.seatId,
          code: reservation.code,
        },
        status: "pending",
        createdAt: now,
        attempts: 0,
        nextAttemptAt: now,
        updatedAt: now,
      },
    },
    { upsert: true },
  );
  // Bilet jest, więc „wygasła” nie wyjdzie (tylko jeśli jeszcze nie wyszło).
  await partnerEventsCollection().updateOne(
    {
      _id: partnerEventId("reservation.expired", reservationId),
      status: "scheduled",
    },
    { $set: { status: "cancelled", updatedAt: now } },
  );
  return true;
}

export type PromoteReport = { expired: number; cancelled: number };

// Rozstrzyga zaplanowane reservation.expired, których czas minął. Bez crona:
// wołają ją wyzwalacze karty B przed wysyłką (i skrypt). Każdy krok jest
// warunkowym zapisem, więc równoległe wywołania i przerwanie w połowie są
// bezpieczne — następne wywołanie dokończy.
//
// Rezerwacja dostaje partnerExpiredAt warunkowym zapisem { status: "held",
// expiresAt <= now }. Ten sam warunek (brak partnerExpiredAt) ma zapis biletu
// w webhooku Stripe'a, więc „wygasła” i spóźniona płatność wykluczają się
// w bazie: albo partner dostaje expired, a płatność wraca, albo bilet.
export async function promoteDueExpiries(
  now = new Date(),
  limit = 20,
  // Tylko zdarzenia tego partnera (wysyłka karty B z filtrem, testy).
  partnerId?: string,
): Promise<PromoteReport> {
  const events = partnerEventsCollection();
  const reservations = reservationsCollection();
  const due = await events
    .find(
      {
        status: "scheduled",
        dueAt: { $lte: now },
        ...(partnerId ? { partnerId } : {}),
      },
      { projection: { _id: 1, reservationId: 1 } },
    )
    .sort({ dueAt: 1 })
    .limit(limit)
    .toArray();

  const report: PromoteReport = { expired: 0, cancelled: 0 };
  for (const event of due) {
    const _id = new ObjectId(event.reservationId);
    await reservations.updateOne(
      {
        _id,
        status: "held",
        expiresAt: { $lte: now },
        partnerExpiredAt: { $exists: false },
      },
      { $set: { partnerExpiredAt: now } },
    );
    const reservation = await reservations.findOne(
      { _id },
      { projection: { status: 1, partnerExpiredAt: 1 } },
    );

    // Dokumentu nie ma (miejsce przejął ktoś po wygaśnięciu) albo mamy
    // partnerExpiredAt → biletu z tej rezerwacji już nie będzie.
    const next: PartnerEvent["status"] | null =
      !reservation || reservation.partnerExpiredAt
        ? "pending"
        : reservation.status === "purchased"
          ? "cancelled"
          : null;
    if (!next) continue;

    const result = await events.updateOne(
      { _id: event._id, status: "scheduled" },
      {
        $set: {
          status: next,
          updatedAt: now,
          // createdAt w ciele zdarzenia = chwila rozstrzygnięcia wygaśnięcia.
          ...(next === "pending" ? { nextAttemptAt: now, createdAt: now } : {}),
        },
      },
    );
    if (result.modifiedCount === 1) {
      if (next === "pending") report.expired++;
      else report.cancelled++;
    }
  }
  return report;
}
