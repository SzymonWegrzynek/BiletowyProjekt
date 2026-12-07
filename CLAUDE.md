# CLAUDE.md

Instrukcje dla Claude Code w projekcie **Kasa biletowa teatru (PAS S01)**.

## Projekt

System rezerwacji biletów do teatru. Klient wybiera spektakl i miejsce, rezerwuje je na 15 minut, płaci przez **Stripe Checkout** (tryb testowy) i dostaje kod biletu.

- **Etap I** (zrobiony): rezerwacja, wygasanie, zakup bez płatności (`/purchase`), limit 429.
- **Etap II** (zrobiony): płatności Stripe — cena, sesja Checkout, webhook, status rezerwacji.
- **Etap III** (zrobiony): punkty lojalnościowe Voucherify — saldo, płatność częściowo punktami, nagroda za zakup, mail z biletem (Resend).
- **Etap IV** (zrobiony): lista oczekujących na wyprzedane wydarzenie — zapis, oferta miejsca dla pierwszej osoby, mail z ofertą (Resend), webhook Resenda.
- **Etap V** (teraz): partnerzy — API z kluczem (`/api/partner/v1`), zdarzenia do partnera (webhooki z podpisem), serwer MCP dla asystentów AI (`/api/mcp`).

Projekt szkolny z przedmiotu Projektowanie i Architektura Systemów. Ocena opiera się na poprawności (reliability): transakcje, unikalne indeksy, warunkowe update'y, idempotencja.

## Stack

- **Next.js (App Router) + TypeScript** — front i API w jednym projekcie
- **MongoDB Atlas** + oficjalny sterownik **`mongodb`**
- **Tailwind CSS**, **Zod**, **Vitest**, **ESLint + Prettier**
- **pnpm**, hosting na **Vercel**

- **Stripe** — oficjalna paczka `stripe` (zgoda zespołu na Etap II), tylko po stronie serwera, przez `lib/stripe.ts`
- **MCP** — `mcp-handler` + `@modelcontextprotocol/server` (Etap V, zalecane w PDF), tylko w `app/api/mcp/route.ts` i `lib/mcp-tools.ts`

**Nie używaj:** Prismy, Mongoose, npm/yarn, Dockera, Redisa, bibliotek do stanu globalnego, `@stripe/stripe-js` ani Stripe Elements (płacimy na stronie Stripe Checkout). Nie dodawaj innych nowych zależności bez pytania.

## Komendy

```bash
pnpm dev          # serwer deweloperski
pnpm build        # build produkcyjny
pnpm lint         # ESLint
pnpm format       # Prettier
pnpm test         # Vitest (baza z MONGODB_DB_TEST, domyślnie teatr-test)
pnpm db:setup     # indeksy + seed — NIE uruchamiaj na wspólnej bazie bez pytania
```

Po zmianach zawsze uruchom `pnpm lint` i `pnpm test`.

## Struktura

```
app/                      # strony i route handlery
  api/events/route.ts
  api/events/[id]/route.ts
  api/reservations/route.ts
  api/reservations/[id]/route.ts            # Etap II: GET status
  api/reservations/[id]/purchase/route.ts
  api/reservations/[id]/checkout/route.ts   # Etap II: sesja Stripe
  api/webhooks/stripe/route.ts              # Etap II: webhook (Szymon)
components/               # komponenty UI
lib/db.ts                 # połączenie z MongoDB (singleton)
lib/schemas.ts            # schematy Zod + typy (z.infer)
lib/errors.ts             # kody błędów i helper apiError()
lib/reservation.ts        # reguły ważności rezerwacji
lib/stripe.ts             # klient Stripe (timeout), APP_URL, mapowanie awarii → 503
lib/stubs.ts              # zaślepki danych, do usunięcia po podpięciu bazy
lib/waitlist.ts           # Etap IV: schematy kontraktu listy (Zod), plan miejsc
lib/waitlist-queue.ts     # Etap IV: karta B — oferty, wyzwalacze, wypisanie (Szymon)
lib/server/send-offer-mail.ts  # Etap IV: karta C — mail z ofertą (Olek)
lib/server/resend-webhook.ts   # Etap IV: karta C — podpis i obsługa webhooka Resenda (Olek)
lib/reservation-service.ts     # Etap V: jedna logika rezerwacji (publiczne API, partner, MCP)
lib/partners.ts                # Etap V: klucze partnerów (hash, Bearer)
lib/partner-events.ts          # Etap V: outbox zdarzeń do partnera
lib/mcp-tools.ts               # Etap V: karta C — narzędzia MCP (Paweł)
lib/partner-api.ts             # Etap V: requirePartner() — klucz (401) + limit (429) dla /api/partner/v1
lib/partner-idempotency.ts     # Etap V: karta A — Idempotency-Key (withIdempotency)
lib/event-view.ts              # Etap V: repertuar i widownia wspólne dla publicznego API i partnera
app/api/partner/v1/events/     # Etap V: karta A — GET lista i /:id
app/api/partner/v1/reservations/  # Etap V: karta A — POST, GET /:id, POST /:id/confirm (confirmPartnerSale)
lib/partner-webhooks.ts        # Etap V: karta B — adresy partnera, podpis, wysyłka zdarzeń (Olek)
app/api/partner/v1/webhooks/   # Etap V: karta B — POST i DELETE /:id
app/api/cron/partner-events/   # Etap V: karta B — zapasowy Vercel Cron (CRON_SECRET)
app/docs/page.tsx              # Etap V: dokumentacja dla partnerów
app/api/mcp/route.ts           # Etap V: karta C — serwer MCP
scripts/setup-partners.ts      # pnpm partners:setup [--rotate]
scripts/setup-db.ts       # indeksy + seed
scripts/waitlist-pending.ts    # pnpm waitlist:pending [--finish]
tests/                    # testy API
```

## Kontrakt API — NIE ZMIENIAĆ

Kontrakt jest wspólny dla wszystkich zespołów, a testy nauczyciela sprawdzają go automatycznie. **Nie zmieniaj ścieżek, nazw pól ani kształtu odpowiedzi.**

| Endpoint                              | Body                                       | Odpowiedź                          |
| ------------------------------------- | ------------------------------------------ | ---------------------------------- |
| `GET /api/events`                     | —                                          | lista spektakli                    |
| `GET /api/events/:id`                 | —                                          | `{ event, takenSeats }`            |
| `POST /api/reservations`              | `{ eventId, seatId, customerName, email }` | `201 { reservationId, expiresAt }` |
| `POST /api/reservations/:id/purchase` | —                                          | `201 { code }` albo odmowa         |

