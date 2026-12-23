/**
 * The QA task's own sign-in browser (add-qa-explorer design, decision 4): Playwright's Chromium,
 * headless and without its own sandbox, under the same origin limits as the session's browsers:
 * Chromium's host resolver rule and WebRTC policy, and a route that aborts any request to
 * another origin. It follows the target's declared steps by role and label only, so no target
 * code takes part in the sign-in.
 *
 * Playwright is the one the image's browser server pins, under `/opt/playwright-mcp`, imported
 * at run time: the worker package takes no dependency on it, and the QA image holds one copy.
 */
import type { LoginElement } from "@ceh/factory-target";
import type { LaunchSignIn, SignInBrowser } from "./qa.ts";

/** Playwright's entry in the QA image (ADR 0010, the `qa` stage). */
export const PLAYWRIGHT_MODULE = "/opt/playwright-mcp/node_modules/playwright/index.mjs";
/** How long each step may take. */
const STEP_TIMEOUT_MS = 30_000;

/** The little of Playwright the sign-in uses. */
interface Locator {
  click(options: { timeout: number }): Promise<void>;
  fill(value: string, options: { timeout: number }): Promise<void>;
  inputValue(options: { timeout: number }): Promise<string>;
  waitFor(options: { state: "visible"; timeout: number }): Promise<void>;
  first(): Locator;
}
interface Page {
  goto(url: string, options: { timeout: number }): Promise<unknown>;
  getByRole(role: string, options: { name: string; exact: boolean }): Locator;
  getByLabel(label: string, options: { exact: boolean }): Locator;
  getByText(text: string, options: { exact: boolean }): Locator;
  waitForURL(predicate: (url: URL) => boolean, options: { timeout: number }): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
}
interface Route {
  request(): { url(): string };
  continue(): Promise<void>;
  abort(code: string): Promise<void>;
}
interface Context {
  route(pattern: string, handler: (route: Route) => Promise<void>): Promise<void>;
  newPage(): Promise<Page>;
  storageState(options: { path: string }): Promise<unknown>;
}
interface Browser {
  newContext(options: Record<string, unknown>): Promise<Context>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: { launch(options: { headless: boolean; chromiumSandbox: boolean; args: string[] }): Promise<Browser> };
}

/** Whether a URL is on one of the origins; `data:` and `blob:` URLs stay inside the page. */
export function onOrigins(url: string, origins: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "data:" || parsed.protocol === "blob:") return true;
  return origins.includes(parsed.origin);
}

/** Launches the sign-in browser with the image's Playwright, or `module` in a test. */
export function playwrightSignIn(module: string = PLAYWRIGHT_MODULE): LaunchSignIn {
  return async ({ origins, chromiumArgs }) => {
    const { chromium } = (await import(module)) as Playwright;
    const browser = await chromium.launch({ headless: true, chromiumSandbox: false, args: [...chromiumArgs] });
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.route("**/*", (route) => (onOrigins(route.request().url(), origins) ? route.continue() : route.abort("blockedbyclient")));
      const page = await context.newPage();
      return new PlaywrightSignIn(browser, context, page);
    } catch (error) {
      await browser.close();
      throw error;
    }
  };
}

class PlaywrightSignIn implements SignInBrowser {
  readonly #browser: Browser;
  readonly #context: Context;
  readonly #page: Page;

  constructor(browser: Browser, context: Context, page: Page) {
    this.#browser = browser;
    this.#context = context;
    this.#page = page;
  }

  #locate(element: LoginElement): Locator {
    return ("label" in element ? this.#page.getByLabel(element.label, { exact: true }) : this.#page.getByRole(element.role, { name: element.name, exact: true })).first();
  }

  async goto(url: string): Promise<void> {
    await this.#page.goto(url, { timeout: STEP_TIMEOUT_MS });
  }

  click(element: LoginElement): Promise<void> {
    return this.#locate(element).click({ timeout: STEP_TIMEOUT_MS });
  }

  fill(element: LoginElement, value: string): Promise<void> {
    return this.#locate(element).fill(value, { timeout: STEP_TIMEOUT_MS });
  }

  value(element: LoginElement): Promise<string> {
    return this.#locate(element).inputValue({ timeout: STEP_TIMEOUT_MS });
  }

  async waitFor(wait: { origin?: string | undefined; text?: string | undefined }): Promise<void> {
    const { origin, text } = wait;
    if (origin !== undefined) await this.#page.waitForURL((url) => url.origin === origin, { timeout: STEP_TIMEOUT_MS });
    if (text !== undefined) await this.#page.getByText(text, { exact: false }).first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  }

  async screenshot(path: string): Promise<void> {
    await this.#page.screenshot({ path });
  }

  async saveState(path: string): Promise<void> {
    await this.#context.storageState({ path });
  }

  close(): Promise<void> {
    return this.#browser.close();
  }
}
