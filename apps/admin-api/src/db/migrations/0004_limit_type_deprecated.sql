-- 0004_limit_type_deprecated: let a manifest retire a limit type without deleting it.
-- Publishing a manifest syncs product_limit_type, and a limit type the new
-- manifest omits must stay in the table (existing licenses and plan limits
-- reference its key) yet be recognisable as retired. product_module already
-- had this flag; limit types did not, so an omitted one was indistinguishable
-- from a live one.
ALTER TABLE product_limit_type ADD COLUMN IF NOT EXISTS deprecated boolean NOT NULL DEFAULT false;
