import { MongoServerError, ObjectId } from "mongodb";
import {
  eventsCollection,
  getClient,
  reservationsCollection,
  waitlistCollection,
} from "@/lib/db";
import type { ErrorCode } from "@/lib/errors";
import {
  enqueueTicketPurchased,
  schedulePartnerExpiry,
} from "@/lib/partner-events";
import { reservationExpiresAt } from "@/lib/reservation";
import type {
  CreateReservationInput,
  Reservation,
  ReservationApiStatus,
  ReservationChannel,
} from "@/lib/schemas";
import { generateTicketCode } from "@/lib/ticket";
import { planSeats } from "@/lib/waitlist-api";
import { advanceWaitlistQuietly } from "@/lib/waitlist-queue";

// Etap V — jedna logika rezerwacji dla publicznego POST /api/reservations,
// API partnera (karta A) i narzędzia MCP reserve_seat (karta C). Każdy kanał
// woła tę funkcję; różnią się tylko autoryzacją, limitem i formatem błędów.

const DUPLICATE_KEY = 11000;

// Etap IV: ktoś czeka na liście tego wydarzenia, więc wolne miejsce należy
// do kolejki, nie do zwykłej rezerwacji.
class SeatBelongsToWaitlist extends Error {}

export type CreatedReservation = {
  reservationId: string;
  expiresAt: Date;
  amount?: number;
};

export type CreateReservationResult =
  | { ok: true; created: boolean; reservation: CreatedReservation }
  | { ok: false; code: ErrorCode; message?: string };

export type ReservationOwner = {
  // Brak = sprzedaż publiczna (strona teatru).
  partnerId?: string;
  channel?: ReservationChannel;
};

// Dane już zwalidowane (createReservationSchema), limit już sprawdzony.
// created: true → nowa rezerwacja (201); false → ponowienie tej samej (200).
export async function createReservation(
  input: CreateReservationInput,
  now: Date,
  owner: ReservationOwner = {},
): Promise<CreateReservationResult> {
  const { eventId, seatId } = input;
  const event = await eventsCollection().findOne(
    { _id: eventId },
    { projection: { _id: 1, price: 1, seats: 1 } },
  );
  if (!event) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: "Nie ma takiego spektaklu",
    };
  }
  // Etap IV: miejsce musi być w planie wydarzenia (waitlist-test ma tylko
  // A1 i A2). Spoza planu → 400, nic nie zapisujemy.
  if (!planSeats(event).includes(seatId)) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: "Na tym spektaklu nie ma takiego miejsca",
    };
  }
  // Spektakle sprzed migracji cen mogą nie mieć price — rezerwacja działa,
  // a „Zapłać” odpowie 503, dopóki seed nie doda ceny.
  const amount = Number.isInteger(event.price) ? event.price : undefined;
  if (amount === undefined) {
    console.warn(
      `Spektakl ${eventId} nie ma ceny (price) — rezerwacja bez amount`,
    );
  }

  // Etap IV: zwolnione miejsca najpierw zamieniamy w oferty dla kolejki.
  await advanceWaitlistQuietly(eventId);

  const { partnerId } = owner;
  const reservation: Reservation = {
    _id: new ObjectId(),
    ...input,
    status: "held",
    expiresAt: reservationExpiresAt(now),
    // Cena kopiowana w chwili rezerwacji — późniejsza zmiana ceny spektaklu
    // nie zmienia kwoty, którą zapłaci klient.
    ...(amount === undefined ? {} : { amount }),
    ...(partnerId ? { partnerId, channel: owner.channel ?? "partner" } : {}),
    createdAt: now,
  };

  // Nie sprawdzamy "czy wolne" przed zapisem — konflikt rozstrzyga unikalny
  // indeks { eventId, seatId }. Wygasłe "held" usuwamy w tej samej transakcji,
  // żeby nie blokowało indeksu; kupione zostaje na zawsze.
  const reservations = reservationsCollection();
  try {
    await getClient().withSession((session) =>
      session.withTransaction(async () => {
        await reservations.deleteOne(
          { eventId, seatId, status: "held", expiresAt: { $lte: now } },
          { session },
        );
        // Ktoś czeka na liście → wolne miejsce jest kolejki (karta B odda
        // je pierwszej osobie). Odczyt w tej samej transakcji; zapis na liście
        // jest możliwy tylko na wyprzedanym wydarzeniu, więc gdy jest wolne
        // miejsce, nikt równolegle nie dopisze się do kolejki.
        const queued = await waitlistCollection().findOne(
          { eventId, status: "waiting" },
          { session, projection: { _id: 1 } },
        );
        if (queued) throw new SeatBelongsToWaitlist();
        await reservations.insertOne(reservation, { session });
        // Etap V: reservation.expired dla partnera zapisane razem z
        // rezerwacją — nie zgubi się, nawet gdy dokument potem zniknie.
        if (partnerId) await schedulePartnerExpiry(reservation, session);
      }),
    );
  } catch (error) {
    if (
      error instanceof SeatBelongsToWaitlist ||
      (error instanceof MongoServerError && error.code === DUPLICATE_KEY)
    ) {
      // Miejsce już zajęte — ale jeśli to ten sam klient ponawia tę samą
      // rezerwację (podwójny klik, retry po timeoucie), oddajemy mu ją zamiast
      // 409. Zapis już rozstrzygnął indeks, to tylko odczyt zwycięzcy.
      // Etap V: tylko w obrębie tego samego właściciela — partner-b nie
      // dostanie id rezerwacji partnera-a, podając te same dane.
      const same = await reservations.findOne(
        {
          eventId,
          seatId,
          customerName: input.customerName,
          email: input.email,
          partnerId: partnerId ?? { $exists: false },
          status: "held",
          expiresAt: { $gt: now },
        },
        { projection: { expiresAt: 1, amount: 1 } },
      );
      if (same) {
        return {
          ok: true,
          created: false,
          reservation: {
            reservationId: same._id.toHexString(),
            expiresAt: same.expiresAt,
            amount: same.amount,
          },
        };
      }
      return { ok: false, code: "SEAT_TAKEN" };
    }
    throw error;
  }

  return {
    ok: true,
    created: true,
    reservation: {
      reservationId: reservation._id.toHexString(),
      expiresAt: reservation.expiresAt,
      amount: reservation.amount,
    },
  };
}

