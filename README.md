# 🎭 Kasa biletowa teatru

Projekt zespołowy z przedmiotu **Projektowanie i Architektura Systemów**.
Klient wybiera spektakl i miejsce, rezerwuje je na 15 minut, a potem kupuje bilet i dostaje kod.
Etap I działa bez płatności online, Etap II dodaje płatności **Stripe Checkout** (tryb testowy).

## Zespół

| Osoba      | Zakres                                                                          |
| ---------- | ------------------------------------------------------------------------------- |
| **Szymon** | kontrakt wewnętrzny, setup, baza, rezerwacja i zakup (backend)                  |
| **Olek**   | dane przykładowe, repertuar, plan widowni, ekran biletu                         |
| **Paweł**  | lista spektakli (backend), walidacja, formularz z licznikiem, integracja, testy |

Zadania: Trello → workspace **BiletowyProjekt**, tablica **Taski**.

## Stack

| Co          | Czym                                                                |
| ----------- | ------------------------------------------------------------------- |
| Front + API | **Next.js** (App Router) + **TypeScript**                           |
| Baza danych | **MongoDB Atlas** (darmowy klaster) + oficjalny sterownik `mongodb` |
| Wygląd      | **Tailwind CSS**                                                    |
| Walidacja   | **Zod**                                                             |
| Testy       | **Vitest**                                                          |
| Jakość kodu | **ESLint + Prettier**                                               |
| Paczki      | **pnpm**                                                            |
| Hosting     | **Vercel**                                                          |
| Płatności   | **Stripe Checkout** (tryb testowy) + paczka `stripe`                |

Wszystko jest w **jednym projekcie i jednym repo**. Front i backend (`app/api`) działają razem w Next.js.

## Struktura projektu

```
teatr-kasa/
├── app/
│   ├── page.tsx                  # repertuar
│   ├── spektakl/[id]/page.tsx    # plan widowni
│   ├── rezerwacja/[id]/page.tsx  # licznik + zakup
│   ├── bilet/[code]/page.tsx     # bilet
│   └── api/
│       ├── events/route.ts                       # GET /api/events
│       ├── events/[id]/route.ts                  # GET /api/events/:id
│       ├── reservations/route.ts                 # POST /api/reservations
│       └── reservations/[id]/purchase/route.ts   # POST /api/reservations/:id/purchase
├── components/                   # komponenty UI
├── lib/
│   ├── db.ts                     # połączenie z MongoDB
│   ├── schemas.ts                # schematy Zod + typy
│   ├── errors.ts                 # kody i format błędów
│   ├── reservation.ts            # zasady ważności rezerwacji
│   └── stubs.ts                  # zaślepki danych (do usunięcia po podpięciu bazy)
├── scripts/
│   └── setup-db.ts               # indeksy + dane przykładowe
├── tests/                        # testy API (Vitest)
├── .github/workflows/ci.yml      # CI: lint, formatowanie, testy, build
├── .env.example
└── pnpm-lock.yaml
```

## Pierwsze uruchomienie

### 1. pnpm (raz na komputer)

```bash
corepack enable
pnpm -v
```

> ⚠️ **Używamy tylko pnpm.** Nie uruchamiamy `npm install` ani `yarn`.
> Commitujemy `pnpm-lock.yaml`, nie commitujemy `package-lock.json`.

### 2. Projekt

```bash
git clone <url-repo>
cd teatr-kasa
pnpm install
cp .env.example .env      # wklej MONGODB_URI od Szymona
pnpm dev                  # http://localhost:3000
```

Baza jest **wspólna, w chmurze (Atlas)** — nie trzeba niczego instalować lokalnie.

### Komendy

| Komenda             | Co robi                                  |
| ------------------- | ---------------------------------------- |
| `pnpm dev`          | uruchamia aplikację                      |
| `pnpm build`        | buduje wersję produkcyjną                |
| `pnpm lint`         | sprawdza kod                             |
| `pnpm format`       | formatuje kod (Prettier)                 |
| `pnpm test`         | testy API                                |
| `pnpm db:setup`     | tworzy indeksy i wgrywa dane przykładowe |
| `pnpm add <paczka>` | dodaje zależność                         |

> ⚠️ `pnpm db:setup` usuwa wszystkie dokumenty z kolekcji `events` i `reservations` w bazie wskazanej przez `MONGODB_DB`, a następnie wgrywa dane przykładowe. Na wspólnej bazie `teatr` może go uruchamiać tylko osoba odpowiedzialna za setup (Szymon). Do własnych prób używaj `MONGODB_DB=teatr-test`.

## Zmienne środowiskowe

| Zmienna                   | Opis                                                       |
| ------------------------- | ---------------------------------------------------------- |
| `MONGODB_URI`             | adres klastra Atlas (z hasłem)                             |
| `MONGODB_DB`              | wspólna baza aplikacji: `teatr`                            |
| `MONGODB_DB_TEST`         | baza dla `pnpm test`: `teatr-test` (domyślnie)             |
| `RESERVATION_TTL_MINUTES` | czas ważności rezerwacji w minutach (15)                   |
| `RESERVATION_RATE_LIMIT`  | rezerwacje z 1 IP na 10 s, potem 429 (30)                  |
| `STRIPE_SECRET_KEY`       | klucz testowy Stripe `sk_test_…`                           |
| `STRIPE_WEBHOOK_SECRET`   | sekret webhooka `whsec_…`                                  |
| `APP_URL`                 | adres aplikacji, np. `http://localhost:3000`               |
| `VOUCHERIFY_APP_ID`       | Voucherify: Application ID (Sandbox)                       |
| `VOUCHERIFY_SECRET_KEY`   | Voucherify: Secret Key (Sandbox)                           |
| `VOUCHERIFY_CAMPAIGN_ID`  | id kampanii lojalnościowej `camp_…`                        |
| `VOUCHERIFY_API_URL`      | adres API (domyślnie `https://api.voucherify.io`)          |
| `RESEND_API_KEY`          | klucz API Resenda (`re_…`), przekazujemy prywatnie         |
| `RESEND_FROM`             | nadawca, bez domeny: `Kasa teatru <onboarding@resend.dev>` |
| `RESEND_MODE`             | `test` = tylko adresy `…@resend.dev`                       |
| `RESEND_WEBHOOK_SECRET`   | sekret podpisu webhooka Resenda (`whsec_…`)                |
| `PARTNER_RATE_LIMIT`      | żądania na klucz partnera na minutę, API + MCP (60)        |
| `CRON_SECRET`             | sekret Vercel Cron (`/api/cron/partner-events`)            |

- Pliku `.env` **nie commitujemy**. Adres bazy przekazujemy sobie prywatnie.
- Nowa zmienna = wpis w `.env.example`.
- `pnpm test` zawsze działa na bazie z `MONGODB_DB_TEST`, żeby nie czyścić danych reszcie zespołu. Jeśli wskazuje tę samą bazę co `MONGODB_DB`, testy w ogóle nie ruszą.
- Wygaśnięcie testujemy, przestawiając `expiresAt` w bazie, a nie czekając na upływ czasu.
- `pnpm db:setup` na wspólnej bazie uruchamia tylko **Szymon**.

