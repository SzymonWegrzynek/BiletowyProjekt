import { createHash } from "node:crypto";
import { MongoServerError, ObjectId } from "mongodb";
import { idempotencyKeysCollection } from "@/lib/db";
import { partnerError } from "@/lib/errors";
import type { IdempotencyRecord } from "@/lib/schemas";

// Etap V, karta A — Idempotency-Key w API partnera (jak w API Stripe'a).
// Partner, który ponawia żądanie po timeoucie, nie tworzy drugiej rezerwacji.
//
// Kolejność rozstrzyga baza, nie if-y: insertOne rekordu "processing" na
// unikalnym indeksie { partnerId, key }. Kto go wstawił, wykonuje żądanie;
// reszta trafia na E11000 i dostaje zapamiętaną odpowiedź, 409 (w toku)
// albo 422 (to samo id, inne ciało). Klucze żyją 24 h (indeks TTL).

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
// Żądanie, które przerwało się w połowie (np. timeout funkcji), zostawia
// "processing". Po tym czasie ponowienie może przejąć klucz — rezerwacja i
// tak jest idempotentna dla tego samego partnera i tych samych danych.
export const CLAIM_LEASE_MS = 30_000;
const MAX_KEY_LENGTH = 255;
const DUPLICATE_KEY = 11000;

// Nagłówek z klucza: brak → null; pusty, za długi albo ze znakami spoza
// ASCII → problem (400).
export function idempotencyKeyProblem(key: string): string | null {
  if (!key.trim()) return "Idempotency-Key nie może być pusty";
  if (key.length > MAX_KEY_LENGTH) {
    return `Idempotency-Key może mieć najwyżej ${MAX_KEY_LENGTH} znaków`;
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    return "Idempotency-Key może zawierać tylko widoczne znaki ASCII";
  }
  return null;
}

// JSON z posortowanymi kluczami: { a, b } i { b, a } to to samo żądanie.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

// Odcisk żądania: operacja + ciało. Zły JSON liczymy z surowego tekstu.
export function requestFingerprint(operation: string, rawBody: string): string {
  let body: string;
  try {
    body = canonical(JSON.parse(rawBody));
  } catch {
    body = `raw:${rawBody}`;
  }
  return createHash("sha256").update(`${operation}\n${body}`).digest("hex");
}

function replay(record: IdempotencyRecord): Response {
  const { status, body } = record.response!;
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "Idempotent-Replayed": "true" },
  });
}

type Claim = { record: IdempotencyRecord } | { response: Response };

async function claimKey(
  partnerId: string,
  key: string,
  requestHash: string,
  now: Date,
): Promise<Claim> {
  const keys = idempotencyKeysCollection();
  // Kilka okrążeń tylko na rzadkie przypadki: rekord zniknął między E11000
  // a odczytem albo był po terminie, a TTL jeszcze go nie sprzątnął.
  for (let round = 0; round < 3; round++) {
    const record: IdempotencyRecord = {
      _id: new ObjectId(),
      partnerId,
      key,
      requestHash,
      status: "processing",
      createdAt: now,
      lockedAt: now,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    };
    try {
      await keys.insertOne(record);
      return { record };
    } catch (error) {
      if (!(
        error instanceof MongoServerError && error.code === DUPLICATE_KEY
      )) {
        throw error;
      }
    }

    const existing = await keys.findOne({ partnerId, key });
    if (!existing) continue;
    if (existing.expiresAt <= now) {
      await keys.deleteOne({ _id: existing._id, expiresAt: { $lte: now } });
      continue;
    }
    if (existing.requestHash !== requestHash) {
      return { response: partnerError("IDEMPOTENCY_MISMATCH") };
    }
    if (existing.status === "done" && existing.response) {
      return { response: replay(existing) };
    }
    // processing: przejęcie tylko po wygaśnięciu dzierżawy i tylko przez
    // jednego (warunek na lockedAt — drugi przejmujący już nie trafi).
    const lockedAt = existing.lockedAt ?? existing.createdAt;
    if (lockedAt.getTime() <= now.getTime() - CLAIM_LEASE_MS) {
      const taken = await keys.findOneAndUpdate(
        { _id: existing._id, status: "processing", lockedAt },
        { $set: { lockedAt: now } },
        { returnDocument: "after" },
      );
      if (taken) return { record: taken };
    }
    return {
      response: partnerError("IDEMPOTENCY_IN_PROGRESS", undefined, {
        "Retry-After": "1",
      }),
    };
  }
  return {
    response: partnerError("IDEMPOTENCY_IN_PROGRESS", undefined, {
      "Retry-After": "1",
    }),
  };
}

// Wykonuje `run` najwyżej raz dla (partnerId, key). Odpowiedzi 2xx i 4xx są
// zapamiętywane (jak w Stripe), 5xx i wyjątki zwalniają klucz — można ponowić.
export async function withIdempotency(
  partnerId: string,
  key: string,
  requestHash: string,
  now: Date,
  run: () => Promise<Response>,
): Promise<Response> {
  const claim = await claimKey(partnerId, key, requestHash, now);
  if ("response" in claim) return claim.response;
  const { record } = claim;
  const keys = idempotencyKeysCollection();
  const release = () =>
    keys.deleteOne({ _id: record._id, status: "processing" });

  let response: Response;
  try {
    response = await run();
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
  if (response.status >= 500) {
    await release();
    return response;
  }
  const body: unknown = await response.clone().json();
  await keys.updateOne(
    { _id: record._id, status: "processing" },
    {
      $set: { status: "done", response: { status: response.status, body } },
      $unset: { lockedAt: "" },
    },
  );
  return response;
}
