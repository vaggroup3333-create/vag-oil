declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    POS_LOGIN?: string;
    POS_PASSWORD_HASH?: string;
    POS_PASSWORD_SALT?: string;
    POS_LEDGER_OWNER?: string;
    POS_CASHIER_LOGIN?: string;
    POS_CASHIER_PASSWORD_HASH?: string;
    POS_CASHIER_PASSWORD_SALT?: string;
    VAG_SERVICE_INTEGRATION_ENABLED?: string;
    VAG_SERVICE_INTEGRATION_TOKEN?: string;
    VAG_SERVICE_INTEGRATION_LEDGER_OWNER?: string;
    VAG_SERVICE_INTEGRATION_CUSTOMER_ID?: string;
    VAG_SERVICE_INTEGRATION_PRICE_TIER?: string;
    VAG_SERVICE_INTEGRATION_PAYMENT_ACCOUNTS?: string;
    BUCKET?: R2Bucket;
  }
}

