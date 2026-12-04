// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlinkingCursor } from "./BlinkingCursor";
import { BootSequence, bootLineDelay } from "./BootSequence";
import { MAX_SEQUENCE_MS } from "./motion";
import { PageTransition } from "./PageTransition";
import { asciiBar, ProgressBar, progressFraction } from "./ProgressBar";
import { TerminalToast } from "./TerminalToast";
import { TypingText, typingStep } from "./TypingText";

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduce && query.includes("reduce"),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

/** Advances fake time in small steps so each timer-driven render schedules the next timer. */
function advance(ms: number, step = 10) {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    act(() => {
      vi.advanceTimersByTime(Math.min(step, ms - elapsed));
    });
  }
}

beforeEach(() => stubReducedMotion(false));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("TypingText", () => {
  const TEXT = "CONNECTION ESTABLISHED";

  it("gives assistive tech the full text at once while the visual layer types", () => {
    vi.useFakeTimers();
    render(<TypingText text={TEXT} testId="typing" />);
    const el = screen.getByTestId("typing");
    expect(el.dataset.typing).toBe("typing");
    const srOnly = el.querySelector(".sr-only");
    expect(srOnly?.textContent).toBe(TEXT);
    const visual = el.querySelector('[aria-hidden="true"]');
    expect(visual).not.toBeNull();
    // The invisible ghost reserves the final size from the first render.
    expect(el.querySelector(".nl-typing-ghost")?.textContent).toBe(TEXT);
  });

  it("finishes within maxDurationMs, then renders plain text and calls onDone once", () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const long = "x".repeat(600);
    render(<TypingText text={long} charDelayMs={20} maxDurationMs={1000} testId="typing" onDone={onDone} />);
    advance(1000);
    const el = screen.getByTestId("typing");
    expect(el.dataset.typing).toBe("done");
    expect(el.textContent).toBe(long);
    expect(el.querySelector(".sr-only")).toBeNull();
    advance(1000);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("renders the full text immediately under reduced motion", () => {
    stubReducedMotion(true);
    const onDone = vi.fn();
    render(<TypingText text={TEXT} as="p" testId="typing" onDone={onDone} />);
    const el = screen.getByTestId("typing");
    expect(el.tagName).toBe("P");
    expect(el.dataset.typing).toBe("done");
    expect(el.textContent).toBe(TEXT);
    expect(screen.queryByTestId("blinking-cursor")).toBeNull();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("reveals enough characters per step to respect the duration cap", () => {
    expect(typingStep(10, 20, 1000)).toBe(1);
    expect(typingStep(600, 20, 1000)).toBe(12);
    expect(typingStep(0, 20, 1000)).toBe(1);
  });
});

describe("BlinkingCursor", () => {
  it("is decorative and blinks only when motion is allowed", () => {
    render(<BlinkingCursor />);
    const cursor = screen.getByTestId("blinking-cursor");
    expect(cursor.getAttribute("aria-hidden")).toBe("true");
    expect(cursor.className).toContain("nl-blink");
    cleanup();
    stubReducedMotion(true);
    render(<BlinkingCursor char="#" />);
    const steady = screen.getByTestId("blinking-cursor");
    expect(steady.className).not.toContain("nl-blink");
    expect(steady.textContent).toBe("#");
  });
});

describe("BootSequence", () => {
  const LINES = ["BOOT", { text: "MODEM OK", tone: "ok" as const }, "LINK", "READY"];

  it("reveals lines over time and finishes within the 1.5 s cap", () => {
    vi.useFakeTimers();
    const onComplete = vi.fn();
    render(<BootSequence lines={LINES} label="Boot log" totalMs={9000} onComplete={onComplete} />);
    const list = screen.getByRole("list", { name: "Boot log" });
    expect(list.querySelectorAll("li")).toHaveLength(1);
    expect(screen.getByTestId("boot-sequence").getAttribute("aria-busy")).toBe("true");
    advance(MAX_SEQUENCE_MS);
    expect(list.querySelectorAll("li")).toHaveLength(4);
    expect(screen.getByText("MODEM OK").className).toContain("text-primary");
    expect(screen.queryByRole("button", { name: "Skip boot sequence" })).toBeNull();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("can be skipped, keeping focus on the log instead of the page body", () => {
    vi.useFakeTimers();
    const onComplete = vi.fn();
    render(<BootSequence lines={LINES} label="Boot log" onComplete={onComplete} />);
    const skip = screen.getByRole("button", { name: "Skip boot sequence" });
    expect(skip.className).toContain("min-h-11");
    skip.focus();
    fireEvent.click(skip);
    expect(screen.getByRole("list", { name: "Boot log" }).querySelectorAll("li")).toHaveLength(4);
    expect(document.activeElement).toBe(screen.getByTestId("boot-sequence"));
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("moves focus off Skip when the sequence ends on its own", () => {
    vi.useFakeTimers();
    render(<BootSequence lines={LINES} label="Boot log" />);
    screen.getByRole("button", { name: "Skip boot sequence" }).focus();
    advance(MAX_SEQUENCE_MS);
    expect(document.activeElement).toBe(screen.getByTestId("boot-sequence"));
  });

  it("shows every line at once under reduced motion", () => {
    stubReducedMotion(true);
    const onComplete = vi.fn();
    render(<BootSequence lines={LINES} label="Boot log" onComplete={onComplete} />);
    expect(screen.getByRole("list", { name: "Boot log" }).querySelectorAll("li")).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "Skip boot sequence" })).toBeNull();
    expect(screen.getByTestId("boot-sequence").dataset.state).toBe("done");
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("clamps the line delay to the cap", () => {
    expect(bootLineDelay(4, 9000)).toBe(MAX_SEQUENCE_MS / 3);
    expect(bootLineDelay(4, 600)).toBe(200);
    expect(bootLineDelay(1, 600)).toBe(0);
  });
});

describe("ProgressBar", () => {
  it("exposes a determinate value with an ASCII bar", () => {
    render(<ProgressBar label="Uploading" value={50} width={10} />);
    const bar = screen.getByRole("progressbar", { name: "Uploading" });
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.getAttribute("aria-valuetext")).toBe("50%");
    expect(bar.textContent).toBe("[#####.....]  50%");
    expect(bar.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  });

  it("clamps out-of-range and non-finite values", () => {
    expect(progressFraction(150, 100)).toBe(1);
    expect(progressFraction(-5, 100)).toBe(0);
    expect(progressFraction(Number.NaN, 100)).toBe(0);
    expect(progressFraction(5, 0)).toBe(0);
    expect(asciiBar(0.25, 8)).toBe("##......");
    render(<ProgressBar label="Over" value={250} />);
    expect(screen.getByRole("progressbar", { name: "Over" }).getAttribute("aria-valuenow")).toBe("100");
  });

  it("omits aria-valuenow when indeterminate and stops the sweep under reduced motion", () => {
    render(<ProgressBar label="Loading boards" />);
    const bar = screen.getByRole("progressbar", { name: "Loading boards" });
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    expect(bar.querySelector(".nl-progress-sweep")).not.toBeNull();
    cleanup();
    stubReducedMotion(true);
    render(<ProgressBar label="Loading boards" />);
    const still = screen.getByRole("progressbar", { name: "Loading boards" });
    expect(still.querySelector(".nl-progress-sweep")).toBeNull();
    expect(still.textContent).toContain("####");
  });
});

describe("TerminalToast", () => {
  it("announces errors as alerts and success as status with a text prefix", () => {
    render(
      <>
        <TerminalToast tone="error" testId="err">
          Could not post.
        </TerminalToast>
        <TerminalToast tone="success" testId="ok">
          Message posted.
        </TerminalToast>
      </>,
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Error: Could not post.");
    expect(alert.querySelector('[aria-hidden="true"]')?.textContent).toBe("[FAIL]");
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Success: Message posted.");
    expect(status.className).toContain("nl-toast-enter");
  });

  it("has a 44px dismiss control only when dismissible, and no entry animation under reduced motion", () => {
    stubReducedMotion(true);
    const onDismiss = vi.fn();
    render(
      <TerminalToast tone="info" onDismiss={onDismiss}>
        Note
      </TerminalToast>,
    );
    const button = screen.getByRole("button", { name: "Dismiss message" });
    expect(button.className).toContain("min-h-11");
    fireEvent.click(button);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").className).not.toContain("nl-toast-enter");
  });
});

describe("PageTransition", () => {
  function Counter() {
    const [count, setCount] = useState(0);
    return (
      <button type="button" onClick={() => setCount((n) => n + 1)}>
        count {count}
      </button>
    );
  }

  it("renders children at once and replays the entry on key change without remounting", () => {
    const { rerender } = render(
      <PageTransition transitionKey="/boards">
        <Counter />
      </PageTransition>,
    );
    const wrapper = screen.getByTestId("page-transition");
    expect(wrapper.dataset.transition).toBe("enter");
    expect(wrapper.dataset.phase).toBe("a");
    fireEvent.click(screen.getByRole("button"));
    rerender(
      <PageTransition transitionKey="/search">
        <Counter />
      </PageTransition>,
    );
    expect(wrapper.dataset.phase).toBe("b");
    // Same element and preserved child state: nothing was remounted.
    expect(screen.getByTestId("page-transition")).toBe(wrapper);
    expect(screen.getByRole("button").textContent).toBe("count 1");
  });

  it("does not animate under reduced motion", () => {
    stubReducedMotion(true);
    render(
      <PageTransition transitionKey="/">
        <p>Page</p>
      </PageTransition>,
    );
    const wrapper = screen.getByTestId("page-transition");
    expect(wrapper.dataset.transition).toBe("none");
    expect(wrapper.hasAttribute("data-phase")).toBe(false);
    expect(screen.getByText("Page")).toBeTruthy();
  });
});
