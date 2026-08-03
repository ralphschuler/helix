export {
  HelixApiError,
  HelixNetworkError,
  HelixRequestValidationError,
  HelixResponseValidationError,
} from './errors.js';
export {
  HelixProcessorClient,
  type AccessToken,
  type FetchLike,
  type HelixProcessorClientOptions,
  type JobAttemptHandle,
  type PollJobContext,
  type PollOptions,
  type PollResult,
  type RequestOptions,
} from './processor-client.js';
export {
  createAgentTokenProvider,
  exchangeAgentRegistrationCredential,
  type AgentTokenProvider,
  type AgentTokenProviderOptions,
  type ExchangeAgentRegistrationCredentialOptions,
  type IssuedAgentToken,
} from './agent-registration.js';

export const workspaceName = '@helix/processor-sdk';
