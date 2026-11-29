-- legacy_through decides which chain positions verify as unkeyed SHA-256. If the app login could
-- raise it, the whole chain would verify as SHA-256 that anyone can rebuild. It is fixed when the
-- trail key is introduced, so the app keeps only SELECT and the right to (re)seal the key itself.
-- Revoking the table-level UPDATE also drops column grants, so the column grant comes after it.
REVOKE INSERT, UPDATE ON trail_key FROM audit_app;
--> statement-breakpoint
GRANT UPDATE (key_ciphertext, key_nonce) ON trail_key TO audit_app;
