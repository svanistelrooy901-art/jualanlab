-- A-17: for Meta ads measurement, the buyer's Meta cookies (_fbp, _fbc), browser and address at checkout, as JSON.
-- Written only while the Meta Pixel is on; sent once to Meta's Conversions API with the paid order. Additive; NULL = none.
ALTER TABLE orders ADD COLUMN ad_context TEXT;
