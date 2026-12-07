import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { errorStatus, type ErrorCode } from "@/lib/errors";
import { signPartnerEvent } from "@/lib/partner-webhooks";

// Etap V — zgodność /docs z kodem. Partner podłącza się raz, według
// dokumentacji: każda ścieżka, kod błędu i przykład z /docs musi istnieć
// i zachowywać się dokładnie tak, jak opisano.

const ROOT = join(__dirname, "..");
const DOCS = readFileSync(join(ROOT, "app/docs/page.tsx"), "utf8");

// Treść szablonu `const NAME = \`...\`;` z page.tsx, z odwróconym escapowaniem.
function snippet(name: string): string {
  const start = DOCS.indexOf(`const ${name} = \``);
  expect(start, `${name} w app/docs/page.tsx`).toBeGreaterThan(-1);
  const from = DOCS.indexOf("`", start) + 1;
  const to = DOCS.indexOf("`;", from);
  return DOCS.slice(from, to).replace(/\\`/g, "`").replace(/\\\$/g, "$");
}

// Przykładowe ciało zdarzenia z bloku <Code label="...">{`...`}</Code>.
function exampleBody(label: string): Record<string, unknown> {
  const marker = `<Code label="${label}">{\``;
  const start = DOCS.indexOf(marker);
  expect(start, `przykład ${label} w /docs`).toBeGreaterThan(-1);
  const from = start + marker.length;
  return JSON.parse(DOCS.slice(from, DOCS.indexOf("`}", from)));
}

type Verify = (
  secret: string,
  headers: Record<string, string>,
  rawBody: string,
) => boolean;

// Kod weryfikacji podpisu skopiowany przez partnera z /docs, uruchomiony tu.
function docsVerifier(): Verify {
  const source = snippet("VERIFY_SNIPPET")
    .replace(/^import .*$/m, "")
    .replace("export function", "function");
  return new Function(
    "createHmac",
    "timingSafeEqual",
    "Buffer",
    `${source}\nreturn verifyTheatreEvent;`,
  )(createHmac, timingSafeEqual, Buffer) as Verify;
}

describe("/docs ↔ kod", () => {
  it("każdy endpoint z /docs ma route z tą metodą", () => {
    const endpoints = [
      ...DOCS.matchAll(/<Endpoint\s+method="(\w+)"\s+path="([^"]+)"/g),
    ].map(([, method, path]) => ({ method, path }));
    expect(endpoints.length).toBeGreaterThanOrEqual(7);

    for (const { method, path } of endpoints) {
      const file = join(
        ROOT,
        "app",
        path.replace(/:(\w+)/g, "[$1]"),
        "route.ts",
      );
      expect(existsSync(file), `${method} ${path} → ${file}`).toBe(true);
      expect(
        readFileSync(file, "utf8"),
        `${method} ${path} eksportuje ${method}`,
      ).toMatch(new RegExp(`export async function ${method}\\b`));
    }
    expect(endpoints).toContainEqual({
      method: "POST",
      path: "/api/partner/v1/reservations/:id/confirm",
    });
  });

  it("każdy „status KOD” z /docs to ten sam status w lib/errors.ts", () => {
    const mentioned = [
      ...new Set(
        [...DOCS.matchAll(/(\d{3}) ([A-Z][A-Z_]{3,})/g)].map((m) => m[0]),
      ),
    ];
    expect(mentioned.length).toBeGreaterThanOrEqual(5);
    for (const entry of mentioned) {
      const [status, code] = entry.split(" ");
      expect(errorStatus(code as ErrorCode), entry).toBe(Number(status));
    }
  });

  it("narzędzia MCP z kontraktu są opisane", () => {
    for (const tool of [
      "search_events",
      "get_seats",
      "reserve_seat",
      "get_reservation",
    ]) {
      expect(DOCS).toContain(tool);
    }
  });

  it("przykładowy kod weryfikacji z /docs przyjmuje nasz podpis i odrzuca podróbki", () => {
    const verify = docsVerifier();
    const secret = "whsec_docs";
    const body = JSON.stringify(exampleBody("ticket.purchased"));
    const timestamp = String(Math.floor(Date.now() / 1000));
    // Express podaje nagłówki małymi literami — tak jak w przykładzie.
    const headers = {
      "x-timestamp": timestamp,
      "x-signature": signPartnerEvent(secret, timestamp, body),
    };

    expect(verify(secret, headers, body)).toBe(true);
    expect(verify(secret, headers, body.replace("TEA-", "XXX-"))).toBe(false);
    expect(verify("whsec_inny", headers, body)).toBe(false);
    expect(verify(secret, { "x-timestamp": timestamp }, body)).toBe(false);

    const old = String(Number(timestamp) - 10 * 60);
    expect(
      verify(
        secret,
        {
          "x-timestamp": old,
          "x-signature": signPartnerEvent(secret, old, body),
        },
        body,
      ),
    ).toBe(false);
  });

  it("przykładowe zdarzenia mają kształt { id, type, createdAt, data } bez danych klienta", () => {
    for (const type of ["ticket.purchased", "reservation.expired"]) {
      const event = exampleBody(type);
      expect(Object.keys(event).sort()).toEqual([
        "createdAt",
        "data",
        "id",
        "type",
      ]);
      expect(event.type).toBe(type);
      const data = event.data as Record<string, unknown>;
      expect(event.id).toBe(`${type}:${data.reservationId}`);
      expect(data).not.toHaveProperty("email");
      expect(data).not.toHaveProperty("customerName");
    }
  });
});
