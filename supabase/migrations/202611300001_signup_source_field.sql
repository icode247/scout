-- Signup-source field (EXP-2026-11-23-01).
--
-- profiles.heard_from already exists (202611120001) and already holds onboarding
-- answers, including the "other: <text>" shape. This migration does not rewrite
-- those values and does not backfill any row.
--
-- New nullable text columns, added only when missing:
--   profiles.heard_from_other
--   booking_leads.heard_from
--   booking_leads.heard_from_other
--
-- Write rule for profiles.heard_from after this ships:
--   The signup form wins when it stored a non-null value at the account's first
--   sign-in. Onboarding step 4 writes only while heard_from is still null, using
--   its own option list or "other: <text>". Neither path remaps a value that is
--   already stored.

alter table public.profiles
  add column if not exists heard_from_other text;

alter table public.booking_leads
  add column if not exists heard_from text,
  add column if not exists heard_from_other text;

comment on column public.profiles.heard_from is
  'Self-reported source. The signup form stores google, chatgpt_ai, other_search, linkedin, reddit, instagram, youtube, friend, or other. Onboarding may fill a null with its own list or "other: <text>". Existing values are not remapped. The signup answer wins when both were answered.';

comment on column public.profiles.heard_from_other is
  'Free text from the signup form when heard_from = other. Null when that field was skipped, the option was not other, or the answer came from onboarding (which still stores "other: <text>" in heard_from).';

comment on column public.booking_leads.heard_from is
  'Optional "How did you hear about ApplyScout?" from /book-call. Null when skipped.';

comment on column public.booking_leads.heard_from_other is
  'Free text when booking_leads.heard_from = other. Null otherwise.';
