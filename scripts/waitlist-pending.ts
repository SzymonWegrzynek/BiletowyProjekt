import { getClient } from "../lib/db.ts";
import { advanceWaitlist, listWaitlistWork } from "../lib/waitlist-queue.ts";

// pnpm waitlist:pending            — pokazuje kolejki z aktywnymi wpisami
// pnpm waitlist:pending --finish   — przesuwa je (bezpieczne do ponawiania)
// --event=waitlist-test             — tylko jedno wydarzenie
//
// Kolejkę przesuwają zwykłe żądania (CLAUDE.md, „Etap IV”). Skrypt jest do
// diagnostyki i na wypadek, gdy przez dłuższy czas nikt nie otwiera strony.
const MAX_STEPS = 20;

async function main() {
  const finish = process.argv.includes("--finish");
  const eventArg = process.argv.find((arg) => arg.startsWith("--event="));
  const only = eventArg?.slice("--event=".length).trim();
  try {
    const work = (await listWaitlistWork()).filter(
      (w) => !only || w.eventId === only,
    );
    if (work.length === 0) console.info("Brak aktywnych kolejek.");
    for (const w of work) {
      console.info(
        `${w.eventId}: czeka ${w.waiting}, oferty ${w.offered}` +
          ` (po terminie: ${w.expiredOffers})` +
          `, maile do wysłania: ${w.mailsWaiting}` +
          (w.mailsBlocked ? `, maile zablokowane: ${w.mailsBlocked}` : ""),
      );
    }

    if (finish) {
      for (const { eventId } of work) {
        const total = { closed: 0, offered: 0, mails: 0 };
        for (let step = 0; step < MAX_STEPS; step++) {
          const report = await advanceWaitlist(eventId);
          total.closed += report.closed;
          total.offered += report.offered;
          total.mails += report.mails;
          if (report.closed + report.offered + report.mails === 0) break;
        }
        console.info(
          `${eventId}: zamknięte oferty ${total.closed}, nowe oferty ${total.offered}, wysłane maile ${total.mails}`,
        );
      }
    }
  } finally {
    await getClient().close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
