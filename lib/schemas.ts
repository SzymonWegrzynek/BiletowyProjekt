import type { ObjectId } from "mongodb";
import { z } from "zod";
import type { EmailOperation } from "./email-state.ts";

// Domyślne komunikaty Zoda po polsku (kontrakt: błędy po polsku).
z.config(z.locales.pl());

export const eventSchema = z.object({
  _id: z.string(),
  title: z.string(),
  date: z.string(),
  time: z.string(),
  stage: z.string(),
  // Kwota w groszach.
  price: z.number().int().nonnegative(),
  // Etap IV: opcjonalny plan; starsze wydarzenia nadal mają 80 miejsc.
  seats: z
    .array(z.string().regex(/^[A-H]([1-9]|10)$/))
    .min(1)
    .max(80)
    .refine((seats) => new Set(seats).size === seats.length)
    .optional(),
});
export type Event = z.infer<typeof eventSchema>;

// Repertuar musi wyświetlać także rekordy sprzed migracji cen Etapu II.
// Nowe dane (w tym seed) nadal wymagają poprawnego price w eventSchema.
export const catalogEventSchema = eventSchema.extend({
  price: eventSchema.shape.price.optional(),
});
export type CatalogEvent = z.infer<typeof catalogEventSchema>;

// Rząd A–H + fotel 1–10, np. "F7".
export const seatIdSchema = z
  .string({ error: "Wybierz miejsce" })
  .regex(
    /^[A-H]([1-9]|10)$/,
    "Miejsce musi mieć format rząd A–H i numer 1–10, np. F7",
  );

// Limity długości: nic ponad rozsądny rozmiar nie trafia do bazy.
const CUSTOMER_NAME_MAX = 100;
const EMAIL_MAX = 254;
const EVENT_ID_MAX = 100;

// Własne komunikaty także dla brakującego pola i złego typu —
// domyślne „oczekiwano string, otrzymano undefined” nic klientowi nie mówi.
export const createReservationSchema = z.object(
  {
    eventId: z
      .string({ error: "Wybierz spektakl" })
      .trim()
      .min(1, "Wybierz spektakl")
      .max(EVENT_ID_MAX, "Nie ma takiego spektaklu"),
    seatId: seatIdSchema,
    customerName: z
      .string({ error: "Podaj imię" })
      .trim()
      .min(1, "Podaj imię")
      .max(
        CUSTOMER_NAME_MAX,
        `Imię może mieć najwyżej ${CUSTOMER_NAME_MAX} znaków`,
      ),
    // trim przed sprawdzeniem formatu, żeby spacje z kopiuj-wklej nie dawały 400.
    email: z
      .string({ error: "Podaj adres e-mail" })
      .trim()
      .min(1, "Podaj adres e-mail")
      .max(EMAIL_MAX, "Niepoprawny adres e-mail")
      .pipe(z.email("Niepoprawny adres e-mail")),
  },
  { error: "Wyślij dane rezerwacji: spektakl, miejsce, imię i e-mail" },
);
export type CreateReservationInput = z.infer<typeof createReservationSchema>;

// reservationId z URL: 24 znaki hex (ObjectId). Wszystko inne → 404, nigdy 500.
export const reservationIdSchema = z
  .string()
  .regex(/^[0-9a-f]{24}$/i, "Nie ma takiej rezerwacji");

