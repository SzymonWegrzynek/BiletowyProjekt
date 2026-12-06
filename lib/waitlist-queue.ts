import { MongoServerError, ObjectId, type ClientSession } from "mongodb";
import {
  eventsCollection,
  getClient,
  reservationsCollection,
  waitlistCollection,
} from "./db.ts";
import {
  activeReservationFilter,
  reservationExpiresAt,
} from "./reservation.ts";
import type {
  Event,
  Reservation,
  WaitlistEntry,
  WaitlistEntryStatus,
} from "./schemas.ts";
import { sendPendingOfferMails } from "./server/send-offer-mail.ts";
import { expireCheckoutSessionQuietly } from "./stripe.ts";
import { eventSeats } from "./waitlist.ts";

// Etap IV, karta B — miejsce dla pierwszej osoby z kolejki.
//
// Oferta to zwykła rezerwacja "held" z Etapu I, założona dla pierwszej osoby
// waiting. Właściciela miejsca rozstrzyga — jak wszędzie — unikalny indeks
// { eventId, seatId } w reservations. Zwolnienie miejsca (usunięcie starej
// rezerwacji), zmiana wpisu waiting → offered i nowa rezerwacja dzieją się
// w jednej transakcji: miejsce nie trafi do dwóch osób ani do nikogo.
//
// Sygnał B → C: oferta powstaje z mail: { status: "pending" } (outbox w bazie),
// a sendPendingOfferMails (karta C) wysyła maile z takich wpisów.
// Sygnał C → B: webhook Resenda (email.bounced) woła markOfferMissed.
//
// Nie ma crona (Vercel Cron na darmowym planie działa raz dziennie), więc
// kolejkę przesuwa advanceWaitlist() wołane przy zwykłych żądaniach — lista
// wyzwalaczy jest w CLAUDE.md („Etap IV”).

const DUPLICATE_KEY = 11000;
const OBJECT_ID = /^[0-9a-f]{24}$/i;

// Ile ofert / zamknięć / maili najwyżej na jedno żądanie. Reszta przy
// następnym wyzwalaczu — żądanie klienta nie może czekać na całą kolejkę.
export const QUEUE_STEP_LIMIT = 3;

class QueueEmpty extends Error {}
class OfferPaid extends Error {}
class EntryChanged extends Error {}

function isDuplicateKey(error: unknown): boolean {
  return error instanceof MongoServerError && error.code === DUPLICATE_KEY;
}

function inTransaction<T>(
  work: (session: ClientSession) => Promise<T>,
): Promise<T> {
  return getClient().withSession((session) =>
    session.withTransaction(() => work(session)),
  );
}

type OfferEvent = Pick<Event, "_id" | "price">;

// Pierwsza osoba waiting dostaje miejsce seatId: wpis → offered i nowa
// rezerwacja "held" na zwykły czas ważności (RESERVATION_TTL_MINUTES).
// Tylko w transakcji, w której miejsce zostało już zwolnione. Warunek
// status: "waiting" sprawia, że jedna osoba nie dostanie dwóch miejsc —
// równoległa transakcja na tym samym wpisie kończy się konfliktem zapisu
// i ponowieniem, a wtedy bierze następną osobę.
async function giveSeatToNext(
  event: OfferEvent,
  seatId: string,
  now: Date,
  session: ClientSession,
): Promise<WaitlistEntry | null> {
  const reservationId = new ObjectId();
  const expiresAt = reservationExpiresAt(now);
  const entry = await waitlistCollection().findOneAndUpdate(
    { eventId: event._id, status: "waiting" },
    {
      $set: {
        status: "offered",
        seatId,
        reservationId: reservationId.toHexString(),
        offerExpiresAt: expiresAt,
        offeredAt: now,
        mail: { status: "pending" },
      },
    },
    { sort: { joinedAt: 1, _id: 1 }, returnDocument: "after", session },
  );
  if (!entry) return null;

  const reservation: Reservation = {
    _id: reservationId,
    eventId: event._id,
    seatId,
    customerName: entry.customerName,
    email: entry.email,
    status: "held",
    // Oferta czeka dokładnie tyle, ile rezerwacja — mail pokazuje tę godzinę.
    expiresAt,
    // Cena z chwili oferty, jak przy zwykłej rezerwacji.
    ...(Number.isInteger(event.price) ? { amount: event.price } : {}),
    waitlistId: entry._id.toHexString(),
    createdAt: now,
  };
  await reservationsCollection().insertOne(reservation, { session });
  return entry;
}

