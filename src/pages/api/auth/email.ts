import type { APIRoute } from "astro";
import { assertSameOrigin, safeNext } from "../../../lib/api";
import { createSupabaseServerClient, demoModeEnabled, getSupabaseConfig, publicSiteUrl, sealSupabaseCookies } from "../../../lib/supabase";
import { rateLimit, clientIp } from "../../../lib/rate-limit";
import { sendSignInLink } from "../../../lib/magic-link";
import { SIGNUP_SOURCE_COOKIE, SIGNUP_SOURCE_MAX_AGE_SECONDS, encodeSignupSource, signupHeardFrom } from "../../../lib/attribution";

export const prerender = false;

export const POST: APIRoute = async (context) => {
  // assertSameOrigin throws a Response; returning it keeps a rejected origin a
  // clean 403 instead of an unhandled throw surfacing as a 500.
  try { assertSameOrigin(context); } catch (error) { if (error instanceof Response) return error; throw error; }
  const form = await context.request.formData();
  const email = String(form.get("email") || "").trim().toLowerCase();
  const next = safeNext(form.get("next"));
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return context.redirect("/login?error=email", 303);

  if (!getSupabaseConfig().configured && demoModeEnabled()) {
    context.cookies.set("scout_demo_email", email, { path: "/", httpOnly: true, sameSite: "lax", secure: import.meta.env.PROD, maxAge: 60 * 60 * 24 * 30 });
    return context.redirect(next, 303);
  }

  const supabase = createSupabaseServerClient(context);

  // Throttle unauthenticated magic-link sends: per-IP against bulk abuse, and per-email so a
  // single address cannot be bombed. Both fail open if the limiter errors.
  const ip = clientIp(context.request);
  const ipAllowed = (await rateLimit(supabase, `auth-otp-ip:${ip}`, { max: 10, windowSeconds: 60 })).allowed;
  const emailAllowed = (await rateLimit(supabase, `auth-otp-email:${email}`, { max: 5, windowSeconds: 600 })).allowed;
  if (!ipAllowed || !emailAllowed) return context.redirect(`/login?error=rate&next=${encodeURIComponent(next)}`, 303);

  // Optional and never blocks the link. Null clears an answer staged for this address earlier.
  const source = signupHeardFrom(form.get("heard_from"), form.get("heard_from_other"));
  const stageCookie = () => {
    const base = { path: "/", httpOnly: true, sameSite: "lax" as const, secure: import.meta.env.PROD };
    if (!source) context.cookies.set(SIGNUP_SOURCE_COOKIE, "", { ...base, maxAge: 0 });
    else context.cookies.set(SIGNUP_SOURCE_COOKIE, encodeSignupSource(email, source), { ...base, maxAge: SIGNUP_SOURCE_MAX_AGE_SECONDS });
  };

  // Scout's own link works on any device. Fall back to Supabase's email only when
  // Resend is not configured or our send fails, so sign-in never goes dark.
  try {
    if (await sendSignInLink(email, next, publicSiteUrl(context.request), source)) {
      stageCookie();
      sealSupabaseCookies(supabase);
      return context.redirect(`/login?sent=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}`, 303);
    }
  } catch (sendError) {
    console.error("[auth] Scout sign-in email failed; falling back to Supabase", sendError);
  }

  const callback = new URL("/auth/callback", publicSiteUrl(context.request));
  callback.searchParams.set("next", next);
  const { error } = await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: callback.href, shouldCreateUser: true } });
  // See the note in api/auth/google.ts: seal before redirecting so Supabase's
  // late cookie write does not land after headers are sent.
  sealSupabaseCookies(supabase);
  if (error) return context.redirect("/login?error=send", 303);
  // Supabase's own link only opens in this browser, so the cookie is enough when our email is not sent.
  stageCookie();
  return context.redirect(`/login?sent=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}`, 303);
};