### Etap II — nowe endpointy i pola

Endpointy z tabeli wyżej zostają. Etap II tylko **dodaje** pola i endpointy:

| Endpoint                                 | Body                    | Odpowiedź                                       |
| ---------------------------------------- | ----------------------- | ----------------------------------------------- |
| `GET /api/events`, `GET /api/events/:id` | —                       | jak wyżej + `price` w każdym spektaklu          |
| `POST /api/reservations`                 | jak wyżej               | `201 { reservationId, expiresAt, amount }`      |
| `POST /api/reservations/:id/checkout`    | —                       | `200 { url }` — adres strony płatności Stripe'a |
| `GET /api/reservations/:id`              | —                       | `200 { status, amount, expiresAt, code? }`      |
| `POST /api/webhooks/stripe`              | surowe zdarzenie Stripe | `200`; zły podpis → `400`                       |

- `price` / `amount` — **grosze**, liczba całkowita (`6000` = 60 zł)
- `status` w `GET /api/reservations/:id`: `purchased` → `"paid"` (z `code`), `held` + `expiresAt > now` → `"held"`, `held` + `expiresAt <= now` → `"expired"`. Bez imienia i e-maila. Nagłówek `Cache-Control: no-store`.
- Adresy powrotu ze Stripe'a: `success_url` = `/rezerwacja/:id/platnosc`, `cancel_url` = `/rezerwacja/:id?anulowano=1`.
- Stary `POST /purchase` zostaje (testy Etapu I, decyzja nauczyciela w toku), ale **front używa tylko „Zapłać”**.

- `eventId`, `seatId`, `reservationId` to **stringi**
- `seatId`: rząd A–H + numer 1–10, np. `"F7"`
- `takenSeats`: miejsca kupione + miejsca z **ważną** rezerwacją (bez wygasłych)
- `expiresAt`: ISO string

### Etap III — punkty (kontrakt wewnętrzny)

Etap III znów tylko **dodaje**. Checkout bez `points` działa dokładnie jak w Etapie II.

| Endpoint                              | Body                     | Odpowiedź                                                                                |
| ------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------- |
| `GET /api/loyalty?email=…`            | —                        | `200 { email, points }`; nowy e-mail = 1000 pkt; 400 zły e-mail; 503 awaria              |
| `POST /api/reservations/:id/checkout` | opcjonalnie `{ points }` | `200 { url }`; sesja Stripe na `amount - points`                                         |
| `GET /api/reservations/:id`           | —                        | jak wyżej + `pointsUsed` (0 do opłacenia); po opłaceniu też `pointsEarned`, `cardAmount` |

Reguły:

- 1 punkt = 1 grosz. `points` — liczba całkowita ≥ 0, najwyżej `floor(amount / 2)`. Brak body, `{}` i `{ points: 0 }` = zakup bez punktów.
- Nagroda: `pointsEarned = floor(cardAmount / 100) * 10`, tylko od części zapłaconej kartą, naliczana **po webhooku** z opłaconej sesji.
- **Voucherify jest źródłem salda.** Nasza baza trzyma powiązanie e-mail → karta, rejestr operacji i próby płatności — nigdy saldo.
- E-mail klienta programu: `trim` + małe litery (`loyaltyEmailSchema`).
- Moment rozliczenia: punkty **schodzą przy checkoucie** (przed utworzeniem sesji Stripe), **dochodzą po webhooku** opłaconej sesji, **wracają**, gdy sesji na pewno nie da się opłacić (Stripe jej nie utworzył, wygasła, została zastąpiona i wygaszona) albo gdy płatność wróciła do klienta (zwrot z Etapu II).
- Rezerwacja po opłaceniu: `cardAmount + pointsUsed = amount`.

Błędy checkoutu z punktami: `400 VALIDATION_ERROR` (zła liczba, ponad połowę ceny), `409 INSUFFICIENT_POINTS` (za małe saldo w Voucherify), `503 LOYALTY_UNAVAILABLE` + `Retry-After` (Voucherify nie potwierdził salda — płatność nie rusza na zgadywanych danych).

### Etap IV — lista oczekujących (kontrakt wewnętrzny)

Etap IV znów tylko **dodaje**. Ścieżki i pola z PDF-a — bez zmian nazw.

