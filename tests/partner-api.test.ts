import { randomUUID } from "node:crypto";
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
import { POST as mcp } from "@/app/api/mcp/route";
import { GET as partnerEvent } from "@/app/api/partner/v1/events/[id]/route";
import { GET as partnerEvents } from "@/app/api/partner/v1/events/route";
import { POST as confirmRoute } from "@/app/api/partner/v1/reservations/[id]/confirm/route";
import { GET as partnerStatus } from "@/app/api/partner/v1/reservations/[id]/route";
import { POST as reserveRoute } from "@/app/api/partner/v1/reservations/route";
import { GET as publicEvent } from "@/app/api/events/[id]/route";
import { GET as publicStatus } from "@/app/api/reservations/[id]/route";
import { POST as purchase } from "@/app/api/reservations/[id]/purchase/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  idempotencyKeysCollection,
  partnerEventsCollection,
  partnersCollection,
  rateLimitsCollection,
  reservationsCollection,
} from "@/lib/db";
import { partnerEventId } from "@/lib/partner-events";
import {
  CLAIM_LEASE_MS,
  idempotencyKeyProblem,
  requestFingerprint,
  withIdempotency,
} from "@/lib/partner-idempotency";
import { generateApiKey, hashApiKey } from "@/lib/partners";
import { takePartnerSlot } from "@/lib/rate-limit";
import {
  confirmPartnerSale,
  createReservation,
} from "@/lib/reservation-service";
import type { Event } from "@/lib/schemas";

// Etap V, karta A (Maciek) — API partnera /api/partner/v1: klucz, wydarzenia,
// rezerwacja, confirm, stan rezerwacji, Idempotency-Key, izolacja partnerów
// i limit 60/min. Handlery wołane prawdziwymi żądaniami na bazie testowej.

const BASE = "http://test/api/partner/v1";

function req(
  key: string | null,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  return new Request(BASE + path, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...init.headers,
    },
    body:
      init.body === undefined
        ? undefined
        : typeof init.body === "string"
          ? init.body
          : JSON.stringify(init.body),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://teatr.example");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Idempotency-Key — reguły (bez bazy)", () => {
  it.each([
    ["3f1c2b9e-order-1042", null],
    ["", /pusty/],
    ["   ", /pusty/],
    ["x".repeat(256), /255/],
    ["zamówienie-ś", /ASCII/],
    ["z spacją", /ASCII/],
  ])("%j", (key, problem) => {
    const result = idempotencyKeyProblem(key);
    if (problem === null) expect(result).toBeNull();
    else expect(result).toMatch(problem);
  });

  it("odcisk nie zależy od kolejności pól, zależy od wartości i operacji", () => {
    const a = requestFingerprint("op", '{"a":1,"b":"x"}');
    expect(requestFingerprint("op", '{ "b": "x", "a": 1 }')).toBe(a);
    expect(requestFingerprint("op", '{"a":2,"b":"x"}')).not.toBe(a);
    expect(requestFingerprint("inna", '{"a":1,"b":"x"}')).not.toBe(a);
    expect(requestFingerprint("op", "nie-json")).not.toBe(
      requestFingerprint("op", "nie-json-2"),
    );
  });
});

