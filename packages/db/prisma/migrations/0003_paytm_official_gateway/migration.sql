-- Paytm changes from a blocked slot to a working provider. Only the catalog row changes; connections and orders stay.
UPDATE "ProviderCatalog"
SET "displayName" = 'Paytm Payment Gateway',
    "description" = 'Official Paytm Payment Gateway with your own Merchant ID and Merchant Key. Customers pay on Paytm. Passwords, OTPs and dashboard sessions are never asked for.',
    "operationalStatus" = 'AVAILABLE',
    "prerequisitesJson" = '["Paytm Payment Gateway account","Merchant ID (MID) and Merchant Key: staging ones for SANDBOX, production ones for LIVE"]',
    "docsUrl" = 'https://www.paytmpayments.com/docs/',
    "supportsSandbox" = true,
    "supportsLive" = true,
    "capabilitiesJson" = '{"supportsCheckout":true,"eligiblePaymentMethods":["PAYTM_HOSTED"],"supportsStatusLookup":true,"supportsWebhooks":true,"supportsDynamicQr":false,"supportsRefunds":false,"supportsSettlements":false,"supportsReporting":false,"supportsAccountHealth":true,"supportsSandbox":true,"supportsLive":true}',
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "code" = 'paytm';
