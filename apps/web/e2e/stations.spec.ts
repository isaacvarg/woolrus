import { createHash, randomBytes } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { hashBadgeCode, hashPin } from "@woolrus/core";
import { createDb, type Role } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { openNav } from "./support/nav";
import { withSettingsLock } from "./support/settings-lock";
import { chooseTile } from "./support/stations";

const db = createDb();
const unique = () => crypto.randomUUID().slice(0, 8);

/** Makes `page`'s device a fresh station, as registering one would, without the admin dance. */
async function becomeStation(page: Page, baseURL: string | undefined) {
  const token = randomBytes(32).toString("base64url");
  const station = await db.station.create({
    data: {
      name: `E2E Station ${unique()}`,
      tokenHash: createHash("sha256").update(token).digest("hex"),
    },
  });
  await page
    .context()
    .addCookies([{ name: "woolrus_station", value: token, url: baseURL, httpOnly: true }]);
  return station;
}

/** A floor worker with a unique name, a PIN and a badge. */
async function worker(roles: Role[]) {
  const pin = "482916";
  const badge = `WRB-E2E${unique().toUpperCase()}`;
  const user = await db.user.create({
    data: {
      name: `E2E Worker ${unique()}`,
      email: `e2e-${crypto.randomUUID()}@example.test`,
      roles,
      pinHash: await hashPin(pin),
      badgeCode: hashBadgeCode(badge),
    },
  });
  return { ...user, pin, badge };
}

test("an admin makes this device a station, and revoking it sends the device to sign-in", async ({
  page,
  browser,
}) => {
  const admin = await signInAs(page, ["ADMIN"]);
  const name = `E2E Pack ${crypto.randomUUID().slice(0, 8)}`;

  await page.goto("/stations");
  await page.getByRole("button", { name: "Make this device a station" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: "Make it a station" }).click();

  // The lock screen, full screen, with the station's name.
  await expect(page).toHaveURL(/\/station$/);
  await expect(page.getByRole("heading", { name })).toBeVisible();

  // The token is only in an httpOnly cookie (StationSummary has no field for it; core tests check
  // the body), and the admin's own session on the device is over.
  const cookie = (await page.context().cookies()).find((c) => c.name === "woolrus_station");
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax" });
  expect(cookie?.expires).toBeGreaterThan(Date.now() / 1000 + 399 * 86_400);
  expect(await db.session.count({ where: { userId: admin.id } })).toBe(0);

  // Locked: app pages go to the lock screen and the API says so; the station itself answers.
  await page.goto("/boxes");
  await expect(page).toHaveURL(/\/station$/);
  const me = await page.request.get("/api/v1/me");
  expect(me.status()).toBe(401);
  expect(await me.json()).toMatchObject({ data: { messageKey: "errors.station.locked" } });
  const status = await page.request.get("/api/v1/station");
  expect(await status.json()).toMatchObject({ name });

  // Another admin, on a desktop, revokes it.
  const desk = await (await browser.newContext()).newPage();
  await signInAs(desk, ["ADMIN"]);
  await desk.goto("/stations");
  const row = desk.getByRole("row").filter({ hasText: name });
  await row.getByRole("button", { name: `Actions for ${name}` }).click();
  await desk.getByRole("menuitem", { name: "Revoke" }).click();
  await desk.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
  await expect(row).toContainText("Revoked");

  await page.goto("/boxes");
  await expect(page).toHaveURL(/\/sign-in$/);
  expect(
    (await page.context().cookies()).find((c) => c.name === "woolrus_station"),
  ).toBeUndefined();
});

test("an admin renames a station", async ({ page }) => {
  await signInAs(page, ["ADMIN"]);
  const station = await db.station.create({
    data: { name: `E2E Old ${crypto.randomUUID().slice(0, 8)}`, tokenHash: crypto.randomUUID() },
  });
  const renamed = `E2E New ${crypto.randomUUID().slice(0, 8)}`;

  await page.goto("/stations");
  const row = page.getByRole("row").filter({ hasText: station.name });
  await row.getByRole("button", { name: `Actions for ${station.name}` }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("dialog").getByLabel("Name").fill(renamed);
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("row").filter({ hasText: renamed })).toBeVisible();
});

