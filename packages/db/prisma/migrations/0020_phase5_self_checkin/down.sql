ALTER TABLE reservations DROP COLUMN IF EXISTS self_checkout_requested_at;
ALTER TABLE reservations DROP COLUMN IF EXISTS self_checkin_requested_at;
