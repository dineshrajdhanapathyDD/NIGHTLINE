// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../lib/api/client";
import { ApiError, networkError } from "../../lib/api/errors";
import type { PostResponse } from "../../lib/api/schemas";
import { FeatureProvider } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";
import { MessageComposer } from "./MessageComposer";
import { deferred, LOCAL_CONFIG, localClient, sample, serverError } from "./testing";

afterEach(cleanup);

const THREAD = "5eed0000-0000-4000-8000-000000000023"; // root with replies

function setup(client: ApiClient, path: string) {
  const router = createMemoryRouter(
    [
      { path: "/compose/:boardId", element: <MessageComposer mode="root" /> },
      { path: "/threads/:threadId/reply", element: <MessageComposer mode="reply" /> },
      { path: "*", element: <p>Other route</p> },
    ],
    { initialEntries: [path] },
  );
  render(
    <FeatureProvider config={LOCAL_CONFIG} client={client}>
      <SessionProvider>
        <RouterProvider router={router} />
      </SessionProvider>
    </FeatureProvider>,
  );
  return { router, user: userEvent.setup() };
}

async function signedIn(): Promise<ApiClient> {
  const client = localClient();
  await client.createSession({ handle: "NightOwl", accountType: "guest" });
  return client;
}

async function rootsTitled(client: ApiClient, title: string) {
  const { posts } = await client.listBoardPosts("CLOUD_LAB", { limit: 50 });
  return posts.filter((p) => p.title === title);
}

