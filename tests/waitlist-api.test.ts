import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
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
import { GET as getEvents } from "@/app/api/events/route";
import { GET as getEvent } from "@/app/api/events/[id]/route";
import { POST as joinWaitlist } from "@/app/api/events/[id]/waitlist/route";
import { POST as createReservation } from "@/app/api/reservations/route";
import { POST as checkout } from "@/app/api/reservations/[id]/checkout/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import {
  DELETE as leaveWaitlistRoute,
  GET as getWaitlist,
} from "@/app/api/waitlist/[id]/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  loyaltyAccountsCollection,
  loyaltyOperationsCollection,
  checkoutAttemptsCollection,
  reservationsCollection,
  waitlistCollection,
} from "@/lib/db";
import { getLoyaltyBalance } from "@/lib/loyalty-account";
import { advanceWaitlist } from "@/lib/waitlist-queue";
import {
  createFakeVoucherify,
  type FakeVoucherify,
} from "./fixtures/fake-voucherify";

// Etap IV, karty Pawła: A (waitlist-test, plan miejsc, soldOut; zapis, stan
// i wypisanie), zagrożenia „podwójny zapis, wypisanie w trakcie oferty,
// zły request” i „płatność za miejsce z listy po czasie oferty”.
// Stripe, Voucherify i Resend zawsze zamockowane — żadnych prawdziwych zapytań.

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: async () => {},
}));

const stripeMock = vi.hoisted(() => ({
  create: vi.fn(),
  expire: vi.fn(),
  retrieve: vi.fn(),
  refund: vi.fn(),
}));
const voucherify = vi.hoisted(() => ({
  join: vi.fn(),
  get: vi.fn(),
  adjust: vi.fn(),
  has: vi.fn(),
}));

vi.mock("@/lib/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe")>();
  return {
    ...actual,
    getStripe: () => ({
      checkout: {
        sessions: {
          create: stripeMock.create,
          expire: stripeMock.expire,
          retrieve: stripeMock.retrieve,
        },
      },
      refunds: { create: stripeMock.refund },
    }),
    expireCheckoutSessionQuietly: async (id: string) => {
      try {
        return (await stripeMock.expire(id))?.status === "expired";
      } catch {
        return false;
      }
    },
  };
});

vi.mock("@/lib/voucherify", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/voucherify")>()),
  joinLoyaltyProgram: (...args: unknown[]) => voucherify.join(...args),
  getLoyaltyCard: (...args: unknown[]) => voucherify.get(...args),
  adjustLoyaltyBalance: (...args: unknown[]) => voucherify.adjust(...args),
  hasLoyaltyTransaction: (...args: unknown[]) => voucherify.has(...args),
}));

const SECRET = "whsec_test_waitlist_api";
const RUN = randomUUID().slice(0, 8);
let fake: FakeVoucherify;

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://kasa.example.com");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", SECRET);
  // Bez klucza Resenda maile ofert czekają jako "pending"; fetch i tak
  // zamockowany, nic nie wychodzi na zewnątrz.
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ id: `msg-${RUN}` })),
  );
  stripeMock.create.mockReset().mockImplementation(async () => {
    const id = `cs_test_waitlist_${randomUUID()}`;
    return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
  });
  stripeMock.expire
    .mockReset()
    .mockImplementation(async (id: string) => ({ id, status: "expired" }));
  stripeMock.retrieve.mockReset();
  stripeMock.refund.mockReset().mockResolvedValue({ id: "re_test" });
  fake = createFakeVoucherify();
  voucherify.join.mockReset().mockImplementation(fake.join);
  voucherify.get.mockReset().mockImplementation(fake.get);
  voucherify.adjust.mockReset().mockImplementation(fake.adjust);
  voucherify.has.mockReset().mockImplementation(fake.has);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

type JoinBody = {
  waitlistId?: string;
  position?: number;
  code?: string;
  error?: string;
};
type StatusBody = {
  status?: string;
  position?: number;
  reservationId?: string;
  offerExpiresAt?: string;
  code?: string;
};