| Endpoint                        | Body                      | Odpowiedź                                                                                     |
| ------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /api/events`               | —                         | jak wyżej + wydarzenie `waitlist-test` z **dokładnie dwoma** miejscami (`seats: ["A1","A2"]`) |
| `GET /api/events/:id`           | —                         | jak wyżej + `soldOut: true`, gdy każde miejsce z planu jest kupione albo ma ważną rezerwację  |
| `POST /api/events/:id/waitlist` | `{ email, customerName }` | `201 { waitlistId, position }`; ponowny zapis aktywnego e-maila → `200` z tym samym wpisem    |
| `GET /api/waitlist/:id`         | —                         | `200 { status, position, reservationId?, offerExpiresAt? }`, `Cache-Control: no-store`        |
| `DELETE /api/waitlist/:id`      | —                         | `200 { status, position }` — wypisanie; ponowne DELETE → ta sama odpowiedź; opłacona → `409`  |

- `status`: `waiting` (czeka), `offered` (ma rezerwację), `done` (kupił bilet), `missed` (nie zapłacił na czas albo mail nie doszedł), `left` (wypisał się).
- `position`: dla `waiting` liczba osób `waiting` przed klientem + 1 (kolejność `joinedAt`, potem `_id`); dla pozostałych statusów `0`. Liczy ją `waitlistPosition()` z `lib/waitlist-queue.ts` — A i B liczą tak samo.
- `reservationId` przy `offered` i `done`, `offerExpiresAt` (ISO) przy `offered`. Bez e-maila i imienia w odpowiedzi.
- Odmowy: `400 VALIDATION_ERROR`, `404 NOT_FOUND` (brak wydarzenia / wpisu / złe id), `409 NOT_SOLD_OUT` (zapis na niewyprzedane wydarzenie), `409 ALREADY_PAID` (wypisanie z opłaconej oferty — bilet zostaje), `429 RATE_LIMITED` (zapisy z 1 IP, `WAITLIST_RATE_LIMIT`, domyślnie 10 na 10 s).
- Ponowny zapis: aktywny wpis (`waiting` / `offered`) tego samego e-maila → `200` z tym samym `waitlistId` (także na niewyprzedanym wydarzeniu, np. w trakcie oferty — wtedy `position: 0`). Po `done` / `missed` / `left` → nowy wpis na końcu kolejki (`201`).
- `GET /api/waitlist/:id` przy `offered` dodaje opcjonalnie `seatId` (front pokazuje miejsce).
- Plan miejsc: `event.seats` (brak = A–H × 1–10). `POST /api/reservations` z miejscem spoza planu → `400`. Kod karty A: `lib/waitlist-api.ts` (`eventAvailability`, `planSeats`, `waitlistStatusBody`).
- Oferta to **zwykła rezerwacja z Etapu I** (`held`, `expiresAt` z `RESERVATION_TTL_MINUTES`; na Vercelu w trybie testowym `2`). Link w mailu: `${APP_URL}/rezerwacja/<reservationId>` — płatność jak w Etapach II–III, z punktami albo bez.
- E-mail na liście: `trim` + małe litery (jak `loyaltyEmailSchema`).

Kolekcja `waitlist` (typ `WaitlistEntry` w `lib/schemas.ts`):

```ts
type WaitlistEntry = {
  _id: ObjectId; // waitlistId
  eventId: string;
  email: string; // trim + małe litery
  customerName: string;
  status: "waiting" | "offered" | "done" | "missed" | "left";
  joinedAt: Date;
  seatId?: string; // ustawia karta B przy ofercie
  reservationId?: string; // ustawia karta B przy ofercie
  offerExpiresAt?: Date; // = reservation.expiresAt
  offeredAt?: Date;
  mail?: {
    status: "pending" | "failed" | "sent" | "delivered" | "bounced";
    messageId?: string; /* … stan wysyłki karty C */
  };
  closedAt?: Date; // przejście w done / missed / left
  missedReason?: "expired" | "bounced";
};
```

Kto co pisze:

| Przejście                          | Kto                   | Funkcja                                                              |
| ---------------------------------- | --------------------- | -------------------------------------------------------------------- |
| nowy wpis `waiting`                | A (Paweł)             | `POST /api/events/:id/waitlist` — `insertOne`, E11000 = ten sam wpis |
| `waiting` → `offered` + rezerwacja | B (Szymon)            | `advanceWaitlist(eventId)` (w środku `giveSeatToNext`)               |
| `offered` → `missed` (czas)        | B                     | `advanceWaitlist` — przeterminowana oferta                           |
| `offered` → `missed` (bounce)      | C (Olek) woła B       | `markOfferMissed(waitlistId)`                                        |
| `offered` / `missed` → `done`      | webhook Stripe woła B | `markOfferPaid(reservationId)`                                       |
| `waiting` / `offered` → `left`     | A woła B              | `leaveWaitlist(waitlistId)` — także zwolnienie oferty                |
| `mail.*`                           | C                     | `sendOfferMail` / `sendPendingOfferMails`, webhook Resenda           |

Sygnały między kartami:

- **B → C (ktoś dostał miejsce):** oferta powstaje z `mail: { status: "pending" }` w tej samej transakcji co rezerwacja (outbox w bazie). `advanceWaitlist` po każdej ofercie woła `sendPendingOfferMails(eventId)`; ten sam wpis w kolejnych wyzwalaczach dokańcza wysyłkę, która się nie udała. Klucz idempotencji Resenda: `offer-<waitlistId>-<reservationId>`.
- **C → B (mail nie doszedł):** `POST /api/webhooks/resend` (`email.bounced`, podpis Svix, `RESEND_WEBHOOK_SECRET`) → oferta po `mail.messageId` → `markOfferMissed(waitlistId)`: tylko `offered` z nieopłaconą rezerwacją; w jednej transakcji wpis → `missed`, rezerwacja usunięta, miejsce dla następnej osoby. Drugi raz → `"unchanged"`, opłacona → `"paid"` (bilet zostaje).

Wyzwalacze (bez crona — Vercel Cron na darmowym planie działa raz dziennie): `advanceWaitlistQuietly(eventId)` wołają `GET /api/events/:id` (przed liczeniem `takenSeats`), `POST /api/reservations`, webhook Stripe (spóźniona płatność ze zwrotem) oraz endpointy karty A (`POST` zapis, `GET` i `DELETE /api/waitlist/:id`). Webhook Resenda woła `markOfferMissed` + `sendPendingOfferMails`. Bez aktywnych wpisów to jedno zapytanie; najwyżej 3 oferty / maile na żądanie (`QUEUE_STEP_LIMIT`); błąd tylko w logach, odpowiedź bez zmian. Ręcznie: `pnpm waitlist:pending [--finish]`.

### Etap V — partnerzy i MCP (kontrakt wewnętrzny)

Etap V znów tylko **dodaje**. Publiczne API zostaje bez zmian (także format błędów). Ścieżki i pola z PDF-a:

| Endpoint                                        | Body / nagłówki                                                     | Odpowiedź                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `GET /api/partner/v1/events`, `…/events/:id`    | `Authorization: Bearer <klucz>`                                     | to samo co `GET /api/events`, `GET /api/events/:id`                       |
| `POST /api/partner/v1/reservations`             | `{ eventId, seatId, customerName, email }`, opcj. `Idempotency-Key` | `201 { reservationId, expiresAt }`                                        |
| `POST /api/partner/v1/reservations/:id/confirm` | —                                                                   | `{ code }`; wygasła → `410`; rezerwacja z MCP → `409`                     |
| `GET /api/partner/v1/reservations/:id`          | —                                                                   | `{ status, expiresAt, code? }` (`held` / `paid` / `expired`)              |
| `POST /api/partner/v1/webhooks`                 | `{ url }`                                                           | `201 { webhookId, secret }`                                               |
| `DELETE /api/partner/v1/webhooks/:id`           | —                                                                   | wyłącza wysyłanie na ten adres                                            |
| `POST /api/mcp`                                 | MCP (Streamable HTTP), klucz w `Authorization`                      | narzędzia `search_events`, `get_seats`, `reserve_seat`, `get_reservation` |

**Format błędów** pod `/api/partner/v1` i `/api/mcp`: `{ "error": { "code": "KOD", "message": "…" } }` — przez `partnerError()` z `lib/errors.ts` (w MCP: `toolError()` z `lib/mcp-tools.ts`, wynik narzędzia z `isError`). Publiczne API dalej `apiError()`. Nowe kody: `401 UNAUTHORIZED` (brak / zły klucz, nagłówek `WWW-Authenticate: Bearer`), `422 IDEMPOTENCY_MISMATCH` (ten sam `Idempotency-Key`, inne ciało), `409 IDEMPOTENCY_IN_PROGRESS`, `409 NOT_CONFIRMABLE` (confirm rezerwacji z MCP). Cudza / publiczna rezerwacja → `404 NOT_FOUND` (nie zdradzamy, że istnieje).

**Klucze:** kolekcja `partners` (`_id` = `partner-a` / `partner-b`, `keyHash` = SHA-256 klucza, unikalny indeks; jawnego klucza nie trzymamy). Klucz → partner: `authenticatePartner(request)` / `findPartnerByKey()` z `lib/partners.ts` (wspólne dla A i C). Tworzy je `pnpm partners:setup` (`--rotate` = nowe).

**Limit:** `takePartnerSlot(partnerId, now)` z `lib/rate-limit.ts` — 60 żądań na minutę na klucz (`PARTNER_RATE_LIMIT`), jeden licznik dla API partnera i MCP, liczony po uwierzytelnieniu. Przekroczenie → `429 RATE_LIMITED` + `Retry-After`.

**Jedna logika rezerwacji** (`lib/reservation-service.ts`):

- `createReservation(input, now, { partnerId?, channel? })` — publiczny `POST /api/reservations`, API partnera (`channel: "partner"`) i `reserve_seat` (`channel: "mcp"`). Wynik `{ ok, created, reservation }` albo `{ ok: false, code }`; route sam wybiera format błędu. Ponowienie z tymi samymi danymi oddaje tę samą rezerwację **tylko temu samemu właścicielowi** (filtr `partnerId`).
- `reservationApiStatus()` i `findPartnerReservation(partnerId, id, now)` — status i odczyt rezerwacji partnera (cudza → `null`).
- Rezerwacja partnera ma `partnerId` i `channel`; bilet partnera (confirm) dostaje `paidVia: "partner"` (rozliczenie miesięczne), webhook ustawia `paidVia: "stripe"`. Stary `/purchase` nie działa dla rezerwacji z `partnerId` (404).

**Zdarzenia do partnera — outbox `partnerEvents`** (`lib/partner-events.ts`). Karta B wysyła **tylko** zdarzenia `pending`; nikt poza tym modułem ich nie tworzy:

| Zdarzenie             | Skąd                                                                                                             | Funkcja                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `reservation.expired` | zapisane jako `scheduled` (`dueAt = expiresAt`) **w transakcji tworzenia** rezerwacji partnera / MCP             | `schedulePartnerExpiry`                         |
| → `pending`           | po `expiresAt`: warunkowy zapis `partnerExpiredAt` w rezerwacji (`held`, `expiresAt <= now`) albo brak dokumentu | `promoteDueExpiries(now)`                       |
| → `cancelled`         | rezerwacja jest `purchased`                                                                                      | `promoteDueExpiries` / `enqueueTicketPurchased` |
| `ticket.purchased`    | po zapisie biletu: confirm partnera (karta A), webhook Stripe'a (także ponowienie tej samej sesji)               | `enqueueTicketPurchased(id)`                    |

- `_id` zdarzenia = `"<type>:<reservationId>"` — to `id` w ciele `{ id, type, createdAt, data }`, stałe przy ponowieniach; `data` = `{ reservationId, eventId, seatId, code? }` (bez imienia i e-maila).
- **„Wygasła” vs spóźniona płatność:** zapis biletu w webhooku ma `partnerExpiredAt: { $exists: false }` (jak `pointsReleasedAt`). Partner, który dostał `reservation.expired`, nigdy potem nie dostanie `ticket.purchased` — płatność wraca (`refund … "partner_expired"`) razem z punktami.
- Wyzwalacze (bez crona): karta B woła `promoteDueExpiries()` przed każdą wysyłką. Rozstrzygnięcie jest idempotentne — równoległe wywołania i przerwanie w połowie są bezpieczne.
- Kolekcje karty A i B: `idempotencyKeys` (`IdempotencyRecord`, unikalny `{ partnerId, key }`, TTL `expiresAt`), `partnerWebhooks` (`PartnerWebhook`). Indeksy w `ensureIndexes()`.

**Wysyłka zdarzeń — karta B** (`lib/partner-webhooks.ts`):

- `POST /api/partner/v1/webhooks` `{ url }` → `201 { webhookId, secret }` (`whsec_…`, tylko w tej odpowiedzi); adres tylko `https`, publiczny (`webhookUrlProblem()`), inaczej `400 VALIDATION_ERROR`. `DELETE /api/partner/v1/webhooks/:id` → `200 { webhookId, active: false }`, ponowne DELETE to samo, cudzy / zły id → `404`.
- Ciało `{ id, type, createdAt, data }`, nagłówki `X-Timestamp` (sekundy unix) i `X-Signature` = HMAC-SHA256 hex z `"<X-Timestamp>.<ciało>"` sekretem adresu.
- `deliverPartnerEvents()`: `promoteDueExpiries()` → warunkowe wzięcie `pending` z `nextAttemptAt <= now` (lease 60 s, `attempts + 1`) → `POST` na każdy aktywny adres partnera spoza `deliveredTo` (timeout 5 s, bez przekierowań, DNS nie może wskazywać sieci prywatnej). Wszystkie 2xx → `sent`; błąd → `nextAttemptAt` za 30 s · 2^(n−1) (do 6 h), po 8 próbach `failed` + `lastError`; brak aktywnego adresu → `failed`.
- Wyzwalacze: `deliverPartnerEventsInBackground()` (`after()`, po odpowiedzi; poza żądaniem nic nie robi) w `GET /api/events/:id`, `/api/mcp`, webhooku Stripe'a po `enqueueTicketPurchased` i w endpointach `/api/partner/v1` — **karta A woła go w swoich route'ach** (po `requirePartner()`, zwłaszcza po confirm). Zapas: `GET /api/cron/partner-events` (Vercel Cron raz dziennie, `Authorization: Bearer <CRON_SECRET>`).
- Stanu wysyłki (`attempts`, `nextAttemptAt`, `deliveredTo`, `sent` / `failed`) nie pisz nigdzie poza `lib/partner-webhooks.ts`.

Kto co robi w Etapie V: Paweł — kontrakt, setup, MCP (karta C), testy i demo; Maciek — API partnera (karta A), idempotencja, izolacja, limit; Olek — webhooki partnera (karta B), wysyłka z podpisem, `/docs`.

### Błędy

Format: `{ "error": "komunikat po polsku", "code": "KOD" }`

| Status | `code`                    | Kiedy                                              |
| ------ | ------------------------- | -------------------------------------------------- |
| 400    | `VALIDATION_ERROR`        | błędne dane (Zod)                                  |
| 404    | `NOT_FOUND`               | brak spektaklu / rezerwacji                        |
| 409    | `SEAT_TAKEN`              | miejsce zajęte                                     |
| 410    | `RESERVATION_EXPIRED`     | rezerwacja wygasła                                 |
| 409    | `ALREADY_PAID`            | `/checkout` dla opłaconej rezerwacji               |
| 429    | `RATE_LIMITED`            | za dużo rezerwacji z 1 IP                          |
| 503    | `PAYMENT_UNAVAILABLE`     | Stripe nie odpowiada / brak konfiguracji płatności |
| 409    | `INSUFFICIENT_POINTS`     | checkout: za mało punktów na karcie (Etap III)     |
| 503    | `LOYALTY_UNAVAILABLE`     | Voucherify nie odpowiada / brak konfiguracji       |
| 409    | `NOT_SOLD_OUT`            | zapis na listę niewyprzedanego wydarzenia (Et. IV) |
| 401    | `UNAUTHORIZED`            | API partnera / MCP: brak albo zły klucz (Et. V)    |
| 422    | `IDEMPOTENCY_MISMATCH`    | ten sam `Idempotency-Key`, inne ciało (Et. V)      |
| 409    | `IDEMPOTENCY_IN_PROGRESS` | żądanie z tym kluczem w toku (Et. V)               |
| 409    | `NOT_CONFIRMABLE`         | confirm rezerwacji z MCP (Et. V)                   |

Przy 429 i 503 dodajemy nagłówek `Retry-After` (sekundy).

Każdy błąd zwracaj przez `apiError()` z `lib/errors.ts`. Nigdy nie zwracaj 500 dla błędów, które da się przewidzieć.

## Zasady systemu (invarianty)

1. Jedno miejsce na spektaklu = najwyżej jedna aktywna rezerwacja albo bilet.
2. Bilet powstaje tylko z ważnej rezerwacji (`status: "held"` i `expiresAt > now`). Wyjątek — webhook: opłacona sesja daje bilet, dopóki dokument `held` **istnieje**, także po `expiresAt` (unikalny indeks gwarantuje, że nikt inny nie ma tego miejsca). Dokumentu już nie ma albo ma `pointsReleasedAt` (punkty wydane na rezerwację wróciły do klienta) → zwrot.
3. Jedna rezerwacja = jeden bilet (jeden kod).
4. Wygasła rezerwacja nie blokuje miejsca.
5. Czas ważności liczy serwer (`new Date()` po stronie API), nigdy klient.
6. Rezerwacja jest opłacona **tylko** po webhooku Stripe'a z poprawnym podpisem. Powrót na `success_url` niczego nie dowodzi.
7. Kwota płatności pochodzi wyłącznie z `reservation.amount` w bazie — nigdy z requestu ani z aktualnej ceny spektaklu.
8. Klient, który zapłacił, dostaje **bilet albo zwrot** — nigdy nic. Webhook nie odpowiada 2xx, dopóki nie zapisze biletu albo nie zleci zwrotu.

9. Punkty wydane na próbę płatności kończą się **biletem albo zwrotem punktów** — nigdy nic. Punkty wracają tylko z próby, której sesji nie da się już opłacić; spóźniona płatność próby z oddanymi punktami → zwrot pieniędzy (`points_returned`).
10. Każda zmiana salda w Voucherify (bonus, potrącenie, nagroda, zwrot) to operacja w `loyaltyOperations` ze stałym id, wykonywana najwyżej raz.

11. Zwolnione miejsce na wydarzeniu z niepustą kolejką (`waiting`) należy do **pierwszej osoby z kolejki** — zwykła rezerwacja dostaje 409 `SEAT_TAKEN`. Bez kolejki — jak w Etapie I.
12. Jedna osoba z kolejki ma najwyżej jedną ofertę; jedno miejsce — najwyżej jednego właściciela (invariant 1 obejmuje oferty, bo oferta to zwykła rezerwacja). Zwolnienie miejsca i nowa oferta to jedna transakcja.
13. Opłacona oferta daje bilet albo zwrot, jak każda rezerwacja (invarianty 2 i 8): po przejęciu miejsca przez następną osobę spóźniona płatność → zwrot (`reservation_gone`) i zwrot punktów.

**Invariantów pilnuje baza, nie `if`-y.** Nigdy nie pisz wzorca „najpierw `findOne`, potem `insertOne`/`updateOne`” dla operacji, które mogą się ścigać.

## Baza danych

### Kolekcje

```ts
type Event = {
  _id: string;
  title: string;
  date: string;
  time: string;
  stage: string;
  price: number; // grosze
};

