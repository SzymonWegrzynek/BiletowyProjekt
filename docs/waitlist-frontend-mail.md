# Etap IV — frontend kolejki i poczta oferty (Olek)

Stan 29.11.2026: poczta C jest podłączona do backendu B Szymona.
`POST /api/webhooks/resend` używa rzeczywistego `markOfferMissed`, a wyzwalacze B
wysyłają i ponawiają maile. Dodano również zależności frontendu z zakresu A:
endpointy zapisu, odczytu i wypisania, plan miejsc, `soldOut` oraz idempotentny
seed `waitlist-test`. Rzeczywista wysyłka na `delivered@resend.dev` została
potwierdzona; publiczny callback Resenda wymaga konfiguracji środowiska.

## Co można sprawdzić teraz

```bash
pnpm dev
# http://localhost:3000/dev/kolejka
pnpm email:offer:preview
pnpm exec vitest run tests/resend-queue-integration.test.ts
pnpm test
pnpm lint
pnpm build
```

Podgląd `/dev/kolejka` działa wyłącznie w trybie development. Ma dwa miejsca,
formularz zapisu, pozycję, potwierdzane wypisanie i przełączane scenariusze oferty,
wygaśnięcia, biletu, pominięcia i awarii. Transport działa w pamięci przeglądarki;
nie zapisuje do MongoDB, nie wysyła poczty i nie wykonuje płatności. Odnośniki
rezerwacji i biletu zawierają fikcyjne identyfikatory.

Podgląd maila powstaje w `artifacts/offer-email-preview.html` i `.txt`, bez bazy,
kluczy i wysyłki. Faktyczny frontend to `SeatMap`, `WaitlistForm`,
`WaitlistStatus` i `/kolejka/[id]`; używa ścieżek API z kontraktu.

## API kolejki (zależności A)

