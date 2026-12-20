/** Public surface for the Generic Endpoint provider. */

export {
  genericEndpointAdapter,
  genericEndpointProviderPlugin,
  registerGenericEndpointAdHocModel,
} from "./adapter.ts"
export { normalizeEndpoint, readGenericEndpointConfig } from "./config.ts"
export { DELTA_SURFACE_ID, openAIChatDeltaCodec } from "./delta-codec.ts"
