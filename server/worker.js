/* =====================================================================
  Cloudflare Workers Entry Point — cyethack-hrm-api
  
  Routes requests, serves the /health endpoint instantly,
  and forwards database-dependent API routes to the
  MongoDB Durable Object for processing.
  
  Key design decisions:
  - No Express.js — uses intrinsic fetch handler
  - /health responds immediately without DB connection
  - Worker verifies JWT using env.JWT_SECRET, then forwards
    user info to the DO via x-user-id header
  - DO performs DB operations using its cached MongoClient
  - Environment bindings from Cloudflare secrets
  - Production uses MONGODB_URI from Cloudflare secret binding
  - Local development: MONGODB_URI from .env file (explicit opt-in)
  - Never hardcoded local MongoDB URI in production
 * ================================================================== */

const cfg = require('./config/env');