import { expect, it, vi } from "vitest";
import { browserOwnerArgument } from "../../src/backend/runtime/browser/browser-owner.js";
import { forceStop } from "../../electron/forced-stop.js";

const started = "Mon Jan  1 10:00:00 2024";
const backend = `100 90 100 T ${started} node backend`;
const worker = `101 100 100 T+ ${started} node worker`;
const browser = `200 100 200 Ss ${started} Chromium --remote-debugging-pipe ${browserOwnerArgument(100, "birth", "/sample/One Person")} --user-data-dir=/sample/One Person --no-first-run`;
const second = `201 101 201 Ss ${started} Chromium ${browserOwnerArgument(101, "birth", "/sample/two")} --user-data-dir=/sample/two --remote-debugging-pipe`;

function stop(first: string[], next = first, startToken = "birth") {
  const kill = vi.fn();
  const signal = vi.fn();
  const read = vi.fn().mockReturnValueOnce(first.join("\n")).mockReturnValue(next.join("\n"));
  const failures = forceStop({ pid: 100, kill }, { signal, read, parent: 90,
    observe: () => ({ state: "alive", identity: { platform: "darwin", startToken } }),
  });
  expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  return { failures, signal };
}

it("ends both detached browser groups before losing their parents and leaves unrelated Chrome and another copy alone", () => {
  const { failures, signal } = stop([backend, worker, browser, second,
    `250 1 250 S ${started} editor one\u2028two\u2029three`,
    `300 1 300 S ${started} Chrome --user-data-dir=/personal`,
    `400 90 400 T ${started} node backend`, browser.replace("200 100 200", "401 400 401").replace("owner=100", "owner=400")]);
  expect(failures).toEqual([]);
  expect(signal.mock.calls).toEqual([[-100, "SIGSTOP"], [-200, "SIGKILL"], [-201, "SIGKILL"]]);
});

it.each([
  ["start", browser.replace("2024", "2025")],
  ["profile", browser.replace("One Person", "One Person Copy")],
  ["parent", browser.replace("200 100", "200 101")],
  ["group", browser.replace("100 200", "100 202")],
  ["owner", browser.replace("owner=100", "owner=101")],
])("refuses a changed %s and still ends the other proved browser", (_field, changed) => {
  const { failures, signal } = stop([backend, worker, browser, second], [backend, worker, changed, second]);
  expect(failures).toEqual([{ code: "BROWSER_CLOSURE_UNPROVED", pid: 200 }]);
  expect(signal.mock.calls).toEqual([[-100, "SIGSTOP"], [-201, "SIGKILL"]]);
});

it.each(["", "invalid", backend.replace(" T ", " S "), backend.replace("100 90", "100 91")])("still ends the backend when custody is uncertain (%s)", row => {
  const { failures, signal } = stop([row, browser]);
  expect(failures).toEqual([{ code: "BROWSER_CLOSURE_UNPROVED", pid: 100 }]);
  expect(signal.mock.calls).toEqual([[-100, "SIGSTOP"]]);
});

it("refuses a different profile even when both readings agree", () => {
  const { failures, signal } = stop([backend, browser.replace("/sample/One Person", "/sample/other")]);
  expect(failures).toEqual([{ code: "BROWSER_CLOSURE_UNPROVED", pid: 200 }]);
  expect(signal.mock.calls).toEqual([[-100, "SIGSTOP"]]);
});

it("leaves the browser alone when the launch owner has a different birth token", () => {
  const rows = [backend, browser];
  const { failures, signal } = stop(rows, rows, "replacement");
  expect(failures).toEqual([{ code: "BROWSER_CLOSURE_UNPROVED", pid: 200 }]);
  expect(signal.mock.calls).toEqual([[-100, "SIGSTOP"]]);
});

it("reports an orphaned Relay browser without signaling its group", () => {
  const { failures, signal } = stop([backend, browser.replace("200 100 200", "200 1 200")]);
  expect(failures).toEqual([{ code: "BROWSER_CLOSURE_UNPROVED", pid: 200 }]);
  expect(signal.mock.calls).toEqual([[-100, "SIGSTOP"]]);
});
