import type { Event } from "./schemas.ts";
export const WAITLIST_TEST_EVENT: Event = {
  _id: "waitlist-test",
  title: "Wieczór teatralny — lista oczekujących",
  date: "2026-12-15",
  time: "19:00",
  stage: "Scena Kameralna",
  price: 4500,
  seats: ["A1", "A2"],
};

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
  // Etap IV: wydarzenie z kontraktu z dokładnie dwoma miejscami — na nim
  // demo i testy listy oczekujących (zarezerwuj oba → soldOut → kolejka).
  WAITLIST_TEST_EVENT,
];