## Baza danych

| Kolekcja            | Pola                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `events`            | `_id`, `title`, `date`, `time`, `stage`                                                                                                     |
| `reservations`      | `_id`, `eventId`, `seatId`, `customerName`, `email`, `status` (`held` / `purchased`), `expiresAt`, `code`                                   |
| `loyaltyAccounts`   | `_id` (e-mail), `cardCode`, `createdAt`, `joinedAt`                                                                                         |
| `loyaltyOperations` | `_id` (id operacji), `email`, `cardCode`, `points`, `reason`, `status` (`pending` / `applying` / `unknown` / `done` / `failed`), `attempts` |

**Indeksy** (tworzone przez `pnpm db:setup`):

- `reservations`: unikalny `{ eventId: 1, seatId: 1 }` — jedno miejsce, jedna rezerwacja
- `reservations`: unikalny `{ code: 1 }` (tylko dla kupionych)

## Kontrakt API

Wspólny dla wszystkich zespołów — **nie zmieniamy nazw endpointów ani pól**.

| Endpoint                              | Wysyłamy                                   | Dostajemy                      |
| ------------------------------------- | ------------------------------------------ | ------------------------------ |
| `GET /api/events`                     | —                                          | lista spektakli                |
| `GET /api/events/:id`                 | —                                          | `{ event, takenSeats }`        |
| `POST /api/reservations`              | `{ eventId, seatId, customerName, email }` | `{ reservationId, expiresAt }` |
| `POST /api/reservations/:id/purchase` | —                                          | `{ code }` albo odmowa         |

- `takenSeats` = miejsca kupione + miejsca z ważną rezerwacją
- `seatId` = rząd + numer, np. `"F7"` (rzędy A–H, miejsca 1–10)

**Błędy:** `{ "error": "opis", "code": "SEAT_TAKEN" }`

| Kod | Kiedy                       |
| --- | --------------------------- |
| 400 | błędne dane (walidacja Zod) |
| 404 | brak spektaklu / rezerwacji |
| 409 | miejsce zajęte              |
| 410 | rezerwacja wygasła          |

## Zasady systemu

1. Jedno miejsce = najwyżej jedna aktywna rezerwacja albo bilet.
2. Bilet powstaje tylko z ważnej rezerwacji.
3. Jedna rezerwacja = jeden bilet.
4. Wygasła rezerwacja nie blokuje miejsca.
5. Czas ważności liczy serwer, nie przeglądarka.

Pilnuje ich **baza**, a nie same `if`-y w kodzie:

| Zasada                        | Jak                                                                     |
| ----------------------------- | ----------------------------------------------------------------------- |
| Podwójna rezerwacja           | unikalny indeks + transakcja (usuń wygasłą → wstaw nową)                |
| Zakup tylko ważnej rezerwacji | `findOneAndUpdate({ _id, status: "held", expiresAt: { $gt: now } }, …)` |
| Podwójny zakup                | ponowienie zwraca ten sam kod                                           |
| Błędne dane                   | schematy Zod w każdym POST                                              |

**Dlaczego unikalny indeks wystarczy na podwójną rezerwację:** nie sprawdzamy w kodzie, czy miejsce jest wolne. Od razu próbujemy zapisać rezerwację, a MongoDB przy indeksie unikalnym `{ eventId, seatId }` przepuści tylko jeden dokument dla danego miejsca, nawet gdy 20 requestów przyjdzie w tej samej milisekundzie. Pozostałe dostają błąd duplikatu `E11000`, który zamieniamy na `409 SEAT_TAKEN`. Transakcja jest potrzebna tylko po to, żeby usunąć wygasłą rezerwację tego miejsca i wstawić nową jako jedną niepodzielną operację.

## Praca z repozytorium

### Gałęzie

- `main` — zawsze działająca wersja, **zmiany tylko przez Pull Request**. Nie commitujemy na nim bezpośrednio, GitHub i tak odrzuci push.
- jedna karta z Trello = jedna gałąź z aktualnego `main`
- gałąź żyje krótko: od wzięcia karty do merge, najlepiej 1–3 dni. Duża karta → kilka mniejszych PR-ów.

**Nazwa gałęzi:** `prefiks/krotki-opis`

| Prefiks  | Kiedy                                            | Przykład                     |
| -------- | ------------------------------------------------ | ---------------------------- |
| `feat/`  | nowa funkcja lub ekran                           | `feat/plan-widowni`          |
| `fix/`   | poprawka błędu                                   | `fix/licznik-po-odswiezeniu` |
| `test/`  | same testy                                       | `test/kontrakt-api`          |
| `docs/`  | tylko dokumentacja (`README.md`, `CLAUDE.md`)    | `docs/przeplyw-ekranow`      |
| `chore/` | konfiguracja, paczki, CI, porządki — bez funkcji | `chore/setup`                |

- małe litery, słowa oddzielone `-`, **bez polskich znaków** i spacji (`plan-widowni`, nie `Plan_Widowni` ani `plan-widowni-ąę`)
- 2–4 słowa, które mówią, co robi gałąź; bez imion i dat
- poprawka do już zmergowanej karty = **nowa gałąź** `fix/...`, nie wracamy do starej

| Szymon                     | Olek                | Paweł                       |
| -------------------------- | ------------------- | --------------------------- |
| `feat/kontrakt-wewnetrzny` | `feat/seed`         | `feat/api-events`           |
| `chore/setup`              | `feat/repertuar`    | `feat/walidacja`            |
| `feat/wygasanie`           | `feat/plan-widowni` | `feat/formularz-rezerwacji` |
| `feat/api-rezerwacja`      | `feat/ekran-biletu` | `feat/integracja`           |
| `feat/podwojna-rezerwacja` |                     | `test/kontrakt-api`         |
| `feat/api-zakup`           |                     |                             |

### Commity

```
feat: dodaj endpoint rezerwacji
fix: blokuj przycisk zakupu w trakcie wysyłania
```

- ten sam prefiks co gałąź, opis po polsku, w trybie rozkazującym („dodaj”, „popraw”, nie „dodałem”)
- commituj często, małymi krokami — przy Squash and merge i tak powstanie jeden commit na `main`

### Krok po kroku

```bash
git switch main && git pull
git switch -c feat/plan-widowni
# ...praca...
git add . && git commit -m "feat: plan widowni"
git pull origin main          # zaciągnij zmiany innych
pnpm install                  # jeśli zmienił się pnpm-lock.yaml
git push -u origin feat/plan-widowni
# otwórz Pull Request na GitHubie
```

### Pull Request

**Kiedy otworzyć:**

- gdy karta jest skończona → zwykły PR, karta w Trello na `Review`
- gdy chcesz wcześnie pokazać kierunek → **Draft PR** (strzałka przy „Create pull request” → „Create draft pull request”). Draftu nie da się zmergować; po skończeniu klikasz **Ready for review**.

