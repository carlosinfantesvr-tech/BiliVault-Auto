import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

/**
 * Drizzle ORM schema for Billy Vault Auto (Render PostgreSQL deployment).
 * Install on Render before running `npm run db:push`:
 *   npm install drizzle-orm drizzle-kit pg
 */
export const videoStatusEnum = pgEnum('video_status', [
  'PENDING',
  'DOWNLOADING',
  'DOWNLOADED',
  'CLASSIFYING',
  'CLASSIFIED',
  'UPLOAD_PENDING',
  'UPLOADING',
  'UPLOADED',
  'VERIFIED',
  'RETRY_PENDING',
  'FAILED_FINAL',
]);

export const automationSettings = pgTable('automation_settings', {
  id: text('id').primaryKey().default('default'),
  automationEnabled: boolean('automation_enabled').notNull().default(false),
  scheduleIntervalMinutes: integer('schedule_interval_minutes').notNull().default(60),
  driveRootFolderName: text('drive_root_folder_name').notNull().default('Learn Some Magic'),
  driveRootFolderId: text('drive_root_folder_id'),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  lastRunSummary: text('last_run_summary'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const catalogSources = pgTable('catalog_sources', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sourceType: text('source_type').notNull(),
  url: text('url').notNull(),
  lastScannedAt: timestamp('last_scanned_at', { withTimezone: true }),
  totalDiscovered: integer('total_discovered').notNull().default(0),
  status: text('status').notNull().default('active'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const videos = pgTable('videos', {
  id: text('id').primaryKey(),
  sourceId: text('source_id').references(() => catalogSources.id, { onDelete: 'set null' }),
  externalId: text('external_id').notNull(),
  canonicalUrl: text('canonical_url').notNull().unique(),
  sourceUrl: text('source_url').notNull(),
  originalTitle: text('original_title').notNull(),
  normalizedTitle: text('normalized_title'),
  filename: text('filename'),
  description: text('description').default(''),
  category: text('category').notNull().default('Needs Review'),
  subcategory: text('subcategory').notNull().default(''),
  tags: jsonb('tags').$type<string[]>().notNull().default([]),
  confidence: real('confidence').notNull().default(0),
  needsReview: boolean('needs_review').notNull().default(true),
  estimatedSizeBytes: bigint('estimated_size_bytes', { mode: 'number' }).notNull().default(0),
  actualSizeBytes: bigint('actual_size_bytes', { mode: 'number' }).notNull().default(0),
  durationSec: integer('duration_sec').notNull().default(0),
  status: videoStatusEnum('status').notNull().default('PENDING'),
  retryCount: integer('retry_count').notNull().default(0),
  retryPass: integer('retry_pass').notNull().default(0),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
  lastError: text('last_error'),
  errorPhase: text('error_phase'),
  tempFilePath: text('temp_file_path'),
  driveFileId: text('drive_file_id'),
  driveFolderId: text('drive_folder_id'),
  driveFolderPath: text('drive_folder_path'),
  driveWebViewLink: text('drive_web_view_link'),
  isDuplicate: boolean('is_duplicate').notNull().default(false),
  lockedBy: text('locked_by'),
  lockedAt: timestamp('locked_at', { withTimezone: true }),
  orderIndex: integer('order_index').notNull().default(0),
  downloadedAt: timestamp('downloaded_at', { withTimezone: true }),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const driveFolders = pgTable('drive_folders', {
  id: text('id').primaryKey(),
  category: text('category').notNull(),
  subcategory: text('subcategory').notNull().default(''),
  folderPath: text('folder_path').notNull().unique(),
  driveFolderId: text('drive_folder_id').notNull(),
  parentFolderId: text('parent_folder_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const pipelineLogs = pgTable('pipeline_logs', {
  id: text('id').primaryKey(),
  videoId: text('video_id').references(() => videos.id, { onDelete: 'set null' }),
  level: text('level').notNull(),
  phase: text('phase').notNull(),
  message: text('message').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
