import { beforeEach, describe, expect, it, vi } from "vitest";

const inserts = vi.hoisted(() => [] as any[]);
vi.mock("./supabase", () => ({
  createSupabaseServiceClient: () => ({
    from: () => ({
      insert(value: any) {
        inserts.push(value);
        return { select: () => ({ single: async () => ({ data: { id: "lead-1" }, error: null }) }) };
      },
    }),
  }),
}));
vi.mock("./rate-limit", () => ({
  clientIp: () => "203.0.113.5",
  rateLimit: async () => ({ allowed: true }),
  tooManyRequests: () => new Response(null, { status: 429 }),
}));
vi.mock("./posthog-server", () => ({ getPostHogServer: () => null }));
import { POST } from "../pages/api/book-call";

async function submit(body: Record<string, unknown>) {
  return POST({
    request: new Request("https://applyscout.app/api/book-call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  } as any) as Promise<Response>;
}

const person = { full_name: "Ada Lovelace", email: "Ada@Example.com", primary_role: "Engineer" };

beforeEach(() => { inserts.length = 0; });

describe("booking lead source", () => {
  it("stores null when the field is skipped", async () => {
    const response = await submit(person);
    expect(response.status).toBe(200);
    expect(inserts[0]).toMatchObject({ email: "ada@example.com", heard_from: null, heard_from_other: null });
  });

  it("stores an option and drops free text that is not Other", async () => {
    await submit({ ...person, heard_from: "google", heard_from_other: "not stored" });
    expect(inserts[0]).toMatchObject({ heard_from: "google", heard_from_other: null });
  });

  it("stores Other text and ignores unknown option values", async () => {
    await submit({ ...person, heard_from: "other", heard_from_other: "  A  podcast " });
    expect(inserts[0]).toMatchObject({ heard_from: "other", heard_from_other: "A podcast" });
    inserts.length = 0;
    await submit({ ...person, heard_from: "chatgpt", heard_from_other: "nope" });
    expect(inserts[0]).toMatchObject({ heard_from: null, heard_from_other: null });
  });

  it("does not save a honeypot submission", async () => {
    const response = await submit({ ...person, website: "https://spam.example", heard_from: "google" });
    expect(response.status).toBe(200);
    expect(inserts).toEqual([]);
  });
});