export type Reservation = CreateReservationInput & {
  _id: ObjectId;
  status: "held" | "purchased";
  // Stan wysyłki maila z biletem (Resend) — karta C, Olek.
  confirmationEmail?: EmailOperation;
  expiresAt: Date;
  // Cena spektaklu skopiowana w chwili rezerwacji (grosze). Później się nie
  // zmienia, nawet gdy zmieni się cena spektaklu — tyle płaci klient.
  // Starsze rezerwacje Etapu I mogą jej nie mieć.
  amount?: number;
  // Ostatnia sesja Stripe Checkout utworzona dla tej rezerwacji.
  checkoutSessionId?: string;
  // Ustawia webhook po potwierdzeniu płatności, razem z `code`.
  paidAt?: Date;
  // Sesja Checkout, która opłaciła rezerwację (ustawia webhook). Odróżnia
  // ponowiony webhook tej samej sesji od drugiej płatności (→ zwrot).
  // checkoutSessionId nie wystarcza — nadpisuje go każde nowe „Zapłać”.
  paidSessionId?: string;
  // Rozliczenie punktów po opłaceniu (ustawia webhook razem z `code`).
  // cardAmount = kwota faktycznie zapłacona kartą w opłaconej sesji (grosze),
  // pointsEarned = nagroda od tej kwoty. pointsEarnedStatus: "pending" dopóki
  // Voucherify nie potwierdzi dopisania punktów, potem "done".
  cardAmount?: number;
  pointsEarned?: number;
  pointsEarnedStatus?: "pending" | "done";
  // Punkty wydane na tę rezerwację wróciły do klienta, bo wygasła bez
  // zapłaty. Od tej chwili webhook nie zamieni jej w bilet, tylko zwróci
  // pieniądze — klient nie dostanie i biletu ze zniżką, i punktów z powrotem.
  pointsReleasedAt?: Date;
  // Punkty wydane na opłaconą sesję (ustawia webhook razem z `code`;
  // 0 przy zakupie bez punktów). cardAmount + pointsUsed = amount.
  pointsUsed?: number;
  // Próba płatności z punktami powiązana z checkoutSessionId (brak, gdy
  // ostatnie „Zapłać” było bez punktów).
  checkoutAttemptId?: string;
  // Etap IV: rezerwacja powstała z oferty listy oczekujących (karta B).
  // Webhook Stripe po zapisie biletu oznacza ten wpis jako "done".
  waitlistId?: string;
  // Etap V: rezerwacja założona kluczem partnera (API albo MCP). Brak = sprzedaż
  // publiczna. Partner widzi i potwierdza tylko rezerwacje ze swoim partnerId.
  partnerId?: string;
  // Etap V: kanał sprzedaży. Brak = "web" (rezerwacje sprzed Etapu V).
  channel?: ReservationChannel;
  // Etap V: kto zamienił rezerwację w bilet — "partner" (POST /confirm, bez
  // płatności, rozliczenie miesięczne) albo "stripe" (webhook). Brak = stripe
  // albo stary /purchase.
  paidVia?: "partner" | "stripe";
  // Etap V: partner dostał już reservation.expired dla tej rezerwacji. Od tej
  // chwili nie może z niej powstać bilet — spóźniona płatność Stripe'a wraca
  // (jak pointsReleasedAt), żeby partner nie dostał „wygasła”, a potem „sprzedana”.
  partnerExpiredAt?: Date;
  code?: string;
  createdAt: Date;
};

export type ReservationChannel = "web" | "partner" | "mcp";

// Body POST /api/reservations/:id/checkout. Brak body albo brak `points`
// = zakup bez punktów (zachowanie Etapu II). Kwoty nie przyjmujemy nigdy.
export const checkoutBodySchema = z.object(
  {
    points: z
      .number({ error: "Liczba punktów musi być liczbą całkowitą" })
      .int("Liczba punktów musi być liczbą całkowitą")
      .nonnegative("Liczba punktów nie może być ujemna")
      .max(Number.MAX_SAFE_INTEGER, "Za duża liczba punktów")
      .optional(),
  },
  { error: "Wyślij { points } albo puste body" },
);
export type CheckoutBody = z.infer<typeof checkoutBodySchema>;

// Próba płatności z punktami: punkty schodzą z karty przed utworzeniem sesji
// Stripe, więc każda próba musi skończyć się zapłatą albo zwrotem punktów.
// _id = attempt w operacjach redeem:/return:<reservationId>:<attempt>.
// spending → (open | returning | failed); open → (paid | returning);
// paid → returning (tylko gdy płatność wróciła klientowi); returning → returned.
export type CheckoutAttempt = {
  _id: string;
  reservationId: string;
  email: string; // znormalizowany
  points: number; // > 0
  cardAmount: number; // amount - points, grosze
  status: "spending" | "open" | "paid" | "returning" | "returned" | "failed";
  sessionId?: string;
  // Dlaczego punkty wracają (do diagnostyki).
  returnReason?: string;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
};

