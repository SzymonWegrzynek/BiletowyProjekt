import { randomUUID } from "node:crypto";
import { Collection, ObjectId } from "mongodb";
import Stripe from "stripe";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { GET as getEvent } from "@/app/api/events/[id]/route";
import { POST as createReservation } from "@/app/api/reservations/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  loyaltyAccountsCollection,
  loyaltyOperationsCollection,
  reservationsCollection,
  waitlistCollection,
} from "@/lib/db";
import type { WaitlistEntry } from "@/lib/schemas";
import {
  advanceWaitlist,
  leaveWaitlist,
  listWaitlistWork,
  markOfferMissed,
  waitlistPosition,
} from "@/lib/waitlist-queue";
import {
  createFakeVoucherify,
  type FakeVoucherify,
} from "./fixtures/fake-voucherify";

// Stripe, Voucherify i Resend w testach są zamockowane — żadnych prawdziwych
// zapytań. Kolejkę (kartę A) zastępuje bezpośredni zapis do kolekcji
// waitlist — tak jak pozwala „start na zaślepkach” z opisu Etapu IV.
const stripeMock = vi.hoisted(() => ({ refund: vi.fn() }));
const voucherify = vi.hoisted(() => ({
  join: vi.fn(),
  get: vi.fn(),
  adjust: vi.fn(),
  has: vi.fn(),
}));

vi.mock("@/lib/stripe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stripe")>()),
  getStripe: () => ({ refunds: { create: stripeMock.refund } }),
}));

vi.mock("@/lib/voucherify", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/voucherify")>()),
  joinLoyaltyProgram: (...args: unknown[]) => voucherify.join(...args),
  getLoyaltyCard: (...args: unknown[]) => voucherify.get(...args),
  adjustLoyaltyBalance: (...args: unknown[]) => voucherify.adjust(...args),
  hasLoyaltyTransaction: (...args: unknown[]) => voucherify.has(...args),
}));

const SECRET = "whsec_test_waitlist_queue";
const RUN = randomUUID().slice(0, 8);
let fake: FakeVoucherify;
const resendFetch = vi.fn();