describe.skipIf(!process.env.MONGODB_URI)(
  "API partnera /api/partner/v1",
  () => {
    const run = randomUUID().slice(0, 8);
    const EVENT: Event = {
      _id: `test-partner-api-${run}`,
      title: `Spektakl partnera ${run}`,
      date: "2026-12-19",
      time: "19:00",
      stage: "Duża Scena",
      price: 6000,
    };
    const partnerA = { _id: `test-api-a-${run}`, key: generateApiKey() };
    const partnerB = { _id: `test-api-b-${run}`, key: generateApiKey() };
    const partnerIds = [partnerA._id, partnerB._id];

    let seatNo = 0;
    // Każdy test bierze własne miejsce (A1, A2, …, B1, …), żeby się nie mieszały.
    function nextSeat(): string {
      const n = seatNo++;
      return `${"ABCDEFGH"[Math.floor(n / 10)]}${(n % 10) + 1}`;
    }
    function body(seatId: string, email = "ola@example.com") {
      return { eventId: EVENT._id, seatId, customerName: "Ola", email };
    }

    async function reserve(
      key: string,
      seatId: string,
      headers?: Record<string, string>,
    ) {
      const res = await reserveRoute(
        req(key, "/reservations", {
          method: "POST",
          body: body(seatId),
          headers,
        }),
      );
      return { res, json: await res.json() };
    }

    async function confirm(key: string, id: string) {
      const res = await confirmRoute(
        req(key, `/reservations/${id}/confirm`, { method: "POST" }),
        params(id),
      );
      return { res, json: await res.json() };
    }

    async function status(key: string, id: string) {
      const res = await partnerStatus(
        req(key, `/reservations/${id}`),
        params(id),
      );
      return { res, json: await res.json() };
    }

    async function expire(id: string) {
      await reservationsCollection().updateOne(
        { _id: new ObjectId(id) },
        { $set: { expiresAt: new Date(Date.now() - 1_000) } },
      );
    }

    beforeAll(async () => {
      await ensureIndexes();
      await eventsCollection().insertOne(EVENT);
      await partnersCollection().insertMany(
        [partnerA, partnerB].map(({ _id, key }) => ({
          _id,
          name: _id,
          keyHash: hashApiKey(key),
          createdAt: new Date(),
        })),
      );
    });

    afterAll(async () => {
      await reservationsCollection().deleteMany({ eventId: EVENT._id });
      await eventsCollection().deleteOne({ _id: EVENT._id });
      await partnersCollection().deleteMany({ _id: { $in: partnerIds } });
      await partnerEventsCollection().deleteMany({
        partnerId: { $in: partnerIds },
      });
      await idempotencyKeysCollection().deleteMany({
        partnerId: { $in: partnerIds },
      });
      await getClient().close();
    });

    describe("klucz (401)", () => {
      it.each([
        ["brak nagłówka", null],
        ["nieznany klucz", "pk_test_nieznany"],
      ])("%s → 401 na każdym endpoincie", async (_n, key) => {
        const id = new ObjectId().toHexString();
        const responses = await Promise.all([
          partnerEvents(req(key, "/events")),
          partnerEvent(req(key, `/events/${EVENT._id}`), params(EVENT._id)),
          reserveRoute(
            req(key, "/reservations", { method: "POST", body: body("A1") }),
          ),
          confirmRoute(
            req(key, `/reservations/${id}/confirm`, { method: "POST" }),
            params(id),
          ),
          partnerStatus(req(key, `/reservations/${id}`), params(id)),
        ]);
        for (const res of responses) {
          expect(res.status).toBe(401);
          expect(res.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
          const json = await res.json();
          expect(json.error.code).toBe("UNAUTHORIZED");
          expect(typeof json.error.message).toBe("string");
        }
        // Nic nie powstało.
        expect(
          await reservationsCollection().countDocuments({ eventId: EVENT._id }),
        ).toBe(0);
      });
    });

    describe("wydarzenia", () => {
      it("GET /events — to samo co publiczne GET /api/events", async () => {
        const res = await partnerEvents(req(partnerA.key, "/events"));
        expect(res.status).toBe(200);
        const events = await res.json();
        const ours = events.find((e: Event) => e._id === EVENT._id);
        expect(ours).toEqual(EVENT);
      });

      it("GET /events/:id — to samo co publiczne, 404 w formacie partnera", async () => {
        const res = await partnerEvent(
          req(partnerA.key, `/events/${EVENT._id}`),
          params(EVENT._id),
        );
        expect(res.status).toBe(200);
        const view = await res.json();
        const pub = await (
          await publicEvent(new Request("http://test"), params(EVENT._id))
        ).json();
        expect(view).toEqual(pub);
        expect(view).toMatchObject({ event: EVENT, soldOut: false });
        expect(Array.isArray(view.takenSeats)).toBe(true);

        const missing = await partnerEvent(
          req(partnerA.key, "/events/nie-ma"),
          params("nie-ma"),
        );
        expect(missing.status).toBe(404);
        expect((await missing.json()).error.code).toBe("NOT_FOUND");
      });
    });

    describe("POST /reservations", () => {
      it("201 { reservationId, expiresAt }; rezerwacja partnera z kanałem partner", async () => {
        const seat = nextSeat();
        const { res, json } = await reserve(partnerA.key, seat);
        expect(res.status).toBe(201);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(Object.keys(json).sort()).toEqual([
          "expiresAt",
          "reservationId",
        ]);
        expect(new Date(json.expiresAt).getTime()).toBeGreaterThan(Date.now());

        const saved = await reservationsCollection().findOne({
          _id: new ObjectId(json.reservationId),
        });
        expect(saved).toMatchObject({
          partnerId: partnerA._id,
          channel: "partner",
          status: "held",
          amount: 6000,
          seatId: seat,
        });
        // reservation.expired zaplanowane razem z rezerwacją (karta B).
        const scheduled = await partnerEventsCollection().findOne({
          _id: partnerEventId("reservation.expired", json.reservationId),
        });
        expect(scheduled?.status).toBe("scheduled");

        // Zajęte miejsce widać na widowni partnera.
        const view = await (
          await partnerEvent(
            req(partnerA.key, `/events/${EVENT._id}`),
            params(EVENT._id),
          )
        ).json();
        expect(view.takenSeats).toContain(seat);
      });

      it("te same dane drugi raz → 200 z tą samą rezerwacją; inny partner → 409", async () => {
        const seat = nextSeat();
        const first = await reserve(partnerA.key, seat);
        const again = await reserve(partnerA.key, seat);
        expect(again.res.status).toBe(200);
        expect(again.json.reservationId).toBe(first.json.reservationId);

        const other = await reserve(partnerB.key, seat);
        expect(other.res.status).toBe(409);
        expect(other.json).toEqual({
          error: { code: "SEAT_TAKEN", message: expect.any(String) },
        });
      });

      it.each([
        ["brak ciała", undefined],
        ["zły JSON", "{nie-json"],
        ["złe miejsce", { ...body("Z99") }],
        ["zły e-mail", { ...body("A1"), email: "nie-email" }],
      ])("%s → 400 VALIDATION_ERROR", async (_n, payload) => {
        const res = await reserveRoute(
          req(partnerA.key, "/reservations", {
            method: "POST",
            body: payload,
          }),
        );
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe("VALIDATION_ERROR");
      });

      it("nieznany spektakl → 404 NOT_FOUND", async () => {
        const res = await reserveRoute(
          req(partnerA.key, "/reservations", {
            method: "POST",
            body: { ...body("A1"), eventId: "nie-ma-takiego" },
          }),
        );
        expect(res.status).toBe(404);
        expect((await res.json()).error.code).toBe("NOT_FOUND");
      });
    });

    describe("confirm i stan rezerwacji", () => {
      it("held → confirm → paid z kodem; ponowny confirm = ten sam kod; ticket.purchased raz", async () => {
        const { json: r } = await reserve(partnerA.key, nextSeat());

        const held = await status(partnerA.key, r.reservationId);
        expect(held.res.status).toBe(200);
        expect(held.res.headers.get("Cache-Control")).toBe("no-store");
        expect(held.json).toEqual({ status: "held", expiresAt: r.expiresAt });

        const first = await confirm(partnerA.key, r.reservationId);
        expect(first.res.status).toBe(200);
        expect(first.json.code).toMatch(/^TEA-[A-Z0-9]{6}$/);
        const second = await confirm(partnerA.key, r.reservationId);
        expect(second.res.status).toBe(200);
        expect(second.json.code).toBe(first.json.code);

        const saved = await reservationsCollection().findOne({
          _id: new ObjectId(r.reservationId),
        });
        expect(saved).toMatchObject({
          status: "purchased",
          code: first.json.code,
          paidVia: "partner",
        });
        expect(saved?.paidAt).toBeInstanceOf(Date);

        const paid = await status(partnerA.key, r.reservationId);
        expect(paid.json).toEqual({
          status: "paid",
          expiresAt: r.expiresAt,
          code: first.json.code,
        });

        const events = await partnerEventsCollection()
          .find({ reservationId: r.reservationId })
          .toArray();
        const purchased = events.filter((e) => e.type === "ticket.purchased");
        expect(purchased).toHaveLength(1);
        expect(purchased[0].data).toEqual({
          reservationId: r.reservationId,
          eventId: EVENT._id,
          seatId: saved?.seatId,
          code: first.json.code,
        });
        expect(["pending", "failed", "sent"]).toContain(purchased[0].status);
      });

      it("po wygaśnięciu: GET → expired, confirm → 410, miejsce wraca do puli", async () => {
        const seat = nextSeat();
        const { json: r } = await reserve(partnerA.key, seat);
        await expire(r.reservationId);

        const s = await status(partnerA.key, r.reservationId);
        expect(s.json.status).toBe("expired");
        const c = await confirm(partnerA.key, r.reservationId);
        expect(c.res.status).toBe(410);
        expect(c.json.error.code).toBe("RESERVATION_EXPIRED");

        // Nie posprzątana, a i tak nie blokuje: inny partner rezerwuje.
        const other = await reserve(partnerB.key, seat);
        expect(other.res.status).toBe(201);
      });

      it("confirm na granicy TTL: expiresAt == now → 410 (liczy się czas, nie status)", async () => {
        const { json: r } = await reserve(partnerA.key, nextSeat());
        const at = new Date(r.expiresAt);
        const result = await confirmPartnerSale(
          partnerA._id,
          r.reservationId,
          at,
        );
        expect(result).toEqual({ ok: false, code: "RESERVATION_EXPIRED" });
        const before = new Date(at.getTime() - 1);
        const ok = await confirmPartnerSale(
          partnerA._id,
          r.reservationId,
          before,
        );
        expect(ok.ok).toBe(true);
      });

      it("cudza, publiczna, nieistniejąca i złe id → 404 (GET i confirm), bez zmian w bazie", async () => {
        const { json: mine } = await reserve(partnerA.key, nextSeat());
        const pub = await createReservation(body(nextSeat()), new Date());
        if (!pub.ok) throw new Error("publiczna rezerwacja nie powstała");
        const ids = [
          mine.reservationId, // cudza dla partnera B
          pub.reservation.reservationId, // publiczna
          new ObjectId().toHexString(),
          "nie-id",
        ];
        for (const id of ids) {
          const s = await status(partnerB.key, id);
          expect(s.res.status).toBe(404);
          expect(s.json.error.code).toBe("NOT_FOUND");
          const c = await confirm(partnerB.key, id);
          expect(c.res.status).toBe(404);
          expect(c.json.error.code).toBe("NOT_FOUND");
        }
        const untouched = await reservationsCollection()
          .find({
            _id: {
              $in: [mine.reservationId, pub.reservation.reservationId].map(
                (id) => new ObjectId(id),
              ),
            },
          })
          .toArray();
        expect(untouched.map((r) => r.status)).toEqual(["held", "held"]);
      });

      it("rezerwacja z MCP → 409 NOT_CONFIRMABLE", async () => {
        const result = await createReservation(body(nextSeat()), new Date(), {
          partnerId: partnerA._id,
          channel: "mcp",
        });
        if (!result.ok) throw new Error("rezerwacja MCP nie powstała");
        const id = result.reservation.reservationId;
        const c = await confirm(partnerA.key, id);
        expect(c.res.status).toBe(409);
        expect(c.json.error.code).toBe("NOT_CONFIRMABLE");
        // A stan widać normalnie.
        expect((await status(partnerA.key, id)).json.status).toBe("held");
      });

      it("stary /purchase nie działa dla rezerwacji partnera (404)", async () => {
        const { json: r } = await reserve(partnerA.key, nextSeat());
        const res = await purchase(
          new Request("http://test"),
          params(r.reservationId),
        );
        expect(res.status).toBe(404);
      });

      it("publiczne GET /api/reservations/:id nie zdradza danych klienta partnera", async () => {
        const { json: r } = await reserve(partnerA.key, nextSeat());
        const res = await publicStatus(
          new Request("http://test"),
          params(r.reservationId),
        );
        const text = await res.text();
        expect(text).not.toContain("ola@example.com");
        expect(text).not.toContain("Ola");
        expect(text).not.toContain(partnerA._id);
      });
    });

    describe("zagrożenie: podwójna sprzedaż", () => {
      it("10 równoległych confirm → jeden kod, jeden bilet, jedno zdarzenie", async () => {
        const { json: r } = await reserve(partnerA.key, nextSeat());
        const results = await Promise.all(
          Array.from({ length: 10 }, () =>
            confirm(partnerA.key, r.reservationId),
          ),
        );
        expect(results.map((x) => x.res.status)).toEqual(Array(10).fill(200));
        expect(new Set(results.map((x) => x.json.code)).size).toBe(1);
        expect(
          await partnerEventsCollection().countDocuments({
            reservationId: r.reservationId,
            type: "ticket.purchased",
          }),
        ).toBe(1);
      });

      it("confirm równo z webhookiem Stripe'a → wygrywa jeden zapis, drugi dostaje odmowę", async () => {
        for (let round = 0; round < 5; round++) {
          const { json: r } = await reserve(partnerA.key, nextSeat());
          const _id = new ObjectId(r.reservationId);
          // Ten sam warunkowy zapis co webhook (app/api/webhooks/stripe).
          const stripe = reservationsCollection().findOneAndUpdate(
            {
              _id,
              status: "held",
              pointsReleasedAt: { $exists: false },
              partnerExpiredAt: { $exists: false },
            },
            {
              $set: {
                status: "purchased",
                code: `TEA-S${round}${run.slice(0, 4).toUpperCase()}`,
                paidVia: "stripe",
                paidSessionId: `cs_test_${run}_${round}`,
              },
            },
            { returnDocument: "after" },
          );
          const [stripeWon, partner] = await Promise.all([
            stripe,
            confirm(partnerA.key, r.reservationId),
          ]);
          const saved = await reservationsCollection().findOne({ _id });
          if (stripeWon) {
            expect(partner.res.status).toBe(409);
            expect(partner.json.error.code).toBe("ALREADY_PAID");
            expect(saved?.paidVia).toBe("stripe");
          } else {
            expect(partner.res.status).toBe(200);
            expect(saved).toMatchObject({
              paidVia: "partner",
              code: partner.json.code,
            });
          }
        }
      });

      it("po reservation.expired (partnerExpiredAt) confirm nie da biletu", async () => {
        const { json: r } = await reserve(partnerA.key, nextSeat());
        await reservationsCollection().updateOne(
          { _id: new ObjectId(r.reservationId) },
          { $set: { partnerExpiredAt: new Date() } },
        );
        const c = await confirm(partnerA.key, r.reservationId);
        expect(c.res.status).toBe(410);
      });
    });

    describe("zagrożenie: Idempotency-Key", () => {
      const key = () => `order-${randomUUID()}`;

      it("powtórka z tym samym ciałem → ta sama odpowiedź, jedna rezerwacja", async () => {
        const k = key();
        const seat = nextSeat();
        const first = await reserve(partnerA.key, seat, {
          "Idempotency-Key": k,
        });
        expect(first.res.status).toBe(201);
        expect(first.res.headers.get("Idempotent-Replayed")).toBeNull();

        // Kolejność pól bez znaczenia.
        const reordered = {
          email: "ola@example.com",
          customerName: "Ola",
          seatId: seat,
          eventId: EVENT._id,
        };
        for (const payload of [body(seat), reordered]) {
          const res = await reserveRoute(
            req(partnerA.key, "/reservations", {
              method: "POST",
              body: payload,
              headers: { "Idempotency-Key": k },
            }),
          );
          expect(res.status).toBe(201);
          expect(res.headers.get("Idempotent-Replayed")).toBe("true");
          expect(await res.json()).toEqual(first.json);
        }
        expect(
          await reservationsCollection().countDocuments({
            eventId: EVENT._id,
            seatId: seat,
          }),
        ).toBe(1);
      });

      it("ten sam klucz, inne ciało → 422 IDEMPOTENCY_MISMATCH, bez rezerwacji", async () => {
        const k = key();
        const seat = nextSeat();
        const other = nextSeat();
        await reserve(partnerA.key, seat, { "Idempotency-Key": k });
        const res = await reserve(partnerA.key, other, {
          "Idempotency-Key": k,
        });
        expect(res.res.status).toBe(422);
        expect(res.json.error.code).toBe("IDEMPOTENCY_MISMATCH");
        expect(
          await reservationsCollection().countDocuments({
            eventId: EVENT._id,
            seatId: other,
          }),
        ).toBe(0);
      });

      it("20 równoległych z tym samym kluczem → jedna rezerwacja, reszta 409 albo powtórka", async () => {
        const k = key();
        const seat = nextSeat();
        const results = await Promise.all(
          Array.from({ length: 20 }, () =>
            reserve(partnerA.key, seat, { "Idempotency-Key": k }),
          ),
        );
        const created = results.filter((x) => x.res.status === 201);
        const busy = results.filter((x) => x.res.status === 409);
        expect(created.length + busy.length).toBe(20);
        expect(created.length).toBeGreaterThanOrEqual(1);
        expect(new Set(created.map((x) => x.json.reservationId)).size).toBe(1);
        for (const x of busy) {
          expect(x.json.error.code).toBe("IDEMPOTENCY_IN_PROGRESS");
        }
        expect(
          created.filter(
            (x) => x.res.headers.get("Idempotent-Replayed") === null,
          ),
        ).toHaveLength(1);
        expect(
          await reservationsCollection().countDocuments({
            eventId: EVENT._id,
            seatId: seat,
          }),
        ).toBe(1);
      });

      it("ten sam klucz u dwóch partnerów → dwa osobne żądania", async () => {
        const k = key();
        const a = await reserve(partnerA.key, nextSeat(), {
          "Idempotency-Key": k,
        });
        const b = await reserve(partnerB.key, nextSeat(), {
          "Idempotency-Key": k,
        });
        expect(a.res.status).toBe(201);
        expect(b.res.status).toBe(201);
        expect(b.json.reservationId).not.toBe(a.json.reservationId);
        expect(b.res.headers.get("Idempotent-Replayed")).toBeNull();
      });

      it("odpowiedź 4xx też jest zapamiętana", async () => {
        const k = key();
        const seat = nextSeat();
        await reserve(partnerB.key, seat); // zajmuje miejsce
        const first = await reserve(partnerA.key, seat, {
          "Idempotency-Key": k,
        });
        expect(first.res.status).toBe(409);
        expect(first.json.error.code).toBe("SEAT_TAKEN");
        const again = await reserve(partnerA.key, seat, {
          "Idempotency-Key": k,
        });
        expect(again.res.status).toBe(409);
        expect(again.res.headers.get("Idempotent-Replayed")).toBe("true");
        expect(again.json).toEqual(first.json);
      });

      it("5xx i wyjątek nie są zapamiętywane — ponowienie wykonuje się znowu", async () => {
        const k = key();
        const now = new Date();
        let calls = 0;
        const failing = await withIdempotency(
          partnerA._id,
          k,
          "h",
          now,
          async () => {
            calls++;
            return Response.json({ error: "x" }, { status: 503 });
          },
        );
        expect(failing.status).toBe(503);
        await expect(
          withIdempotency(partnerA._id, k, "h", now, async () => {
            calls++;
            throw new Error("baza leży");
          }),
        ).rejects.toThrow("baza leży");
        const ok = await withIdempotency(
          partnerA._id,
          k,
          "h",
          now,
          async () => {
            calls++;
            return Response.json({ ok: true }, { status: 201 });
          },
        );
        expect(ok.status).toBe(201);
        expect(calls).toBe(3);
      });

      it("klucz w toku → 409; po dzierżawie (przerwane żądanie) ponowienie go przejmuje", async () => {
        const k = key();
        const now = new Date();
        await idempotencyKeysCollection().insertOne({
          _id: new ObjectId(),
          partnerId: partnerA._id,
          key: k,
          requestHash: "h",
          status: "processing",
          createdAt: now,
          lockedAt: now,
          expiresAt: new Date(now.getTime() + 60_000),
        });
        let calls = 0;
        const job = async () => {
          calls++;
          return Response.json({ ok: true }, { status: 201 });
        };
        const busy = await withIdempotency(partnerA._id, k, "h", now, job);
        expect(busy.status).toBe(409);
        expect((await busy.json()).error.code).toBe("IDEMPOTENCY_IN_PROGRESS");
        expect(calls).toBe(0);

        const later = new Date(now.getTime() + CLAIM_LEASE_MS + 1);
        const [x, y] = await Promise.all([
          withIdempotency(partnerA._id, k, "h", later, job),
          withIdempotency(partnerA._id, k, "h", later, job),
        ]);
        expect([x.status, y.status].sort()).toEqual([201, 409]);
        expect(calls).toBe(1);
      });

      it("bez nagłówka → zwykłe zachowanie; zły nagłówek → 400", async () => {
        const seat = nextSeat();
        const plain = await reserve(partnerA.key, seat);
        expect(plain.res.status).toBe(201);
        expect(
          await idempotencyKeysCollection().countDocuments({
            partnerId: partnerA._id,
            requestHash: requestFingerprint(
              "POST /api/partner/v1/reservations",
              JSON.stringify(body(seat)),
            ),
          }),
        ).toBe(0);
        const bad = await reserve(partnerA.key, nextSeat(), {
          "Idempotency-Key": "x".repeat(256),
        });
        expect(bad.res.status).toBe(400);
        expect(bad.json.error.code).toBe("VALIDATION_ERROR");
      });
    });

    describe("zagrożenie: limit 60/min na klucz", () => {
      it("60 OK, 61. → 429; po minucie znowu OK; drugi klucz niezależny", async () => {
        vi.stubEnv("PARTNER_RATE_LIMIT", "60");
        const id = `test-limit-${run}-seq`;
        const start = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 1_000);
        for (let i = 0; i < 60; i++) {
          expect(await takePartnerSlot(id, start)).toBeNull();
        }
        const retry = await takePartnerSlot(id, start);
        expect(retry).toBeGreaterThan(0);
        expect(retry).toBeLessThanOrEqual(60);
        expect(await takePartnerSlot(`${id}-inny`, start)).toBeNull();
        const nextMinute = new Date(start.getTime() + 60_000);
        expect(await takePartnerSlot(id, nextMinute)).toBeNull();
        await rateLimitsCollection().deleteMany({
          _id: { $regex: `^partner:${id}` },
        });
      });

      it("100 równoległych → dokładnie 60 przechodzi", async () => {
        vi.stubEnv("PARTNER_RATE_LIMIT", "60");
        const id = `test-limit-${run}-par`;
        const now = new Date();
        const results = await Promise.all(
          Array.from({ length: 100 }, () => takePartnerSlot(id, now)),
        );
        expect(results.filter((r) => r === null)).toHaveLength(60);
        await rateLimitsCollection().deleteMany({
          _id: { $regex: `^partner:${id}` },
        });
      });

      it("API partnera i MCP dzielą licznik; zły klucz go nie zużywa; 429 z Retry-After", async () => {
        const limited = { _id: `test-api-limit-${run}`, key: generateApiKey() };
        await partnersCollection().insertOne({
          _id: limited._id,
          name: limited._id,
          keyHash: hashApiKey(limited.key),
          createdAt: new Date(),
        });
        vi.stubEnv("PARTNER_RATE_LIMIT", "3");
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Math.ceil(Date.now() / 60_000) * 60_000 + 1_000);

        // Zły klucz × 5 — nie liczy się do limitu nikogo.
        for (let i = 0; i < 5; i++) {
          expect(
            (await partnerEvents(req("pk_test_zly", "/events"))).status,
          ).toBe(401);
        }
        expect((await partnerEvents(req(limited.key, "/events"))).status).toBe(
          200,
        );
        const viaMcp = await mcp(
          new Request("http://test/api/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-06-18",
              authorization: `Bearer ${limited.key}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
            }),
          }),
        );
        expect(viaMcp.status).toBe(200);
        expect((await partnerEvents(req(limited.key, "/events"))).status).toBe(
          200,
        );
        const blocked = await reserveRoute(
          req(limited.key, "/reservations", {
            method: "POST",
            body: body(nextSeat()),
          }),
        );
        expect(blocked.status).toBe(429);
        expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect((await blocked.json()).error.code).toBe("RATE_LIMITED");
        // Inny klucz działa dalej (własny licznik).
        expect((await partnerEvents(req(partnerB.key, "/events"))).status).toBe(
          200,
        );

        vi.useRealTimers();
        await partnersCollection().deleteOne({ _id: limited._id });
        await rateLimitsCollection().deleteMany({
          _id: { $regex: `^partner:${limited._id}` },
        });
      });
    });
  },
);