async function join(
  eventId: string,
  body: unknown,
  { ip, raw }: { ip?: string; raw?: string } = {},
) {
  const res = await joinWaitlist(
    new Request(`http://test/api/events/${eventId}/waitlist`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(ip ? { "x-forwarded-for": ip } : {}),
      },
      body: raw ?? JSON.stringify(body),
    }),
    ctx(eventId),
  );
  return { res, body: (await res.json()) as JoinBody };
}

async function status(waitlistId: string) {
  const res = await getWaitlist(new Request("http://test"), ctx(waitlistId));
  return { res, body: (await res.json()) as StatusBody };
}

async function leave(waitlistId: string) {
  const res = await leaveWaitlistRoute(
    new Request("http://test", { method: "DELETE" }),
    ctx(waitlistId),
  );
  return { res, body: (await res.json()) as StatusBody };
}

async function eventView(eventId: string) {
  const res = await getEvent(new Request("http://test"), ctx(eventId));
  return {
    res,
    body: (await res.json()) as {
      event: { seats?: string[] };
      takenSeats: string[];
      soldOut: boolean;
    },
  };
}

describe.skipIf(!process.env.MONGODB_URI)("Etap IV — karty Pawła", () => {
  const events: string[] = [];
  let counter = 0;

  // Wydarzenie jak waitlist-test (A1, A2); własne id — testy z innych
  // plików używają prawdziwego "waitlist-test" równolegle.
  async function twoSeatEvent() {
    counter += 1;
    const _id = `test-wl-api-${RUN}-${counter}`;
    events.push(_id);
    await eventsCollection().insertOne({
      _id,
      title: "Lista oczekujących (test API)",
      date: "2026-12-15",
      time: "19:00",
      stage: "Scena Kameralna",
      price: 4500,
      seats: ["A1", "A2"],
    });
    return _id;
  }

  const email = (who: string) => `${who}-${RUN}@example.com`;

  async function reserve(eventId: string, seatId: string, who: string) {
    const res = await createReservation(
      new Request("http://test/api/reservations", {
        method: "POST",
        body: JSON.stringify({
          eventId,
          seatId,
          customerName: who,
          email: email(who),
        }),
      }),
    );
    return {
      status: res.status,
      body: (await res.json()) as { reservationId?: string; code?: string },
    };
  }

  async function soldOutEvent() {
    const eventId = await twoSeatEvent();
    const a1 = await reserve(eventId, "A1", "kupiec1");
    const a2 = await reserve(eventId, "A2", "kupiec2");
    expect([a1.status, a2.status]).toEqual([201, 201]);
    return {
      eventId,
      a1: a1.body.reservationId!,
      a2: a2.body.reservationId!,
    };
  }

  async function joinAs(eventId: string, who: string) {
    const { res, body } = await join(eventId, {
      email: email(who),
      customerName: who,
    });
    expect(res.status).toBe(201);
    return body.waitlistId!;
  }

  const entry = (id: string) =>
    waitlistCollection().findOne({ _id: new ObjectId(id) });
  const reservation = (id: string) =>
    reservationsCollection().findOne({ _id: new ObjectId(id) });
  const expireReservation = (id: string) =>
    reservationsCollection().updateOne(
      { _id: new ObjectId(id) },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
  async function expireOffer(waitlistId: string) {
    const current = await entry(waitlistId);
    await expireReservation(current!.reservationId!);
    await waitlistCollection().updateOne(
      { _id: new ObjectId(waitlistId) },
      { $set: { offerExpiresAt: new Date(Date.now() - 1000) } },
    );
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

  function pay(reservationId: string, body?: unknown) {
    return checkout(
      new Request("http://test", {
        method: "POST",
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      }),
      ctx(reservationId),
    );
  }
  function lastCreate() {
    const params = stripeMock.create.mock.calls.at(-1)![0] as {
      line_items: { price_data: { unit_amount: number } }[];
      metadata: Record<string, string>;
    };
    return {
      unitAmount: params.line_items[0].price_data.unit_amount,
      metadata: params.metadata,
    };
  }
  function paid(
    reservationId: string,
    sessionId: string,
    amountTotal: number,
    attemptId?: string,
  ) {
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`,
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          object: "checkout.session",
          client_reference_id: reservationId,
          metadata: { reservationId, ...(attemptId ? { attemptId } : {}) },
          payment_status: "paid",
          payment_intent: `pi_${sessionId}`,
          amount_total: amountTotal,
          status: "complete",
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
    const reservationIds = (
      await reservationsCollection()
        .find({ eventId: { $in: events } }, { projection: { _id: 1 } })
        .toArray()
    ).map(({ _id }) => _id.toHexString());
    await checkoutAttemptsCollection().deleteMany({
      reservationId: { $in: reservationIds },
    });
    await waitlistCollection().deleteMany({ eventId: { $in: events } });
    await reservationsCollection().deleteMany({ eventId: { $in: events } });
    await eventsCollection().deleteMany({ _id: { $in: events } });
    const mine = { $regex: `-${RUN}@` };
    await loyaltyAccountsCollection().deleteMany({ _id: mine });
    await loyaltyOperationsCollection().deleteMany({ email: mine });
    await getClient().close();
  });

  describe("karta A: plan miejsc i soldOut", () => {
    it("GET /api/events podaje plan miejsc wydarzenia z planem", async () => {
      const eventId = await twoSeatEvent();
      const list = (await (await getEvents()).json()) as {
        _id: string;
        seats?: string[];
      }[];
      expect(list.find(({ _id }) => _id === eventId)?.seats).toEqual([
        "A1",
        "A2",
      ]);
    });

    it("0 / 1 / 2 zajęte → soldOut false / false / true; wygasła rezerwacja → false", async () => {
      const eventId = await twoSeatEvent();
      let view = await eventView(eventId);
      expect(view.res.status).toBe(200);
      expect(view.body.event.seats).toEqual(["A1", "A2"]);
      expect(view.body).toMatchObject({ takenSeats: [], soldOut: false });

      const a1 = await reserve(eventId, "A1", "s1");
      view = await eventView(eventId);
      expect(view.body.soldOut).toBe(false);

      await reserve(eventId, "A2", "s2");
      view = await eventView(eventId);
      expect(view.body.takenSeats.sort()).toEqual(["A1", "A2"]);
      expect(view.body.soldOut).toBe(true);

      await expireReservation(a1.body.reservationId!);
      view = await eventView(eventId);
      expect(view.body).toMatchObject({ takenSeats: ["A2"], soldOut: false });
    });

    it("miejsce spoza planu → 400, nic nie zapisane", async () => {
      const eventId = await twoSeatEvent();
      const res = await reserve(eventId, "B5", "poza");
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(await reservationsCollection().countDocuments({ eventId })).toBe(
        0,
      );
    });
  });

  describe("karta A: zapis, stan i wypisanie", () => {
    it("wyprzedane: zapis 201, pozycje 1–3; po wypisaniu drugiej trzecia ma 2", async () => {
      const { eventId } = await soldOutEvent();
      const ids: string[] = [];
      for (const [i, who] of ["ola", "ela", "ala"].entries()) {
        const { res, body } = await join(eventId, {
          email: email(who),
          customerName: who,
        });
        expect(res.status).toBe(201);
        expect(body.position).toBe(i + 1);
        ids.push(body.waitlistId!);
      }
      expect((await status(ids[2])).body).toEqual({
        status: "waiting",
        position: 3,
      });

      const left = await leave(ids[1]);
      expect(left.res.status).toBe(200);
      expect(left.body).toEqual({ status: "left", position: 0 });
      // Ponowne wypisanie — ta sama odpowiedź.
      const again = await leave(ids[1]);
      expect(again.res.status).toBe(200);
      expect(again.body).toEqual(left.body);

      expect((await status(ids[2])).body).toEqual({
        status: "waiting",
        position: 2,
      });
      expect((await status(ids[1])).body).toEqual({
        status: "left",
        position: 0,
      });
    });

    it("GET: no-store, bez e-maila i imienia; złe / nieistniejące id → 404", async () => {
      const { eventId } = await soldOutEvent();
      const id = await joinAs(eventId, "prywatna");
      const { res, body } = await status(id);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(JSON.stringify(body)).not.toContain("prywatna");
      expect(Object.keys(body).sort()).toEqual(["position", "status"]);

      for (const bad of ["nie-id", "123", new ObjectId().toHexString()]) {
        expect((await status(bad)).res.status).toBe(404);
        expect((await leave(bad)).res.status).toBe(404);
      }
    });

    it("niewyprzedane → 409 NOT_SOLD_OUT i nic nie zapisane", async () => {
      const eventId = await twoSeatEvent();
      await reserve(eventId, "A1", "jeden");
      const { res, body } = await join(eventId, {
        email: email("za-wczesnie"),
        customerName: "Za wcześnie",
      });
      expect(res.status).toBe(409);
      expect(body.code).toBe("NOT_SOLD_OUT");
      expect(await waitlistCollection().countDocuments({ eventId })).toBe(0);
    });

    it("limit zapisów z jednego IP → 429 z Retry-After, inny IP zapisuje się normalnie", async () => {
      vi.stubEnv("WAITLIST_RATE_LIMIT", "2");
      const { eventId } = await soldOutEvent();
      const ip = `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
      // 2 × limit + 1 prób: nawet gdy w trakcie zacznie się nowe okno 10 s,
      // co najmniej jedna musi dostać 429 (w dwóch oknach mieszczą się 4).
      const attempts = [];
      for (const who of ["l1", "l2", "l3", "l4", "l5"]) {
        attempts.push({
          who,
          ...(await join(
            eventId,
            { email: email(who), customerName: who },
            { ip },
          )),
        });
      }
      expect(attempts[0].res.status).toBe(201);
      const limited = attempts.filter((a) => a.res.status === 429);
      expect(limited.length).toBeGreaterThanOrEqual(1);
      expect(attempts.every((a) => [201, 429].includes(a.res.status))).toBe(
        true,
      );
      for (const a of limited) {
        expect(a.body.code).toBe("RATE_LIMITED");
        expect(Number(a.res.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(
          await waitlistCollection().countDocuments({
            eventId,
            email: email(a.who),
          }),
        ).toBe(0);
      }
      const other = await join(
        eventId,
        { email: email(limited[0].who), customerName: limited[0].who },
        { ip: `10.8.${Math.floor(Math.random() * 250)}.1` },
      );
      expect(other.res.status).toBe(201);
    });
  });

  describe("zagrożenie: podwójny zapis, wypisanie w trakcie oferty, zły request", () => {
    it("ponowny zapis (inna wielkość liter, spacje) → 200, ten sam waitlistId i pozycja", async () => {
      const { eventId } = await soldOutEvent();
      await joinAs(eventId, "pierwsza");
      const first = await join(eventId, {
        email: email("dubel"),
        customerName: "Dubel",
      });
      expect(first.res.status).toBe(201);
      const second = await join(eventId, {
        email: `  ${email("DUBEL").toUpperCase()} `,
        customerName: "Dubel inaczej",
      });
      expect(second.res.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(first.body.position).toBe(2);
      expect(
        await waitlistCollection().countDocuments({
          eventId,
          email: email("dubel"),
        }),
      ).toBe(1);
    });

    it("20 równoległych zapisów tego samego e-maila → jeden wpis, ta sama odpowiedź", async () => {
      const { eventId } = await soldOutEvent();
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          join(eventId, { email: email("klik"), customerName: "Klik" }),
        ),
      );
      const statuses = results.map(({ res }) => res.status).sort();
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 200)).toHaveLength(19);
      const ids = new Set(results.map(({ body }) => body.waitlistId));
      expect(ids.size).toBe(1);
      expect(new Set(results.map(({ body }) => body.position))).toEqual(
        new Set([1]),
      );
      expect(await waitlistCollection().countDocuments({ eventId })).toBe(1);
    });

    it("ponowny zapis po left → nowy wpis na końcu kolejki", async () => {
      const { eventId } = await soldOutEvent();
      const old = await joinAs(eventId, "wraca");
      await joinAs(eventId, "druga");
      await leave(old);
      const again = await join(eventId, {
        email: email("wraca"),
        customerName: "Wraca",
      });
      expect(again.res.status).toBe(201);
      expect(again.body.waitlistId).not.toBe(old);
      expect(again.body.position).toBe(2);
      expect((await entry(old))!.status).toBe("left");
    });

    it("ponowny zapis po missed → nowy wpis; ponowny zapis z aktywną ofertą → ten sam wpis (position 0)", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await joinAs(eventId, "ola");
      await expireReservation(a1);
      await advanceWaitlist(eventId);
      const offered = await status(ola);
      expect(offered.body).toMatchObject({
        status: "offered",
        position: 0,
        reservationId: expect.any(String),
        offerExpiresAt: expect.any(String),
      });

      const duringOffer = await join(eventId, {
        email: email("ola"),
        customerName: "ola",
      });
      expect(duringOffer.res.status).toBe(200);
      expect(duringOffer.body).toEqual({ waitlistId: ola, position: 0 });

      await expireOffer(ola);
      // Pusta kolejka → oferta Oli wygasa, A1 znów wolne → zapis to 409.
      const afterMissed = await join(eventId, {
        email: email("ola"),
        customerName: "ola",
      });
      expect((await entry(ola))!.status).toBe("missed");
      expect(afterMissed.body.code).toBe("NOT_SOLD_OUT");

      // Ktoś zajmuje A1 → znów wyprzedane, Ola może się zapisać od nowa.
      expect((await reserve(eventId, "A1", "nowy")).status).toBe(201);
      const rejoin = await join(eventId, {
        email: email("ola"),
        customerName: "ola",
      });
      expect(rejoin.res.status).toBe(201);
      expect(rejoin.body.waitlistId).not.toBe(ola);
      expect(rejoin.body.position).toBe(1);
    });

    it("wypisanie w trakcie oferty → left, rezerwacja zwolniona, sesja Stripe wygaszona, oferta dla następnej", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await joinAs(eventId, "ola");
      const ela = await joinAs(eventId, "ela");
      await expireReservation(a1);
      await advanceWaitlist(eventId);
      const offer = (await entry(ola))!;
      expect((await pay(offer.reservationId!)).status).toBe(200);
      const sessionId = (await reservation(offer.reservationId!))!
        .checkoutSessionId!;

      const left = await leave(ola);
      expect(left.body).toEqual({ status: "left", position: 0 });
      expect(await reservation(offer.reservationId!)).toBeNull();
      expect(stripeMock.expire).toHaveBeenCalledWith(sessionId);
      const next = await status(ela);
      expect(next.body).toMatchObject({ status: "offered" });
      const owners = await seatOwners(eventId);
      expect(owners.map((r) => r.seatId).sort()).toEqual(["A1", "A2"]);
      expect(owners.find((r) => r.seatId === "A1")!.waitlistId).toBe(ela);
    });

    it("wypisanie równolegle z nadawaniem oferty → albo left bez miejsca, albo oferta przechodzi dalej; nigdy oba", async () => {
      for (let round = 0; round < 3; round++) {
        const { eventId, a1 } = await soldOutEvent();
        const ola = await joinAs(eventId, `rownolegla${round}`);
        const ela = await joinAs(eventId, `nastepna${round}`);
        await expireReservation(a1);
        const [left] = await Promise.all([
          leave(ola),
          advanceWaitlist(eventId),
          advanceWaitlist(eventId),
        ]);
        expect(left.body.status).toBe("left");
        await advanceWaitlist(eventId);

        const olaEntry = (await entry(ola))!;
        const elaEntry = (await entry(ela))!;
        expect(olaEntry.status).toBe("left");
        const owners = await seatOwners(eventId);
        // Jedno miejsce = jeden właściciel; A1 ma tylko Ela.
        expect(owners.map((r) => r.seatId).sort()).toEqual(["A1", "A2"]);
        const a1Owner = owners.find((r) => r.seatId === "A1")!;
        expect(a1Owner.waitlistId).toBe(ela);
        expect(elaEntry).toMatchObject({
          status: "offered",
          reservationId: a1Owner._id.toHexString(),
        });
        // Żadna rezerwacja Oli nie została „zawieszona”.
        expect(
          await reservationsCollection().countDocuments({ waitlistId: ola }),
        ).toBe(0);
      }
    });

    it("wypisanie po opłaceniu oferty → 409, bilet zostaje (dwa razy to samo)", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await joinAs(eventId, "oplacona");
      await expireReservation(a1);
      await advanceWaitlist(eventId);
      const { reservationId } = (await entry(ola))!;
      expect((await pay(reservationId!)).status).toBe(200);
      const sessionId = (await reservation(reservationId!))!.checkoutSessionId!;
      expect((await paid(reservationId!, sessionId, 4500)).status).toBe(200);
      expect((await entry(ola))!.status).toBe("done");

      for (let i = 0; i < 2; i++) {
        const res = await leave(ola);
        expect(res.res.status).toBe(409);
        expect(res.body.code).toBe("ALREADY_PAID");
      }
      expect((await reservation(reservationId!))!.status).toBe("purchased");
      expect((await status(ola)).body).toEqual({
        status: "done",
        position: 0,
        reservationId,
      });
    });

    it.each([
      ["brak body", undefined, "{"],
      ["pusty e-mail", { email: "", customerName: "Jan" }, undefined],
      ["zły e-mail", { email: "nie-mail", customerName: "Jan" }, undefined],
      [
        "puste imię",
        { email: "jan@example.com", customerName: "  " },
        undefined,
      ],
      ["tablica", [1, 2], undefined],
    ])("zły request (%s) → 400, nic nie zapisane", async (_name, body, raw) => {
      const { eventId } = await soldOutEvent();
      const { res, body: response } = await join(eventId, body, { raw });
      expect(res.status).toBe(400);
      expect(response.code).toBe("VALIDATION_ERROR");
      expect(await waitlistCollection().countDocuments({ eventId })).toBe(0);
    });

    it("nieistniejące wydarzenie → 404, nic nie zapisane", async () => {
      const missing = `brak-${RUN}`;
      const { res, body } = await join(missing, {
        email: email("nikt"),
        customerName: "Nikt",
      });
      expect(res.status).toBe(404);
      expect(body.code).toBe("NOT_FOUND");
      expect(
        await waitlistCollection().countDocuments({ eventId: missing }),
      ).toBe(0);
    });
  });

  describe("zagrożenie: płatność za miejsce z listy po czasie oferty", () => {
    it("oferta w czasie: /checkout bierze kwotę z rezerwacji, płatność → bilet i done", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await joinAs(eventId, "karta-ok");
      await expireReservation(a1);
      await advanceWaitlist(eventId);
      const { reservationId } = (await entry(ola))!;

      expect((await pay(reservationId!)).status).toBe(200);
      expect(lastCreate().unitAmount).toBe(4500);
      const sessionId = (await reservation(reservationId!))!.checkoutSessionId!;
      expect((await paid(reservationId!, sessionId, 4500)).status).toBe(200);
      expect((await reservation(reservationId!))!.status).toBe("purchased");
      expect((await entry(ola))!.status).toBe("done");
    });

    it("oferta w czasie, częściowo punktami → sesja na amount - points, bilet z pointsUsed", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await joinAs(eventId, "punkty-ok");
      await expireReservation(a1);
      await advanceWaitlist(eventId);
      const { reservationId, email: olaEmail } = (await entry(ola))!;
      expect(await getLoyaltyBalance(olaEmail)).toBe(1000);

      expect((await pay(reservationId!, { points: 500 })).status).toBe(200);
      const { unitAmount, metadata } = lastCreate();
      expect(unitAmount).toBe(4000);
      const sessionId = (await reservation(reservationId!))!.checkoutSessionId!;
      expect(
        (await paid(reservationId!, sessionId, 4000, metadata.attemptId))
          .status,
      ).toBe(200);
      expect(await reservation(reservationId!)).toMatchObject({
        status: "purchased",
        pointsUsed: 500,
        cardAmount: 4000,
      });
      expect((await entry(ola))!.status).toBe("done");
      expect(stripeMock.refund).not.toHaveBeenCalled();
    });

    it("płatność kartą i punktami po czasie oferty, miejsce przejęte → zwrot pieniędzy i punktów, następna osoba ma miejsce", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await joinAs(eventId, "punkty-po");
      const ela = await joinAs(eventId, "nastepna-po");
      await expireReservation(a1);
      await advanceWaitlist(eventId);
      const { reservationId, email: olaEmail } = (await entry(ola))!;
      expect(await getLoyaltyBalance(olaEmail)).toBe(1000);
      expect((await pay(reservationId!, { points: 500 })).status).toBe(200);
      const { metadata } = lastCreate();
      const sessionId = (await reservation(reservationId!))!.checkoutSessionId!;
      expect(fake.balanceOf(olaEmail)).toBe(500);

      // Oferta Oli wygasa — miejsce dostaje Ela, sesja Oli zostaje wygaszona.
      await expireOffer(ola);
      await advanceWaitlist(eventId);
      expect((await entry(ola))!.status).toBe("missed");
      expect((await entry(ela))!.status).toBe("offered");
      expect(await reservation(reservationId!)).toBeNull();
      expect(stripeMock.expire).toHaveBeenCalledWith(sessionId);

      // Stripe i tak potwierdza płatność (wyścig z wygaszeniem) → zwrot.
      const res = await paid(
        reservationId!,
        sessionId,
        4000,
        metadata.attemptId,
      );
      expect(res.status).toBe(200);
      expect(stripeMock.refund).toHaveBeenCalledTimes(1);
      expect(stripeMock.refund.mock.calls[0][0].metadata.reason).toBe(
        "reservation_gone",
      );
      expect(fake.balanceOf(olaEmail)).toBe(1000);
      // Kolejka spójna: Ola missed, A1 ma tylko Ela.
      expect((await entry(ola))!.status).toBe("missed");
      const owners = await seatOwners(eventId);
      expect(owners.filter((r) => r.seatId === "A1")).toHaveLength(1);
      expect(owners.find((r) => r.seatId === "A1")!.waitlistId).toBe(ela);
    });

    it("płatność po czasie oferty, miejsca nikt nie przejął → bilet, wpis missed → done", async () => {
      const { eventId, a1 } = await soldOutEvent();
      const ola = await joinAs(eventId, "spozniona");
      await expireReservation(a1);
      await advanceWaitlist(eventId);
      const { reservationId } = (await entry(ola))!;
      expect((await pay(reservationId!)).status).toBe(200);
      const sessionId = (await reservation(reservationId!))!.checkoutSessionId!;

      await expireOffer(ola);
      await advanceWaitlist(eventId);
      expect((await entry(ola))!.status).toBe("missed");
      // Pusta kolejka — rezerwacja zostaje, sesja nie jest wygaszana.
      expect(stripeMock.expire).not.toHaveBeenCalled();

      expect((await paid(reservationId!, sessionId, 4500)).status).toBe(200);
      expect((await reservation(reservationId!))!.status).toBe("purchased");
      expect((await entry(ola))!.status).toBe("done");
      expect(stripeMock.refund).not.toHaveBeenCalled();
    });
  });
});