describe("MessageComposer", () => {
  it("shows a link to guest entry instead of the form when no session is active", async () => {
    setup(localClient(), "/compose/CLOUD_LAB");
    const link = await screen.findByRole("link", { name: "Enter as a guest" });
    expect(link.getAttribute("href")).toBe("/enter");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("posts a root message, moves focus to the confirmation, and links to the new thread", async () => {
    const client = await signedIn();
    const { user } = setup(client, "/compose/CLOUD_LAB");

    const title = await screen.findByRole("textbox", { name: "Title" });
    const content = screen.getByRole("textbox", { name: "Message" });
    expect(title.getAttribute("aria-describedby")).toContain(screen.getByTestId("title-count").id);
    await user.type(title, "  Serverless at 3am  ");
    await user.type(content, "Cold starts are the ghost in the machine.");
    expect(screen.getByTestId("title-count").textContent).toBe("17 / 120 characters");
    await user.click(screen.getByRole("button", { name: "Post message" }));

    const success = await screen.findByTestId("composer-success");
    expect(document.activeElement).toBe(success);
    const [created] = await rootsTitled(client, "Serverless at 3am");
    expect(created).toBeDefined();
    expect(within(success).getByRole("link", { name: "Open your new thread" }).getAttribute("href")).toBe(
      `/threads/${created!.postId}`,
    );
  });

  it("counts code points after trimming and validates before submitting", async () => {
    const client = await signedIn();
    const createRootPost = vi.fn<ApiClient["createRootPost"]>(client.createRootPost);
    const { user } = setup({ ...client, createRootPost }, "/compose/CLOUD_LAB");

    const title = await screen.findByRole("textbox", { name: "Title" });
    await user.type(title, "  \u{1F600}\u{1F600}  ");
    expect(screen.getByTestId("title-count").textContent).toBe("2 / 120 characters");
    await user.click(screen.getByRole("button", { name: "Post message" }));

    expect(createRootPost).not.toHaveBeenCalled();
    expect(title.getAttribute("aria-invalid")).toBe("true");
    expect(title.getAttribute("aria-describedby")).toMatch(/title-error/);
    expect(screen.getByText("Title must be at least 3 characters.")).toBeTruthy();
    const content = screen.getByRole("textbox", { name: "Message" });
    expect(content.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(title);
    expect((title as HTMLInputElement).value).toBe("  \u{1F600}\u{1F600}  ");
  });

  it("attaches server field errors to the matching field and keeps the draft", async () => {
    const client = await signedIn();
    const rejection = new ApiError({
      kind: "http",
      status: 400,
      code: "VALIDATION_ERROR",
      message: "The request was not accepted. Check the highlighted fields.",
      requestId: "req-val-0001",
      fields: { title: "Must be 3-120 characters after trimming." },
    });
    const createRootPost = vi.fn<ApiClient["createRootPost"]>().mockRejectedValue(rejection);
    const { user } = setup({ ...client, createRootPost }, "/compose/CLOUD_LAB");

    const title = await screen.findByRole("textbox", { name: "Title" });
    await user.type(title, "Valid title");
    await user.type(screen.getByRole("textbox", { name: "Message" }), "Body");
    await user.click(screen.getByRole("button", { name: "Post message" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Request ID: req-val-0001");
    expect(title.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Must be 3-120 characters after trimming.")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message" }).getAttribute("aria-invalid")).toBe("false");
    expect((title as HTMLInputElement).value).toBe("Valid title");
  });

  it("reuses one intent for a retry after a lost response and stores a single post", async () => {
    const client = await signedIn();
    // The write commits, then the response is lost: the retry must replay, not duplicate.
    const createRootPost = vi
      .fn<ApiClient["createRootPost"]>()
      .mockImplementationOnce(async (input, options) => {
        await client.createRootPost(input, options);
        throw networkError();
      })
      .mockImplementation(client.createRootPost);
    const { user } = setup({ ...client, createRootPost }, "/compose/CLOUD_LAB");

    await user.type(await screen.findByRole("textbox", { name: "Title" }), "Retry me once");
    await user.type(screen.getByRole("textbox", { name: "Message" }), "Same intent, same key.");
    await user.click(screen.getByRole("button", { name: "Post message" }));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be reached");
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Retry me once");

    await user.click(screen.getByRole("button", { name: "Post message" }));
    await screen.findByTestId("composer-success");
    const first = createRootPost.mock.calls[0]![1]!.intent!;
    const second = createRootPost.mock.calls[1]![1]!.intent!;
    expect(second).toBe(first);
    expect(await rootsTitled(client, "Retry me once")).toHaveLength(1);
  });

  it("uses a new intent when the draft changes after a failure", async () => {
    const client = await signedIn();
    const createRootPost = vi
      .fn<ApiClient["createRootPost"]>()
      .mockRejectedValueOnce(serverError())
      .mockImplementation(client.createRootPost);
    const { user } = setup({ ...client, createRootPost }, "/compose/CLOUD_LAB");

    const title = await screen.findByRole("textbox", { name: "Title" });
    await user.type(title, "First draft");
    await user.type(screen.getByRole("textbox", { name: "Message" }), "Body");
    await user.click(screen.getByRole("button", { name: "Post message" }));
    await screen.findByRole("alert");
    await user.type(title, " edited");
    await user.click(screen.getByRole("button", { name: "Post message" }));
    await screen.findByTestId("composer-success");

    const first = createRootPost.mock.calls[0]![1]!.intent!;
    const second = createRootPost.mock.calls[1]![1]!.intent!;
    expect(second.key).not.toBe(first.key);
    expect(await rootsTitled(client, "First draft edited")).toHaveLength(1);
  });

  it("disables submit while pending so a double click sends once", async () => {
    const client = await signedIn();
    const slow = deferred<PostResponse>();
    const createRootPost = vi.fn<ApiClient["createRootPost"]>().mockReturnValue(slow.promise);
    const { user } = setup({ ...client, createRootPost }, "/compose/CLOUD_LAB");

    await user.type(await screen.findByRole("textbox", { name: "Title" }), "Pending title");
    await user.type(screen.getByRole("textbox", { name: "Message" }), "Body");
    const button = screen.getByRole("button", { name: "Post message" });
    await user.dblClick(button);
    expect(createRootPost).toHaveBeenCalledTimes(1);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    const real = await client.createRootPost({ boardId: "CLOUD_LAB", title: "Pending title", content: "Body" });
    slow.resolve(real);
    await screen.findByTestId("composer-success");
  });

  it("shows not found for an unknown board", async () => {
    setup(await signedIn(), "/compose/NOPE");
    expect(await screen.findByTestId("composer-not-found")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("replies with the root title as context and links to the thread", async () => {
    const client = await signedIn();
    const { post } = await client.getThread(THREAD);
    const { user } = setup(client, `/threads/${THREAD}/reply`);

    expect((await screen.findByTestId("reply-context")).textContent).toContain(post.title!);
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    await user.type(screen.getByRole("textbox", { name: "Reply" }), "Late-night reply.");
    await user.click(screen.getByRole("button", { name: "Post reply" }));

    const success = await screen.findByTestId("composer-success");
    expect(document.activeElement).toBe(success);
    expect(within(success).getByRole("link", { name: "View your reply in the thread" }).getAttribute("href")).toBe(
      `/threads/${THREAD}`,
    );
    const { replies } = await client.getThread(THREAD, { limit: 100 });
    expect(replies.filter((r) => r.content === "Late-night reply.")).toHaveLength(1);
  });

  it("follows ROOT_POST_REQUIRED from a reply target to the root reply route", async () => {
    const reply = sample().posts.find((p) => p.threadId === THREAD && p.postId !== THREAD)!;
    const { router } = setup(await signedIn(), `/threads/${reply.postId}/reply`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/threads/${THREAD}/reply`));
    expect(await screen.findByTestId("reply-context")).toBeTruthy();
  });
});