test("stations are admin-only", async ({ page, request }) => {
  await signInAs(page, ["PACKER"]);
  for (const response of await Promise.all([
    page.request.get("/api/v1/stations"),
    page.request.post("/api/v1/stations", { data: { name: "Nope" } }),
  ])) {
    expect(response.status()).toBe(403);
  }
  expect((await request.get("/api/v1/station")).status()).toBe(401);
});

test("a packer unlocks a station with a PIN, a picker switches in by badge, and Lock locks it", async ({
  page,
  baseURL,
}) => {
  const station = await becomeStation(page, baseURL);
  const packer = await worker(["PACKER"]);
  const picker = await worker(["PICKER"]);

  await page.goto("/station");
  await expect(page.getByRole("heading", { name: station.name })).toBeVisible();

  // A wrong PIN is refused; the right one unlocks and the station acts as the packer.
  await chooseTile(page, packer.name);
  await page.getByLabel(`PIN for ${packer.name}`).fill("000001");
  await expect(page.getByText("That PIN isn't right.")).toBeVisible();
  await page.getByLabel(`PIN for ${packer.name}`).fill(packer.pin);
  await expect(page).toHaveURL("/");
  const asPacker = await (await page.request.get("/api/v1/me")).json();
  expect(asPacker).toMatchObject({
    id: packer.id,
    roles: ["PACKER"],
    stationId: station.id,
    stationName: station.name,
  });
  expect(asPacker.permissions).not.toContain("order.pick");

  // The nav names the station, and Lock replaces Log out.
  await openNav(page);
  await expect(page.getByText(`Station: ${station.name}`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Log out" })).toBeHidden();

  // Switch user: the lock screen, then a badge scan (a HID scanner types the code and Enter).
  await page.getByRole("link", { name: "Switch user" }).click();
  await expect(page.getByText(`${packer.name} is on this station.`)).toBeVisible();
  await expect(page.getByLabel("Badge")).toBeFocused();
  await page.keyboard.type(`${picker.badge.toLowerCase()}\n`);
  await expect(page).toHaveURL("/");
  expect(await (await page.request.get("/api/v1/me")).json()).toMatchObject({
    id: picker.id,
    stationId: station.id,
  });
  expect(
    await db.stationActivation.findFirst({ where: { stationId: station.id, userId: packer.id } }),
  ).toMatchObject({ endReason: "SWITCHED_USER" });

  // Lock: back to the lock screen, and the API says the station is locked.
  await openNav(page);
  await page.getByRole("button", { name: "Lock" }).click();
  await expect(page).toHaveURL(/\/station$/);
  const me = await page.request.get("/api/v1/me");
  expect(me.status()).toBe(401);
  expect(await me.json()).toMatchObject({ data: { messageKey: "errors.station.locked" } });
});

test("input pushes the idle lock out, and the station locks itself at the deadline", async ({
  page,
  baseURL,
}) => {
  const station = await becomeStation(page, baseURL);
  const packer = await worker(["PACKER"]);
  await page.clock.install();

  await page.goto("/station");
  await chooseTile(page, packer.name);
  await page.getByLabel(`PIN for ${packer.name}`).fill(packer.pin);
  await expect(page).toHaveURL("/");
  const me = await (await page.request.get("/api/v1/me")).json();
  expect(new Date(me.idleLockAt).getTime()).toBeGreaterThan(Date.now());

  // Input touches the station (at most once a minute); a read doesn't.
  const touched = page.waitForResponse((r) => r.url().includes("station/touch") && r.ok());
  await page.getByRole("heading").first().click();
  await touched;

  // The server: with the last input past the limit, the next request locks the station.
  await db.stationActivation.updateMany({
    where: { stationId: station.id, endedAt: null },
    data: { lastActivityAt: new Date(Date.now() - 11 * 60_000) },
  });
  const locked = await page.request.get("/api/v1/me");
  expect(await locked.json()).toMatchObject({ data: { messageKey: "errors.station.locked" } });
  expect(
    await db.stationActivation.findFirst({ where: { stationId: station.id, userId: packer.id } }),
  ).toMatchObject({ endReason: "IDLE" });

  // The client: at its deadline the lock screen shows on its own.
  await page.clock.fastForward("11:00");
  await expect(page).toHaveURL(/\/station$/);
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
});

test("an admin sets a station to never idle-lock, then back to the default (A4)", async ({
  page,
  browser,
  baseURL,
}) => {
  // The tablet, in its own context; `page` is the admin's desk.
  const tablet = await (await browser.newContext({ baseURL })).newPage();
  const station = await becomeStation(tablet, baseURL);
  const packer = await worker(["PACKER"]);
  await signInAs(page, ["ADMIN"]);

  const setIdleLock = async (choice: string) => {
    await page.goto("/stations");
    const row = page.getByRole("row").filter({ hasText: station.name });
    await row.getByRole("button", { name: `Actions for ${station.name}` }).click();
    await page.getByRole("menuitem", { name: "Idle lock…" }).click();
    const dialog = page.getByRole("dialog");
    // React Aria hides the native input; people click the label.
    await dialog.getByText(new RegExp(`^${choice}`)).click();
    await expect(dialog.getByRole("radio", { name: choice })).toBeChecked();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    return row;
  };

  // Name, current user, last seen, idle lock: "Never" alone could be the last-seen cell.
  const idleLockCell = (row: Locator) => row.getByRole("cell").nth(3);
  await expect(idleLockCell(await setIdleLock("Never"))).toHaveText("Never");

  await tablet.clock.install();
  await tablet.goto("/station");
  await chooseTile(tablet, packer.name);
  await tablet.getByLabel(`PIN for ${packer.name}`).fill(packer.pin);
  await expect(tablet).toHaveURL("/");

  // Days without input: the server keeps the turn, and the client has no deadline to lock at.
  await db.stationActivation.updateMany({
    where: { stationId: station.id, endedAt: null },
    data: { lastActivityAt: new Date(Date.now() - 3 * 24 * 60 * 60_000) },
  });
  expect(await (await tablet.request.get("/api/v1/me")).json()).toMatchObject({
    id: packer.id,
    idleLockAt: null,
  });
  await tablet.clock.fastForward("11:00");
  await tablet.reload();
  await expect(tablet).toHaveURL("/");

  // Back to the default: the turn's last input is long past it, so the next request locks.
  await expect(idleLockCell(await setIdleLock("Use the default"))).toHaveText(
    /^Default \(\d+ min\)$/,
  );
  await tablet.reload();
  await expect(tablet).toHaveURL(/\/station$/);
  expect(
    await db.stationActivation.findFirst({ where: { stationId: station.id, userId: packer.id } }),
  ).toMatchObject({ endReason: "IDLE" });
  await tablet.context().close();
});

test("a link to /station/forget doesn't make an active station forget itself", async ({
  page,
  baseURL,
}) => {
  await becomeStation(page, baseURL);
  await page.goto("/station/forget");
  await expect(page).toHaveURL(/\/station$/);
  expect((await page.context().cookies()).find((c) => c.name === "woolrus_station")).toBeDefined();
});

test("a station revoked while its lock screen is open goes to sign-in on the next unlock", async ({
  page,
  baseURL,
}) => {
  const station = await becomeStation(page, baseURL);
  const packer = await worker(["PACKER"]);
  await page.goto("/station");
  await chooseTile(page, packer.name);
  await db.station.update({ where: { id: station.id }, data: { active: false } });

  await page.getByLabel(`PIN for ${packer.name}`).fill(packer.pin);
  await expect(page).toHaveURL(/\/sign-in$/);
  expect(
    (await page.context().cookies()).find((c) => c.name === "woolrus_station"),
  ).toBeUndefined();
});

test("a malformed station cookie counts as no station", async ({ page, baseURL }) => {
  await page
    .context()
    .addCookies([{ name: "woolrus_station", value: "%E0%A4%A", url: baseURL, httpOnly: true }]);
  await page.goto("/boxes");
  await expect(page).toHaveURL(/\/sign-in$/);
  expect((await page.request.get("/api/v1/me")).status()).toBe(401);
});

test("unlocking signs out a personal session left on the device, so the station acts as the worker", async ({
  page,
  baseURL,
}) => {
  const station = await becomeStation(page, baseURL);
  const admin = await signInAs(page, ["ADMIN"]); // Signed in on the tablet, then walked away.
  const packer = await worker(["PACKER"]);

  await page.goto("/station");
  await chooseTile(page, packer.name);
  await page.getByLabel(`PIN for ${packer.name}`).fill(packer.pin);
  await expect(page).toHaveURL("/");
  expect(await (await page.request.get("/api/v1/me")).json()).toMatchObject({
    id: packer.id,
    stationId: station.id,
  });
  expect(await db.session.count({ where: { userId: admin.id } })).toBe(0);
});

test("with a 1-minute idle limit, input near the deadline touches before the minute is up", async ({
  page,
  baseURL,
}) => {
  await withSettingsLock(async () => {
    const before = await db.settings.findFirstOrThrow();
    await db.settings.update({ where: { id: before.id }, data: { stationIdleLockMinutes: 1 } });
    try {
      await becomeStation(page, baseURL);
      const packer = await worker(["PACKER"]);
      await page.clock.install();
      await page.goto("/station");
      await chooseTile(page, packer.name);
      await page.getByLabel(`PIN for ${packer.name}`).fill(packer.pin);
      await expect(page).toHaveURL("/");

      const touches: string[] = [];
      page.on("response", (r) => {
        if (r.url().includes("station/touch") && r.ok()) touches.push(r.url());
      });
      // A click before the dashboard hydrates finds no input listener yet: retry until one touch
      // lands. Later clicks are throttled (the deadline is ~60 s away), so it stays at one.
      await expect(async () => {
        await page.getByRole("heading").first().click();
        expect(touches).toHaveLength(1);
      }).toPass();
      // 40 s later the deadline is 20 s away: a once-a-minute throttle would skip this input and
      // let the turn lapse while the worker is busy.
      await page.clock.fastForward("00:40");
      await page.getByRole("heading").first().click();
      await expect.poll(() => touches.length).toBe(2);
    } finally {
      await db.settings.update({
        where: { id: before.id },
        data: { stationIdleLockMinutes: before.stationIdleLockMinutes },
      });
    }
  });
});

test("unlock calls need a station cookie", async ({ request }) => {
  for (const response of await Promise.all([
    request.post("/api/v1/station/unlock/pin", {
      data: { userId: crypto.randomUUID(), pin: "482916" },
    }),
    request.post("/api/v1/station/unlock/badge", { data: { code: "WRB-NOPE" } }),
  ])) {
    expect(response.status()).toBe(401);
    expect(await response.json()).toMatchObject({ data: { messageKey: "errors.station.unknown" } });
  }
});

// SPEC-identity A3, station setup codes: the admin's side (open codes, Cancel) and the whole
// journey from Add station to a packer on the new tablet (criteria 30, 34).

test("an admin adds a station, a signed-out tablet sets itself up, and a packer unlocks it", async ({
  page,
  browser,
}) => {
  await signInAs(page, ["ADMIN"]);
  const packer = await worker(["PACKER"]);
  const name = `E2E Pack ${unique()}`;

  await page.goto("/stations");
  await page.getByRole("button", { name: "Add station" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: "Get a setup code" }).click();
  await expect(dialog.getByText(/^Expires in (10:00|9:\d\d)$/)).toBeVisible();
  const code = (await dialog.getByTestId("setup-code").textContent()) ?? "";

  // The tablet: a second, signed-out context.
  const tablet = await (await browser.newContext()).newPage();
  await tablet.goto("/sign-in");
  await tablet.getByRole("link", { name: "Set up this device as a station" }).click();
  await tablet.getByLabel("Setup code").fill(code);
  await tablet.getByRole("button", { name: "Set up" }).click();
  await expect(tablet).toHaveURL(/\/station$/);
  await expect(tablet.getByRole("heading", { name })).toBeVisible();
  await chooseTile(tablet, packer.name);
  await tablet.getByLabel(`PIN for ${packer.name}`).fill(packer.pin);
  await expect(tablet).toHaveURL("/");
  expect(await (await tablet.request.get("/api/v1/me")).json()).toMatchObject({
    id: packer.id,
    stationName: name,
  });

  // The admin's dialog has been watching for it.
  await expect(dialog.getByText(`${name} is set up`)).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  // The station is listed with the packer on it, and its used code is no longer open.
  await expect(page.getByRole("row", { name: new RegExp(`${name} ${packer.name}`) })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Open setup codes" }).getByRole("row", {
      name: new RegExp(name),
    }),
  ).toHaveCount(0);
});

