import { describe, expect, it } from "vitest";
import { lineWorkers } from "./line-workers";

const person = (id: string, name: string) => ({
  id,
  name,
  email: `${id}@example.test`,
  avatarKey: null,
});
const ada = person("0193c0de-0000-7000-8000-0000000000a1", "Ada");
const bo = person("0193c0de-0000-7000-8000-0000000000b2", "Bo");
const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 9, minute));

describe("lineWorkers", () => {
  it("gives one entry per person, summing units and keeping their latest time, oldest first", () => {
    expect(
      lineWorkers([
        { user: bo, at: at(20), quantity: 1 },
        { user: ada, at: at(5), quantity: 2 },
        { user: ada, at: at(10), quantity: 1 },
      ]),
    ).toEqual([
      { user: { id: ada.id, name: "Ada", avatarUrl: null }, at: at(10), quantity: 3 },
      { user: { id: bo.id, name: "Bo", avatarUrl: null }, at: at(20), quantity: 1 },
    ]);
  });

  it("skips work with no person (a deleted user) or not done yet", () => {
    expect(
      lineWorkers([
        { user: null, at: at(5), quantity: 2 },
        { user: ada, at: null, quantity: 1 },
      ]),
    ).toEqual([]);
  });
});
