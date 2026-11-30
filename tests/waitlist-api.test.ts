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
import { POST as join } from "@/app/api/events/[id]/waitlist/route";
import { GET as read, DELETE as leave } from "@/app/api/waitlist/[id]/route";
import { GET as details } from "@/app/api/events/[id]/route";
import { GET as list } from "@/app/api/events/route";
import { POST as reserve } from "@/app/api/reservations/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  reservationsCollection,
  waitlistCollection,
} from "@/lib/db";
import { seedDatabase } from "@/lib/seed-db";
import { SEED_EVENTS } from "@/lib/seed-data";
import { joinedWaitlistSchema, waitlistStatusSchema } from "@/lib/waitlist";
import type { Event } from "@/lib/schemas";

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => {},
}));
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method = "GET", body?: unknown, ip = "waitlist-api") =>
  new Request("http://test", {
    method,
    headers: { "content-type": "application/json", "x-real-ip": ip },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const valid = { customerName: "Anna Testowa", email: "anna@example.com" };

describe("walidacja API kolejki bez bazy", () => {
  it.each([
    null,
    {},
    { ...valid, email: "x" },
    { ...valid, customerName: " " },
  ])("zły zapis → 400", async (body) => {
    const res = await join(request("POST", body), ctx("waitlist-test"));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VALIDATION_ERROR");
  });
  it("niepoprawny JSON → 400", async () => {
    expect(
      (
        await join(
          new Request("http://test", { method: "POST", body: "{" }),
          ctx("waitlist-test"),
        )
      ).status,
    ).toBe(400);
  });
  it.each(["", "bad", "$where"])("złe id %s → GET i DELETE 404", async (id) => {
    expect((await read(request(), ctx(id))).status).toBe(404);
    expect((await leave(request("DELETE"), ctx(id))).status).toBe(404);
  });
});

describe.skipIf(!process.env.MONGODB_URI)(
  "API kolejki z transakcjami MongoDB",
  () => {
    const ownedEvents: string[] = [];
    let event: Event;
    let fetchMock: ReturnType<typeof vi.fn>;
    beforeAll(async () => {
      await ensureIndexes();
    });
    beforeEach(async () => {
      vi.stubEnv("RESEND_API_KEY", "");
      vi.stubEnv("WAITLIST_RATE_LIMIT", "100000");
      fetchMock = vi.fn(async () =>
        Response.json({ id: `mail-${randomUUID()}` }),
      );
      vi.stubGlobal("fetch", fetchMock);
      event = {
        ...SEED_EVENTS.find((item) => item._id === "waitlist-test")!,
        _id: `test-waitlist-api-${randomUUID()}`,
      };
      ownedEvents.push(event._id);
      await eventsCollection().insertOne(event);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    afterAll(async () => {
      await waitlistCollection().deleteMany({ eventId: { $in: ownedEvents } });
      await reservationsCollection().deleteMany({
        eventId: { $in: ownedEvents },
      });
      await eventsCollection().deleteMany({ _id: { $in: ownedEvents } });
      await getClient().close();
    });
    async function book(seatId: string) {
      const response = await reserve(
        request("POST", {
          eventId: event._id,
          seatId,
          customerName: "Gość",
          email: `seat-${seatId}@example.com`,
        }),
      );
      expect(response.status).toBe(201);
      return (await response.json()).reservationId as string;
    }
    async function fill() {
      return [await book("A1"), await book("A2")];
    }
    async function signup(email = valid.email, ip?: string) {
      const res = await join(
        request("POST", { ...valid, email }, ip),
        ctx(event._id),
      );
      const body = await res.json();
      expect([200, 201]).toContain(res.status);
      expect(joinedWaitlistSchema.safeParse(body).success).toBe(true);
      return { ...body, httpStatus: res.status };
    }
    async function status(id: string) {
      const res = await read(request(), ctx(id));
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body = await res.json();
      expect(waitlistStatusSchema.safeParse(body).success).toBe(true);
      expect(body).not.toHaveProperty("email");
      expect(body).not.toHaveProperty("customerName");
      expect(body).not.toHaveProperty("mail");
      return body;
    }
    async function expire(id: string) {
      await reservationsCollection().updateOne(
        { _id: new ObjectId(id) },
        { $set: { expiresAt: new Date(0) } },
      );
    }
    it("plan dwóch miejsc w API; soldOut dla 0/1/2 i wygasłej rezerwacji", async () => {
      const listed = (await (await list()).json()).find(
        (item: Event) => item._id === event._id,
      );
      expect(listed.seats).toEqual(["A1", "A2"]);
      const get = async () => (await details(request(), ctx(event._id))).json();
      expect((await get()).soldOut).toBe(false);
      const first = await book("A1");
      expect((await get()).soldOut).toBe(false);
      await book("A2");
      expect((await get()).soldOut).toBe(true);
      await expire(first);
      expect(await get()).toMatchObject({ soldOut: false, takenSeats: ["A2"] });
    });
    it("miejsce spoza planu → 400 bez zapisu", async () => {
      const res = await reserve(
        request("POST", { eventId: event._id, seatId: "B3", ...valid }),
      );
      expect(res.status).toBe(400);
      expect(
        await reservationsCollection().countDocuments({ eventId: event._id }),
      ).toBe(0);
    });
    it("niewyprzedane → 409 i brak wpisu", async () => {
      const res = await join(request("POST", valid), ctx(event._id));
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("NOT_SOLD_OUT");
      expect(
        await waitlistCollection().countDocuments({ eventId: event._id }),
      ).toBe(0);
    });
    it("nieistniejący spektakl lub wpis → 404", async () => {
      expect(
        (await join(request("POST", valid), ctx(`missing-${randomUUID()}`)))
          .status,
      ).toBe(404);
      const id = new ObjectId().toHexString();
      expect((await read(request(), ctx(id))).status).toBe(404);
      expect((await leave(request("DELETE"), ctx(id))).status).toBe(404);
    });
    it("pozycje 1–3, wypisanie drugiej i idempotentny DELETE", async () => {
      await fill();
      const entries = [];
      for (let i = 1; i <= 3; i++)
        entries.push(await signup(`person${i}@example.com`));
      expect(entries.map((e) => e.position)).toEqual([1, 2, 3]);
      const deleted = await leave(
        request("DELETE"),
        ctx(entries[1].waitlistId),
      );
      expect(await deleted.json()).toEqual({ status: "left", position: 0 });
      expect(
        await (
          await leave(request("DELETE"), ctx(entries[1].waitlistId))
        ).json(),
      ).toEqual({ status: "left", position: 0 });
      expect(await status(entries[2].waitlistId)).toEqual({
        status: "waiting",
        position: 2,
      });
    });
    it("20 równoległych zapisów i różna wielkość liter → jeden aktywny wpis", async () => {
      await fill();
      const entries = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          signup(i % 2 ? " ANNA@EXAMPLE.COM " : "anna@example.com"),
        ),
      );
      expect(new Set(entries.map((e) => e.waitlistId)).size).toBe(1);
      expect(entries.filter((e) => e.httpStatus === 201)).toHaveLength(1);
      expect(entries.every((e) => e.position === 1)).toBe(true);
      expect(
        await waitlistCollection().countDocuments({ eventId: event._id }),
      ).toBe(1);
      expect(
        (await waitlistCollection().findOne({ eventId: event._id }))?.email,
      ).toBe("anna@example.com");
    });
    it("GET przydziela ofertę, POST ponawia offered z pozycją 0, DELETE przekazuje miejsce i mail", async () => {
      const [held] = await fill();
      const first = await signup("delivered+first@resend.dev");
      const second = await signup("delivered+second@resend.dev");
      vi.stubEnv("RESEND_API_KEY", "re_mock");
      vi.stubEnv("RESEND_FROM", "Test <onboarding@resend.dev>");
      vi.stubEnv("APP_URL", "http://localhost:3000");
      await expire(held);
      expect(await status(first.waitlistId)).toMatchObject({
        status: "offered",
        position: 0,
        seatId: "A1",
      });
      expect(await signup("delivered+first@resend.dev")).toMatchObject({
        waitlistId: first.waitlistId,
        position: 0,
        httpStatus: 200,
      });
      expect(
        await (await leave(request("DELETE"), ctx(first.waitlistId))).json(),
      ).toEqual({ status: "left", position: 0 });
      expect(await status(second.waitlistId)).toMatchObject({
        status: "offered",
        seatId: "A1",
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(
        await reservationsCollection().countDocuments({
          eventId: event._id,
          seatId: "A1",
        }),
      ).toBe(1);
    });
    it.each(["left", "missed", "done"] as const)(
      "ponowny zapis po %s tworzy nowy wpis na końcu",
      async (terminal) => {
        await fill();
        const first = await signup();
        await signup("second@example.com");
        await waitlistCollection().updateOne(
          { _id: new ObjectId(first.waitlistId) },
          { $set: { status: terminal } },
        );
        const again = await signup();
        expect(again.waitlistId).not.toBe(first.waitlistId);
        expect(again.position).toBe(2);
      },
    );
    it("wypisanie opłaconego wpisu → 409", async () => {
      await fill();
      const entry = await signup();
      await waitlistCollection().updateOne(
        { _id: new ObjectId(entry.waitlistId) },
        { $set: { status: "done" } },
      );
      const res = await leave(request("DELETE"), ctx(entry.waitlistId));
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("ALREADY_PAID");
      expect((await status(entry.waitlistId)).status).toBe("done");
    });
    it("wypisanie równocześnie z ofertą nie pozostawia rezerwacji wypisanej osoby", async () => {
      const [held] = await fill();
      const first = await signup();
      const second = await signup("second@example.com");
      await expire(held);
      const results = await Promise.all([
        read(request(), ctx(first.waitlistId)),
        leave(request("DELETE"), ctx(first.waitlistId)),
      ]);
      expect(results.map((res) => res.status)).toEqual([200, 200]);
      expect((await status(first.waitlistId)).status).toBe("left");
      expect(await status(second.waitlistId)).toMatchObject({
        status: "offered",
        seatId: "A1",
      });
      expect(
        await reservationsCollection().countDocuments({
          eventId: event._id,
          email: valid.email,
        }),
      ).toBe(0);
    });
    it("limit IP → 429 z Retry-After; inne IP nadal działa", async () => {
      await fill();
      vi.stubEnv("WAITLIST_RATE_LIMIT", "1");
      const ip = randomUUID();
      await signup(valid.email, ip);
      const res = await join(request("POST", valid, ip), ctx(event._id));
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect((await signup("second@example.com", randomUUID())).position).toBe(
        2,
      );
    });
    it("seed uruchomiony ponownie zachowuje rezerwację i nie duplikuje danych", async () => {
      const id = await book("A1");
      const original = await reservationsCollection().findOne({
        _id: new ObjectId(id),
      });
      await seedDatabase(
        [event],
        [{ ...original!, _id: new ObjectId(), customerName: "Nie nadpisuj" }],
      );
      await seedDatabase(
        [event],
        [{ ...original!, _id: new ObjectId(), customerName: "Nie nadpisuj" }],
      );
      expect(
        await reservationsCollection().findOne({ _id: new ObjectId(id) }),
      ).toEqual(original);
      expect(
        await reservationsCollection().countDocuments({ eventId: event._id }),
      ).toBe(1);
      expect(await eventsCollection().countDocuments({ _id: event._id })).toBe(
        1,
      );
    });
  },
);
