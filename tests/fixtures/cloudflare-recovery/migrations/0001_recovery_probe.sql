ALTER TABLE recovery_baseline ADD COLUMN migrated TEXT;
UPDATE recovery_baseline SET migrated = 'applied' WHERE id = 1;