// E-mail klienta programu lojalnościowego: ten sam format co w rezerwacji,
// małymi literami — „Jan@X.pl” i „jan@x.pl” to jedno konto punktowe.
export const loyaltyEmailSchema = createReservationSchema.shape.email.transform(
  (email) => email.toLowerCase(),
);

// Powiązanie e-maila z kartą lojalnościową w Voucherify. Saldo trzyma
// wyłącznie Voucherify — tu jest kod karty i krótka kopia ostatniego odczytu.
export type LoyaltyAccount = {
  _id: string; // znormalizowany e-mail
  cardCode?: string;
  createdAt: Date;
  joinedAt?: Date;
  // Ostatnie saldo odczytane z Voucherify (cache na kilkanaście sekund,
  // żeby odpytywanie salda w pętli nie zużyło limitu zapytań Voucherify).
  balance?: number;
  balanceAt?: Date;
  // Rośnie przy każdej zmianie salda przez aplikację. Odczyt zapisuje cache
  // tylko wtedy, gdy wersja się nie zmieniła — saldo sprzed zmiany nie
  // nadpisze unieważnienia.
  balanceVersion?: number;
  // Dołączanie do programu w toku (równoległe pierwsze odczyty czekają).
  joinLeaseUntil?: Date;
  // Wydawanie punktów w toku — najwyżej jedno naraz na klienta, żeby dwie
  // rezerwacje nie wydały razem więcej, niż jest na karcie.
  spendLockToken?: string;
  spendLockUntil?: Date;
};

// Jedna zmiana salda w Voucherify (bonus, nagroda, potrącenie) ze stabilnym
// identyfikatorem. Unikalne _id gwarantuje, że operacja istnieje raz;
// status mówi, czy już się wykonała.
export type LoyaltyOperation = {
  _id: string; // np. "bonus:<email>", "earn:<reservationId>"
  email: string;
  cardCode: string;
  points: number; // > 0 dodanie, < 0 potrącenie
  reason: string;
  // pending: czeka na wykonanie (na pewno nie wykonana);
  // applying: ktoś ją właśnie wykonuje (lease);
  // unknown: ostatnia próba bez odpowiedzi (timeout, 5xx) — mogła się wykonać,
  //   przed ponowieniem trzeba sprawdzić historię karty;
  // done: Voucherify potwierdził zmianę;
  // failed: Voucherify ją odrzucił (np. za mało punktów) — bez ponowień.
  status: "pending" | "applying" | "unknown" | "done" | "failed";
  attempts: number;
  leaseToken?: string;
  leaseUntil?: Date;
  balanceAfter?: number;
  lastError?: string;
  // Tylko potrącenia (redeem:): punkty już wróciły do klienta (return:)
  // albo rezerwacja została opłacona i punkty zostają wydane.
  returnedAt?: Date;
  keptAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  doneAt?: Date;
};

// Status rezerwacji w API (GET /api/reservations/:id). W bazie zostaje
// held / purchased; "expired" to held po expiresAt, liczone przez serwer.
export type ReservationApiStatus = "held" | "paid" | "expired";

// Licznik limitu: jeden dokument na klucz (np. IP) i okno czasowe.
export type RateLimitWindow = {
  _id: string;
  count: number;
  expiresAt: Date;
};

// Etap IV — wpis na liście oczekujących (kolekcja `waitlist`).
// waiting → offered → done | missed; waiting/offered → left. Statusy końcowe
// (done, missed, left) już się nie zmieniają, z jednym wyjątkiem: missed →
// done, gdy spóźniona płatność za ofertę dała bilet (invariant 2).
export type WaitlistEntryStatus =
  "waiting" | "offered" | "done" | "missed" | "left";

// Stan maila z ofertą (karta C). Karta B zakłada go jako { status: "pending" }
// razem z ofertą — to jest sygnał B → C (outbox w bazie). Resztę pól pisze C.
export type WaitlistMailState = {
  status: "pending" | "failed" | "sent" | "delivered" | "bounced";
  messageId?: string;
  operationId?: string;
  requestBody?: string;
  firstAttemptAt?: Date;
  attempts?: number;
  attemptToken?: string;
  leaseUntil?: Date;
  nextAttemptAt?: Date;
  retryable?: boolean;
  lastError?: string;
  acceptedAt?: Date;
  // Bounce jest przetwarzany ponownie, jeżeli B poprzednio zgłosił błąd.
  bounceHandledAt?: Date;
};

