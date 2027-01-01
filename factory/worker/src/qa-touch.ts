/**
 * Makes the `mobile` browser's position tools a finger (add-qa-swipes design, decision 2; ADR 0019).
 * The browser server loads this file with `require` for each new page (`browser.initPage` in its
 * config, which `serverConfig` writes) and calls its default export.
 *
 * `browser_mouse_move_xy`, `_down`, `_up` and `_drag_xy` of Playwright MCP 0.0.86 call only the
 * page's `mouse.move`, `down` and `up`, which send a mouse, also to a page with touch. Here these
 * three send `Input.dispatchTouchEvent` instead, so the page gets touches and scrolls under them.
 * `browser_click` and `browser_hover` do not use them and stay as they are.
 *
 * It runs in the server's process, in the QA image only: it imports nothing, and has types of its
 * own for the little of Playwright it uses. `qa-image.docker.test.ts` fails if an upgrade breaks it.
 */
interface CdpSession {
  send(method: "Input.dispatchTouchEvent", params: { type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel"; touchPoints: { x: number; y: number }[] }): Promise<unknown>;
}
/** The functions this replaces; the options they take are for a mouse. */
export interface PageMouse {
  move(x: number, y: number): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
}
export interface TouchPage {
  mouse: PageMouse;
  context(): { newCDPSession(page: TouchPage): Promise<CdpSession> };
}

export default async function touchInsteadOfMouse({ page }: { page: TouchPage }): Promise<void> {
  const session = await page.context().newCDPSession(page);
  const touch = async (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel"): Promise<void> => {
    const touchPoints = type === "touchStart" || type === "touchMove" ? [{ ...position }] : [];
    await session.send("Input.dispatchTouchEvent", { type, touchPoints });
  };
  let position = { x: 0, y: 0 };
  /** Whether the finger is down. It outlives a navigation, as the browser's own record of the touch does. */
  let down = false;

  page.mouse.move = async (x, y) => {
    position = { x, y };
    // A finger that touches nothing does not move over the page.
    if (down) await touch("touchMove");
  };
  page.mouse.down = async () => {
    // A touch left down, here or on an earlier page, would keep the next page from getting any.
    if (down) {
      down = false;
      await touch("touchCancel");
    }
    await touch("touchStart");
    down = true;
  };
  page.mouse.up = async () => {
    if (!down) return;
    down = false;
    await touch("touchEnd");
  };
}
