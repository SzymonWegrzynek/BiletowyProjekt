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
import { POST as purchase } from "@/app/api/reservations/[id]/purchase/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  partnerEventsCollection,
  partnersCollection,
  reservationsCollection,
} from "@/lib/db";
import { generateApiKey, hashApiKey } from "@/lib/partners";
import type { Event } from "@/lib/schemas";

// Etap V, karta C — serwer MCP. Wołamy route handler prawdziwymi żądaniami
// JSON-RPC (Streamable HTTP), tak jak MCP Inspector albo connector w Claude.

let rpcId = 0;

function mcpRequest(key: string | null, body: unknown) {
  return new Request("http://test/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

// Odpowiedź bywa JSON-em albo strumieniem SSE z jednym zdarzeniem.
async function readRpc(res: Response) {
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(data.at(-1) ?? "null");
  }
  return JSON.parse(text);
}

async function rpc(key: string, method: string, params: unknown = {}) {
  const res = await mcp(
    mcpRequest(key, { jsonrpc: "2.0", id: ++rpcId, method, params }),
  );
  expect(res.status).toBe(200);
  return readRpc(res);
}

type ToolCall = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text: string }[];
};

async function callTool(
  key: string,
  name: string,
  args: unknown,
): Promise<ToolCall> {
  const message = await rpc(key, "tools/call", { name, arguments: args });
  expect(message.error).toBeUndefined();
  return message.result as ToolCall;
}

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://teatr.example");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.skipIf(!process.env.MONGODB_URI)("MCP /api/mcp", () => {
  const run = randomUUID().slice(0, 8);
  const EVENT: Event = {
    _id: `test-mcp-${run}`,
    title: `Spektakl MCP ${run}`,
    date: "2026-12-18", // piątek
    time: "19:00",
    stage: "Duża Scena",
    price: 6000,
    seats: ["A1", "A2", "A3"],
  };
  const partnerA = { _id: `test-mcp-a-${run}`, key: generateApiKey() };
  const partnerB = { _id: `test-mcp-b-${run}`, key: generateApiKey() };

  function seat(seatId: string, email = "ola@example.com") {
    return { eventId: EVENT._id, seatId, customerName: "Ola", email };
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
    await partnersCollection().deleteMany({
      _id: { $in: [partnerA._id, partnerB._id] },
    });
    await partnerEventsCollection().deleteMany({
      partnerId: { $in: [partnerA._id, partnerB._id] },
    });
    await getClient().close();
  });

  describe("klucz", () => {
    it.each([
      ["brak nagłówka", null],
      ["nieznany klucz", "pk_test_nieznany"],
    ])("%s → 401 w formacie { error: { code, message } }", async (_n, key) => {
      const res = await mcp(
        mcpRequest(key, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
      const body = await res.json();
      expect(body.error.code).toBe("UNAUTHORIZED");
      expect(typeof body.error.message).toBe("string");
    });

    it("wyłączony partner → 401", async () => {
      const key = generateApiKey();
      const _id = `test-mcp-off-${run}`;
      await partnersCollection().insertOne({
        _id,
        name: _id,
        keyHash: hashApiKey(key),
        createdAt: new Date(),
        disabledAt: new Date(),
      });
      const res = await mcp(
        mcpRequest(key, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      );
      expect(res.status).toBe(401);
      await partnersCollection().deleteOne({ _id });
    });
  });

  it("initialize i tools/list → cztery narzędzia z kontraktu", async () => {
    const init = await rpc(partnerA.key, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1" },
    });
    expect(init.result.serverInfo.name).toBe("kasa-teatru");

    const list = await rpc(partnerA.key, "tools/list");
    const names = list.result.tools.map((tool: { name: string }) => tool.name);
    expect(names.sort()).toEqual(
      ["get_reservation", "get_seats", "reserve_seat", "search_events"].sort(),
    );
  });

  it("search_events: tytuł i data (piątek) z dniem tygodnia i wolnymi miejscami", async () => {
    const found = await callTool(partnerA.key, "search_events", {
      query: `mcp ${run}`,
      dateFrom: "2026-12-18",
      dateTo: "2026-12-18",
    });
    expect(found.isError).toBeFalsy();
    const events = found.structuredContent?.events as Record<string, unknown>[];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventId: EVENT._id,
      weekday: "piątek",
      price: 6000,
      freeSeatsCount: 3,
      soldOut: false,
    });

    const otherDay = await callTool(partnerA.key, "search_events", {
      query: `mcp ${run}`,
      dateFrom: "2026-12-19",
    });
    expect(otherDay.structuredContent?.events).toEqual([]);
  });

  it("search_events: tekst nie jest wyrażeniem regularnym", async () => {
    const found = await callTool(partnerA.key, "search_events", {
      query: ".*",
    });
    expect(found.isError).toBeFalsy();
    expect(found.structuredContent?.events).toEqual([]);
  });

  it("reserve_seat → reservationId, expiresAt, paymentUrl; rezerwacja partnera z kanałem mcp", async () => {
    const result = await callTool(partnerA.key, "reserve_seat", seat("A1"));
    expect(result.isError).toBeFalsy();
    const body = result.structuredContent!;
    const reservationId = body.reservationId as string;
    expect(reservationId).toMatch(/^[0-9a-f]{24}$/);
    expect(new Date(body.expiresAt as string).getTime()).toBeGreaterThan(
      Date.now(),
    );
    expect(body.paymentUrl).toBe(
      `https://teatr.example/rezerwacja/${reservationId}`,
    );

    const saved = await reservationsCollection().findOne({
      _id: new ObjectId(reservationId),
    });
    expect(saved).toMatchObject({
      partnerId: partnerA._id,
      channel: "mcp",
      status: "held",
      amount: 6000,
    });
    // reservation.expired zaplanowane razem z rezerwacją (outbox, karta B).
    const scheduled = await partnerEventsCollection().findOne({
      _id: `reservation.expired:${reservationId}`,
    });
    expect(scheduled).toMatchObject({
      partnerId: partnerA._id,
      status: "scheduled",
      data: { reservationId, eventId: EVENT._id, seatId: "A1" },
    });

    const seats = await callTool(partnerA.key, "get_seats", {
      eventId: EVENT._id,
    });
    expect(seats.structuredContent?.freeSeats).toEqual(["A2", "A3"]);
  });

  it("reserve_seat drugi raz z tymi samymi danymi → ta sama rezerwacja; inny partner → SEAT_TAKEN", async () => {
    const first = await callTool(partnerA.key, "reserve_seat", seat("A2"));
    const again = await callTool(partnerA.key, "reserve_seat", seat("A2"));
    expect(again.structuredContent?.reservationId).toBe(
      first.structuredContent?.reservationId,
    );

    // Te same dane klienta z innym kluczem nie oddają cudzej rezerwacji.
    const other = await callTool(partnerB.key, "reserve_seat", seat("A2"));
    expect(other.isError).toBe(true);
    expect(other.structuredContent?.error).toMatchObject({
      code: "SEAT_TAKEN",
    });
    expect(JSON.stringify(other)).not.toContain(
      first.structuredContent?.reservationId as string,
    );
  });

  it("10 równoległych reserve_seat na jedno miejsce od różnych klientów → dokładnie 1 sukces", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        callTool(partnerA.key, "reserve_seat", seat("A3", `k${i}@example.com`)),
      ),
    );
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(
      await reservationsCollection().countDocuments({
        eventId: EVENT._id,
        seatId: "A3",
      }),
    ).toBe(1);
  });

  it("reserve_seat: złe dane, brak spektaklu, miejsce spoza planu → błąd narzędzia, nie 500", async () => {
    const invalid = await rpc(partnerA.key, "tools/call", {
      name: "reserve_seat",
      arguments: { ...seat("A1"), email: "niemail" },
    });
    // SDK odrzuca złe argumenty jako wynik z isError (albo błąd JSON-RPC).
    expect(invalid.result?.isError ?? Boolean(invalid.error)).toBe(true);

    const missing = await callTool(partnerA.key, "reserve_seat", {
      ...seat("A1"),
      eventId: `brak-${run}`,
    });
    expect(missing.structuredContent?.error).toMatchObject({
      code: "NOT_FOUND",
    });

    const outside = await callTool(partnerA.key, "reserve_seat", seat("H10"));
    expect(outside.structuredContent?.error).toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("reserve_seat bez APP_URL → PAYMENT_UNAVAILABLE i miejsce zostaje wolne", async () => {
    await reservationsCollection().deleteMany({
      eventId: EVENT._id,
      seatId: "A3",
    });
    vi.stubEnv("APP_URL", "");
    const result = await callTool(partnerA.key, "reserve_seat", seat("A3"));
    expect(result.structuredContent?.error).toMatchObject({
      code: "PAYMENT_UNAVAILABLE",
    });
    expect(
      await reservationsCollection().countDocuments({
        eventId: EVENT._id,
        seatId: "A3",
      }),
    ).toBe(0);
  });

  it("get_reservation: własna → held; cudza i złe id → NOT_FOUND", async () => {
    const reserved = await callTool(partnerA.key, "reserve_seat", seat("A3"));
    const reservationId = reserved.structuredContent?.reservationId as string;

    const own = await callTool(partnerA.key, "get_reservation", {
      reservationId,
    });
    expect(own.structuredContent).toMatchObject({ status: "held" });
    expect(own.structuredContent).not.toHaveProperty("code");

    for (const [key, id] of [
      [partnerB.key, reservationId],
      [partnerA.key, "nie-id"],
      [partnerA.key, new ObjectId().toHexString()],
    ]) {
      const result = await callTool(key, "get_reservation", {
        reservationId: id,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.error).toMatchObject({
        code: "NOT_FOUND",
      });
    }
  });

  it("get_reservation po płatności → paid z kodem; po czasie → expired", async () => {
    const reserved = await callTool(partnerA.key, "reserve_seat", {
      ...seat("A1", "inny@example.com"),
    });
    // A1 jest zajęte — bierzemy rezerwację z pierwszego testu.
    expect(reserved.isError).toBe(true);
    const existing = await reservationsCollection().findOne({
      eventId: EVENT._id,
      seatId: "A1",
    });
    const reservationId = existing!._id.toHexString();

    await reservationsCollection().updateOne(
      { _id: existing!._id },
      { $set: { status: "purchased", code: `TEA-${run}` } },
    );
    const paid = await callTool(partnerA.key, "get_reservation", {
      reservationId,
    });
    expect(paid.structuredContent).toMatchObject({
      status: "paid",
      code: `TEA-${run}`,
    });

    const a2 = await reservationsCollection().findOne({
      eventId: EVENT._id,
      seatId: "A2",
    });
    await reservationsCollection().updateOne(
      { _id: a2!._id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    const expired = await callTool(partnerA.key, "get_reservation", {
      reservationId: a2!._id.toHexString(),
    });
    expect(expired.structuredContent).toMatchObject({ status: "expired" });
  });

  it("asystent nie kupi biletu bez płatności: stary /purchase nie działa dla rezerwacji MCP", async () => {
    await reservationsCollection().deleteMany({
      eventId: EVENT._id,
      seatId: "A3",
    });
    const reserved = await callTool(partnerA.key, "reserve_seat", seat("A3"));
    const reservationId = reserved.structuredContent?.reservationId as string;

    const res = await purchase(
      new Request(`http://test/api/reservations/${reservationId}/purchase`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: reservationId }) },
    );
    expect(res.status).toBe(404);
    const saved = await reservationsCollection().findOne({
      _id: new ObjectId(reservationId),
    });
    expect(saved?.status).toBe("held");
    expect(saved?.code).toBeUndefined();
  });

  it("limit na klucz → 429 z Retry-After; inny klucz działa dalej", async () => {
    const limited = { _id: `test-mcp-limit-${run}`, key: generateApiKey() };
    await partnersCollection().insertOne({
      _id: limited._id,
      name: limited._id,
      keyHash: hashApiKey(limited.key),
      createdAt: new Date(),
    });
    vi.stubEnv("PARTNER_RATE_LIMIT", "2");
    // Początek okna minutowego — trzy żądania nie przeskoczą do następnego.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Math.ceil(Date.now() / 60_000) * 60_000 + 1_000);

    const statuses = [];
    for (let i = 0; i < 3; i++) {
      const res = await mcp(
        mcpRequest(limited.key, {
          jsonrpc: "2.0",
          id: ++rpcId,
          method: "tools/list",
        }),
      );
      statuses.push(res.status);
      if (res.status === 429) {
        expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect((await res.json()).error.code).toBe("RATE_LIMITED");
      }
    }
    vi.useRealTimers();
    expect(statuses).toEqual([200, 200, 429]);

    vi.stubEnv("PARTNER_RATE_LIMIT", "100000");
    await rpc(partnerB.key, "tools/list");
    await partnersCollection().deleteOne({ _id: limited._id });
  });
});
