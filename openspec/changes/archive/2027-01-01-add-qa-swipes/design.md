# Design

## Context

The QA explorer drives two browser servers, `desktop` and `mobile`, each a Playwright MCP 0.0.86 process with a config that `serverConfig` writes (`factory/worker/src/qa.ts`). Its role pre-approves 13 tools by name, and every other tool is denied (ADR 0019, decision 12 of `add-qa-explorer`).

`vocab` #74 needs drags of 79, 80, 59 and 60px, a card held in mid-drag, one moved out and back, slanting drags, an interrupted touch, and content that scrolls under the finger.

### What the probe showed

On 31 December 2026 the servers were started in the deployed QA image, with no network, on a page that logs pointer and touch events.

| Set-up | Result |
| --- | --- |
| Position tools on `desktop` | Exact positions, as a mouse. A press can be held over other tool calls, a snapshot included |
| The same on `mobile`, with no change | Works, but sends a **mouse**: no touch event, and a list does not scroll |
| `mobile` with Chromium's `Emulation.setEmitTouchEventsForMouse` | Real touches, but every mouse call and `browser_click` **hangs until it times out** |
| `mobile` with a hook that sends `Input.dispatchTouchEvent` | Real touches at exact positions, with no hang. A list scrolls and its pointer is cancelled. `browser_click` works as before |
| A touch left down, then another page | The next page got **no touch at all**, until the hook cancelled the old touch before a new press |

`browser_snapshot` has an option `boxes`, which gives each element's box in the same CSS pixels.

What was not tried: `vocab` itself, Fargate, and a real session of the explorer.

## Goals / Non-Goals

**Goals:**
- Every swipe scenario of #74 can be tried, on the viewport it is about.
- A tool that QA lacks is named as such, costs no extra session or deploy, and is hard to miss at acceptance.

**Non-Goals:** other gestures, tests in the target, a change to how the verdict is derived.

## Decisions

### 1. The browser server's own position tools

`serverConfig` sets `capabilities: ["core", "vision"]`. In 0.0.86, `vision` adds six tools and nothing else. The role allows four of them on both servers: move, down, up and drag.

- **Not `browser_mouse_click_xy`:** `browser_click` does it, and checks that the element can be clicked.
- **Not `browser_mouse_wheel`:** nothing has needed it, and it is no finger.
- **Not `browser_drag`:** it goes between the middles of two elements, and on `mobile` it is a mouse.

Rejected: an MCP server of the factory's own with a `swipe` tool. It would need a second connection to the same browser, and a tool for each gesture.

### 2. On `mobile`, a hook turns them into touches

The server's config takes `initPage`: modules it calls with each new page. A new module, `factory/worker/src/qa-touch.ts`, replaces three functions of that page's `mouse` object with ones that send `Input.dispatchTouchEvent` over a CDP session:
- `move` keeps the position, and sends `touchMove` only while the finger is down
- `down` sends `touchStart` there, after a `touchCancel` if the finger is still down
- `up` sends `touchEnd`, and nothing if no finger is down

The four tools call exactly these functions. `browser_click`, `browser_hover` and the others go another way and do not change. Only `mobile`'s config names the module.

Cancelling before a new press fixes the touch left down, and gives QA a way to interrupt a touch, which #74 has a scenario for.

- **Rejected: Chromium's emulation of touch from the mouse.** It hangs (above).
- **Rejected: leaving `mobile` with a mouse.** `vocab`'s card would answer it, so QA would pass. But a browser that takes the finger for scrolling is what breaks swipes on real phones, and a mouse never shows that.
- **Accepted: this depends on how 0.0.86 is built.** The versions are pinned, and the docker test fails if an upgrade breaks it.

### 3. Security stays as it is

- The four tools take numbers and a button's name, and return no page data that a snapshot would not.
- `browser_evaluate`, `browser_run_code_unsafe` and the rest stay denied by the runner. The hook runs in the server's process, but it is the factory's code in the image, owned by root. The session can neither change it nor name another.
- The origin limits, the sign-in and the QA task's rights do not change.

### 4. What the prompt says

A new part of "How to work" in `qa-explorer.md`:
- **Positions:** `browser_snapshot` with `boxes: true`, read again after anything moves.
- **A plain drag:** `browser_mouse_drag_xy`.
- **A drag that is held, turns back or is checked on the way:** move, press, move (more than once), look, release.
- **Release every press** before any other action, also after an error.
- **Desktop is a mouse, mobile a finger.** A second press on `mobile` interrupts the touch, as a device can. The press that follows is released where it is.
- **No stand-ins:** a button or a key with the same effect does not check a swipe.
- **A scenario only about touch is `other-viewport` on `desktop`,** and one only about a mouse is on `mobile`.