test("open setup codes are listed with time left and issuer, and Cancel retires one", async ({
  page,
  browser,
}) => {
  await signInAs(page, ["ADMIN"]);
  const issue = async (name: string) =>
    (await (
      await page.request.post("/api/v1/stations/setup-codes", { data: { name } })
    ).json()) as { id: string; code: string };
  const kept = { name: `E2E Pack ${unique()}` };
  const cancelled = { name: `E2E Pack ${unique()}` };
  const keptCode = await issue(kept.name);
  const cancelledCode = await issue(cancelled.name);

  try {
    await page.goto("/stations");
    const open = page.getByRole("region", { name: "Open setup codes" });
    const row = open.getByRole("row", { name: new RegExp(cancelled.name) });
    await expect(row).toContainText(/(10:00|9:\d\d)/);
    await expect(row).toContainText("E2E ADMIN");
    await expect(open.getByRole("row", { name: new RegExp(kept.name) })).toBeVisible();
    // The list never carries the code itself.
    const listed = await (await page.request.get("/api/v1/stations/setup-codes")).text();
    expect(listed).toContain(cancelled.name);
    expect(listed).not.toContain(cancelledCode.code);
    expect(listed).not.toContain(cancelledCode.code.replace("-", ""));

    await row.getByRole("button", { name: `Cancel the setup code for ${cancelled.name}` }).click();
    await expect(page.getByText(`Setup code for ${cancelled.name} cancelled.`)).toBeVisible();
    await expect(row).toBeHidden();
    await expect(open.getByRole("row", { name: new RegExp(kept.name) })).toBeVisible();

    // A cancelled code fails like a wrong one; cancelling again changes nothing.
    const device = await browser.newContext();
    const redeem = await device.request.post("/api/v1/station/setup", {
      data: { code: cancelledCode.code },
    });
    expect(redeem.status()).toBe(401);
    expect(await redeem.json()).toMatchObject({
      data: { messageKey: "errors.stations.badSetupCode" },
    });
    const again = await page.request.delete(`/api/v1/stations/setup-codes/${cancelledCode.id}`);
    expect(again.status()).toBe(200);
    expect(await db.station.count({ where: { name: cancelled.name } })).toBe(0);
  } finally {
    await page.request.delete(`/api/v1/stations/setup-codes/${keptCode.id}`);
  }
});

test("only admins list and cancel setup codes", async ({ page }) => {
  await signInAs(page, ["PACKER"]);
  const list = await page.request.get("/api/v1/stations/setup-codes");
  expect(list.status()).toBe(403);
  const cancel = await page.request.delete(`/api/v1/stations/setup-codes/${crypto.randomUUID()}`);
  expect(cancel.status()).toBe(403);
});
