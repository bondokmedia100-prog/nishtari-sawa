-- The payment number must be entered by the admin before transfers are accepted.
UPDATE payment_settings SET manual_phone = NULL, updated_by = NULL WHERE id = true;
