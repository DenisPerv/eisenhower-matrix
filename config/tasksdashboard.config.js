// TasksDashboard config: the Supabase project URL, its publishable key, the poll interval (ms) and the household
// Telegram bot's public username (the "Link Telegram" deep link t.me/<telegramBot>?start=<token>, db/032).
// Public values only: never a password, a token, or the secret / service key. RLS and closed sign-ups are the lock.
window.TD_CONFIG = {
  supabaseUrl: "https://ierpwgycqgqlmabeaino.supabase.co",
  publishableKey: "sb_publishable_OLbRdN4Fuaemkf5IstAmVA_Xr8l79wz",
  pollMs: 30000,
  telegramBot: "MD_support_line_bot",
  // The devices page store (homeos-devices, HomeOS plan 2026-12-17): public URL and anon key; RLS (Google sign-in + allowed_people) is the lock.
  devicesStore: { url: "https://gsfkejptlhnxwlhmoijc.supabase.co", anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdzZmtlanB0bGhueHdsaG1vaWpjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc1MzI1NjUsImV4cCI6MjExMzEwODU2NX0.s7o64pOQEr8TknCauWB6GclFPocxBqQzgLArw_uIHy0", schema: "public" },
};
