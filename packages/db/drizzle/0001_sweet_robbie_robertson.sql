CREATE TABLE `proxy_cache` (
	`key` text PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`status` integer NOT NULL,
	`content_type` text,
	`headers_json` text DEFAULT '{}' NOT NULL,
	`blob_id` integer NOT NULL,
	`size` integer NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`blob_id`) REFERENCES `package_blobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `proxy_cache_expires` ON `proxy_cache` (`expires_at`);--> statement-breakpoint
CREATE INDEX `proxy_cache_blob` ON `proxy_cache` (`blob_id`);