export type WaitlistEntry = {
  _id: ObjectId;
  eventId: string;
  // trim + małe litery (karta A) — unikalny indeks porównuje dokładnie.
  email: string;
  customerName: string;
  status: WaitlistEntryStatus;
  // Kolejność w kolejce: joinedAt, potem _id.
  joinedAt: Date;
  // Ustawia karta B przy ofercie. reservationId to string, jak w API.
  seatId?: string;
  reservationId?: string;
  offerExpiresAt?: Date;
  offeredAt?: Date;
  mail?: WaitlistMailState;
  // Kiedy wpis przeszedł w done / missed / left i dlaczego missed.
  closedAt?: Date;
  missedReason?: "expired" | "bounced";
};

// ─── Etap V: partnerzy (CLAUDE.md, „Etap V”) ───────────────────────────────

// Partner z kluczem API. Jawnego klucza nie trzymamy — tylko SHA-256.
export type Partner = {
  _id: string; // np. "partner-a"
  name: string;
  keyHash: string; // hex SHA-256 klucza, unikalny indeks
  createdAt: Date;
  disabledAt?: Date;
};

export type PartnerEventType = "ticket.purchased" | "reservation.expired";

// Outbox zdarzeń do partnera (karta B je wysyła). _id = id zdarzenia w ciele
// POST do partnera, stałe przy ponowieniach: "<type>:<reservationId>".
// scheduled: reservation.expired czeka na expiresAt (zapisane razem z rezerwacją);
// pending: do wysłania; sent / failed: stan wysyłki karty B;
// cancelled: scheduled, które straciło sens (rezerwacja sprzedana).
export type PartnerEvent = {
  _id: string;
  partnerId: string;
  type: PartnerEventType;
  reservationId: string;
  data: PartnerEventData;
  status: "scheduled" | "pending" | "sent" | "failed" | "cancelled";
  createdAt: Date; // createdAt w ciele zdarzenia
  dueAt?: Date; // scheduled: kiedy można rozstrzygnąć wygaśnięcie
  attempts: number;
  nextAttemptAt?: Date;
  lastError?: string;
  updatedAt: Date;
  // Stan wysyłki karty B (lib/partner-webhooks.ts):
  deliveredTo?: string[]; // webhookId, które odpowiedziały 2xx (bez ponowień do nich)
  lastAttemptAt?: Date;
  sentAt?: Date; // sent: chwila ostatniego potwierdzenia
};

// Body POST /api/partner/v1/webhooks. Reguły adresu (https, bez sieci
// prywatnej) sprawdza dalej webhookUrlProblem() z lib/partner-webhooks.ts.
export const registerWebhookSchema = z.object(
  {
    url: z
      .string({ error: "Podaj adres URL" })
      .trim()
      .min(1, "Podaj adres URL")
      .max(2048, "Adres jest za długi"),
  },
  { error: "Niepoprawne dane" },
);

export type RegisterWebhookInput = z.infer<typeof registerWebhookSchema>;

// `data` w ciele zdarzenia. Bez imienia i e-maila klienta — partner je zna.
export type PartnerEventData = {
  reservationId: string;
  eventId: string;
  seatId: string;
  code?: string; // tylko ticket.purchased
};

// Adres partnera na zdarzenia (karta B). Sekret jawny, bo nim podpisujemy.
export type PartnerWebhook = {
  _id: ObjectId; // webhookId
  partnerId: string;
  url: string;
  secret: string;
  active: boolean;
  createdAt: Date;
  disabledAt?: Date;
};

// Idempotency-Key partnera (karta A). Unikalny indeks { partnerId, key }.
export type IdempotencyRecord = {
  _id: ObjectId;
  partnerId: string;
  key: string;
  requestHash: string;
  status: "processing" | "done";
  response?: { status: number; body: unknown };
  createdAt: Date;
  // processing: chwila wzięcia klucza. Po CLAIM_LEASE_MS (lib/partner-idempotency.ts)
  // klucz po przerwanym żądaniu może przejąć ponowienie.
  lockedAt?: Date;
  expiresAt: Date; // TTL
};
