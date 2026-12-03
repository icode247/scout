-- Signup-source field (EXP-2026-11-23-01).
--
-- Live Supabase has neither profiles.heard_from nor the other attribution
-- columns from 202611120001. schema_migrations there stops at 202608050004.
-- Apply 202611120001_signup_attribution.sql first, then this file, one file at
-- a time in the SQL editor (or equivalent). Do not run `supabase db push`.
--
-- This file adds profiles.heard_from if it is still missing, and
-- profiles.heard_from_other. Every add uses IF NOT EXISTS. Nothing is
-- backfilled and no existing value is rewritten, including onboarding's
-- "other: <text>" shape.
--
-- booking_leads is unchanged. /book-call is frozen until the Dec 11-25
-- remeasure; its source field is added after Dec 25.
--
-- Write rule for profiles.heard_from:
--   The signup form wins when it stored a non-null value at the account's first
--   sign-in. Onboarding step 4 writes only while heard_from is still null, using
--   its own option list or "other: <text>". Neither path remaps a stored value.

alter table public.profiles
  add column if not exists heard_from text;

alter table public.profiles
  add column if not exists heard_from_other text;

comment on column public.profiles.heard_from is
  'Self-reported source. The signup form stores google, chatgpt_ai, other_search, linkedin, reddit, instagram, youtube, friend, or other. Onboarding may fill a null with its own list or "other: <text>". Existing values are not remapped. The signup answer wins when both were answered.';

comment on column public.profiles.heard_from_other is
  'Free text from the signup form when heard_from = other. Null when that field was skipped, the option was not other, or the answer came from onboarding (which still stores "other: <text>" in heard_from).';
