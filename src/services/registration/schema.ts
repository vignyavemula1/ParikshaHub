import { pgTable, uuid, text, boolean, integer, timestamp, date, index } from 'drizzle-orm/pg-core';
export { outbox, processedMessages } from '../../common/schema.ts';

// Registration service owns accounts (candidates and staff) and applications.
export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull(),
  name: text('name').notNull(),
  candidateId: uuid('candidate_id'),
  deptCode: text('dept_code'),
  hubId: text('hub_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const candidates = pgTable('candidates', {
  id: uuid('id').primaryKey(),
  rollNumber: text('roll_number').notNull().unique(),
  fullName: text('full_name').notNull(),
  dob: date('dob').notNull(),
  phone: text('phone').notNull(),
  whatsappOptIn: boolean('whatsapp_opt_in').notNull().default(false),
  districtPrefs: text('district_prefs').array().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  feeWaiver: boolean('fee_waiver').notNull().default(false),
  deptCode: text('dept_code').notNull(),
  photoKey: text('photo_key'),
  photoVersion: integer('photo_version').notNull().default(0),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
  feeStatus: text('fee_status').notNull().default('unpaid'),
  centreCode: text('centre_code'),
  shift: integer('shift'),
  allocVersion: integer('alloc_version'),
  admitCardVersion: integer('admit_card_version'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('candidates_applied_idx').on(t.appliedAt)]);
