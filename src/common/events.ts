import { randomUUID } from 'node:crypto';
import { config } from './config.ts';
import { currentTraceId } from './trace.ts';
import { clock } from './clock.ts';

// Every message on the broker (events and jobs) uses this envelope.
// The routing key is `<type>.v<version>`, so a consumer binds only to versions
// it understands, and a producer can publish two versions side by side during a
// migration (see docs/events.md, scenario 17).
export interface Envelope<T = any> {
  id: string;          // unique message ID, used for idempotent consumption
  type: string;        // e.g. "payment.fee_settled"
  version: number;     // schema version of `data`
  occurredAt: string;  // ISO time from the platform clock
  traceId: string;     // follows the work across services
  producer: string;    // service that produced it
  key?: string;        // business key (candidateId, sheet serial...) for ordering/debugging
  data: T;
}

export function makeEnvelope<T>(type: string, version: number, data: T, opts: { id?: string; key?: string } = {}): Envelope<T> {
  return {
    id: opts.id ?? randomUUID(), type, version, occurredAt: clock.now().toISOString(),
    traceId: currentTraceId(), producer: config.serviceName, key: opts.key, data,
  };
}

export const routingKeyOf = (type: string, version: number) => `${type}.v${version}`;

// ---- Upcasters -------------------------------------------------------------
// A consumer written for the newest shape can still read old messages (e.g. while
// replaying history or while an old producer is still running). Upcasters turn
// version N into N+1 step by step.
type Upcaster = (data: any) => any;
const upcasters: Record<string, Record<number, Upcaster>> = {
  'candidate.registered': {
    // v1: { name, phone, ... }  ->  v2: { fullName, contact: { phone, whatsapp, preferredChannel } }
    1: (d) => {
      const { name, phone, ...rest } = d;
      return { ...rest, fullName: name, contact: { phone, whatsapp: phone, preferredChannel: 'sms' } };
    },
  },
};

export const latestVersion: Record<string, number> = { 'candidate.registered': 2 };

export function upcast(type: string, version: number, data: any, target?: number): any {
  const goal = target ?? latestVersion[type] ?? version;
  let v = version; let d = data;
  while (v < goal) {
    const fn = upcasters[type]?.[v];
    if (!fn) throw new Error(`No upcaster for ${type} v${v}`);
    d = fn(d); v++;
  }
  return d;
}

/** Downcast v2 -> v1 for dual publishing to consumers still on v1. */
export function downcastCandidateRegistered(v2: any) {
  const { fullName, contact, ...rest } = v2;
  return { ...rest, name: fullName, phone: contact?.phone };
}