**Tytuł i opis:**

- tytuł jak commit: `feat: plan widowni`
- w opisie: link do karty Trello, co zmienione, jak sprawdzić (np. „wejdź na `/spektakl/dziady`, kliknij F7 → 409”)
- po prawej **Reviewers** — wybierz osobę, żeby dostała powiadomienie

**Wymagania do merge** (pilnuje ich ruleset na `main`):

- **1 approve** od innej osoby z zespołu — swojego PR nie zatwierdzisz
- CI (`lint, format, test, build`) musi być zielone
- zmiany w `lib/db.ts`, `lib/schemas.ts`, `scripts/` i kontrakcie API — review **Szymona**
- nowa paczka = zmieniony `pnpm-lock.yaml` w tym samym PR
- Vercel automatycznie tworzy podgląd PR — sprawdź, czy działa

**Review:**

- recenzent: **Files changed** → komentarze przy liniach → **Review changes** → `Approve` albo `Request changes`
- autor poprawia **w tej samej gałęzi** (`git commit` + `git push`) — nowe commity same trafiają do PR, nowego PR nie otwieramy
- po poprawkach: odpowiedz na komentarze, kliknij **Resolve conversation** i ponownie poproś o review (ikona 🔄 przy recenzencie)
- review w ciągu doby — nie blokujemy innych

**Konflikty / „This branch is out-of-date”:**

```bash
git switch feat/plan-widowni
git pull origin main          # rozwiąż konflikty w edytorze, jeśli są
pnpm install                  # jeśli zmienił się pnpm-lock.yaml
git add . && git commit       # tylko gdy były konflikty
git push
```

Bez konfliktów wystarczy przycisk **Update branch** w PR.

**Merge:**

- robi go **autor PR** po approve i zielonym CI
- zawsze **Squash and merge** — na `main` ląduje jeden commit z tytułem PR
- karta w Trello → `Done`

**Kiedy zamknąć PR bez merge (Close pull request):** zmiana okazała się niepotrzebna, kierunek się zmienił albo PR zastępuje inny — wtedy w komentarzu napisz dlaczego i podlinkuj nowy PR.

### Usuwanie gałęzi

Gałąź usuwamy **zaraz po merge** — jest już w `main`, a stara gałąź tylko myli.

- na GitHubie: przycisk **Delete branch** pod zmergowanym PR
- lokalnie:

```bash
git switch main && git pull
git branch -d feat/plan-widowni   # -d odmówi, jeśli coś nie jest zmergowane
git fetch --prune                 # usuwa lokalne odnośniki do skasowanych gałęzi zdalnych
```

Po Squash and merge `git branch -d` może zgłosić, że gałąź „nie jest w pełni zmergowana” (bo na `main` jest nowy, spłaszczony commit). Jeśli PR na GitHubie ma status **Merged**, usuń ją przez `git branch -D`.

Nie usuwamy `main` i gałęzi z otwartym PR.

## Płatności (Etap II)

Klient płaci na stronie **Stripe Checkout**. Rezerwacja staje się opłacona dopiero po webhooku `checkout.session.completed` z poprawnym podpisem. Powrót na `success_url` niczego nie dowodzi.

| Endpoint                              | Co robi                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| `POST /api/reservations/:id/checkout` | tworzy sesję Checkout z kwotą `amount` z bazy → `{ url }`; 404 / 409 / 410 / 503 |
| `GET /api/reservations/:id`           | `{ status: "held" \| "paid" \| "expired", amount, expiresAt, code? }`            |
| `POST /api/webhooks/stripe`           | potwierdza płatność: `held` → `purchased` + kod biletu                           |

Lekcja E02 (idempotencja): webhook zmienia status jednym warunkowym zapisem `status: "held"` → `"purchased"`, więc to samo zdarzenie dostarczone 2, 5 czy 10 razy — także równolegle — daje jeden bilet z tym samym kodem.

Klient, który zapłacił, dostaje bilet albo zwrot: płatność po wygaśnięciu rezerwacji daje bilet, dopóki nikt nie przejął miejsca (inaczej zwrot), a druga opłacona sesja za tę samą rezerwację kończy się zwrotem.

### Stripe lokalnie

