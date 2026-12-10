CREATE TABLE `usage_events` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `timestamp` integer NOT NULL,
  `request_id` text NOT NULL,
  `event_type` text NOT NULL,
  `registry` text NOT NULL,
  `package_id` integer,
  `version_id` integer,
  `file_id` integer,
  `package_name` text,
  `version` text,
  `origin` text DEFAULT 'unknown' NOT NULL,
  `status` integer NOT NULL,
  `response_bytes` integer DEFAULT 0 NOT NULL,
  `bytes_sent` integer DEFAULT 0 NOT NULL,
  `duration_ms` integer DEFAULT 0 NOT NULL,
  `client_family` text,
  `client_version` text,
  `upstream_id` text,
  `result` text NOT NULL,
  `completed_download` integer DEFAULT false NOT NULL,
  `cache_result` text,
  `upstream_outcome` text,
  `upstream_duration_ms` integer
);
--> statement-breakpoint
CREATE INDEX `usage_events_time_id` ON `usage_events` (`timestamp`,`id`);--> statement-breakpoint
CREATE INDEX `usage_events_registry_time` ON `usage_events` (`registry`,`timestamp`);--> statement-breakpoint
CREATE INDEX `usage_events_type_time` ON `usage_events` (`event_type`,`timestamp`);--> statement-breakpoint
CREATE INDEX `usage_events_package_time` ON `usage_events` (`package_id`,`timestamp`);--> statement-breakpoint
CREATE INDEX `usage_events_package_name_time` ON `usage_events` (`package_name`,`timestamp`);--> statement-breakpoint
CREATE INDEX `usage_events_upstream_time` ON `usage_events` (`upstream_id`,`timestamp`);--> statement-breakpoint
CREATE INDEX `usage_events_downloads_time` ON `usage_events` (`completed_download`,`timestamp`);--> statement-breakpoint
CREATE TABLE `audit_events` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `timestamp` integer NOT NULL,
  `request_id` text NOT NULL,
  `action` text NOT NULL,
  `registry` text,
  `package_id` integer,
  `version_id` integer,
  `result` text NOT NULL,
  `authenticated` integer NOT NULL,
  `detail` text
);
--> statement-breakpoint
CREATE INDEX `audit_events_time_id` ON `audit_events` (`timestamp`,`id`);--> statement-breakpoint
CREATE INDEX `audit_events_registry_time` ON `audit_events` (`registry`,`timestamp`);--> statement-breakpoint
CREATE TABLE `error_events` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `timestamp` integer NOT NULL,
  `request_id` text NOT NULL,
  `registry` text,
  `operation` text,
  `upstream_id` text,
  `status` integer NOT NULL,
  `error_code` text,
  `message` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `error_events_time_id` ON `error_events` (`timestamp`,`id`);--> statement-breakpoint
CREATE INDEX `error_events_registry_time` ON `error_events` (`registry`,`timestamp`);--> statement-breakpoint
CREATE INDEX `error_events_upstream_time` ON `error_events` (`upstream_id`,`timestamp`);--> statement-breakpoint
CREATE TABLE `analytics_daily` (
  `day` text NOT NULL,
  `registry` text NOT NULL,
  `event_type` text NOT NULL,
  `origin` text NOT NULL,
  `client_family` text NOT NULL,
  `upstream_id` text NOT NULL,
  `requests` integer DEFAULT 0 NOT NULL,
  `downloads` integer DEFAULT 0 NOT NULL,
  `errors` integer DEFAULT 0 NOT NULL,
  `aborted` integer DEFAULT 0 NOT NULL,
  `bytes` integer DEFAULT 0 NOT NULL,
  `duration_ms` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `analytics_daily_dimension` ON `analytics_daily` (`day`,`registry`,`event_type`,`origin`,`client_family`,`upstream_id`);--> statement-breakpoint
CREATE INDEX `analytics_daily_day_registry` ON `analytics_daily` (`day`,`registry`);