// Rezerwacja oferty zniknęła (czas minął i miejsce przejęła następna osoba,
// mail odrzucony, wypisanie) — jej sesja Stripe nie może żyć dalej bez
// rezerwacji (Stripe trzyma sesję min. 30 min, oferta trwa 15). Wygaszamy ją
// po zatwierdzeniu transakcji. Gdy Stripe potwierdzi, webhook
// checkout.session.expired odda punkty wydane na tę próbę (Etap III). Gdy
// wygaszenie się nie uda, spóźniona płatność i tak kończy się zwrotem
// pieniędzy i punktów (reservation_gone) — invariant 13.
async function expireFreedSession(sessionId: string | undefined) {
  if (!sessionId) return;
  await expireCheckoutSessionQuietly(sessionId);
}

type SeatOfferResult = "offered" | "taken" | "empty";

// Wolne miejsce (brak dokumentu albo wygasła "held") → oferta dla pierwszej
// osoby. Wygasła "held" znika w tej samej transakcji; jeśli była nieopłaconą
// ofertą, jej wpis przechodzi w missed — razem z nową ofertą.
async function offerFreeSeat(
  event: OfferEvent,
  seatId: string,
  now: Date,
): Promise<SeatOfferResult> {
  // Sesja Stripe zwolnionej rezerwacji (z ostatniej próby transakcji).
  let freedSessionId: string | undefined;
  try {
    await inTransaction(async (session) => {
      const freed = await reservationsCollection().findOneAndDelete(
        {
          eventId: event._id,
          seatId,
          status: "held",
          expiresAt: { $lte: now },
        },
        { session, projection: { waitlistId: 1, checkoutSessionId: 1 } },
      );
      freedSessionId = freed?.checkoutSessionId;
      if (freed?.waitlistId && OBJECT_ID.test(freed.waitlistId)) {
        await waitlistCollection().updateOne(
          {
            _id: new ObjectId(freed.waitlistId),
            status: "offered",
            reservationId: freed._id.toHexString(),
          },
          {
            $set: { status: "missed", missedReason: "expired", closedAt: now },
          },
          { session },
        );
      }
      const entry = await giveSeatToNext(event, seatId, now, session);
      // Pusta kolejka: wycofujemy także usunięcie — wygasła "held" i tak
      // miejsca nie blokuje, a spóźniona płatność dostanie bilet (invariant 2).
      if (!entry) throw new QueueEmpty();
    });
    await expireFreedSession(freedSessionId);
    return "offered";
  } catch (error) {
    if (error instanceof QueueEmpty) return "empty";
    // Miejsce ma ważną rezerwację albo bilet (ktoś był szybszy) — indeks
    // odrzucił naszą, transakcja wycofała zmianę wpisu.
    if (isDuplicateKey(error)) return "taken";
    throw error;
  }
}

// Oferty po offerExpiresAt: nieopłacone → missed, opłacone → done.
// Miejsce przejmuje następna osoba w fillFreeSeats (wygasła "held" nie
// blokuje miejsca). Spóźniona płatność, póki rezerwacja istnieje, daje
// bilet, a webhook i tak zmienia wpis na done (markOfferPaid).
async function closeExpiredOffers(
  eventId: string,
  now: Date,
  limit: number,
): Promise<number> {
  const waitlist = waitlistCollection();
  const stale = await waitlist
    .find(
      { eventId, status: "offered", offerExpiresAt: { $lte: now } },
      { projection: { _id: 1, reservationId: 1 } },
    )
    .limit(limit)
    .toArray();
  let closed = 0;
  for (const entry of stale) {
    const paid =
      entry.reservationId !== undefined &&
      OBJECT_ID.test(entry.reservationId) &&
      (await reservationsCollection().findOne(
        { _id: new ObjectId(entry.reservationId), status: "purchased" },
        { projection: { _id: 1 } },
      )) !== null;
    const result = await waitlist.updateOne(
      { _id: entry._id, status: "offered", offerExpiresAt: { $lte: now } },
      {
        $set: paid
          ? { status: "done", closedAt: now }
          : { status: "missed", missedReason: "expired", closedAt: now },
      },
    );
    closed += result.modifiedCount;
  }
  return closed;
}

// Wolne miejsca wydarzenia → oferty dla kolejnych osób waiting.
async function fillFreeSeats(
  eventId: string,
  now: Date,
  limit: number,
): Promise<number> {
  const waiting = await waitlistCollection().countDocuments(
    { eventId, status: "waiting" },
    { limit },
  );
  if (waiting === 0) return 0;
  const event = await eventsCollection().findOne(
    { _id: eventId },
    { projection: { _id: 1, price: 1, seats: 1 } },
  );
  if (!event) return 0;

  const taken = new Set(
    (
      await reservationsCollection()
        .find(
          { eventId, ...activeReservationFilter(now) },
          { projection: { _id: 0, seatId: 1 } },
        )
        .toArray()
    ).map((reservation) => reservation.seatId),
  );
  let offered = 0;
  for (const seatId of eventSeats(event)) {
    if (offered >= Math.min(limit, waiting)) break;
    if (taken.has(seatId)) continue;
    const result = await offerFreeSeat(event, seatId, now);
    if (result === "offered") offered += 1;
    if (result === "empty") break;
  }
  return offered;
}

