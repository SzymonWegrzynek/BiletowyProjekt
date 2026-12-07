import { apiError } from "@/lib/errors";
import { readEventView } from "@/lib/event-view";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  // Kolejka (Etap IV) i wysyłka zdarzeń partnera (Etap V) ruszają w środku.
  const view = await readEventView(id);
  if (!view) return apiError("NOT_FOUND", "Nie ma takiego spektaklu");
  return Response.json(view);
}
