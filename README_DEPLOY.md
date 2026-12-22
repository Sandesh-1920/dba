# CivicFix Vercel deployment scaffold

## Important
This is a first Vercel-compatible migration scaffold. It keeps the existing frontend and diagrams, and ports health, metadata, complaint list/create/update/delete, and table browsing to Supabase PostgREST.

The Relational Algebra live endpoint (`/api/ra`) and arbitrary SQL console (`/api/query`) are intentionally not enabled yet; they require separate PostgreSQL-safe implementations. Do not claim those two features are live on Vercel until they are ported and tested.

## Vercel environment variables
Add these in Vercel → Project → Settings → Environment Variables:
- `SUPABASE_URL`: `https://YOUR_PROJECT_REF.supabase.co`
- `SUPABASE_SERVICE_ROLE_KEY`: the Supabase secret/service-role key. Server-side only. Never put it in frontend code or commit it to GitHub.

## Deploy
Import the project into Vercel after checking the SQL migration and environment variables. Run `npm install` then `vercel` or deploy through the Vercel dashboard.
