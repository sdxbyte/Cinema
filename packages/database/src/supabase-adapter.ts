import type { SupabaseClient } from '@supabase/supabase-js';

export function isSupabaseConfigured(): boolean {
  return false;
}

export function createSupabaseAdminClient(): SupabaseClient | null {
  return null;
}

export function createSupabaseAnonClient(): SupabaseClient | null {
  return null;
}
