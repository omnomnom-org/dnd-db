-- Which release of the data a database holds. Before a load, one row 'loading' is written by a command of its own; the last
-- statement of release.sql writes 'loaded', and its CHECK undoes the whole load when the number of rows is not the expected
-- one. The newest row is what is live.
-- A database with rows of another source takes no release: the first statement of release.sql then tries to write a row
-- 'refused', which the CHECK rows_of_another_source never stores, so that the load stops before it changes anything.
CREATE TABLE DataRelease (
  releaseID    INTEGER PRIMARY KEY,
  version      TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('loading', 'loaded', 'refused'))
                 CONSTRAINT rows_of_another_source CHECK (state <> 'refused'),
  dataSha256   TEXT NOT NULL,
  rowsExpected INTEGER NOT NULL,
  rowsFound    INTEGER CHECK (state = 'loading' OR (rowsFound IS NOT NULL AND rowsFound = rowsExpected)),
  writtenAt    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