type Reservation = {
  _id: ObjectId;
  eventId: string;
  seatId: string;
  customerName: string;
  email: string;
  status: "held" | "purchased";
  expiresAt: Date;
  amount?: number; // grosze, kopia event.price z chwili rezerwacji (brak w starych rezerwacjach Etapu I)
  checkoutSessionId?: string; // ostatnia sesja Stripe Checkout
  paidAt?: Date; // ustawia webhook
  paidSessionId?: string; // sesja, która opłaciła rezerwację (ustawia webhook)
  code?: string; // ustawia webhook (albo stary /purchase)
  createdAt: Date;
};
```

Status w bazie zostaje `held` / `purchased` — `paid` / `expired` istnieją tylko w odpowiedzi API.

### Indeksy

```ts
reservations.createIndex({ eventId: 1, seatId: 1 }, { unique: true });
reservations.createIndex(
  { code: 1 },
  { unique: true, partialFilterExpression: { code: { $exists: true } } },
);
```

Etap IV (`waitlist`): unikalny częściowy `{ eventId, email }` dla `status ∈ { waiting, offered }` (ponowny zapis = ten sam wpis), `{ eventId, status, joinedAt, _id }` (kolejka i pozycja), `{ reservationId }` i `{ "mail.messageId" }` (częściowe).

Definicje są w `ensureIndexes()` w `lib/db.ts` — wołają je `pnpm db:setup` i testy. Nie twórz indeksów w innym miejscu.

### Połączenie

Klient MongoDB tworzymy raz i trzymamy w `globalThis` (hot reload w dev nie może otwierać nowych połączeń). Zawsze importuj z `lib/db.ts`, nie twórz nowego `MongoClient` w route handlerach.

### Czas ważności

```ts
const TTL_MIN = Number(process.env.RESERVATION_TTL_MINUTES ?? 15);
```

Odczytuj tylko przez helper z `lib/reservation.ts`. Nie wpisuj na sztywno `15`.

## Wzorce, których używamy

### Miejsca zajęte (`takenSeats`)

```ts
const now = new Date();
reservations.find({
  eventId,
  $or: [{ status: "purchased" }, { status: "held", expiresAt: { $gt: now } }],
});
```

Ten filtr jest w `lib/reservation.ts` jako `activeReservationFilter(now)`. Używaj go wszędzie, nie pisz własnego.

### Rezerwacja (transakcja + unikalny indeks)

```ts
await session.withTransaction(async () => {
  await reservations.deleteOne(
    { eventId, seatId, status: "held", expiresAt: { $lte: now } },
    { session },
  );
  await reservations.insertOne(
    { ...data, status: "held", expiresAt },
    { session },
  );
});
// błąd E11000 (duplicate key) → ważna "held" z tym samym eventId, seatId,
// customerName i email? → 200 z tą rezerwacją (idempotentność) | inaczej 409
```

### Zakup (warunkowy atomowy update)

```ts
const updated = await reservations.findOneAndUpdate(
  { _id, status: "held", expiresAt: { $gt: now } },
  { $set: { status: "purchased", code } },
  { returnDocument: "after" },
);
if (!updated) {
  const existing = await reservations.findOne({ _id });
  // brak → 404 | purchased → 200 z tym samym kodem | wygasła → 410
}
```

Ponowny zakup tej samej rezerwacji **zwraca ten sam kod**, nie tworzy drugiego biletu.

### Limit rezerwacji (429)

`takeReservationSlot(ip, now)` z `lib/rate-limit.ts`: atomowy `$inc` z `upsert` w kolekcji `rateLimits`, klucz = IP + okno 10 s, limit z `RESERVATION_RATE_LIMIT` (domyślnie 30). Wołany po walidacji Zod, przed pierwszym zapytaniem o spektakl. Licznik jest w bazie, nie w pamięci — instancje na Vercelu nie dzielą RAM. Indeks TTL na `rateLimits.expiresAt` jest w `ensureIndexes()`.

### Płatność (Stripe Checkout)

- `/checkout`: odczyt rezerwacji → odmowa 404 / 409 `ALREADY_PAID` / 410 → `stripe.checkout.sessions.create` (`pln`, `unit_amount = amount`, `client_reference_id` i `metadata.reservationId` = id rezerwacji, `customer_email`, `expires_at` = minimum Stripe'a, 30 min) → warunkowy zapis `{ _id, status: "held" }` → `$set: { checkoutSessionId }` z `returnDocument: "before"`; poprzednia sesja jest wygaszana (`sessions.expire`).
- Webhook (`app/api/webhooks/stripe/route.ts`): surowe body `request.text()` → `constructWebhookEvent()` (zły / brak podpisu → 400, brak `STRIPE_WEBHOOK_SECRET` → 503). Inne zdarzenia i `payment_status !== "paid"` → 200 bez zmian. Opłacona sesja → jeden warunkowy zapis `{ _id, status: "held" }` (bez `expiresAt`) → `purchased` + `code` + `paidAt` + `paidSessionId`. Gdy zapis nie trafił:
  - `purchased` z tym samym `paidSessionId` → 200 bez zmian (ponowienie, ten sam kod)
  - `purchased` z inną sesją → zwrot (`duplicate_payment`)
  - brak dokumentu (miejsce przejęte po wygaśnięciu) albo sesja bez id rezerwacji → zwrot (`reservation_gone` / `unknown_reservation`) i zwrot punktów wydanych na tę rezerwację
  - `held` z `pointsReleasedAt` (wygasła, punkty już wróciły) → zwrot (`points_released`); filtr zapisu biletu ma `pointsReleasedAt: { $exists: false }`, więc wyścig „zwrot punktów” vs „spóźniona płatność” rozstrzyga baza
- Zwroty tylko przez `refundPayment()` z `lib/stripe.ts`: klucz idempotencji `refund-<sessionId>`, więc ponowiony webhook nie oddaje pieniędzy drugi raz. Błąd bazy albo zwrotu → 500, żeby Stripe ponowił.
- Klient Stripe tylko z `getStripe()` w `lib/stripe.ts` (timeout 8 s, 1 ponowienie). Awaria Stripe'a albo brak `STRIPE_SECRET_KEY` / `APP_URL` → **503 `PAYMENT_UNAVAILABLE`** + `Retry-After`, szczegóły tylko w logach. Rezerwacja zostaje `held`.
- `APP_URL` z env, nigdy z nagłówka `Host`.
- Klucze: tylko testowe (`sk_test_…`), tylko w `.env` / Vercelu, **bez** prefiksu `NEXT_PUBLIC_`.

### Płatność punktami (Etap III)

- `lib/payment-attempts.ts`: każda płatność z `points > 0` to dokument w `checkoutAttempts` (`_id` = attempt). Stany: `spending` → `open` → `paid`, albo → `returning` → `returned`; `failed` = potrącenie odrzucone. Przejścia tylko warunkowymi zapisami — `open → paid` (webhook) i `open → returning` (zwrot) wykluczają się w bazie.
- `/checkout` z punktami: odczyt rezerwacji → limit połowy → (poprzednia próba z punktami: wygaszenie sesji i zwrot) → `spendPointsForCheckout` (próba `spending` **przed** potrąceniem, `redeem:<rezerwacja>:<attempt>`) → sesja Stripe na `amount - points` z `metadata.attemptId` i `idempotencyKey: checkout-<attempt>` → `openAttempt` → zapis `checkoutSessionId` + `checkoutAttemptId`. Błąd Stripe'a → zwrot punktów i 503.
- Webhook `checkout.session.completed` z `attemptId`: `claimAttemptForPayment` (open → paid), `pointsUsed` z próby w bazie (nie z metadata), zapis razem z biletem. Duplikat / rezerwacja przejęta → zwrot pieniędzy **i** punktów. Próba już zwrócona → zwrot pieniędzy `points_returned`, bez biletu.
- Webhook `checkout.session.expired` z `attemptId` → zwrot punktów. Voucherify nie odpowiada → 500 (Stripe ponowi), próba zostaje `returning`.
- Zaległe próby dokańcza `pnpm loyalty:pending --finish` (`returning`; `spending` starsze niż czas życia sesji + 5 min; `open` po czasie sesji — decyduje stan sesji w Stripe).
- Drugi mechanizm (`lib/loyalty-spend.ts`, `releaseSpendIfUnused`): punkty z **wygasłej rezerwacji** wracają przy odczycie salda, webhooku albo skrypcie, a rezerwacja dostaje `pointsReleasedAt` (spóźniona płatność → zwrot `points_released`). Oba mechanizmy zwracają tą samą operacją `return:<rezerwacja>:<próba>`, więc punkty wracają najwyżej raz; webhook domyka też stan próby.
- Mail z biletem (karta C, `lib/server/send-ticket-confirmation.ts`): webhook wysyła go po zapisie biletu i nagrody; ponowiony webhook nie wysyła drugi raz (stan `confirmationEmail` przy rezerwacji). Błąd poczty nie psuje zakupu. Bez `RESEND_API_KEY` wysyłka jest pomijana.
- Wygaszenie sesji: `expireCheckoutSessionQuietly()` zwraca `true` tylko przy potwierdzonym `expired` — tylko wtedy wolno oddać punkty.

### Kolejka (Etap IV, `lib/waitlist-queue.ts`)

- `advanceWaitlist(eventId)`: (1) przeterminowane oferty → `missed` (opłacone → `done`); (2) dla każdego wolnego miejsca z planu (`eventSeats`) transakcja: `findOneAndDelete` wygasłej `held` (jej wpis `offered` → `missed`) → `findOneAndUpdate` pierwszej `waiting` (sort `joinedAt, _id`) → `offered` → `insertOne` rezerwacji z `waitlistId`; E11000 = miejsce ma ktoś inny (transakcja się wycofuje), pusta kolejka = wycofanie (wygasła `held` zostaje, spóźniona płatność dostanie bilet); (3) `sendPendingOfferMails`.
- Równoległe wyzwalacze: dwie transakcje na tym samym wpisie albo miejscu kończą się konfliktem zapisu, `withTransaction` ponawia, a ponowienie widzi już nowy stan — jedna oferta, jeden właściciel.
- `POST /api/reservations`: najpierw `advanceWaitlistQuietly(eventId)`, a w transakcji rezerwacji odczyt `waitlist` (`waiting` na tym wydarzeniu) → 409. Zapis na listę jest możliwy tylko na wyprzedanym wydarzeniu, więc gdy jest wolne miejsce, nikt równolegle nie dopisze się do kolejki.
- Webhook Stripe: po zapisie biletu z `waitlistId` → `markOfferPaid` (także w gałęzi ponowienia tej samej sesji). Błąd → 500 i ponowienie.
- Stanu wpisów `offered` / `missed` / `done` nie pisz nigdzie poza `lib/waitlist-queue.ts`; `mail.*` pisze tylko karta C.

### Walidacja

Każdy `POST` zaczyna się od `schema.safeParse(body)`. Schematy i typy są w `lib/schemas.ts`; typy wyprowadzamy przez `z.infer`, nie piszemy ich ręcznie drugi raz.

### Kod biletu

`crypto.randomBytes` / `crypto.randomUUID`, format czytelny dla człowieka, np. `TEA-7F3K9Q`. Bez dodatkowych paczek.

## Frontend

- Teksty w UI **po polsku**, kod i nazwy w **angielsku**.
- Strony: `/` repertuar, `/spektakl/[id]` widownia, `/rezerwacja/[id]` licznik + zakup, `/bilet/[code]` bilet.
- Widownia: scena na górze, rzędy A–H, fotele 1–10, zajęte wyszarzone i nieklikalne.
- Licznik liczony od `expiresAt` z serwera, nie od momentu kliknięcia.
- Przyciski wysyłające (`Rezerwuję`, `Kupuję bilet`) **zablokowane w trakcie** requestu.
- Nigdy nie pokazuj „Kupiono” bez kodu zwróconego przez serwer.
- Komunikaty: 409 → „Ktoś był szybszy — wybierz inne miejsce”, 410 → „Rezerwacja wygasła, miejsce wróciło do puli”, 503 → „Płatności chwilowo niedostępne, spróbuj za chwilę”.
- Ceny pokazujemy w złotych (`6000` → „60 zł”), liczone z groszy.
- Bilet / „Opłacono” pokazujemy dopiero, gdy `GET /api/reservations/:id` zwróci `status: "paid"` z `code`.
- Tailwind, mobile-first. Bez dodatkowych bibliotek UI bez pytania.
- Wygląd: jeden ciemny motyw (grafit, ochra/złoto). Kolory to tokeny w `app/globals.css` (`bg-surface`, `text-gold`, `text-muted`…), a powtarzalne elementy to klasy `.card`, `.label`, `.title`, `.btn-primary`, `.btn-secondary`, `.field`, `.alert` — używaj ich zamiast surowych kolorów Tailwinda. Nagłówki: Cormorant Garamond (`.title`), reszta: Inter.

### Przepływ danych między ekranami

```
/  ──klik spektaklu──▶  /spektakl/[eventId]  ──POST rezerwacji──▶  /rezerwacja/[reservationId]
   ──„Zapłać” (POST /checkout)──▶  Stripe Checkout  ──success_url──▶  /rezerwacja/[id]/platnosc  ──status "paid"──▶  /bilet/[code]
                                                    ──cancel_url───▶  /rezerwacja/[id]?anulowano=1
