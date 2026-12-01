/**
 * The core background port contract (PROPOSAL 7.4 and 7.5), as ma-jobs uses
 * it.
 *
 * Every name comes from `@minimal-agent/core/plugin-api/types/background`.
 * This module only re-exports them, so the job library and other plugins
 * (through the package export `ma-jobs-plugin/types`) have one import path.
 * Do not add a local copy of a core type here.
 *
 * Pure types. No IO.
 *
 * @module lib/types
 */

export type {
  AdoptControl,
  AdoptRequest,
  AdoptResult,
  BackgroundAgentContext,
  BackgroundJobTimeout,
  BackgroundPort,
  BackgroundProvider,
  BackgroundProviderContext,
  BackgroundProviderFactory,
  JobCompletion,
  JobEndStatus,
  JobResultSink,
  JobStartSpec,
  JobStatusView,
  JobsClient,
  ManifestBackgroundPolicy,
  PostAnswer,
  PromoteRequest,
  PromoteTrigger,
  ToolResult,
} from "@minimal-agent/core/plugin-api/types/background"
