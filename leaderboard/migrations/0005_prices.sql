-- One row: the price list from the last daily update, in the shape of src/prices.json
-- plus `held`. Deleting it goes back to the deployed list.
CREATE TABLE prices (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  updated TEXT NOT NULL,
  data TEXT NOT NULL
);
