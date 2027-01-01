# Spec Delta

## ADDED Requirements

### Requirement: QA explorer can drag at a position
The QA explorer SHALL have browser tools on both viewports that move to a position, press, release, and drag from one position to another, in CSS pixels of the viewport. Between a press and its release it SHALL be able to move more than once, and to read the page and take a screenshot. No tool that drags between elements, resizes the browser or turns the mouse wheel SHALL be allowed.

#### Scenario: QA explorer has the pointer tools
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its tools on `desktop` and on `mobile` include `browser_mouse_move_xy`, `browser_mouse_down`, `browser_mouse_up` and `browser_mouse_drag_xy`, and neither `browser_drag`, `browser_resize` nor `browser_mouse_wheel`

#### Scenario: Desktop drag goes an exact distance
- **WHEN** the `desktop` browser drags from (100, 250) to (179, 250) on a page that records pointer events
- **THEN** the page gets a mouse pointer that goes down at (100, 250) and up at (179, 250)

#### Scenario: Drag is held while the page is read
- **WHEN** a browser of either viewport presses on an element, moves 120px to the right, reads the page and takes a screenshot, moves back to 10px and releases
- **THEN** the page read in between shows the element held at 120px, and the release is at 10px

### Requirement: Mobile drags are touches
On the `mobile` browser, the tools that press, move, release and drag at a position SHALL act as one finger: the page SHALL get touch events and touch pointer events, and SHALL scroll where it leaves touches to the browser. A press while the finger is still down, also from an earlier page, SHALL cancel that touch first. On `desktop` the tools SHALL act as a mouse.

#### Scenario: Mobile drag is a touch
- **WHEN** the `mobile` browser drags an element 80px to the right on a page that records pointer events
- **THEN** the page gets a touch pointer that goes down, moves and goes up 80px further right, and no mouse pointer

#### Scenario: Finger scrolls the page's content
- **WHEN** the `mobile` browser drags 150px up in a list that scrolls and leaves touches to the browser
- **THEN** the list scrolls, and the page gets a cancelled pointer

#### Scenario: Second press cancels the touch
- **WHEN** the `mobile` browser presses, moves 100px to the right, and presses again without a release
- **THEN** the page gets a cancelled touch, and then a new touch at that position

#### Scenario: Touch left down does not spoil the next page
- **WHEN** the `mobile` browser presses on one page, opens another without a release, and drags there
- **THEN** the second page gets the whole drag, from its press to its release

### Requirement: QA explorer is told how to drag
The QA explorer's prompt SHALL say how to find an element's position, that a drag can be held to check the page in mid-drag, that every press is released before anything else is done, and that the tools are a mouse on `desktop` and a finger on `mobile`. It SHALL say that a scenario on swiping or dragging is done with these tools, and never with a button or key that does the same.

#### Scenario: QA explorer knows how to swipe
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says to read positions with `browser_snapshot` and its `boxes` option, to press, move and release for a drag that is held or turns back, and to release every press

#### Scenario: QA explorer does not swap a swipe for a button
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that a button or key with the same effect does not check a swipe

#### Scenario: QA explorer knows how to interrupt a touch
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that a second press on `mobile` cancels the touch as a device does, and that a scenario only about touch is `other-viewport` on `desktop`, as one only about a mouse is on `mobile`

### Requirement: QA explorer says when it lacks a tool
The QA explorer's prompt SHALL say that a scenario is `skipped` as `missing-tool` when its WHEN needs a user action that no tool of the session can make, or whose tool is refused, with a note naming the action. It SHALL say that such a scenario is never `blocked`, and that a situation no user action brings about, such as a server error, stays `cannot-arrange`.

#### Scenario: QA explorer knows a missing tool
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that an action no tool can make, or whose tool is refused, is `skipped` as `missing-tool` and never `blocked`, with a note naming the action

#### Scenario: Server error is no missing tool
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that a situation no user action brings about is `cannot-arrange`, not `missing-tool`

## MODIFIED Requirements

### Requirement: QA explorer says why it did not check a scenario
The QA explorer's prompt SHALL say when each skip reason applies, that a scenario it could have checked but did not is `unchecked` and never `skipped`, and that checking a scenario on one viewport is no reason to skip it on the other.

#### Scenario: QA explorer knows unchecked from skipped
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt names the five skip reasons, says that a scenario it ran out of turns for is `unchecked`, and says that one checked on `desktop` must be checked on `mobile` too

### Requirement: QA reports hold results and no verdict
The QA explorer's result SHALL be `qa-report.json`: per scenario and viewport a status (`pass`, `fail`, `blocked`, `skipped` or `unchecked`), a skip reason (`not-observable`, `missing-file`, `missing-tool`, `cannot-arrange`, `other-viewport` or none), steps, screenshot names and a note; and findings with severity, location, summary and scenario or none. It SHALL have no verdict. A pass with a skip reason, or a skip without a reason and a note, SHALL leave its check open and not fail the report.

#### Scenario: Report with a verdict is refused
- **WHEN** a QA report holds a `verdict`
- **THEN** the result fails validation, and the attempt fails with `invalid-result`

#### Scenario: Skip without a reason does not count
- **WHEN** a QA report marks a scenario `skipped` with an empty note, or with no skip reason, and passes another
- **THEN** the skip does not count as one of the two tries and its check stays open, and the pass counts

#### Scenario: Pass with a skip reason stays open
- **WHEN** a QA report marks a scenario `pass`, with a note and the skip reason `missing-file`
- **THEN** that check stays open, and the rest of the report counts