| Operacja                        | Oczekiwany kontrakt frontendu                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/events/:id`           | `{ event, takenSeats, soldOut }`; `event.seats?: string[]`, np. `["A1", "A2"]`; bez `seats` dotychczasowe 80 miejsc                  |
| `POST /api/events/:id/waitlist` | `{ customerName, email }` → 200/201 `{ waitlistId, position }`                                                                       |
| `GET /api/waitlist/:id`         | `status`, `position`; dla `offered` także `reservationId`, `offerExpiresAt`; dla `done` `reservationId` potrzebne do pobrania biletu |
| `DELETE /api/waitlist/:id`      | 2xx (także 204); błąd nie jest pokazywany jako udane wypisanie                                                                       |

`waiting` wymaga dodatniej pozycji; pozostałe stany przyjmują nieujemną liczbę
lub `null`. Identyfikatory zapisu/rezerwacji to 24 znaki hex, czasy w API to ISO
UTC. `NOT_SOLD_OUT` przy zapisie wraca do wyboru miejsca, 404 zapisu pokazuje
„Nie ma takiego zapisu”. Imię/e-mail są walidowane przy polach przed wysyłką;
inne błędy serwera pokazuje formularz.

GET kolejki zwraca `seatId` przy ofercie, pobrany z dokumentu kolejki.
POST normalizuje e-mail, a unikalny indeks aktywnych zapisów chroni przed
duplikatami. Ponowienie zapisu z już nadaną ofertą zwraca to samo id i pozycję 0.
Po `left`, `missed` lub `done` możliwy jest nowy zapis na wyprzedane wydarzenie.
DELETE opłaconej oferty zwraca 409 i zachowuje bilet; pozostałe zakończone stany
są idempotentne. Odczyt kolejki ma `Cache-Control: no-store`, bez danych osobowych.
Limit `WAITLIST_RATE_LIMIT` działa osobno od rezerwacji i salda (domyślnie 30/10 s).

Seed nie czyści kolekcji: `$setOnInsert` uzupełnia tylko brakujące dane.
`waitlist-test` ma dwa wolne miejsca A1/A2 i cenę 45 zł. Do prób używaj osobnej
bazy, np. `teatr-demo`; nie uruchamiaj seeda na wspólnej bazie bez uzgodnienia.

Polling jest co 5 s po zakończeniu poprzedniego odczytu, z timeoutem 10 s.
Nie nakłada zapytań; ignoruje odpowiedź GET zakończoną po wypisaniu. Przy awarii
nie prezentuje starej pozycji jako aktualnej. Link do biletu pojawia się dopiero
po odczycie rezerwacji `paid` z kodem. Licznik oferty używa terminu serwera;
po zerze znika link do rozpoczęcia płatności. Backend nadal rozstrzyga ważność.

## Granica integracji z B (Szymon)

Typ `WaitlistEntry` w `lib/schemas.ts` (alias `WaitlistOffer` w module poczty)
opisuje dokument `waitlist`:
`_id: ObjectId`, `eventId: string`, `email`, `customerName`, `joinedAt: Date`,
`status`. Przy ofercie B zapisuje `reservationId: string`,
`offerExpiresAt: Date` oraz nowe `mail: { status: "pending" }`.

Rezerwacja musi istnieć, mieć ten sam event i e-mail, status `held`, a jej
`expiresAt` musi być równy `offerExpiresAt`. C czyta dane z MongoDB i zapisuje
wyłącznie `mail.*`; nie przydziela miejsc, nie nalicza punktów i nie zmienia
ważności oferty. B odpowiada za transakcje, indeksy oraz atomowe przejścia
`offered → done/missed/left`.

`advanceWaitlist(eventId)` najpierw rozlicza wygasłe oferty i przydziela wolne
miejsca w transakcjach, a **po ich zatwierdzeniu** wywołuje
`sendPendingOfferMails(eventId)`. Batch obsługuje najwyżej trzy wiadomości
kolejno, po maksymalnie 5 s wysyłki każda. Błąd wysyłki zostawia zapis do
ponowienia, nie cofa przydziału. Wyzwalacze są już podłączone do odczytu
wydarzenia, rezerwacji i obsługi spóźnionej płatności w webhooku Stripe.
Endpointy A oraz strona widowni również wywołują `advanceWaitlistQuietly(eventId)`.

### Handler webhooka

`createResendWebhookHandler({ markOfferMissed })` w
`lib/server/resend-webhook.ts` zwraca handler POST. Route
`app/api/webhooks/resend/route.ts` montuje go w runtime Node.js z prawdziwym
`markOfferMissed` z `lib/waitlist-queue.ts`.

Wymagania wobec `markOfferMissed(waitlistId)`:

- atomowo sprawdza, że aktualna oferta jest nieopłacona; współbieżna płatność
  i ponowiony bounce nie mogą odebrać biletu ani przydzielić miejsca dwa razy;
- przejście do `missed` i przydział następnej osobie są idempotentne; powtórne
  wywołanie także domyka pracę przerwaną awarią;
- rzuca błąd, jeśli operacja nie została trwale zakończona; wtedy webhook oddaje
  500, a Resend może ponowić. Po sukcesie C uruchamia batch poczty następnych ofert.

Handler weryfikuje surowe body, HMAC SHA-256 Svix, podpis w stałym czasie i czas
żądania z tolerancją 5 minut. Brak/niepoprawny podpis to 400, brak sekretu 503.
Zdarzenie `email.delivered` ustawia wyłącznie stan doręczenia; `email.bounced`
wywołuje B tylko dla aktualnej, niewygasłej i nieopłaconej oferty.
Nieznany `messageId` i inne typy zdarzeń dostają 200 bez zmian. Spóźniony bounce
nie unieważnia biletu. Testy integracyjne wywołują zamontowany route i backend B
na MongoDB, w tym równoległe duplikaty oraz wyścig z warunkowym zapisem biletu.
Osobne testy fabryki używają zaślepki B do odtwarzania awarii zależności.

## Wysyłka i ponowienia

`RESEND_API_KEY`, `RESEND_FROM`, `RESEND_MODE` i `APP_URL` są wspólne z etapem III.
Webhook dodatkowo wymaga `RESEND_WEBHOOK_SECRET` z panelu Resend. Bez trybu `live`
wysyłka dopuszcza tylko `delivered[+etykieta]@resend.dev` i
`bounced[+etykieta]@resend.dev`. Testy automatyczne zawsze mockują usługę.

Klucz `offer-<waitlistId>-<reservationId>` i dokładna treść żądania są utrwalane
przed pierwszym POST. Atomowy zapis przejmuje wysyłkę na 30 s. Po timeout lub
utracie zapisu odpowiedzi kolejna próba używa tego samego klucza i body.
Obowiązuje maksymalnie 5 prób, okno 23 h oraz wcześniejszy koniec ważności oferty.
Nie wolno ręcznie zerować stanu poczty, bo usunęłoby to ochronę przed duplikatem.

| Sytuacja                 | Zachowanie C                                                             | Zachowanie podłączonego B           |
| ------------------------ | ------------------------------------------------------------------------ | ----------------------------------- |
| Przyjęcie przez Resend   | `sent`, `messageId`, `acceptedAt`; nie oznacza doręczenia                | Brak zmiany oferty                  |
| Timeout / 5xx            | `failed`, `lastError`, ponowienie po 5/10/20/40 s                        | Wyzwalacze ponowień                 |
| 429                      | Uwzględnia `Retry-After`; samo sprawdzanie nie przesuwa cooldown         | Nie przedłużać oferty               |
| Stałe 4xx lub limit prób | `failed`, `retryable: false` albo wyczerpany limit; brak dalszej wysyłki | Wygasić ofertę po jej terminie      |
| Bounce                   | `bounced`; wywołanie B dla aktualnej nieopłaconej oferty                 | `markOfferMissed` i następna oferta |
| Brak webhooka            | `sent` pozostaje przyjęciem, nie deklaruje doręczenia                    | Oferta wygasa niezależnie od poczty |

Brak klucza/niepoprawny odbiorca testowy pomija wysyłkę. B nie może uzależniać
wygaszenia oferty od jakiegokolwiek stanu `mail`. Wczesny webhook przed utrwaleniem
`messageId` jest traktowany jako nieznany; mechanizm wygaśnięcia B pozostaje
konieczny także wtedy.

## Weryfikacja i pozostała praca

Testy: `waitlist-api.test.ts`, `waitlist-payment-integration.test.ts`,
`waitlist-frontend.test.ts`, `offer-email.test.ts`,
`offer-mail-retry.test.ts`, `resend-offer-webhook.test.ts`,
`resend-queue-integration.test.ts`. Obejmują treść i strefę
czasową maila, 10 równoległych prób, timeout po przyjęciu wiadomości, niezmienność
klucza/body, 429/5xx/4xx, podpis Svix, powtórzone i spóźnione zdarzenie oraz
ochronę opłaconego biletu. Integracja C ↔ B sprawdza rzeczywiste przesunięcie
kolejki i wysyłkę dla następnej osoby, wyzwalacze ponowień z zachowaniem klucza
i treści, wygaśnięcie przy stałym 403 lub braku webhooka oraz awarię poczty
następnej osoby. MongoDB to izolowana baza testowa; HTTP Resenda jest mockowane.

API A sprawdzono z MongoDB: 20 równoległych zapisów, normalizacja, pozycje,
ponowienia, wypisanie w wyścigu z ofertą, limit IP, walidacja planu i seed.
Test integracyjny przechodzi przez zapis → ofertę → checkout z 0/1000 pkt →
podpisany webhook Stripe → `done` i jeden kod biletu. Spóźniona płatność po
przejęciu miejsca zwraca kartę i punkty bez naruszenia nowej oferty.
Stripe, Voucherify i HTTP Resenda w testach automatycznych są mockowane.

Do weryfikacji na środowisku zespołu pozostaje:

1. Konfiguracja `RESEND_API_KEY`, `RESEND_FROM`, `APP_URL` i
   `RESEND_WEBHOOK_SECRET` w środowisku testowym i Vercelu. Adres webhooka:
   `${APP_URL}/api/webhooks/resend`, zdarzenia `email.sent`, `email.delivered`,
   `email.bounced`. Brak sekretu daje 503; niepoprawny podpis daje 400.
2. Rzeczywisty `bounced+oferta@resend.dev` z callbackiem do publicznego endpointu,
   potwierdzenie następnej oferty oraz płatność testowa kartą i punktami.
   Próba `delivered@resend.dev` już potwierdziła przyjęcie pojedynczego maila,
   poprawny link/termin i `already-sent` przy ponowieniu; nie potwierdza callbacku.

Specyfikacje dostawców:
[weryfikacja Svix](https://docs.svix.com/receiving/verifying-payloads/how-manual),
[weryfikacja Resend](https://resend.com/docs/webhooks/verify-webhooks-requests),
[typy zdarzeń](https://resend.com/docs/webhooks/event-types),
[idempotencja Resend — 24 h](https://resend.com/docs/dashboard/emails/idempotency-keys).
