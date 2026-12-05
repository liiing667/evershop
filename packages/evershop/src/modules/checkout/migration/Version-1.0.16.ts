import type { PoolClient } from 'pg';
import { execute } from '@evershop/postgres-query-builder';
import { addUpdatedAtTrigger } from '../../../lib/postgres/updatedAtTrigger.js';

/**
 * Durable lifecycle for cart-recovery links (the links built by
 * `buildCartRecoveryUrl` for abandoned-cart emails).
 *
 * The signed JWT is still self-contained and carries the cart id/expiry, but
 * the token hash gets one processing row per link. That row gives the link
 * a single confirmation state (`confirmed`) and an explicit revocation state
 * (`revoked`), so a forwarded link cannot be confirmed by a second person
 * after the first restore and a completed order can revoke every active link
 * for its cart.
 *
 * Rows are keyed by a SHA-256 hash of the complete token rather than the
 * readable JWT payload: the token is a bearer secret, and the table should
 * not need to store another copy of it.
 */
export default async (connection: PoolClient): Promise<void> => {
  await execute(
    connection,
    `CREATE TABLE IF NOT EXISTS "cart_recovery_link" (
      "cart_recovery_link_id" INT GENERATED ALWAYS AS IDENTITY (START WITH 1 INCREMENT BY 1) PRIMARY KEY,
      "uuid" UUID NOT NULL DEFAULT gen_random_uuid (),
      "cart_id" INT NOT NULL,
      "token_hash" CHAR(64) NOT NULL,
      "status" VARCHAR(32) NOT NULL DEFAULT 'active',
      "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
      "first_opened_at" TIMESTAMP WITH TIME ZONE DEFAULT NULL,
      "opened_count" INT NOT NULL DEFAULT 0,
      "confirmed_at" TIMESTAMP WITH TIME ZONE DEFAULT NULL,
      "confirmed_session_id" VARCHAR DEFAULT NULL,
      "confirmed_customer_id" INT DEFAULT NULL,
      "revoked_at" TIMESTAMP WITH TIME ZONE DEFAULT NULL,
      "revoked_reason" VARCHAR DEFAULT NULL,
      "revoked_by" VARCHAR DEFAULT NULL,
      "created_at" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      "updated_at" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "CART_RECOVERY_LINK_UUID_UNIQUE" UNIQUE ("uuid"),
      CONSTRAINT "CART_RECOVERY_LINK_TOKEN_HASH_UNIQUE" UNIQUE ("token_hash"),
      CONSTRAINT "CART_RECOVERY_LINK_STATUS_CHECK"
        CHECK ("status" IN ('active', 'confirmed', 'revoked')),
      CONSTRAINT "FK_CART_RECOVERY_LINK_CART"
        FOREIGN KEY ("cart_id") REFERENCES "cart" ("cart_id")
        ON DELETE CASCADE ON UPDATE CASCADE
    )`
  );

  await execute(
    connection,
    `CREATE INDEX IF NOT EXISTS "IDX_CART_RECOVERY_LINK_CART_STATUS"
      ON "cart_recovery_link" ("cart_id", "status")`
  );
  await execute(
    connection,
    `CREATE INDEX IF NOT EXISTS "IDX_CART_RECOVERY_LINK_CONFIRMED_SESSION"
      ON "cart_recovery_link" ("confirmed_session_id")`
  );

  await addUpdatedAtTrigger(connection, 'cart_recovery_link');
};
