# Proposal

## Why

`vocab` #74 is about a card that is swiped, and no swipe was ever tried in a browser. QA has no tool that drags: `browser_drag` is not among the tools it may use.
- The first QA run called the swipes `blocked`. The classifier took that for `infra`, so the change was deployed and tested again with the same tools.
- The second run skipped all 15 swipe scenarios as `cannot-arrange`, and its verdict was `clean`. Only unit tests cover them, without layout or touch.

Allowing `browser_drag` would not be enough. It goes from the middle of one element to the middle of another, so it cannot drag 79px, hold a card or move it back, and on `mobile` it sends a mouse, not a finger.

## What Changes

- **QA can press, move and release at a position,** and drag from one position to another, on both viewports. It uses four tools of the browser server it already has: `browser_mouse_move_xy`, `browser_mouse_down`, `browser_mouse_up` and `browser_mouse_drag_xy`.
- **On `mobile` these tools are a finger.** A small module of the factory's, loaded by the browser server, makes them send touch events. So a page scrolls under the finger, and a touch can be cancelled, as on a phone.
- **QA is told how to use them:** where positions come from, how to hold and check a card in mid-drag, and always to release.
- **A new skip reason, `missing-tool`,** for a user action that none of QA's tools can make, or whose tool is refused. Such a check is never `blocked`, so it no longer causes another deploy. It is settled by its first skip, since a second session has the same tools.
- **The acceptance comment warns** when QA lacked a tool: it names the scenarios, and says that the owner can try them by hand or stop the work item until QA has the tool.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `roles`: the QA explorer's pointer tools, touch on `mobile`, what its prompt says about them, and the skip reason `missing-tool`
- `orchestration`: a `missing-tool` skip is settled at once, and the acceptance comment warns of it

## Out of scope

- **Any other new tool:** `browser_drag`, `browser_resize`, the mouse wheel, and gestures with two fingers.
- **Taps on `mobile`:** `browser_click` keeps sending a mouse click there, as it does today.
- **The verdict.** A run with `missing-tool` skips can still be `clean` and go to acceptance (`design.md`, decision 6).
- **Swipe tests in `vocab`,** and any change to #74's code.
- **The other two gaps found on #74:** a `/revise` that Review undoes, and tests that a task breaks. Both are in the change `fix-revise-updates-spec`.

## Impact

- **Code:** `factory/roles/qa-explorer.yaml` and `qa-explorer.md`; `factory/worker/src/qa.ts` and a new module beside it; `factory/artifacts/src/qa.ts`; `factory/orchestrator/src/qa-progress.ts`, `qa-comment.ts` and `acceptance.ts`; their tests and the QA image's fixture site.
- **Contract:** the QA report's `skipReason` gets one more value. Stored reports stay valid. There is no migration.
- **Dependencies and infrastructure:** none new. `@playwright/mcp` stays at 0.0.86.
- **Security:** no new secret or network access, and page scripts stay denied (`design.md`, decision 3).
- **Documents:** ADR 0019 gets an amendment, and `CLAUDE.md` names the new skip reason.
- **Deploy:** new images only, with no execution running or paused, #74's included (`design.md`, "Migration Plan").
