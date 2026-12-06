import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { ObjectId, type WithId } from "mongodb";
import { after } from "next/server";
import { partnerEventsCollection, partnerWebhooksCollection } from "@/lib/db";
import { promoteDueExpiries } from "@/lib/partner-events";
import type { PartnerEvent, PartnerWebhook } from "@/lib/schemas";

// Etap V, karta B (Olek) — adresy partnera i wysyłka zdarzeń z outboxa
// `partnerEvents` (lib/partner-events.ts tworzy zdarzenia, ten moduł je wysyła).
//
// Gwarancja: każde zdarzenie dociera do partnera CO NAJMNIEJ RAZ. Ponowienie
// ma to samo `id` (partner odrzuca duplikat), nowy X-Timestamp i nowy podpis.
// Wysyłka nigdy nie jest częścią transakcji sprzedaży — awaria partnera nie
// blokuje confirm ani płatności, najwyżej przesuwa zdarzenie na później.

// ─── Rejestracja adresu ─────────────────────────────────────────────────────

const SECRET_PREFIX = "whsec_";

export function generateWebhookSecret(): string {
  return SECRET_PREFIX + randomBytes(24).toString("base64url");
}

// Sieci, do których nie wysyłamy (SSRF): loopback, prywatne, link-local,
// CGNAT, multicast, zarezerwowane. Sprawdzamy przy rejestracji (adres IP
// wpisany wprost) i przy każdej wysyłce (adres, na który wskazuje DNS).
const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "");
  const version = isIP(ip);
  if (version === 4) return BLOCKED.check(ip, "ipv4");
  if (version === 6) {
    // ::ffff:10.0.0.1 — IPv4 w zapisie IPv6.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
    if (mapped) return BLOCKED.check(mapped, "ipv4");
    return BLOCKED.check(ip, "ipv6");
  }
  return false;
}

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home",
  ".intranet",
];

// null = adres w porządku; inaczej komunikat dla partnera (400).
export function webhookUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Niepoprawny adres URL";
  }
  if (url.protocol !== "https:") return "Adres musi zaczynać się od https://";
  if (url.username || url.password) {
    return "Adres nie może zawierać loginu ani hasła";
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    host === "localhost" ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return "Adres nie może wskazywać na sieć lokalną";
  }
  const ip = host.replace(/^\[|\]$/g, "");
  if (isIP(ip)) {
    if (isPrivateAddress(ip)) {
      return "Adres nie może wskazywać na sieć prywatną";
    }
  } else if (!host.includes(".")) {
    return "Adres musi mieć pełną nazwę domeny";
  }
  return null;
}

export type RegisteredWebhook = { webhookId: string; secret: string };

export async function registerWebhook(
  partnerId: string,
  url: string,
  now = new Date(),
): Promise<RegisteredWebhook> {
  const secret = generateWebhookSecret();
  const { insertedId } = await partnerWebhooksCollection().insertOne({
    _id: new ObjectId(),
    partnerId,
    url,
    secret,
    active: true,
    createdAt: now,
  });
  return { webhookId: insertedId.toHexString(), secret };
}

export type DisabledWebhook = { webhookId: string; active: false };

// Wyłącza adres partnera. Idempotentne: ponowne DELETE → ta sama odpowiedź.
// Cudzy albo nieistniejący adres → null (route odpowiada 404).
export async function disableWebhook(
  partnerId: string,
  webhookId: string,
  now = new Date(),
): Promise<DisabledWebhook | null> {
  if (!ObjectId.isValid(webhookId) || !/^[0-9a-f]{24}$/i.test(webhookId)) {
    return null;
  }
  const _id = new ObjectId(webhookId);
  const webhooks = partnerWebhooksCollection();
  const result = await webhooks.updateOne(
    { _id, partnerId, active: true },
    { $set: { active: false, disabledAt: now } },
  );
  if (result.matchedCount === 0) {
    // Już wyłączony (ponowne DELETE) albo nie ma / cudzy.
    const existing = await webhooks.findOne(
      { _id, partnerId },
      { projection: { _id: 1 } },
    );
    if (!existing) return null;
  }
  return { webhookId: _id.toHexString(), active: false };
}

// ─── Podpis ─────────────────────────────────────────────────────────────────

