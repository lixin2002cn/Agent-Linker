-- Persistent controls may narrow the deployment configuration. The process
-- cannot raise any capability above its trusted environment.
CREATE TABLE IF NOT EXISTS service_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  pause_code boolean NOT NULL DEFAULT false,
  pause_notifications boolean NOT NULL DEFAULT false,
  recovery boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES users,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO service_settings(singleton) VALUES(true) ON CONFLICT DO NOTHING;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS feishu_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS feishu_bot_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS feishu_events text[] NOT NULL DEFAULT ARRAY['approval','delivery','blocked','stop']
    CHECK(feishu_events <@ ARRAY['approval','delivery','blocked','stop'] AND cardinality(feishu_events)>0);
ALTER TABLE task_events ADD COLUMN IF NOT EXISTS notice_version integer;
-- Legacy receipts have no verifiable recipient. Do not credit an unknown
-- bot or forward a pending legacy notice to a different endpoint.
UPDATE task_events SET notice_due=NULL WHERE notice_due IS NOT NULL AND notice_version IS NULL;
