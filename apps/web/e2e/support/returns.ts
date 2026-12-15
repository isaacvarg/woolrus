import { expect, type Page } from "@playwright/test";
import { createDb, type ReturnStatus } from "@woolrus/db";
import { createOrder } from "./orders";

const db = createDb();

/**
 * A return on a Completed order of its own, written straight to the database in `status`; it goes
 * with the order in `deleteCreatedOrders`. Working tabs list the oldest first, so `createdAt`
 * defaults to long ago to keep the test's rows on the first page whatever else the dev stack holds.
 */
export async function createReturn({
  status,
  prepaidLabel = false,
  createdAt = new Date("2001-01-01T00:00:00Z"),
  closedAt = null,
  ownProduct = false,
}: {
  status: ReturnStatus;
  prepaidLabel?: boolean;
  createdAt?: Date;
  closedAt?: Date | null;
  /** Gives the line a product of its own (deleted with the order), e.g. to make it need a lot. */
  ownProduct?: boolean;
}) {
  const order = await createOrder({
    status: "COMPLETED",
    quantity: 2,
    lineName: "Candle",
    ownProduct,
  });
  const item = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  const rmaNumber = `R${order.number}-1`;
  await db.returnRequest.create({
    data: {
      orderId: order.id,
      rmaNumber,
      status,
      reason: "Wrong scent",
      prepaidLabel,
      prepaidReason: prepaidLabel ? "Our error" : null,
      createdAt,
      closedAt,
      items: { create: [{ orderItemId: item.id, quantity: 2 }] },
    },
  });
  return { order, rmaNumber };
}

const api = "/api/v1";

/** The response's JSON, after checking it succeeded. */
export async function ok<T>(
  response: Promise<{ ok(): boolean; status(): number; json(): Promise<T> }>,
) {
  const r = await response;
  expect(r.ok(), `${r.status()}`).toBe(true);
  return r.json();
}

/**
 * ShipStation on, synced, with only Demo Ground's demo_ground service on. Provider accounts are
 * global: call it inside `withSettingsLock` and delete the credentials afterwards.
 */
export async function enableShipStation(admin: Page) {
  const shipping = `${api}/shipping`;
  await ok(
    admin.request.put(`${shipping}/providers/SHIPSTATION/credentials`, {
      data: { credentials: { apiKey: "e2e-returns" } },
    }),
  );
  await ok(
    admin.request.post(`${shipping}/providers/SHIPSTATION/enabled`, { data: { enabled: true } }),
  );
  await ok(admin.request.post(`${shipping}/providers/SHIPSTATION/sync`));
  type Config = {
    provider: string;
    carriers: { id: string; name: string; services: { id: string; code: string }[] }[];
  }[];
  const config = await ok<Config>(admin.request.get(`${shipping}/config`));
  for (const c of config.find((p) => p.provider === "SHIPSTATION")?.carriers ?? []) {
    const on = c.name === "Demo Ground";
    await ok(admin.request.post(`${shipping}/carriers/${c.id}/enabled`, { data: { enabled: on } }));
    for (const s of c.services) {
      await ok(
        admin.request.post(`${shipping}/services/${s.id}/enabled`, {
          data: { enabled: on && s.code === "demo_ground" },
        }),
      );
    }
  }
}
