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

describe("booking lead insert", () => {
  it("writes the live booking_leads columns and ignores a source answer", async () => {
    const response = await submit({ ...person, heard_from: "google", heard_from_other: "A podcast" });
    expect(response.status).toBe(200);
    expect(inserts[0]).toEqual({
      first_name: "Ada",
      last_name: "Lovelace",
      email: "ada@example.com",
      primary_role: "Engineer",
      source_path: "",
    });
    expect(inserts[0]).not.toHaveProperty("heard_from");
    expect(inserts[0]).not.toHaveProperty("heard_from_other");
  });

  it("does not save a honeypot submission", async () => {
    const response = await submit({ ...person, website: "https://spam.example" });
    expect(response.status).toBe(200);
    expect(inserts).toEqual([]);
  });
});
