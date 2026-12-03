-- Your decision on a review or question, kept until the agent's turn ends.
-- CloudCLI refuses a message while a run is in progress (RUN_IN_PROGRESS), and
-- an agent often files a review and is still finishing its turn when you answer.
ALTER TABLE inbox_items ADD COLUMN outbox_message TEXT;
ALTER TABLE inbox_items ADD COLUMN outbox_sent_at TEXT;
