// Hike3D configuration.
//
// Sync across devices (optional): create a free Supabase project, run supabase/schema.sql in its SQL editor,
// then paste the two values from Project Settings → API here and push. Both are designed to be public:
// the "anon" key only allows what the database's Row Level Security rules allow (each user sees only
// their own hikes). See README → "Sync across devices".
export const SYNC = {
  supabaseUrl: 'https://nkhndtgfvjlacrobxfxv.supabase.co', // Supabase project "hike3d" (Central EU)
  supabaseAnonKey: 'sb_publishable_ld2itdj2ME_yvhrMBVpF_A_qrRCajCj', // publishable key: safe in a browser, RLS protects the data
};
