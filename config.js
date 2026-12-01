// Hike3D configuration.
//
// Sync across devices (optional): create a free Supabase project, run supabase/schema.sql in its SQL editor,
// then paste the two values from Project Settings → API here and push. Both are designed to be public:
// the "anon" key only allows what the database's Row Level Security rules allow (each user sees only
// their own hikes). See README → "Sync across devices".
export const SYNC = {
  supabaseUrl: '', // e.g. 'https://abcdefghijkl.supabase.co'
  supabaseAnonKey: '', // the long "anon public" key
};
