import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { openConfigs } from "./support/nav";
import { withSettingsLock } from "./support/settings-lock";
import { findUserRow } from "./support/users";

// Settings → Freight (SPEC-freight, #242): the three freight switches, freight carriers with the
// note template's live preview, and the Scheduler role. Carriers are never deleted: each test names
// its carriers with its own tag and archives them after.

const db = createDb();
const tags: string[] = [];
const tagged = () => {
  const tag = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  return tag;
};

test.afterAll(async () => {
  await db.freightCarrier.updateMany({
    where: { OR: tags.map((tag) => ({ name: { startsWith: tag } })), archivedAt: null },
    data: { archivedAt: new Date() },
  });
});

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });
const carrierRow = (page: Page, name: string) =>
  page.getByRole("table", { name: "Carriers" }).getByRole("row", { name: new RegExp(name) });

test("an admin changes the freight switches", async ({ page }) => {
  test.slow(); // The desktop and tablet runs take turns on the settings lock.
  await withSettingsLock(async () => {
    const before = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    try {
      await db.settings.update({
        where: { id: 1 },
        data: { freightNoteMode: "ASK", freightRequirePlacards: false, freightPrintTogether: true },
      });
      await signInAs(page, ["ADMIN"]);
      await page.goto("/");
      await openConfigs(page);
      await page.getByRole("main").getByRole("link", { name: "Freight", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Freight", level: 1 })).toBeVisible(
        slowRender,
      );

      const form = page.getByRole("form", { name: "Freight settings" });
      await expect(form.getByRole("radio", { name: "Ask an Admin to review it" })).toBeChecked(
        slowRender,
      );
      const placards = form.getByRole("switch", {
        name: "Require placards before packing is finished",
      });
      const together = form.getByRole("switch", { name: "Print placards and invoice together" });
      await expect(placards).not.toBeChecked();
      await expect(together).toBeChecked();

      await form.getByText("Send automatically").click();
      await form.getByText("Require placards before packing is finished").click();
      await form.getByText("Print placards and invoice together").click();
      await form.getByRole("button", { name: "Save freight settings" }).click();
      await expect(toasts(page).getByText("Freight settings saved.")).toBeVisible();

      await expect
        .poll(async () => {
          const row = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
          return [row.freightNoteMode, row.freightRequirePlacards, row.freightPrintTogether];
        })
        .toEqual(["AUTO", true, false]);
      await page.reload();
      await expect(page.getByRole("radio", { name: "Send automatically" })).toBeChecked(slowRender);
    } finally {
      await db.settings.update({
        where: { id: 1 },
        data: {
          freightNoteMode: before.freightNoteMode,
          freightRequirePlacards: before.freightRequirePlacards,
          freightPrintTogether: before.freightPrintTogether,
        },
      });
    }
  });
});

test("an admin adds a carrier with a previewed template, edits it and archives it", async ({
  page,
}) => {
  const tag = tagged();
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/freight");
  await page.getByRole("button", { name: "Add carrier" }).click(slowRender);
  const add = page.getByRole("dialog", { name: "Add carrier" });
  await add.getByRole("textbox", { name: "Name" }).fill(`${tag} Estes`);
  await add
    .getByRole("textbox", { name: "Tracking URL" })
    .fill("https://estes.example/t?pro={bol}");
  await add.getByRole("textbox", { name: "AST tracking provider" }).fill("estes");

  const template = add.getByRole("textbox", { name: "Customer note template" });
  const preview = add.getByTestId("note-preview");
  await expect(add.getByText("No template, so no customer note is drafted.")).toBeVisible();
  // The preview follows the template as it's typed, against the sample order.
  await template.fill("Hi {customer_first_name}, {carrier} BOL {bol}: {tracking_url}");
  await expect(preview).toHaveText(
    `Hi Maria, ${tag} Estes BOL BOL-104233: https://estes.example/t?pro=BOL-104233`,
  );
  await template.fill("Hi {first_name}");
  await expect(add.getByRole("alert").filter({ hasText: "isn't a placeholder" })).toContainText(
    "{first_name} isn't a placeholder.",
  );
  await expect(add.getByRole("button", { name: "Save" })).toBeDisabled();
  await template.fill("Hi {customer_first_name}, your pallets ship with {carrier}.");
  await expect(preview).toHaveText(`Hi Maria, your pallets ship with ${tag} Estes.`);
  await add.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`${tag} Estes added.`)).toBeVisible();
  await expect(carrierRow(page, tag)).toContainText("AST: estes");
  await expect(carrierRow(page, tag)).toContainText("Template set");

  await page.getByRole("button", { name: `Edit ${tag} Estes` }).click();
  const edit = page.getByRole("dialog", { name: `Edit ${tag} Estes` });
  await expect(edit.getByTestId("note-preview")).toHaveText(
    `Hi Maria, your pallets ship with ${tag} Estes.`,
  );
  await edit.getByRole("textbox", { name: "Name" }).fill(`${tag} Estes Express`);
  await edit.getByRole("textbox", { name: "Customer note template" }).fill("");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`${tag} Estes Express saved.`)).toBeVisible();
  await expect(carrierRow(page, tag)).toContainText("No template");

  await page.getByRole("button", { name: `Archive ${tag} Estes Express` }).click();
  await page
    .getByRole("dialog", { name: `Archive ${tag} Estes Express` })
    .getByRole("button", { name: "Archive" })
    .click();
  await expect(toasts(page).getByText(`${tag} Estes Express archived.`)).toBeVisible();
  await expect(carrierRow(page, tag)).toHaveCount(0);
  await page.getByText("Show archived carriers").click();
  await expect(carrierRow(page, tag)).toContainText("Archived");
});

test("Schedulers and QA can't open Settings → Freight", async ({ page, browser }) => {
  await signInAs(page, ["SCHEDULER"]);
  await page.goto("/");
  await openConfigs(page);
  await expect(
    page.getByRole("main").getByRole("link", { name: "Freight", exact: true }),
  ).toHaveCount(0);
  await page.goto("/settings/freight");
  await expect(
    page.getByRole("alert").filter({ hasText: "You don't have permission to do that." }),
  ).toBeVisible(slowRender);
  await expect(page.getByRole("button", { name: "Add carrier" })).toHaveCount(0);

  const qa = await browser.newPage();
  await signInAs(qa, ["QA"]);
  await qa.goto("/settings/freight");
  await expect(
    qa.getByRole("alert").filter({ hasText: "You don't have permission to do that." }),
  ).toBeVisible(slowRender);
  await qa.close();
});

test("an admin gives a user the Scheduler role on the user page", async ({ page, browser }) => {
  test.slow(); // Every render of a local /users table of thousands of users is slow in dev.
  await signInAs(page, ["ADMIN"]);
  const other = await browser.newPage();
  const user = await signInAs(other, ["PACKER"]);
  const name = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  await db.user.update({ where: { id: user.id }, data: { name } });
  await other.close();

  await page.goto("/users");
  const row = await findUserRow(page, name);
  await row.getByRole("button", { name: `Actions for ${name}` }).click(slowRender);
  await page.getByRole("menuitem", { name: "Edit roles" }).click();
  const roles = page.getByRole("dialog", { name: `Roles for ${name}` });
  await roles.getByText("Scheduler").click();
  await roles.getByRole("button", { name: "Save" }).click();
  await expect(roles).toBeHidden(slowRender);
  await expect(row).toContainText("Scheduler", slowRender);
  expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).roles).toEqual([
    "PACKER",
    "SCHEDULER",
  ]);
});
