import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteCreatedOrders } from "./support/orders";
import { createReturn } from "./support/returns";

// SPEC-returns #370: a packer receives a parcel by its RMA number on the tablet, splits a line whose
// units differ, records conditions, restock and a lot, adds a photo to the return, and finishes.

const db = createDb();
test.afterAll(deleteCreatedOrders);

// A small PNG (32×24): a real image, so the server's checks and resize run.
const PHOTO = {
  name: "dent.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAMElEQVRIiWM4Y2xMU8QwaoHxaBAZj6aiM6MZzXi0qDgzWpoaj1Y4Z0arTOPB3aoAANDIli6iRyQsAAAAAElFTkSuQmCC",
    "base64",
  ),
};

/** A return for 2 candles whose product needs a lot. */
async function lotTrackedReturn() {
  const created = await createReturn({ status: "APPROVED", ownProduct: true });
  const item = await db.orderItem.findFirstOrThrow({ where: { orderId: created.order.id } });
  await db.product.update({
    where: { id: item.productId as string },
    data: { lumexiaItemId: `e2e-${created.order.number}`, lotOverride: true },
  });
  const row = await db.returnRequest.findUniqueOrThrow({
    where: { rmaNumber: created.rmaNumber },
    select: { id: true },
  });
  return { ...created, returnId: row.id };
}

async function findParcel(page: Page, query: string) {
  await page.goto("/returns");
  await page.getByRole("button", { name: "Receive" }).click();
  const dialog = page.getByRole("dialog", { name: "Receive a parcel" });
  await dialog.getByRole("textbox", { name: "RMA number" }).fill(query);
  await dialog.getByRole("button", { name: "Find" }).click();
}

test("a packer receives a parcel by RMA number and inspects it", async ({ page }) => {
  const { rmaNumber, returnId } = await lotTrackedReturn();
  await signInAs(page, ["PACKER"]);

  // Typed without the R, in lower case.
  await findParcel(page, rmaNumber.slice(1).toLowerCase());
  await expect(page).toHaveURL(new RegExp(`/returns/${returnId}/receive$`));
  await expect(page.getByRole("heading", { name: rmaNumber })).toBeVisible();
  await expect(page.getByTestId("return-status")).toHaveText("Expected");

  // Save with nothing inspected yet logs the parcel.
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("return-status")).toHaveText("Received");

  // Done needs every condition.
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("Choose a condition for every unit before finishing.")).toBeVisible();

  const rows = page.getByTestId("receive-row");
  await expect(rows).toHaveCount(1);
  await rows.first().getByRole("button", { name: "Split off one unit" }).click();
  await expect(rows).toHaveCount(2);

  const [good, bad] = [rows.nth(0), rows.nth(1)];
  await good.getByRole("radio", { name: "Unopened" }).click();
  await expect(good.getByRole("switch", { name: "Back to stock" })).toBeChecked();
  await bad.getByRole("radio", { name: "Damaged" }).click();
  await expect(bad.getByRole("switch", { name: "Back to stock" })).not.toBeChecked();
  await good.getByRole("textbox", { name: "Lot" }).fill("BASE1234.A12A0124");
  await bad.getByRole("textbox", { name: "Lot" }).fill("BASE1234.A12A0124");

  // Not received never goes back to stock.
  await bad.getByRole("radio", { name: "Not received" }).click();
  await expect(bad.getByRole("switch", { name: "Back to stock" })).toBeDisabled();
  await bad.getByRole("radio", { name: "Damaged" }).click();

  // A photo of the damage, on the return.
  const notes = page.getByRole("region", { name: "Notes and photos" });
  await notes.getByRole("textbox", { name: "Note" }).fill("Dented lid");
  const chooser = page.waitForEvent("filechooser");
  await notes.getByRole("button", { name: "Choose photos" }).click();
  await (await chooser).setFiles([PHOTO]);
  await notes.getByRole("button", { name: "Add note" }).click();
  await expect(notes.getByTestId("note")).toContainText("Dented lid");
  await expect(notes.getByTestId("note").getByRole("list", { name: "Photos" })).toBeVisible();

  await page.getByRole("button", { name: "Done" }).click();
  await expect(page).toHaveURL(new RegExp(`/returns/${returnId}$`));
  await expect(page.getByTestId("return-status")).toHaveText("Inspected");
  const lines = page.getByTestId("return-line");
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0)).toContainText("Unopened");
  await expect(lines.nth(0)).toContainText("Yes");
  await expect(lines.nth(0)).toContainText("BASE1234.A12A0124");
  await expect(lines.nth(1)).toContainText("Damaged");
  await expect(lines.nth(1)).toContainText("No");
  await expect(
    page.getByRole("region", { name: "Notes and photos" }).getByTestId("note"),
  ).toContainText("Dented lid");
});

test("an unknown RMA number finds nothing", async ({ page }) => {
  await signInAs(page, ["PACKER"]);
  await findParcel(page, "R0-999");
  await expect(page.getByText("No return or completed order matches R0-999.")).toBeVisible();
});

test("QA can't receive a parcel", async ({ page }) => {
  const { returnId } = await lotTrackedReturn();
  await signInAs(page, ["QA"]);
  await page.goto(`/returns/${returnId}/receive`);
  await expect(
    page.getByRole("alert").filter({ hasText: "You don't have permission" }),
  ).toBeVisible();
});
