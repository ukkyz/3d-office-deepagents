CREATE TABLE `bindings` (
	`scope` text NOT NULL,
	`ref` text DEFAULT '' NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`base_url` text,
	`api_key_env` text,
	`headers` text,
	`responses_api` integer,
	`temperature` real,
	`max_tokens` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT `bindings_pk` PRIMARY KEY(`scope`, `ref`)
);
--> statement-breakpoint
CREATE TABLE `config_audit` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`at` integer NOT NULL,
	`action` text NOT NULL,
	`summary` text NOT NULL,
	`actor` text DEFAULT 'operator' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `probes` (
	`scope` text NOT NULL,
	`ref` text DEFAULT '' NOT NULL,
	`ok` integer NOT NULL,
	`tool_calling` integer NOT NULL,
	`latency_ms` integer NOT NULL,
	`error` text,
	`checked_at` integer NOT NULL,
	CONSTRAINT `probes_pk` PRIMARY KEY(`scope`, `ref`)
);
--> statement-breakpoint
CREATE INDEX `bindings_scope_idx` ON `bindings` (`scope`);