import { connection } from "next/server";
import { listEvents } from "@/lib/event-view";

export async function GET() {
  // Bez tego build prerenderuje listę i zamraża ją do następnego deployu.
  await connection();
  return Response.json(await listEvents());
}
