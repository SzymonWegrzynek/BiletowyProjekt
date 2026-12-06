import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { eventsCollection } from "@/lib/db";
import { errorMessage, type ErrorCode } from "@/lib/errors";
import { formatPrice } from "@/lib/format";
import {
  createReservation,
  findPartnerReservation,
} from "@/lib/reservation-service";
import { createReservationSchema, type Event } from "@/lib/schemas";
import { getAppUrl, PaymentConfigError } from "@/lib/stripe";
import { eventAvailability, planSeats } from "@/lib/waitlist-api";
import { advanceWaitlistQuietly } from "@/lib/waitlist-queue";

// Etap V, karta C — narzędzia MCP dla asystenta AI. Te same operacje co API
// partnera, na tej samej logice (lib/reservation-service.ts). Asystent NIE
// może płacić ani potwierdzać sprzedaży: reserve_seat zwraca paymentUrl,
// który asystent przekazuje użytkownikowi, a bilet powstaje dopiero po
// płatności Stripe (webhook). Rezerwacji z MCP nie da się potwierdzić przez
// POST /api/partner/v1/reservations/:id/confirm (409 NOT_CONFIRMABLE).

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

// Wynik jako JSON w tekście (każdy klient go pokaże) i jako structuredContent.
function ok(data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

// Błąd narzędzia — wynik z isError, nie wyjątek protokołu. Asystent widzi
// kod i komunikat i może poprawić wywołanie albo powiedzieć użytkownikowi,
// co się stało. Format jak w API partnera: { error: { code, message } }.
export function toolError(code: ErrorCode, message?: string): ToolResult {
  const error = { code, message: message ?? errorMessage(code) };
  return {
    content: [{ type: "text", text: JSON.stringify({ error }) }],
    structuredContent: { error },
    isError: true,
  };
}

const WEEKDAYS = [
  "niedziela",
  "poniedziałek",
  "wtorek",
  "środa",
  "czwartek",
  "piątek",
  "sobota",
];

// Dzień tygodnia z daty "YYYY-MM-DD" (bez strefy czasowej — data spektaklu).
function weekday(date: string): string | undefined {
  const day = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(day.getTime()) ? undefined : WEEKDAYS[day.getUTCDay()];
}

function eventSummary(
  event: Event | (Omit<Event, "price"> & { price?: number }),
) {
  return {
    eventId: event._id,
    title: event.title,
    date: event.date,
    weekday: weekday(event.date),
    time: event.time,
    stage: event.stage,
    ...(typeof event.price === "number"
      ? { price: event.price, priceText: formatPrice(event.price) }
      : {}),
  };
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Data w formacie RRRR-MM-DD, np. 2026-12-18");

export const searchEventsInput = z.object({
  query: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe(
      "Fragment tytułu albo nazwy sceny, np. „Dziady”. Puste = wszystko.",
    ),
  dateFrom: isoDate
    .optional()
    .describe("Najwcześniejsza data spektaklu (RRRR-MM-DD), włącznie."),
  dateTo: isoDate
    .optional()
    .describe(
      "Najpóźniejsza data spektaklu (RRRR-MM-DD), włącznie. Na jeden dzień (np. „piątek”) podaj tę samą datę w dateFrom i dateTo.",
    ),
});

export const getSeatsInput = z.object({
  eventId: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("eventId z wyniku search_events"),
});

export const reserveSeatInput = createReservationSchema;

export const getReservationInput = z.object({
  reservationId: z
    .string()
    .trim()
    .describe("reservationId z wyniku reserve_seat"),
});

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function searchEvents(
  input: z.infer<typeof searchEventsInput>,
  now = new Date(),
): Promise<ToolResult> {
  const filter: Record<string, unknown> = {};
  if (input.query) {
    const pattern = { $regex: escapeRegex(input.query), $options: "i" };
    filter.$or = [{ title: pattern }, { stage: pattern }];
  }
  if (input.dateFrom || input.dateTo) {
    filter.date = {
      ...(input.dateFrom ? { $gte: input.dateFrom } : {}),
      ...(input.dateTo ? { $lte: input.dateTo } : {}),
    };
  }
  const events = await eventsCollection()
    .find(filter, {
      projection: {
        _id: 1,
        title: 1,
        date: 1,
        time: 1,
        stage: 1,
        price: 1,
        seats: 1,
      },
    })
    .sort({ date: 1, time: 1 })
    .limit(20)
    .toArray();

  const results = await Promise.all(
    events.map(async (event) => {
      const { takenSeats, soldOut } = await eventAvailability(event, now);
      return {
        ...eventSummary(event),
        freeSeatsCount: planSeats(event).length - takenSeats.length,
        soldOut,
      };
    }),
  );
  return ok({ events: results });
}

export async function getSeats(
  input: z.infer<typeof getSeatsInput>,
  now = new Date(),
): Promise<ToolResult> {
  const event = await eventsCollection().findOne(
    { _id: input.eventId },
    {
      projection: {
        _id: 1,
        title: 1,
        date: 1,
        time: 1,
        stage: 1,
        price: 1,
        seats: 1,
      },
    },
  );
  if (!event) return toolError("NOT_FOUND", "Nie ma takiego spektaklu");

  // Jak GET /api/events/:id: zwolnione miejsca najpierw dostaje kolejka.
  await advanceWaitlistQuietly(event._id);
  const { takenSeats, soldOut } = await eventAvailability(event, now);
  const taken = new Set(takenSeats);
  return ok({
    event: eventSummary(event),
    freeSeats: planSeats(event).filter((seat) => !taken.has(seat)),
    soldOut,
    seatFormat: "rząd A–H + numer 1–10, np. F7",
  });
}

export async function reserveSeat(
  partnerId: string,
  input: z.infer<typeof reserveSeatInput>,
  now = new Date(),
): Promise<ToolResult> {
  // Link do płatności musi dać się zbudować, zanim zajmiemy miejsce —
  // inaczej asystent dostałby rezerwację, za którą nie da się zapłacić.
  let appUrl: string;
  try {
    appUrl = getAppUrl();
  } catch (error) {
    if (error instanceof PaymentConfigError) {
      console.error("MCP reserve_seat bez APP_URL", error);
      return toolError("PAYMENT_UNAVAILABLE");
    }
    throw error;
  }

  const result = await createReservation(input, now, {
    partnerId,
    channel: "mcp",
  });
  if (!result.ok) return toolError(result.code, result.message);

  const { reservation } = result;
  // Nasza strona rezerwacji, nie sesja Stripe'a: sesja wygasa po 30 min
  // i nie zna stanu rezerwacji, a strona pokazuje licznik, „Zapłać”
  // (z punktami albo bez) i jasny komunikat, gdy rezerwacja wygasła.
  const paymentUrl = `${appUrl}/rezerwacja/${reservation.reservationId}`;
  return ok({
    reservationId: reservation.reservationId,
    expiresAt: reservation.expiresAt.toISOString(),
    paymentUrl,
    eventId: input.eventId,
    seatId: input.seatId,
    ...(reservation.amount !== undefined
      ? {
          amount: reservation.amount,
          amountText: formatPrice(reservation.amount),
        }
      : {}),
    note: "Miejsce jest trzymane do expiresAt. Przekaż użytkownikowi paymentUrl — zapłacić musi sam; bilet powstaje dopiero po płatności.",
  });
}

export async function getReservation(
  partnerId: string,
  input: z.infer<typeof getReservationInput>,
  now = new Date(),
): Promise<ToolResult> {
  const view = await findPartnerReservation(
    partnerId,
    input.reservationId,
    now,
  );
  if (!view) return toolError("NOT_FOUND", "Nie ma takiej rezerwacji");
  return ok(view);
}

// partnerOf(ctx) daje partnera z klucza zweryfikowanego w app/api/mcp/route.ts.
export function registerTheatreTools(
  server: McpServer,
  partnerOf: (ctx: unknown) => string | undefined,
): void {
  // Każde narzędzie łapie wyjątki: asystent dostaje błąd narzędzia
  // (isError), a szczegóły awarii zostają w logach — nie surowe 500.
  const guarded =
    <A>(
      name: string,
      run: (partnerId: string, args: A) => Promise<ToolResult>,
    ) =>
    async (args: A, ctx: unknown): Promise<ToolResult> => {
      const partnerId = partnerOf(ctx);
      if (!partnerId) return toolError("UNAUTHORIZED");
      try {
        return await run(partnerId, args);
      } catch (error) {
        console.error(`MCP ${name}: błąd`, error);
        return toolError(
          "RESERVATION_UNAVAILABLE",
          "Chwilowy błąd serwera. Spróbuj ponownie za chwilę.",
        );
      }
    };

  server.registerTool(
    "search_events",
    {
      title: "Szukaj spektakli",
      description:
        "Wyszukuje spektakle w repertuarze teatru po tytule, scenie i zakresie dat. Zwraca eventId, datę z dniem tygodnia, godzinę, scenę, cenę i liczbę wolnych miejsc.",
      inputSchema: searchEventsInput,
      annotations: { readOnlyHint: true },
    },
    guarded("search_events", (_partnerId, args) => searchEvents(args)),
  );

  server.registerTool(
    "get_seats",
    {
      title: "Wolne miejsca",
      description:
        "Zwraca listę wolnych miejsc (np. F7: rząd F, fotel 7) na wybranym spektaklu. Rzędy A–H, A najbliżej sceny.",
      inputSchema: getSeatsInput,
      annotations: { readOnlyHint: true },
    },
    guarded("get_seats", (_partnerId, args) => getSeats(args)),
  );

  server.registerTool(
    "reserve_seat",
    {
      title: "Zarezerwuj miejsce",
      description:
        "Rezerwuje jedno miejsce dla użytkownika na kilkanaście minut. Zwraca reservationId, expiresAt i paymentUrl. Nie pobiera płatności — przekaż paymentUrl użytkownikowi, zapłaci sam. Ponowne wywołanie z tymi samymi danymi zwraca tę samą rezerwację.",
      inputSchema: reserveSeatInput,
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    guarded("reserve_seat", (partnerId, args) => reserveSeat(partnerId, args)),
  );

  server.registerTool(
    "get_reservation",
    {
      title: "Stan rezerwacji",
      description:
        "Sprawdza stan rezerwacji: held (czeka na płatność), paid (opłacona, z kodem biletu) albo expired (wygasła).",
      inputSchema: getReservationInput,
      annotations: { readOnlyHint: true },
    },
    guarded("get_reservation", (partnerId, args) =>
      getReservation(partnerId, args),
    ),
  );
}
