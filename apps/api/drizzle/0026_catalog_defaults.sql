CREATE TABLE "seed_stamps" (
	"name" text PRIMARY KEY NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
ALTER TABLE "change_templates" ADD COLUMN "subcategory_id" uuid;--> statement-breakpoint
ALTER TABLE "approval_workflows" ADD COLUMN "key" text;--> statement-breakpoint
ALTER TABLE "business_calendars" ADD COLUMN "key" text;--> statement-breakpoint
ALTER TABLE "sla_policies" ADD COLUMN "key" text;--> statement-breakpoint
ALTER TABLE "catalog_items" ADD COLUMN "fulfilment_class_id" uuid;--> statement-breakpoint
ALTER TABLE "catalog_items" ADD COLUMN "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "change_templates" ADD CONSTRAINT "change_templates_subcategory_id_config_options_id_fk" FOREIGN KEY ("subcategory_id") REFERENCES "public"."config_options"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_fulfilment_class_id_config_options_id_fk" FOREIGN KEY ("fulfilment_class_id") REFERENCES "public"."config_options"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_workflows_key_uniq" ON "approval_workflows" USING btree ("key") WHERE "approval_workflows"."key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "business_calendars_key_uniq" ON "business_calendars" USING btree ("key") WHERE "business_calendars"."key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "sla_policies_key_uniq" ON "sla_policies" USING btree ("key") WHERE "sla_policies"."key" IS NOT NULL;