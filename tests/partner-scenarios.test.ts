import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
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
import { POST as mcp } from "@/app/api/mcp/route";
import { POST as confirmRoute } from "@/app/api/partner/v1/reservations/[id]/confirm/route";
import { GET as reservationRoute } from "@/app/api/partner/v1/reservations/[id]/route";
import { POST as reserveRoute } from "@/app/api/partner/v1/reservations/route";
import { DELETE as deleteWebhookRoute } from "@/app/api/partner/v1/webhooks/[id]/route";
import { POST as registerRoute } from "@/app/api/partner/v1/webhooks/route";
import { POST as stripeWebhook } from "@/app/api/webhooks/stripe/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  partnerEventsCollection,
  partnersCollection,
  partnerWebhooksCollection,
  reservationsCollection,
} from "@/lib/db";
import { partnerEventId } from "@/lib/partner-events";
import { generateApiKey, hashApiKey } from "@/lib/partners";
import { deliverPartnerEvents } from "@/lib/partner-webhooks";
import type { Event } from "@/lib/schemas";

// Etap V — scenariusze z karty integracji, od początku do końca przez
// prawdziwe route'y (tak, jak zrobi to partner albo asystent AI):
//  B: adres webhooka → rezerwacja → confirm → podpisane ticket.purchased;
//     wygaśnięcie → reservation.expired; DELETE → nic więcej nie wychodzi.
//  C: MCP search → seats → reserve → płatność Stripe (webhook) → partner
//     dostaje ticket.purchased z kodem biletu.
// Sieć partnera, DNS, Stripe i Resend zawsze mockowane.

const stripeMock = vi.hoisted(() => ({ refund: vi.fn() }));
vi.mock("@/lib/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stripe")>();
  return {
    ...actual,
    getStripe: () => ({ refunds: { create: stripeMock.refund } }),
  };
});

const STRIPE_SECRET = "whsec_test_partner_scenarios";
const APP_URL = "https://teatr.example";

// Weryfikacja jak w przykładzie z /docs (Express: nagłówki małymi literami).
function partnerVerifies(
  secret: string,
  headers: Record<string, string>,
  rawBody: string,
): boolean {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const timestamp = lower["x-timestamp"];
  const signature = lower["x-signature"];
  if (!timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

type Delivered = {
  url: string;
  headers: Record<string, string>;
  body: string;
};

function partnerServer() {
  const calls: Delivered[] = [];
  const fetchImpl = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: String(init?.body),
      });
      return new Response(null, { status: 200 });
    },
  ) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const publicDns = async () => ["93.184.216.34"];

