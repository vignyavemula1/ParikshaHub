import { Redis } from 'ioredis';
import { config } from './config.ts';

// Shared Redis connections. Redis holds: the controllable clock offset, fault
// switches, the SMS rate limiter, and (DB 1) the public read models.
let shared: Redis | undefined;
export function redis(): Redis {
  if (!shared) shared = new Redis(config.redisUrl, { maxRetriesPerRequest: 3, lazyConnect: false });
  return shared;
}
export function newRedis(db = 0): Redis {
  return new Redis(config.redisUrl, { db, maxRetriesPerRequest: 3 });
}
