import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:4173/";
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const home of ["north", "south"]) {
    const peer = home === "north" ? "south" : "north";
    for (const view of ["guest", "member"]) {
      const response = await fetch(new URL(`${home}?view=${view}`, base));
      const rows = await response.json();
      assert.deepEqual(
        rows.map((row) => row.id).sort(),
        view === "member" ? ["0", "1", "2"] : home === "north" ? ["0"] : ["0", "2"]
      );
      for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["handle", "id"]);
    }
    await page.goto(new URL(`?home=${home}`, base).href);
    await expect(page.locator("section").first()).toHaveId(home);
    await expect(page.locator(".row").filter({ hasText: "swift-fox" })).toHaveCount(2);
    if (process.argv[3])
      await page.screenshot({ path: `${process.argv[3] + home}.png`, fullPage: true });
    await page.selectOption("select", "guest");
    await expect(page.locator(".row b")).toHaveCount(3);
    await page.click("button");
    await expect(page.locator(`#${peer} em`)).toHaveText("Offline");
    await page.fill("input", "swift");
    await expect(page.locator(".row b")).toHaveCount(1);
    if (process.argv[3])
      await page.screenshot({ path: `${process.argv[3] + home}-offline.png`, fullPage: true });
    await page.click("button");
    await expect(page.locator(".row b")).toHaveCount(2);
    await page.route(`**/${peer}?*`, (route) => route.abort());
    await page.reload();
    await expect(page.locator(`#${peer} em`)).toHaveText("Offline");
    await expect(page.locator(`#${home} em`)).toHaveText("Online");
    await page.unrouteAll();
    await page.setViewportSize({ width: 390, height: 844 });
    console.log(home, "isolation, disconnect, search, reconnect and transport failure passed");
  }
} finally {
  await browser.close();
}
