import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_BRAND_NAME: z.string().min(1).default('PayOrch'),
  APP_BASE_URL: z.string().url().default('http://localhost:3000'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().optional().default(''),
  QUEUE_DRIVER: z.enum(['redis', 'memory']).default('redis'),
  SESSION_SECRET: z
    .string()
    .min(16)
    .default('dev-merchant-session-secret-change-in-production'),
  ADMIN_SESSION_SECRET: z
    .string()
    .min(16)
    .default('dev-admin-session-secret-change-in-production'),
  ENCRYPTION_KEY: z
    .string()
    .min(32)
    .default('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
  ALLOW_MOCK_PROVIDER: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  ALLOW_LOCALHOST_REDIRECT_IN_SANDBOX: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  CHECKOUT_TOKEN_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
  WEBHOOK_REPLAY_WINDOW_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
});

export type AppEnv = z.infer<typeof envSchema>;

const FORBIDDEN_PROD_SECRETS = new Set([
  'dev-merchant-session-secret-change-in-production',
  'dev-admin-session-secret-change-in-production',
  'replace-with-at-least-32-chars-merchant-session-secret',
  'replace-with-at-least-32-chars-admin-session-secret',
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
]);

export function loadAndValidateEnv(raw: Record<string, string | undefined> = process.env): AppEnv {
  const parsed = envSchema.parse(raw);

  if (parsed.NODE_ENV === 'production') {
    if (parsed.ALLOW_MOCK_PROVIDER) {
      throw new Error(
        'FATAL SECURITY GUARD: ALLOW_MOCK_PROVIDER cannot be enabled in production.',
      );
    }
    if (parsed.QUEUE_DRIVER !== 'redis' || !parsed.REDIS_URL) {
      throw new Error(
        'FATAL CONFIG GUARD: REDIS_URL and QUEUE_DRIVER=redis are mandatory in production.',
      );
    }
    if (
      FORBIDDEN_PROD_SECRETS.has(parsed.SESSION_SECRET) ||
      FORBIDDEN_PROD_SECRETS.has(parsed.ADMIN_SESSION_SECRET) ||
      FORBIDDEN_PROD_SECRETS.has(parsed.ENCRYPTION_KEY)
    ) {
      throw new Error(
        'FATAL SECURITY GUARD: Default development secrets are forbidden in production.',
      );
    }
    if (parsed.SESSION_SECRET === parsed.ADMIN_SESSION_SECRET) {
      throw new Error(
        'FATAL SECURITY GUARD: SESSION_SECRET and ADMIN_SESSION_SECRET must be distinct in production.',
      );
    }
  }

  return parsed;
}
