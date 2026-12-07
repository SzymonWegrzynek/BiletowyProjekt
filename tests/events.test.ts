import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as getEvents } from "@/app/api/events/route";
import { GET as getEvent } from "@/app/api/events/[id]/route";
import { eventsCollection, getClient, reservationsCollection } from "@/lib/db";
import type { Event, Reservation } from "@/lib/schemas";

// Handlery wołamy bezpośrednio, poza requestem Next.js.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: async () => {},
}));

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

// Własne id, żeby nie kolidować z danymi innych plików testowych.
const EVENT: Event = {
  _id: "test-events-dziady",
  title: "Dziady",
  date: "2026-11-14",
  time: "19:00",
  stage: "Duża Scena",
  price: 6000,
};
const OTHER_EVENT: Event = {
  _id: "test-events-wesele",
  title: "Wesele",
  date: "2026-11-21",
  time: "19:00",
  stage: "Duża Scena",
  price: 6000,
};
const EVENT_IDS = [EVENT._id, OTHER_EVENT._id];

function reservation(
  eventId: string,
  seatId: string,
  status: Reservation["status"],
  expiresInMs: number,
): Reservation {
  const now = Date.now();
  return {
    _id: new ObjectId(),
    eventId,
    seatId,
    customerName: "Jan",
    email: "jan@example.com",
    status,
    expiresAt: new Date(now + expiresInMs),
    createdAt: new Date(now),
    amount: 6000,
    ...(status === "purchased" ? { code: `TEA-${seatId}TEST` } : {}),
  };
}

async function cleanup() {
  await eventsCollection().deleteMany({ _id: { $in: EVENT_IDS } });
  await reservationsCollection().deleteMany({ eventId: { $in: EVENT_IDS } });
}

// Bez MONGODB_URI (np. w CI bez sekretu) pomijamy cały plik razem z hookami.
describe.skipIf(!process.env.MONGODB_URI)("events z bazy", () => {
  beforeAll(async () => {
    await cleanup();
    await eventsCollection().insertMany([EVENT, OTHER_EVENT]);
    await reservationsCollection().insertMany([
      reservation(EVENT._id, "A1", "held", 10 * 60_000), // ważna
      reservation(EVENT._id, "A2", "held", -60_000), // wygasła
      reservation(EVENT._id, "C5", "purchased", -60_000), // kupiona (expiresAt bez znaczenia)
      reservation(OTHER_EVENT._id, "F7", "held", 10 * 60_000), // inny spektakl
    ]);
  });

  afterAll(async () => {
    await cleanup();
    await getClient().close();
  });

  describe("GET /api/events", () => {
    it("zwraca spektakle z bazy w kształcie z kontraktu", async () => {
      const res = await getEvents();
      expect(res.status).toBe(200);
      const events: Event[] = await res.json();
      const found = events.find((e) => e._id === EVENT._id);
      expect(found).toEqual(EVENT);
      // Etap IV: `seats` (plan miejsc, np. waitlist-test) jest opcjonalne.
      for (const e of events) {
        const keys = Object.keys(e).filter((k) => k !== "seats");
        expect(keys.sort()).toEqual(
          ["_id", "date", "price", "stage", "time", "title"].sort(),
        );
        if ("seats" in e) {
          expect((e as { seats: unknown }).seats).toEqual(
            expect.arrayContaining([
              expect.stringMatching(/^[A-H]([1-9]|10)$/),
            ]),
          );
        }
      }
    });
  });

  describe("GET /api/events/:id", () => {
    it("zwraca { event, takenSeats } z kupionymi i ważnymi rezerwacjami", async () => {
      const res = await getEvent(new Request("http://test"), ctx(EVENT._id));
      expect(res.status).toBe(200);
      const body = await res.json();
      // Etap IV dodaje soldOut (80 miejsc, 2 zajęte → false).
      expect(Object.keys(body).sort()).toEqual([
        "event",
        "soldOut",
        "takenSeats",
      ]);
      expect(body.soldOut).toBe(false);
      expect(body.event).toEqual(EVENT);
      expect([...body.takenSeats].sort()).toEqual(["A1", "C5"]);
    });

    it("wygasła rezerwacja nie blokuje miejsca", async () => {
      const res = await getEvent(new Request("http://test"), ctx(EVENT._id));
      expect((await res.json()).takenSeats).not.toContain("A2");
    });

    it("nie miesza miejsc z innych spektakli", async () => {
      const res = await getEvent(
        new Request("http://test"),
        ctx(OTHER_EVENT._id),
      );
      expect((await res.json()).takenSeats).toEqual(["F7"]);
    });

    it.each([
      ["nieistniejący spektakl", "nie-ma"],
      ["puste id", ""],
      ["id w formacie ObjectId", "507f1f77bcf86cd799439011"],
      ["dziwne znaki", "$where"],
    ])("404 NOT_FOUND: %s", async (_name, id) => {
      const res = await getEvent(new Request("http://test"), ctx(id));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: expect.any(String),
        code: "NOT_FOUND",
      });
    });
  });
});
