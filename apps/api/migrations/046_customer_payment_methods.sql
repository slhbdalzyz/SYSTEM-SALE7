-- A customer pays off their debt any way a sale can be paid: cash, card, a bank transfer, a
-- cheque, Sadad, Edfali, MobiCash, or one of the shop's own named ways (kept in `label`, with the
-- built-in kind it counts as in `method`). `reference` is the transfer or cheque number.
ALTER TABLE customer_payments DROP CONSTRAINT IF EXISTS customer_payments_method_check;
ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_method_check
  CHECK (method IN ('cash', 'card', 'transfer', 'cheque', 'sadad', 'edfali', 'mobicash'));
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS label text;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS reference text;
