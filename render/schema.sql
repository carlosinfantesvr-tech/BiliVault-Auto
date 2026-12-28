-- BILLY VAULT AUTO — PostgreSQL Production Schema for Render Deployment
-- Apply with: psql "$DATABASE_URL" -f render/schema.sql

DO $$ BEGIN
  CREATE TYPE video_status AS ENUM (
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
    'FAILED_FINAL'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS automation_settings (
  id TEXT PRIMARY KEY DEFAULT 'default',
  automation_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  schedule_interval_minutes INTEGER NOT NULL DEFAULT 60,
  drive_root_folder_name TEXT NOT NULL DEFAULT 'Learn Some Magic',
  drive_root_folder_id TEXT,
  last_run_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ,
  last_run_summary TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS catalog_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,
  url TEXT NOT NULL,
  last_scanned_at TIMESTAMPTZ,
  total_discovered INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  source_id TEXT REFERENCES catalog_sources(id) ON DELETE SET NULL,
  external_id TEXT NOT NULL,
  canonical_url TEXT NOT NULL UNIQUE,
  source_url TEXT NOT NULL,
  original_title TEXT NOT NULL,
  normalized_title TEXT,
  filename TEXT,
  description TEXT DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Needs Review',
  subcategory TEXT NOT NULL DEFAULT '',
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence REAL NOT NULL DEFAULT 0,
  needs_review BOOLEAN NOT NULL DEFAULT TRUE,
  estimated_size_bytes BIGINT NOT NULL DEFAULT 0,
  actual_size_bytes BIGINT NOT NULL DEFAULT 0,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  status video_status NOT NULL DEFAULT 'PENDING',
  retry_count INTEGER NOT NULL DEFAULT 0,
  retry_pass INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  last_error TEXT,
  error_phase TEXT,
  temp_file_path TEXT,
  drive_file_id TEXT,
  drive_folder_id TEXT,
  drive_folder_path TEXT,
  drive_web_view_link TEXT,
  is_duplicate BOOLEAN NOT NULL DEFAULT FALSE,
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  order_index INTEGER NOT NULL DEFAULT 0,
  downloaded_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_videos_status_next_retry ON videos(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_videos_category ON videos(category, subcategory);
CREATE INDEX IF NOT EXISTS idx_videos_drive_file_id ON videos(drive_file_id);

CREATE TABLE IF NOT EXISTS drive_folders (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  subcategory TEXT NOT NULL DEFAULT '',
  folder_path TEXT NOT NULL UNIQUE,
  drive_folder_id TEXT NOT NULL,
  parent_folder_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pipeline_logs (
  id TEXT PRIMARY KEY,
  video_id TEXT REFERENCES videos(id) ON DELETE SET NULL,
  level TEXT NOT NULL,
  phase TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_logs_created_at ON pipeline_logs(created_at DESC);
