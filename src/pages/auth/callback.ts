import type { APIContext, APIRoute } from "astro";
import type { User } from "@supabase/supabase-js";
import { safeNext } from "../../lib/api";
import { createSupabaseServerClient, createSupabaseServiceClient } from "../../lib/supabase";
import { escapeHtml } from "../../lib/email";
import { getPostHogServer } from "../../lib/posthog-server";
import { googleClientIdFromCookie, googleSessionCookieName, googleSessionIdFromCookie, sendGoogleAnalyticsEvent } from "../../lib/google-analytics";
import { FIRST_TOUCH_KEY, SIGNUP_SOURCE_COOKIE, attributionColumns, decodeFirstTouch, isNewSignup, signupSourceFromCookie, signupSourceFromMetadata, signupSourceMetadata, type SignupHeardFrom } from "../../lib/attribution";
import { serverEnv } from "../../lib/server-env";

export const prerender = false;

type OtpType = "email" | "magiclink";
const otpType = (value: unknown): OtpType | null => (value === "email" || value === "magiclink" ? value : null);

async function recordSignIn(user: User | null | undefined, method: string) {
  if (!user) return;
  const posthog = getPostHogServer();
  if (posthog) {
    posthog.identify({ distinctId: user.id, properties: { name: user.user_metadata?.full_name || undefined } });
    posthog.capture({ distinctId: user.id, event: "user_signed_in", properties: { method } });
    await posthog.flush();
  }
  await sendGoogleAnalyticsEvent({ userId: user.id, name: "login", params: { method } })
    .catch((analyticsError) => console.error("[google-analytics] login event failed", analyticsError));
}

/**
 * The email form's answer, if this account staged one. Google sign-in does not submit that
 * form, so a Google-only signup has none: heard_from stays null and sign_up omits
 * signup_source. The answer is staged on the auth user (the link opens on any device) and
 * mirrored to a same-browser cookie for the Supabase email fallback.
 */
function stagedSignupSource(context: APIContext, user: User): { source: SignupHeardFrom | null; fromMetadata: boolean; fromCookie: boolean } {
  const fromMetadata = signupSourceFromMetadata(user.app_metadata);
  const fromCookie = signupSourceFromCookie(context.cookies.get(SIGNUP_SOURCE_COOKIE)?.value, user.email);
  return { source: fromMetadata || fromCookie, fromMetadata: Boolean(fromMetadata), fromCookie: Boolean(fromCookie) };
}

function clearSignupSourceCookie(context: APIContext) {
  context.cookies.set(SIGNUP_SOURCE_COOKIE, "", { path: "/", httpOnly: true, sameSite: "lax", secure: import.meta.env.PROD, maxAge: 0 });
}

/** Drops the staged answer so the free text does not stay on the auth user. */
async function clearStagedSignupSource(userId: string) {
  try {
    const admin = createSupabaseServiceClient();
    const { error } = await admin.auth.admin.updateUserById(userId, { app_metadata: signupSourceMetadata(null) });
    if (error) console.error("[auth] signup source not cleared", { message: error.message });
  } catch (error) {
    console.error("[auth] signup source not cleared", error);
  }
}

/**
 * Writes the signup answer only while profiles.heard_from is null. A value already stored
 * (the onboarding list, or "other: <text>") is left as it is. heard_from_other is a
 * separate update so a missing column cannot block the option or sign_up.
 */
async function saveSignupSource(supabase: ReturnType<typeof createSupabaseServerClient>, userId: string, source: SignupHeardFrom) {
  const heard = await supabase.from("profiles")
    .update({ heard_from: source.heard_from })
    .eq("user_id", userId)
    .is("heard_from", null)
    .select("user_id")
    .maybeSingle();
  if (heard.error) {
    console.error("[auth] heard_from not saved", { code: heard.error.code, message: heard.error.message });
    return;
  }
  if (!heard.data || !source.heard_from_other) return;
  const other = await supabase.from("profiles")
    .update({ heard_from_other: source.heard_from_other })
    .eq("user_id", userId)
    .eq("heard_from", source.heard_from);
  if (other.error) console.error("[auth] heard_from_other not saved", { code: other.error.code, message: other.error.message });
}

/**
 * A new account's first sign-in: copy the browser's first touch (src/lib/attribution.ts) onto
 * the profile and send `sign_up`. The update only matches while attribution_captured_at is
 * empty, so it happens once per member even if they open two sign-in links. Best effort: a
 * failure here (for example the migration not applied yet) is logged and sign-in carries on.
 * signup_source is added only when the signup form staged a heard_from value. The free-text
 * "Other" answer is never a GA4 parameter.
 */