1. W panelu Stripe przełącz się na **tryb testowy** i skopiuj `sk_test_…` do `STRIPE_SECRET_KEY` w `.env` (klucz dostajesz od Pawła prywatnie).
2. Zainstaluj [Stripe CLI](https://docs.stripe.com/stripe-cli), zaloguj się (`stripe login`) i przekieruj webhooki na lokalny serwer:

   ```bash
   stripe listen --forward-to localhost:3000/api/webhooks/stripe
   ```

3. CLI wypisze `whsec_…` — wklej go do `STRIPE_WEBHOOK_SECRET` i uruchom ponownie `pnpm dev`.
4. Ręczne zdarzenie testowe: `stripe trigger checkout.session.completed`. Taka sesja nie ma id naszej rezerwacji, więc webhook odpowie 200 i zleci zwrot (widać go w panelu Stripe).

Na Vercelu webhook jest ustawiony w panelu Stripe (test) na `https://<adres-vercela>/api/webhooks/stripe` ze zdarzeniami `checkout.session.completed` i `checkout.session.expired` (Etap III: zwrot punktów z porzuconych płatności), a jego sekret jest w zmiennych Vercela.

### Karty testowe

| Karta                 | Wynik            |
| --------------------- | ---------------- |
| `4242 4242 4242 4242` | płatność udana   |
| `4000 0000 0000 0002` | odmowa           |
| `4000 0025 0000 3155` | wymaga 3D Secure |

Dowolna przyszła data ważności, dowolny CVC i kod pocztowy.

### Zagrożenia Etapu II

- **Stripe nie odpowiada:** klient Stripe ma timeout 8 s i jedno ponowienie. Awaria daje `503 PAYMENT_UNAVAILABLE` z `Retry-After` zamiast 500, a rezerwacja zostaje ważna, więc klient może zapłacić ponownie (lekcja E04).
- **Podwójna płatność:** nowe „Zapłać” wygasza poprzednią sesję Checkout tej rezerwacji, więc naraz da się opłacić tylko jedną.

> ⚠️ Po zmianie modelu danych (Etap II) trzeba ponownie uruchomić `pnpm db:setup` na `teatr-test` (każdy u siebie) i na `teatr` (lider), żeby spektakle miały `price`.

## Punkty lojalnościowe (Etap III)

Saldo punktów trzyma **Voucherify** (kampania lojalnościowa, klient identyfikowany e-mailem) — to jedyne źródło prawdy, bo klient może zbierać punkty także w innych kanałach. Nasza baza trzyma powiązanie e-mail → karta z krótką kopią ostatniego salda (`loyaltyAccounts`) i rejestr zmian salda (`loyaltyOperations`). Adapter: `lib/voucherify.ts` (zwykły `fetch`, timeout 5 s, klucze tylko na serwerze).

| Endpoint                   | Co robi                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `GET /api/loyalty?email=…` | `{ email, points }`; nowy klient dostaje 1000 punktów; 400 zły e-mail; 429 limit; 503 awaria |

- E-mail normalizujemy (`trim` + małe litery), więc `Jan@X.pl` i `jan@x.pl` to jedno konto.
- Bonus 1000 punktów to operacja o stałym id `bonus:<email>` w `loyaltyOperations`: powstaje raz (unikalne `_id`), a wykonuje ją tylko ten, kto warunkowym zapisem zmieni `pending` → `applying`. Kolejne odczyty nie przyznają go drugi raz.
- Voucherify nie ma kluczy idempotencji, dlatego każda zmiana salda ma `source_id` = id naszej operacji.
- Awaria Voucherify (timeout, limit, 5xx, brak kluczy) → `503 LOYALTY_UNAVAILABLE` z `Retry-After`. Nigdy nie pokazujemy salda 0 zamiast błędu.
- **Punkty za zakup:** webhook Stripe w tym samym warunkowym zapisie `held` → `purchased` zapisuje `cardAmount` (kwota zapłacona kartą w opłaconej sesji, `amount_total` z podpisanego zdarzenia) i `pointsEarned = floor(cardAmount / 100) * 10`. Punkty od części opłaconej punktami się nie należą. Potem dopisuje je w Voucherify jako operację `earn:<reservationId>` (najwyżej raz) i ustawia `pointsEarnedStatus: "done"`. Awaria Voucherify nie zabiera biletu: nagroda zostaje `pending`, a ponowiony webhook ją dokańcza.
- **Ponowienia i równoległość:** każda zmiana salda (bonus, nagroda, potrącenie, zwrot) to operacja w `loyaltyOperations` ze stałym id, wykonywana najwyżej raz. Stany: `pending` (na pewno nie wykonana) → `applying` (ktoś ją wykonuje, lease 30 s) → `done`. Timeout albo 5xx daje `unknown`: zmiana mogła przejść, więc nie powtarzamy jej w ciemno. Po 60 s (zmiany salda w Voucherify są asynchroniczne) sprawdzamy historię karty po `source_id` i dopiero wtedy kończymy albo wykonujemy. Odrzucona przez Voucherify → `failed`.
- **Wydawanie punktów** (`lib/loyalty-spend.ts`, dla checkoutu z punktami): `spendLoyaltyPoints({ email, reservationId, attempt, points })` — operacja `redeem:<reservationId>:<attempt>`, więc powtórzony checkout potrąca raz. Wydawanie jednego klienta idzie po kolei (blokada na koncie), a saldo z Voucherify jest sprawdzane tuż przed potrąceniem. Saldo może się zmienić także poza aplikacją: gdy po potrąceniu wyjdzie ujemne, punkty wracają, a klient dostaje odmowę (`InsufficientPointsError`). `returnSpentPoints({ reservationId, attempt })` oddaje punkty po nieukończonej płatności albo anuluje potrącenie, które jeszcze się nie wykonało.
- Testy zawsze na atrapie (`tests/fixtures/fake-voucherify.ts`) — Sandbox ma limit 100 wywołań API na godzinę.

### Płatność punktami (karta B)

`POST /api/reservations/:id/checkout` przyjmuje opcjonalne `{ points }` (1 punkt = 1 grosz, najwyżej połowa ceny). Brak body działa jak w Etapie II.

1. Walidacja: całkowite, ≥ 0, ≤ `floor(amount / 2)` → inaczej `400`. Kwota i e-mail zawsze z rezerwacji.
2. Saldo z Voucherify tuż przed potrąceniem: za mało → `409 INSUFFICIENT_POINTS`, awaria → `503 LOYALTY_UNAVAILABLE`.
3. Potrącenie (`redeem:<rezerwacja>:<próba>`), potem sesja Stripe na `amount - points`. Przykład: 60 zł i 1000 pkt → Stripe pobiera 50 zł, po zapłacie +500 pkt, saldo nowego klienta 1000 → 0 → 500.
4. Webhook zapisuje przy bilecie `pointsUsed`, `cardAmount`, `pointsEarned`; widać je w `GET /api/reservations/:id`.

Każda próba z punktami jest w kolekcji `checkoutAttempts` (`spending` → `open` → `paid` albo → `returning` → `returned`).

### Zagrożenie: punkty pobrane, ale płatność nieukończona

Voucherify i Stripe nie mają wspólnej transakcji, więc punkty schodzą przed płatnością. Klient nie może ich stracić za nieukończony zakup:

| Sytuacja                                    | Co się dzieje                                                                                                                                 |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Stripe nie utworzył sesji                   | punkty wracają od razu, `503 PAYMENT_UNAVAILABLE`                                                                                             |
| Klient wrócił ze Stripe'a i płaci ponownie  | stara sesja jest wygaszana; po potwierdzeniu wygaszenia punkty wracają przed nowym potrąceniem                                                |
| Klient porzucił płatność                    | po 30 min `checkout.session.expired` → punkty wracają (raz, także przy ponowieniach)                                                          |
| Rezerwacja wygasła bez zapłaty              | punkty wracają przy najbliższym odczycie salda, webhooku albo skrypcie (`releaseSpendIfUnused`); spóźniona płatność → zwrot `points_released` |
| Stara sesja nie dała się wygasić (opłacona) | punkty zostają; webhook: bilet albo zwrot pieniędzy **i** punktów                                                                             |
| Druga opłacona sesja / miejsce przejęte     | zwrot pieniędzy (Etap II) + zwrot punktów tej próby                                                                                           |
| Płatność próby, której punkty już oddano    | zwrot pieniędzy `points_returned`, bez biletu                                                                                                 |
| Voucherify padł przy zwrocie                | próba `returning`, webhook 500 (Stripe ponowi), `pnpm loyalty:pending --finish`                                                               |
| Proces padł w trakcie checkoutu             | próba `spending`; skrypt oddaje punkty po czasie życia sesji (+5 min)                                                                         |

Nagroda za zakup nie wymaga cofania przy zwrotach: zwracamy tylko płatności, które nie dały biletu, a nagroda powstaje wyłącznie z biletem. Ręczny zwrot biletu w panelu Stripe nie cofa punktów automatycznie — trzeba je skorygować w panelu Voucherify.

> ⚠️ Webhook w panelu Stripe (i `stripe listen`) musi wysyłać **także** `checkout.session.expired` — bez tego punkty z porzuconych płatności wróci dopiero `pnpm loyalty:pending --finish`.

### Awarie Voucherify i zaległe operacje

Lekcja E04: awaria programu lojalnościowego nie może dać fałszywego salda ani zgubić rozliczenia zakupu.

- **Timeouty i limit:** każde zapytanie ma timeout 5 s. Odczyt (saldo, historia karty) ponawiamy raz po krótkiej przerwie albo po krótkim `Retry-After`. Zmian salda nie ponawiamy w adapterze nigdy, bo ich wynik rozstrzyga rejestr operacji. Po `429` nie pytamy Voucherify, dopóki limit nie minie (`Retry-After` / `X-Rate-Limit-Retry`, domyślnie 30 s), żeby go nie przedłużać.
- **Saldo:** błąd odczytu → `503 LOYALTY_UNAVAILABLE`, nigdy `0` ani nowy bonus. Bez potwierdzonego salda płatność punktami nie rusza.
- **Zalew odczytów salda (III.A3):** `GET /api/loyalty` ma własny limit na IP — `LOYALTY_RATE_LIMIT` (domyślnie 10) odczytów w oknie 10 s, licznik w bazie jak przy rezerwacjach (`takeLoyaltySlot` w `lib/rate-limit.ts`). Ponad limit → `429 RATE_LIMITED` z `Retry-After`. Do tego saldo ma krótką kopię w `loyaltyAccounts` (`LOYALTY_BALANCE_CACHE_SECONDS`, domyślnie 15 s), więc klient odpytujący saldo w pętli nie zużyje limitu Voucherify innym klientom. Każda zmiana salda przez aplikację od razu unieważnia kopię (`balanceVersion` + warunkowy zapis odczytu), a płatność punktami zawsze sprawdza saldo w samym Voucherify.
- **Bez harmonogramu (III.A2, III.B3, III.B4):** Vercel Cron na darmowym planie działa raz dziennie, więc zaległe rozliczenia klienta dokańcza `GET /api/loyalty` tuż przed odczytem salda (`settleCustomerLoyalty`, najwyżej 3 pozycje): nagrodę za zakup po awarii Voucherify i zwrot punktów wydanych na rezerwację, która wygasła albo zniknęła. Gdy nic nie zalega, to tylko kilka odczytów z bazy. Błąd przy dokańczaniu nie blokuje odczytu salda.
- **Zwrot punktów z nieopłaconej rezerwacji** (`releaseSpendIfUnused` w `lib/loyalty-spend.ts`): wykonane potrącenie `redeem:<rezerwacja>:<próba>` wraca, gdy rezerwacji nie ma (miejsce przejął ktoś inny) albo wygasła. Wygasłą `held` najpierw oznaczamy warunkowym zapisem `pointsReleasedAt`, a webhook zamienia w bilet tylko `held` bez tego znacznika. Dlatego spóźniona płatność kończy się albo biletem (punkty zostają wydane), albo zwrotem pieniędzy (`points_released`) i punktów. Nigdy nie ma i biletu ze zniżką, i punktów z powrotem. Webhook, który zwraca pieniądze (`reservation_gone`, `points_released`), od razu oddaje też punkty. Potrącenie opłaconej rezerwacji dostaje `keptAt` i nie jest więcej sprawdzane. Checkout z punktami musi wykonać potrącenie **przed** utworzeniem sesji Stripe (sesja jest na `amount - points`).
- **Bilet ważniejszy od punktów:** awaria przy nagrodzie po zapłacie zostawia bilet i `pointsEarnedStatus: "pending"`.

**Jak znaleźć i dokończyć zaległe operacje:**

```bash
pnpm loyalty:pending                          # lista: nagrody do dopisania, niedokończone i odrzucone operacje
pnpm loyalty:pending --finish                 # dokończ (bezpieczne do ponawiania, najwyżej 20 pozycji na raz)
pnpm loyalty:pending --finish --email=jan@example.com
```

- Dokańczanie jest bezpieczne, bo każda operacja ma stałe id i wykonuje się najwyżej raz. Operacje `unknown` są rozstrzygane po historii karty dopiero 60 s po niepewnej próbie.
- Skrypt dokańcza dopisania (`bonus:`, `earn:`) i zwroty (`return:`), a wykonane potrącenia z wygasłych albo przejętych rezerwacji zwraca. Niedokończonych potrąceń (`redeem:`) nie wykonuje, bo zabrałyby punkty za płatność, której klient mógł nie dokończyć. Rozstrzyga je ścieżka płatności (`returnSpentPoints`).
- Skrypt pokazuje i dokańcza też **płatności z punktami bez zapłaty ani zwrotu** (`checkoutAttempts`): `returning`, utknięte `spending` i `open` po czasie życia sesji — te ostatnie tylko, gdy Stripe potwierdzi, że sesja wygasła (potrzebny `STRIPE_SECRET_KEY`).
- Na limicie zapytań skrypt przerywa pracę. Uruchom go ponownie po czasie z komunikatu.
- Operacje `failed` (odrzucone przez Voucherify) wymagają ręcznego sprawdzenia w panelu Voucherify.

## Lista oczekujących (Etap IV)

Na wyprzedanym wydarzeniu klient zapisuje się na listę. Gdy miejsce się zwolni, pierwsza osoba z kolejki dostaje je jako **zwykłą rezerwację** (15 min, w trybie testowym 2 min) i mail z linkiem do zapłaty. Nie zapłaci albo mail nie dojdzie → miejsce dostaje następna osoba. Kontrakt wewnętrzny (kolekcja `waitlist`, statusy, sygnały między kartami): `CLAUDE.md`, sekcja „Etap IV”.

| Karta | Kto    | Co                                                                                            |
| ----- | ------ | --------------------------------------------------------------------------------------------- |
| A     | Paweł  | `waitlist-test`, `soldOut`, `POST /api/events/:id/waitlist`, `GET`/`DELETE /api/waitlist/:id` |
| B     | Szymon | `lib/waitlist-queue.ts`: oferta dla pierwszej osoby, wygasanie, bounce, wypisanie             |
| C     | Olek   | mail z ofertą (Resend), `POST /api/webhooks/resend`, front kolejki                            |

### Kolejka bez crona

Vercel Cron na darmowym planie uruchamia zadania **najwyżej raz dziennie**, więc kolejka nie może na nim polegać. Nikt też nie „budzi” serwera w chwili wygaśnięcia rezerwacji. Kolejkę przesuwa `advanceWaitlist(eventId)` wołane przy zwykłych żądaniach:

- `GET /api/events/:id` (otwarcie widowni) — przed policzeniem `takenSeats`,
- `POST /api/reservations`,
- webhook Stripe (spóźniona płatność ze zwrotem),
- endpointy listy (karta A): zapis, `GET` i `DELETE /api/waitlist/:id` — strona kolejki odpytuje stan co kilka sekund, więc osoba czekająca sama przesuwa kolejkę,
- webhook Resenda (`email.bounced` → `markOfferMissed`).

Jeden krok: przeterminowane oferty → `missed`, wolne miejsca → oferty dla kolejnych osób, zaległe maile → wysyłka (także te, których wysyłka w chwili oferty się nie udała). Bez aktywnych wpisów to jedno zapytanie. Najwyżej 3 oferty / maile na żądanie, a błąd kolejki trafia tylko do logów — żądanie klienta odpowiada normalnie.

**Kolejka stoi?**

```bash
pnpm waitlist:pending            # kolejki z aktywnymi wpisami: czekający, oferty, maile
pnpm waitlist:pending --finish   # przesuwa je teraz (bezpieczne do ponawiania)
pnpm waitlist:pending --event=waitlist-test
```

`maile zablokowane` = Resend odrzucił wiadomość na stałe albo skończyły się próby — sprawdź klucz i adres w panelu Resenda.

### Resend: webhook i konfiguracja

1. **Panel Resenda → Webhooks → Add endpoint:** `https://<adres-z-vercela>/api/webhooks/resend`, zdarzenia `email.sent`, `email.delivered`, `email.bounced`. Skopiuj **Signing secret** (`whsec_…`).
2. **Vercel → Settings → Environment Variables:** `RESEND_API_KEY`, `RESEND_FROM`, `RESEND_MODE=test`, `RESEND_WEBHOOK_SECRET`, `APP_URL` (adres z Vercela) i `RESERVATION_TTL_MINUTES=2` (tryb testowy). Klucze przekazujemy prywatnie, nigdy w repo.
3. Lokalnie to samo w `.env` (wzór w `.env.example`).

Webhook Resenda jest podpisany jak webhook Stripe'a (Svix: nagłówki `svix-id`, `svix-timestamp`, `svix-signature`). Podpis sprawdzamy sami przez `node:crypto` (HMAC-SHA256, `lib/server/resend-webhook.ts`) — bez paczki `svix`. Zły podpis → 400, brak sekretu → 503, błąd bazy → 500 (Resend ponowi).

**Adresy testowe:** `delivered+cokolwiek@resend.dev` — mail doręczony, `bounced@resend.dev` — mail odrzucony (`email.bounced`). Nadawca bez własnej domeny: `onboarding@resend.dev`. Darmowy plan: 100 maili dziennie, 3000 miesięcznie, w trybie bez domeny tylko na adresy testowe i adres właściciela konta.

**Test webhooka lokalnie:** Resend nie dojdzie do `localhost`, więc lokalnie sprawdzamy go testami z ręcznie podpisanym zdarzeniem (`tests/resend-offer-webhook.test.ts`). Prawdziwy bounce sprawdzamy na podglądzie Vercela: zapis na listę z adresem `bounced@resend.dev` → zwolnienie miejsca → w panelu Resenda zdarzenie `email.bounced` z odpowiedzią 200 → wpis `missed`, następna osoba ma ofertę.

### Zagrożenia Etapu IV — kolejka (karta B)

| Zagrożenie                                                       | Jak się bronimy                                                                                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Dwa wyzwalacze naraz oddają to samo miejsce dwóm osobom          | Oferta = rezerwacja; unikalny indeks `{ eventId, seatId }` + transakcja (usunięcie wygasłej, wpis → `offered`, nowa rezerwacja) |
| Jedna osoba z kolejki dostaje dwa miejsca                        | Warunkowy zapis `status: "waiting"` → `offered`; równoległa transakcja na tym wpisie = konflikt i ponowienie                    |
| Przypadkowy klient zabiera zwolnione miejsce osobie z kolejki    | `POST /api/reservations` najpierw przesuwa kolejkę, a w transakcji przy niepustej kolejce odpowiada 409                         |
| Spóźniona płatność poprzedniego właściciela po przejęciu miejsca | Jego rezerwacji już nie ma → zwrot pieniędzy (`reservation_gone`) i punktów (Etap III)                                          |
| Spóźniona płatność za ofertę, gdy miejsca nikt nie przejął       | Rezerwacja wciąż istnieje → bilet (invariant 2), wpis `missed` → `done`                                                         |
| Wypisanie w trakcie nadawania oferty                             | `leaveWaitlist` warunkowo: `waiting` → `left` albo zwolnienie oferty i miejsce dla następnej w jednej transakcji                |
| Odrzucony mail (bounce) po opłaceniu oferty                      | `markOfferMissed` usuwa tylko `held`; opłacona oferta → `done`, bilet zostaje                                                   |
| Brak crona — nikt nie budzi serwera po wygaśnięciu               | Wyzwalacze w żądaniach (wyżej) + `pnpm waitlist:pending --finish`                                                               |
| Mail z ofertą nie wyszedł w chwili oferty (awaria Resenda)       | Oferta powstaje z `mail.status: "pending"` (outbox); każdy kolejny wyzwalacz ponawia wysyłkę z tym samym kluczem idempotencji   |

### Zagrożenia Etapu IV — lista oczekujących (karta A, Paweł)

| Zagrożenie                                                        | Jak się bronimy                                                                                                                                                      |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Podwójne „Powiadom mnie” (po kolei, równolegle, wolna sieć)       | Unikalny częściowy indeks `{ eventId, email }` dla `waiting`/`offered`; `insertOne`, E11000 → `200` z tym samym `waitlistId`                                         |
| „Jan@X.pl” i „ jan@x.pl ” jako dwie osoby                         | E-mail: `trim` + małe litery przed zapisem (jak w programie punktów)                                                                                                 |
| Ponowny zapis po `left` / `missed` / `done`                       | Indeks nie obejmuje zamkniętych wpisów → nowy wpis na końcu kolejki                                                                                                  |
| Zapis na wydarzenie z wolnym miejscem                             | `409 NOT_SOLD_OUT` (po przesunięciu kolejki), nic nie zapisane                                                                                                       |
| Wypisanie w chwili nadawania oferty                               | `leaveWaitlist` (karta B): `left` albo zwolnienie oferty i oferta dla następnej w jednej transakcji — nigdy „zawieszone” miejsce                                     |
| Wypisanie po opłaceniu oferty                                     | `409 ALREADY_PAID`, bilet zostaje                                                                                                                                    |
| Zgadywanie cudzych `waitlistId`, wyciek danych                    | `waitlistId` = ObjectId; złe / obce id → 404; odpowiedzi bez e-maila i imienia, `Cache-Control: no-store`                                                            |
| Zalew zapisów z fałszywymi adresami                               | Limit z jednego IP (`WAITLIST_RATE_LIMIT`, domyślnie 10 na 10 s) → `429` + `Retry-After`                                                                             |
| Śmieci w requeście                                                | Zod → `400`, nieistniejące wydarzenie → `404`; nigdy 5xx, nic nie zapisane                                                                                           |
| Miejsce spoza planu wydarzenia (np. `B5` na `waitlist-test`)      | `POST /api/reservations` → `400`, nic nie zapisane                                                                                                                   |
| Płatność za ofertę po jej czasie, miejsce przejęła następna osoba | Sesja Stripe zwolnionej oferty jest wygaszana (punkty wracają webhookiem `expired`); jeśli płatność i tak przejdzie → zwrot pieniędzy (`reservation_gone`) i punktów |
| Płatność po czasie oferty, miejsca nikt nie przejął               | Rezerwacja istnieje → bilet, wpis `missed` → `done`                                                                                                                  |

`pnpm db:setup` jest idempotentny i **niczego nie usuwa**: spektakle z seeda (w tym `waitlist-test` z miejscami A1, A2) są dopisywane albo aktualizowane, przykładowe bilety trafiają tylko na wolne miejsca.

## Kolejka i oferty miejsc (Etap IV — część Olka)

Frontend kolejki korzysta z endpointów A (Paweł); moduły poczty są podłączone do backendu B.
Podgląd lokalny: `/dev/kolejka` (tylko development), podgląd maila:
`pnpm email:offer:preview`. [Opis integracji i pozostałych zależności](docs/waitlist-frontend-mail.md).
`POST /api/webhooks/resend` weryfikuje podpis Svix i woła `markOfferMissed`
z backendu B (`lib/waitlist-queue.ts`); następnie wysyła zaległe oferty.
Wysyłkę i ponowienia uruchamia też `advanceWaitlist`.
`tests/resend-queue-integration.test.ts` sprawdza route, prawdziwe transakcje B
i outbox C na izolowanej bazie, z mockiem HTTP Resenda. Nie wykonano jeszcze
rzeczywistej wysyłki oferty — wymaga klucza, sekretu webhooka i `APP_URL`.

### Zagrożenia Etapu IV — Resend

| Zagrożenie                                | Zabezpieczenie w C                                                             | Podłączona obsługa w B                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Timeout, 5xx, utrata odpowiedzi           | Timeout 5 s, zapis próby przed wysyłką, trwały klucz i body, ograniczone retry | Wyzwalacze B ponawiają zaległe wiadomości                 |
| Podwójny mail przy równoległych żądaniach | Atomowe przejęcie próby i klucz idempotencji per oferta                        | B tworzy nowy stan `mail` tylko dla nowej oferty          |
| 429                                       | Cooldown respektuje `Retry-After`; odczyty nie przesuwają terminu              | Wygaszenie oferty niezależne od poczty                    |
| Stałe 4xx / brak webhooka                 | Brak niekontrolowanych ponowień; `sent` nie oznacza `delivered`                | B wygasza ofertę i przydziela miejsce następnej osobie    |
| Fałszywy, ponowiony lub spóźniony bounce  | Podpis Svix, kontrola aktualnej oferty i rezerwacji, obsługa duplikatów        | Atomowe i idempotentne `markOfferMissed` w B chroni zakup |

## Partnerzy i asystent AI (Etap V)

Partnerzy (porównywarki, biura podróży, asystenci AI) sprzedają nasze bilety przez API z kluczem. Kontrakt wewnętrzny (model partnera, format błędów, outbox zdarzeń, kto co pisze): `CLAUDE.md`, sekcja „Etap V”.

- Klucze testowe `partner-a` i `partner-b`: `pnpm partners:setup` (wypisuje klucz **tylko raz**, w bazie zostaje hash; `--rotate` = nowe klucze). Kluczy nie wklejamy do repo ani Trello.
- Serwer MCP: `POST /api/mcp` (Streamable HTTP), nagłówek `Authorization: Bearer <klucz>`. Narzędzia: `search_events`, `get_seats`, `reserve_seat` (zwraca `paymentUrl`), `get_reservation`.
- Test lokalny: `pnpm dev`, potem `npx @modelcontextprotocol/inspector` → Streamable HTTP, `http://localhost:3000/api/mcp`, nagłówek `Authorization`. W Claude: connector z adresem `https://<vercel>/api/mcp` i kluczem w nagłówku.
- Limit: 60 żądań na minutę na klucz (`PARTNER_RATE_LIMIT`), wspólny licznik API partnera i MCP.

### Zagrożenia Etapu V — asystent AI (karta C, Paweł)

| Zagrożenie                                                          | Jak się bronimy                                                                                                                                                 |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Asystent „kupuje” bilet bez płatności                               | W MCP nie ma narzędzia płatności ani potwierdzenia; stary `/purchase` nie działa dla rezerwacji partnera / MCP (404); bilet powstaje tylko po webhooku Stripe'a |
| Link do płatności wygasa (sesja Stripe'a żyje 30 min)               | `paymentUrl` = nasza strona `/rezerwacja/:id` — licznik, „Zapłać” (nowa sesja przy każdym kliknięciu) i jasny komunikat po wygaśnięciu                          |
| Rezerwacja, za którą nie da się zapłacić (brak `APP_URL`)           | `reserve_seat` sprawdza `APP_URL` **przed** zajęciem miejsca → błąd `PAYMENT_UNAVAILABLE`, miejsce zostaje wolne                                                |
| Asystent ponawia `reserve_seat` w pętli                             | Te same dane → ta sama rezerwacja (unikalny indeks + odczyt zwycięzcy), inne dane → `SEAT_TAKEN`; limit 60/min na klucz → `429` z `Retry-After`                 |
| Cudza rezerwacja przez MCP                                          | Odczyt zawsze z filtrem `partnerId`; ponowienie z danymi klienta innego partnera nie oddaje jego `reservationId` → `NOT_FOUND` / `SEAT_TAKEN`                   |
| Surowy wyjątek zamiast odpowiedzi                                   | Każde narzędzie łapie błąd → wynik z `isError` i `{ error: { code, message } }`, szczegóły tylko w logach; złe argumenty odrzuca schemat Zod                    |
| Treść z rozmowy jako zapytanie do bazy (`query: ".*"`)              | Tekst wyszukiwania jest escapowany przed `$regex`, długość ≤ 100                                                                                                |
| Partner dostaje „wygasła”, a potem „sprzedana” (spóźniona płatność) | `partnerExpiredAt` w rezerwacji i ten sam warunek w zapisie biletu webhooka — wygrywa jedno; po „wygasła” płatność wraca (`partner_expired`)                    |

### Zdarzenia do partnera (karta B, Olek)

- `POST /api/partner/v1/webhooks` `{ url }` → `201 { webhookId, secret }` (sekret tylko raz), `DELETE /api/partner/v1/webhooks/:id` → `{ webhookId, active: false }`. Kod: `lib/partner-webhooks.ts`.
- Wysyłka z outboxa `partnerEvents`: `POST` z `{ id, type, createdAt, data }`, nagłówki `X-Timestamp` (sekundy) i `X-Signature` = HMAC-SHA256 hex z `"<X-Timestamp>.<ciało>"` sekretem adresu.
- Wyzwalacze bez crona: `deliverPartnerEventsInBackground()` (po odpowiedzi, przez `after()`) w `GET /api/events/:id`, `/api/mcp`, webhooku Stripe'a i endpointach partnera. Zapas: Vercel Cron raz dziennie → `GET /api/cron/partner-events` (`CRON_SECRET`).
- Test ręczny: adres z [webhook.site](https://webhook.site) → `POST /webhooks` → rezerwacja partnera → confirm albo wygaśnięcie (`RESERVATION_TTL_MINUTES=2`) → zdarzenie na webhook.site; podpis sprawdza kod z `/docs#podpis`.
- Dokumentacja dla partnerów: strona `/docs`.

### Zagrożenia Etapu V — zdarzenia do partnera (karta B, Olek)

| Zagrożenie                                                      | Jak się bronimy                                                                                                                                                                                          |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Partner nie odpowiada (timeout, 5xx, brak sieci)                | Timeout 5 s; wysyłka **po** odpowiedzi i poza transakcją sprzedaży — confirm i płatność nigdy na nią nie czekają                                                                                         |
| Zdarzenie gubi się przy awarii                                  | Outbox w bazie; ponowienia z rosnącym odstępem (30 s, 1 min, 2 min…), najwyżej 8 prób, potem `failed` z `lastError`                                                                                      |
| Duplikaty u partnera                                            | Każda próba ma to samo `id` zdarzenia (partner odrzuca powtórkę); po 2xx status `sent` — nie wysyłamy ponownie; przy kilku adresach ponowienie idzie tylko na te, które nie potwierdziły (`deliveredTo`) |
| Dwa wyzwalacze wysyłają to samo                                 | Zdarzenie bierze warunkowy `findOneAndUpdate` (`pending` + `nextAttemptAt <= now` → lease 60 s) — 10 równoległych wyzwalaczy = jedna wysyłka                                                             |
| Rezerwacja wygasa, a nikt jej nie odczytuje (cron raz dziennie) | Każdy wyzwalacz najpierw woła `promoteDueExpiries()`; dzienny cron jako zapas                                                                                                                            |
| Odtworzenie starego zdarzenia / podrobione zdarzenie            | Podpis HMAC z sekretem adresu i z `X-Timestamp`; `/docs` każe sprawdzać świeżość (5 min) i porównywać w stałym czasie                                                                                    |
| Adres wskazuje naszą sieć wewnętrzną (SSRF)                     | Tylko `https`, bez `localhost` / `.internal` / adresów prywatnych przy rejestracji; przy każdej wysyłce sprawdzamy adresy z DNS; bez podążania za przekierowaniami                                       |
| Adres wyłączony w trakcie ponowień                              | Adresy czytamy przy każdej próbie — wyłączony nie dostaje już nic; bez aktywnego adresu zdarzenie → `failed`                                                                                             |
| Sekret wycieka w odpowiedziach                                  | Zwracany tylko w `201` rejestracji; `Cache-Control: no-store`                                                                                                                                            |

### API partnera (karta A)

- `GET /api/partner/v1/events`, `/events/:id` — te same dane co publiczne (`lib/event-view.ts`).
- `POST /api/partner/v1/reservations` → `201 { reservationId, expiresAt }` — `createReservation()` z `partnerId` i `channel: "partner"`; opcjonalnie `Idempotency-Key` (`lib/partner-idempotency.ts`).
- `POST /api/partner/v1/reservations/:id/confirm` → `{ code }` — `confirmPartnerSale()`: warunkowy zapis `held` → `purchased` z `paidVia: "partner"` (rozliczenie miesięczne) i `ticket.purchased` do outboxa. Ponowienie → ten sam kod.
- `GET /api/partner/v1/reservations/:id` → `{ status, expiresAt, code? }`.
- Każdy endpoint zaczyna się od `requirePartner()` (klucz → 401, limit → 429). Testy: `tests/partner-api.test.ts`.

### Zagrożenia Etapu V — API partnera (karta A)

| Zagrożenie                                                    | Jak się bronimy                                                                                                                                                                                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Partner ponawia rezerwację po timeoucie (`Idempotency-Key`)   | Rekord `processing` wstawiany na unikalnym indeksie `{ partnerId, key }` — wykonuje tylko ten, kto go wstawił; powtórka z tym samym ciałem → zapamiętana odpowiedź (`Idempotent-Replayed: true`) |
| Ten sam klucz, inne ciało                                     | Odcisk SHA-256 operacji i ciała (kolejność pól bez znaczenia) → `422 IDEMPOTENCY_MISMATCH`                                                                                                       |
| Równoległe żądania z jednym kluczem                           | Drugie trafia na E11000 → `409 IDEMPOTENCY_IN_PROGRESS` + `Retry-After`; 20 równoległych = jedna rezerwacja                                                                                      |
| Żądanie przerwane w połowie blokuje klucz                     | Dzierżawa 30 s (`lockedAt`) — potem ponowienie przejmuje klucz warunkowym zapisem (tylko jedno); 5xx i wyjątek zwalniają klucz, 2xx i 4xx są zapamiętane; klucze żyją 24 h (TTL)                 |
| Ten sam klucz u dwóch partnerów                               | Klucz liczony osobno dla każdego partnera (`partnerId` w indeksie)                                                                                                                               |
| Partner zgaduje id cudzej rezerwacji                          | Każdy odczyt i zapis z filtrem `partnerId`; cudza, publiczna i nieistniejąca → ta sama odpowiedź `404 NOT_FOUND`                                                                                 |
| Confirm po czasie (rezerwacja jeszcze nieposprzątana)         | Filtr zapisu ma `expiresAt > now` (czas, nie status) i `partnerExpiredAt` nieustawione → `410`; po „wygasła” do partnera bilet już nie powstanie                                                 |
| Confirm równo z webhookiem Stripe'a / 10 równoległych confirm | Jeden warunkowy zapis `status: "held"` → wygrywa dokładnie jeden; ponowny confirm partnera → ten sam kod, a gdy wygrał Stripe → `409 ALREADY_PAID` (bez dwóch kodów i bez rozliczenia partnera)  |
| Rezerwacja z asystenta AI potwierdzona bez płatności          | Filtr `channel != "mcp"` → `409 NOT_CONFIRMABLE`                                                                                                                                                 |
| Zalew żądań (asystent w pętli, wiele instancji na Vercelu)    | Licznik w MongoDB (`$inc` z upsertem) na `partnerId`, okno minutowe, wspólny dla API i MCP; 61. żądanie → `429` + `Retry-After`; zły klucz odpada przed licznikiem i nie zużywa limitu           |

## Hosting

Lekcja E04: gdy webhook płatności się opóźnia, UI po 30 sekundach informuje o oczekiwaniu, sprawdza status co 10 sekund i pozwala sprawdzić go ręcznie; bilet pokazuje wyłącznie po odpowiedzi API `paid` z kodem, nigdy na podstawie powrotu ze Stripe.

- **Vercel** — połączony z repo; `main` = wersja produkcyjna, każdy PR = podgląd
- Zmienne środowiskowe ustawione w panelu Vercela
- **Atlas → Network Access:** dozwolone `0.0.0.0/0` (Vercel nie ma stałego IP)
- Przed oddaniem etapu: eksport danych z Atlasa (darmowy klaster nie ma kopii zapasowych)

## Trello

Odczyt rezerwacji i potwierdzenie mailowe Etapu III: [opis integracji Resend](docs/ticket-confirmation.md).
`pnpm email:preview` generuje lokalny podgląd fikcyjnego biletu, a `pnpm email:test`
wysyła go do odbiorcy testowego Resend po skonfigurowaniu `RESEND_API_KEY` i `RESEND_FROM`.

`To Do` → `Doing` → `Review` (otwarty PR) → `Done` (zmergowane)

Karta jest **Done**, gdy kod jest na `main`, testy przechodzą, a checklista w karcie jest odhaczona.
