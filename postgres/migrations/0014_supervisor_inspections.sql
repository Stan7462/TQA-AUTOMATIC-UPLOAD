ALTER TABLE qc_submissions ADD COLUMN account_number TEXT;
ALTER TABLE qc_submissions ADD COLUMN inspected_by TEXT;
ALTER TABLE qc_submission_attempts ADD COLUMN account_number TEXT;
ALTER TABLE qc_submission_attempts ADD COLUMN inspected_by TEXT;