async function recordSignUp(context: APIContext, supabase: ReturnType<typeof createSupabaseServerClient>, user: User | null | undefined, method: string) {
  if (!user) return;
  const staged = stagedSignupSource(context, user);
  // An existing member can submit the same form. Do not replace profiles.heard_from.
  if (!isNewSignup(user.created_at)) {
    if (staged.fromCookie) clearSignupSourceCookie(context);
    if (staged.fromMetadata) await clearStagedSignupSource(user.id);
    return;
  }
  try {
    const touch = decodeFirstTouch(context.cookies.get(FIRST_TOUCH_KEY)?.value);
    const saved = await supabase.from("profiles")
      .update({ ...attributionColumns(touch), attribution_captured_at: new Date().toISOString() })
      .eq("user_id", user.id)
      .is("attribution_captured_at", null)
      .select("user_id")
      .maybeSingle();
    // A missing attribution column (live Supabase has not applied 202611120001) must not
    // swallow the signup answer or sign_up. Log it and continue. An empty result with no
    // error means this signup was already recorded, so do not send sign_up again.
    if (saved.error) {
      console.error("[auth] signup attribution not saved", { code: saved.error.code, message: saved.error.message });
    } else if (!saved.data) {
      if (staged.fromCookie) clearSignupSourceCookie(context);
      if (staged.fromMetadata) await clearStagedSignupSource(user.id);
      return;
    }
    if (staged.source) await saveSignupSource(supabase, user.id, staged.source);

    // Source fields only: no name, email or free text goes to analytics.
    const source = { method, utm_source: touch?.utm_source ?? null, utm_medium: touch?.utm_medium ?? null, utm_campaign: touch?.utm_campaign ?? null, ai_source: touch?.ai_source ?? null };
    const posthog = getPostHogServer();
    if (posthog) {
      posthog.capture({ distinctId: user.id, event: "user_signed_up", properties: source });
      await posthog.flush();
    }
    // The browser's own GA client and session ids, so GA4 credits the visit that led here.
    const sessionCookie = googleSessionCookieName(serverEnv("PUBLIC_GA_MEASUREMENT_ID"));
    const sessionId = sessionCookie ? googleSessionIdFromCookie(context.cookies.get(sessionCookie)?.value) : null;
    await sendGoogleAnalyticsEvent({
      clientId: googleClientIdFromCookie(context.cookies.get("_ga")?.value),
      userId: user.id,
      name: "sign_up",
      params: { method, ...(sessionId ? { session_id: sessionId } : {}), ...(staged.source ? { signup_source: staged.source.heard_from } : {}) },
    }).catch((analyticsError) => console.error("[google-analytics] sign_up event failed", analyticsError));
    if (staged.fromCookie) clearSignupSourceCookie(context);
    if (staged.fromMetadata) await clearStagedSignupSource(user.id);
  } catch (error) {
    console.error("[auth] signup tracking failed", error);
  }
}

function signIn(context: APIContext) {
  const supabase = createSupabaseServerClient(context);
  // Seal cookie writes before sending the response so Supabase's async post-sign-in cookie
  // re-write (which fires after this redirect) does not warn about writing after headers are sent.
  const finish = (to: string) => { supabase.sealCookies(); return context.redirect(to, 303); };
  // Keep the destination on failure, so a fresh link still lands the member where they were going.
  const failed = (next: string) => finish(`/login?error=callback&next=${encodeURIComponent(next)}`);
  return { supabase, finish, failed };
}

/**
 * A page that signs in only when submitted. Email security scanners open every
 * link in a message; if this GET verified the one-time token, the scanner would
 * use it up and the member would see "invalid or expired". Some scanners also run
 * scripts, so nothing submits automatically: the person taps the button.
 */
function continuePage(tokenHash: string, type: OtpType, next: string) {
  const field = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Sign in · Scout</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#f4ffeb;font-family:Arial,sans-serif;color:#14210f}main{max-width:380px;padding:32px 24px;text-align:center}button{margin-top:20px;border:0;border-radius:999px;background:#14210f;color:#fff;font-weight:700;font-size:16px;padding:14px 26px;cursor:pointer}p{color:#3d4a35}</style>
</head><body><main><h1 style="margin:0;font-size:26px">Almost there</h1><p>Tap the button to open your Scout account.</p>
<form id="continue" method="post" action="/auth/callback">${field("token_hash", tokenHash)}${field("type", type)}${field("next", next)}<button type="submit">Continue to Scout</button></form></main>
</body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

export const GET: APIRoute = async (context) => {
  const next = safeNext(context.url.searchParams.get("next"));
  const code = context.url.searchParams.get("code");
  const tokenHash = context.url.searchParams.get("token_hash");
  const type = otpType(context.url.searchParams.get("type"));

  // Email links carry a one-time token: show the continue page instead of spending it here.
  if (tokenHash && type) return continuePage(tokenHash, type, next);

  const { supabase, finish, failed } = signIn(context);
  if (code) {
    // Google sign-in (and older Supabase emails) return a PKCE code to the same browser.
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      const method = data?.user?.app_metadata?.provider || "google";
      await recordSignIn(data?.user, method);
      await recordSignUp(context, supabase, data?.user, method);
      return finish(next);
    }
  }
  return failed(next);
};

export const POST: APIRoute = async (context) => {
  const form = await context.request.formData().catch(() => null);
  const next = safeNext(form?.get("next"));
  const tokenHash = String(form?.get("token_hash") || "");
  const type = otpType(form?.get("type"));
  const { supabase, finish, failed } = signIn(context);
  if (!tokenHash || !type) return failed(next);
  // "email" is Supabase's documented type for token-hash sign-in links; links
  // minted as "magiclink" are retried with their own type for older emails.
  let result = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: "email" });
  if (result.error && type !== "email") result = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
  if (result.error) {
    console.error("[auth] sign-in link rejected", { code: (result.error as any).code, status: result.error.status, message: result.error.message });
    return failed(next);
  }
  await recordSignIn(result.data?.user, "magic_link");
  await recordSignUp(context, supabase, result.data?.user, "magic_link");
  return finish(next);
};