```

| Ekran              | Dostaje (z URL) | Skąd bierze resztę                                                 | Przekazuje dalej                                |
| ------------------ | --------------- | ------------------------------------------------------------------ | ----------------------------------------------- |
| `/`                | —               | `GET /api/events`                                                  | `eventId` → `/spektakl/[eventId]`               |
| `/spektakl/[id]`   | `eventId`       | `GET /api/events/:id` → `{ event, takenSeats }`                    | `reservationId` → `/rezerwacja/[reservationId]` |
| `/rezerwacja/[id]` | `reservationId` | serwer czyta rezerwację z bazy: `expiresAt`, `seatId`, `event`     | `code` → `/bilet/[code]`                        |
| `/bilet/[code]`    | `code`          | serwer czyta bilet z bazy: spektakl, data, godzina, scena, miejsce | —                                               |

Zasady:

- **W URL tylko identyfikatory** (`eventId`, `reservationId`, `code`) i flaga `anulowano=1` z `cancel_url`. Nigdy imienia ani e-maila w URL i nigdy `expiresAt` w query stringu.
- **Wybór miejsca nie zmienia adresu.** `seatId` żyje w stanie strony `/spektakl/[id]`, a formularz rezerwacji jest na tej samej stronie. Body `POST /api/reservations` to `{ eventId, seatId, customerName, email }`.
- **Po `201` z rezerwacji** → `router.push("/rezerwacja/" + reservationId)`. `expiresAt` z odpowiedzi nie przenosimy, bo ekran rezerwacji odczyta go sam z bazy. Licznik przetrwa wtedy odświeżenie strony.
- **`/rezerwacja/[id]` i `/bilet/[code]` to server components**, które czytają z bazy przez `lib/db.ts`. Strona `/rezerwacja/[id]/platnosc` odpytuje `GET /api/reservations/:id` co 2 s. Nowych endpointów poza tymi z Etapu II **nie dodajemy**. Do klienta trafiają tylko pola potrzebne na ekranie (bez e-maila). Brak rekordu → `notFound()`.
- **Po `201`/`200` z zakupu** → `router.push("/bilet/" + code)`. Bilet pokazujemy wyłącznie dla `status: "purchased"`.

Błędy po drodze:

| Gdzie              | Odpowiedź         | Co robi UI                                                                    |
| ------------------ | ----------------- | ----------------------------------------------------------------------------- |
| `/spektakl/[id]`   | 404               | „Nie ma takiego spektaklu” + link do `/`                                      |
| formularz          | 400               | komunikat przy polu, zostajemy w formularzu                                   |
| formularz          | 409               | komunikat 409, odświeżenie `takenSeats`, wybór innego miejsca                 |
| `/rezerwacja/[id]` | 410 / licznik = 0 | komunikat 410 + powrót do `/spektakl/[eventId]`; po zerze nie wysyłamy zakupu |
| `/rezerwacja/[id]` | 404               | „Nie ma takiej rezerwacji” + link do `/`                                      |

Do czasu podpięcia bazy front pracuje na zaślepkach z `lib/stubs.ts`: spektakle `dziady`, `wesele`, `kordian` (z `price`); zajęte `A1`, `A2`, `C5`, `F7` (rezerwacja → 409); zakup zawsze zwraca `TEA-7F3K9Q`. Etap II: `STUB_RESERVATION_RESPONSE` (z `amount`), `STUB_CHECKOUT_RESPONSE` (`{ url }`), `STUB_RESERVATION_STATUS` (`held` / `paid` / `expired`).

## Testy

- Vitest, testy w `tests/`, uruchamiane na bazie `teatr-test`.
- Każda zmiana w API = test.
- Obowiązkowe scenariusze: ścieżka główna, 409 przy zajętym miejscu, 400/404, 410 po wygaśnięciu, podwójny zakup = ten sam kod, podwójna identyczna rezerwacja = ta sama rezerwacja, 20 równoległych rezerwacji jednego miejsca od różnych klientów = dokładnie 1 sukces.
- Do testów wygaśnięcia ustaw krótki `RESERVATION_TTL_MINUTES` lub manipuluj `expiresAt` w bazie — nie czekaj w teście 2 minut.
- Etap II: Stripe w testach **zawsze mockowany** (`vi.mock("@/lib/stripe")`), bez prawdziwych zapytań. Podpisy webhooka przez `stripe.webhooks.generateTestHeaderString`. Obowiązkowo: `price` / `amount`, `/checkout` (200 / 404 / 409 / 410 / 503), kwota sesji = `amount`, `GET` dla `held` / `paid` / `expired` / 404, webhook: zły podpis 400, ten sam webhook 10× = jeden kod, płatność po wygaśnięciu = bilet albo zwrot, druga sesja = zwrot (`tests/webhook.test.ts`).
- Etap IV: Resend w testach **zawsze mockowany** (`vi.stubGlobal("fetch", …)`, bez `RESEND_API_KEY` maile czekają jako `pending`). Kolejkę na start można zasilić zapisem do `waitlist` (zaślepka karty A). Obowiązkowo (`tests/waitlist-queue.test.ts`): zwolnienie → oferta dla pierwszej, brak zapłaty → następna, pusta kolejka → miejsce wraca do puli, zapłata → `done`, spóźniona płatność po przejęciu → zwrot, bounce → następna, wypisanie w trakcie oferty, 10 równoległych wyzwalaczy → jedna oferta, zwykła rezerwacja przy niepustej kolejce → 409.
- Limit: zalew rezerwacji z jednego IP = 429 z `Retry-After`, a inny IP rezerwuje normalnie. Testy wołają handlery bez IP, więc dzielą jeden licznik — `vitest.config.mts` podnosi `RESERVATION_RATE_LIMIT`. Test limitu ustawia niski limit przez `vi.stubEnv` i własne IP w `x-forwarded-for`.

## Git

- Gałąź `main` chroniona — pracuj na gałęzi `feat/...`, `fix/...`, `test/...`, `chore/...`, `docs/...`.
- Commity w stylu `feat: dodaj endpoint rezerwacji` (opis po polsku).
- Nie commituj `.env`, `package-lock.json`, `yarn.lock`.
- Nie rób `git push --force` na `main` i nie merguj PR-ów samodzielnie.

## Czego nie robić

- ❌ Zmieniać kontraktu API
- ❌ Sprawdzać i zapisywać w dwóch osobnych krokach (race condition)
- ❌ Liczyć ważności rezerwacji w przeglądarce
- ❌ Wpisywać sekretów do kodu — tylko `.env`
- ❌ Uruchamiać `pnpm db:setup` lub czyścić kolekcje na wspólnej bazie bez pytania
- ❌ Oznaczać rezerwację jako opłaconą gdziekolwiek poza webhookiem (i starym `/purchase`)
- ❌ Brać kwotę płatności z requestu albo z frontu
- ❌ Używać kluczy `sk_live_…` lub wystawiać klucz Stripe do przeglądarki
- ❌ Dodawać funkcji spoza Etapu V bez prośby
- ❌ Tworzyć zdarzeń do partnera poza `lib/partner-events.ts` albo wysyłać inne niż `pending`
- ❌ Pisać osobnej logiki rezerwacji w API partnera albo MCP — tylko `createReservation()`
- ❌ Trzymać jawnych kluczy partnerów w bazie, repo albo Trello
- ❌ Oddawać zwolnione miejsce zwykłej rezerwacji, gdy ktoś czeka na liście tego wydarzenia
- ❌ Polegać na cronie przy przesuwaniu kolejki — tylko wyzwalacze w żądaniach (`advanceWaitlistQuietly`)
- ❌ Brać liczbę punktów albo saldo z frontu jako prawdę — saldo sprawdza Voucherify, punkty bilet bierze z próby w bazie
- ❌ Oddawać punkty z próby, której sesji Stripe nie wygasił (mogła zostać opłacona)
