import { GalantisAdapter } from './adapter.ts'
import type { GalantisAdapterConfig } from './adapter.ts'

/** Email and WhatsApp for Chat SDK, through Galantis Engine. */
export const createGalantisAdapter = (config?: GalantisAdapterConfig): GalantisAdapter => new GalantisAdapter(config)

export { GalantisAdapter } from './adapter.ts'
export type { Channel, GalantisAdapterConfig, GalantisRawMessage, GalantisThreadId } from './adapter.ts'
export { problemOf } from './api.ts'
export type { Problem, Secret } from './api.ts'
export { GalantisFormatConverter } from './format.ts'
