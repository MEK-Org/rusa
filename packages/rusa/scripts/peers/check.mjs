import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

import { base, gateway, listen, north, south } from "../../dist/peers/server.js";

const homes = { north, south };
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const home of ["north", "south"]) {
    const peer = home === "north" ? "south" : "north";
    await page.setViewportSize(
      home === "north" ? { width: 1280, height: 720 } : { width: 390, height: 844 }
    );
    assert.equal((await fetch(`${homes[home].url}/directory`)).status, 403);
    await page.goto(new URL(`?home=${home}&view=unknown`, base).href);
    await expect(page.locator("select")).toHaveValue("guest");
    await expect(page.locator(".row b")).toHaveCount(3);
    for (const view of ["guest", "member", "unknown"]) {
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
    for (const id of [home, peer]) {
      const card = page.locator(`#${id}`);
      const name = id === "north" ? "North" : "South";
      await expect(card.locator("h2")).toHaveText(name);
      await expect(
        card.locator(".row").filter({ hasText: "swift-fox" }).locator("small")
      ).toHaveText(`${name} / 0`);
    }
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
    const server = homes[peer].server;
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    const failure = page.waitForResponse(`**/${peer}?*`);
    await page.reload();
    await expect(page.locator(`#${peer} em`)).toHaveText("Offline");
    await expect(page.locator(`#${home} em`)).toHaveText("Online");
    assert.equal((await failure).status(), 503);
    await page.fill("input", "swift");
    await expect(page.locator(`#${home} .row b`)).toHaveCount(1);
    await listen(server, port);
    await page.reload();
    await expect(page.locator(`#${peer} em`)).toHaveText("Online");
    await expect(page.locator(".row b")).toHaveCount(3);
    console.log(home, "isolation, disconnect, search, reconnect and transport failure passed");
  }
} finally {
  gateway.close();
  north.server.close();
  south.server.close();
  await browser.close();
}
