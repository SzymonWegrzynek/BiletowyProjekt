import { createResendWebhookHandler } from "@/lib/server/resend-webhook";
import { markOfferMissed } from "@/lib/waitlist-queue";

export const runtime = "nodejs";

export const POST = createResendWebhookHandler({ markOfferMissed });
