// KIROSHI — Phase 3 video contract re-export shim (Node ESM).
//
// The canonical contract now lives with the Edge Function so Deno and Node
// import the exact same source:
//
//   supabase/functions/video-ingest/contract.mjs
//
// Everything that used to import '../scripts/video-contract.mjs' keeps working
// unchanged through this re-export.

export * from '../supabase/functions/video-ingest/contract.mjs';