beforeEach(() => {
  fake = createFakeVoucherify();
  voucherify.join.mockReset().mockImplementation(fake.join);
  voucherify.get.mockReset().mockImplementation(fake.get);
  voucherify.adjust.mockReset().mockImplementation(fake.adjust);
  voucherify.has.mockReset().mockImplementation(fake.has);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", SECRET);
  // Bez klucza Resenda maile ofert czekają jako "pending" (test maila
  // włącza go osobno). fetch zawsze zamockowany — nic nie wychodzi na zewnątrz.
  vi.stubEnv("RESEND_API_KEY", "");
  resendFetch
    .mockReset()
    .mockImplementation(async () => Response.json({ id: `msg-${RUN}` }));
  vi.stubGlobal("fetch", resendFetch);
  stripeMock.refund.mockReset().mockResolvedValue({ id: "re_test" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.skipIf(!process.env.MONGODB_URI)(
  "karta B: miejsce dla pierwszej osoby z kolejki",
  () => {
    const events: string[] = [];
    let counter = 0;

    // Wydarzenie jak waitlist-test: dokładnie dwa miejsca.
    async function twoSeatEvent(seats = ["A1", "A2"]) {
      counter += 1;
      const _id = `test-queue-${RUN}-${counter}`;
      events.push(_id);
      await eventsCollection().insertOne({
        _id,
        title: "Lista oczekujących (test)",
        date: "2026-12-15",
        time: "19:00",
        stage: "Scena Kameralna",
        price: 4500,
        seats,
      });
      return _id;
    }

    async function reserve(eventId: string, seatId: string, who: string) {
      const res = await createReservation(
        new Request("http://test/api/reservations", {
          method: "POST",
          body: JSON.stringify({
            eventId,
            seatId,
            customerName: who,
            email: `${who}-${RUN}@example.com`,
          }),
        }),
      );
      return {
        status: res.status,
        body: (await res.json()) as { reservationId?: string; code?: string },
      };
    }

    // Sold out: oba miejsca zarezerwowane przez zwykłych klientów.
    async function soldOutEvent() {
      const eventId = await twoSeatEvent();
      const a1 = await reserve(eventId, "A1", "pierwszy");
      const a2 = await reserve(eventId, "A2", "drugi");
      expect([a1.status, a2.status]).toEqual([201, 201]);
      return {
        eventId,
        a1: a1.body.reservationId!,
        a2: a2.body.reservationId!,
      };
    }

    let joined = 0;
    async function join(eventId: string, name: string) {
      joined += 1;
      const entry: WaitlistEntry = {
        _id: new ObjectId(),
        eventId,
        // Osobny adres na każdy zapis: konta punktów z innych testów
        // nie mieszają się z nową atrapą Voucherify.
        email: `delivered+${name}${joined}-${RUN}@resend.dev`,
        customerName: name,
        status: "waiting",
        // Rosnący czas zapisu — kolejność kolejki jest jednoznaczna.
        joinedAt: new Date(Date.now() - 600_000 + joined * 1000),
      };
      await waitlistCollection().insertOne(entry);
      return entry._id.toHexString();
    }

    const entry = (id: string) =>
      waitlistCollection().findOne({ _id: new ObjectId(id) });
    const reservation = (id: string) =>
      reservationsCollection().findOne({ _id: new ObjectId(id) });
    const expire = (reservationId: string) =>
      reservationsCollection().updateOne(
        { _id: new ObjectId(reservationId) },
        { $set: { expiresAt: new Date(Date.now() - 1000) } },
      );
    // Oferta wygasa razem ze swoją rezerwacją.
    async function expireOffer(waitlistId: string) {
      const current = await entry(waitlistId);
      await expire(current!.reservationId!);
      await waitlistCollection().updateOne(
        { _id: new ObjectId(waitlistId) },
        { $set: { offerExpiresAt: new Date(Date.now() - 1000) } },
      );
    }
    async function takenSeats(eventId: string) {
      const res = await getEvent(new Request("http://test"), {
        params: Promise.resolve({ id: eventId }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { takenSeats: string[] }).takenSeats.sort();
    }
    async function seatOwners(eventId: string) {
      const now = new Date();
      return reservationsCollection()
        .find({
          eventId,
          $or: [
            { status: "purchased" },
            { status: "held", expiresAt: { $gt: now } },
          ],
        })
        .toArray();
    }

    function paidSession(reservationId: string, amountTotal = 4500) {
      const sessionId = `cs_test_${randomUUID()}`;
      const body = JSON.stringify({
        id: `evt_${randomUUID()}`,
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            id: sessionId,
            object: "checkout.session",
            client_reference_id: reservationId,
            metadata: { reservationId },
            payment_status: "paid",
            payment_intent: `pi_${sessionId}`,
            amount_total: amountTotal,
          },
        },
      });
      return webhook(
        new Request("http://test/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "stripe-signature": Stripe.webhooks.generateTestHeaderString({
              payload: body,
              secret: SECRET,
            }),
          },
          body,
        }),
      );
    }

    beforeAll(async () => {
      await ensureIndexes();
    });

    afterAll(async () => {
      await waitlistCollection().deleteMany({ eventId: { $in: events } });
      await reservationsCollection().deleteMany({ eventId: { $in: events } });
      await eventsCollection().deleteMany({ _id: { $in: events } });
      const mine = { $regex: `-${RUN}@` };
      await loyaltyAccountsCollection().deleteMany({ _id: mine });
      await loyaltyOperationsCollection().deleteMany({ email: mine });
      await getClient().close();
    });

    it("scenariusz waitlist-test: zwolnione miejsce → oferta dla pierwszej, brak zapłaty → dla drugiej, pusta kolejka → miejsce wraca do puli", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      const ela = await join(eventId, "ela");

      // Rezerwacja A1 wygasa — pierwszy odczyt widowni oddaje miejsce Oli.
      await expire(a1);
      expect(await takenSeats(eventId)).toEqual(["A1", "A2"]);
      const offered = await entry(ola);
      expect(offered).toMatchObject({
        status: "offered",
        seatId: "A1",
        mail: { status: "pending" },
      });
      const offer = await reservation(offered!.reservationId!);
      expect(offer).toMatchObject({
        eventId,
        seatId: "A1",
        status: "held",
        email: offered!.email,
        customerName: "ola",
        amount: 4500,
        waitlistId: ola,
      });
      // Oferta czeka dokładnie tyle, co rezerwacja (RESERVATION_TTL_MINUTES).
      expect(offer!.expiresAt.getTime()).toBe(
        offered!.offerExpiresAt!.getTime(),
      );
      expect(offer!.expiresAt.getTime()).toBeGreaterThan(Date.now());
      expect(await reservation(a1)).toBeNull();
      expect((await entry(ela))!.status).toBe("waiting");

      // Ola nie płaci — miejsce dostaje Ela, Ola ma missed.
      await expireOffer(ola);
      expect(await takenSeats(eventId)).toEqual(["A1", "A2"]);
      expect(await entry(ola)).toMatchObject({
        status: "missed",
        missedReason: "expired",
      });
      expect(await entry(ela)).toMatchObject({
        status: "offered",
        seatId: "A1",
      });

      // Ela też nie płaci, kolejka pusta → A1 wolne, zwykła rezerwacja działa.
      await expireOffer(ela);
      expect(await takenSeats(eventId)).toEqual(["A2"]);
      expect((await entry(ela))!.status).toBe("missed");
      expect((await reserve(eventId, "A1", "trzeci")).status).toBe(201);
    });

    it("opłacona oferta → bilet i wpis done; druga osoba dalej czeka", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      const ela = await join(eventId, "ela");
      await expire(a1);
      await advanceWaitlist(eventId);
      const { reservationId } = (await entry(ola))!;

      expect((await paidSession(reservationId!)).status).toBe(200);
      expect((await reservation(reservationId!))!.status).toBe("purchased");
      expect((await entry(ola))!.status).toBe("done");
      // Ponowiony webhook niczego nie psuje.
      expect((await paidSession(reservationId!)).status).toBe(200);
      expect((await entry(ola))!.status).toBe("done");

      // Po terminie oferty opłacone miejsce zostaje przy Oli.
      await waitlistCollection().updateOne(
        { _id: new ObjectId(ola) },
        { $set: { offerExpiresAt: new Date(Date.now() - 1000) } },
      );
      await advanceWaitlist(eventId);
      expect((await entry(ola))!.status).toBe("done");
      expect((await entry(ela))!.status).toBe("waiting");
    });

    it("spóźniona płatność za ofertę, gdy nikt nie przejął miejsca → bilet, wpis missed → done", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      await expire(a1);
      await advanceWaitlist(eventId);
      const { reservationId } = (await entry(ola))!;

      await expireOffer(ola);
      await advanceWaitlist(eventId);
      expect((await entry(ola))!.status).toBe("missed");

      expect((await paidSession(reservationId!)).status).toBe(200);
      expect(stripeMock.refund).not.toHaveBeenCalled();
      expect((await reservation(reservationId!))!.status).toBe("purchased");
      expect((await entry(ola))!.status).toBe("done");
    });

    it("zagrożenie: spóźniona płatność poprzedniego właściciela po przejęciu miejsca przez ofertę → zwrot", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      await expire(a1);
      await advanceWaitlist(eventId);

      // Pierwszy klient płaci za wygasłą rezerwację A1 — miejsce ma już Ola.
      expect((await paidSession(a1)).status).toBe(200);
      expect(stripeMock.refund).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ reason: "reservation_gone" }),
        }),
        expect.anything(),
      );
      const owners = await seatOwners(eventId);
      expect(owners.filter((r) => r.seatId === "A1")).toHaveLength(1);
      expect((await entry(ola))!.status).toBe("offered");
    });

    it("C → B: odrzucony mail → missed, miejsce od razu dla następnej osoby; powtórka bez zmian", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      const ela = await join(eventId, "ela");
      await expire(a1);
      await advanceWaitlist(eventId);
      const olaOffer = (await entry(ola))!.reservationId!;

      expect(await markOfferMissed(ola)).toBe("missed");
      expect(await entry(ola)).toMatchObject({
        status: "missed",
        missedReason: "bounced",
      });
      expect(await reservation(olaOffer)).toBeNull();
      expect(await entry(ela)).toMatchObject({
        status: "offered",
        seatId: "A1",
      });

      expect(await markOfferMissed(ola)).toBe("unchanged");
      expect(await markOfferMissed("zle-id")).toBe("unchanged");
      expect(
        (await seatOwners(eventId)).filter((r) => r.seatId === "A1"),
      ).toHaveLength(1);
    });

    it("C → B: odrzucony mail po opłaceniu oferty → bilet zostaje", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      await join(eventId, "ela");
      await expire(a1);
      await advanceWaitlist(eventId);
      const { reservationId } = (await entry(ola))!;
      // Bilet zapisany, a wpis jeszcze offered (np. awaria przed markOfferPaid).
      await reservationsCollection().updateOne(
        { _id: new ObjectId(reservationId!) },
        { $set: { status: "purchased", code: `TEA-${RUN.toUpperCase()}` } },
      );

      expect(await markOfferMissed(ola)).toBe("paid");
      expect((await entry(ola))!.status).toBe("done");
      expect((await reservation(reservationId!))!.status).toBe("purchased");
    });

    it("wypisanie: waiting → left (dwa razy to samo), offered → left i miejsce dla następnej, opłacone → done", async () => {
      const { eventId, a1, a2 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      const ela = await join(eventId, "ela");
      const ula = await join(eventId, "ula");

      expect(await leaveWaitlist(ula)).toBe("left");
      expect(await leaveWaitlist(ula)).toBe("left");

      await expire(a1);
      await advanceWaitlist(eventId);
      const olaOffer = (await entry(ola))!.reservationId!;
      expect(await leaveWaitlist(ola)).toBe("left");
      expect(await reservation(olaOffer)).toBeNull();
      expect(await entry(ela)).toMatchObject({
        status: "offered",
        seatId: "A1",
      });
      expect(await leaveWaitlist(ola)).toBe("left");

      // Ela płaci, potem klika „Wypisz mnie” — bilet zostaje.
      const elaOffer = (await entry(ela))!.reservationId!;
      expect((await paidSession(elaOffer)).status).toBe(200);
      expect(await leaveWaitlist(ela)).toBe("done");
      expect((await reservation(elaOffer))!.status).toBe("purchased");

      expect(await leaveWaitlist(new ObjectId().toHexString())).toBeNull();
      expect(await leaveWaitlist("zle-id")).toBeNull();
      expect((await reservation(a2))!.status).toBe("held");
    });

    it("position: 1, 2, 3; po wypisaniu drugiej osoby trzecia ma 2; po ofercie 0", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ids = [
        await join(eventId, "ola"),
        await join(eventId, "ela"),
        await join(eventId, "ula"),
      ];
      const position = async (id: string) =>
        waitlistPosition((await entry(id))!);
      expect(await Promise.all(ids.map(position))).toEqual([1, 2, 3]);
      await leaveWaitlist(ids[1]!);
      expect(await position(ids[2]!)).toBe(2);
      await expire(a1);
      await advanceWaitlist(eventId);
      expect(await position(ids[0]!)).toBe(0);
      expect(await position(ids[2]!)).toBe(1);
    });

    it("zagrożenie: 10 równoległych wyzwalaczy → jedna oferta na jedno zwolnione miejsce", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const queue = [
        await join(eventId, "ola"),
        await join(eventId, "ela"),
        await join(eventId, "ula"),
      ];
      await expire(a1);

      await Promise.all(
        Array.from({ length: 10 }, () => advanceWaitlist(eventId)),
      );

      const states = await Promise.all(
        queue.map(async (id) => (await entry(id))!),
      );
      expect(states.map((s) => s.status)).toEqual([
        "offered",
        "waiting",
        "waiting",
      ]);
      const owners = await seatOwners(eventId);
      expect(owners.map((r) => r.seatId).sort()).toEqual(["A1", "A2"]);
      expect(owners.find((r) => r.seatId === "A1")!.waitlistId).toBe(queue[0]);
    });

    it("zagrożenie: dwa zwolnione miejsca, równoległe wyzwalacze → dwie różne osoby, nikt nie ma dwóch miejsc", async () => {
      const { eventId, a1, a2 } = await soldOutEvent();
      const queue = [
        await join(eventId, "ola"),
        await join(eventId, "ela"),
        await join(eventId, "ula"),
      ];
      await expire(a1);
      await expire(a2);

      await Promise.all(
        Array.from({ length: 10 }, () => advanceWaitlist(eventId)),
      );

      const states = await Promise.all(
        queue.map(async (id) => (await entry(id))!),
      );
      expect(states.map((s) => s.status)).toEqual([
        "offered",
        "offered",
        "waiting",
      ]);
      expect(
        states
          .map((s) => s.seatId)
          .slice(0, 2)
          .sort(),
      ).toEqual(["A1", "A2"]);
      const owners = await seatOwners(eventId);
      expect(owners).toHaveLength(2);
      expect(new Set(owners.map((r) => r.waitlistId)).size).toBe(2);
    });

    it("zagrożenie: zwykła rezerwacja zwolnionego miejsca przy niepustej kolejce → 409, miejsce dostaje kolejka", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      await expire(a1);

      const results = await Promise.all([
        ...Array.from({ length: 8 }, (_, i) =>
          reserve(eventId, "A1", `obcy${i}`),
        ),
        advanceWaitlist(eventId).then(() => ({ status: 0 })),
        advanceWaitlist(eventId).then(() => ({ status: 0 })),
      ]);
      const statuses = results.map((r) => r.status).filter((s) => s !== 0);
      expect(statuses.every((s) => s === 409)).toBe(true);

      const owners = (await seatOwners(eventId)).filter(
        (r) => r.seatId === "A1",
      );
      expect(owners).toHaveLength(1);
      expect(owners[0]!.waitlistId).toBe(ola);
      expect((await entry(ola))!.status).toBe("offered");
    });

    it("bez kolejki zwolnione miejsce działa jak w Etapie I", async () => {
      const { eventId, a1 } = await soldOutEvent();
      await expire(a1);
      expect((await reserve(eventId, "A1", "obcy")).status).toBe(201);
      expect(await advanceWaitlist(eventId)).toEqual({
        closed: 0,
        offered: 0,
        mails: 0,
      });
    });

    it("zagrożenie: wypisanie w trakcie nadawania oferty → nikt nie zostaje z miejscem bez wpisu offered", async () => {
      for (let round = 0; round < 5; round++) {
        const { eventId, a1 } = await soldOutEvent();
        const ola = await join(eventId, "ola");
        const ela = await join(eventId, "ela");
        await expire(a1);

        await Promise.all([
          leaveWaitlist(ola),
          advanceWaitlist(eventId),
          advanceWaitlist(eventId),
        ]);
        // Kolejny wyzwalacz porządkuje to, co zostało.
        await advanceWaitlist(eventId);

        expect((await entry(ola))!.status).toBe("left");
        expect(await entry(ela)).toMatchObject({
          status: "offered",
          seatId: "A1",
        });
        const owners = (await seatOwners(eventId)).filter(
          (r) => r.seatId === "A1",
        );
        expect(owners).toHaveLength(1);
        expect(owners[0]!.waitlistId).toBe(ela);
      }
    });

    it("brak crona: mail z ofertą wychodzi przy wyzwalaczu, także gdy pierwsza wysyłka się nie udała", async () => {
      vi.stubEnv("RESEND_API_KEY", "re_test_mock");
      vi.stubEnv("RESEND_FROM", "Teatr <onboarding@resend.dev>");
      vi.stubEnv("RESEND_MODE", "test");
      vi.stubEnv("APP_URL", "https://teatr.example");
      const { eventId, a1 } = await soldOutEvent();
      const ola = await join(eventId, "ola");
      await expire(a1);

      // Resend nie odpowiada przy ofercie — oferta i tak powstaje.
      resendFetch.mockRejectedValueOnce(new Error("timeout"));
      await takenSeats(eventId);
      expect(await entry(ola)).toMatchObject({
        status: "offered",
        mail: { status: "failed" },
      });

      // Następny wyzwalacz po czasie ponowienia wysyła ten sam mail.
      await waitlistCollection().updateOne(
        { _id: new ObjectId(ola) },
        { $set: { "mail.nextAttemptAt": new Date(0) } },
      );
      const work = await listWaitlistWork();
      expect(work.find((w) => w.eventId === eventId)).toMatchObject({
        offered: 1,
        mailsWaiting: 1,
      });
      await takenSeats(eventId);
      const sent = await entry(ola);
      expect(sent!.mail).toMatchObject({
        status: "sent",
        messageId: `msg-${RUN}`,
      });
      expect(resendFetch).toHaveBeenCalledTimes(2);
      const body = JSON.parse(resendFetch.mock.calls[1]![1].body as string);
      expect(body.to).toEqual([sent!.email]);
      expect(body.text).toContain(
        `https://teatr.example/rezerwacja/${sent!.reservationId}`,
      );
    });

    it("błąd kolejki nie psuje odczytu widowni ani rezerwacji", async () => {
      const { eventId } = await soldOutEvent();
      await join(eventId, "ola");
      // Awaria odczytu kolejki, bez uszkadzania planu używanego także przez API A.
      const failure = vi.spyOn(Collection.prototype, "countDocuments");
      failure.mockRejectedValueOnce(new Error("Awaria kolejki"));
      expect(await takenSeats(eventId)).toEqual(["A1", "A2"]);
      expect(console.error).toHaveBeenCalled();
      failure.mockRejectedValueOnce(new Error("Awaria kolejki"));
      const response = await createReservation(
        new Request("http://test/api/reservations", {
          method: "POST",
          body: JSON.stringify({
            eventId,
            seatId: "A1",
            customerName: "Inny widz",
            email: "other@example.com",
          }),
        }),
      );
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe("SEAT_TAKEN");
    });
  },
);
