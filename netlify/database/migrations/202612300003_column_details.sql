-- Unpositioned columns follow the saved order in creation order.
ALTER TABLE cf_board_columns
  ADD COLUMN sort_order INTEGER,
  ADD COLUMN description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500);
