ALTER TABLE chats ADD COLUMN active_request jsonb
    CHECK (active_request IS NULL OR jsonb_typeof(active_request) = 'object');
