declare namespace App {
  interface Locals {
    /**
     * Solo en /admin/** y /api/admin/** con sesión de admin verificada (lo pone src/middleware.ts).
     * `supabase` lleva el JWT de la admin: las funciones admin_* vuelven a chequear el rol en la base.
     */
    admin?: {
      id: string;
      email: string;
      supabase: import('@supabase/supabase-js').SupabaseClient;
    };
  }
}