function json(key: string, method: string, url: string, body?: unknown) {
  return new Request(`http://test${url}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const withId = (id: string) => ({ params: Promise.resolve({ id }) });

let rpcId = 0;
async function callTool(key: string, name: string, args: unknown) {
  const res = await mcp(
    new Request("http://test/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  const payload = res.headers.get("content-type")?.includes("event-stream")
    ? text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean)
        .at(-1)!
    : text;
  const message = JSON.parse(payload);
  expect(message.error).toBeUndefined();
  return message.result as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
}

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
  return stripeWebhook(
    new Request("http://test/api/webhooks/stripe", {
      method: "POST",
      headers: {
        "stripe-signature": Stripe.webhooks.generateTestHeaderString({
          payload: body,
          secret: STRIPE_SECRET,
        }),
      },
      body,
    }),
  );
}

beforeEach(() => {
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", STRIPE_SECRET);
  vi.stubEnv("APP_URL", APP_URL);
  // Żadnych prawdziwych maili ani wywołań Voucherify z testu.
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("VOUCHERIFY_APP_ID", "");
  vi.stubEnv("VOUCHERIFY_SECRET_KEY", "");
  stripeMock.refund.mockReset().mockResolvedValue({ id: "re_test" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.skipIf(!process.env.MONGODB_URI)(
  "Etap V — scenariusze partnera",
  () => {
    const run = randomUUID().slice(0, 8);
    const prefix = `test-scen-${run}`;
    const EVENT: Event = {
      _id: prefix,
      title: `Dziady ${run}`,
      date: "2026-12-18", // piątek
      time: "19:00",
      stage: "Duża Scena",
      price: 6000,
      seats: ["A1", "A2", "A3", "A4", "A5"],
    };
    const partnerB = { _id: `${prefix}-b`, key: generateApiKey() };
    const partnerC = { _id: `${prefix}-c`, key: generateApiKey() };

    const customer = (seatId: string) => ({
      eventId: EVENT._id,
      seatId,
      customerName: "Ola Nowak",
      email: "ola@example.com",
    });

    async function registerWebhook(key: string) {
      const res = await registerRoute(
        json(key, "POST", "/api/partner/v1/webhooks", {
          url: "https://webhook.site/teatr-test",
        }),
      );
      expect(res.status).toBe(201);
      return (await res.json()) as { webhookId: string; secret: string };
    }

    function deliver(partnerId: string, fetchImpl: typeof fetch) {
      return deliverPartnerEvents({
        partnerId,
        fetchImpl,
        resolveHost: publicDns,
      });
    }

    beforeAll(async () => {
      await ensureIndexes();
      await eventsCollection().insertOne(EVENT);
      await partnersCollection().insertMany(
        [partnerB, partnerC].map(({ _id, key }) => ({
          _id,
          name: _id,
          keyHash: hashApiKey(key),
          createdAt: new Date(),
        })),
      );
    });

    afterAll(async () => {
      const ids = { $in: [partnerB._id, partnerC._id] };
      await reservationsCollection().deleteMany({ eventId: EVENT._id });
      await eventsCollection().deleteOne({ _id: EVENT._id });
      await partnersCollection().deleteMany({ _id: ids });
      await partnerEventsCollection().deleteMany({ partnerId: ids });
      await partnerWebhooksCollection().deleteMany({ partnerId: ids });
      await getClient().close();
    });

    it("B: adres → rezerwacja → confirm → ticket.purchased; wygaśnięcie → reservation.expired; DELETE → cisza", async () => {
      const { webhookId, secret } = await registerWebhook(partnerB.key);
      expect(secret).toMatch(/^whsec_/);

      // 1. Sprzedaż: rezerwacja i confirm przez API partnera.
      const reserved = await reserveRoute(
        json(
          partnerB.key,
          "POST",
          "/api/partner/v1/reservations",
          customer("A1"),
        ),
      );
      expect(reserved.status).toBe(201);
      const { reservationId } = await reserved.json();
      const confirmed = await confirmRoute(
        json(
          partnerB.key,
          "POST",
          `/api/partner/v1/reservations/${reservationId}/confirm`,
        ),
        withId(reservationId),
      );
      expect(confirmed.status).toBe(200);
      const { code } = await confirmed.json();

      const server = partnerServer();
      expect(await deliver(partnerB._id, server.fetchImpl)).toMatchObject({
        sent: 1,
        failed: 0,
      });
      expect(server.calls).toHaveLength(1);
      const [sale] = server.calls;
      expect(sale.url).toBe("https://webhook.site/teatr-test");
      expect(partnerVerifies(secret, sale.headers, sale.body)).toBe(true);
      const saleEvent = JSON.parse(sale.body);
      expect(saleEvent).toEqual({
        id: `ticket.purchased:${reservationId}`,
        type: "ticket.purchased",
        createdAt: expect.any(String),
        data: { reservationId, eventId: EVENT._id, seatId: "A1", code },
      });

      // Ponowna wysyłka nic nie powtarza (zdarzenie już sent).
      const again = partnerServer();
      await deliver(partnerB._id, again.fetchImpl);
      expect(again.calls).toHaveLength(0);

      // 2. Wygaśnięcie: nikt nie odczytuje rezerwacji, a partner i tak
      // dostaje reservation.expired; confirm po czasie → 410.
      const late = await reserveRoute(
        json(
          partnerB.key,
          "POST",
          "/api/partner/v1/reservations",
          customer("A2"),
        ),
      );
      const { reservationId: lateId } = await late.json();
      const past = new Date(Date.now() - 1000);
      await reservationsCollection().updateOne(
        { _id: new ObjectId(lateId) },
        { $set: { expiresAt: past } },
      );
      await partnerEventsCollection().updateOne(
        { _id: partnerEventId("reservation.expired", lateId) },
        { $set: { dueAt: past } },
      );

      const expiry = partnerServer();
      expect(await deliver(partnerB._id, expiry.fetchImpl)).toMatchObject({
        expired: 1,
        sent: 1,
      });
      expect(
        partnerVerifies(secret, expiry.calls[0].headers, expiry.calls[0].body),
      ).toBe(true);
      expect(JSON.parse(expiry.calls[0].body)).toEqual({
        id: `reservation.expired:${lateId}`,
        type: "reservation.expired",
        createdAt: expect.any(String),
        data: { reservationId: lateId, eventId: EVENT._id, seatId: "A2" },
      });
      const tooLate = await confirmRoute(
        json(
          partnerB.key,
          "POST",
          `/api/partner/v1/reservations/${lateId}/confirm`,
        ),
        withId(lateId),
      );
      expect(tooLate.status).toBe(410);
      const status = await reservationRoute(
        json(partnerB.key, "GET", `/api/partner/v1/reservations/${lateId}`),
        withId(lateId),
      );
      expect(await status.json()).toMatchObject({ status: "expired" });

      // 3. DELETE adresu → kolejna sprzedaż nie wychodzi nigdzie.
      const removed = await deleteWebhookRoute(
        json(partnerB.key, "DELETE", `/api/partner/v1/webhooks/${webhookId}`),
        withId(webhookId),
      );
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({ webhookId, active: false });

      const after = await reserveRoute(
        json(
          partnerB.key,
          "POST",
          "/api/partner/v1/reservations",
          customer("A3"),
        ),
      );
      const { reservationId: afterId } = await after.json();
      await confirmRoute(
        json(
          partnerB.key,
          "POST",
          `/api/partner/v1/reservations/${afterId}/confirm`,
        ),
        withId(afterId),
      );
      const silent = partnerServer();
      await deliver(partnerB._id, silent.fetchImpl);
      expect(silent.calls).toHaveLength(0);
      const undelivered = await partnerEventsCollection().findOne({
        _id: partnerEventId("ticket.purchased", afterId),
      });
      expect(undelivered?.status).toBe("failed");
    });

    it("C: MCP search → seats → reserve → płatność Stripe → partner dostaje ticket.purchased", async () => {
      const { secret } = await registerWebhook(partnerC.key);

      // Asystent szuka spektaklu „na piątek”.
      const found = await callTool(partnerC.key, "search_events", {
        query: run,
        dateFrom: "2026-12-18",
        dateTo: "2026-12-18",
      });
      expect(found.isError).toBeFalsy();
      const events = found.structuredContent!.events as {
        id?: string;
        eventId?: string;
      }[];
      expect(events).toHaveLength(1);

      const seats = await callTool(partnerC.key, "get_seats", {
        eventId: EVENT._id,
      });
      const freeSeats = seats.structuredContent!.freeSeats as string[];
      expect(freeSeats).toContain("A5");

      const reserved = await callTool(
        partnerC.key,
        "reserve_seat",
        customer("A5"),
      );
      expect(reserved.isError).toBeFalsy();
      const { reservationId, paymentUrl } = reserved.structuredContent as {
        reservationId: string;
        paymentUrl: string;
      };
      expect(paymentUrl).toBe(`${APP_URL}/rezerwacja/${reservationId}`);

      const before = await callTool(partnerC.key, "get_reservation", {
        reservationId,
      });
      expect(before.structuredContent).toMatchObject({ status: "held" });
      expect(before.structuredContent).not.toHaveProperty("code");

      // Klient płaci na stronie Stripe'a → webhook z poprawnym podpisem.
      const paid = await paidSession(reservationId);
      expect(paid.status).toBe(200);
      expect(stripeMock.refund).not.toHaveBeenCalled();

      const after = await callTool(partnerC.key, "get_reservation", {
        reservationId,
      });
      expect(after.structuredContent).toMatchObject({
        status: "paid",
        code: expect.stringMatching(/^TEA-/),
      });
      const code = after.structuredContent!.code;
      const doc = await reservationsCollection().findOne({
        _id: new ObjectId(reservationId),
      });
      expect(doc).toMatchObject({
        partnerId: partnerC._id,
        channel: "mcp",
        status: "purchased",
        paidVia: "stripe",
      });

      // Partner dostaje podpisane ticket.purchased z tym samym kodem;
      // wygaśnięcie tej rezerwacji jest anulowane, więc nie przyjdzie nigdy.
      const server = partnerServer();
      await deliver(partnerC._id, server.fetchImpl);
      expect(server.calls).toHaveLength(1);
      expect(
        partnerVerifies(secret, server.calls[0].headers, server.calls[0].body),
      ).toBe(true);
      expect(JSON.parse(server.calls[0].body)).toMatchObject({
        id: `ticket.purchased:${reservationId}`,
        type: "ticket.purchased",
        data: { reservationId, eventId: EVENT._id, seatId: "A5", code },
      });
      const expiry = await partnerEventsCollection().findOne({
        _id: partnerEventId("reservation.expired", reservationId),
      });
      expect(expiry?.status).toBe("cancelled");

      // Ponowiony webhook Stripe'a: ten sam kod, bez drugiego zdarzenia.
      const sessionId = doc!.paidSessionId as string;
      expect((await paidSession(reservationId, sessionId)).status).toBe(200);
      const again = partnerServer();
      await deliver(partnerC._id, again.fetchImpl);
      expect(again.calls).toHaveLength(0);
    });
  },
);
