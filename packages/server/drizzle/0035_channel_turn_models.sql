CREATE TABLE `channel_turn_models` (
	`id` text(26) PRIMARY KEY NOT NULL,
	`hermes_profile` text(64) NOT NULL,
	`conversation_id` text(128) NOT NULL,
	`ended_at` integer NOT NULL,
	`model` text(200) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `channel_turn_models_conv_idx` ON `channel_turn_models` (`hermes_profile`,`conversation_id`,`ended_at`);