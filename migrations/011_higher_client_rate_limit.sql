-- Raise default shared per-app rate_limit_rpm from 120 to 10,000 for multi-user apps/sites
ALTER TABLE clients ALTER COLUMN rate_limit_rpm SET DEFAULT 10000;
UPDATE clients SET rate_limit_rpm = 10000 WHERE rate_limit_rpm = 120;