// Status w API: purchased → "paid", held + ważna → "held", inaczej "expired".
// Jedno miejsce dla GET /api/reservations/:id, API partnera i MCP.
export function reservationApiStatus(
  reservation: Pick<Reservation, "status" | "expiresAt">,
  now: Date,
): ReservationApiStatus {
  if (reservation.status === "purchased") return "paid";
  return reservation.expiresAt > now ? "held" : "expired";
}

export type PartnerReservationView = {
  status: ReservationApiStatus;
  expiresAt: string;
  code?: string;
};

// Etap V: rezerwacja widziana przez partnera — tylko jego własna. Cudza,
// publiczna, nieistniejąca i złe id dają null (→ 404, bez zdradzania, że
// rezerwacja istnieje). Wspólne dla GET /api/partner/v1/reservations/:id
// (karta A) i narzędzia get_reservation (karta C).
export async function findPartnerReservation(
  partnerId: string,
  reservationId: string,
  now: Date,
): Promise<PartnerReservationView | null> {
  if (!/^[0-9a-f]{24}$/i.test(reservationId)) return null;
  const reservation = await reservationsCollection().findOne(
    { _id: new ObjectId(reservationId), partnerId },
    { projection: { status: 1, expiresAt: 1, code: 1 } },
  );
  if (!reservation) return null;
  const status = reservationApiStatus(reservation, now);
  return {
    status,
    expiresAt: reservation.expiresAt.toISOString(),
    ...(status === "paid" && reservation.code
      ? { code: reservation.code }
      : {}),
  };
}

export type ConfirmPartnerSaleResult =
  { ok: true; code: string } | { ok: false; code: ErrorCode; message?: string };

const MAX_CODE_ATTEMPTS = 3;

// Etap V, karta A — POST /api/partner/v1/reservations/:id/confirm.
// Partner sprzedał bilet u siebie (rozliczenie miesięczne, paidVia "partner").
// Jeden warunkowy zapis held → purchased: przy równoległym confirm, webhooku
// Stripe'a albo wygaśnięciu wygrywa dokładnie jeden — dla reszty filtr już
// nie pasuje (bez „sprawdź, potem zapisz”). Potem tylko odczyt, by
// powiedzieć dlaczego:
// - brak / cudza / publiczna → NOT_FOUND
// - z MCP (opłaca ją klient Stripe'em) → NOT_CONFIRMABLE
// - już potwierdzona przez partnera → ten sam kod (ponowienie po timeoucie)
// - opłacona przez klienta Stripe'em → ALREADY_PAID (bilet jest, ale to nie
//   sprzedaż partnera — nie trafia do rozliczenia)
// - wygasła (także jeszcze nieposprzątana: liczy się expiresAt) → 410
export async function confirmPartnerSale(
  partnerId: string,
  reservationId: string,
  now: Date,
): Promise<ConfirmPartnerSaleResult> {
  if (!/^[0-9a-f]{24}$/i.test(reservationId)) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: "Nie ma takiej rezerwacji",
    };
  }
  const _id = new ObjectId(reservationId);
  const reservations = reservationsCollection();

  for (let attempt = 1; attempt <= MAX_CODE_ATTEMPTS; attempt++) {
    try {
      const updated = await reservations.findOneAndUpdate(
        {
          _id,
          partnerId,
          status: "held",
          expiresAt: { $gt: now },
          channel: { $ne: "mcp" },
          // Partner dostał już reservation.expired — biletu nie będzie.
          partnerExpiredAt: { $exists: false },
        },
        {
          $set: {
            status: "purchased",
            code: generateTicketCode(),
            paidAt: now,
            paidVia: "partner",
          },
        },
        { returnDocument: "after", projection: { code: 1 } },
      );
      if (updated?.code) {
        // Idempotentne (_id zdarzenia stały); scheduled reservation.expired
        // rozstrzygnie się jako cancelled.
        await enqueueTicketPurchased(reservationId, now);
        return { ok: true, code: updated.code };
      }
      break;
    } catch (error) {
      // E11000 może tu dać tylko kolizja kodu biletu → losujemy nowy.
      const codeCollision =
        error instanceof MongoServerError && error.code === DUPLICATE_KEY;
      if (!codeCollision || attempt === MAX_CODE_ATTEMPTS) throw error;
    }
  }

  const existing = await reservations.findOne(
    { _id, partnerId },
    { projection: { status: 1, code: 1, channel: 1, paidVia: 1 } },
  );
  if (!existing) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: "Nie ma takiej rezerwacji",
    };
  }
  if (existing.channel === "mcp") return { ok: false, code: "NOT_CONFIRMABLE" };
  if (existing.status === "purchased" && existing.code) {
    if (existing.paidVia === "partner") {
      // Ponowienie: dokańczamy też zdarzenie, gdyby pierwsze żądanie
      // przerwało się między zapisem biletu a outboxem.
      await enqueueTicketPurchased(reservationId, now);
      return { ok: true, code: existing.code };
    }
    return {
      ok: false,
      code: "ALREADY_PAID",
      message: "Tę rezerwację opłacił już klient — nie potwierdzaj jej",
    };
  }
  return { ok: false, code: "RESERVATION_EXPIRED" };
}
