import type { Metadata } from "next";
import type { ReactNode } from "react";
import {
  DELIVERY_TIMEOUT_MS,
  MAX_DELIVERY_ATTEMPTS,
} from "@/lib/partner-webhooks";
import { getPartnerRateLimit } from "@/lib/rate-limit";

// Etap V, karta B (Olek) — dokumentacja dla partnerów. Partner podłącza się
// raz, czytając tylko tę stronę, więc każdy przykład musi odpowiadać API
// (tests/partner-webhooks.test.ts sprawdza podpis tym samym kodem co niżej).

export const metadata: Metadata = { title: "API dla partnerów" };

const BASE = (process.env.APP_URL ?? "https://twoja-kasa.example.com").replace(
  /\/+$/,
  "",
);

const SECTIONS = [
  ["start", "Na start"],
  ["klucz", "Klucz API"],
  ["limit", "Limit żądań"],
  ["bledy", "Błędy"],
  ["wydarzenia", "Wydarzenia"],
  ["rezerwacje", "Rezerwacje"],
  ["idempotencja", "Idempotency-Key"],
  ["zdarzenia", "Zdarzenia (webhooki)"],
  ["podpis", "Sprawdzanie podpisu"],
  ["mcp", "Asystenci AI (MCP)"],
] as const;

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-8 border-t border-line/50 pt-10">
      <h2 className="title text-4xl">{title}</h2>
      <div className="mt-5 space-y-4 text-[15px] leading-relaxed text-ink/90">
        {children}
      </div>
    </section>
  );
}

function Code({ children, label }: { children: string; label?: string }) {
  return (
    <figure className="overflow-hidden rounded-2xl border border-line/60 bg-paper">
      {label ? (
        <figcaption className="label border-b border-line/50 px-4 py-2">
          {label}
        </figcaption>
      ) : null}
      <pre className="overflow-x-auto p-4 text-[13px] leading-relaxed text-ink">
        <code>{children.trim()}</code>
      </pre>
    </figure>
  );
}

function C({ children }: { children: ReactNode }) {
  return (
    <code className="rounded-md bg-gold-soft px-1.5 py-0.5 text-[13px] break-words text-gold">
      {children}
    </code>
  );
}

function Endpoint({
  method,
  path,
  children,
}: {
  method: string;
  path: string;
  children: ReactNode;
}) {
  return (
    <article className="card space-y-4 p-6">
      <h3 className="flex flex-wrap items-baseline gap-3 font-mono text-[15px]">
        <span className="rounded-full bg-gold px-3 py-0.5 text-xs font-semibold text-surface">
          {method}
        </span>
        <span className="text-ink">{path}</span>
      </h3>
      {children}
    </article>
  );
}

