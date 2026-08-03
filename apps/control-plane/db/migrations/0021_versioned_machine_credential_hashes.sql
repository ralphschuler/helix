alter table project_api_keys
  drop constraint if exists project_api_keys_secret_hash_sha256_check;

alter table project_api_keys
  add constraint project_api_keys_secret_hash_sha256_check
  check (secret_hash_sha256 ~ '^(hmac-sha256:)?[a-f0-9]{64}$');

alter table agents
  drop constraint if exists agents_credential_hash_sha256_check;

alter table agents
  add constraint agents_credential_hash_sha256_check
  check (credential_hash_sha256 ~ '^(hmac-sha256:)?[a-f0-9]{64}$');

alter table agent_tokens
  drop constraint if exists agent_tokens_token_hash_sha256_check;

alter table agent_tokens
  add constraint agent_tokens_token_hash_sha256_check
  check (token_hash_sha256 ~ '^(hmac-sha256:)?[a-f0-9]{64}$');
