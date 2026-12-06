const ERRORS = {
  RESERVATION_UNAVAILABLE: {
    status: 503,
    message: "Nie udało się odczytać rezerwacji. Spróbuj ponownie.",
  },
  VALIDATION_ERROR: { status: 400, message: "Niepoprawne dane" },
  NOT_FOUND: { status: 404, message: "Nie znaleziono" },
  SEAT_TAKEN: {
    status: 409,
    message: "Ktoś był szybszy — wybierz inne miejsce",
  },
  RESERVATION_EXPIRED: {
    status: 410,
    message: "Rezerwacja wygasła, miejsce wróciło do puli",
  },
  ALREADY_PAID: {
    status: 409,
    message: "Ta rezerwacja jest już opłacona",
  },
  INSUFFICIENT_POINTS: {
    status: 409,
    message: "Masz za mało punktów. Odśwież saldo i wybierz mniej punktów.",
  },
  // Etap IV: zapis na listę oczekujących tylko na wyprzedanym wydarzeniu.
  NOT_SOLD_OUT: {
    status: 409,
    message: "Są jeszcze wolne miejsca — zarezerwuj miejsce zamiast czekać",
  },
  // Etap V: API partnera i MCP.
  UNAUTHORIZED: {
    status: 401,
    message:
      "Brak albo niepoprawny klucz API (nagłówek Authorization: Bearer <klucz>)",
  },
  // Ten sam Idempotency-Key z innym ciałem żądania (jak idempotency_error w Stripe).
  IDEMPOTENCY_MISMATCH: {
    status: 422,
    message: "Ten Idempotency-Key był już użyty z innymi danymi",
  },
  // Żądanie z tym samym Idempotency-Key jest jeszcze w toku.
  IDEMPOTENCY_IN_PROGRESS: {
    status: 409,
    message: "Żądanie z tym Idempotency-Key jest jeszcze przetwarzane",
  },
  // Rezerwację z MCP opłaca użytkownik przez Stripe — partner jej nie potwierdza.
  NOT_CONFIRMABLE: {
    status: 409,
    message: "Tej rezerwacji nie można potwierdzić bez płatności",
  },
  RATE_LIMITED: {
    status: 429,
    message: "Za dużo prób rezerwacji. Spróbuj ponownie za chwilę.",
  },
  PAYMENT_UNAVAILABLE: {
    status: 503,
    message: "Płatności chwilowo niedostępne, spróbuj za chwilę",
  },
  LOYALTY_UNAVAILABLE: {
    status: 503,
    message: "Usługa punktów jest chwilowo niedostępna. Spróbuj ponownie.",
  },
} as const;

export type ErrorCode = keyof typeof ERRORS;

// Format z kontraktu: { error: "komunikat po polsku", code: "KOD" }.
export function apiError(
  code: ErrorCode,
  message?: string,
  headers?: HeadersInit,
): Response {
  const { status, message: defaultMessage } = ERRORS[code];
  return Response.json(
    { error: message ?? defaultMessage, code },
    { status, headers },
  );
}

// Etap V: format błędów API partnera i MCP z kontraktu PDF —
// { error: { code, message } }. Publiczne API zostaje przy apiError().
export function partnerError(
  code: ErrorCode,
  message?: string,
  headers?: HeadersInit,
): Response {
  const { status, message: defaultMessage } = ERRORS[code];
  return Response.json(
    { error: { code, message: message ?? defaultMessage } },
    { status, headers },
  );
}

export function errorStatus(code: ErrorCode): number {
  return ERRORS[code].status;
}

export function errorMessage(code: ErrorCode): string {
  return ERRORS[code].message;
}
