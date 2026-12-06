import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ObjectId } from "mongodb";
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
import { GET as cron } from "@/app/api/cron/partner-events/route";
import { POST as registerRoute } from "@/app/api/partner/v1/webhooks/route";
import { DELETE as deleteRoute } from "@/app/api/partner/v1/webhooks/[id]/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  partnerEventsCollection,
  partnersCollection,
  partnerWebhooksCollection,
  reservationsCollection,
} from "@/lib/db";
import { enqueueTicketPurchased, partnerEventId } from "@/lib/partner-events";
import { generateApiKey, hashApiKey } from "@/lib/partners";
import {
  MAX_DELIVERY_ATTEMPTS,
  deliverPartnerEvents,
  isPrivateAddress,
  retryDelayMs,
  signPartnerEvent,
  webhookUrlProblem,
} from "@/lib/partner-webhooks";
import { createReservation } from "@/lib/reservation-service";
import type { Event } from "@/lib/schemas";

// Etap V, karta B — adresy partnera (POST / DELETE /api/partner/v1/webhooks),
// wysyłka zdarzeń z podpisem i zagrożenie „partner nie odpowiada”.
// Sieć partnera zawsze mockowana (fetchImpl), DNS też (resolveHost).

// Weryfikacja dokładnie taka, jak w przykładzie z /docs (strona partnera).
function partnerVerifies(
  secret: string,
  headers: Record<string, string>,
  rawBody: string,
  nowSeconds: number,
): boolean {
  const timestamp = headers["X-Timestamp"];
  const signature = headers["X-Signature"];
  if (!timestamp || !signature) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

describe("adres webhooka — reguły (bez bazy)", () => {
  it.each([
    ["https://webhook.site/abc", null],
    ["https://partner.example.com:8443/hooks?x=1", null],
    ["https://93.184.216.34/hook", null],
    ["http://webhook.site/abc", /https/],
    ["ftp://webhook.site/abc", /https/],
    ["nie-adres", /Niepoprawny/],
    ["https://localhost/hook", /lokaln/],
    ["https://api.localhost/hook", /lokaln/],
    ["https://db.internal/hook", /lokaln/],
    ["https://printer.local/hook", /lokaln/],
    ["https://127.0.0.1/hook", /prywatn/],
    ["https://10.1.2.3/hook", /prywatn/],
    ["https://172.20.0.1/hook", /prywatn/],
    ["https://192.168.1.10/hook", /prywatn/],
    ["https://169.254.169.254/latest/meta-data", /prywatn/],
    ["https://[::1]/hook", /prywatn/],
    ["https://[fd00::1]/hook", /prywatn/],
    ["https://[::ffff:10.0.0.1]/hook", /prywatn/],
    ["https://intranet/hook", /domeny/],
    ["https://user:pass@webhook.site/abc", /hasła/],
  ])("%s", (url, expected) => {
    const problem = webhookUrlProblem(url);
    if (expected === null) expect(problem).toBeNull();
    else expect(problem).toMatch(expected);
  });

  it("adresy prywatne po DNS", () => {
    expect(isPrivateAddress("10.0.0.5")).toBe(true);
    expect(isPrivateAddress("::1")).toBe(true);
    expect(isPrivateAddress("fe80::1")).toBe(true);
    expect(isPrivateAddress("93.184.216.34")).toBe(false);
    expect(isPrivateAddress("2606:4700::1111")).toBe(false);
  });

  it("odstęp ponowień rośnie i ma sufit", () => {
    expect(retryDelayMs(1)).toBe(30_000);
    expect(retryDelayMs(2)).toBe(60_000);
    expect(retryDelayMs(3)).toBe(120_000);
    expect(retryDelayMs(50)).toBe(6 * 60 * 60_000);
  });

  it("podpis sprawdzany kodem partnera; zmienione ciało nie przechodzi", () => {
    const secret = "whsec_test";
    const body = '{"id":"ticket.purchased:x"}';
    const ts = "1800000000";
    const headers = {
      "X-Timestamp": ts,
      "X-Signature": signPartnerEvent(secret, ts, body),
    };
    expect(partnerVerifies(secret, headers, body, 1800000010)).toBe(true);
    expect(partnerVerifies(secret, headers, body + " ", 1800000010)).toBe(
      false,
    );
    expect(partnerVerifies("whsec_inny", headers, body, 1800000010)).toBe(
      false,
    );
    // Odtworzone po 10 minutach — za stare.
    expect(partnerVerifies(secret, headers, body, 1800000600)).toBe(false);
  });
});

describe("cron zdarzeń partnera — dostęp", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("bez CRON_SECRET albo ze złym sekretem → 401", async () => {
    vi.stubEnv("CRON_SECRET", "");
    const noSecret = await cron(new Request("http://test/api/cron"));
    expect(noSecret.status).toBe(401);

    vi.stubEnv("CRON_SECRET", "s3cret");
    const wrong = await cron(
      new Request("http://test/api/cron", {
        headers: { authorization: "Bearer zly" },
      }),
    );
    expect(wrong.status).toBe(401);
  });
});

