import { expect, test } from "@playwright/test";

import { chooseFunction, deploy, expectDeployed, openPlayground, panel, replaceCode, run, setEnvironment, stateValue } from "./helpers";
import { DEFAULT_CONTRACT } from "../../src/lib/workspace/model";

test("write, lint, deploy, call and see the result and state", async ({ page }) => {
  await openPlayground(page);
  const write = panel(page, "Write contract");
  await expect(write.getByRole("status").filter({ hasText: "No problems" })).toBeVisible();

  await deploy(page);
  await expectDeployed(page, "con_demo_token");
  await expect(await stateValue(page, "con_demo_token", "balances:treasury")).toContainText("1000");

  await setEnvironment(page, "Signer", "treasury");
  await chooseFunction(page, "transfer");
  const result = await run(page, { to: "bob", amount: "25" });
  await expect(result.getByText("Success")).toBeVisible();
  await expect(result).toContainText(/\d+ chi/);
  await expect(result).toContainText("con_demo_token.balances:bob");
  await expect(await stateValue(page, "con_demo_token", "balances:bob")).toContainText("25");
  await expect(await stateValue(page, "con_demo_token", "balances:treasury")).toContainText("975");

  await chooseFunction(page, "balance_of");
  const balance = await run(page, { account: "bob" });
  await expect(balance.getByTestId("return-value")).toContainText("25");
});

test("shows compiler problems live and contract errors after a failed call", async ({ page }) => {
  await openPlayground(page);
  await deploy(page);
  await chooseFunction(page, "transfer");
  const failed = await run(page, { to: "bob", amount: "5" });
  await expect(failed.getByText("Failed")).toBeVisible();
  await expect(failed.getByTestId("run-error")).toHaveText("Insufficient balance.");

  const invalid = await run(page, { to: "bob", amount: "1.5" });
  await expect(panel(page, "Execute contract").getByText("Enter a whole number such as 25 or -3.")).toBeVisible();
  await expect(invalid.getByTestId("run-error")).toHaveText("Insufficient balance.");

  await replaceCode(page, `${DEFAULT_CONTRACT}\n\n@export\ndef broken(x: float):\n    return x\n`);
  await expect(panel(page, "Write contract").getByRole("list", { name: "Compiler problems" })).toContainText("float");
});

test("keeps decimals and big integers exact end to end", async ({ page }) => {
  await openPlayground(page);
  await page.getByRole("button", { name: "Examples" }).click();
  await page.getByRole("menuitem", { name: /Exact decimals/ }).click();
  await deploy(page);
  await expectDeployed(page, "con_savings");
  await chooseFunction(page, "deposit");
  await run(page, { amount: "0.000000000000000000000000000001", note: "tiny" });
  const stateText = panel(page, "Contract state").getByTestId("state-view");
  await expect(stateText).toContainText('"amount": 0.000000000000000000000000000001');
  await run(page, { amount: "0.1", note: "dime" });
  await expect(stateText).toContainText('"amount": 0.1');

  await chooseFunction(page, "projected");
  const projected = await run(page, { account: "demo", years: "2" });
  await expect(projected.getByTestId("return-value")).toContainText("0.11025");
});

test("persists the workspace across reloads", async ({ page }) => {
  await openPlayground(page);
  await deploy(page);
  await expectDeployed(page, "con_demo_token");
  await page.reload();
  await expect(page.getByRole("button", { name: "Deploy", exact: true })).toBeVisible();
  await expect(await stateValue(page, "con_demo_token", "balances:treasury")).toContainText("1000");
});

test("keeps the environment and activity log chevrons aligned", async ({ page }) => {
  await openPlayground(page);
  const environment = page.getByRole("button", { name: /Execution environment/ });
  const activityLog = page.getByRole("button", { name: /Activity log/ });
  const chevronRight = (trigger: typeof environment) =>
    trigger.locator(".lucide-chevron-down").evaluate((icon) => icon.getBoundingClientRect().right);
  const measureMisalignment = async () =>
    Math.abs((await chevronRight(environment)) - (await chevronRight(activityLog)));

  expect(await measureMisalignment()).toBeLessThan(0.5);

  await deploy(page);
  await expectDeployed(page, "con_demo_token");
  await activityLog.click();
  const clearLog = page.getByRole("button", { name: "Clear log" });
  await expect(clearLog).toBeVisible();
  await expect.poll(measureMisalignment).toBeLessThan(0.5);
  await clearLog.click();
  await expect(page.getByText(/Nothing yet/)).toBeVisible();
});

