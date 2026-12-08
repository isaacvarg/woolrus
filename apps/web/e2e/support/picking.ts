import { expect, type Locator } from "@playwright/test";

/**
 * Picks every unit of a pick card's line. A tap counts one unit (#335), so a line of more than one
 * uses **Pick all**; a line of one is a tap on the card.
 */
export async function pickWholeLine(card: Locator) {
  await expect(card).toBeVisible();
  const all = card.getByRole("button", { name: /^Pick all of / });
  if ((await all.count()) > 0) await all.click();
  else await card.getByRole("button").first().click();
  await expect(card.getByTestId("pick-status")).toHaveText(/Picked/);
}
