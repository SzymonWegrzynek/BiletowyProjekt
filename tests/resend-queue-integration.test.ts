import { createHmac, randomUUID } from "node:crypto";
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
import { POST } from "@/app/api/webhooks/resend/route";
import { GET as getEvent } from "@/app/api/events/[id]/route";
import {
  ensureIndexes,
  eventsCollection,
  getClient,
  reservationsCollection,
  waitlistCollection,
} from "@/lib/db";
import { advanceWaitlist, markOfferPaid } from "@/lib/waitlist-queue";
import type { WaitlistEntry } from "@/lib/schemas";

const secret = `whsec_${Buffer.from("resend-queue-integration-test").toString("base64")}`;
function request(type: string, messageId: string) {
  const body = JSON.stringify({ type, data: { email_id: messageId } });
  const id = "msg_integration";
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${id}.${time}.${body}`)
    .digest("base64");
  return new Request("http://test/api/webhooks/resend", {
    method: "POST",
    body,
    headers: {
      "svix-id": id,
      "svix-timestamp": String(time),
      "svix-signature": `v1,${signature}`,
    },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("zamontowany POST odmawia bez sekretu i bez poprawnego podpisu", async () => {
  vi.stubEnv("RESEND_WEBHOOK_SECRET", "");
  expect((await POST(request("email.bounced", "unknown"))).status).toBe(503);
  vi.stubEnv("RESEND_WEBHOOK_SECRET", secret);
  const invalid = request("email.bounced", "unknown");
  invalid.headers.set("svix-signature", "v1,invalid");
  expect((await POST(invalid)).status).toBe(400);
});

// Prawdziwy route, transakcje backendu B i outbox C na izolowanej bazie.
// Mockujemy wyłącznie HTTP Resenda. Brakujący zapis A zastępują dane testowe.
describe.skipIf(!process.env.MONGODB_URI)("Resend C ↔ kolejka B", () => {
  let eventId: string;
  let first: WaitlistEntry;
  let second: WaitlistEntry;
  const fetch = vi.fn();
  const read = (entry: WaitlistEntry) =>
    waitlistCollection().findOne({ _id: entry._id });
  const messageId = async (entry: WaitlistEntry) =>
    (await read(entry))!.mail!.messageId!;
  const bounce = async () =>
    POST(request("email.bounced", await messageId(first)));
  const trigger = () =>
    getEvent(new Request(`http://test/api/events/${eventId}`), {
      params: Promise.resolve({ id: eventId }),
    });
  async function expireFirst() {
    const offer = (await read(first))!;
    const expired = new Date(Date.now() - 1000);
    await reservationsCollection().updateOne(
      { _id: new ObjectId(offer.reservationId) },
      { $set: { expiresAt: expired } },
    );
    await waitlistCollection().updateOne(
      { _id: first._id },
      { $set: { offerExpiresAt: expired } },
    );
  }
  async function makeRetryReady(entry: WaitlistEntry) {
    await waitlistCollection().updateOne(
      { _id: entry._id },
      {
        $set: {
          "mail.nextAttemptAt": new Date(0),
          "mail.leaseUntil": new Date(0),
        },
      },
    );
  }
  async function expectNextOffer() {
    expect((await read(first))?.status).toBe("missed");
    const next = (await read(second))!;
    expect(next).toMatchObject({
      status: "offered",
      seatId: "A1",
      mail: { status: "sent", attempts: 1 },
    });
    expect(next.mail?.messageId).toBeTruthy();
    const owners = await reservationsCollection()
      .find({ eventId, seatId: "A1" })
      .toArray();
    expect(owners).toHaveLength(1);
    expect(owners[0]._id.toHexString()).toBe(next.reservationId);
  }

  beforeAll(ensureIndexes);
  beforeEach(async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", secret);
    vi.stubEnv("RESEND_API_KEY", "mock");
    vi.stubEnv("RESEND_FROM", "Teatr <onboarding@resend.dev>");
    vi.stubEnv("APP_URL", "https://teatr.example");
    vi.stubEnv("RESEND_MODE", "test");
    vi.stubEnv("RESERVATION_TTL_MINUTES", "2");
    // Ten sam klucz zwraca to samo id, jak idempotentne API dostawcy.
    fetch
      .mockReset()
      .mockImplementation(async (_url, options) =>
        Response.json({ id: options.headers["Idempotency-Key"] }),
      );
    vi.stubGlobal("fetch", fetch);
    eventId = `resend-integration-${randomUUID()}`;
    await eventsCollection().insertOne({
      _id: eventId,
      title: "Test integracji kolejki i poczty",
      date: "2026-12-15",
      time: "19:00",
      stage: "Scena Kameralna",
      seats: ["A1", "A2"],
      price: 4500,
    });
    // A2 zajęte, A1 właśnie zwolnione. Dwie osoby czekają na jedno miejsce.
    await reservationsCollection().insertOne({
      _id: new ObjectId(),
      eventId,
      seatId: "A2",
      customerName: "Zajęte miejsce",
      email: "fixture@example.com",
      status: "purchased",
      code: `TEA-${randomUUID()}`,
      expiresAt: new Date(0),
      createdAt: new Date(),
      amount: 4500,
    });
    const entry = (index: number): WaitlistEntry => ({
      _id: new ObjectId(),
      eventId,
      customerName: `Osoba ${index}`,
      email: `delivered+integration${index}@resend.dev`,
      status: "waiting",
      joinedAt: new Date(Date.now() - 10_000 + index * 1000),
    });
    first = entry(1);
    second = entry(2);
    await waitlistCollection().insertMany([first, second]);
  });
  afterEach(async () => {
    await waitlistCollection().deleteMany({ eventId });
    await reservationsCollection().deleteMany({ eventId });
    await eventsCollection().deleteOne({ _id: eventId });
  });
  afterAll(async () => getClient().close());

  it("bounce przesuwa rzeczywistą kolejkę raz i wysyła mail następnej osobie", async () => {
    expect((await advanceWaitlist(eventId)).mails).toBe(1);
    const old = (await read(first))!;
    const responses = await Promise.all(Array.from({ length: 5 }, bounce));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    await expectNextOffer();
    expect((await read(first))?.mail?.status).toBe("bounced");
    expect(
      await reservationsCollection().findOne({
        _id: new ObjectId(old.reservationId),
      }),
    ).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    const body = JSON.parse(fetch.mock.calls[1][1].body);
    expect(body.to).toEqual([second.email]);
    expect(body.text).toContain(
      `/rezerwacja/${(await read(second))!.reservationId}`,
    );
    expect(body.text).toContain("Rząd A, miejsce 1");
  });

  it("delivered i nieznane zdarzenie nie przesuwają kolejki", async () => {
    await advanceWaitlist(eventId);
    expect(
      (await POST(request("email.delivered", await messageId(first)))).status,
    ).toBe(200);
    expect((await read(first))?.mail?.status).toBe("delivered");
    expect((await POST(request("email.bounced", "unknown"))).status).toBe(200);
    expect(
      (await POST(request("email.sent", await messageId(first)))).status,
    ).toBe(200);
    expect((await read(first))?.status).toBe("offered");
    expect((await read(second))?.status).toBe("waiting");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("bounce po zapłacie nie odbiera biletu ani nie oferuje miejsca dalej", async () => {
    await advanceWaitlist(eventId);
    const offer = (await read(first))!;
    await reservationsCollection().updateOne(
      { _id: new ObjectId(offer.reservationId), status: "held" },
      { $set: { status: "purchased", code: `TEA-${randomUUID()}` } },
    );
    await markOfferPaid(offer.reservationId!);
    expect((await bounce()).status).toBe(200);
    expect((await read(first))?.status).toBe("done");
    expect((await read(second))?.status).toBe("waiting");
    expect(
      await reservationsCollection().countDocuments({
        eventId,
        seatId: "A1",
        status: "purchased",
      }),
    ).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("wyścig bounce z zapisem biletu ma jednego właściciela miejsca", async () => {
    await advanceWaitlist(eventId);
    const offer = (await read(first))!;
    const [response, paid] = await Promise.all([
      bounce(),
      reservationsCollection().updateOne(
        { _id: new ObjectId(offer.reservationId), status: "held" },
        { $set: { status: "purchased", code: `TEA-${randomUUID()}` } },
      ),
    ]);
    expect(response.status).toBe(200);
    if (paid.modifiedCount) {
      await markOfferPaid(offer.reservationId!);
      expect((await read(first))?.status).toBe("done");
      expect((await read(second))?.status).toBe("waiting");
    } else {
      await expectNextOffer();
    }
    expect(
      await reservationsCollection().countDocuments({ eventId, seatId: "A1" }),
    ).toBe(1);
  });

  it.each(["brak webhooka", "spóźniony bounce", "stały błąd 403"])(
    "%s nie zatrzymuje wygaszenia i następnej oferty",
    async (scenario) => {
      if (scenario === "stały błąd 403")
        fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
      await advanceWaitlist(eventId);
      if (scenario === "stały błąd 403") {
        expect((await read(first))?.mail).toMatchObject({
          status: "failed",
          retryable: false,
        });
        await trigger();
        expect(fetch).toHaveBeenCalledTimes(1);
      }
      await expireFirst();
      if (scenario === "spóźniony bounce") {
        expect((await bounce()).status).toBe(200);
        expect((await read(second))?.status).toBe("waiting");
      }
      expect((await trigger()).status).toBe(200);
      await expectNextOffer();
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each([429, 503, "timeout"] as const)(
    "%s jest ponawiany przez wyzwalacz B z tym samym kluczem i treścią",
    async (failure) => {
      if (failure === "timeout")
        fetch.mockRejectedValueOnce(
          new DOMException("timeout", "TimeoutError"),
        );
      else
        fetch.mockResolvedValueOnce(
          Response.json(
            {},
            { status: failure, headers: { "Retry-After": "30" } },
          ),
        );
      await advanceWaitlist(eventId);
      const failed = (await read(first))!;
      expect(failed.status).toBe("offered");
      expect(failed.mail?.status).toBe("failed");
      await trigger();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect((await read(first))?.mail?.nextAttemptAt).toEqual(
        failed.mail?.nextAttemptAt,
      );
      await makeRetryReady(first);
      await trigger();
      expect((await read(first))?.mail?.status).toBe("sent");
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1][1].body).toBe(fetch.mock.calls[0][1].body);
      expect(fetch.mock.calls[1][1].headers["Idempotency-Key"]).toBe(
        fetch.mock.calls[0][1].headers["Idempotency-Key"],
      );
    },
  );

  it("awaria maila następnej osoby nie cofa bounce; wyzwalacz dokańcza wysyłkę", async () => {
    await advanceWaitlist(eventId);
    fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    expect((await bounce()).status).toBe(200);
    expect((await read(first))?.status).toBe("missed");
    expect((await read(second))?.mail?.status).toBe("failed");
    await makeRetryReady(second);
    await trigger();
    expect((await read(second))?.mail?.status).toBe("sent");
    expect(
      await reservationsCollection().countDocuments({ eventId, seatId: "A1" }),
    ).toBe(1);
  });
});