test("keeps the top panel controls visible on a short desktop viewport", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await openPlayground(page);
  await page.getByRole("button", { name: "Examples" }).click();
  await page.getByRole("menuitem", { name: /Counter/ }).first().click();

  const write = panel(page, "Write contract");
  const deployButton = write.getByRole("button", { name: "Deploy", exact: true });
  const start = write.getByLabel("start", { exact: true });
  await expect(start).toBeVisible();
  await expect(deployButton).toBeInViewport({ ratio: 1 });
  const initialHeight = await write.evaluate((element) => element.clientHeight);
  await page.getByRole("separator", { name: "Resize top and bottom rows" }).press("Home");
  await expect.poll(() => write.evaluate((element) => element.clientHeight)).toBeLessThan(initialHeight);
  await expect(deployButton).toBeInViewport({ ratio: 1 });
  await start.scrollIntoViewIfNeeded();
  await start.fill("5");
  await deployButton.click();
  await expectDeployed(page, "con_counter");

  const inspect = panel(page, "Inspect contract");
  await expect(inspect.getByRole("button", { name: "Open in editor" })).toBeInViewport({ ratio: 1 });
  await expect(inspect.getByRole("button", { name: "Remove", exact: true })).toBeInViewport({ ratio: 1 });
});

test("stops a runaway loop cleanly when metered", async ({ page }) => {
  await openPlayground(page);
  await replaceCode(page, `${DEFAULT_CONTRACT}\n\n@export\ndef spin():\n    i = 0\n    while True:\n        i += 1\n`);
  await deploy(page);
  await expectDeployed(page, "con_demo_token");
  // Exhaust the chi budget before the independent worker timeout, even on slow devices.
  await setEnvironment(page, "Chi budget", "1000");
  await chooseFunction(page, "spin");
  const result = await run(page, {});
  await expect(result.getByText("Failed")).toBeVisible();
});

test("stops an unmetered runaway loop and keeps the chain", async ({ page }) => {
  test.setTimeout(90_000);
  await openPlayground(page);
  await replaceCode(page, `${DEFAULT_CONTRACT}\n\n@export\ndef spin():\n    i = 0\n    while True:\n        i += 1\n`);
  await deploy(page);
  await expectDeployed(page, "con_demo_token");
  const section = page.locator("#environment");
  await section.getByRole("button", { name: /Execution environment/ }).click();
  await section.getByRole("switch", { name: "Count chi like the chain" }).click();
  await expect(section.getByText(/unmetered/)).toBeVisible();
  await chooseFunction(page, "spin");
  const result = await run(page, {});
  await expect(result.getByTestId("run-error")).toContainText("Stopped after 10 seconds", { timeout: 30_000 });
  await chooseFunction(page, "balance_of");
  const balance = await run(page, { account: "treasury" });
  await expect(balance.getByTestId("return-value")).toContainText("1000");
});

test("asks which workspace to keep when two tabs are open", async ({ page, context }) => {
  await openPlayground(page);
  const other = await context.newPage();
  await openPlayground(other);
  await setEnvironment(other, "Signer", "other-tab");
  await setEnvironment(page, "Signer", "this-tab");
  const notice = page.getByText(/Another tab saved a different workspace/);
  await expect(notice).toBeVisible();

  await page.getByRole("button", { name: "Keep this one" }).click();
  await expect(notice).toBeHidden();
  await setEnvironment(other, "Signer", "other-again");
  await other.getByRole("button", { name: "Load that one" }).click();
  await expect(other.getByRole("button", { name: "Deploy", exact: true })).toBeVisible();
  const toggle = other.locator("#environment").getByRole("button", { name: /Execution environment/ });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(other.locator("#environment").getByLabel("Signer", { exact: true })).toHaveValue("this-tab");
});