`maxTurns` stays at 150. A held drag takes about 5 calls, so 10 swipe scenarios on two viewports may come close to it. A stop there splits the batch, as today.

### 5. The skip reason `missing-tool`

It is for a **user action** that no tool can make, or whose tool is refused. A situation that no user action brings about, such as a server error, stays `cannot-arrange`.

- **Never `blocked`.** `blocked` makes the verdict `issues`, and the classifier then chose a second deploy that could not help.
- **Settled by the first skip.** Every session of a run has the same tools, so a second try only costs money.
- **Except when the scenario was checked on the other viewport.** Then only `other-viewport` settles it, as for every other reason (`settleSkips`), because both viewports have the same tools.

Rejected: reading the session's denied calls instead. A denied call does not say which scenario it was for, and an explorer that reads its tool list never makes the call.

### 6. The run still goes to acceptance, with a warning

A run whose only gaps are `missing-tool` stays `clean`. The acceptance comment gets a warning just above how to answer, with the number of scenarios and the two ways on: try them by hand, or `/abort`, add the tool, deploy and `/resume`.

**Rejected: escalating instead.** It would fit "fix the factory first" and free `test`, but some actions will never have a tool. Such a change would escalate again after every `/resume`, with no way to release it except a new command that waives the gap. In acceptance the owner has both ways, for the same cost.

The owner decided this on 31 December 2026.

## ADRs

ADR 0019 gets an amendment: the four tools, the touch hook and what it depends on, `missing-tool`, and the rejected options above. No new ADR.

## Risks / Trade-offs

- **The touch comes from the browser's debugging interface, not from hardware.** Chromium handles it as a touch, scrolling included. iOS Safari may still differ, and no part of QA covers it.
- **The explorer may call too much `missing-tool`.** The note has to name the action, and the warning shows the owner each one.
- **More of QA's time on swipes.** #74 had 15 scenarios skipped, so expect a run to cost more than the last one, about $24 by estimate.

## Migration Plan

New images only. Stored reports and inputs stay valid, since `skipReason` only gains a value. To go back, deploy the commit before. A run that has already stored `missing-tool` would then be ignored as a report of another format, and its work item needs `/abort` and `/resume`.

`vocab` #74 was stopped with `/abort` in its build on 31 December 2026, after a `/revise`, and `test` is free. Order:
1. #74 stays stopped until this change is deployed: its next QA run would lack the same tools.
2. Deploy, with no execution running or paused.
3. The owner sends `/resume` on #74. It goes on where it stopped: from the build with the tasks left, and from QA or acceptance with Review and the `test` deploy. Either way a new QA run starts with every check open.

`fix-revise-updates-spec` goes out in the same deploy, since #74 needs both before its `/resume`. Both change `CLAUDE.md`, so the second to merge takes in `master` first.

## Proof run

On `vocab` #74, after its `/resume`:

| Point | Result |
| --- | --- |
| The 15 swipe scenarios are checked on at least one viewport, or the note says why not | Yes: 14 passed. "Long answer scrolls inside the card" was skipped as `cannot-arrange`, with its reason |
| "Shorter swipe springs back" is tried 1px below each limit that the specs name by then (79px and 59px today) | Yes, at 119px both ways and 59px down, on both viewports. 120px counted as a swipe |
| "Moving card shows what the swipe says" has a screenshot of the held card | Yes, two on each viewport |
| "Long answer scrolls inside the card" is tried by touch on `mobile` | Partly, in two sessions: no answer in the test data is longer than the card. A long sentence was scrolled to its end by touch, and the page stayed put |
| "Interrupted swipe answers nothing" is tried by touch on `mobile` | Yes: a second press cancelled a touch held at 140px, and the card sprang back |
| No check is `blocked` for want of a tool | None is `blocked`. "Button colours come with readable text" was skipped as `missing-tool` on both viewports, since QA can't switch to the dark theme, and the acceptance comment warned about it |
| Turns and estimated cost per session, against 150 and $5.00 | Nine sessions of 24 to 41 model responses and $1.87 to $4.22, $24.39 in all. `num_turns` in the result (219 to 590) also counts tool calls, so it is not what the cap of 150 counts |

The run was on 1 January 2027: 122 checks, 92 passed, 30 skipped, none failed, verdict `clean`. Sessions also used the press and release tools for quick repeated presses, such as a second press while an answer is saved.

Left for later: QA can't switch the colour scheme, and can't make a request fail for a while or answer slowly.
