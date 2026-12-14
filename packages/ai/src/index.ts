export {
  classifyAddress,
  endpointIdentityFor,
  parseEndpointUrl,
  parseIpv6Groups,
  resolveEndpoint,
  stripIpv6Brackets,
  type AddressClass,
  type EndpointLookup,
  type PinnedAddress,
  type ProviderKind,
  type ResolvedEndpoint,
} from "./endpoint.js";
// defaultAiTransport and aiError stay package-internal (M4): the exported
// surface is the provider factory plus types, so endpoint policy cannot be
// bypassed by importing the raw socket layer.
export type {
  AiTransport,
  AiTransportRequest,
  AiTransportResponse,
} from "./transport.js";
export {
  ProviderConfigSchema,
  createOpenAiCompatibleProvider,
  providerIdFor,
  type ExplanationMessage,
  type ExplanationProvider,
  type ExplanationRequest,
  type ProviderConfig,
  type ProviderConfigInput,
  type ProviderFactoryOptions,
  type ProviderResponse,
} from "./provider.js";