export type QueueReport = { closed: number; offered: number; mails: number };

// Jeden krok kolejki wydarzenia: zamknij przeterminowane oferty, oddaj wolne
// miejsca kolejnym osobom, wyślij zaległe maile (karta C). Bezpieczne do
// wołania równolegle i wielokrotnie. Bez aktywnych wpisów — jedno zapytanie.
export async function advanceWaitlist(
  eventId: string,
  { limit = QUEUE_STEP_LIMIT, now = new Date() } = {},
): Promise<QueueReport> {
  const active = await waitlistCollection().findOne(
    { eventId, status: { $in: ["waiting", "offered"] } },
    { projection: { _id: 1 } },
  );
  if (!active) return { closed: 0, offered: 0, mails: 0 };

  const closed = await closeExpiredOffers(eventId, now, limit);
  const offered = await fillFreeSeats(eventId, now, limit);
  const mails = (await sendPendingOfferMails(eventId, limit)).filter(
    (result) => result === "sent",
  ).length;
  return { closed, offered, mails };
}

// Wersja dla wyzwalaczy w endpointach: błąd kolejki trafia do logów,
// a żądanie klienta odpowiada normalnie. Następny wyzwalacz ponowi krok.
export async function advanceWaitlistQuietly(eventId: string): Promise<void> {
  try {
    await advanceWaitlist(eventId);
  } catch (error) {
    console.error(`Kolejka wydarzenia ${eventId}: nie przesunięto`, error);
  }
}

// Webhook Stripe po zapisaniu biletu: oferta opłacona → done. Także z missed
// — spóźniona płatność, póki rezerwacja istniała, dała bilet (invariant 2).
export async function markOfferPaid(
  reservationId: string,
  now = new Date(),
): Promise<boolean> {
  const result = await waitlistCollection().updateOne(
    { reservationId, status: { $in: ["offered", "missed"] } },
    { $set: { status: "done", closedAt: now }, $unset: { missedReason: "" } },
  );
  return result.modifiedCount === 1;
}

type ReleaseResult = "released" | "paid" | "unchanged";

// Oferta kończy się przed czasem (mail odrzucony albo wypisanie): wpis →
// missed / left, rezerwacja znika, miejsce od razu dostaje następna osoba —
// wszystko w jednej transakcji. Opłaconej oferty nie ruszamy (bilet zostaje).
async function releaseOffer(
  entry: WaitlistEntry,
  to: "missed" | "left",
  now: Date,
): Promise<ReleaseResult> {
  const reservationId = entry.reservationId;
  if (!reservationId || !OBJECT_ID.test(reservationId)) return "unchanged";
  const event = await eventsCollection().findOne(
    { _id: entry.eventId },
    { projection: { _id: 1, price: 1 } },
  );
  let freedSessionId: string | undefined;
  try {
    await inTransaction(async (session) => {
      freedSessionId = undefined;
      const marked = await waitlistCollection().updateOne(
        { _id: entry._id, status: "offered", reservationId },
        {
          $set: {
            status: to,
            closedAt: now,
            ...(to === "missed" ? { missedReason: "bounced" as const } : {}),
          },
        },
        { session },
      );
      if (marked.modifiedCount !== 1) throw new EntryChanged();

      const _id = new ObjectId(reservationId);
      const freed = await reservationsCollection().findOneAndDelete(
        { _id, status: "held" },
        { session, projection: { seatId: 1, checkoutSessionId: 1 } },
      );
      freedSessionId = freed?.checkoutSessionId;
      if (!freed) {
        const current = await reservationsCollection().findOne(
          { _id },
          { session, projection: { status: 1 } },
        );
        if (current?.status === "purchased") throw new OfferPaid();
        // Rezerwacji już nie ma (miejsce przejęte po wygaśnięciu) — nie ma
        // czego oddawać dalej.
        return;
      }
      if (event) await giveSeatToNext(event, freed.seatId, now, session);
    });
    await expireFreedSession(freedSessionId);
    return "released";
  } catch (error) {
    if (error instanceof EntryChanged) return "unchanged";
    if (error instanceof OfferPaid) {
      await markOfferPaid(reservationId, now);
      return "paid";
    }
    throw error;
  }
}

