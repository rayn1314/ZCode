import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry = "/packages/ui/test/browser/manual-review/pending/favorite-models.fixture.tsx";
const artifacts = join(root, "packages/desktop/.e2e-artifacts/favorite-models");
const providerAValue = "custom:provider-a:shared";
const providerBValue = "custom:provider-b:shared";
let server;
let browser;
let origin;

before(async () => {
  await mkdir(artifacts, { recursive: true });
  server = await createServer({
    root,
    configFile: false,
    plugins: [
      react(),
      tailwindcss(),
      {
        name: "favorite-models-fixture",
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/fixture?")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                req.url,
                `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`,
              ),
            );
          });
        },
      },
    ],
    resolve: { alias: { "@": `${root}packages/ui/src` } },
    optimizeDeps: { entries: [entry.slice(1)] },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  await server.listen();
  origin = server.resolvedUrls.local[0];
  browser = await chromium.launch(
    process.env.CHROME_EXECUTABLE_PATH
      ? { executablePath: process.env.CHROME_EXECUTABLE_PATH }
      : { channel: "chrome" },
  );
  const warmup = await browser.newPage();
  await warmup.goto(`${origin}fixture?theme=light&locale=en-US`, {
    waitUntil: "domcontentloaded",
    timeout: 600_000,
  });
  await warmup.getByTestId("chat-model-select-trigger").waitFor({ timeout: 600_000 });
  await warmup.close();
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function verifyFavoriteModels(page, { locale, theme, surface }) {
  await page.addInitScript(() => localStorage.clear());
  await page.goto(`${origin}fixture?theme=${theme}&locale=${locale}`, {
    waitUntil: "domcontentloaded",
    timeout: 120_000,
  });
  await page.getByTestId("chat-model-select-trigger").waitFor();
  const trigger = page.getByTestId("chat-model-select-trigger");
  const panel = page.getByTestId("composer-model-panel");
  const selection = page.getByTestId("selection");
  const commits = page.getByTestId("commits");
  const favoriteLabel = locale === "zh-CN" ? "常用模型" : "Favorite models";
  const click = async (locator) => (surface === "mobile" ? locator.tap() : locator.click());

  await trigger.click();
  await panel.waitFor();
  const menuStarA = page.locator(`[data-model-favorite-value="${providerAValue}"]`);
  assert.equal(await menuStarA.getAttribute("aria-pressed"), "false");
  await click(menuStarA);
  assert.equal(await menuStarA.getAttribute("aria-pressed"), "true");
  assert.equal(await panel.isVisible(), true);
  assert.equal(await selection.textContent(), providerAValue);
  assert.equal(await commits.textContent(), "0");

  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  const rowStarA = page.getByTestId("provider-row-a").locator("button[aria-pressed]");
  const rowStarB = page.getByTestId("provider-row-b").locator("button[aria-pressed]");
  assert.equal(await rowStarA.getAttribute("aria-pressed"), "true");
  await click(rowStarB);
  assert.equal(await rowStarB.getAttribute("aria-pressed"), "true");
  assert.equal(await commits.textContent(), "0");
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem("zcode-favorite-models") ?? "[]")),
    [providerAValue, providerBValue],
  );

  await trigger.click();
  await panel.waitFor();
  await page.getByTestId("composer-provider-trigger").click();
  const favoriteGroup = page.getByRole("option", { name: favoriteLabel, exact: true });
  await favoriteGroup.waitFor();
  await click(favoriteGroup);
  await page.getByTestId("composer-provider-panel").waitFor({ state: "hidden" });
  assert.match(
    await page.getByTestId("composer-provider-trigger").getAttribute("aria-label"),
    new RegExp(favoriteLabel),
  );
  assert.equal(await page.locator("[data-model-favorite-value]").count(), 2);
  // 同名模型必须能看出各自来源供应商，否则常用组里两行完全无法区分。
  const favoriteRowText = async (value) =>
    page.getByTestId(`chat-model-select-item-${value}`).textContent();
  assert.match(await favoriteRowText(providerAValue), /Provider A/);
  assert.match(await favoriteRowText(providerBValue), /Provider B/);
  assert.equal(await selection.textContent(), providerAValue);
  await page.screenshot({ path: join(artifacts, `${surface}-${theme}-${locale}.png`) });

  // 在常用组里选模型后不能跳回该模型所属的供应商列表，否则要重新进入常用组才能继续切。
  await click(page.getByTestId(`chat-model-select-item-${providerBValue}`));
  await page.waitForFunction(
    (value) => document.querySelector('[data-testid="selection"]')?.textContent === value,
    providerBValue,
  );
  assert.equal(await panel.isVisible(), true);
  assert.equal(await page.locator("[data-model-favorite-value]").count(), 2);
  await click(page.getByTestId(`chat-model-select-item-${providerAValue}`));
  await page.waitForFunction(
    (value) => document.querySelector('[data-testid="selection"]')?.textContent === value,
    providerAValue,
  );
  assert.equal(await page.locator("[data-model-favorite-value]").count(), 2);

  await click(page.locator(`[data-model-favorite-value="${providerBValue}"]`));
  await page.waitForFunction(
    () => document.querySelectorAll("[data-model-favorite-value]").length === 1,
  );
  assert.equal(await page.locator("[data-model-favorite-value]").count(), 1);
  await click(page.locator(`[data-model-favorite-value="${providerAValue}"]`));
  await page.waitForFunction(() => localStorage.getItem("zcode-favorite-models") === "[]");
  await click(page.getByTestId("composer-provider-trigger"));
  await page
    .getByTestId(surface === "mobile" ? "composer-provider-back" : "composer-provider-panel")
    .waitFor();
  assert.equal(await page.getByRole("option", { name: favoriteLabel, exact: true }).count(), 0);
  assert.equal(await panel.isVisible(), true);
  assert.equal(await selection.textContent(), providerAValue);
  assert.equal(await commits.textContent(), "0");
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem("zcode-favorite-models") ?? "[]")),
    [],
  );
}

test("FM01 desktop 收藏与常用组契约", async () => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  try {
    await verifyFavoriteModels(page, { locale: "en-US", theme: "light", surface: "desktop" });
  } finally {
    await page.close();
  }
});

test("FM02 mobile 收藏与常用组契约", async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 800 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    await verifyFavoriteModels(page, { locale: "zh-CN", theme: "dark", surface: "mobile" });
  } finally {
    await page.close();
  }
});
