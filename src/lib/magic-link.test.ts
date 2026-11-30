import { beforeEach, describe, expect, it, vi } from "vitest";

const updates = vi.hoisted(() => [] as any[]);
const sent = vi.hoisted(() => [] as any[]);
vi.mock("./supabase", () => ({
  createSupabaseServiceClient: () => ({
    auth: { admin: {
      generateLink: async () => ({ data: { properties: { hashed_token: "tok" }, user: { id: "user-1" } }, error: null }),
      createUser: async () => ({ data: { user: { id: "user-1" } }, error: null }),
      updateUserById: async (id: string, attributes: any) => { updates.push({ id, attributes }); return { data: { user: {} }, error: null }; },
    } },
  }),
}));
vi.mock("./email", () => ({
  sendScoutEmail: async (message: any) => { sent.push(message); return { id: "email-1" }; },
  escapeHtml: (value: string) => value,
  fromAddress: () => "Scout <kate@updates.applyscout.app>",
  siteUrl: () => "https://applyscout.app",
}));
import { sendSignInLink } from "./magic-link";

beforeEach(() => { updates.length = 0; sent.length = 0; });

describe("sign-in link signup source", () => {
  it("stages the answer on the auth user and leaves it out of the email", async () => {
    const sentLink = await sendSignInLink("new@example.com", "/onboarding", "https://applyscout.app", { heard_from: "other", heard_from_other: "A podcast" });
    expect(sentLink).toBe(true);
    expect(updates).toEqual([{
      id: "user-1",
      attributes: { app_metadata: { signup_heard_from: "other", signup_heard_from_other: "A podcast" } },
    }]);
    const body = `${sent[0].subject}\n${sent[0].text}\n${sent[0].html}`;
    expect(body).not.toContain("podcast");
    expect(body).not.toContain("signup_heard_from");
    expect(body).not.toContain("chatgpt_ai");
    const link = new URL(sent[0].text.split("\n").find((line: string) => line.startsWith("http")));
    expect([...link.searchParams.keys()].sort()).toEqual(["next", "token_hash", "type"]);
  });

  it("clears a previously staged answer when the field is left blank", async () => {
    await sendSignInLink("new@example.com", "/onboarding", "https://applyscout.app", null);
    expect(updates[0].attributes.app_metadata).toEqual({ signup_heard_from: null, signup_heard_from_other: null });
  });
});
