import type { Event } from "./schemas.ts";
export const SEED_EVENTS: Event[] = [
  {
    _id: "dziady",
    title: "Dziady",
    date: "2026-11-14",
    time: "19:00",
    stage: "Duża Scena",
    price: 6000,
  },
  {
    _id: "wesele",
    title: "Wesele",
    date: "2026-11-21",
    time: "19:00",
    stage: "Duża Scena",
    price: 6000,
  },
  {
    _id: "kordian",
    title: "Kordian",
    date: "2026-11-28",
    time: "18:00",
    stage: "Scena Kameralna",
    price: 4500,
  },
  {
    _id: "waitlist-test",
    title: "Lista oczekujących — próba dwóch miejsc",
    date: "2026-12-15",
    time: "19:00",
    stage: "Scena Kameralna",
    price: 4500,
    seats: ["A1", "A2"],
  },
];
