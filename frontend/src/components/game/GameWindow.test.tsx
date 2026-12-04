// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RouterProvider, createMemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { buildRoutes } from "../../app/routes";
import type { AppConfig } from "../../app/config";
import { MAX_ATTEMPTS, type RandomFill } from "./engine";
import { GameWindow, describeHint } from "./GameWindow";

/** Random source yielding one secret per created game, in order. */
function secrets(...codes: string[]): RandomFill {
  let i = 0;
  return (array) => {
    array[0] = Number(codes[i] ?? "0");
    i += 1;
    return array;
  };
}

function setup(...codes: string[]) {
  const router = createMemoryRouter(
    [
      { path: "/game", element: <GameWindow options={{ random: secrets(...codes), createId: () => "game-test" }} /> },
      { path: "/terminal", element: <p>terminal page</p> },
    ],
    { initialEntries: ["/game"] },
  );
  render(<RouterProvider router={router} />);
  const user = userEvent.setup();
  const input = screen.getByLabelText("Guess");
  const guess = async (value: string) => {
    await user.clear(input);
    await user.type(input, `${value}{Enter}`);
  };
  return { router, user, input, guess };
}

const attempts = () => screen.getByTestId("attempts-remaining").textContent;
const history = () => within(screen.getByTestId("guess-history")).getAllByRole("listitem").map((li) => li.textContent);

afterEach(cleanup);

describe("GameWindow", () => {
  it("renders the title, rules, accessible input, keypad and terminal link", () => {
    const { input } = setup("5831");
    expect(screen.getByRole("heading", { level: 1, name: "NIGHTLINE CODEBREAKER" })).toBeTruthy();
    expect(screen.getByTestId("game-rules").textContent).toContain("Repeated digits are allowed");
    expect(input.getAttribute("inputmode")).toBe("numeric");
    expect(input.getAttribute("maxlength")).toBe("4");
    const help = document.getElementById(input.getAttribute("aria-describedby") ?? "");
    expect(help?.textContent).toContain("exactly 4 digits");
    const keypad = screen.getByRole("group", { name: "Digit keypad" });
    const keys = within(keypad).getAllByRole("button");
    expect(keys.map((b) => b.textContent)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "Backspace", "Submit guess"]);
    for (const key of keys) expect(key.className).toContain("min-h-11 min-w-11");
    expect(screen.getByRole("link", { name: "Back to terminal" }).getAttribute("href")).toBe("/terminal");
    expect(attempts()).toBe(`Attempts remaining: ${MAX_ATTEMPTS} of ${MAX_ATTEMPTS}`);
  });

  it("wins with Enter, reports attempts used, announces hints and focuses the result", async () => {
    const { guess } = setup("5831");
    await guess("1358");
    expect(history()).toEqual(["Guess 1: 1358 - 0 in the right place, 4 elsewhere"]);
    expect(screen.getByTestId("game-announcement").getAttribute("aria-live")).toBe("polite");
    expect(screen.getByTestId("game-announcement").textContent).toBe(
      "Guess 1: 1358. 0 in the right place, 4 elsewhere. 9 attempts remaining.",
    );
    await guess("5831");
    const result = screen.getByTestId("game-result");
    expect(result.textContent).toContain("You broke the code in 2 attempts.");
    expect(result.className).toContain("nl-result-won");
    expect(document.activeElement).toBe(result);
    expect((screen.getByLabelText("Guess") as HTMLInputElement).disabled).toBe(true);
  });

  it("keeps the secret out of the DOM until the 10th wrong guess, then reveals it", async () => {
    const { guess } = setup("5831");
    for (let i = 0; i < MAX_ATTEMPTS - 1; i += 1) {
      await guess("2222");
      expect(document.body.textContent).not.toContain("5831");
    }
    expect(document.body.innerHTML).not.toContain("5831");
    expect(screen.queryByTestId("game-result")).toBeNull();
    await guess("2222");
    const result = screen.getByTestId("game-result");
    expect(result.textContent).toContain("NO CARRIER");
    expect(result.textContent).toContain("The code was 5831.");
    expect(result.className).toContain("nl-result-lost");
    expect(document.activeElement).toBe(result);
    expect(attempts()).toBe(`Attempts remaining: 0 of ${MAX_ATTEMPTS}`);
    expect(history()).toHaveLength(MAX_ATTEMPTS);
  });

  it("shows a linked validation message for invalid input and keeps the attempt count", async () => {
    const { guess, input } = setup("5831");
    await guess("12a");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const error = screen.getByTestId("guess-error");
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(error.id);
    expect(error.textContent).toContain("No guess was used");
    expect(attempts()).toBe(`Attempts remaining: ${MAX_ATTEMPTS} of ${MAX_ATTEMPTS}`);
    expect(screen.queryByTestId("guess-history")).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("accepts keypad entry with backspace and submit", async () => {
    const { user, input } = setup("5831");
    const keypad = within(screen.getByRole("group", { name: "Digit keypad" }));
    for (const key of ["1", "2", "9", "Backspace", "3", "4", "7"]) {
      await user.click(keypad.getByRole("button", { name: key }));
    }
    expect((input as HTMLInputElement).value).toBe("1234");
    await user.click(keypad.getByRole("button", { name: "Submit guess" }));
    expect(history()).toEqual([`Guess 1: 1234 - ${describeHint({ exact: 1, misplaced: 1 })}`]);
    expect(attempts()).toBe(`Attempts remaining: ${MAX_ATTEMPTS - 1} of ${MAX_ATTEMPTS}`);
  });

  it("restarts with a fresh game and clears history", async () => {
    const { user, guess } = setup("5831", "0042");
    await guess("5831");
    await user.click(screen.getByRole("button", { name: "Restart game" }));
    expect(screen.queryByTestId("game-result")).toBeNull();
    expect(screen.queryByTestId("guess-history")).toBeNull();
    expect(screen.getByText("No guesses yet.")).toBeTruthy();
    expect(attempts()).toBe(`Attempts remaining: ${MAX_ATTEMPTS} of ${MAX_ATTEMPTS}`);
    await guess("5831");
    expect(history()).toEqual(["Guess 1: 5831 - 0 in the right place, 0 elsewhere"]);
    await guess("0042");
    expect(screen.getByTestId("game-result").textContent).toContain("2 attempts");
  });

  it("links back to the terminal", async () => {
    const { user, router } = setup("5831");
    await user.click(screen.getByRole("link", { name: "Back to terminal" }));
    expect(router.state.location.pathname).toBe("/terminal");
  });
});

describe("/game route", () => {
  const base: AppConfig = {
    apiBaseUrl: null,
    localMode: true,
    moderationEnabled: false,
    statusEnabled: false,
    gameEnabled: false,
    fileLibraryEnabled: false,
    demoEnabled: false,
  };

  it("renders GameWindow only when the game flag is on", () => {
    const element = (config: AppConfig) =>
      buildRoutes(config)[0]?.children?.find((route) => route.path === "/game")?.element;
    expect(element(base)).toBeUndefined();
    const on = element({ ...base, gameEnabled: true });
    expect(on !== undefined && on !== null && typeof on === "object" && "type" in on && on.type === GameWindow).toBe(true);
  });
});
