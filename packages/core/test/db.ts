import { createDb, type Db } from "@woolrus/db";
import type { Actor, UserActor } from "../src/permissions";
import { defaultZone } from "../src/zones/service";

export function testDb(): Db {
  return createDb(process.env.TEST_DATABASE_URL);
}

/** Empties every table except Prisma's migration log. */
export async function resetDb(db: Db): Promise<void> {
  const rows = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const tables = rows.map((r) => `"public"."${r.tablename}"`).join(", ");
  if (tables) await db.$executeRawUnsafe(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
}

/**
 * A user with `roles`, working in the default zone like every new user (SPEC-zones "Zone access"),
 * or in `zoneIds` when given ([] for none).
 */
export async function createActor(
  db: Db,
  roles: Actor["roles"],
  { zoneIds }: { zoneIds?: readonly string[] } = {},
): Promise<UserActor> {
  const zones = zoneIds ?? [(await defaultZone(db)).id];
  const user = await db.user.create({
    data: {
      name: "Test User",
      email: `${crypto.randomUUID()}@example.test`,
      roles: [...roles],
      zones: { create: zones.map((zoneId) => ({ zoneId })) },
    },
  });
  return { userId: user.id, roles, stationId: null };
}

/** The default zone's id: where test orders land unless a test puts them elsewhere. */
export async function standardZoneId(db: Db): Promise<string> {
  return (await defaultZone(db)).id;
}