function Table({ rows, head }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto rounded-2xl border border-line/60">
      <table className="w-full text-left text-sm">
        <thead className="bg-paper">
          <tr>
            {head.map((cell) => (
              <th key={cell} className="label px-4 py-3 font-medium">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-t border-line/40 align-top">
              {row.map((cell, j) => (
                <td key={j} className="px-4 py-3 text-ink/90">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const VERIFY_SNIPPET = `
import { createHmac, timingSafeEqual } from "node:crypto";

const TOLERANCE_SECONDS = 5 * 60;

// rawBody: DOKŁADNIE ten tekst, który przyszedł (nie JSON.stringify(req.body)).
export function verifyTheatreEvent(secret, headers, rawBody) {
  const timestamp = headers["x-timestamp"];
  const signature = headers["x-signature"];
  if (!timestamp || !signature) return false;

  // Świeżość: odrzuć stare (odtworzone) zdarzenia.
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > TOLERANCE_SECONDS) return false;

  const expected = createHmac("sha256", secret)
    .update(\`\${timestamp}.\${rawBody}\`)
    .digest("hex");

  // Porównanie w stałym czasie.
  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}`;

const EXPRESS_SNIPPET = `
import express from "express";

const app = express();
const seen = new Set(); // w produkcji: tabela z unikalnym id

app.post(
  "/teatr/webhook",
  express.text({ type: "application/json" }), // surowe ciało
  (req, res) => {
    if (!verifyTheatreEvent(process.env.TEATR_WEBHOOK_SECRET, req.headers, req.body)) {
      return res.status(400).send("zły podpis");
    }
    const event = JSON.parse(req.body);
    if (seen.has(event.id)) return res.sendStatus(200); // duplikat — już obsłużone
    seen.add(event.id);

    if (event.type === "ticket.purchased") {
      // event.data.code — kod biletu dla klienta
    } else if (event.type === "reservation.expired") {
      // miejsce wróciło do puli, rezerwacji nie da się już potwierdzić
    }
    res.sendStatus(200); // szybko: najpierw 2xx, ciężką pracę zrób potem
  },
);`;

export default function DocsPage() {
  const limit = getPartnerRateLimit();
  const timeoutSeconds = DELIVERY_TIMEOUT_MS / 1000;

  return (
    <main className="mx-auto w-full max-w-6xl px-4 sm:px-6">
      <section className="pt-10 pb-10 sm:pt-16 sm:pb-14">
        <p className="label">Dla partnerów</p>
        <h1 className="title mt-3 text-6xl sm:text-7xl">API kasy teatru</h1>
        <p className="mt-4 max-w-2xl text-muted">
          Sprzedawaj miejsca na nasze spektakle u siebie: przeglądaj repertuar,
          rezerwuj fotele dla swoich klientów, potwierdzaj sprzedaż i dostawaj
          podpisane powiadomienia o biletach i wygasłych rezerwacjach.
        </p>
      </section>

      <div className="grid gap-12 lg:grid-cols-[200px_1fr]">
        <nav
          aria-label="Spis treści"
          className="lg:sticky lg:top-8 lg:self-start"
        >
          <p className="label">Spis treści</p>
          <ol className="mt-4 space-y-2 text-sm">
            {SECTIONS.map(([id, title]) => (
              <li key={id}>
                <a
                  href={`#${id}`}
                  className="text-muted transition-colors hover:text-gold"
                >
                  {title}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <div className="min-w-0 space-y-14">
          <Section id="start" title="Na start">
            <p>
              Adres API: <C>{`${BASE}/api/partner/v1`}</C>. Wszystkie ciała
              żądań i odpowiedzi to JSON, kwoty w groszach (<C>6000</C> = 60
              zł), czasy w ISO 8601 (UTC). Identyfikatory (<C>eventId</C>,{" "}
              <C>seatId</C>, <C>reservationId</C>) to stringi; miejsce to rząd
              A–H i numer 1–10, np. <C>F7</C>.
            </p>
            <p>Typowa sprzedaż:</p>
            <ol className="list-decimal space-y-1 pl-6">
              <li>
                <C>GET /events</C> → wybór spektaklu, <C>GET /events/:id</C> →
                wolne miejsca.
              </li>
              <li>
                <C>POST /reservations</C> z <C>Idempotency-Key</C> → miejsce
                trzymane do <C>expiresAt</C>.
              </li>
              <li>
                Klient płaci u Ciebie → <C>POST /reservations/:id/confirm</C> →
                kod biletu. Rozliczamy się raz w miesiącu.
              </li>
              <li>
                Zdarzenia <C>ticket.purchased</C> / <C>reservation.expired</C>{" "}
                przychodzą na Twój adres (<C>POST /webhooks</C>).
              </li>
            </ol>
          </Section>

          <Section id="klucz" title="Klucz API">
            <p>
              Każde żądanie musi mieć nagłówek{" "}
              <C>{"Authorization: Bearer <klucz>"}</C>. Klucz dostajesz od nas
              raz — przechowuj go po stronie serwera, nigdy w przeglądarce ani w
              aplikacji mobilnej. Brak albo zły klucz → <C>401 UNAUTHORIZED</C>{" "}
              z nagłówkiem <C>WWW-Authenticate: Bearer</C>.
            </p>
            <Code label="Sprawdzenie klucza">{`
curl ${BASE}/api/partner/v1/events \\
  -H "Authorization: Bearer $TEATR_API_KEY"`}</Code>
          </Section>

          <Section id="limit" title="Limit żądań">
            <p>
              Najwyżej <strong>{limit} żądań na minutę</strong> na klucz —
              łącznie dla API partnera i serwera MCP. Przekroczenie →{" "}
              <C>429 RATE_LIMITED</C> z nagłówkiem <C>Retry-After</C> (sekundy
              do końca okna). Odczekaj tyle sekund i ponów; limit innych
              partnerów nie ma wpływu na Twój.
            </p>
          </Section>

          <Section id="bledy" title="Błędy">
            <p>Każdy błąd ma ten sam kształt:</p>
            <Code>{`
{ "error": { "code": "SEAT_TAKEN", "message": "Ktoś był szybszy — wybierz inne miejsce" } }`}</Code>
            <p>
              Program sprawdza <C>error.code</C>; <C>message</C> jest dla
              człowieka (po polsku) i może się zmienić.
            </p>
            <Table
              head={["Status", "code", "Kiedy"]}
              rows={[
                [
                  "400",
                  <C key="c">VALIDATION_ERROR</C>,
                  "błędne dane w ciele albo adresie",
                ],
                ["401", <C key="c">UNAUTHORIZED</C>, "brak albo zły klucz"],
                [
                  "404",
                  <C key="c">NOT_FOUND</C>,
                  "nie ma spektaklu, rezerwacji albo webhooka — także cudzych (nie zdradzamy, że istnieją)",
                ],
                ["409", <C key="c">SEAT_TAKEN</C>, "miejsce zajęte"],
                [
                  "409",
                  <C key="c">NOT_CONFIRMABLE</C>,
                  "rezerwacji nie można potwierdzić (opłaca ją klient przez naszą stronę, np. z asystenta AI)",
                ],
                [
                  "409",
                  <C key="c">IDEMPOTENCY_IN_PROGRESS</C>,
                  "żądanie z tym Idempotency-Key jeszcze trwa — ponów za chwilę",
                ],
                [
                  "410",
                  <C key="c">RESERVATION_EXPIRED</C>,
                  "rezerwacja wygasła, miejsce wróciło do puli",
                ],
                [
                  "422",
                  <C key="c">IDEMPOTENCY_MISMATCH</C>,
                  "ten sam Idempotency-Key z innym ciałem żądania",
                ],
                [
                  "429",
                  <C key="c">RATE_LIMITED</C>,
                  "limit żądań — patrz Retry-After",
                ],
              ]}
            />
          </Section>

          <Section id="wydarzenia" title="Wydarzenia">
            <Endpoint method="GET" path="/api/partner/v1/events">
              <p>
                Repertuar — te same dane, które widzą klienci na naszej stronie.
              </p>
              <Code label="200">{`
[
  { "_id": "dziady", "title": "Dziady", "date": "2026-11-14", "time": "19:00",
    "stage": "Duża Scena", "price": 6000 }
]`}</Code>
            </Endpoint>
            <Endpoint method="GET" path="/api/partner/v1/events/:id">
              <p>
                Spektakl i zajęte miejsca (kupione albo z ważną rezerwacją).
                Wolne = plan miejsc (<C>event.seats</C>, a gdy go nie ma: A–H ×
                1–10) minus <C>takenSeats</C>. <C>soldOut: true</C> — nic już
                nie ma. Brak spektaklu → <C>404</C>.
              </p>
              <Code label="200">{`
{
  "event": { "_id": "dziady", "title": "Dziady", "date": "2026-11-14", "time": "19:00",
             "stage": "Duża Scena", "price": 6000 },
  "takenSeats": ["A1", "C5", "F7"],
  "soldOut": false
}`}</Code>
            </Endpoint>
          </Section>

          <Section id="rezerwacje" title="Rezerwacje">
            <Endpoint method="POST" path="/api/partner/v1/reservations">
              <p>
                Trzyma miejsce dla Twojego klienta do <C>expiresAt</C> (czas
                liczy nasz serwer). Imię i e-mail klienta są potrzebne do
                biletu; nie odsyłamy ich w zdarzeniach. Zawsze wysyłaj{" "}
                <a
                  href="#idempotencja"
                  className="text-gold underline-offset-4 hover:underline"
                >
                  Idempotency-Key
                </a>
                .
              </p>
              <Code label="Żądanie">{`
curl -X POST ${BASE}/api/partner/v1/reservations \\
  -H "Authorization: Bearer $TEATR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: 3f1c2b9e-order-1042" \\
  -d '{ "eventId": "dziady", "seatId": "F7", "customerName": "Ola Nowak", "email": "ola@example.com" }'`}</Code>
              <Code label="201">{`
{ "reservationId": "6756f0c2a1b2c3d4e5f60718", "expiresAt": "2026-12-06T18:15:00.000Z" }`}</Code>
              <p>
                Odmowy: <C>400</C>, <C>404</C> (nie ma spektaklu),{" "}
                <C>409 SEAT_TAKEN</C>, <C>422</C> / <C>409</C>{" "}
                (Idempotency-Key), <C>429</C>.
              </p>
            </Endpoint>

            <Endpoint
              method="POST"
              path="/api/partner/v1/reservations/:id/confirm"
            >
              <p>
                Potwierdza sprzedaż Twojej rezerwacji i zwraca kod biletu.
                Działa tylko przed <C>expiresAt</C>. Ponowne potwierdzenie tej
                samej rezerwacji zwraca ten sam <C>code</C> — możesz bezpiecznie
                ponawiać po timeoucie.
              </p>
              <Code label="Żądanie">{`
curl -X POST ${BASE}/api/partner/v1/reservations/6756f0c2a1b2c3d4e5f60718/confirm \\
  -H "Authorization: Bearer $TEATR_API_KEY"`}</Code>
              <Code label="200">{`{ "code": "TEA-7F3K9Q" }`}</Code>
              <p>
                Odmowy: <C>404</C> (nie ma albo cudza),{" "}
                <C>410 RESERVATION_EXPIRED</C> (po czasie — zacznij od nowej
                rezerwacji), <C>409 NOT_CONFIRMABLE</C> (rezerwacja z asystenta
                AI — opłaca ją klient).
              </p>
            </Endpoint>

            <Endpoint method="GET" path="/api/partner/v1/reservations/:id">
              <p>
                Stan rezerwacji: <C>held</C> (czeka), <C>paid</C> (sprzedana, z{" "}
                <C>code</C>), <C>expired</C> (wygasła). Tylko Twoje rezerwacje —
                cudza → <C>404</C>.
              </p>
              <Code label="200">{`
{ "status": "paid", "expiresAt": "2026-12-06T18:15:00.000Z", "code": "TEA-7F3K9Q" }`}</Code>
            </Endpoint>
          </Section>

          <Section id="idempotencja" title="Idempotency-Key">
            <p>
              Sieć gubi odpowiedzi. Jeśli <C>POST /reservations</C> skończy się
              timeoutem, nie wiesz, czy rezerwacja powstała. Wysyłaj więc
              nagłówek <C>Idempotency-Key</C> — unikalny dla jednej operacji u
              Ciebie (np. UUID albo numer zamówienia) — i ponawiaj z tym samym
              kluczem i tym samym ciałem:
            </p>
            <ul className="list-disc space-y-1 pl-6">
              <li>
                powtórka z tym samym ciałem → ta sama odpowiedź (status i
                ciało), bez drugiej rezerwacji — także gdy pierwsza odpowiedź
                była błędem 4xx;
              </li>
              <li>
                ten sam klucz z innym ciałem → <C>422 IDEMPOTENCY_MISMATCH</C>{" "}
                (to inna operacja — użyj nowego klucza);
              </li>
              <li>
                pierwsze żądanie jeszcze trwa →{" "}
                <C>409 IDEMPOTENCY_IN_PROGRESS</C>, ponów za chwilę;
              </li>
              <li>
                błąd 5xx nie jest zapamiętywany — ponów z tym samym kluczem;
              </li>
              <li>klucze pamiętamy 24 h i osobno dla każdego partnera.</li>
            </ul>
          </Section>

          <Section id="zdarzenia" title="Zdarzenia (webhooki)">
            <Endpoint method="POST" path="/api/partner/v1/webhooks">
              <p>
                Rejestruje adres, na który wysyłamy zdarzenia o Twoich
                rezerwacjach. Adres musi zaczynać się od <C>https://</C> i być
                publiczny (bez <C>localhost</C>, adresów prywatnych i loginu w
                adresie) → inaczej <C>400</C>. Możesz mieć kilka adresów — każde
                zdarzenie idzie na każdy aktywny.
              </p>
              <Code label="Żądanie">{`
curl -X POST ${BASE}/api/partner/v1/webhooks \\
  -H "Authorization: Bearer $TEATR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "url": "https://partner.example.com/teatr/webhook" }'`}</Code>
              <Code label="201">{`
{ "webhookId": "6756f1d0a1b2c3d4e5f60720", "secret": "whsec_Zm9vYmFyYmF6cXV4..." }`}</Code>
              <p className="alert">
                <C>secret</C> pokazujemy tylko w tej odpowiedzi. Zapisz go od
                razu — bez niego nie sprawdzisz podpisu. Zgubiony sekret:
                zarejestruj adres jeszcze raz i wyłącz stary.
              </p>
            </Endpoint>

            <Endpoint method="DELETE" path="/api/partner/v1/webhooks/:id">
              <p>
                Wyłącza adres: zdarzenia, które czekają (także ponowienia), już
                na niego nie wyjdą. Ponowne DELETE zwraca to samo; cudzy adres →{" "}
                <C>404</C>.
              </p>
              <Code label="200">{`{ "webhookId": "6756f1d0a1b2c3d4e5f60720", "active": false }`}</Code>
            </Endpoint>

            <h3 className="title pt-4 text-2xl">Co przychodzi</h3>
            <p>
              <C>POST</C> na Twój adres z ciałem JSON i nagłówkami{" "}
              <C>X-Timestamp</C> (sekundy od 1970 r.) i <C>X-Signature</C>:
            </p>
            <Code label="ticket.purchased">{`
{
  "id": "ticket.purchased:6756f0c2a1b2c3d4e5f60718",
  "type": "ticket.purchased",
  "createdAt": "2026-12-06T18:03:12.000Z",
  "data": {
    "reservationId": "6756f0c2a1b2c3d4e5f60718",
    "eventId": "dziady",
    "seatId": "F7",
    "code": "TEA-7F3K9Q"
  }
}`}</Code>
            <Code label="reservation.expired">{`
{
  "id": "reservation.expired:6756f0c2a1b2c3d4e5f60718",
  "type": "reservation.expired",
  "createdAt": "2026-12-06T18:15:40.000Z",
  "data": { "reservationId": "6756f0c2a1b2c3d4e5f60718", "eventId": "dziady", "seatId": "F7" }
}`}</Code>
            <Table
              head={["type", "Kiedy"]}
              rows={[
                [
                  <C key="t">ticket.purchased</C>,
                  "bilet sprzedany: Twoje potwierdzenie (confirm) albo płatność klienta za rezerwację z asystenta AI",
                ],
                [
                  <C key="t">reservation.expired</C>,
                  "rezerwacja wygasła bez sprzedaży — miejsce wróciło do puli. Po tym zdarzeniu nie dostaniesz już ticket.purchased dla tej rezerwacji (spóźniona płatność wraca do klienta).",
                ],
              ]}
            />

            <h3 className="title pt-4 text-2xl">Dostarczanie i ponowienia</h3>
            <ul className="list-disc space-y-1 pl-6">
              <li>
                Odpowiedz <strong>2xx w ciągu {timeoutSeconds} s</strong>. Inny
                status, timeout albo błąd połączenia = ponowienie. Nie idziemy
                za przekierowaniami (3xx to błąd).
              </li>
              <li>
                Ponawiamy z rosnącym odstępem (30 s, 1 min, 2 min, 4 min…),
                najwyżej {MAX_DELIVERY_ATTEMPTS} prób. Potem zdarzenie oznaczamy
                jako niedostarczone — stan rezerwacji zawsze sprawdzisz przez{" "}
                <C>GET /reservations/:id</C>.
              </li>
              <li>
                Zdarzenie przychodzi <strong>co najmniej raz</strong> — może
                przyjść dwa razy. Ponowienie ma to samo <C>id</C>: zapisz je i
                odrzucaj duplikaty (odpowiadając 2xx).
              </li>
              <li>
                Każda próba ma nowy <C>X-Timestamp</C> i nowy podpis.
              </li>
              <li>
                Kolejność nie jest gwarantowana — opieraj się na <C>type</C> i{" "}
                <C>id</C>, nie na kolejności przyjścia.
              </li>
              <li>
                Zdarzenie idzie na adresy aktywne w chwili wysyłki. Bez
                aktywnego adresu nie ma dokąd wysłać — zdarzenie przepada.
              </li>
              <li>
                Zdarzenia wysyłamy chwilę po zmianie (zwykle w ciągu sekund).
                Wygaśnięcie wykrywamy po <C>expiresAt</C> przy najbliższym ruchu
                w systemie — w spokojnej porze może to potrwać dłużej
                (najpóźniej do dziennego przebiegu kontrolnego).
              </li>
            </ul>
          </Section>

          <Section id="podpis" title="Sprawdzanie podpisu">
            <p>
              <C>X-Signature</C> = HMAC-SHA256 tekstu{" "}
              <C>{"<X-Timestamp>.<surowe ciało>"}</C> Twoim sekretem, zapis
              szesnastkowy (64 znaki). Licz go z{" "}
              <strong>dokładnie tych bajtów</strong>, które przyszły — po{" "}
              <C>JSON.parse</C> i ponownym <C>JSON.stringify</C> podpis może się
              nie zgadzać.
            </p>
            <ol className="list-decimal space-y-1 pl-6">
              <li>Weź surowe ciało i oba nagłówki.</li>
              <li>
                Odrzuć zdarzenie, gdy <C>X-Timestamp</C> różni się od Twojego
                zegara o więcej niż 5 minut — to chroni przed odtworzeniem
                starego zdarzenia.
              </li>
              <li>
                Policz HMAC i porównaj <strong>w stałym czasie</strong> (
                <C>timingSafeEqual</C>), nie przez <C>===</C>.
              </li>
              <li>Zły podpis → odpowiedz 400 i nic nie rób.</li>
            </ol>
            <Code label="Node.js">{VERIFY_SNIPPET}</Code>
            <Code label="Node.js + Express">{EXPRESS_SNIPPET}</Code>
          </Section>

          <Section id="mcp" title="Asystenci AI (MCP)">
            <p>
              Serwer MCP (Streamable HTTP) pod <C>{`${BASE}/api/mcp`}</C>{" "}
              pozwala asystentowi AI (np. Claude) znaleźć spektakl, sprawdzić
              miejsca i zarezerwować je dla użytkownika. Uwierzytelnianie i
              limit — jak w API: <C>{"Authorization: Bearer <klucz>"}</C>,
              wspólne {limit} żądań na minutę.
            </p>
            <Table
              head={["Narzędzie", "Wejście", "Wynik"]}
              rows={[
                [
                  <C key="n">search_events</C>,
                  <span key="i">
                    <C>query?</C>, <C>dateFrom?</C>, <C>dateTo?</C> (RRRR-MM-DD)
                  </span>,
                  "spektakle z datą, dniem tygodnia, sceną, ceną i liczbą wolnych miejsc",
                ],
                [
                  <C key="n">get_seats</C>,
                  <C key="i">eventId</C>,
                  "lista wolnych miejsc",
                ],
                [
                  <C key="n">reserve_seat</C>,
                  <span key="i">
                    <C>eventId</C>, <C>seatId</C>, <C>customerName</C>,{" "}
                    <C>email</C>
                  </span>,
                  <span key="w">
                    <C>reservationId</C>, <C>expiresAt</C>, <C>paymentUrl</C>
                  </span>,
                ],
                [
                  <C key="n">get_reservation</C>,
                  <C key="i">reservationId</C>,
                  <span key="w">
                    <C>status</C>, <C>expiresAt</C>, <C>code?</C>
                  </span>,
                ],
              ]}
            />
            <p>
              Asystent nie może płacić ani potwierdzać sprzedaży: przekazuje
              użytkownikowi <C>paymentUrl</C> (nasza strona z płatnością kartą).
              Po opłaceniu dostaniesz <C>ticket.purchased</C>, a takiej
              rezerwacji nie potwierdzisz przez <C>/confirm</C> (
              <C>409 NOT_CONFIRMABLE</C>). Błędy narzędzi wracają jako wynik z{" "}
              <C>isError</C> i komunikatem.
            </p>
            <p>Jak dodać connector w Claude:</p>
            <ol className="list-decimal space-y-1 pl-6">
              <li>
                Ustawienia → Connectors → <em>Add custom connector</em>.
              </li>
              <li>
                Adres: <C>{`${BASE}/api/mcp`}</C>, nagłówek{" "}
                <C>{"Authorization: Bearer <klucz>"}</C>.
              </li>
              <li>
                W rozmowie: „Znajdź mi wolne miejsce na Dziady w piątek” —
                asystent użyje narzędzi i poda link do płatności.
              </li>
            </ol>
            <Code label="MCP Inspector">{`
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP, URL: ${BASE}/api/mcp
# Header: Authorization: Bearer $TEATR_API_KEY`}</Code>
          </Section>
        </div>
      </div>
    </main>
  );
}
