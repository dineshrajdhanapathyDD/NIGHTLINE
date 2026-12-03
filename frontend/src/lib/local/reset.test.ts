import { describe, expect, it } from "vitest";
import { LOCAL_NAMESPACE, createLocalRepository, createMemoryStorage } from "./repository";
import { RESET_CONFIRMATION, resetLocalData } from "./reset";

describe("local reset", () => {
  function seeded() {
    const storage = createMemoryStorage({ "nightline:other": "keep", "unrelated": "keep" });
    const repo = createLocalRepository({ storage, now: () => Date.parse("2025-04-01T00:00:00.000Z") });
    const { post } = repo.createRootPost({ boardId: "COMMUNITY", title: "Local hello", content: "Hi." }, "LocalUser");
    return { storage, repo, post };
  }

  it("does nothing without the exact confirmation token", () => {
    const { storage, repo, post } = seeded();
    expect(resetLocalData(storage, "")).toEqual({ reset: false, reason: "CONFIRMATION_REQUIRED" });
    expect(resetLocalData(storage, "reset local data")).toEqual({ reset: false, reason: "CONFIRMATION_REQUIRED" });
    expect(repo.findPost(post.postId)).toEqual(post);
  });

  it("clears only the versioned namespace and keeps seed data", () => {
    const { storage, repo, post } = seeded();
    const seedCount = repo.allPosts().length - 1;
    expect(resetLocalData(storage, RESET_CONFIRMATION)).toEqual({ reset: true, namespace: LOCAL_NAMESPACE });
    expect(storage.keys()).toEqual(["nightline:other", "unrelated"]);
    expect(repo.findPost(post.postId)).toBeUndefined();
    expect(repo.allPosts()).toHaveLength(seedCount);
  });

  it("reports unavailable storage instead of throwing", () => {
    const broken = {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(resetLocalData(broken, RESET_CONFIRMATION)).toEqual({ reset: false, reason: "STORAGE_UNAVAILABLE" });
  });
});
