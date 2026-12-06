import { SEED_EVENTS, WAITLIST_TEST_EVENT } from "./seed-events.ts";
export const STUB_EVENTS = SEED_EVENTS.map((event) => ({ ...event }));
export const STUB_TAKEN_SEATS = ["A1", "A2", "C5", "F7"];

// Etap II — przykładowe odpowiedzi nowych endpointów (kształt z kontraktu).
export const STUB_RESERVATION_RESPONSE = {
  reservationId: "6740c0ffee0000000000abcd",
  expiresAt: "2026-11-14T18:15:00.000Z",
  amount: 6000,
};

// POST /api/reservations/:id/checkout → 200 { url }
export const STUB_CHECKOUT_RESPONSE = {
  url: "https://checkout.stripe.com/c/pay/cs_test_zaslepka",
};

// GET /api/reservations/:id dla każdego statusu.
export const STUB_RESERVATION_STATUS = {
  held: {
    status: "held",
    amount: 6000,
    expiresAt: "2026-11-14T18:15:00.000Z",
  },
  paid: {
    status: "paid",
    amount: 6000,
    expiresAt: "2026-11-14T18:15:00.000Z",
    code: "TEA-7F3K9Q",
  },
  expired: {
    status: "expired",
    amount: 6000,
    expiresAt: "2026-11-14T18:00:00.000Z",
  },
} as const;

// Etap III — saldo nowego klienta (frontend A/B na zaślepce).
export const STUB_LOYALTY_POINTS = 1000;

// Etap IV: wyłącznie przykłady kontraktu; endpointy produkcyjne ich nie używają.
export const STUB_WAITLIST_ID = "6740c0ffee00000000000001";
// To samo wydarzenie co w seedzie (lib/seed-events.ts) — zaślepka nie rozjedzie się z bazą.
export const STUB_WAITLIST_EVENT = {
  ...WAITLIST_TEST_EVENT,
  seats: ["A1", "A2"],
};
export const STUB_WAITLIST_STATUS = {
  waiting: { status: "waiting", position: 2 },
  offered: {
    status: "offered",
    position: 0,
    reservationId: "6740c0ffee00000000000002",
    offerExpiresAt: "2026-12-15T17:15:00.000Z",
    seatId: "A1",
  },
  done: {
    status: "done",
    position: 0,
    reservationId: "6740c0ffee00000000000002",
  },
  missed: { status: "missed", position: 0 },
  left: { status: "left", position: 0 },
} as const;

// Etap V — przykładowe odpowiedzi API partnera, zdarzeń i MCP (kontrakt PDF).
// Karty A, B i C mogą na nich startować; produkcja ich nie używa.
export const STUB_PARTNER_RESERVATION = {
  reservationId: "6740c0ffee00000000000005",
  expiresAt: "2026-12-15T17:15:00.000Z",
};

export const STUB_PARTNER_CONFIRM = { code: "TEA-7F3K9Q" };

export const STUB_PARTNER_RESERVATION_STATUS = {
  held: { status: "held", expiresAt: "2026-12-15T17:15:00.000Z" },
  paid: {
    status: "paid",
    expiresAt: "2026-12-15T17:15:00.000Z",
    code: "TEA-7F3K9Q",
  },
  expired: { status: "expired", expiresAt: "2026-12-15T17:00:00.000Z" },
} as const;

export const STUB_PARTNER_WEBHOOK = {
  webhookId: "6740c0ffee00000000000006",
  secret: "whsec_zaslepka",
};

// Ciało POST do partnera (karta B). id = "<type>:<reservationId>".
export const STUB_PARTNER_EVENTS = {
  purchased: {
    id: "ticket.purchased:6740c0ffee00000000000005",
    type: "ticket.purchased",
    createdAt: "2026-12-15T17:05:00.000Z",
    data: {
      reservationId: "6740c0ffee00000000000005",
      eventId: "dziady",
      seatId: "F7",
      code: "TEA-7F3K9Q",
    },
  },
  expired: {
    id: "reservation.expired:6740c0ffee00000000000005",
    type: "reservation.expired",
    createdAt: "2026-12-15T17:15:00.000Z",
    data: {
      reservationId: "6740c0ffee00000000000005",
      eventId: "dziady",
      seatId: "F7",
    },
  },
} as const;

// Błąd API partnera i MCP — inny format niż publiczne { error, code }.
export const STUB_PARTNER_ERROR = {
  error: { code: "UNAUTHORIZED", message: "Brak albo niepoprawny klucz API" },
};
