// Central place for configuration read from environment variables.
// Every secret comes from the environment; the defaults below are for local
// development and the demo only (see .env.example).

const env = (name: string, fallback?: string): string => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${name}`);
  return v;
};

export const config = {
  serviceName: env('SERVICE_NAME', 'unknown'),
  port: Number(env('PORT', '0')),
  pgHost: env('PG_HOST', 'localhost'),
  pgPort: Number(env('PG_PORT', '5432')),
  pgUser: env('PG_USER', 'parikshahub'),
  pgPassword: env('PG_PASSWORD', 'parikshahub'),
  rabbitUrl: env('RABBIT_URL', 'amqp://guest:guest@localhost:5672'),
  rabbitMgmtUrl: env('RABBIT_MGMT_URL', 'http://guest:guest@localhost:15672'),
  redisUrl: env('REDIS_URL', 'redis://localhost:6379'),
  s3Endpoint: env('S3_ENDPOINT', 'http://localhost:9000'),
  s3AccessKey: env('S3_ACCESS_KEY', 'minioadmin'),
  s3SecretKey: env('S3_SECRET_KEY', 'minioadmin'),
  s3Region: env('S3_REGION', 'us-east-1'),
  jwtSecret: env('JWT_SECRET', 'dev-only-jwt-secret-change-me'),
  internalToken: env('INTERNAL_TOKEN', 'dev-only-internal-token'),
  gatewayWebhookSecret: env('GATEWAY_WEBHOOK_SECRET', 'dev-only-gateway-webhook-secret'),
  departmentMasterSecret: env('DEPARTMENT_MASTER_SECRET', 'dev-only-department-master-secret'),
  allowReset: env('ALLOW_RESET', 'true') === 'true',
  logLevel: env('LOG_LEVEL', 'info'),
  // Where services reach each other / the simulators (internal network names in compose).
  urls: {
    registration: env('REGISTRATION_URL', 'http://localhost:4001'),
    payment: env('PAYMENT_URL', 'http://localhost:4002'),
    allocation: env('ALLOCATION_URL', 'http://localhost:4003'),
    admitcard: env('ADMITCARD_URL', 'http://localhost:4004'),
    exam: env('EXAM_URL', 'http://localhost:4005'),
    evaluation: env('EVALUATION_URL', 'http://localhost:4006'),
    result: env('RESULT_URL', 'http://localhost:4007'),
    notification: env('NOTIFICATION_URL', 'http://localhost:4008'),
    query: env('QUERY_URL', 'http://localhost:4009'),
    audit: env('AUDIT_URL', 'http://localhost:4010'),
    simulators: env('SIMULATORS_URL', 'http://localhost:4100'),
    gateway: env('GATEWAY_URL', 'http://localhost:8080'),
    // URL the simulators use to call back into the platform (payment callbacks, DLRs).
    platformCallbackBase: env('PLATFORM_CALLBACK_BASE', 'http://localhost:8080'),
  },
};

export type Config = typeof config;
