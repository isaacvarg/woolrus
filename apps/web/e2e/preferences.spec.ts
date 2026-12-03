import { expect, type Page, test } from "@playwright/test";
import { signInAs, signInAsUser } from "./support/auth";
import { openNav } from "./support/nav";

async function choose(page: Page, menu: string, item: string) {
  await openNav(page);
  await page.getByRole("button", { name: menu }).click();
  await page.getByRole("menuitemradio", { name: item }).click();
}

test("language and theme are saved on the user and follow them to a new session", async ({
  page,
  browser,
}) => {
  const user = await signInAs(page, ["PICKER"]);
  await page.goto("/");
  await openNav(page);
  await expect(page.getByRole("navigation").getByText(user.email)).toBeVisible();

  await choose(page, "Preferences", "Español");
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  await choose(page, "Preferencias", "Oscuro");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  // Another device: no cookies but a new session for the same user.
  const other = await (await browser.newContext()).newPage();
  await signInAsUser(other, user.id);
  await other.goto("/");
  await expect(other.locator("html")).toHaveAttribute("lang", "es");
  await expect(other.locator("html")).toHaveAttribute("data-theme", "dark");

  // Log out keeps the language on the sign-in page.
  await openNav(other);
  await other.getByRole("button", { name: "Cerrar sesión" }).click();
  await expect(other).toHaveURL(/\/sign-in/);
  await expect(other.locator("html")).toHaveAttribute("lang", "es");
  await expect(other.locator("html")).toHaveAttribute("data-theme", "dark");
  await other.goto("/");
  await expect(other).toHaveURL(/\/sign-in/);
});

test("a collapsed sidebar stays collapsed after a reload", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "tablet", "the sidebar only pins open on desktop");
  await signInAs(page, ["PACKER"]);
  await page.goto("/");
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(page.getByLabel("Open menu")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Open menu")).toBeVisible();

  await page.getByLabel("Open menu").click();
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(page.getByLabel("Open menu")).toBeHidden();
});

test("saving preferences needs a signed-in user", async ({ request }) => {
  const response = await request.patch("/api/v1/me/preferences", { data: { locale: "es" } });
  expect(response.status()).toBe(401);
});

// A 1×1 PNG: enough for the server's checks, which go by content.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

test("a user uploads, replaces and removes their profile picture from the user menu (#315)", async ({
  page,
}) => {
  await signInAs(page, ["PICKER"]);
  await page.goto("/");
  await openNav(page);
  const nav = page.getByRole("navigation");
  const avatar = nav.getByRole("img", { name: "E2E PICKER" });
  await expect(avatar).toHaveText("EP");

  const upload = async (item: string) => {
    await openNav(page);
    await page.getByRole("button", { name: "Preferences" }).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: item }).click();
    await (await chooser).setFiles({ name: "me.png", mimeType: "image/png", buffer: PNG });
    await expect(page.getByText("Profile picture saved")).toBeVisible();
  };

  await upload("Upload picture");
  const picture = avatar.locator("img");
  await expect(picture).toHaveAttribute("src", /^\/api\/users\/[0-9a-f-]+\/avatar\/[0-9a-f-]+$/);
  const first = await picture.getAttribute("src");
  expect((await page.request.get(first as string)).headers()["content-type"]).toBe("image/webp");

  await upload("Replace picture");
  await expect(picture).not.toHaveAttribute("src", first as string);
  expect((await page.request.get(first as string)).status()).toBe(404);

  await openNav(page);
  await page.getByRole("button", { name: "Preferences" }).click();
  await page.getByRole("menuitem", { name: "Remove picture" }).click();
  await expect(page.getByText("Profile picture removed")).toBeVisible();
  await expect(avatar).toHaveText("EP");
});

test("a profile picture that isn't an image is refused", async ({ page }) => {
  await signInAs(page, ["PICKER"]);
  const response = await page.request.put("/api/v1/me/avatar", {
    multipart: { file: { name: "me.png", mimeType: "image/png", buffer: Buffer.from("%PDF-1.7") } },
  });
  expect(response.status()).toBe(400);
});
