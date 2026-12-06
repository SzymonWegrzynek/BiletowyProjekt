import { ensureIndexes, getClient, partnersCollection } from "../lib/db.ts";
import { generateApiKey, hashApiKey } from "../lib/partners.ts";

// Etap V: klucze testowe partner-a i partner-b (dla nauczyciela).
// pnpm partners:setup            — tworzy brakujących partnerów, wypisuje ich klucze
// pnpm partners:setup --rotate   — nowe klucze dla obu (stare przestają działać)
// Klucz jest wypisywany TYLKO raz — w bazie zostaje sam hash. Nie wklejaj
// kluczy do repo ani do Trello; przekaż je prywatnie.
const PARTNERS = [
  { _id: "partner-a", name: "Partner A (test)" },
  { _id: "partner-b", name: "Partner B (test)" },
];

async function setupPartners() {
  const rotate = process.argv.includes("--rotate");
  try {
    await ensureIndexes();
    const partners = partnersCollection();
    for (const { _id, name } of PARTNERS) {
      const existing = await partners.findOne(
        { _id },
        { projection: { _id: 1 } },
      );
      if (existing && !rotate) {
        console.info(
          `${_id}: już istnieje — klucz bez zmian (--rotate = nowy)`,
        );
        continue;
      }
      const key = generateApiKey();
      await partners.updateOne(
        { _id },
        {
          $set: { name, keyHash: hashApiKey(key) },
          $setOnInsert: { createdAt: new Date() },
          $unset: { disabledAt: "" },
        },
        { upsert: true },
      );
      console.info(`${_id}: ${key}`);
    }
  } finally {
    await getClient().close();
  }
}

await setupPartners();
