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
import { POST as createPublicReservation } from "@/app/api/reservations/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  partnerEventsCollection,
  reservationsCollection,
} from "@/lib/db";
import {
  enqueueTicketPurchased,
  partnerEventId,
  promoteDueExpiries,
} from "@/lib/partner-events";
import { createReservation } from "@/lib/reservation-service";
import type { Event } from "@/lib/schemas";

// Etap V — kontrakt wewnętrzny: skąd karta B wie o sprzedaży i wygaśnięciu
// (outbox `partnerEvents`) i jak „wygasła” wyklucza się ze spóźnioną płatnością.

const stripeMock = vi.hoisted(() => ({ refund: vi.fn() }));
vi.mock("@/lib/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe")>();
  return {
    ...actual,
    getStripe: () => ({ refunds: { create: stripeMock.refund } }),
  };
});

const SECRET = "whsec_test_partner_events";

function paidSession(reservationId: string, sessionId = `cs_${randomUUID()}`) {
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
        amount_total: 6000,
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

beforeEach(() => {
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", SECRET);
  stripeMock.refund.mockReset().mockResolvedValue({ id: "re_test" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.skipIf(!process.env.MONGODB_URI)("outbox zdarzeń partnera", () => {
  const run = randomUUID().slice(0, 8);
  const partnerId = `test-events-${run}`;
  const EVENT: Event = {
    _id: `test-events-${run}`,
    title: "Wesele",
    date: "2026-12-18",
    time: "19:00",
    stage: "Duża Scena",
    price: 6000,
  };
  const seats = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10"];
  let next = 0;

  async function reserve(owner = { partnerId, channel: "mcp" as const }) {
    const seatId = seats[next++];
    const result = await createReservation(
      {
        eventId: EVENT._id,
        seatId,
        customerName: "Ola",
        email: "ola@example.com",
      },
      new Date(),
      owner,
    );
    if (!result.ok) throw new Error(result.code);
    return result.reservation.reservationId;
  }

  async function expire(reservationId: string) {
    const past = new Date(Date.now() - 1000);
    await reservationsCollection().updateOne(
      { _id: new ObjectId(reservationId) },
      { $set: { expiresAt: past } },
    );
    await partnerEventsCollection().updateOne(
      { _id: partnerEventId("reservation.expired", reservationId) },
      { $set: { dueAt: past } },
    );
  }

  const event = (
    type: "ticket.purchased" | "reservation.expired",
    id: string,
  ) => partnerEventsCollection().findOne({ _id: partnerEventId(type, id) });

  beforeAll(async () => {
    await ensureIndexes();
    await eventsCollection().insertOne(EVENT);
  });

  afterAll(async () => {
    await reservationsCollection().deleteMany({ eventId: EVENT._id });
    await eventsCollection().deleteOne({ _id: EVENT._id });
    await partnerEventsCollection().deleteMany({ partnerId });
    await getClient().close();
  });

  it("publiczna rezerwacja nie tworzy zdarzeń, a odpowiedź POST /api/reservations się nie zmienia", async () => {
    const res = await createPublicReservation(
      new Request("http://test/api/reservations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          eventId: EVENT._id,
          seatId: "H1",
          customerName: "Jan",
          email: "jan@example.com",
        }),
      }),
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(
      ["amount", "expiresAt", "reservationId"].sort(),
    );
    const saved = await reservationsCollection().findOne({
      _id: new ObjectId(body.reservationId),
    });
    expect(saved?.partnerId).toBeUndefined();
    expect(await event("reservation.expired", body.reservationId)).toBeNull();
    expect(await enqueueTicketPurchased(body.reservationId)).toBe(false);
  });

  it("niewygasła rezerwacja → reservation.expired zostaje scheduled", async () => {
    const id = await reserve();
    const report = await promoteDueExpiries(new Date(), 1000);
    expect(report.expired).toBe(0);
    expect(await event("reservation.expired", id)).toMatchObject({
      status: "scheduled",
    });
  });

  it("po czasie → pending + partnerExpiredAt; drugie wywołanie nic nie zmienia", async () => {
    const id = await reserve();
    await expire(id);
    await promoteDueExpiries(new Date(), 1000);
    const first = await event("reservation.expired", id);
    expect(first).toMatchObject({
      status: "pending",
      partnerId,
      type: "reservation.expired",
      data: { reservationId: id, eventId: EVENT._id },
    });
    const saved = await reservationsCollection().findOne({
      _id: new ObjectId(id),
    });
    expect(saved?.partnerExpiredAt).toBeInstanceOf(Date);

    await promoteDueExpiries(new Date(), 1000);
    expect(await event("reservation.expired", id)).toEqual(first);
  });

  it("wygasła i usunięta (miejsce przejął ktoś inny) → i tak pending", async () => {
    const id = await reserve();
    await expire(id);
    await reservationsCollection().deleteOne({ _id: new ObjectId(id) });
    await promoteDueExpiries(new Date(), 1000);
    expect(await event("reservation.expired", id)).toMatchObject({
      status: "pending",
    });
  });

  it("opłacona przez Stripe → ticket.purchased raz (webhook 3×), wygaśnięcie anulowane", async () => {
    const id = await reserve();
    const sessionId = `cs_${randomUUID()}`;
    for (let i = 0; i < 3; i++) {
      expect((await paidSession(id, sessionId)).status).toBe(200);
    }
    const purchased = await event("ticket.purchased", id);
    const saved = await reservationsCollection().findOne({
      _id: new ObjectId(id),
    });
    expect(saved).toMatchObject({ status: "purchased", paidVia: "stripe" });
    expect(purchased).toMatchObject({
      status: "pending",
      partnerId,
      data: { reservationId: id, code: saved?.code },
    });
    expect(
      await partnerEventsCollection().countDocuments({ reservationId: id }),
    ).toBe(2);
    expect(await event("reservation.expired", id)).toMatchObject({
      status: "cancelled",
    });
    // Po czasie „wygasła” nie wyjdzie — bilet jest.
    await expire(id);
    await promoteDueExpiries(new Date(), 1000);
    expect(await event("reservation.expired", id)).toMatchObject({
      status: "cancelled",
    });
  });

  it("spóźniona płatność po reservation.expired → zwrot partner_expired, bez biletu i bez ticket.purchased", async () => {
    const id = await reserve();
    await expire(id);
    await promoteDueExpiries(new Date(), 1000);

    const res = await paidSession(id);
    expect(res.status).toBe(200);
    expect(stripeMock.refund).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(stripeMock.refund.mock.calls[0])).toContain(
      "partner_expired",
    );
    const saved = await reservationsCollection().findOne({
      _id: new ObjectId(id),
    });
    expect(saved?.status).toBe("held");
    expect(saved?.code).toBeUndefined();
    expect(await event("ticket.purchased", id)).toBeNull();
  });

  it("spóźniona płatność PRZED rozstrzygnięciem → bilet, a potem wygaśnięcie anulowane", async () => {
    const id = await reserve();
    await expire(id);
    expect((await paidSession(id)).status).toBe(200);
    await promoteDueExpiries(new Date(), 1000);
    expect(await event("reservation.expired", id)).toMatchObject({
      status: "cancelled",
    });
    expect(await event("ticket.purchased", id)).toMatchObject({
      status: "pending",
    });
  });

  it("wyścig: płatność i rozstrzygnięcie równolegle → dokładnie jedno z dwóch", async () => {
    for (let round = 0; round < 3; round++) {
      const id = await reserve();
      await expire(id);
      stripeMock.refund.mockClear();
      await Promise.all([
        paidSession(id),
        promoteDueExpiries(new Date(), 1000),
      ]);
      await promoteDueExpiries(new Date(), 1000);
      const purchased = await event("ticket.purchased", id);
      const expired = await event("reservation.expired", id);
      if (purchased) {
        expect(expired?.status).toBe("cancelled");
        expect(stripeMock.refund).not.toHaveBeenCalled();
      } else {
        expect(expired?.status).toBe("pending");
        expect(stripeMock.refund).toHaveBeenCalledTimes(1);
      }
    }
  });
});
