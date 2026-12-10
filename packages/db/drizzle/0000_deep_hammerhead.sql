CREATE TABLE `package_blobs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`size` integer NOT NULL,
	`hash_sha256` text NOT NULL,
	`hash_sha512` text NOT NULL,
	`hash_sha1` text NOT NULL,
	`hash_md5` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `package_blobs_hash_sha256` ON `package_blobs` (`hash_sha256`);--> statement-breakpoint
CREATE TABLE `package_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`version_id` integer NOT NULL,
	`blob_id` integer NOT NULL,
	`name` text NOT NULL,
	`lower_name` text NOT NULL,
	`is_lead` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`version_id`) REFERENCES `package_versions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`blob_id`) REFERENCES `package_blobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `package_files_version_lower_name` ON `package_files` (`version_id`,`lower_name`);--> statement-breakpoint
CREATE INDEX `package_files_blob` ON `package_files` (`blob_id`);--> statement-breakpoint
CREATE INDEX `package_files_lower_name` ON `package_files` (`lower_name`);--> statement-breakpoint
CREATE TABLE `package_properties` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`scope` text NOT NULL,
	`ref_id` integer NOT NULL,
	`name` text NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `package_properties_scope_ref_name` ON `package_properties` (`scope`,`ref_id`,`name`);--> statement-breakpoint
CREATE TABLE `package_versions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`package_id` integer NOT NULL,
	`version` text NOT NULL,
	`lower_version` text NOT NULL,
	`metadata_json` text DEFAULT 'null' NOT NULL,
	`is_internal` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`package_id`) REFERENCES `packages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `package_versions_package_lower_version` ON `package_versions` (`package_id`,`lower_version`);--> statement-breakpoint
CREATE INDEX `package_versions_package` ON `package_versions` (`package_id`);--> statement-breakpoint
CREATE TABLE `packages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner` text NOT NULL,
	`type` text NOT NULL,
	`name` text NOT NULL,
	`lower_name` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `packages_owner_type_lower_name` ON `packages` (`owner`,`type`,`lower_name`);