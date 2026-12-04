CREATE TABLE `ai_traces` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`at` integer NOT NULL,
	`kind` text DEFAULT 'probe' NOT NULL,
	`agent_id` text,
	`scope` text,
	`ref` text,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`base_url` text,
	`request_headers` text NOT NULL,
	`request_body` text NOT NULL,
	`response_body` text,
	`status` integer,
	`ok` integer NOT NULL,
	`latency_ms` integer NOT NULL,
	`prompt_tokens` integer,
	`completion_tokens` integer,
	`total_tokens` integer,
	`error` text
);
--> statement-breakpoint
CREATE TABLE `office_config` (
	`id` integer PRIMARY KEY,
	`data` text NOT NULL,
	`updated_at` integer NOT NULL
);