// X-Signature = HMAC-SHA256("<X-Timestamp>.<ciało>") sekretem partnera, hex.
// Liczony z DOKŁADNIE wysyłanego tekstu ciała (jak podpis Stripe'a).
export function signPartnerEvent(
  secret: string,
  timestamp: string,
  body: string,
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${body}`, "utf8")
    .digest("hex");
}

export type PartnerEventBody = {
  id: string;
  type: PartnerEvent["type"];
  createdAt: string;
  data: PartnerEvent["data"];
};

export function partnerEventBody(event: PartnerEvent): PartnerEventBody {
  return {
    id: event._id,
    type: event.type,
    createdAt: event.createdAt.toISOString(),
    data: event.data,
  };
}

// ─── Wysyłka ────────────────────────────────────────────────────────────────

export const DELIVERY_TIMEOUT_MS = 5_000;
export const MAX_DELIVERY_ATTEMPTS = 8;
// Ile zdarzeń jedno wywołanie najwyżej wysyła (wyzwalacz w żądaniu).
export const DELIVERY_STEP_LIMIT = 5;
// Zdarzenie wzięte do wysyłki jest „zajęte” przez ten czas — równoległy
// wyzwalacz go nie weźmie. Dłużej niż wysyłka na kilka adresów z timeoutem.
const CLAIM_LEASE_MS = 60_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;

// Odstęp po n-tej nieudanej próbie: 30 s, 1 min, 2 min, … (najwyżej 6 h).
export function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

export type HostResolver = (hostname: string) => Promise<string[]>;

const resolveWithDns: HostResolver = async (hostname) => {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  return addresses.map((entry) => entry.address);
};

export type DeliveryOptions = {
  now?: Date;
  limit?: number;
  // Tylko zdarzenia tego partnera (testy, ręczne dokańczanie).
  partnerId?: string;
  fetchImpl?: typeof fetch;
  resolveHost?: HostResolver;
};

export type DeliveryReport = {
  expired: number; // reservation.expired, które przeszły w pending
  sent: number;
  retried: number;
  failed: number;
};

type PostResult = { ok: true } | { ok: false; error: string };

async function postToWebhook(
  webhook: PartnerWebhook,
  body: string,
  now: Date,
  fetchImpl: typeof fetch,
  resolveHost: HostResolver,
): Promise<PostResult> {
  const problem = webhookUrlProblem(webhook.url);
  if (problem) return { ok: false, error: problem };

  // DNS może wskazać sieć prywatną mimo publicznie wyglądającej nazwy.
  const host = new URL(webhook.url).hostname.replace(/^\[|\]$/g, "");
  if (!isIP(host)) {
    let addresses: string[];
    try {
      addresses = await resolveHost(host);
    } catch {
      return { ok: false, error: `Nie znaleziono adresu ${host}` };
    }
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
      return { ok: false, error: "Adres wskazuje na sieć prywatną" };
    }
  }

  // Nowy przy każdej próbie (partner sprawdza świeżość), podpis też nowy.
  const timestamp = String(Math.floor(now.getTime() / 1000));
  try {
    const response = await fetchImpl(webhook.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "kasa-teatru-webhooks/1",
        "X-Timestamp": timestamp,
        "X-Signature": signPartnerEvent(webhook.secret, timestamp, body),
      },
      body,
      // Przekierowanie mogłoby prowadzić do sieci prywatnej — nie idziemy za nim.
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    if (response.status >= 200 && response.status < 300) return { ok: true };
    return { ok: false, error: `HTTP ${response.status}` };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return {
        ok: false,
        error: `Brak odpowiedzi w ${DELIVERY_TIMEOUT_MS / 1000} s`,
      };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Błąd połączenia",
    };
  }
}

// Bierze jedno zdarzenie do wysyłki warunkowym zapisem (pending i nextAttemptAt
// <= now → przesunięte o lease, attempts + 1). Dwa równoległe wyzwalacze nigdy
// nie dostaną tego samego zdarzenia, a przerwana wysyłka wraca po lease.
function claimNext(
  now: Date,
  partnerId: string | undefined,
): Promise<WithId<PartnerEvent> | null> {
  return partnerEventsCollection().findOneAndUpdate(
    {
      status: "pending",
      nextAttemptAt: { $lte: now },
      ...(partnerId ? { partnerId } : {}),
    },
    {
      $set: {
        nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS),
        lastAttemptAt: now,
        updatedAt: now,
      },
      $inc: { attempts: 1 },
    },
    { sort: { nextAttemptAt: 1 }, returnDocument: "after" },
  );
}

type Outcome = "sent" | "retried" | "failed";

async function deliverOne(
  event: WithId<PartnerEvent>,
  now: Date,
  fetchImpl: typeof fetch,
  resolveHost: HostResolver,
): Promise<Outcome> {
  const events = partnerEventsCollection();
  const delivered = new Set(event.deliveredTo ?? []);
  // Adresy czytamy przy każdej próbie: wyłączony w trakcie ponowień nie
  // dostaje już niczego.
  const webhooks = await partnerWebhooksCollection()
    .find({ partnerId: event.partnerId, active: true })
    .toArray();
  const targets = webhooks.filter((w) => !delivered.has(w._id.toHexString()));

  const body = JSON.stringify(partnerEventBody(event));
  const errors: string[] = [];
  for (const webhook of targets) {
    const result = await postToWebhook(
      webhook,
      body,
      now,
      fetchImpl,
      resolveHost,
    );
    if (result.ok) {
      const webhookId = webhook._id.toHexString();
      delivered.add(webhookId);
      // Od razu, żeby przerwana wysyłka nie powtórzyła tego adresu.
      await events.updateOne(
        { _id: event._id },
        { $addToSet: { deliveredTo: webhookId } },
      );
    } else {
      errors.push(result.error);
    }
  }

  const sameAttempt = {
    _id: event._id,
    status: "pending" as const,
    attempts: event.attempts,
  };

  if (errors.length === 0) {
    if (delivered.size === 0) {
      // Partner nie ma (już) aktywnego adresu — nie ma dokąd wysłać.
      await events.updateOne(sameAttempt, {
        $set: {
          status: "failed",
          lastError: "Brak aktywnego adresu webhooka",
          updatedAt: now,
        },
        $unset: { nextAttemptAt: "" },
      });
      return "failed";
    }
    await events.updateOne(sameAttempt, {
      $set: { status: "sent", sentAt: now, updatedAt: now },
      $unset: { nextAttemptAt: "", lastError: "" },
    });
    return "sent";
  }

  const lastError = errors.join("; ").slice(0, 500);
  if (event.attempts >= MAX_DELIVERY_ATTEMPTS) {
    await events.updateOne(sameAttempt, {
      $set: { status: "failed", lastError, updatedAt: now },
      $unset: { nextAttemptAt: "" },
    });
    return "failed";
  }
  await events.updateOne(sameAttempt, {
    $set: {
      nextAttemptAt: new Date(now.getTime() + retryDelayMs(event.attempts)),
      lastError,
      updatedAt: now,
    },
  });
  return "retried";
}

// Wysyłka zdarzeń `pending`. Najpierw rozstrzyga wygaśnięcia, których czas
// minął (bez crona: rezerwacja partnera wygasa także wtedy, gdy nikt jej nie
// odczytuje — wykryje ją pierwszy wyzwalacz po expiresAt).
export async function deliverPartnerEvents(
  options: DeliveryOptions = {},
): Promise<DeliveryReport> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? DELIVERY_STEP_LIMIT;
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveHost = options.resolveHost ?? resolveWithDns;

  const promoted = await promoteDueExpiries(now, limit, options.partnerId);
  const report: DeliveryReport = {
    expired: promoted.expired,
    sent: 0,
    retried: 0,
    failed: 0,
  };
  for (let i = 0; i < limit; i++) {
    const event = await claimNext(now, options.partnerId);
    if (!event) break;
    report[await deliverOne(event, now, fetchImpl, resolveHost)]++;
  }
  return report;
}

export async function deliverPartnerEventsQuietly(
  options: DeliveryOptions = {},
): Promise<void> {
  try {
    await deliverPartnerEvents(options);
  } catch (error) {
    console.error("Zdarzenia partnera: wysyłka nieudana", error);
  }
}

// Wyzwalacz w żądaniu: wysyłka PO odpowiedzi (Vercel czeka na nią przez
// waitUntil), więc wolny partner nie spowalnia naszych odpowiedzi.
// Poza żądaniem (testy, skrypty) nic nie robi — dokończy następny wyzwalacz
// albo dzienny cron (/api/cron/partner-events).
export function deliverPartnerEventsInBackground(): void {
  try {
    after(() => deliverPartnerEventsQuietly());
  } catch {
    // after() poza zakresem żądania.
  }
}