describe.skipIf(!process.env.MONGODB_URI)("webhooki partnera", () => {
  const run = randomUUID().slice(0, 8);
  const prefix = `test-hooks-${run}`;
  const EVENT: Event = {
    _id: prefix,
    title: "Kordian",
    date: "2026-12-19",
    time: "18:00",
    stage: "Scena Kameralna",
    price: 4500,
  };
  const seats = "ABCDEFGH"
    .split("")
    .flatMap((row) => Array.from({ length: 10 }, (_, i) => `${row}${i + 1}`));
  let nextSeat = 0;
  let nextPartner = 0;

  type TestPartner = { id: string; key: string };

  async function newPartner(): Promise<TestPartner> {
    const partner = {
      id: `${prefix}-p${nextPartner++}`,
      key: generateApiKey(),
    };
    await partnersCollection().insertOne({
      _id: partner.id,
      name: partner.id,
      keyHash: hashApiKey(partner.key),
      createdAt: new Date(),
    });
    return partner;
  }

  function register(key: string | null, body: unknown) {
    return registerRoute(
      new Request("http://test/api/partner/v1/webhooks", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  }

  function remove(key: string, id: string) {
    return deleteRoute(
      new Request(`http://test/api/partner/v1/webhooks/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${key}` },
      }),
      { params: Promise.resolve({ id }) },
    );
  }

  async function addWebhook(partner: TestPartner, url: string) {
    const res = await register(partner.key, { url });
    expect(res.status).toBe(201);
    return (await res.json()) as { webhookId: string; secret: string };
  }

  async function reserve(partner: TestPartner) {
    const result = await createReservation(
      {
        eventId: EVENT._id,
        seatId: seats[nextSeat++],
        customerName: "Ola",
        email: "ola@example.com",
      },
      new Date(),
      { partnerId: partner.id, channel: "partner" },
    );
    if (!result.ok) throw new Error(result.code);
    return result.reservation.reservationId;
  }

  // Bilet partnera (jak confirm karty A) + zdarzenie do outboxa.
  async function sold(partner: TestPartner) {
    const reservationId = await reserve(partner);
    const code = `TEA-${randomUUID().slice(0, 6).toUpperCase()}`;
    await reservationsCollection().updateOne(
      { _id: new ObjectId(reservationId) },
      { $set: { status: "purchased", code, paidAt: new Date() } },
    );
    expect(await enqueueTicketPurchased(reservationId)).toBe(true);
    return { reservationId, code };
  }

  async function expired(partner: TestPartner) {
    const reservationId = await reserve(partner);
    const past = new Date(Date.now() - 1000);
    await reservationsCollection().updateOne(
      { _id: new ObjectId(reservationId) },
      { $set: { expiresAt: past } },
    );
    await partnerEventsCollection().updateOne(
      { _id: partnerEventId("reservation.expired", reservationId) },
      { $set: { dueAt: past } },
    );
    return reservationId;
  }

  type Call = { url: string; headers: Record<string, string>; body: string };

  function partnerServer(...statuses: (number | Error)[]) {
    const calls: Call[] = [];
    let i = 0;
    const fetchImpl = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          headers: init?.headers as Record<string, string>,
          body: String(init?.body),
        });
        const next = statuses[Math.min(i++, statuses.length - 1)] ?? 200;
        if (next instanceof Error) throw next;
        return new Response(null, { status: next });
      },
    ) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  const publicDns = async () => ["93.184.216.34"];

  function deliver(
    partner: TestPartner,
    fetchImpl: typeof fetch,
    now = new Date(),
    resolveHost = publicDns,
  ) {
    return deliverPartnerEvents({
      partnerId: partner.id,
      fetchImpl,
      resolveHost,
      now,
    });
  }

  const stored = (
    type: "ticket.purchased" | "reservation.expired",
    id: string,
  ) => partnerEventsCollection().findOne({ _id: partnerEventId(type, id) });

  const later = (ms: number) => new Date(Date.now() + ms);

  beforeAll(async () => {
    await ensureIndexes();
    await eventsCollection().insertOne(EVENT);
  });

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    const partnerIds = { $regex: `^${prefix}` };
    await reservationsCollection().deleteMany({ eventId: EVENT._id });
    await eventsCollection().deleteOne({ _id: EVENT._id });
    await partnersCollection().deleteMany({ _id: partnerIds });
    await partnerEventsCollection().deleteMany({ partnerId: partnerIds });
    await partnerWebhooksCollection().deleteMany({ partnerId: partnerIds });
    await getClient().close();
  });

  describe("POST /api/partner/v1/webhooks", () => {
    it("bez klucza i ze złym kluczem → 401 w formacie partnera", async () => {
      const none = await register(null, { url: "https://webhook.site/x" });
      expect(none.status).toBe(401);
      expect(none.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
      expect(await none.json()).toMatchObject({
        error: { code: "UNAUTHORIZED" },
      });

      const bad = await register(generateApiKey(), {
        url: "https://webhook.site/x",
      });
      expect(bad.status).toBe(401);
    });

    it("rejestracja → 201 { webhookId, secret }, sekret tylko raz", async () => {
      const partner = await newPartner();
      const res = await register(partner.key, {
        url: "  https://webhook.site/abc  ",
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body = await res.json();
      expect(Object.keys(body).sort()).toEqual(["secret", "webhookId"]);
      expect(body.secret).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);

      const doc = await partnerWebhooksCollection().findOne({
        _id: new ObjectId(body.webhookId as string),
      });
      expect(doc).toMatchObject({
        partnerId: partner.id,
        url: "https://webhook.site/abc",
        secret: body.secret,
        active: true,
      });

      // Drugi adres dostaje inny sekret.
      const second = await addWebhook(partner, "https://webhook.site/def");
      expect(second.secret).not.toBe(body.secret);
    });

    it.each([
      [{}],
      [{ url: "" }],
      [{ url: 42 }],
      ["{zly json"],
      [{ url: "http://webhook.site/x" }],
      [{ url: "https://localhost:3000/hook" }],
      [{ url: "https://127.0.0.1/hook" }],
      [{ url: "https://10.0.0.8/hook" }],
      [{ url: "https://192.168.0.2/hook" }],
      [{ url: "https://[::1]/hook" }],
      [{ url: `https://x.example.com/${"a".repeat(2100)}` }],
    ])("zły adres %j → 400 VALIDATION_ERROR", async (body) => {
      const partner = await newPartner();
      const res = await register(partner.key, body);
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.error.code).toBe("VALIDATION_ERROR");
      expect(typeof json.error.message).toBe("string");
      expect(
        await partnerWebhooksCollection().countDocuments({
          partnerId: partner.id,
        }),
      ).toBe(0);
    });
  });

  describe("DELETE /api/partner/v1/webhooks/:id", () => {
    it("wyłącza adres; ponowne DELETE → ta sama odpowiedź", async () => {
      const partner = await newPartner();
      const { webhookId } = await addWebhook(partner, "https://webhook.site/d");

      const first = await remove(partner.key, webhookId);
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({ webhookId, active: false });

      const again = await remove(partner.key, webhookId);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(firstBody);

      const doc = await partnerWebhooksCollection().findOne({
        _id: new ObjectId(webhookId),
      });
      expect(doc?.active).toBe(false);
      expect(doc?.disabledAt).toBeInstanceOf(Date);
    });

    it("cudzy, nieistniejący albo zły id → 404 (adres zostaje aktywny)", async () => {
      const owner = await newPartner();
      const other = await newPartner();
      const { webhookId } = await addWebhook(owner, "https://webhook.site/o");

      const foreign = await remove(other.key, webhookId);
      expect(foreign.status).toBe(404);
      expect(await foreign.json()).toMatchObject({
        error: { code: "NOT_FOUND" },
      });
      expect(
        (
          await partnerWebhooksCollection().findOne({
            _id: new ObjectId(webhookId),
          })
        )?.active,
      ).toBe(true);

      expect(
        (await remove(owner.key, new ObjectId().toHexString())).status,
      ).toBe(404);
      expect((await remove(owner.key, "nie-id")).status).toBe(404);
    });

    it("bez klucza → 401", async () => {
      const res = await deleteRoute(
        new Request("http://test/api/partner/v1/webhooks/x", {
          method: "DELETE",
        }),
        { params: Promise.resolve({ id: "x" }) },
      );
      expect(res.status).toBe(401);
    });
  });

  describe("wysyłka zdarzeń", () => {
    it("ticket.purchased: ciało, nagłówki i podpis do sprawdzenia kodem partnera", async () => {
      const partner = await newPartner();
      const hook = await addWebhook(partner, "https://webhook.site/sold");
      const { reservationId, code } = await sold(partner);
      const { calls, fetchImpl } = partnerServer(200);

      const now = new Date();
      const report = await deliver(partner, fetchImpl, now);
      expect(report).toMatchObject({ sent: 1, retried: 0, failed: 0 });
      expect(calls).toHaveLength(1);

      const [call] = calls;
      expect(call.url).toBe("https://webhook.site/sold");
      expect(call.headers["Content-Type"]).toBe("application/json");
      expect(
        partnerVerifies(
          hook.secret,
          call.headers,
          call.body,
          Math.floor(now.getTime() / 1000),
        ),
      ).toBe(true);

      const body = JSON.parse(call.body);
      expect(body).toEqual({
        id: `ticket.purchased:${reservationId}`,
        type: "ticket.purchased",
        createdAt: expect.any(String),
        data: {
          reservationId,
          eventId: EVENT._id,
          seatId: expect.any(String),
          code,
        },
      });
      expect(new Date(body.createdAt).toISOString()).toBe(body.createdAt);
      // Bez danych klienta.
      expect(call.body).not.toContain("ola@example.com");
      expect(call.body).not.toContain("Ola");

      const event = await stored("ticket.purchased", reservationId);
      expect(event).toMatchObject({ status: "sent", attempts: 1 });
      expect(event?.sentAt).toBeInstanceOf(Date);

      // Wysłane nie wychodzi drugi raz — także po czasie.
      const again = await deliver(partner, fetchImpl, later(24 * 3600_000));
      expect(again.sent).toBe(0);
      expect(calls).toHaveLength(1);
    });

    it("reservation.expired powstaje i wychodzi, choć nikt nie odczytał rezerwacji", async () => {
      const partner = await newPartner();
      await addWebhook(partner, "https://webhook.site/exp");
      const reservationId = await expired(partner);
      const { calls, fetchImpl } = partnerServer(204);

      const report = await deliver(partner, fetchImpl);
      expect(report).toMatchObject({ expired: 1, sent: 1 });
      expect(calls).toHaveLength(1);
      const body = JSON.parse(calls[0].body);
      expect(body).toMatchObject({
        id: `reservation.expired:${reservationId}`,
        type: "reservation.expired",
        data: { reservationId, eventId: EVENT._id },
      });
      expect(body.data.code).toBeUndefined();
      expect((await stored("reservation.expired", reservationId))?.status).toBe(
        "sent",
      );
      // Rezerwacja oznaczona — spóźniona płatność dostanie zwrot, nie bilet.
      const reservation = await reservationsCollection().findOne({
        _id: new ObjectId(reservationId),
      });
      expect(reservation?.partnerExpiredAt).toBeInstanceOf(Date);
    });

    it("timeout, potem 5xx, potem 2xx: to samo id, nowy timestamp i podpis", async () => {
      const partner = await newPartner();
      const hook = await addWebhook(partner, "https://webhook.site/flaky");
      const { reservationId } = await sold(partner);
      const timeout = new DOMException("timeout", "TimeoutError");
      const { calls, fetchImpl } = partnerServer(timeout, 503, 200);

      const t0 = new Date();
      expect((await deliver(partner, fetchImpl, t0)).retried).toBe(1);
      let event = await stored("ticket.purchased", reservationId);
      expect(event).toMatchObject({ status: "pending", attempts: 1 });
      expect(event?.lastError).toMatch(/Brak odpowiedzi w 5 s/);
      expect(event?.nextAttemptAt?.getTime()).toBe(t0.getTime() + 30_000);

      // Przed upływem odstępu — nic.
      expect((await deliver(partner, fetchImpl, later(10_000))).retried).toBe(
        0,
      );
      expect(calls).toHaveLength(1);

      const t1 = later(31_000);
      expect((await deliver(partner, fetchImpl, t1)).retried).toBe(1);
      event = await stored("ticket.purchased", reservationId);
      expect(event).toMatchObject({ status: "pending", attempts: 2 });
      expect(event?.lastError).toBe("HTTP 503");
      expect(event?.nextAttemptAt?.getTime()).toBe(t1.getTime() + 60_000);

      const t2 = later(120_000);
      expect((await deliver(partner, fetchImpl, t2)).sent).toBe(1);
      event = await stored("ticket.purchased", reservationId);
      expect(event).toMatchObject({ status: "sent", attempts: 3 });
      expect(event?.lastError).toBeUndefined();

      expect(calls).toHaveLength(3);
      const ids = calls.map((c) => JSON.parse(c.body).id);
      expect(new Set(ids)).toEqual(
        new Set([`ticket.purchased:${reservationId}`]),
      );
      const timestamps = calls.map((c) => c.headers["X-Timestamp"]);
      expect(new Set(timestamps).size).toBe(3);
      const signatures = calls.map((c) => c.headers["X-Signature"]);
      expect(new Set(signatures).size).toBe(3);
      // Ostatnie wysłanie przechodzi weryfikację w swojej chwili.
      expect(
        partnerVerifies(
          hook.secret,
          calls[2].headers,
          calls[2].body,
          Math.floor(t2.getTime() / 1000),
        ),
      ).toBe(true);
    });

    it("po limicie prób → failed z lastError, bez kolejnych wysyłek", async () => {
      const partner = await newPartner();
      await addWebhook(partner, "https://webhook.site/down");
      const { reservationId } = await sold(partner);
      await partnerEventsCollection().updateOne(
        { _id: partnerEventId("ticket.purchased", reservationId) },
        { $set: { attempts: MAX_DELIVERY_ATTEMPTS - 1 } },
      );
      const { calls, fetchImpl } = partnerServer(500);

      expect((await deliver(partner, fetchImpl)).failed).toBe(1);
      const event = await stored("ticket.purchased", reservationId);
      expect(event).toMatchObject({
        status: "failed",
        attempts: MAX_DELIVERY_ATTEMPTS,
        lastError: "HTTP 500",
      });
      expect(event?.nextAttemptAt).toBeUndefined();

      await deliver(partner, fetchImpl, later(24 * 3600_000));
      expect(calls).toHaveLength(1);
    });

    it("brak zarejestrowanego adresu → failed, nic nie wychodzi", async () => {
      const partner = await newPartner();
      const { reservationId } = await sold(partner);
      const { calls, fetchImpl } = partnerServer(200);

      expect((await deliver(partner, fetchImpl)).failed).toBe(1);
      expect(calls).toHaveLength(0);
      expect(await stored("ticket.purchased", reservationId)).toMatchObject({
        status: "failed",
        lastError: "Brak aktywnego adresu webhooka",
      });
    });

    it("adres wyłączony w trakcie ponowień → koniec wysyłki", async () => {
      const partner = await newPartner();
      const { webhookId } = await addWebhook(
        partner,
        "https://webhook.site/off",
      );
      const { reservationId } = await sold(partner);
      const { calls, fetchImpl } = partnerServer(502);

      expect((await deliver(partner, fetchImpl)).retried).toBe(1);
      expect((await remove(partner.key, webhookId)).status).toBe(200);

      expect((await deliver(partner, fetchImpl, later(60_000))).failed).toBe(1);
      expect(calls).toHaveLength(1);
      expect((await stored("ticket.purchased", reservationId))?.status).toBe(
        "failed",
      );
    });

    it("DNS wskazuje sieć prywatną → nie wysyłamy, ponowienie później", async () => {
      const partner = await newPartner();
      await addWebhook(partner, "https://rebind.example.com/hook");
      const { reservationId } = await sold(partner);
      const { calls, fetchImpl } = partnerServer(200);

      const report = await deliver(partner, fetchImpl, new Date(), async () => [
        "10.0.0.5",
      ]);
      expect(report.retried).toBe(1);
      expect(calls).toHaveLength(0);
      expect(
        (await stored("ticket.purchased", reservationId))?.lastError,
      ).toMatch(/sieć prywatną/);
    });

    it("zdarzenie partnera A nie trafia na adres partnera B", async () => {
      const a = await newPartner();
      const b = await newPartner();
      await addWebhook(a, "https://a.example.com/hook");
      await addWebhook(b, "https://b.example.com/hook");
      await sold(a);
      const { calls, fetchImpl } = partnerServer(200);

      await deliver(a, fetchImpl);
      await deliver(b, fetchImpl);
      expect(calls.map((c) => c.url)).toEqual(["https://a.example.com/hook"]);
    });

    it("dwa adresy, jeden nie odpowiada → ponowienie tylko do niego", async () => {
      const partner = await newPartner();
      await addWebhook(partner, "https://ok.example.com/hook");
      await addWebhook(partner, "https://down.example.com/hook");
      const { reservationId } = await sold(partner);
      const calls: string[] = [];
      let downFails = true;
      const fetchImpl = (async (url: string | URL | Request) => {
        calls.push(String(url));
        const down = String(url).includes("down");
        return new Response(null, { status: down && downFails ? 500 : 200 });
      }) as typeof fetch;

      expect((await deliver(partner, fetchImpl)).retried).toBe(1);
      downFails = false;
      expect((await deliver(partner, fetchImpl, later(60_000))).sent).toBe(1);
      expect(calls).toEqual([
        "https://ok.example.com/hook",
        "https://down.example.com/hook",
        "https://down.example.com/hook",
      ]);
      expect(
        (await stored("ticket.purchased", reservationId))?.deliveredTo,
      ).toHaveLength(2);
    });

    it("10 równoległych wyzwalaczy → jedno wysłanie każdego zdarzenia", async () => {
      const partner = await newPartner();
      await addWebhook(partner, "https://webhook.site/parallel");
      await sold(partner);
      await sold(partner);
      await expired(partner);
      const { calls, fetchImpl } = partnerServer(200);

      await Promise.all(
        Array.from({ length: 10 }, () => deliver(partner, fetchImpl)),
      );
      expect(calls).toHaveLength(3);
      const ids = calls.map((c) => JSON.parse(c.body).id);
      expect(new Set(ids).size).toBe(3);
      expect(
        await partnerEventsCollection().countDocuments({
          partnerId: partner.id,
          status: "sent",
        }),
      ).toBe(3);
    });
  });
});
