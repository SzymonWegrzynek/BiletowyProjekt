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
import { POST as join } from "@/app/api/events/[id]/waitlist/route";
import { GET as read, DELETE as leave } from "@/app/api/waitlist/[id]/route";
import { POST as reserve } from "@/app/api/reservations/route";
import { POST as checkout } from "@/app/api/reservations/[id]/checkout/route";
import { GET as readReservation } from "@/app/api/reservations/[id]/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import {
  checkoutAttemptsCollection,
  ensureIndexes,
  eventsCollection,
  getClient,
  loyaltyAccountsCollection,
  loyaltyOperationsCollection,
  reservationsCollection,
  waitlistCollection,
} from "@/lib/db";
import { getLoyaltyBalance } from "@/lib/loyalty-account";
import { waitlistStatusSchema } from "@/lib/waitlist";
import { createFakeVoucherify } from "./fixtures/fake-voucherify";

const stripe = vi.hoisted(() => ({
  create: vi.fn(),
  expire: vi.fn(),
  refund: vi.fn(),
  retrieve: vi.fn(),
}));
const voucherify = vi.hoisted(() => ({
  join: vi.fn(),
  get: vi.fn(),
  adjust: vi.fn(),
  has: vi.fn(),
}));
vi.mock("@/lib/stripe", async (original) => ({
  ...(await original<typeof import("@/lib/stripe")>()),
  getStripe: () => ({
    checkout: {
      sessions: {
        create: stripe.create,
        expire: stripe.expire,
        retrieve: stripe.retrieve,
      },
    },
    refunds: { create: stripe.refund },
  }),
}));
vi.mock("@/lib/voucherify", async (original) => ({
  ...(await original<typeof import("@/lib/voucherify")>()),
  joinLoyaltyProgram: (...args: unknown[]) => voucherify.join(...args),
  getLoyaltyCard: (...args: unknown[]) => voucherify.get(...args),
  adjustLoyaltyBalance: (...args: unknown[]) => voucherify.adjust(...args),
  hasLoyaltyTransaction: (...args: unknown[]) => voucherify.has(...args),
}));
const secret = "whsec_test_waitlist_payment";
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method = "GET", body?: unknown) =>
  new Request("http://test", {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe.skipIf(!process.env.MONGODB_URI)(
  "zapis przez API → oferta → checkout → bilet albo zwrot",
  () => {
    const eventIds: string[] = [];
    const emails: string[] = [];
    const reservationIds: string[] = [];
    let eventId: string;
    let email: string;
    beforeAll(async () => {
      await ensureIndexes();
    });
    beforeEach(async () => {
      const run = randomUUID();
      eventId = `test-waitlist-payment-${run}`;
      email = `waitlist-${run}@example.com`;
      emails.push(email);
      eventIds.push(eventId);
      await eventsCollection().insertOne({
        _id: eventId,
        title: "Próba kolejki",
        date: "2026-12-15",
        time: "19:00",
        stage: "Scena Kameralna",
        price: 4500,
        seats: ["A1", "A2"],
      });
      vi.stubEnv("APP_URL", "https://kasa.example.com");
      vi.stubEnv("STRIPE_WEBHOOK_SECRET", secret);
      vi.stubEnv("RESEND_API_KEY", "");
      const fake = createFakeVoucherify();
      voucherify.join.mockReset().mockImplementation(fake.join);
      voucherify.get.mockReset().mockImplementation(fake.get);
      voucherify.adjust.mockReset().mockImplementation(fake.adjust);
      voucherify.has.mockReset().mockImplementation(fake.has);
      stripe.create.mockReset().mockImplementation(async () => {
        const id = `cs_test_${randomUUID()}`;
        return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
      });
      stripe.expire
        .mockReset()
        .mockImplementation(async (id: string) => ({ id, status: "expired" }));
      stripe.retrieve.mockReset();
      stripe.refund.mockReset().mockResolvedValue({ id: "re_test" });
      vi.stubGlobal(
        "fetch",
        vi.fn(() => {
          throw new Error("Test nie może wywołać usługi zewnętrznej");
        }),
      );
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    afterAll(async () => {
      await checkoutAttemptsCollection().deleteMany({
        reservationId: { $in: reservationIds },
      });
      await loyaltyOperationsCollection().deleteMany({
        email: { $in: emails },
      });
      await loyaltyAccountsCollection().deleteMany({ email: { $in: emails } });
      await waitlistCollection().deleteMany({ eventId: { $in: eventIds } });
      await reservationsCollection().deleteMany({ eventId: { $in: eventIds } });
      await eventsCollection().deleteMany({ _id: { $in: eventIds } });
      await getClient().close();
    });
    async function getState(id: string) {
      const res = await read(request(), ctx(id));
      expect(res.status).toBe(200);
      return waitlistStatusSchema.parse(await res.json());
    }
    async function offer() {
      const held = [];
      for (const seatId of ["A1", "A2"]) {
        const res = await reserve(
          request("POST", {
            eventId,
            seatId,
            customerName: "Widz",
            email: `holder-${randomUUID()}@example.com`,
          }),
        );
        expect(res.status).toBe(201);
        held.push((await res.json()).reservationId);
      }
      const res = await join(
        request("POST", { email, customerName: "Test kolejki" }),
        ctx(eventId),
      );
      expect(res.status).toBe(201);
      const { waitlistId } = await res.json();
      expect(await getState(waitlistId)).toEqual({
        status: "waiting",
        position: 1,
      });
      await reservationsCollection().updateOne(
        { _id: new ObjectId(held[0]) },
        { $set: { expiresAt: new Date(0) } },
      );
      const state = await getState(waitlistId);
      expect(state.status).toBe("offered");
      if (state.status !== "offered") throw new Error("Brak oferty");
      reservationIds.push(state.reservationId);
      return { waitlistId, reservationId: state.reservationId };
    }
    async function payment(id: string, points: number) {
      // Front odczytuje saldo przed wyborem punktów; to także przyznaje bonus.
      if (points > 0) expect(await getLoyaltyBalance(email)).toBe(1000);
      const res = await checkout(request("POST", { points }), ctx(id));
      expect(res.status).toBe(200);
      expect((await res.json()).url).toMatch(
        /^https:\/\/checkout.stripe.com\//,
      );
      const reservation = await reservationsCollection().findOne({
        _id: new ObjectId(id),
      });
      const body = JSON.stringify({
        id: `evt_${randomUUID()}`,
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            id: reservation!.checkoutSessionId,
            object: "checkout.session",
            client_reference_id: id,
            metadata: {
              reservationId: id,
              ...(reservation!.checkoutAttemptId
                ? { attemptId: reservation!.checkoutAttemptId }
                : {}),
            },
            payment_status: "paid",
            payment_intent: `pi_${randomUUID()}`,
            amount_total: 4500 - points,
            status: "complete",
          },
        },
      });
      const send = () =>
        webhook(
          new Request("http://test/api/webhooks/stripe", {
            method: "POST",
            headers: {
              "stripe-signature": Stripe.webhooks.generateTestHeaderString({
                payload: body,
                secret,
              }),
            },
            body,
          }),
        );
      return send;
    }
    it.each([0, 1000])(
      "oferta i płatność z %i pkt → jeden bilet, poprawna dopłata i done",
      async (points) => {
        const { waitlistId, reservationId } = await offer();
        const send = await payment(reservationId, points);
        expect(
          stripe.create.mock.calls[0][0].line_items[0].price_data.unit_amount,
        ).toBe(4500 - points);
        expect((await getState(waitlistId)).status).toBe("offered");
        expect((await send()).status).toBe(200);
        const before = await (
          await readReservation(request(), ctx(reservationId))
        ).json();
        expect(before).toMatchObject({
          status: "paid",
          pointsUsed: points,
          cardAmount: 4500 - points,
          pointsEarned: Math.floor((4500 - points) / 100) * 10,
        });
        expect(before.code).toMatch(/^TEA-/);
        expect(await getState(waitlistId)).toMatchObject({
          status: "done",
          position: 0,
          reservationId,
        });
        expect((await send()).status).toBe(200);
        expect(
          (await (await readReservation(request(), ctx(reservationId))).json())
            .code,
        ).toBe(before.code);
        expect((await leave(request("DELETE"), ctx(waitlistId))).status).toBe(
          409,
        );
        expect(stripe.refund).not.toHaveBeenCalled();
      },
    );
    it("płatność po przejęciu oferty → zwrot karty i punktów, nowy właściciel zachowany", async () => {
      const { waitlistId, reservationId } = await offer();
      const send = await payment(reservationId, 1000);
      const nextEmail = `next-${randomUUID()}@example.com`;
      emails.push(nextEmail);
      const next = await join(
        request("POST", { email: nextEmail, customerName: "Następny widz" }),
        ctx(eventId),
      );
      const nextId = (await next.json()).waitlistId;
      const expired = new Date(0);
      await reservationsCollection().updateOne(
        { _id: new ObjectId(reservationId) },
        { $set: { expiresAt: expired } },
      );
      await waitlistCollection().updateOne(
        { _id: new ObjectId(waitlistId) },
        { $set: { offerExpiresAt: expired } },
      );
      expect((await getState(waitlistId)).status).toBe("missed");
      const nextState = await getState(nextId);
      expect(nextState.status).toBe("offered");
      expect((await send()).status).toBe(200);
      expect(stripe.refund).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ reason: "reservation_gone" }),
        }),
        expect.anything(),
      );
      expect(await getLoyaltyBalance(email)).toBe(1000);
      expect(await getState(nextId)).toEqual(nextState);
      expect(
        await reservationsCollection().findOne({
          _id: new ObjectId(reservationId),
        }),
      ).toBeNull();
    });
  },
);
