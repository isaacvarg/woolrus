import type { Page } from "@playwright/test";

/**
 * Opens the nav drawer where it's a drawer (tablet width, or a collapsed sidebar), and leaves it
 * open if it already is: a second click would close it. The button's label follows the page's
 * language.
 */
export async function openNav(page: Page) {
  const menu = page.getByLabel(/^(Open menu|Abrir menú)$/);
  if ((await menu.isVisible()) && !(await page.locator("#nav").isChecked())) await menu.click();
}

/** Opens the Configs page from the nav: one card per configuration page the user may open. */
export async function openConfigs(page: Page) {
  await openNav(page);
  await page
    .getByRole("navigation")
    .getByRole("link", { name: /^(Configs|Configuración)$/ })
    .click();
  await page.waitForURL(/\/configs$/);
}