export type MarkMissedResult = "missed" | "paid" | "unchanged";

// Sygnał C → B: mail z ofertą odrzucony (email.bounced). Tylko oferta
// offered z nieopłaconą rezerwacją → missed, miejsce dla następnej osoby.
// Idempotentne: drugi raz → "unchanged". Błąd bazy rzuca — webhook Resenda
// odpowie 500 i Resend ponowi zdarzenie.
export async function markOfferMissed(
  waitlistId: string,
  now = new Date(),
): Promise<MarkMissedResult> {
  if (!OBJECT_ID.test(waitlistId)) return "unchanged";
  const entry = await waitlistCollection().findOne({
    _id: new ObjectId(waitlistId),
  });
  if (!entry || entry.status !== "offered") return "unchanged";
  const result = await releaseOffer(entry, "missed", now);
  return result === "released" ? "missed" : result;
}

// DELETE /api/waitlist/:id (karta A). waiting → left; offered → left
// i miejsce dla następnej osoby; opłacona oferta → done (biletu nie
// cofamy); done / missed / left bez zmian. Zwraca status po operacji,
// null gdy wpisu nie ma. Ponowne wypisanie daje ten sam wynik.
export async function leaveWaitlist(
  waitlistId: string,
  now = new Date(),
): Promise<WaitlistEntryStatus | null> {
  if (!OBJECT_ID.test(waitlistId)) return null;
  const _id = new ObjectId(waitlistId);
  const waitlist = waitlistCollection();
  // Wpis może zmienić stan między odczytem a zapisem (np. właśnie dostał
  // ofertę) — wtedy próbujemy jeszcze raz z nowym stanem.
  for (let attempt = 0; attempt < 3; attempt++) {
    const entry = await waitlist.findOne({ _id });
    if (!entry) return null;
    if (entry.status === "waiting") {
      const left = await waitlist.updateOne(
        { _id, status: "waiting" },
        { $set: { status: "left", closedAt: now } },
      );
      if (left.modifiedCount === 1) return "left";
      continue;
    }
    if (entry.status === "offered") {
      const result = await releaseOffer(entry, "left", now);
      if (result === "released") return "left";
      if (result === "paid") return "done";
      continue;
    }
    return entry.status;
  }
  const last = await waitlist.findOne({ _id }, { projection: { status: 1 } });
  return last?.status ?? null;
}

// position z kontraktu: dla waiting liczba osób waiting przed klientem + 1
// (kolejność joinedAt, potem _id); dla pozostałych statusów 0.
export async function waitlistPosition(
  entry: Pick<WaitlistEntry, "_id" | "eventId" | "status" | "joinedAt">,
): Promise<number> {
  if (entry.status !== "waiting") return 0;
  const ahead = await waitlistCollection().countDocuments({
    eventId: entry.eventId,
    status: "waiting",
    $or: [
      { joinedAt: { $lt: entry.joinedAt } },
      { joinedAt: entry.joinedAt, _id: { $lt: entry._id } },
    ],
  });
  return ahead + 1;
}

export type WaitlistWork = {
  eventId: string;
  waiting: number;
  offered: number;
  expiredOffers: number;
  mailsWaiting: number;
  mailsBlocked: number;
};

// Diagnostyka dla pnpm waitlist:pending — kolejki z aktywnymi wpisami.
export async function listWaitlistWork(
  now = new Date(),
): Promise<WaitlistWork[]> {
  const entries = await waitlistCollection()
    .find(
      { status: { $in: ["waiting", "offered"] } },
      {
        projection: {
          eventId: 1,
          status: 1,
          offerExpiresAt: 1,
          "mail.status": 1,
          "mail.retryable": 1,
          "mail.attempts": 1,
        },
      },
    )
    .toArray();
  const byEvent = new Map<string, WaitlistWork>();
  for (const entry of entries) {
    const work = byEvent.get(entry.eventId) ?? {
      eventId: entry.eventId,
      waiting: 0,
      offered: 0,
      expiredOffers: 0,
      mailsWaiting: 0,
      mailsBlocked: 0,
    };
    byEvent.set(entry.eventId, work);
    if (entry.status === "waiting") {
      work.waiting += 1;
      continue;
    }
    work.offered += 1;
    if (entry.offerExpiresAt && entry.offerExpiresAt <= now) {
      work.expiredOffers += 1;
      continue;
    }
    const mail = entry.mail;
    if (mail?.status === "pending" || mail?.status === "failed") {
      if (mail.retryable === false || (mail.attempts ?? 0) >= 5) {
        work.mailsBlocked += 1;
      } else {
        work.mailsWaiting += 1;
      }
    }
  }
  return [...byEvent.values()];
}
