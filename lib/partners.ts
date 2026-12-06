import { createHash, randomBytes } from "node:crypto";
import { partnersCollection } from "./db.ts";
import type { Partner } from "./schemas.ts";

// Etap V — klucze partnerów. Klucz przychodzi w `Authorization: Bearer <klucz>`
// (API partnera i MCP). W bazie jest tylko SHA-256, więc wyciek bazy nie daje
// kluczy. Klucze są długie i losowe, więc zwykły (nie wolny) hash wystarcza.

const KEY_PREFIX = "pk_test_";
const MAX_KEY_LENGTH = 200;

export function generateApiKey(): string {
  return KEY_PREFIX + randomBytes(24).toString("base64url");
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

// "Bearer abc" → "abc". Brak nagłówka, inny schemat albo pusty klucz → null.
export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  const token = match?.[1];
  if (!token || token.length > MAX_KEY_LENGTH) return null;
  return token;
}

export type AuthenticatedPartner = Pick<Partner, "_id" | "name">;

// Klucz → aktywny partner albo null (route odpowiada wtedy 401 UNAUTHORIZED).
// Wspólne dla /api/partner/v1 (karta A) i /api/mcp (karta C).
export async function findPartnerByKey(
  key: string | null,
): Promise<AuthenticatedPartner | null> {
  if (!key) return null;
  const partner = await partnersCollection().findOne(
    { keyHash: hashApiKey(key), disabledAt: { $exists: false } },
    { projection: { _id: 1, name: 1 } },
  );
  return partner ?? null;
}

export function authenticatePartner(
  request: Request,
): Promise<AuthenticatedPartner | null> {
  return findPartnerByKey(bearerToken(request));
}
